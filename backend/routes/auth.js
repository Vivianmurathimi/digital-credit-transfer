const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { signSessionToken } = require('../config/jwt');
const { createLoginSession, endLoginSession, endAllLoginSessions, END_REASONS } = require('../utils/loginSessions');
const inTransaction = require('../utils/transaction');
const verifyToken = require('../middleware/verifyToken');
const pool = require('../db');
const crypto = require('crypto'); 
const sendEmail = require('../utils/sendEmail');
const { normalizeLanguage, buildAccountEmail } = require('../utils/emailTemplates');
const { checkEmailLink } = require('../utils/emailLink');
const sendError = require('../utils/sendError');
const { sendValidationErrors } = sendError;
const { checkPassword } = require('../utils/passwordRules');
const { newToken, hashToken, LINK_LIFETIMES } = require('../utils/tokens');
const { FRONTEND_URL } = require('../config/urls');
const { LIMITS, takeSlot, normalizeEmail, clientIp } = require('../utils/rateLimit');
const { loginLockFor, recordLoginFailure, clearLoginFailures } = require('../utils/loginLock');
const { NEPTUN_PATTERN, normalizeNeptun, normalizePersonName, checkPerson } = require('../utils/roster');
const { isAllowedStudentEmail } = require('../utils/domains');
const { periodFor } = require('../utils/applicationPeriod');

// A real bcrypt hash at the same cost as every account (10), made once at startup. Login compares
// against it when there is no usable account, so "no such email" takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

// The verification email with its link (the raw token; the database holds its hash)
const sendVerificationEmail = async (lowerEmail, language, token) => {
    const { subject, html } = buildAccountEmail('verifyAccount', language, { url: `${FRONTEND_URL}/verify/${token}`, hours: LINK_LIFETIMES.verifyHours });
    await sendEmail({ email: lowerEmail, subject, html });
};

// --- REGISTER ROUTE ---

// Registration only ever creates students (admin round Group 2); reviewers and admins get in only
// by invitation (routes/staffInvites.js). The address's domain must EXACTLY match one on the
// admin's allowed list (admin round Group 3, utils/domains.js); no domain is written in the code.
//
// User management Group 1: a student registers with their Neptun code, email and password only.
// The Neptun code AND the email must be on the same row(s) of the student roster (imported from
// Neptun, added by the admin, or an approved request for access); name and programme(s) come from
// there and cannot be typed. One account per Neptun code (a database rule). When they don't match,
// the answer never says which one was wrong (ROSTER_NO_MATCH), and the page offers Request access.

