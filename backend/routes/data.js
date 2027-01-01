const express = require('express');
const router = express.Router();
const pool = require('../db');
const verifyToken = require('../middleware/verifyToken');
const requireRole = require('../middleware/requireRole');
const sendError = require('../utils/sendError');
const { sendValidationErrors } = require('../utils/sendError');
const { emailSettingsOf, checkEmailSettingsChange, saveEmailSettings } = require('../utils/emailSettings');
const { COUNTRY_CODES } = require('../utils/countries');
const { periodFor } = require('../utils/applicationPeriod');
const { chooseProgramme, rosterProgrammesOf } = require('../utils/roster');

// Used for the superadmin's "act as" lists (admin round Group 1) — superadmins intentionally excluded.
// Deactivated reviewers are marked, because nobody can act as them.
// Superadmin only: it lists every student's and reviewer's name and email.
router.get('/users', verifyToken, requireRole('superadmin'), async (req, res) => {
    try {
        const result = await pool.query("SELECT id, name, email, role, (deactivated_at IS NOT NULL) AS deactivated FROM users WHERE role != 'superadmin' ORDER BY name");
        res.json({ success: true, users: result.rows });
    } catch (err) {
        sendError(res, 500, 'SERVER_ERROR', 'Fetch users failed');
    }
});

// Save a user's language choice (used for their notification emails).
// Users can only change their own language.
router.put('/users/:id/language', verifyToken, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const language = String(req.body.language || '').slice(0, 2).toLowerCase();

    if (req.user.id !== id) {
        return sendError(res, 403, 'NOT_OWNER', 'You can only change your own language');
    }
    if (!['hu', 'en', 'de'].includes(language)) {
        return sendError(res, 400, 'UNSUPPORTED_LANGUAGE', 'Unsupported language');
    }

    try {
        await pool.query('UPDATE users SET preferred_language = $1 WHERE id = $2', [language, id]);
        res.json({ success: true, language });
    } catch (err) {
        console.error('❌ Language update error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Language update failed');
    }
});

// No role-change route (admin round Group 2): roles come only from invites, so the
// one-reviewer-per-programme and last-admin rules can't be got around.

// The logged-in user's own profile. Takes NO id from the request (no :id, query or body):
// only the id from the checked token, so it can never return another user.
// Explicit columns only: never the password or any token.
router.get('/me', verifyToken, async (req, res) => {
    // Shared lab computers: the browser must not keep a copy of these details
    res.set('Cache-Control', 'no-store');
    try {
        const result = await pool.query('SELECT u.name, u.email, u.role, u.neptun_code FROM users u WHERE u.id = $1', [req.user.id]);
        // verifyToken has just found this user, so a missing row means it was deleted in between
        if (result.rows.length === 0) return sendError(res, 401, 'ACCOUNT_GONE', 'Account no longer exists');
        const user = result.rows[0];

        // A student's programmes are their roster rows (user management Group 1), each saying whether
        // they may apply for it now: a current row (left_at IS NULL, migration 036) of an active
        // programme, while there is a semester a new application would go to
        let programmes = [];
        if (user.role === 'student') {
            const period = await periodFor(pool, { userId: req.user.id });
            const semester = period.submitSemester || period.semester;
            programmes = (await rosterProgrammesOf(pool, req.user.id)).map((p) => ({
                code: p.code, name_en: p.name_en, name_hu: p.name_hu, name_de: p.name_de,
                canApply: !!semester && p.left_at === null && p.status === 'active',
            }));
        }
        res.json({ success: true, user: { ...user, programmes } });
    } catch (err) {
        console.error('Fetch own profile error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Fetch failed');
    }
});

// GET /api/me/email-settings: the logged-in user's daily summary switches, only the ones that apply
// (utils/emailSettings.js). The id comes only from the token.
router.get('/me/email-settings', verifyToken, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const settings = await emailSettingsOf(pool, req.user.id);
        if (!settings) return sendError(res, 401, 'ACCOUNT_GONE', 'Account no longer exists');
        return res.json({ success: true, settings });
    } catch (err) {
        console.error('❌ Email settings error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Fetch failed');
    }
});