router.post('/register', async (req, res) => {
    const { email, password, language, neptun_code } = req.body || {};

    // At most RATE_LIMIT_REGISTER_PER_IP attempts per hour from one IP (failed attempts count too).
    // A 429 is about the IP only, so it reveals nothing about any account.
    try {
        if (!(await takeSlot('register_ip', clientIp(req), LIMITS.registerPerIp))) {
            return sendError(res, 429, 'TOO_MANY_REQUESTS', 'Too many attempts, please try again later');
        }
    } catch (err) {
        console.error('Register rate limit error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Server error during registration');
    }

    if (![neptun_code, email, password].every((value) => typeof value === 'string' && value.trim())) {
        return sendError(res, 400, 'MISSING_FIELDS', 'All fields required');
    }
    // The password rule (utils/passwordRules.js), before anything is looked up or hashed
    const passwordProblem = checkPassword(password, { email });
    if (passwordProblem) return sendValidationErrors(res, [{ field: 'password', ...passwordProblem }]);

    try {
        const lowerEmail = normalizeEmail(email);
        if (!(await isAllowedStudentEmail(pool, lowerEmail))) {
            return sendError(res, 400, 'EMAIL_DOMAIN_NOT_ALLOWED', 'Students can only register with an email address from an allowed domain', { field: 'email' });
        }
        // Only while the application period is open, or with late access for this exact address
        // (case-insensitive) until its deadline (admin round Group 5). Verifying the email later,
        // also after the deadline, is fine; submitting after it is not.
        const period = await periodFor(pool, { email: lowerEmail });
        if (!period.canRegister) {
            return sendError(res, 403, 'APPLICATIONS_CLOSED', 'Applications are closed, so registering is not possible right now');
        }
        const neptunCode = normalizeNeptun(neptun_code);
        if (!NEPTUN_PATTERN.test(neptunCode)) {
            return sendError(res, 400, 'INVALID_NEPTUN', 'Neptun code must be 6 letters or digits', { field: 'neptun_code' });
        }

        // The roster: the Neptun code and the email on the same current row(s) (migration 036: a row the
        // student left doesn't count, and gets the same answer as an unknown one). Name and programmes come from it.
        const roster = (await pool.query(
            `SELECT r.name, p.code, p.name_hu, p.name_en, p.name_de FROM student_roster r JOIN programmes p ON p.id = r.programme_id
             WHERE r.neptun_code = $1 AND r.email = $2 AND r.left_at IS NULL ORDER BY r.updated_at DESC, p.code`,
            [neptunCode, lowerEmail]
        )).rows;
        if (roster.length === 0) {
            return sendError(res, 400, 'ROSTER_NO_MATCH', "We couldn't find you in the student list");
        }
        // Already registered (whoever knows both the code and the address): log in or reset the password
        const existing = await pool.query('SELECT 1 FROM users WHERE neptun_code = $1 OR email = $2', [neptunCode, lowerEmail]);
        if (existing.rows.length > 0) {
            return sendError(res, 409, 'ALREADY_REGISTERED', 'There is already an account for you: log in, or reset your password');
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);
        // The email gets the token; the database only its hash, valid VERIFY_LINK_HOURS (utils/tokens.js)
        const verificationToken = newToken();

        // is_verified starts as false (database default) until the email link is clicked. A "role",
        // name or programme in the request is never read; users.programme_id is no longer written.
        try {
            await pool.query(
                `INSERT INTO users (name, email, password, role, verification_token, verification_expires, preferred_language, neptun_code)
                 VALUES ($1, $2, $3, 'student', $4, now() + make_interval(hours => $5), $6, $7)`,
                [roster[0].name, lowerEmail, hashedPassword, hashToken(verificationToken), LINK_LIFETIMES.verifyHours, normalizeLanguage(language), neptunCode]
            );
        } catch (err) {
            // Two registrations at the same moment can both pass the checks above;
            // the database then refuses the second one (unique_violation)
            if (err.code === '23505' && ['users_neptun_code_key', 'users_email_key'].includes(err.constraint)) {
                return sendError(res, 409, 'ALREADY_REGISTERED', 'There is already an account for you: log in, or reset your password');
            }
            throw err;
        }

        // The verification link, in the language chosen on the registration form
        await sendVerificationEmail(lowerEmail, language, verificationToken);

        // The page shows who registered and for which programmes (from the roster; not editable)
        res.json({
            success: true, message: 'Registration successful! Please check your email to verify your account.',
            name: roster[0].name,
            programmes: roster.map(({ code, name_hu, name_en, name_de }) => ({ code, name_hu, name_en, name_de })),
        });

    } catch (err) {
        console.error(err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Server error during registration');
    }
});

// --- REQUEST ACCESS ROUTE ---
// Someone not on the roster asks to be added (logged out; user management Group 1). The admin
// approves (the roster row for the current semester; an email says they can register) or rejects
// with a reason (emailed). One open request per email and per Neptun code at a time (a database
// rule): a new one is possible once the previous one is decided.

const MAX_REQUEST_MESSAGE = 1000;

router.post('/access-requests', async (req, res) => {
    // At most RATE_LIMIT_ACCESS_REQUEST_PER_IP requests per hour from one IP (refused ones count too)
    try {
        if (!(await takeSlot('access_request_ip', clientIp(req), LIMITS.accessRequestPerIp))) {
            return sendError(res, 429, 'TOO_MANY_REQUESTS', 'Too many attempts, please try again later');
        }
    } catch (err) {
        console.error('Access request rate limit error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not send the request');
    }

    const body = req.body || {};
    const entry = {
        neptun_code: normalizeNeptun(body.neptun_code),
        name: normalizePersonName(body.name),
        email: typeof body.email === 'string' ? normalizeEmail(body.email) : '',
    };
    const problem = checkPerson(entry);
    if (problem) return sendError(res, 400, problem[0], `Check the field ${problem[1]}`, { field: problem[1] });
    if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
        return sendError(res, 400, 'INVALID_MESSAGE', 'The message must be text', { field: 'message' });
    }
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message.length > MAX_REQUEST_MESSAGE) {
        return sendError(res, 400, 'MESSAGE_TOO_LONG', `The message can be at most ${MAX_REQUEST_MESSAGE} characters`, { field: 'message' });
    }

    try {
        if (!(await isAllowedStudentEmail(pool, entry.email))) {
            return sendError(res, 400, 'EMAIL_DOMAIN_NOT_ALLOWED', 'Students can only use an email address from an allowed domain', { field: 'email' });
        }
        // An active programme from the public list (hidden ones take no new students)
        const programme = typeof body.programme_code === 'string'
            ? (await pool.query("SELECT id FROM programmes WHERE code = $1 AND status = 'active'", [body.programme_code])).rows[0]
            : null;
        if (!programme) return sendError(res, 400, 'INVALID_PROGRAMME', 'Choose a study programme', { field: 'programme_code' });

        try {
            await pool.query(
                `INSERT INTO access_requests (neptun_code, name, email, programme_id, message, language)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [entry.neptun_code, entry.name, entry.email, programme.id, message || null, normalizeLanguage(body.language)]
            );
        } catch (err) {
            // One open request per email and per Neptun code (migration 032)
            if (err.code === '23505' && ['access_requests_open_email_key', 'access_requests_open_neptun_key'].includes(err.constraint)) {
                return sendError(res, 409, 'REQUEST_ALREADY_OPEN', 'A request with this email address or Neptun code is already waiting for the administrator', {
                    field: err.constraint === 'access_requests_open_email_key' ? 'email' : 'neptun_code',
                });
            }
            throw err;
        }
        return res.status(201).json({ success: true });
    } catch (err) {
        console.error('Access request error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not send the request');
    }
});

// --- EMAIL LINK ROUTE ---
// Checks a link from a notification email. It never logs anyone in;
// it only says whether the link is still valid (10 minutes).
router.get('/email-link/:token', (req, res) => {
    const result = checkEmailLink(req.params.token);
    if (!result.valid) {
        return result.reason === 'expired'
            ? sendError(res, 410, 'LINK_EXPIRED', 'This link has expired')
            : sendError(res, 410, 'INVALID_LINK', 'This link is not valid');
    }
    res.json(result);
});

// --- VERIFY ROUTE ---
router.get('/verify/:token', async (req, res) => {
    const { token } = req.params;

    try {
        // Looked up by the token's hash (utils/tokens.js); the link works until verification_expires
        const tokenHash = hashToken(token);
        const result = await pool.query(
            `UPDATE users SET is_verified = true, verification_token = NULL, verification_expires = NULL
             WHERE verification_token = $1 AND verification_expires > now() RETURNING id`,
            [tokenHash]
        );

        if (result.rows.length === 0) {
            // Only someone holding the link learns that it is old rather than wrong
            const expired = await pool.query('SELECT 1 FROM users WHERE verification_token = $1', [tokenHash]);
            if (expired.rows.length > 0) {
                return sendError(res, 410, 'VERIFY_LINK_EXPIRED', 'This verification link has expired. Ask for a new one.');
            }
            return sendError(res, 400, 'INVALID_VERIFY_LINK', 'Invalid or already used verification link');
        }

        res.json({ success: true, message: 'Email verified successfully! You may now close this tab and log in.' });
    } catch (err) {
        console.error(err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Verification failed');
    }
});

// --- LOGIN ROUTE ---
// The order matters (utils/loginLock.js):
// 1. A locked email or IP is refused before anything is looked up, even with the right password.
// 2. No account, a deleted one and a wrong password all get the same 401 and the same bcrypt
//    work (a dummy hash when there is no account), so the answer and its timing say nothing
//    about which emails have accounts. Each one counts as a failure.
// 3. Only after the right password: the failures are cleared, then "verify your email" and
//    "deactivated", which are safe to tell to someone who knows the password.
router.post('/login', async (req, res) => {
    const { email, password } = req.body || {};

    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
        return sendError(res, 400, 'MISSING_FIELDS', 'All fields required');
    }
    const lowerEmail = normalizeEmail(email);
    const ip = clientIp(req);

    try {
        const lock = await loginLockFor(lowerEmail, ip);
        if (lock) {
            return sendError(res, 429, 'LOGIN_LOCKED', 'Too many failed attempts. Try again later, or reset your password.', { params: { minutes: lock.minutes } });
        }

        const user = (await pool.query('SELECT * FROM users WHERE email = $1', [lowerEmail])).rows[0];
        // A deleted account (fixes 1a) never logs in, whatever is typed
        const usable = user && !user.deleted_at;
        const match = await bcrypt.compare(password, usable ? user.password : DUMMY_HASH);
        if (!usable || !match) {
            await recordLoginFailure(lowerEmail, ip);
            return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid credentials');
        }
        await clearLoginFailures(lowerEmail);

        // Checked after the password (see above)
        if (!user.is_verified) {
            return sendError(res, 403, 'EMAIL_NOT_VERIFIED', 'Please verify your email first. Check your inbox!');
        }

        // A removed reviewer or deactivated admin keeps the account (their name stays on their
        // decisions) but can't log in. Checked after the password, so it tells nothing to someone
        // who doesn't know it.
        if (user.deactivated_at) {
            return user.role === 'reviewer'
                ? sendError(res, 403, 'REVIEWER_REMOVED', 'Your reviewer access has been removed')
                : sendError(res, 403, 'ACCOUNT_DEACTIVATED', 'This account has been deactivated');
        }

        // A login session on the server (migration 034), so it can be ended (logout, password
        // reset, deactivation); the 30-minute token carries its id and is renewed by
        // /refresh-token while the user is active
        const session = await createLoginSession(pool, user.id);
        const token = signSessionToken(user, { sid: session.id, sessionStart: session.startedAt });

        res.json({ success: true, token, role: user.role });
    } catch (err) {
        console.error(err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Login failed');
    }
});

// --- REFRESH TOKEN ROUTE ---
// Called by the frontend while the user is active, to replace a token before it expires.
// verifyToken has already checked the token and re-read the user's current role.
// The same login session and its original login time are kept, so a session still ends 8 hours
// after login and can still be ended by the server.
// An acting session (admin round Group 1) stays an acting session: its claims are carried over.
router.post('/refresh-token', verifyToken, (req, res) => {
    const token = signSessionToken(req.user, { sid: req.sessionId, sessionStart: req.sessionStart, acting: req.acting });
    res.json({ success: true, token, role: req.user.role });
});

// --- LOGOUT ROUTE ---
// Ends this login session on the server (migration 034): the token, and every token refreshed from
// it, is refused from now on. Other logins of the same user (another browser) stay open. While the
// admin acts as someone, the session is the admin's own: logging out ends the acting token too, and
// the open acting session is closed in its log. Only with a valid token: an expired one can't log
// out (the frontend logs out just before the token runs out; a missed one ends after 8 hours).
router.post('/logout', verifyToken, async (req, res) => {
    try {
        await inTransaction(async (client) => {
            await endLoginSession(client, req.sessionId, END_REASONS.LOGOUT);
            await client.query('UPDATE acting_sessions SET ended_at = now() WHERE admin_id = $1 AND ended_at IS NULL', [req.actor.id]);
        });
        res.json({ success: true });
    } catch (err) {
        console.error('Logout error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not log out');
    }
});

// --- FORGOT PASSWORD ROUTE ---
const FORGOT_PASSWORD_MESSAGE = 'If that email exists, a reset link has been sent.';

// Creates a reset link (valid RESET_LINK_MINUTES), saves its hash and emails it. Runs AFTER the
// reply has been sent. A new link replaces any earlier one.
const sendResetLink = async (lowerEmail) => {
    const resetToken = newToken();
    const resetExpires = Date.now() + LINK_LIFETIMES.resetMinutes * 60 * 1000; // milliseconds, like the column

    const updated = await pool.query(
        'UPDATE users SET reset_password_token = $1, reset_password_expires = $2 WHERE email = $3 RETURNING preferred_language',
        [hashToken(resetToken), resetExpires, lowerEmail]
    );

    // In the account's saved language
    const resetUrl = `${FRONTEND_URL}/reset-password/${resetToken}`;
    const { subject, html } = buildAccountEmail('resetPassword', updated.rows[0]?.preferred_language, { url: resetUrl, minutes: LINK_LIFETIMES.resetMinutes });
    await sendEmail({ email: lowerEmail, subject, html });
};

router.post('/forgot-password', async (req, res) => {
    const { email } = req.body;
    if (typeof email !== 'string' || !email.trim()) return sendError(res, 400, 'MISSING_FIELDS', 'Email is required');
    const lowerEmail = normalizeEmail(email);

    try {
        // Rate limits, checked BEFORE looking the address up, so known and unknown addresses
        // go through exactly the same steps. Every request counts for its address whether or
        // not an account exists. Over a limit, the reply stays the same but no email is sent.
        const ipAllowed = await takeSlot('forgot_ip', clientIp(req), LIMITS.forgotPerIp);
        const emailAllowed = ipAllowed && await takeSlot('forgot_email', lowerEmail, LIMITS.forgotPerEmail);

        const result = await pool.query('SELECT id FROM users WHERE email = $1', [lowerEmail]);

        // Don't reveal whether the email exists: the same answer, sent at the same moment
        // (right after the lookup) in both cases. The slow part, saving the link and
        // talking to the mail server, happens after the reply.
        res.json({ success: true, message: FORGOT_PASSWORD_MESSAGE });

        if (emailAllowed && result.rows.length > 0) {
            // The reply is already sent, so a failure here can only be logged.
            // The .catch() also covers any error thrown inside sendResetLink.
            sendResetLink(lowerEmail).catch((err) => console.error('Forgot password (after reply) error:', err.message));
        }
    } catch (err) {
        console.error("Forgot password error:", err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Server error');
    }
});

// --- RESEND VERIFICATION ROUTE ---
// A new verification link for an account that has not been verified (the first one was lost or
// has expired). Works like forgot password: the same answer for every address, sent right after
// the lookup, and the email goes out after the reply, so neither the answer nor its timing tells
// whether the address has an account. The new link replaces the old one.
const RESEND_VERIFICATION_MESSAGE = 'If that email belongs to an account that is not verified yet, a new verification link has been sent.';

const resendVerificationLink = async (user) => {
    const token = newToken();
    await pool.query(
        `UPDATE users SET verification_token = $2, verification_expires = now() + make_interval(hours => $3)
         WHERE id = $1 AND is_verified = false`,
        [user.id, hashToken(token), LINK_LIFETIMES.verifyHours]
    );
    await sendVerificationEmail(user.email, user.preferred_language, token);
};

router.post('/resend-verification', async (req, res) => {
    const { email } = req.body || {};
    if (typeof email !== 'string' || !email.trim()) return sendError(res, 400, 'MISSING_FIELDS', 'Email is required');
    const lowerEmail = normalizeEmail(email);

    try {
        // Rate limits first, the same steps for every address (like forgot password)
        const ipAllowed = await takeSlot('resend_verify_ip', clientIp(req), LIMITS.resendPerIp);
        const emailAllowed = ipAllowed && await takeSlot('resend_verify_email', lowerEmail, LIMITS.resendPerEmail);

        // Only an account that can still be verified: not verified, not deleted, not deactivated
        const result = await pool.query(
            `SELECT id, email, preferred_language FROM users
             WHERE email = $1 AND is_verified = false AND deleted_at IS NULL AND deactivated_at IS NULL`,
            [lowerEmail]
        );

        res.json({ success: true, message: RESEND_VERIFICATION_MESSAGE });

        if (emailAllowed && result.rows.length > 0) {
            resendVerificationLink(result.rows[0]).catch((err) => console.error('Resend verification (after reply) error:', err.message));
        }
    } catch (err) {
        console.error('Resend verification error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Server error');
    }
});

// --- RESET PASSWORD ROUTE ---
router.post('/reset-password/:token', async (req, res) => {
    const { token } = req.params;
    const { newPassword } = req.body || {};

    if (typeof newPassword !== 'string' || !newPassword) return sendError(res, 400, 'MISSING_FIELDS', 'New password is required');

    try {
        // 1. Find user by the token's hash (utils/tokens.js) AND ensure the link hasn't expired
        const result = await pool.query(
            'SELECT * FROM users WHERE reset_password_token = $1 AND reset_password_expires > $2',
            [hashToken(token), Date.now()]
        );

        if (result.rows.length === 0) {
            return sendError(res, 400, 'INVALID_RESET_LINK', 'Password reset link is invalid or has expired');
        }

        const user = result.rows[0];
        // The password rule (utils/passwordRules.js); the account's own email may not be the password
        const passwordProblem = checkPassword(newPassword, { email: user.email });
        if (passwordProblem) return sendValidationErrors(res, [{ field: 'newPassword', ...passwordProblem }]);

        // 2. Hash the new password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        // 3. Update password and clear the reset tokens, and end every login session of the user
        //    (another browser, a copied token) in the same transaction: all of it or none of it.
        //    The link is matched again, so two uses of it at the same moment can't both work.
        const changed = await inTransaction(async (client) => {
            const { rowCount } = await client.query(
                `UPDATE users SET password = $1, reset_password_token = NULL, reset_password_expires = NULL
                 WHERE id = $2 AND reset_password_token = $3`,
                [hashedPassword, user.id, hashToken(token)]
            );
            if (rowCount === 0) return false;
            await endAllLoginSessions(client, user.id, END_REASONS.PASSWORD_RESET);
            return true;
        });
        if (!changed) return sendError(res, 400, 'INVALID_RESET_LINK', 'Password reset link is invalid or has expired');
        // 4. "Forgot password" is the way out of a login lock: the email may log in at once
        await clearLoginFailures(normalizeEmail(user.email));

        res.json({ success: true, message: "Password has been successfully reset! You may now log in." });

    } catch (err) {
        console.error("Reset password error:", err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Server error');
    }
});
module.exports = router;