// PUT /api/me/email-settings { reviewerSummary?: boolean, committeeSummary?: boolean }: the user's
// own switches only. Not while the admin acts as them (their settings are theirs to choose).
router.put('/me/email-settings', verifyToken, async (req, res) => {
    if (req.acting) return sendError(res, 403, 'NOT_WHILE_ACTING', 'Email settings cannot be changed while acting as someone');
    try {
        const applicable = await emailSettingsOf(pool, req.user.id);
        if (!applicable) return sendError(res, 401, 'ACCOUNT_GONE', 'Account no longer exists');
        const { errors, changes } = checkEmailSettingsChange(req.body, applicable);
        if (errors) return sendValidationErrors(res, errors);
        await saveEmailSettings(pool, req.user.id, changes);
        return res.json({ success: true, settings: await emailSettingsOf(pool, req.user.id) });
    } catch (err) {
        console.error('❌ Email settings save error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not save the email settings');
    }
});

// Study programmes for the request-access form (user management Group 1; registration takes them
// from the roster): public (no login), names in EN/HU/DE
router.get('/programmes', async (req, res) => {
    try {
        // Only active programmes are offered (admin round Group 4: hidden ones are not)
        const result = await pool.query("SELECT code, name_en, name_hu, name_de FROM programmes WHERE status = 'active' ORDER BY code");
        res.json({ success: true, programmes: result.rows });
    } catch (err) {
        console.error('Fetch programmes error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Fetch failed');
    }
});

// Country codes for the application form's institution dropdown: public, codes only
// (the browser shows the names in the user's language). The same list the server checks against.
router.get('/countries', (req, res) => {
    res.json({ success: true, countries: COUNTRY_CODES });
});

// PTE target courses for the application form.
// Students get only the courses of a programme they may apply for (user management Group 1):
// ?programme_id= must be one of their eligible programmes for the semester (checked on the server;
// without it, their only eligible programme). Not eligible: refused.
// And only the current semester's (or, before it starts, the coming one's); between semesters
// none (Group 3). Courses from before semesters (no semester) are never offered.
// Reviewers and the superadmin still get every course for now (while the superadmin acts as a
// student, the student's rule applies); the admin round can narrow this.
router.get('/pte-courses', verifyToken, async (req, res) => {
    try {
        // The catalogue of the semester a new application would go to (the late access's own semester,
        // or the open period's), otherwise the semester the period rule talks about
        const period = req.user.role === 'student' ? await periodFor(pool, { userId: req.user.id }) : null;
        const semester = period ? period.submitSemester || period.semester : null;
        let result;
        if (req.user.role === 'student') {
            const choice = await chooseProgramme(pool, req.user.id, semester ? semester.id : null, req.query.programme_id, { required: false });
            // Not on this semester's list, or only hidden programmes: nothing to choose from (as before
            // for a hidden programme); a programme they may not apply for: refused
            if (choice.error && ['NOT_ON_ROSTER', 'PROGRAMME_HIDDEN'].includes(choice.error[1])) return res.json({ success: true, courses: [] });
            if (choice.error) {
                const [status, code, message, field] = choice.error;
                return sendError(res, status, code, message, { field });
            }
            if (!choice.programme) return res.json({ success: true, courses: [] }); // several programmes, none chosen yet
            result = await pool.query(
                `SELECT c.id, c.course_code, c.course_name, c.credits FROM courses c
                 WHERE c.programme_id = $1 AND c.semester_id = $2 AND c.status = 'active'
                 ORDER BY c.course_code`,
                [choice.programme.id, semester.id]
            );
        } else {
            result = await pool.query('SELECT id, course_code, course_name, credits FROM courses ORDER BY course_code');
        }
        res.json({ success: true, courses: result.rows });
    } catch (err) {
        console.error('Fetch courses error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Fetch failed');
    }
});

module.exports = router;
