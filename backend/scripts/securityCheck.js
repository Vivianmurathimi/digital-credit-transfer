/**
 * Security check for the API (Group 1, Step 10). See docs/SECURITY_TESTS.md.
 *
 * Run against a RUNNING backend:   npm run security-check
 * Other address:                   SECURITY_CHECK_URL=http://localhost:5099 npm run security-check
 *
 * Every request is either read-only or one the server must refuse before it saves anything
 * (also every withdraw request: only refused ones are sent). Section 4d adds two temporary
 * applications of student A (rejected, withdrawn) and deletes them again; section 4e moves the
 * current semester's days, adds a temporary past semester with two applications of A, and puts
 * everything back. Section 4f (reviewer access) adds temporary applications, invites and reviewer
 * accounts, deactivates the test reviewer for a moment, and puts everything back; its few invite
 * emails go only to @security-check.invalid addresses (caught by Mailtrap). Section 4h (decisions)
 * uses a temporary student with such an address, so its decision emails reach nobody real. Sections
 * 6b and 6c (password rule, login lock, email links) use three temporary students with such addresses
 * (two reset emails and one verification email go to them) and remove them; its login failures and locks are deleted at the end and,
 * from an earlier run, at the start. Otherwise
 * the check changes no data and sends no emails. The only exception: the rate-limit
 * checks add rows to rate_limit_hits, and the script deletes exactly those rows at the end
 * (otherwise this computer would stay rate-limited for an hour). Test tokens are signed locally with
 * JWT_SECRET from backend/.env; neither the secret nor the tokens are ever printed.
 */
process.env.DOTENV_CONFIG_QUIET = 'true'; // keep dotenv's startup lines out of the report
require('dotenv').config();

if (process.env.NODE_ENV === 'production') {
    console.error('Refusing to run: NODE_ENV=production. This check is for development and test servers only.');
    process.exit(1);
}

const jwt = require('jsonwebtoken');
const { JWT_SECRET, ALGORITHM, signSessionToken } = require('../config/jwt');
const { CORS_ORIGINS } = require('../config/urls');
const pool = require('../db');
const { removeFixtureCourses } = require('../tests/fixtureCourses');
const minioClient = require('../minio');
const { EVIDENCE_BUCKET, ARCHIVE_BUCKET } = require('../config/buckets');
const { getFileOwner } = require('../utils/fileOwner');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { getApplicationTermData } = require('../utils/getTermData');
const { LIMITS, hashKey, normalizeEmail } = require('../utils/rateLimit');
const { LOGIN_BUCKETS } = require('../utils/loginLock');
const { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } = require('../utils/passwordRules');
const { hashToken, LINK_LIFETIMES } = require('../utils/tokens');

const BASE = (process.env.SECURITY_CHECK_URL || `http://localhost:${process.env.PORT || 5050}`).replace(/\/+$/, '');
const API = `${BASE}/api`;
const FRONTEND_ORIGIN = CORS_ORIGINS[0];
const FORGOT_MESSAGE = 'If that email exists, a reset link has been sent.';
const UNKNOWN_EMAIL = 'nobody@security-check.invalid';

// ---------- login sessions of this run's tokens (migration 034; deleted at the end) ----------
// Every session token names a login_sessions row (sid) that verifyToken checks. tokenFor() makes
// its token at once (the id comes from here) and saves the row in the background; call() waits for
// those rows before it sends anything, so a token is never used before its session exists.
const runSessionIds = new Set();
const pendingSessions = [];
const saveSession = (sid, userId, startedAt) => {
    runSessionIds.add(sid);
    pendingSessions.push(pool.query(
        'INSERT INTO login_sessions (id, user_id, started_at) VALUES ($1, $2, to_timestamp($3))',
        [sid, userId, startedAt]
    ).catch((err) => {
        // A token for an account that no longer exists (the ACCOUNT_GONE case): no session can
        // exist for it, as deleting a user deletes their sessions
        if (err.code !== '23503') throw err;
    }));
};
const sessionsSaved = async () => {
    while (pendingSessions.length) await pendingSessions.shift();
};
// The sid of a token the backend issued at a login in this run, so its row is deleted too
const rememberLoginSession = (path, body) => {
    if (path !== 'login' || typeof body?.token !== 'string') return;
    const sid = jwt.decode(body.token)?.sid;
    if (sid) runSessionIds.add(sid);
};
// The login session row behind a token
const loginSessionOf = async (token) => (await pool.query(
    'SELECT user_id, ended_at, end_reason FROM login_sessions WHERE id = $1::uuid', [jwt.decode(token || '')?.sid || '00000000-0000-0000-0000-000000000000']
)).rows[0];
const cleanupLoginSessions = async () => {
    await Promise.allSettled(pendingSessions);
    if (!runSessionIds.size) return 0;
    const { rowCount } = await pool.query('DELETE FROM login_sessions WHERE id = ANY($1::uuid[])', [[...runSessionIds]]);
    return rowCount;
};

// ---------- rate-limit rows created by this run (deleted at the end) ----------

// The backend sees this script as one of these addresses
const LOCAL_IP_HASHES = ['127.0.0.1', '::1'].map(hashKey);
const testEmailHashes = new Set([hashKey(normalizeEmail(UNKNOWN_EMAIL))]);
let runStartedAt = null; // database time when the run began

const testEmail = (label) => {
    const email = `rl-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@security-check.invalid`;
    testEmailHashes.add(hashKey(normalizeEmail(email)));
    return email;
};

const countHits = async (bucket, hashes) => (await pool.query(
    "SELECT count(*)::int AS hits FROM rate_limit_hits WHERE bucket = $1 AND key_hash = ANY($2) AND hit_at > now() - interval '1 hour'",
    [bucket, hashes]
)).rows[0].hits;

// Clears this computer's IP rows from this run only, so the next test starts with a full quota
const resetOwnIpRows = () => pool.query(
    'DELETE FROM rate_limit_hits WHERE hit_at >= $1 AND key_hash = ANY($2)',
    [runStartedAt, LOCAL_IP_HASHES]
);

// Deletes only rows from this run: this computer's IP and the test addresses, since the start,
// and the login failures and locks this run caused (also for real accounts, e.g. student A's
// wrong-password check), so the next run, or a real login, is never locked by this one
const LOGIN_BUCKET_NAMES = Object.values(LOGIN_BUCKETS);
const cleanupRateLimitRows = async () => {
    if (!runStartedAt) return 0;
    const { rowCount } = await pool.query(
        'DELETE FROM rate_limit_hits WHERE hit_at >= $1 AND (key_hash = ANY($2) OR bucket = ANY($3))',
        [runStartedAt, [...LOCAL_IP_HASHES, ...testEmailHashes], LOGIN_BUCKET_NAMES]
    );
    return rowCount;
};

// At the start: login failures and locks left by an earlier run that stopped half-way (or ran
// less than LOGIN_LOCK_MINUTES ago) for the test addresses, the accounts the check logs in with
// a wrong password and this computer's IP. Otherwise UNKNOWN_EMAIL would start locked.
const clearOldLoginRows = (emails) => pool.query(
    'DELETE FROM rate_limit_hits WHERE bucket = ANY($1) AND key_hash = ANY($2)',
    [LOGIN_BUCKET_NAMES, [...LOCAL_IP_HASHES, ...emails.map((e) => hashKey(normalizeEmail(e)))]]
);

// ---------- drafts of students A and B (put back at the end) ----------

// The drafts tests overwrite A's and B's draft; their real drafts are kept here and restored
let draftBackup = null; // { ids, rows }
const restoreDrafts = async () => {
    if (!draftBackup) return 0;
    const { ids, rows } = draftBackup;
    await pool.query('DELETE FROM application_drafts WHERE student_id = ANY($1)', [ids]);
    for (const r of rows) {
        await pool.query('INSERT INTO application_drafts (student_id, version, data, updated_at) VALUES ($1, $2, $3, $4)',
            [r.student_id, r.version, JSON.stringify(r.data), r.updated_at]);
    }
    draftBackup = null;
    return rows.length;
};

// ---------- section 4e: the active semester's times (put back at the end, also after a crash) ----------
let semesterBackup = null;
const tempSemesterIds = [];
// A semester from Budapest days (admin round Group 4: opening 00:00, closing 23:59; round 2: review
// deadline 14 days after the close, 23:59); closed ones were closed after their last day
const INSERT_SEMESTER_SQL = `INSERT INTO semesters (name, status, applications_open_at, applications_close_at, review_end_at, end_date, closed_at)
    VALUES ($1, $5::varchar, $2::date::timestamp AT TIME ZONE 'Europe/Budapest', ($3::date::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest',
            (($3::date + 14)::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest', $4::date,
            CASE WHEN $5::varchar = 'closed' THEN ($4::date + 1)::timestamp AT TIME ZONE 'Europe/Budapest' END) RETURNING id`;
const restoreSemesters = async () => {
    const done = [];
    if (semesterBackup) {
        const b = semesterBackup;
        semesterBackup = null;
        await pool.query('UPDATE semesters SET applications_open_at = $2, applications_close_at = $3, end_date = $4, close_reason = $5, last_days_warning_days = $6, review_end_at = $7 WHERE id = $1',
            [b.id, b.applications_open_at, b.applications_close_at, b.end_date, b.close_reason, b.last_days_warning_days, b.review_end_at]);
        done.push('semester times put back');
    }
    if (tempSemesterIds.length > 0) {
        // Their applications are removed first (removeTempApplications); then their fixture courses (migration 028)
        await removeFixtureCourses(pool);
        const { rowCount } = await pool.query('DELETE FROM semesters WHERE id = ANY($1)', [tempSemesterIds.splice(0)]);
        done.push(`${rowCount} temporary semester(s) removed`);
    }
    return done.join(', ') || 'nothing to put back';
};

// ---------- temporary applications of sections 4d and 4e (deleted at the end, also after a crash) ----------
const tempApplicationIds = [];
const removeTempApplications = async () => {
    if (tempApplicationIds.length === 0) return 0;
    // Deleting the application also deletes its history (the only way history entries can go)
    const { rowCount } = await pool.query('DELETE FROM applications WHERE id = ANY($1)', [tempApplicationIds.splice(0)]);
    return rowCount;
};

// ---------- section 4f: reviewer access (put back at the end, also after a crash) ----------
// The test reviewer (student B's programme's) is deactivated by an accepted test invite and
// reactivated afterwards; test accounts and invites all use @security-check.invalid addresses.
const TEST_DOMAIN = '@security-check.invalid';
let reviewerBackup = null; // { reviewerId, deactivatedAt, links: [{ id, ended_at }], assignments: [{ id, assigned }] }
const restoreReviewerAccess = async () => {
    if (!reviewerBackup) return 'nothing to put back';
    const b = reviewerBackup;
    reviewerBackup = null;
    await pool.query('DELETE FROM staff_invites WHERE email LIKE $1', [`%${TEST_DOMAIN}`]);
    const testUsers = (await pool.query('SELECT id FROM users WHERE email LIKE $1', [`%${TEST_DOMAIN}`])).rows.map((r) => r.id);
    // Test reviewers' links go first (one main reviewer per programme), then the real reviewer's links and account are put back
    await pool.query("UPDATE users SET deactivated_at = now() WHERE id = ANY($1) AND role = 'reviewer'", [testUsers]);
    await pool.query('DELETE FROM staff_programmes WHERE user_id = ANY($1)', [testUsers]);
    await pool.query('DELETE FROM staff_programmes WHERE user_id = $1 AND NOT (id = ANY($2))', [b.reviewerId, b.links.map((l) => l.id)]);
    // A link put back as current is no longer "ended by deactivation" (migration 025: a rule)
    for (const link of b.links) {
        await pool.query('UPDATE staff_programmes SET ended_at = $2, ended_by_deactivation = (ended_by_deactivation AND $2::timestamptz IS NOT NULL) WHERE id = $1', [link.id, link.ended_at]);
    }
    await pool.query('UPDATE users SET deactivated_at = $2 WHERE id = $1', [b.reviewerId, b.deactivatedAt]);
    for (const a of b.assignments) await pool.query('UPDATE applications SET assigned_reviewer_id = $2 WHERE id = $1', [a.id, a.assigned]);
    await pool.query('DELETE FROM acting_sessions WHERE person_id = ANY($1)', [testUsers]);
    await pool.query('UPDATE applications SET assigned_reviewer_id = NULL WHERE assigned_reviewer_id = ANY($1)', [testUsers]);
    const { rowCount } = await pool.query('DELETE FROM users WHERE id = ANY($1)', [testUsers]);
    return `reviewer #${b.reviewerId} active again, ${rowCount} test account(s) and the test invites removed`;
};

// ---------- section 4h: a temporary student for decisions (deleted at the end, also after a crash) ----------
// Decisions email the student, so section 4h decides only on applications of a temporary student
// whose address ends in @security-check.invalid (Mailtrap catches it; no real student is emailed).
const removeTestStudents = async () => {
    await pool.query('DELETE FROM late_access WHERE email LIKE $1', [`%${TEST_DOMAIN}`]);
    // Section 4ai (user management Group 1): test roster rows and requests for access
    await pool.query('DELETE FROM student_roster WHERE email LIKE $1', [`%${TEST_DOMAIN}`]);
    await pool.query('DELETE FROM access_requests WHERE email LIKE $1', [`%${TEST_DOMAIN}`]);
    const { rows } = await pool.query("SELECT id FROM users WHERE role = 'student' AND email LIKE $1", [`%${TEST_DOMAIN}`]);
    if (rows.length === 0) return 0;
    const ids = rows.map((r) => r.id);
    await pool.query('DELETE FROM acting_sessions WHERE person_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM applications WHERE student_id = ANY($1)', [ids]);
    const { rowCount } = await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
    return rowCount;
};

// A test student on the roster (user management Group 1): registering needs the Neptun code and the
// email on the same current roster row. Stamped with the semester students apply to now, if any
// (information only since migration 036). Removed with the
// test students (removeTestStudents: by the test address).
const addToRoster = async (neptunCode, name, email, programmeId) => pool.query(
    `INSERT INTO student_roster (neptun_code, name, email, programme_id, last_seen_semester_id, source)
     VALUES ($1, $2, lower($3), $4, ${SEMESTER_NOW}, 'manual')
     ON CONFLICT ON CONSTRAINT student_roster_neptun_programme_key DO NOTHING`,
    [neptunCode, name, email, programmeId]
);

// Students A and B with a current roster row for their programme (migration 036: applying needs a
// row with left_at IS NULL; a database seeded before the roster has them only in users.programme_id).
// What the check adds or makes current again is put back exactly at the end (restoreRoster), also
// after a crash.
const rosterChanges = []; // { id, added: true } or { id, leftAt, leftBy: the previous left_at / left_by }
const ensureOnRoster = async (student) => {
    if (!student?.programme_id || !student.neptun_code) return;
    const existing = (await pool.query(
        'SELECT id, left_at, left_by FROM student_roster WHERE neptun_code = $1 AND programme_id = $2', [student.neptun_code, student.programme_id]
    )).rows[0];
    if (existing) {
        if (existing.left_at === null) return;
        rosterChanges.push({ id: existing.id, leftAt: existing.left_at, leftBy: existing.left_by });
        await pool.query('UPDATE student_roster SET left_at = NULL, left_by = NULL WHERE id = $1', [existing.id]);
        return;
    }
    const added = (await pool.query(
        `INSERT INTO student_roster (neptun_code, name, email, programme_id, last_seen_semester_id, source)
         VALUES ($1, $2, lower($3), $4, ${SEMESTER_NOW}, 'manual') RETURNING id`,
        [student.neptun_code, student.name, student.email, student.programme_id]
    )).rows[0];
    rosterChanges.push({ id: added.id, added: true });
};
const restoreRoster = async () => {
    for (const change of rosterChanges.splice(0).reverse()) {
        if (change.added) await pool.query('DELETE FROM student_roster WHERE id = $1', [change.id]);
        else await pool.query('UPDATE student_roster SET left_at = $2, left_by = $3 WHERE id = $1', [change.id, change.leftAt, change.leftBy]);
    }
};

// ---------- section 4r: temporary extra reviewers (deleted at the end, also after a crash) ----------
const STAFF_TEST_PREFIX = 'staff-link-';
const removeTestStaff = async () => {
    const { rows } = await pool.query("SELECT id FROM users WHERE role IN ('reviewer', 'committee') AND email LIKE $1", [`${STAFF_TEST_PREFIX}%${TEST_DOMAIN}`]);
    await pool.query('DELETE FROM staff_invites WHERE email LIKE $1', [`${STAFF_TEST_PREFIX}%${TEST_DOMAIN}`]);
    if (rows.length === 0) return 0;
    const ids = rows.map((r) => r.id);
    await pool.query('DELETE FROM acting_sessions WHERE person_id = ANY($1)', [ids]);
    await pool.query('UPDATE applications SET assigned_reviewer_id = NULL WHERE assigned_reviewer_id = ANY($1)', [ids]);
    const { rowCount } = await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]); // their links go with them
    return rowCount;
};

// ---------- section 4s: a temporary programme for sharing work (deleted at the end, also after a crash) ----------
const SHARING_PROGRAMME_PREFIX = 'SECSHR';
const removeSharingProgramme = async () => {
    const ids = (await pool.query('SELECT id FROM programmes WHERE code LIKE $1', [`${SHARING_PROGRAMME_PREFIX}%`])).rows.map((r) => r.id);
    if (ids.length === 0) return 0;
    await pool.query('DELETE FROM applications WHERE programme_id = ANY($1)', [ids]);
    await removeTestStaff();
    await removeTestStudents();
    await removeFixtureCourses(pool); // the fixtures' courses (migration 028) keep a programme from going
    await pool.query('DELETE FROM courses WHERE programme_id = ANY($1) AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.target_course_id = courses.id)', [ids]);
    // Nothing goes along with a programme any more (migration 029): its links and records first
    for (const table of ['programme_aliases', 'reviewer_reminders', 'committee_reminders', 'staff_programmes', 'staff_invite_programmes', 'student_roster', 'access_requests']) {
        await pool.query(`DELETE FROM ${table} WHERE programme_id = ANY($1)`, [ids]);
    }
    await pool.query('DELETE FROM programmes WHERE id = ANY($1)', [ids]);
    return ids.length;
};

// ---------- section 4l: temporary admins (deleted at the end, also after a crash) ----------
const removeTestAdmins = async () => {
    const { rows } = await pool.query("SELECT id FROM users WHERE role = 'superadmin' AND email LIKE $1", [`%${TEST_DOMAIN}`]);
    await pool.query('DELETE FROM staff_invites WHERE email LIKE $1', [`%${TEST_DOMAIN}`]);
    if (rows.length === 0) return 0;
    const ids = rows.map((r) => r.id);
    await pool.query('DELETE FROM acting_sessions WHERE admin_id = ANY($1)', [ids]);
    const { rowCount } = await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
    return rowCount;
};
let adminBackup = null; // { ids } of real admins that section 4l deactivates for a moment
const restoreAdmin = async () => {
    if (!adminBackup) return;
    await pool.query('UPDATE users SET deactivated_at = NULL WHERE id = ANY($1)', [adminBackup.ids]);
    adminBackup = null;
};

// ---------- the test students' domain (admin round Group 3) ----------
// Registration only accepts listed domains. The run adds @security-check.invalid (reserved, never
// real) to the list and removes it at the end, also after a crash, unless it was there already.
const TEST_STUDENT_DOMAIN = TEST_DOMAIN.slice(1);
let addedTestDomain = false;
const ensureTestDomain = async () => {
    const { rowCount } = await pool.query('INSERT INTO allowed_domains (domain) VALUES ($1) ON CONFLICT (domain) DO NOTHING', [TEST_STUDENT_DOMAIN]);
    if (rowCount > 0) addedTestDomain = true;
};
const removeTestDomain = async () => {
    if (!addedTestDomain) return;
    await pool.query('DELETE FROM allowed_domains WHERE domain = $1', [TEST_STUDENT_DOMAIN]);
    addedTestDomain = false;
};

// ---------- section 4n: a temporary programme, semester and hidden items (put back at the end, also after a crash) ----------
const catalogueBackup = { programmeCodes: [], semesterIds: [], hiddenProgrammes: [], hiddenCourses: [] };
const restoreCatalogue = async () => {
    const b = catalogueBackup;
    if (b.hiddenProgrammes.length) await pool.query("UPDATE programmes SET status = 'active' WHERE id = ANY($1)", [b.hiddenProgrammes.splice(0)]);
    if (b.hiddenCourses.length) await pool.query("UPDATE courses SET status = 'active' WHERE id = ANY($1)", [b.hiddenCourses.splice(0)]);
    if (b.programmeCodes.length) {
        const codes = b.programmeCodes.splice(0);
        await pool.query('DELETE FROM applications WHERE programme_id IN (SELECT id FROM programmes WHERE code = ANY($1))', [codes]);
        await pool.query('DELETE FROM courses WHERE programme_id IN (SELECT id FROM programmes WHERE code = ANY($1))', [codes]);
        for (const table of ['programme_aliases', 'reviewer_reminders', 'committee_reminders', 'staff_programmes', 'staff_invite_programmes', 'student_roster', 'access_requests']) {
            await pool.query(`DELETE FROM ${table} WHERE programme_id IN (SELECT id FROM programmes WHERE code = ANY($1))`, [codes]);
        }
        await pool.query('DELETE FROM programmes WHERE code = ANY($1)', [codes]);
    }
    if (b.semesterIds.length) {
        const ids = b.semesterIds.splice(0);
        await pool.query('DELETE FROM applications WHERE semester_id = ANY($1)', [ids]);
        await pool.query('DELETE FROM courses WHERE semester_id = ANY($1)', [ids]);
        await pool.query('DELETE FROM semesters WHERE id = ANY($1)', [ids]);
    }
};

// ---------- section 4p: a temporary closed semester (put back at the end, also after a crash) ----------
// The real active semester is set to setup for a moment while a temporary 2001 semester is the
// active one and gets closed; afterwards the real one is active again. The close deletes unsent
// drafts, so every draft is saved first and put back afterwards. The PDF book is removed.
const closeBackup = { realActiveId: null, tempSemesterId: null, drafts: null, bookName: null };
const restoreClose = async () => {
    const b = closeBackup;
    if (b.tempSemesterId) {
        if (b.bookName) await minioClient.removeObject(ARCHIVE_BUCKET, b.bookName).catch(() => {});
        await pool.query('DELETE FROM applications WHERE semester_id = $1', [b.tempSemesterId]);
        await removeFixtureCourses(pool);
        await pool.query('DELETE FROM semesters WHERE id = $1', [b.tempSemesterId]);
        b.tempSemesterId = null;
        b.bookName = null;
    }
    if (b.realActiveId) {
        await pool.query("UPDATE semesters SET status = 'active' WHERE id = $1 AND status = 'setup' AND NOT EXISTS (SELECT 1 FROM semesters WHERE status = 'active')", [b.realActiveId]);
        b.realActiveId = null;
    }
    if (b.drafts) {
        for (const d of b.drafts) {
            await pool.query(
                'INSERT INTO application_drafts (student_id, version, data, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (student_id) DO NOTHING',
                [d.student_id, d.version, d.data, d.updated_at]
            );
        }
        b.drafts = null;
    }
};

// ---------- small helpers ----------

const results = { pass: 0, fail: 0, skip: 0 };

const report = (ok, name, detail = '') => {
    results[ok ? 'pass' : 'fail'] += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
    return ok;
};

const skip = (name, why) => {
    results.skip += 1;
    console.log(`SKIP  ${name}  (${why})`);
};

const section = (title) => console.log(`\n== ${title}`);

// Sends one request; returns { status, code, body, headers }
const call = async (method, path, { token, json, headers = {} } = {}) => {
    await sessionsSaved();
    const init = { method, headers: { ...headers } };
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (json !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(json);
    }
    const res = await fetch(`${API}/${path}`, init);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON (e.g. a file) */ }
    rememberLoginSession(path, body);
    return { status: res.status, code: body && body.code, body, headers: res.headers };
};

// Sends a multipart form (the CSV import): fields plus one file
const callForm = async (path, { token, fields = {}, file = null, fileName = 'catalogue.csv' } = {}) => {
    await sessionsSaved();
    const body = new FormData();
    Object.entries(fields).forEach(([key, value]) => body.append(key, String(value)));
    if (file !== null) body.append('file', new Blob([file], { type: 'text/csv' }), fileName);
    const res = await fetch(`${API}/${path}`, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, code: json && json.code, body: json };
};

// Checks status (and code, if given)
const expect = async (name, request, status, code) => {
    const res = await request;
    const ok = res.status === status && (code === undefined || res.code === code);
    report(ok, name, ok ? `${status}${code ? ` ${code}` : ''}` : `got ${res.status} ${res.code || ''}, expected ${status} ${code || ''}`);
    return ok;
};

// Test tokens (never printed)
// The semester students apply in now: the current one, or before it starts the coming one (SQL, Group 3)
// The semester students apply to now: the same order as the period rule (utils/applicationPeriod.js)
const SEMESTER_NOW = `(SELECT id FROM semester_bounds WHERE status = 'active' OR (status = 'setup' AND opens_at > now())
    ORDER BY (status = 'active' AND opens_at <= now() AND closes_at > now()) DESC, (status = 'active' AND opens_at > now()) DESC,
             (status = 'active') DESC, CASE WHEN status = 'active' AND opens_at > now() THEN opens_at END ASC NULLS LAST,
             CASE WHEN status = 'active' THEN closes_at END DESC NULLS LAST, opens_at LIMIT 1)`;

// Whether students can submit now (the application period, admin round Group 5)
const canSubmitNow = (settings) => settings.body?.submission?.canSubmit === true;

// A token with its own login session, as a login would give (the row is saved before the next call)
const sessionFor = (user, startedAt = now()) => {
    const sid = crypto.randomUUID();
    saveSession(sid, user.id, startedAt);
    return sid;
};
const tokenFor = (user) => {
    const startedAt = now();
    return signSessionToken({ id: user.id, role: user.role }, { sid: sessionFor(user, startedAt), sessionStart: startedAt });
};
// An acting session (admin round Group 1), started through the API like the admin dashboard does
const actingTokenFor = async (adminToken, person) => (await call('POST', 'acting/start', { token: adminToken, json: { userId: person.id } })).body?.token;
const now = () => Math.floor(Date.now() / 1000);
const expiredToken = (user) => jwt.sign({ id: user.id, role: user.role, sessionStart: now() - 3600, exp: now() - 60 }, JWT_SECRET, { algorithm: ALGORITHM });
const tooOldToken = (user) => {
    const startedAt = now() - 9 * 3600;
    return signSessionToken({ id: user.id, role: user.role }, { sid: sessionFor(user, startedAt), sessionStart: startedAt });
};
// Tokens whose login session is not right (migration 034): signed with the real secret, so only
// the session check can refuse them
const tokenWithClaims = (claims) => jwt.sign({ sessionStart: now(), ...claims }, JWT_SECRET, { algorithm: ALGORITHM, expiresIn: '30m' });
const wrongSecretToken = (user) => jwt.sign({ id: user.id, role: user.role, sessionStart: now() }, 'not-the-real-secret', { algorithm: ALGORITHM, expiresIn: '30m' });
const unsignedToken = (user) => {
    const part = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${part({ alg: 'none', typ: 'JWT' })}.${part({ id: user.id, role: 'superadmin', sessionStart: now(), exp: now() + 1800 })}.`;
};

// ---------- test data (read-only) ----------

// Who uploaded each evidence file, from the file tags in MinIO
const listFileOwners = async () => {
    const names = await new Promise((resolve, reject) => {
        const found = [];
        const stream = minioClient.listObjects(EVIDENCE_BUCKET, '', true);
        stream.on('data', (obj) => found.push(obj.name));
        stream.on('end', () => resolve(found));
        stream.on('error', reject);
    });
    const byOwner = new Map();
    for (const name of names) {
        const { ownerId } = await getFileOwner(name);
        if (ownerId) byOwner.set(ownerId, [...(byOwner.get(ownerId) || []), name]);
    }
    return byOwner;
};

const loadTestData = async () => {
    // A reviewer's programme: the one they are the current main reviewer of (staff_programmes, round 2 Group 1)
    const users = (await pool.query(
        `SELECT u.id, u.role, u.email, u.name, u.neptun_code, u.deactivated_at,
                -- a student's programme: their current roster row (migration 036), else a row that left,
                -- else (a database seeded before the roster) the old users.programme_id
                COALESCE((SELECT r.programme_id FROM student_roster r WHERE u.role = 'student' AND r.neptun_code = u.neptun_code
                          ORDER BY (r.left_at IS NULL) DESC, r.id LIMIT 1),
                         u.programme_id,
                         (SELECT sp.programme_id FROM staff_programmes sp
                          WHERE sp.user_id = u.id AND sp.role = 'main' AND sp.ended_at IS NULL ORDER BY sp.id LIMIT 1)) AS programme_id
         FROM users u ORDER BY u.id`
    )).rows;
    // The programmes students can choose (a hidden one is not offered, e.g. an emptied duplicate)
    const programmeCodes = (await pool.query("SELECT code FROM programmes WHERE status = 'active' ORDER BY code")).rows.map((p) => p.code);
    const apps = (await pool.query('SELECT id, student_id FROM applications ORDER BY id')).rows;
    const filesByOwner = await listFileOwners();

    const activeReviewers = users.filter((u) => u.role === 'reviewer' && !u.deactivated_at);
    const admin = users.find((u) => u.role === 'superadmin');
    // Student B: has an application and a tagged file. Student A: another student with a tagged file,
    // preferably in a DIFFERENT programme, so the cross-programme checks can run.
    // Without such a pair those checks are reported as SKIP (counted in the total), never left out silently.
    const students = users.filter((u) => u.role === 'student' && filesByOwner.has(u.id));
    const candidatesB = students.filter((u) => apps.some((a) => a.student_id === u.id));
    const pairs = candidatesB.flatMap((b) => students.filter((a) => a.id !== b.id).map((a) => ({ a, b })));
    const pair = pairs.find(({ a, b }) => a.programme_id !== b.programme_id) || pairs[0];
    const studentA = pair?.a;
    const studentB = pair?.b;

    // Reviewers only see their own programme (reviewer Group 2): "the reviewer" is student B's
    // programme's reviewer; student A's programme's reviewer (if any) is used for A's applications
    const reviewer = studentB && activeReviewers.find((u) => u.programme_id === studentB.programme_id);
    const reviewerOfA = studentA && studentA.programme_id !== studentB?.programme_id
        ? activeReviewers.find((u) => u.programme_id === studentA.programme_id) || null
        : null;

    const missing = [];
    if (!reviewer) missing.push("an active reviewer for student B's programme");
    if (!admin) missing.push('a superadmin account');
    if (!studentB) missing.push('a student with an application and an uploaded file (student B)');
    if (!studentA) missing.push('a second student with an uploaded file (student A)');
    if (missing.length) {
        console.error(`Cannot run: the database needs ${missing.join(', ')}.`);
        process.exit(1);
    }

    return {
        reviewer,
        reviewerOfA,
        admin,
        studentA,
        studentB,
        appOfB: apps.find((a) => a.student_id === studentB.id),
        fileOfB: filesByOwner.get(studentB.id)[0],
        fileOfA: filesByOwner.get(studentA.id)[0],
        filesOfA: filesByOwner.get(studentA.id),
        goneUser: { id: Math.max(...users.map((u) => u.id)) + 100000, role: 'student' },
        programmeCodes,
    };
};

// ---------- the checks ----------

const run = async () => {
    try {
        await fetch(`${API}/settings/status`);
    } catch {
        console.error(`Cannot reach the backend at ${BASE}. Start it first (or set SECURITY_CHECK_URL).`);
        process.exit(1);
    }

    runStartedAt = (await pool.query('SELECT now() AS t')).rows[0].t;
    await ensureTestDomain();
    const d = await loadTestData();
    await clearOldLoginRows([UNKNOWN_EMAIL, d.studentA.email]);
    await ensureOnRoster(d.studentA);
    await ensureOnRoster(d.studentB);
    const A = tokenFor(d.studentA);
    const B = tokenFor(d.studentB);
    let R = tokenFor(d.reviewer); // made again in 4f: a removal ends the reviewer's login sessions
    let S = tokenFor(d.admin); // made again in 4l: when the race deactivates this admin, its login sessions end
    const fileB = encodeURIComponent(d.fileOfB);

    console.log(`Security check against ${BASE}`);
    console.log(`Test users: student A #${d.studentA.id}, student B #${d.studentB.id}, reviewer #${d.reviewer.id}, superadmin #${d.admin.id}`);
    if (d.studentA.programme_id === d.studentB.programme_id) {
        console.log('WARNING: no two students with files in DIFFERENT programmes, so the cross-programme checks will be SKIPPED.');
        console.log('         Run "npm run seed:dev" (development) to create one student per programme.');
    }

    section('1. No token -> 401 NO_TOKEN');
    const protectedRoutes = [
        ['GET', 'applications/mine'], ['GET', 'applications'], ['GET', `applications/student/${d.studentB.id}`],
        ['POST', 'applications'], ['PUT', `applications/${d.appOfB.id}/status`], ['PUT', `applications/${d.appOfB.id}/resubmit`],
        ['POST', 'uploads'], ['GET', `uploads/${fileB}`], ['DELETE', `uploads/${fileB}`],
        ['GET', 'users'], ['GET', 'users/staff'], ['PUT', `users/${d.studentB.id}/language`],
        ['GET', 'pte-courses'], ['GET', 'settings/status'],
        ['GET', 'archive'], ['POST', 'archive/generate'], ['GET', 'archive/x.pdf/download'],
        ['POST', 'refresh-token'], ['GET', 'me'],
        ['POST', 'users/invites'], ['GET', 'users/invites'], ['POST', 'users/invites/1/resend'],
        ['DELETE', 'users/invites/1'], ['PUT', `users/${d.reviewer.id}/remove-reviewer`], ['PUT', `users/${d.admin.id}/deactivate-admin`],
        ['GET', 'reviewer/applications'], ['GET', 'reviewer/applications/1'],
        ['POST', 'acting/start'], ['POST', 'acting/exit'], ['GET', 'admin/reviewer-overview'],
    ];
    for (const [method, path] of protectedRoutes) {
        await expect(`${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
    }

    section('2. Bad tokens -> 401');
    await expect('Expired token', call('GET', 'applications/mine', { token: expiredToken(d.studentA) }), 401, 'TOKEN_EXPIRED');
    await expect('Token signed with the wrong secret', call('GET', 'applications/mine', { token: wrongSecretToken(d.studentA) }), 401, 'INVALID_TOKEN');
    await expect('Unsigned token (alg "none") claiming superadmin', call('GET', 'users', { token: unsignedToken(d.studentA) }), 401, 'INVALID_TOKEN');
    await expect('Session older than 8 hours', call('GET', 'applications/mine', { token: tooOldToken(d.studentA) }), 401, 'SESSION_TOO_OLD');
    // Login sessions on the server (migration 034): the token's sid must name an open session of this user
    const plainA = { id: d.studentA.id, role: 'student' };
    await expect('A token without a session id (issued before sessions existed)', call('GET', 'applications/mine', { token: tokenWithClaims(plainA) }), 401, 'SESSION_ENDED');
    await expect('A session id that is not one', call('GET', 'applications/mine', { token: tokenWithClaims({ ...plainA, sid: 'abc' }) }), 401, 'SESSION_ENDED');
    await expect('A session id that does not exist', call('GET', 'applications/mine', { token: tokenWithClaims({ ...plainA, sid: crypto.randomUUID() }) }), 401, 'SESSION_ENDED');
    const sidOfB = jwt.decode(B).sid;
    await expect('Another user\'s session id', call('GET', 'applications/mine', { token: tokenWithClaims({ ...plainA, sid: sidOfB }) }), 401, 'SESSION_ENDED');
    {
        const T = tokenFor(d.studentA);
        await sessionsSaved(); // the rows below are changed directly, so they must exist first
        await expect('A fresh token with its own session works', call('GET', 'applications/mine', { token: T }), 200);
        await pool.query("UPDATE login_sessions SET ended_at = now(), end_reason = 'logout' WHERE id = $1", [jwt.decode(T).sid]);
        await expect('The same token once its session has ended', call('GET', 'applications/mine', { token: T }), 401, 'SESSION_ENDED');
        const R1 = tokenFor(d.studentA);
        const renewed = await call('POST', 'refresh-token', { token: R1 });
        const [before, after] = [jwt.decode(R1), jwt.decode(renewed.body?.token || '')];
        report(renewed.status === 200 && after?.sid === before.sid && after?.sessionStart === before.sessionStart,
            'Refresh keeps the same session id and login time', `${renewed.status}`);
        await expect('The refreshed token works', call('GET', 'applications/mine', { token: renewed.body?.token }), 200);
        // The database decides the 8-hour limit: a token claiming a recent login does not help
        const L = tokenFor(d.studentA);
        await sessionsSaved();
        await pool.query("UPDATE login_sessions SET started_at = now() - interval '9 hours' WHERE id = $1", [jwt.decode(L).sid]);
        await expect('A session that started over 8 hours ago (by the database), token says recent', call('GET', 'applications/mine', { token: L }), 401, 'SESSION_TOO_OLD');
    }
    await expect('Token of a deleted account', call('GET', 'pte-courses', { token: tokenFor(d.goneUser) }), 401, 'ACCOUNT_GONE');
    await expect('Malformed Authorization header', call('GET', 'pte-courses', { headers: { Authorization: 'Bearer' } }), 401, 'NO_TOKEN');

    section('3. Wrong role -> 403 FORBIDDEN_ROLE');
    await expect('Student: all applications', call('GET', 'applications', { token: A }), 403, 'FORBIDDEN_ROLE');
    await expect('Student: change an application status', call('PUT', `applications/${d.appOfB.id}/status`, { token: A, json: { status: 'approved' } }), 403, 'FORBIDDEN_ROLE');
    await expect('Student: user list', call('GET', 'users', { token: A }), 403, 'FORBIDDEN_ROLE');
    await expect('Student: term archive', call('GET', 'archive', { token: A }), 403, 'FORBIDDEN_ROLE');
    await expect('Reviewer: staff list', call('GET', 'users/staff', { token: R }), 403, 'FORBIDDEN_ROLE');
    await expect('Reviewer: generate a term book', call('POST', 'archive/generate', { token: R, json: { from: '2025-01-01', to: '2025-06-30' } }), 403, 'FORBIDDEN_ROLE');
    await expect('Reviewer: upload as a student', call('POST', 'uploads', { token: R }), 403, 'FORBIDDEN_ROLE');
    await expect('Reviewer: invite a reviewer', call('POST', 'users/invites', { token: R, json: { email: 'x@security-check.invalid', role: 'reviewer', programme_code: d.programmeCodes[0] } }), 403, 'FORBIDDEN_ROLE');
    await expect('Reviewer: list invites', call('GET', 'users/invites', { token: R }), 403, 'FORBIDDEN_ROLE');
    await expect('Reviewer: remove a reviewer', call('PUT', `users/${d.reviewer.id}/remove-reviewer`, { token: R }), 403, 'FORBIDDEN_ROLE');
    await expect('Student: invite a reviewer', call('POST', 'users/invites', { token: A, json: { email: 'x@security-check.invalid', role: 'reviewer', programme_code: d.programmeCodes[0] } }), 403, 'FORBIDDEN_ROLE');
    await expect('Superadmin: student-only "my applications"', call('GET', 'applications/mine', { token: S }), 403, 'FORBIDDEN_ROLE');
    await expect('Superadmin: submit an application', call('POST', 'applications', { token: S, json: {} }), 403, 'FORBIDDEN_ROLE');

    section('4. Student A vs student B -> refused');
    await expect("A reads B's applications", call('GET', `applications/student/${d.studentB.id}`, { token: A }), 403, 'FORBIDDEN_ROLE');
    await expect("A changes B's language", call('PUT', `users/${d.studentB.id}/language`, { token: A, json: { language: 'en' } }), 403, 'NOT_OWNER');
    await expect("A resubmits B's application", call('PUT', `applications/${d.appOfB.id}/resubmit`, { token: A, json: { student_resubmit_note: 'x', new_files: '' } }), 403, 'NOT_OWNER');
    const readRefused = await expect("A opens B's file", call('GET', `uploads/${fileB}`, { token: A }), 403, 'NOT_OWNER');

    // These two would really change data if the ownership check were broken,
    // so they only run once the read-only ownership check above has passed
    if (!readRefused) {
        skip("A deletes B's file", 'ownership check failed above; not risking B\'s file');
        skip("A submits an application with B's file", 'ownership check failed above; not risking a real submission');
    } else {
        await expect("A deletes B's file", call('DELETE', `uploads/${fileB}`, { token: A }), 403, 'NOT_OWNER');
        const settings = await call('GET', 'settings/status', { token: A });
        if (!canSubmitNow(settings)) {
            skip("A submits an application with B's file", `submissions aren't possible now (${settings.body?.submission?.state || 'closed'}), so the server stops earlier`);
        } else {
            // A's own programme's courses, those A has NOT applied for first: the submit tests must not
            // run into the one-active-application rule (Group 6), which is tested on its own further down
            const appliedByA = new Set((await pool.query(
                "SELECT target_course_code FROM applications WHERE student_id = $1 AND status = ANY($2) AND target_course_code IS NOT NULL",
                [d.studentA.id, ['pending', 'needs_info', 'approved']]
            )).rows.map((r) => r.target_course_code));
            const ownWithCodes = (await pool.query(`SELECT id, course_code FROM courses WHERE programme_id = $1 AND semester_id = ${SEMESTER_NOW} ORDER BY id`, [d.studentA.programme_id])).rows;
            const ownCourses = [
                ...ownWithCodes.filter((c) => !appliedByA.has(c.course_code.replace(/\s/g, '').toUpperCase())),
                ...ownWithCodes.filter((c) => appliedByA.has(c.course_code.replace(/\s/g, '').toUpperCase())),
            ].map((c) => c.id);
            const otherCourses = (await pool.query(
                'SELECT id FROM courses WHERE programme_id IS DISTINCT FROM $1 ORDER BY id', [d.studentA.programme_id]
            )).rows.map((c) => c.id);
            // Every submit below uses B's file (as evidence AND as grading file): if a field or course
            // check were ever broken, the file check still refuses, so these tests can never save an application
            const validForm = (overrides = {}) => ({
                institutions: [{ name: 'Security Check University', country: 'AT', grading_file: d.fileOfB }],
                // 60 ECTS: never a credit gap. B's file is also the syllabus, so the syllabus rule is met
                fulfilled_courses: [{ institution: 0, course_name: 'Security check', course_code: 'SC-1', credits: 60, credit_system: 'ECTS', grade: 'A', file: d.fileOfB, syllabus_file: d.fileOfB }],
                target_course_ids: ownCourses.slice(0, 1),
                ...overrides,
            });
            const submitForm = (body) => call('POST', 'applications', { token: A, json: body });
            const submitAs = (targetIds) => {
                const body = validForm({ target_course_ids: targetIds });
                if (targetIds === undefined) delete body.target_course_ids;
                return submitForm(body);
            };

            // Compatibility probe. Every submit test relies on the server reading the same fields as
            // this script (B's file only refuses if the server sees it). An outdated backend once saved
            // such requests. This probe is refused by EVERY version (empty target list), but only the
            // current code reports both problems with their paths; otherwise no submit test runs.
            const probe = await submitForm({
                institutions: [{ name: 'Probe University', country: 'XX', grading_file: d.fileOfB }],
                fulfilled_courses: [{ institution: 0, course_name: 'Probe', credits: 60, credit_system: 'ECTS', grade: 'A', file: d.fileOfB, syllabus_file: d.fileOfB }],
                target_course_ids: [],
                student_note: 'x'.repeat(2001),
            });
            const probeCodes = (probe.body?.errors || []).map((e) => `${e.field} ${e.code}`);
            // The newest rule (note limit, Group 7) must be there too, so an outdated server never passes
            const serverIsCurrent = probe.status === 400
                && probeCodes.includes('institutions[0].country INVALID_COUNTRY')
                && probeCodes.includes('target_course_ids INVALID_TARGET_COURSES')
                && probeCodes.includes('student_note NOTE_TOO_LONG');
            report(serverIsCurrent, 'The backend runs the current code (compatibility probe)', serverIsCurrent ? 'submit tests will run' : `${probe.status} ${probe.code}: RESTART THE BACKEND`);
            if (!serverIsCurrent) {
                console.log('WARNING: the backend answers like older code. All submit tests are SKIPPED, so nothing can be saved.');
                console.log('         Restart the backend (Ctrl+C, then node server.js) and run the check again.');
                skip('All submit tests', 'the backend runs older code (see the probe above)');
            } else {
            const withBsFile = await submitAs(ownCourses.slice(0, 1));
            report(withBsFile.status === 403 && withBsFile.code === 'FILES_NOT_OWNED', "A submits an application with B's file", `${withBsFile.status} ${withBsFile.code}`);
            const filePaths = (withBsFile.body?.errors || []).map((e) => e.field).sort().join(', ');
            report(filePaths === 'fulfilled_courses[0].file, fulfilled_courses[0].syllabus_file, institutions[0].grading_file',
                "B's file is reported at every place it was used (transcript, syllabus, grading file)", filePaths || 'no field paths');
            if (withBsFile.code === 'FILES_NOT_OWNED') {
                // Someone else's file and a file that doesn't exist must look identical, so the submit
                // route can't be used to find out which file names exist. (Runs only after the lines above
                // proved the file check refuses.)
                const missing = `no-such-file-${Date.now()}.pdf`;
                const withMissingFile = await submitForm(validForm({
                    institutions: [{ name: 'Security Check University', country: 'AT', grading_file: missing }],
                    fulfilled_courses: [{ institution: 0, course_name: 'Security check', course_code: 'SC-1', credits: 60, credit_system: 'ECTS', grade: 'A', file: missing, syllabus_file: missing }],
                }));
                const strip = (r) => JSON.stringify({ status: r.status, ...r.body });
                report(strip(withMissingFile) === strip(withBsFile),
                    "Someone else's file and a missing file get the identical answer", `${withMissingFile.status} ${withMissingFile.code}`);

                // A's own upload, removed from storage the way the clean-up of unused files removes it
                // (utils/fileCleanup.js), then named in a submit: refused like a missing file, at every
                // place it is named. The file check runs in the transaction that would save the
                // application, under the file-use lock, so a file deleted just before can never be saved
                // into an application. B's grading file stays in the form as the safety net.
                const upload = new FormData();
                upload.append('file', new Blob([Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(55, 0x20)])], { type: 'application/pdf' }), 'cleaned-up.pdf');
                const uploaded = await fetch(`${API}/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${A}` }, body: upload })
                    .then((r) => r.json()).catch(() => null);
                if (uploaded?.fileName) {
                    await minioClient.removeObject(EVIDENCE_BUCKET, uploaded.fileName);
                    const removedFile = await submitForm(validForm({
                        institutions: [{ name: 'Security Check University', country: 'AT', grading_file: d.fileOfB }],
                        fulfilled_courses: [{ institution: 0, course_name: 'Security check', course_code: 'SC-1', credits: 60, credit_system: 'ECTS', grade: 'A', file: uploaded.fileName, syllabus_file: uploaded.fileName }],
                    }));
                    const removedPaths = (removedFile.body?.errors || []).filter((e) => e.code === 'FILES_NOT_OWNED').map((e) => e.field).sort().join(', ');
                    report(removedFile.status === 403 && removedPaths === 'fulfilled_courses[0].file, fulfilled_courses[0].syllabus_file, institutions[0].grading_file',
                        "A's own file, deleted from storage just before the submit (as the clean-up does): refused at every place", `${removedFile.status} ${removedPaths || removedFile.code}`);
                } else {
                    skip("A's own file, deleted from storage just before the submit", 'the test upload did not work');
                }
            } else {
                skip("Someone else's file and a missing file get the identical answer", 'the file check did not refuse above; not risking a real submission');
            }

            // Several mistakes at once: all reported, each under its own field
            const threeMistakes = await submitForm(validForm({
                institutions: [{ name: 'Security Check University', country: 'XX', grading_file: d.fileOfB }],
                fulfilled_courses: [{ institution: 0, course_name: 'Security check', credits: 0, credit_system: 'ECTS', file: d.fileOfB }],
            }));
            const mistakePaths = (threeMistakes.body?.errors || []).map((e) => `${e.field} ${e.code}`).join(', ');
            report(threeMistakes.status === 400
                && mistakePaths === 'institutions[0].country INVALID_COUNTRY, fulfilled_courses[0].grade INVALID_GRADE, fulfilled_courses[0].credits INVALID_CREDITS'
                && threeMistakes.code === threeMistakes.body.errors[0].code && threeMistakes.body.field === threeMistakes.body.errors[0].field,
                'Three mistakes in one submit: all three reported with their fields', mistakePaths || `${threeMistakes.status} ${threeMistakes.code}`);
            // --- Group 4: every field rule, proven from both sides (B's file stays the safety net) ---
            const inst = (o = {}) => ({ name: 'Security Check University', country: 'AT', grading_file: d.fileOfB, ...o });
            const row = (o = {}) => ({ institution: 0, course_name: 'Security check', course_code: 'SC-1', credits: 5, credit_system: 'ECTS', grade: 'A', file: d.fileOfB, syllabus_file: d.fileOfB, ...o });
            const formWith = ({ institutions = [inst()], rows = [row()] } = {}) => validForm({ institutions, fulfilled_courses: rows });
            // Refused with this code at this path; the first error is also at the top level
            const fieldError = async (name, body, path, code, params) => {
                const r = await submitForm(body);
                const hit = (r.body?.errors || []).find((e) => e.field === path && e.code === code);
                const paramsOk = !params || JSON.stringify(hit?.params) === JSON.stringify(params);
                const topOk = r.body?.code === r.body?.errors?.[0]?.code && r.body?.field === r.body?.errors?.[0]?.field;
                report(r.status === 400 && !!hit && paramsOk && topOk, name,
                    hit ? `${path} ${code}${hit.params ? ' ' + JSON.stringify(hit.params) : ''}` : `${r.status} ${JSON.stringify((r.body?.errors || []).map((e) => `${e.field} ${e.code}`))}`);
            };
            // Valid on every field: gets past all field rules and stops at the file check (B's file)
            const passesFields = async (name, body) => {
                const r = await submitForm(body);
                report(r.status === 403 && r.code === 'FILES_NOT_OWNED', name, `${r.status} ${r.code}: past all field rules`);
            };

            await fieldError('Credits as text "5"', formWith({ rows: [row({ credits: '5' })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS', { max: 60 });
            await fieldError('Credits 0', formWith({ rows: [row({ credits: 0 })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS');
            await fieldError('Credits -1', formWith({ rows: [row({ credits: -1 })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS');
            await fieldError('Credits 2.3 (not a 0.5 step)', formWith({ rows: [row({ credits: 2.3 })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS');
            await fieldError('60.5 ECTS (max 60)', formWith({ rows: [row({ credits: 60.5 })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS', { max: 60 });
            await fieldError('30.5 US credit hours (max 30)', formWith({ rows: [row({ credits: 30.5, credit_system: 'US_CREDIT_HOURS' })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS', { max: 30 });
            await fieldError('120.5 UK credits (max 120)', formWith({ rows: [row({ credits: 120.5, credit_system: 'UK_CATS' })] }), 'fulfilled_courses[0].credits', 'INVALID_CREDITS', { max: 120 });
            await passesFields('Exactly 60 ECTS is allowed', formWith({ rows: [row({ credits: 60 })] }));
            await passesFields('Exactly 30 US credit hours is allowed', formWith({ rows: [row({ credits: 30, credit_system: 'US_CREDIT_HOURS' })] }));
            await passesFields('Exactly 120 UK credits is allowed', formWith({ rows: [row({ credits: 120, credit_system: 'UK_CATS' })] }));
            await passesFields('2.5 ECTS (a half step) is allowed', formWith({ rows: [row({ credits: 2.5 })] }));
            await fieldError('No credit system', formWith({ rows: [row({ credit_system: '' })] }), 'fulfilled_courses[0].credit_system', 'INVALID_CREDIT_SYSTEM');
            await fieldError('Unknown credit system', formWith({ rows: [row({ credit_system: 'POINTS' })] }), 'fulfilled_courses[0].credit_system', 'INVALID_CREDIT_SYSTEM');
            await fieldError('"Other" without a name', formWith({ rows: [row({ credit_system: 'OTHER' })] }), 'fulfilled_courses[0].credit_system_other', 'INVALID_CREDIT_SYSTEM_OTHER');
            await passesFields('An "Other" name sent with ECTS is accepted (and ignored)', formWith({ rows: [row({ credit_system_other: 'Ignored points' })] }));
            await fieldError('Institution without a name', formWith({ institutions: [inst({ name: '  ' })] }), 'institutions[0].name', 'INVALID_INSTITUTION_NAME');
            await fieldError('Institution without a country', formWith({ institutions: [inst({ country: '' })] }), 'institutions[0].country', 'INVALID_COUNTRY');
            await fieldError('Institution with country code XX', formWith({ institutions: [inst({ country: 'XX' })] }), 'institutions[0].country', 'INVALID_COUNTRY');
            await fieldError('Institution without a grading document', formWith({ institutions: [inst({ grading_file: '' })] }), 'institutions[0].grading_file', 'GRADING_FILE_MISSING');
            await fieldError('Same institution twice (other case and spaces)', formWith({ institutions: [inst(), inst({ name: '  security CHECK   university ' })], rows: [row(), row({ institution: 1 })] }), 'institutions[1].name', 'DUPLICATE_INSTITUTION');
            await fieldError('Institution no course uses', formWith({ institutions: [inst(), inst({ name: 'Unused University' })] }), 'institutions[1].name', 'INSTITUTION_UNUSED');
            await fieldError('Row pointing to a missing institution', formWith({ rows: [row({ institution: 5 })] }), 'fulfilled_courses[0].institution', 'INVALID_INSTITUTION_CHOICE');
            await fieldError('Row without a course name', formWith({ rows: [row({ course_name: '' })] }), 'fulfilled_courses[0].course_name', 'INVALID_COURSE_NAME');
            await fieldError('Row without a grade', formWith({ rows: [row({ grade: '' })] }), 'fulfilled_courses[0].grade', 'INVALID_GRADE');
            await fieldError('Grade of 21 characters', formWith({ rows: [row({ grade: 'g'.repeat(21) })] }), 'fulfilled_courses[0].grade', 'INVALID_GRADE', { max: 20 });
            await fieldError('Row without evidence', formWith({ rows: [row({ file: '' })] }), 'fulfilled_courses[0].file', 'EVIDENCE_MISSING');
            await fieldError('11 institutions (limit 10)', formWith({ institutions: Array.from({ length: 11 }, (_, i) => inst({ name: `University ${i}` })) }), 'institutions', 'INVALID_INSTITUTIONS', { max: 10 });
            await fieldError('21 course rows (limit 20)', formWith({ rows: Array(21).fill(row()) }), 'fulfilled_courses', 'INVALID_FULFILLED_COURSES', { max: 20 });
            // Nothing the student typed comes back in an error answer
            const marker = `ECHO-MARKER-${Date.now()}`;
            const echoed = await submitForm(formWith({ institutions: [inst({ name: marker + 'x'.repeat(200) })], rows: [row({ grade: marker })] }));
            report(echoed.status === 400 && !JSON.stringify(echoed.body).includes('ECHO-MARKER'), 'Error answers never repeat what the student typed', `${echoed.status}, ${echoed.body?.errors?.length} errors, no typed text`);
            // --- Group 5: syllabus rule (B's file stays the transcript, so nothing can be saved) ---
            const noSyllabus = (o = {}) => row({ syllabus_file: undefined, ...o });
            const syllabusPaths = async (name, body, expected) => {
                const r = await submitForm(body);
                const got = (r.body?.errors || []).filter((e) => e.code === 'SYLLABUS_REQUIRED').map((e) => e.field).join(', ');
                report(r.status === 400 && got === expected, name, got ? `SYLLABUS_REQUIRED at ${got}` : `${r.status} ${r.code}`);
            };
            await syllabusPaths('Two courses combined without syllabi', formWith({ rows: [noSyllabus({ credits: 60 }), noSyllabus({ credits: 60 })] }),
                'fulfilled_courses[0].syllabus_file, fulfilled_courses[1].syllabus_file');
            await syllabusPaths('Credits lower than the PTE course (ECTS), no syllabus', formWith({ rows: [noSyllabus({ credits: 0.5 })] }), 'fulfilled_courses[0].syllabus_file');
            await syllabusPaths('Credits not comparable (US credit hours), no syllabus', formWith({ rows: [noSyllabus({ credits: 3, credit_system: 'US_CREDIT_HOURS' })] }), 'fulfilled_courses[0].syllabus_file');
            await syllabusPaths('Two courses: only the one without a syllabus is reported', formWith({ rows: [row({ credits: 60 }), noSyllabus({ credits: 60 })] }), 'fulfilled_courses[1].syllabus_file');
            await passesFields('Enough ECTS from one course: no syllabus needed', formWith({ rows: [noSyllabus({ credits: 60 })] }));
            await expect('Old request shape (fulfilled_courses_json) is refused',
                submitForm({ fulfilled_courses_json: [{ course_name: 'x', file: d.fileOfB }], target_course_ids: ownCourses.slice(0, 1) }), 400, 'INVALID_INSTITUTIONS');
            if (otherCourses.length === 0) {
                skip("Submit with another programme's course", 'there is only one programme with courses');
            } else {
                await expect("Submit with another programme's course", submitAs([otherCourses[0]]), 400, 'COURSE_NOT_IN_PROGRAMME');
                await expect('Submit with two PTE courses (one per application)', submitAs([ownCourses[0], otherCourses[0]]), 400, 'INVALID_TARGET_COURSES');
            }
            await expect('Submit with a course id that does not exist', submitAs([2147483000]), 400, 'COURSE_NOT_IN_PROGRAMME');
            // DB cleanup 1: the course must be of the semester students apply to, and offered (temporary courses of A's programme)
            const tempCourse = async (semesterSql, status) => (await pool.query(
                `INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($1, ${semesterSql}, $2, 'Security check temporary', 3, $3) RETURNING id`,
                [d.studentA.programme_id, `SECTC${status === 'hidden' ? 'H' : 'S'}${Date.now().toString(36)}`.toUpperCase().slice(0, 20), status]
            )).rows[0].id;
            const otherSemesterCourse = await tempCourse('NULL', 'active');
            const hiddenCourse = await tempCourse(SEMESTER_NOW, 'hidden');
            try {
                await expect("Submit with a course of A's programme in another semester", submitAs([otherSemesterCourse]), 400, 'COURSE_NOT_IN_PROGRAMME');
                await expect("Submit with a hidden course of A's programme", submitAs([hiddenCourse]), 400, 'COURSE_NOT_IN_PROGRAMME');
            } finally {
                await pool.query('DELETE FROM courses WHERE id = ANY($1)', [[otherSemesterCourse, hiddenCourse]]);
            }
            await expect('Submit without target courses', submitAs(undefined), 400, 'INVALID_TARGET_COURSES');
            const fieldCheck = await submitAs([2147483000]);
            report(fieldCheck.body?.field === 'target_course_ids', 'Course error names its field', fieldCheck.body?.field || 'no field');
            await expect('Submit with an empty course list', submitAs([]), 400, 'INVALID_TARGET_COURSES');
            await expect('Submit with course ids as text', submitAs(['1', '2']), 400, 'INVALID_TARGET_COURSES');
            await expect('Submit with two of your own PTE courses', submitAs(ownCourses.slice(0, 2)), 400, 'INVALID_TARGET_COURSES');
            // 12 copies of one own course count as 1 after removing duplicates, so they are one course
            // and reach the file check
            await expect('Duplicates are removed before the limit', submitAs(Array(12).fill(ownCourses[0])), 403, 'FILES_NOT_OWNED');

            // --- Group 7: note limits (2000 characters, counted like the browser) ---
            await fieldError('Note of 2001 characters', { ...formWith({}), student_note: 'n'.repeat(2001) }, 'student_note', 'NOTE_TOO_LONG', { max: 2000 });
            await passesFields('Note of 2000 emoji (2000 characters, although .length says 4000)', { ...formWith({}), student_note: '😀'.repeat(2000) });
            await passesFields('Note of 2000 accented letters typed as letter + accent', { ...formWith({}), student_note: 'a\u0301'.repeat(2000) });
            await fieldError('Note that is not text', { ...formWith({}), student_note: { text: 'x' } }, 'student_note', 'INVALID_NOTE');
            const longReply = await call('PUT', `applications/${d.appOfB.id}/resubmit`, { token: A, json: { student_resubmit_note: 'r'.repeat(2001), new_files: '' } });
            report(longReply.status === 400 && longReply.code === 'NOTE_TOO_LONG' && longReply.body?.field === 'student_resubmit_note',
                'Reply note of 2001 characters ("add missing info")', `${longReply.status} ${longReply.code} at ${longReply.body?.field}`);

            // --- Group 6: one active application per PTE course ---
            // Student B applies again for the course of B's own open application. The request uses A's
            // file, so even a broken duplicate check would still be refused by the file check.
            const openOfB = (await pool.query(
                "SELECT target_courses->0->>'course_id' AS course_id FROM applications WHERE student_id = $1 AND status = ANY($2) AND target_courses IS NOT NULL LIMIT 1",
                [d.studentB.id, ['pending', 'needs_info', 'approved']]
            )).rows[0];
            if (!openOfB) {
                skip('Second application for the same PTE course', 'student B has no open application');
            } else {
                const again = await call('POST', 'applications', { token: B, json: {
                    institutions: [{ name: 'Duplicate Check University', country: 'AT', grading_file: d.fileOfA }],
                    fulfilled_courses: [{ institution: 0, course_name: 'Duplicate check', credits: 60, credit_system: 'ECTS', grade: 'A', file: d.fileOfA, syllabus_file: d.fileOfA }],
                    target_course_ids: [Number(openOfB.course_id)],
                } });
                report(again.status === 409 && again.code === 'ALREADY_APPLIED' && again.body?.field === 'target_course_ids',
                    'Second application for the same PTE course', `${again.status} ${again.code} at ${again.body?.field}`);
            }
            } // end of: the backend runs the current code
        }
    }

    // /me: only ever the logged-in person, never cached, never secrets
    // A student's programmes come from the roster (user management Group 1): code, names, whether they may apply now
    const ALLOWED_PROFILE_FIELDS = ['name', 'email', 'role', 'neptun_code', 'programmes'];
    const ALLOWED_PROGRAMME_FIELDS = ['code', 'name_en', 'name_hu', 'name_de', 'canApply'];
    const meA = await call('GET', 'me', { token: A });
    report(meA.status === 200 && meA.body?.user?.email === d.studentA.email && meA.body.user.neptun_code === d.studentA.neptun_code,
        "/me returns the logged-in student's own profile", `${meA.status}`);
    const meWithId = await call('GET', `me?id=${d.studentB.id}&user_id=${d.studentB.id}`, { token: A });
    report(meWithId.body?.user?.email === d.studentA.email, "/me ignores another user's id in the address", 'still student A');
    const meB = await call('GET', 'me', { token: B });
    report(meB.body?.user?.email === d.studentB.email && meB.body.user.email !== meA.body?.user?.email, '/me with B\'s token returns B, not A');
    const extraFields = Object.keys(meA.body?.user || {}).filter((key) => !ALLOWED_PROFILE_FIELDS.includes(key));
    report(meA.body?.user && extraFields.length === 0, '/me returns no password, tokens or other hidden fields', extraFields.length ? `extra: ${extraFields.join(', ')}` : 'only name, email, role, Neptun code, programmes');
    const programmeFields = (meA.body?.user?.programmes || []).flatMap((p) => Object.keys(p)).filter((key) => !ALLOWED_PROGRAMME_FIELDS.includes(key));
    report((meA.body?.user?.programmes || []).length > 0 && programmeFields.length === 0, "/me lists the student's programmes with only their code, names and whether they may apply", programmeFields.join(', ') || `${meA.body?.user?.programmes?.length} programme(s)`);
    report((meA.headers.get('cache-control') || '').includes('no-store'), '/me is sent with Cache-Control: no-store', meA.headers.get('cache-control') || 'missing');

    // Course list: a student only ever sees their own programme's courses, of the current
    // (or coming) semester (Group 3)
    const courseIdsOf = async (programmeId) => (await pool.query(
        `SELECT id FROM courses WHERE programme_id = $1 AND semester_id = ${SEMESTER_NOW} ORDER BY id`, [programmeId]
    )).rows.map((c) => c.id);
    const idsIn = (res) => (res.body?.courses || []).map((c) => c.id).sort((x, y) => x - y);
    const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
    const coursesA = await call('GET', 'pte-courses', { token: A });
    const ownA = await courseIdsOf(d.studentA.programme_id);
    report(coursesA.status === 200 && same(idsIn(coursesA), ownA), "Student A sees exactly A's programme's courses", `${idsIn(coursesA).length} courses`);
    const coursesB = await call('GET', 'pte-courses', { token: B });
    report(same(idsIn(coursesB), await courseIdsOf(d.studentB.programme_id)), "Student B sees exactly B's programme's courses", `${idsIn(coursesB).length} courses`);
    if (d.studentA.programme_id === d.studentB.programme_id) {
        skip("A sees none of another programme's courses", 'students A and B are in the same programme');
        skip('Course list refuses another programme in the address', 'same reason');
    } else {
        const otherIds = await courseIdsOf(d.studentB.programme_id);
        report(!idsIn(coursesA).some((id) => otherIds.includes(id)), "A sees none of B's programme's courses");
        const programmeB = (await pool.query('SELECT code FROM programmes WHERE id = $1', [d.studentB.programme_id])).rows[0].code;
        const tricked = await call('GET', `pte-courses?programme=${programmeB}&programme_id=${d.studentB.programme_id}`, { token: A });
        // User management Group 1: the programme is chosen in the address, and must be one the student may apply for
        report(tricked.status === 403 && tricked.code === 'NOT_ELIGIBLE_FOR_PROGRAMME' && idsIn(tricked).length === 0,
            "Course list refuses another programme in the address", `${tricked.status} ${tricked.code || ''}`);
    }
    const extraCourseFields = [...new Set((coursesA.body?.courses || []).flatMap(Object.keys))]
        .filter((key) => !['id', 'course_code', 'course_name', 'credits'].includes(key));
    report(extraCourseFields.length === 0, 'Course list sends only id, code, name and credits', extraCourseFields.join(', ') || 'ok');
    const allCourses = (await pool.query('SELECT count(*)::int AS n FROM courses')).rows[0].n;
    const coursesR = await call('GET', 'pte-courses', { token: R });
    report(idsIn(coursesR).length === allCourses, 'Reviewer still sees every course (for now)', `${idsIn(coursesR).length} of ${allCourses}`);

    section('4b. File uploads (Group 5): type, size, names');
    const objectCount = async () => new Promise((resolve, reject) => {
        let n = 0;
        const stream = minioClient.listObjects(EVIDENCE_BUCKET, '', true);
        stream.on('data', () => { n += 1; });
        stream.on('end', () => resolve(n));
        stream.on('error', reject);
    });
    const created = [];
    const uploadAs = async (name, bytes, mime, kind) => {
        const form = new FormData();
        if (kind) form.append('kind', kind);
        form.append('file', new Blob([bytes], { type: mime }), name);
        try {
            const res = await fetch(`${API}/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${A}` }, body: form });
            const body = await res.json().catch(() => null);
            // Every file the server stored is deleted at the end, even one it should have refused
            // (e.g. an outdated backend accepting a fake PDF), so the check never leaves files behind
            if (body?.fileName && !created.includes(body.fileName)) created.push(body.fileName);
            return { status: res.status, code: body?.code, body };
        } catch (err) {
            return { status: 0, code: `connection closed (${err.cause?.code || err.message})` };
        }
    };
    const pdf = (size = 64) => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(Math.max(0, size - 9), 0x20)]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56)]);
    const MB = 1024 * 1024;
    const before = await objectCount();

    const good = await uploadAs('tantárgyleírás.pdf', pdf(), 'application/pdf');
    report(good.status === 200 && /^[0-9a-f-]{36}\.pdf$/.test(good.body?.fileName || '') && good.body?.originalName === 'tantárgyleírás.pdf',
        'A PDF is stored under a generated name, the original name is returned', `${good.status} ${good.body?.fileName} / ${good.body?.originalName}`);
    if (good.body?.fileName) {
        const res = await fetch(`${API}/uploads/${good.body.fileName}`, { headers: { Authorization: `Bearer ${A}` } });
        const disposition = res.headers.get('content-disposition') || '';
        report(disposition.includes("filename*=UTF-8''tant%C3%A1rgyle%C3%ADr%C3%A1s.pdf") && disposition.includes('filename="tant_rgyle_r_s.pdf"'),
            'A download keeps the original name, accents included', disposition);
    }
    await expect('A text file renamed to .pdf', uploadAs('fake.pdf', Buffer.from('just some text, not a PDF'), 'application/pdf'), 400, 'FILE_TYPE_NOT_ALLOWED');
    await expect('A real PNG named .pdf (content and name differ)', uploadAs('picture.pdf', png, 'application/pdf'), 400, 'FILE_TYPE_NOT_ALLOWED');
    await expect('A Word document', uploadAs('letter.docx', Buffer.from('PK\x03\x04 word'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 400, 'FILE_TYPE_NOT_ALLOWED');
    const unchangedBig = await uploadAs('grades.pdf', pdf(11 * MB), 'application/pdf');
    report(unchangedBig.status === 413 && unchangedBig.code === 'FILE_TOO_LARGE' && unchangedBig.body?.errors?.[0]?.params?.max === 10,
        'An unchanged file over 10 MB', `${unchangedBig.status} ${unchangedBig.code} max ${unchangedBig.body?.errors?.[0]?.params?.max}`);
    const highlightedBig = await uploadAs('syllabus (highlighted).pdf', pdf(11 * MB), 'application/pdf', 'highlighted');
    report(highlightedBig.status === 200, 'A highlighted file of 11 MB is allowed (limit 15 MB)', `${highlightedBig.status}`);
    const huge = await uploadAs('huge.pdf', pdf(16 * MB), 'application/pdf', 'highlighted');
    report(huge.status === 413 && huge.code === 'FILE_TOO_LARGE', 'A file over 15 MB is refused before it is read', `${huge.status} ${huge.code}`);

    for (const name of created) await call('DELETE', `uploads/${name}`, { token: A });
    report(await objectCount() === before, 'Refused uploads leave nothing in storage', `${before} files before and after (test uploads deleted)`);

    // Request bodies the server can't take are answered in the usual { error, code } format
    const bigBody = await fetch(`${API}/applications`, { method: 'POST', headers: { Authorization: `Bearer ${A}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ student_note: 'x'.repeat(200 * 1024) }) });
    const bigAnswer = await bigBody.json().catch(() => null);
    report(bigBody.status === 413 && bigAnswer?.code === 'REQUEST_TOO_LARGE', 'A request body over 100 KB gets a JSON answer', `${bigBody.status} ${bigAnswer?.code || 'not JSON'}`);
    const badJson = await fetch(`${API}/applications`, { method: 'POST', headers: { Authorization: `Bearer ${A}`, 'Content-Type': 'application/json' }, body: '{ this is not json' });
    const badAnswer = await badJson.json().catch(() => null);
    report(badJson.status === 400 && badAnswer?.code === 'INVALID_JSON', 'Broken JSON gets a JSON answer', `${badJson.status} ${badAnswer?.code || 'not JSON'}`);

    section('4c. Drafts (Group 7): only ever the student\'s own');
    const draftsTable = (await pool.query("SELECT to_regclass('public.application_drafts') AS t")).rows[0].t;
    const draftsProbe = draftsTable ? await call('GET', 'drafts/mine', { token: A }) : null;
    if (!draftsTable) {
        skip('All drafts tests', 'the application_drafts table is missing: run "npm run migrate" in backend/');
    } else if (draftsProbe.status !== 200) {
        report(false, 'The backend knows the drafts routes', `${draftsProbe.status} ${draftsProbe.code || ''}: RESTART THE BACKEND`);
        skip('All drafts tests', 'the backend runs older code');
    } else if (!canSubmitNow(await call('GET', 'settings/status', { token: A }))) {
        // Drafts are only saved while submitting is possible (Group 3)
        skip('All drafts tests', 'no open application period: create a current semester (npm run semester:create) and open submissions');
    } else {
        draftBackup = {
            ids: [d.studentA.id, d.studentB.id],
            rows: (await pool.query('SELECT * FROM application_drafts WHERE student_id = ANY($1)', [[d.studentA.id, d.studentB.id]])).rows,
        };
        for (const method of ['GET', 'PUT', 'DELETE']) await expect(`${method} /api/drafts/mine without a token`, call(method, 'drafts/mine'), 401, 'NO_TOKEN');
        await expect('Reviewer reads a draft', call('GET', 'drafts/mine', { token: R }), 403, 'FORBIDDEN_ROLE');
        await expect('Superadmin saves a draft', call('PUT', 'drafts/mine', { token: S, json: { version: 1, data: {} } }), 403, 'FORBIDDEN_ROLE');

        const marker = `DRAFT-MARKER-${Date.now()}`;
        const missingFile = `no-such-file-${Date.now()}.pdf`;
        const draftOfA = (note) => ({ version: 1, data: {
            institutions: [{ key: 'i1', name: 'Draft University', country: 'AT', grading_file: d.fileOfA }],
            rows: [{ id: 'r1', institutionKey: 'i1', course_name: 'Draft', file: d.fileOfB, syllabus_file: missingFile }],
            target_course_id: null, note,
        } });
        await expect('A saves a draft', call('PUT', 'drafts/mine', { token: A, json: draftOfA(marker) }), 200);
        const readA = await call('GET', 'drafts/mine', { token: A });
        const back = readA.body?.draft;
        report(back?.data?.note === marker && back.data.institutions[0].grading_file === d.fileOfA, 'A reads the draft back, with A\'s own file', `${readA.status}`);
        report(back?.data?.rows?.[0]?.file === null && back.data.rows[0].syllabus_file === null && back.dropped_files === 2,
            "B's file and a missing file are removed when A's draft is read", `${back?.dropped_files} removed`);
        report(back && !Object.keys(back.file_names || {}).some((name) => name !== d.fileOfA), 'Only names of A\'s own files come back', Object.keys(back?.file_names || {}).length + ' name(s)');
        report((readA.headers.get('cache-control') || '').includes('no-store'), 'Drafts are sent with Cache-Control: no-store', readA.headers.get('cache-control') || 'missing');
        const readB = await call('GET', 'drafts/mine', { token: B });
        report(readB.status === 200 && !JSON.stringify(readB.body).includes(marker), "B never gets A's draft", `${readB.status}`);
        const marker2 = `${marker}-2`;
        await call('PUT', `drafts/mine?student_id=${d.studentB.id}`, { token: A, json: { ...draftOfA(marker2), student_id: d.studentB.id } });
        const readB2 = await call('GET', 'drafts/mine', { token: B });
        report(!JSON.stringify(readB2.body).includes(marker2), "A can't write B's draft (an id in the address or body is ignored)");
        await call('DELETE', 'drafts/mine', { token: B });
        const stillA = await call('GET', 'drafts/mine', { token: A });
        report(stillA.body?.draft?.data?.note === marker2, "B deleting a draft never touches A's");

        const draftError = async (name, json, status, code, field) => {
            const r = await call('PUT', 'drafts/mine', { token: A, json });
            report(r.status === status && r.code === code && (!field || r.body?.field === field), name, `${r.status} ${r.code || ''}${r.body?.field ? ` at ${r.body.field}` : ''}`);
        };
        await draftError('Draft without a format version', { data: {} }, 400, 'INVALID_DRAFT', 'version');
        await draftError('Draft version as text', { version: '1', data: {} }, 400, 'INVALID_DRAFT', 'version');
        await draftError('Draft that is a list', { version: 1, data: [] }, 400, 'INVALID_DRAFT', 'data');
        await draftError('Draft with 11 institutions (limit 10)', { version: 1, data: { institutions: Array(11).fill({}) } }, 400, 'INVALID_DRAFT', 'data');
        await draftError('Draft with 21 course rows (limit 20)', { version: 1, data: { rows: Array(21).fill({}) } }, 400, 'INVALID_DRAFT', 'data');
        await draftError('Draft of 210 KB (limit 200 KB)', { version: 1, data: { note: 'x'.repeat(210 * 1024) } }, 413, 'DRAFT_TOO_LARGE', 'data');
        await draftError('Draft with a NUL character', { version: 1, data: { note: 'a\u0000b' } }, 400, 'INVALID_DRAFT', 'data');
        await draftError('Draft request over 256 KB', { version: 1, data: { note: 'x'.repeat(300 * 1024) } }, 413, 'REQUEST_TOO_LARGE');
        const unchanged = await call('GET', 'drafts/mine', { token: A });
        report(unchanged.body?.draft?.data?.note === marker2, 'Refused drafts never replace the saved one');
        await expect('A deletes the draft', call('DELETE', 'drafts/mine', { token: A }), 200);
        const gone = await call('GET', 'drafts/mine', { token: A });
        report(gone.status === 200 && gone.body?.draft === null, 'After deleting, there is no draft', JSON.stringify(gone.body?.draft));
        const restored = await restoreDrafts();
        console.log(`(put back ${restored} real draft(s) of students A and B)`);
    }

    section('4d. My Status and withdrawing (Groups 8 and 9): only ever the student\'s own');
    const eventsTable = (await pool.query("SELECT to_regclass('public.application_events') AS t")).rows[0].t;
    const detailProbe = eventsTable ? await call('GET', `applications/mine/${d.appOfB.id}`, { token: B }) : null;
    if (!eventsTable) {
        skip('All My Status tests', 'the application_events table is missing: run "npm run migrate" in backend/');
    } else if (detailProbe.status !== 200) {
        report(false, 'The backend knows the detail route', `${detailProbe.status} ${detailProbe.code || ''}: RESTART THE BACKEND`);
        skip('All My Status tests', 'the backend runs older code');
    } else {
        // Only the fields a student may see: an explicit list, never internal columns
        const STUDENT_FIELDS = ['decided_at', 'decided_by', 'decision_reason', 'fulfilled_courses_json', 'id', 'info_deadline', 'last_resubmitted_at',
            'resubmit_count', 'reviewer_note', 'status', 'submitted_at', 'target_course_code', 'target_courses',
            'semester_name', 'current_semester', 'course_no_longer_offered',
            // user management Group 1: the programme it was for (a student may have several)
            'programme_id', 'programme_code', 'programme_name_hu', 'programme_name_en', 'programme_name_de',
            // reviewer Group 6: the final grade and the reason given with a decision (never who decided)
            'final_grade', 'decision_rationale',
            // round 2 Group 2: the committee's note (only after the committee's step)
            'committee_note'];
        const listB = await call('GET', 'applications/mine', { token: B });
        const extraFields = [...new Set((listB.body?.applications || []).flatMap((app) => Object.keys(app)))].filter((k) => !STUDENT_FIELDS.includes(k));
        report(listB.status === 200 && extraFields.length === 0, 'My applications list has no internal fields (reviewed_by, student_id, ...)', extraFields.join(', ') || 'none extra');
        const detail = detailProbe.body?.application || {};
        const detailExtra = Object.keys(detail).filter((k) => ![...STUDENT_FIELDS, 'institutions', 'syllabus_reasons', 'events', 'file_names'].includes(k));
        const eventExtra = [...new Set((detail.events || []).flatMap((e) => Object.keys(e)))]
            .filter((k) => !['kind', 'actor_role', 'status', 'note', 'reason_code', 'files', 'backfilled', 'created_at'].includes(k));
        report(detailExtra.length === 0 && eventExtra.length === 0, 'The detail view has no internal fields (no actor_id in the history)', [...detailExtra, ...eventExtra].join(', ') || 'none extra');
        report((detailProbe.headers.get('cache-control') || '').includes('no-store'), 'The detail view is sent with Cache-Control: no-store', detailProbe.headers.get('cache-control') || 'missing');

        const otherApp = await call('GET', `applications/mine/${d.appOfB.id}`, { token: A });
        const noApp = await call('GET', 'applications/mine/999999999', { token: A });
        report(otherApp.status === 404 && otherApp.code === 'APPLICATION_NOT_FOUND' && JSON.stringify(otherApp.body) === JSON.stringify(noApp.body),
            "A opens B's application: the same 404 as an application that doesn't exist", `${otherApp.status} ${otherApp.code || ''}`);
        await expect('Detail with an id that is not a number', call('GET', 'applications/mine/abc', { token: A }), 404, 'APPLICATION_NOT_FOUND');
        await expect('Detail without a token', call('GET', `applications/mine/${d.appOfB.id}`), 401, 'NO_TOKEN');
        await expect('Reviewer uses the student detail route', call('GET', `applications/mine/${d.appOfB.id}`, { token: R }), 403, 'FORBIDDEN_ROLE');

        // Withdrawing: every request below must be refused before anything is saved
        const statusOfB = async () => (await pool.query('SELECT status FROM applications WHERE id = $1', [d.appOfB.id])).rows[0].status;
        const before = await statusOfB();
        const withdrawOther = await call('PUT', `applications/${d.appOfB.id}/withdraw`, { token: A });
        const withdrawNone = await call('PUT', 'applications/999999999/withdraw', { token: A });
        report(withdrawOther.status === 404 && withdrawOther.code === 'APPLICATION_NOT_FOUND' && JSON.stringify(withdrawOther.body) === JSON.stringify(withdrawNone.body),
            "A withdraws B's application: the same 404 as one that doesn't exist", `${withdrawOther.status} ${withdrawOther.code || ''}`);
        report(await statusOfB() === before, "B's application is unchanged after A's attempt", before);
        await expect('Withdraw without a token', call('PUT', `applications/${d.appOfB.id}/withdraw`), 401, 'NO_TOKEN');
        await expect('Reviewer withdraws an application', call('PUT', `applications/${d.appOfB.id}/withdraw`, { token: R }), 403, 'FORBIDDEN_ROLE');
        await expect('Superadmin withdraws an application', call('PUT', `applications/${d.appOfB.id}/withdraw`, { token: S }), 403, 'FORBIDDEN_ROLE');
        await expect('Reviewer sets the status "withdrawn" (students only)', call('PUT', `applications/${d.appOfB.id}/status`, { token: R, json: { status: 'withdrawn', note: 'x' } }), 400, 'INVALID_STATUS');

        // Two temporary applications of student A, one rejected and one withdrawn (neither blocks
        // anything), deleted again at the end together with their history
        const closedApp = async (status) => (await pool.query(
            `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, student_note, committee_state, target_course_id)
             VALUES ($1, $2, '[]', $3, $4, $5, 'Temporary application of the security check', CASE WHEN ($5)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
            [d.studentA.id, d.studentA.programme_id, JSON.stringify([{ course_code: 'SECCHECK', course_name: 'Security check', credits: 1 }]), 'SECCHECK', status]
        )).rows[0].id;
        const rejectedOfA = await closedApp('rejected');
        const withdrawnOfA = await closedApp('withdrawn');
        tempApplicationIds.push(rejectedOfA, withdrawnOfA);
        await expect('A withdraws own rejected application', call('PUT', `applications/${rejectedOfA}/withdraw`, { token: A }), 409, 'CANNOT_WITHDRAW');
        await expect('A withdraws own application a second time', call('PUT', `applications/${withdrawnOfA}/withdraw`, { token: A }), 409, 'CANNOT_WITHDRAW');
        // Student A's application: its own programme's reviewer (the admin if that programme has none)
        await expect(`${d.reviewerOfA ? 'Reviewer' : 'Admin'} changes a withdrawn application`,
            call('PUT', `applications/${withdrawnOfA}/status`, { token: d.reviewerOfA ? tokenFor(d.reviewerOfA) : S, json: { status: 'approved', final_grade: 4, note: 'x' } }), 409, 'APPLICATION_WITHDRAWN');
        const tempStatuses = (await pool.query('SELECT status FROM applications WHERE id = ANY($1) ORDER BY id', [[rejectedOfA, withdrawnOfA]])).rows.map((r) => r.status);
        report(tempStatuses.join() === 'rejected,withdrawn', 'The refused requests changed nothing', tempStatuses.join(', '));
        const removedTemp = await removeTempApplications();
        console.log(`(removed ${removedTemp} temporary application(s))`);

        // The history is append-only in the database itself (tried in a transaction that is rolled back)
        const hasEvents = (await pool.query('SELECT 1 FROM application_events LIMIT 1')).rows.length > 0;
        const client = hasEvents ? await pool.connect() : null;
        if (!client) skip('The database refuses changing a history entry', 'no history entries yet');
        else try {
            await client.query('BEGIN');
            const changed = await client.query('UPDATE application_events SET note = note WHERE id = (SELECT min(id) FROM application_events)')
                .then(() => 'allowed', (err) => err.message);
            report(changed.includes('append-only'), 'The database refuses changing a history entry', changed.includes('append-only') ? 'refused' : changed);
        } finally {
            await client.query('ROLLBACK').catch(() => {});
            client.release();
        }
    }

    section('4e. Application period and semesters (Group 3)');
    // The current semester's dates are moved for each case and put back afterwards (also after a
    // crash). It never ends meanwhile, so the background job never closes anything. Without a current
    // semester, a temporary one is used. "Between semesters" is tested with a fake clock (npm test).
    const semestersTable = (await pool.query("SELECT to_regclass('public.semesters') AS t")).rows[0].t;
    const periodProbe = semestersTable ? await call('GET', 'settings/status', { token: A }) : null;
    if (!semestersTable) {
        skip('All application period tests', 'the semesters table is missing: run "npm run migrate" in backend/');
    } else if (!periodProbe.body?.submission) {
        report(false, 'The backend reports the application period', 'RESTART THE BACKEND');
        skip('All application period tests', 'the backend runs older code');
    } else {
        let semesterId = (await pool.query("SELECT id FROM semester_bounds WHERE status = 'active'")).rows[0]?.id;
        if (semesterId) {
            semesterBackup = (await pool.query('SELECT id, applications_open_at, applications_close_at, review_end_at, end_date, close_reason, last_days_warning_days FROM semesters WHERE id = $1', [semesterId])).rows[0];
        } else {
            const day = (await pool.query("SELECT (d - 10)::text AS f, (d + 20)::text AS u, (d + 40)::text AS e FROM (SELECT (now() AT TIME ZONE 'Europe/Budapest')::date AS d) t")).rows[0];
            semesterId = (await pool.query(INSERT_SEMESTER_SQL, [`Security check ${Date.now()}`, day.f, day.u, day.e, 'active'])).rows[0].id;
            tempSemesterIds.push(semesterId);
        }

        // Days relative to today in Budapest
        const setDays = (from, until, ends) => pool.query(
            `UPDATE semesters SET applications_open_at = (d + $2::int)::timestamp AT TIME ZONE 'Europe/Budapest',
                 applications_close_at = ((d + $3::int)::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest', end_date = d + $4::int,
                 review_end_at = ((d + $3::int + 14)::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest',
                 close_reason = NULL, last_days_warning_days = 7
             FROM (SELECT (now() AT TIME ZONE 'Europe/Budapest')::date AS d) t WHERE id = $1`,
            [semesterId, from, until, ends]
        ).then(() => true, (err) => (err.code === '23P01' ? false : Promise.reject(err)));
        // closeNow: the admin's Close now (admin round Group 5; it replaced the old toggle)
        const periodCase = async (label, days, closeNow, expectedState, submitStatus, submitCode) => {
            if (!(await setDays(...days))) return skip(`Submitting ${label}`, 'those days would overlap another semester');
            if (closeNow) await expect('Close now (with a reason)', call('POST', `admin/semesters/${semesterId}/close-now`, { token: S, json: { reason: 'Security check' } }), 200);
            const status = await call('GET', 'settings/status', { token: A });
            report(status.body?.submission?.state === expectedState, `Application period ${label}: state "${expectedState}"`, status.body?.submission?.state);
            // An empty form: refused by the period check, or (when submitting is possible) by the field checks
            await expect(`Submitting ${label}`, call('POST', 'applications', { token: A, json: {} }), submitStatus, submitCode);
            if (submitStatus === 403) {
                await expect(`Saving a draft ${label}`, call('PUT', 'drafts/mine', { token: A, json: { version: 1, data: {} } }), 403, submitCode);
            }
            return undefined;
        };
        await periodCase('before it starts', [10, 20, 40], false, 'not_started', 403, 'APPLICATION_PERIOD_NOT_STARTED');
        await periodCase('during it', [-10, 20, 40], false, 'open', 400);
        await periodCase('in its last days (7 set here)', [-10, 3, 40], false, 'last_days', 400);
        await periodCase('after it (semester still running)', [-20, -1, 40], false, 'period_over', 403, 'NO_APPLICATION_PERIOD');
        await periodCase('after Close now', [-10, 20, 40], true, 'closed_by_admin', 403, 'SUBMISSIONS_CLOSED');
        await setDays(-10, 20, 40);

        // Earlier semesters: a temporary past semester with two applications of student A
        const pastId = (await pool.query(INSERT_SEMESTER_SQL, [`Security check past ${Date.now()}`, '2001-02-01', '2001-03-01', '2001-06-30', 'closed'])).rows[0].id;
        tempSemesterIds.push(pastId);
        const appliedCodes = new Set((await pool.query(
            "SELECT target_course_code FROM applications WHERE student_id = $1 AND status IN ('pending', 'needs_info', 'approved')", [d.studentA.id]
        )).rows.map((r) => r.target_course_code));
        const freeCourses = (await pool.query(
            'SELECT id, course_code FROM courses WHERE programme_id = $1 AND semester_id = $2 ORDER BY id', [d.studentA.programme_id, semesterId]
        )).rows.filter((c) => !appliedCodes.has(c.course_code.replace(/\s/g, '').toUpperCase()));
        const pastApp = async (status, code) => {
            const id = (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($6)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, student_note, final_grade, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5::varchar, $6, 'Temporary application of the security check',
                         CASE WHEN $5::varchar = 'approved' THEN 4 END, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [d.studentA.id, d.studentA.programme_id, JSON.stringify([{ course_code: code, course_name: 'Security check', credits: 1 }]),
                    code.replace(/\s/g, '').toUpperCase(), status, pastId]
            )).rows[0].id;
            tempApplicationIds.push(id);
            return id;
        };
        if (freeCourses.length < 2) {
            skip('Cross-semester duplicate checks', "student A needs two courses of the current semester without an open application");
            await pastApp('approved', 'SECCHECK-PAST');
        } else {
            await setDays(-10, 20, 40);
            const [approvedCourse, rejectedCourse] = freeCourses;
            await pastApp('approved', approvedCourse.course_code);
            await pastApp('rejected', rejectedCourse.course_code);
            // As in section 4, every submit uses B's file: even a broken check could never save anything
            const form = (courseId) => ({
                institutions: [{ name: 'Security Check University', country: 'AT', grading_file: d.fileOfB }],
                fulfilled_courses: [{ institution: 0, course_name: 'Security check', course_code: 'SC-1', credits: 60, credit_system: 'ECTS', grade: 'A', file: d.fileOfB, syllabus_file: d.fileOfB }],
                target_course_ids: [courseId],
            });
            await expect('A applies for a course approved in an earlier semester', call('POST', 'applications', { token: A, json: form(approvedCourse.id) }), 409, 'ALREADY_APPLIED');
            await expect('A applies for a course rejected in an earlier semester (passes, stopped at the file check)', call('POST', 'applications', { token: A, json: form(rejectedCourse.id) }), 403, 'FILES_NOT_OWNED');
        }
        const pastOfA = tempApplicationIds[tempApplicationIds.length - 1];
        const listA = await call('GET', 'applications/mine', { token: A });
        const listed = (listA.body?.applications || []).find((app) => app.id === pastOfA);
        report(listed?.current_semester === false && /^Security check past/.test(listed?.semester_name || ''), "A's earlier-semester application is listed under its semester, not as current");
        const pastByB = await call('GET', `applications/mine/${pastOfA}`, { token: B });
        report(pastByB.status === 404 && pastByB.code === 'APPLICATION_NOT_FOUND', "B opens A's earlier-semester application: 404", `${pastByB.status} ${pastByB.code || ''}`);
        await expect("B withdraws A's earlier-semester application", call('PUT', `applications/${pastOfA}/withdraw`, { token: B }), 404, 'APPLICATION_NOT_FOUND');

        const removedApps = await removeTempApplications();
        const restored = await restoreSemesters();
        console.log(`(removed ${removedApps} temporary application(s); ${restored})`);
    }

    section('4f. Reviewer access (reviewer Group 2): own programme only, invites, removal');
    {
        const programmeOfB = d.studentB.programme_id;
        const programmeOfA = d.studentA.programme_id;
        const codeOf = async (programmeId) => (await pool.query('SELECT code FROM programmes WHERE id = $1', [programmeId])).rows[0].code;
        const codeOfB = await codeOf(programmeOfB);
        let seq = 0;
        // A temporary application of student A in the given programme (deleted at the end)
        const tempApp = async (programmeId, status, fields = {}) => {
            seq += 1;
            const code = `SECR${Date.now().toString(36)}${seq}`.toUpperCase();
            const { rows } = await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($6)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, fulfilled_courses_json, target_courses, target_course_code, status,
                     student_note, supplemental_files, info_requested_at, info_deadline, committee_state, target_course_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::varchar, 'Temporary application of the security check', $8,
                         CASE WHEN $7::varchar = 'needs_info' THEN now() END, CASE WHEN $7::varchar = 'needs_info' THEN now() + interval '2 days' END, CASE WHEN ($7::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($5)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course)))
                 RETURNING id`,
                [d.studentA.id, programmeId, JSON.stringify(fields.institutions || []), JSON.stringify(fields.courses || []),
                    JSON.stringify([{ course_code: code, course_name: 'Security check', credits: 1 }]), code, status, fields.supplemental || null]
            );
            tempApplicationIds.push(rows[0].id);
            return rows[0].id;
        };

        await expect('Register with an address from an unlisted domain', call('POST', 'register', { json: { neptun_code: 'ZZZ999', email: `nobody.${Date.now()}@unlisted.invalid`, password: 'Whatever-Password-123' } }), 400, 'EMAIL_DOMAIN_NOT_ALLOWED');

        if (programmeOfA === programmeOfB) {
            skip('Reviewer sees only their own programme (applications, status, files)', 'students A and B are in the same programme');
        } else {
            // --- Applications of another programme: missing from the list, 404 everywhere else
            const other = await tempApp(programmeOfA, 'rejected');
            const list = await call('GET', 'applications', { token: R });
            const programmes = new Set((list.body?.applications || []).map((a) => a.programme_id));
            report(list.status === 200 && !(list.body.applications || []).some((a) => a.id === other) && [...programmes].every((p) => p === programmeOfB),
                "Reviewer's list has only their own programme", `${(list.body?.applications || []).length} application(s), programmes ${[...programmes].join(',') || '-'}`);
            const ofA = await call('GET', `applications/student/${d.studentA.id}`, { token: R });
            report(ofA.status === 200 && !(ofA.body.applications || []).some((a) => a.programme_id !== programmeOfB),
                "Reviewer reads another programme's student: none of that programme's applications", `${(ofA.body?.applications || []).length} returned`);
            await expect("Reviewer opens another programme's application", call('GET', `applications/student/${d.studentA.id}/${other}`, { token: R }), 404, 'APPLICATION_NOT_FOUND');
            await expect("Reviewer changes another programme's application", call('PUT', `applications/${other}/status`, { token: R, json: { status: 'approved', final_grade: 4, note: 'x' } }), 404, 'APPLICATION_NOT_FOUND');
            const after = (await pool.query('SELECT status, decided_by FROM applications WHERE id = $1', [other])).rows[0];
            report(after.status === 'rejected' && after.decided_by === null, 'The refused change saved nothing', after.status);

            // --- Files: each place an application can name a file. In another programme's application: 404;
            // the same application moved into the reviewer's programme: 200 (so that place is really checked)
            const referenced = (await pool.query(
                `SELECT DISTINCT f FROM applications a, LATERAL (
                     SELECT c->>'file' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.fulfilled_courses_json) = 'array' THEN a.fulfilled_courses_json ELSE '[]' END) c
                     UNION SELECT c->>'syllabus_file' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.fulfilled_courses_json) = 'array' THEN a.fulfilled_courses_json ELSE '[]' END) c
                     UNION SELECT i->>'grading_file' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.institutions) = 'array' THEN a.institutions ELSE '[]' END) i
                     UNION SELECT unnest(string_to_array(replace(COALESCE(a.supplemental_files, ''), ' ', ''), ','))
                     UNION SELECT unnest(e.files) FROM application_events e WHERE e.application_id = a.id
                 ) x(f) WHERE a.programme_id = $1`, [programmeOfB]
            )).rows.map((r) => r.f);
            const freeFile = d.filesOfA.find((f) => !referenced.includes(f));
            if (!freeFile) skip("Reviewer opens another programme's files", "every file of student A is in an application of the reviewer's programme");
            else {
                const fileUrl = `uploads/${encodeURIComponent(freeFile)}`;
                await expect("Reviewer opens a file no application of their programme names", call('GET', fileUrl, { token: R }), 404, 'FILE_NOT_FOUND');
                const kinds = [
                    ['transcript (fulfilled_courses_json[].file)', { courses: [{ course_name: 'x', credits: 1, file: freeFile }] }],
                    ['syllabus (fulfilled_courses_json[].syllabus_file)', { courses: [{ course_name: 'x', credits: 1, file: null, syllabus_file: freeFile }] }],
                    ['grading system (institutions[].grading_file)', { institutions: [{ name: 'x', country: 'AT', grading_file: freeFile }] }],
                    ['old reply file (supplemental_files)', { supplemental: `other.png, ${freeFile},` }],
                    ['reply file (application_events.files)', { event: true }],
                ];
                for (const [kind, fields] of kinds) {
                    const id = await tempApp(programmeOfA, 'rejected', fields);
                    if (fields.event) {
                        await pool.query(
                            "INSERT INTO application_events (application_id, kind, actor_role, actor_id, status, note, files) VALUES ($1, 'replied', 'student', $2, 'pending', 'Security check', $3)",
                            [id, d.studentA.id, [freeFile]]
                        );
                    }
                    const outside = await call('GET', fileUrl, { token: R });
                    await pool.query('UPDATE applications SET programme_id = $2 WHERE id = $1', [id, programmeOfB]);
                    const inside = await call('GET', fileUrl, { token: R });
                    report(outside.status === 404 && inside.status === 200, `File as ${kind}: 404 from another programme, 200 from own`, `${outside.status} / ${inside.status}`);
                    await pool.query('DELETE FROM applications WHERE id = $1', [id]);
                    tempApplicationIds.splice(tempApplicationIds.indexOf(id), 1);
                }
                await expect('Superadmin opens any file', call('GET', fileUrl, { token: S }), 200);
            }

            // --- The admin acting as the reviewer (admin round Group 1): only that reviewer's programme
            const actingR = await actingTokenFor(S, d.reviewer);
            const asReviewer = await call('GET', 'applications', { token: actingR });
            const all = await call('GET', 'applications', { token: S });
            // As themselves the admin sees every programme of the active semester (admin round Group 6)
            const activeId = (await pool.query("SELECT id FROM semesters WHERE status = 'active'")).rows[0]?.id ?? null;
            const activeCount = (await pool.query('SELECT count(*)::int AS n FROM applications WHERE semester_id = $1', [activeId])).rows[0].n;
            report(asReviewer.status === 200 && (asReviewer.body.applications || []).every((a) => a.programme_id === programmeOfB)
                && (all.body?.applications || []).every((a) => a.semester_id === activeId) && (all.body?.applications || []).length === activeCount,
            "Admin acting as the reviewer sees only that programme (and, as themselves, every programme of the active semester)", `${(asReviewer.body?.applications || []).length} of ${(all.body?.applications || []).length}`);
            await call('POST', 'acting/exit', { token: actingR });
            // The old ?as_reviewer view filter is gone: it is ignored
            const ignored = await call('GET', `applications?as_reviewer=${d.reviewerOfA ? d.reviewerOfA.id : d.reviewer.id}`, { token: R });
            report(ignored.status === 200 && !(ignored.body.applications || []).some((a) => a.programme_id !== programmeOfB), 'A reviewer adding ?as_reviewer still sees only their own programme', `${ignored.status}`);
            // (An admin decision stored as "admin": section 4h, reviewer Group 6)
        }

        // --- Invites and the takeover, in student B's programme (the test reviewer is put back at the end)
        reviewerBackup = {
            reviewerId: d.reviewer.id, deactivatedAt: d.reviewer.deactivated_at,
            links: (await pool.query('SELECT id, ended_at FROM staff_programmes WHERE user_id = $1', [d.reviewer.id])).rows,
            assignments: (await pool.query('SELECT id, assigned_reviewer_id AS assigned FROM applications WHERE programme_id = $1', [programmeOfB])).rows,
        };
        const stamp = Date.now().toString(36);
        const newEmail = `invited-${stamp}${TEST_DOMAIN}`;
        const invite = (json) => call('POST', 'users/invites', { token: S, json: { role: 'reviewer', ...json } });
        const tokenOf = (link) => String(link || '').split('/invite/')[1] || '';

        await expect('Invite: programme already has a reviewer, no replace', invite({ email: newEmail, programme_code: codeOfB }), 409, 'PROGRAMME_HAS_REVIEWER');
        await expect("Invite: a student's email", invite({ email: d.studentA.email, programme_code: codeOfB, replace: true }), 409, 'EMAIL_TAKEN');
        await expect("Invite: an active reviewer's email", invite({ email: d.reviewer.email, programme_code: codeOfB, replace: true }), 409, 'EMAIL_TAKEN');
        await expect('Invite: not an email address', invite({ email: 'not an email', programme_code: codeOfB }), 400, 'INVALID_EMAIL');
        await expect('Invite: unknown programme', invite({ email: newEmail, programme_code: 'NOPE' }), 400, 'INVALID_PROGRAMME');
        // Roles come only from invites (admin round Group 2): the role-change route is gone
        await expect('Role route: make someone a reviewer (route removed)', call('PUT', `users/${d.studentA.id}/role`, { token: S, json: { newRole: 'reviewer' } }), 404);
        await expect('Role route: make someone an admin (route removed)', call('PUT', `users/${d.studentA.id}/role`, { token: S, json: { newRole: 'superadmin' } }), 404);

        const openApp = await tempApp(programmeOfB, 'needs_info');
        const decidedApp = await tempApp(programmeOfB, 'rejected');
        await pool.query("UPDATE applications SET assigned_reviewer_id = $2, decided_by = $2, decided_by_role = 'reviewer', decided_at = now() WHERE id = $1", [decidedApp, d.reviewer.id]);
        await pool.query('UPDATE applications SET assigned_reviewer_id = $2 WHERE id = $1', [openApp, d.reviewer.id]);
        const deadlineBefore = (await pool.query('SELECT info_deadline FROM applications WHERE id = $1', [openApp])).rows[0].info_deadline;

        const created = await invite({ email: ` ${newEmail.toUpperCase()} `, programme_code: codeOfB, replace: true, language: 'en' });
        const token1 = tokenOf(created.body?.link);
        report(created.status === 201 && created.body.invite.email === newEmail && token1.length === 64, 'Invite with replace: created, email lowercased, link returned to the admin', `${created.status}`);
        const stored = (await pool.query('SELECT row_to_json(i)::text AS row, token_hash FROM staff_invites i WHERE email = $1', [newEmail])).rows[0];
        report(!!stored && !stored.row.includes(token1) && stored.token_hash !== token1 && stored.token_hash.length === 64, 'The invite token is not stored in plain text', 'hash only');
        const listed = await call('GET', 'users/invites?status=sent', { token: S });
        report(listed.status === 200 && listed.body.invites.some((i) => i.email === newEmail && i.status === 'sent' && i.role === 'reviewer') && !JSON.stringify(listed.body).includes(stored.token_hash),
            'Sent invites are listed with their status, without token or hash', `${listed.body?.invites?.length} sent`);

        await expect('Before acceptance the old reviewer keeps full access', call('GET', 'applications', { token: R }), 200);
        await expect('The invite link opens', call('GET', `invites/${token1}`), 200);
        await expect('Accept: password shorter than 15 characters', call('POST', `invites/${token1}/accept`, { json: { name: 'Invited Reviewer', password: 'fourteen chars' } }), 400, 'PASSWORD_TOO_SHORT');
        await expect('Accept: no name for a new account', call('POST', `invites/${token1}/accept`, { json: { password: 'Long-Enough-Pass-1' } }), 400, 'MISSING_FIELDS');
        await expect('Accept the invite', call('POST', `invites/${token1}/accept`, { json: { name: 'Invited Reviewer', password: 'Long-Enough-Pass-1' } }), 200);
        const newReviewer = (await pool.query(
            `SELECT u.id, u.role, u.programme_id AS own_programme, u.is_verified, u.deactivated_at,
                    (SELECT sp.programme_id FROM staff_programmes sp WHERE sp.user_id = u.id AND sp.role = 'main' AND sp.ended_at IS NULL) AS main_of
             FROM users u WHERE u.email = $1`, [newEmail]
        )).rows[0];
        report(newReviewer && newReviewer.role === 'reviewer' && newReviewer.main_of === programmeOfB && newReviewer.own_programme === null
            && newReviewer.is_verified && !newReviewer.deactivated_at,
            'The new account is an active, verified main reviewer of the programme (linked, no users.programme_id)', newReviewer ? `#${newReviewer.id}` : 'missing');
        await expect('The old reviewer is refused from the next request on', call('GET', 'applications', { token: R }), 401, 'REVIEWER_REMOVED');
        const moved = (await pool.query('SELECT id, assigned_reviewer_id, decided_by, info_deadline FROM applications WHERE id = ANY($1)', [[openApp, decidedApp]])).rows;
        const openRow = moved.find((r) => r.id === openApp);
        const decidedRow = moved.find((r) => r.id === decidedApp);
        report(openRow.assigned_reviewer_id === newReviewer.id && openRow.info_deadline.getTime() === deadlineBefore.getTime(),
            'The open (needs_info) application moved to the new reviewer, reply deadline unchanged', `#${openRow.assigned_reviewer_id}`);
        report(decidedRow.assigned_reviewer_id === d.reviewer.id && decidedRow.decided_by === d.reviewer.id,
            'The decided application keeps the original reviewer', `#${decidedRow.assigned_reviewer_id}`);
        await expect('A used invite link is refused', call('POST', `invites/${token1}/accept`, { json: { name: 'Again', password: 'Long-Enough-Pass-1' } }), 410, 'INVITE_INVALID');
        await expect('An unknown invite link is refused', call('GET', `invites/${'0'.repeat(64)}`), 410, 'INVITE_INVALID');
        const NR = tokenFor(newReviewer);
        await expect('The new reviewer reads their list', call('GET', 'applications', { token: NR }), 200);

        // Expired, resent and cancelled links
        const second = await invite({ email: `second-${stamp}${TEST_DOMAIN}`, programme_code: codeOfB, replace: true });
        const token2 = tokenOf(second.body?.link);
        await pool.query("UPDATE staff_invites SET expires_at = now() - interval '1 minute' WHERE id = $1", [second.body?.invite?.id]);
        await expect('An expired invite link', call('GET', `invites/${token2}`), 410, 'INVITE_EXPIRED');
        await expect('Accepting an expired invite', call('POST', `invites/${token2}/accept`, { json: { name: 'Late', password: 'Long-Enough-Pass-1' } }), 410, 'INVITE_EXPIRED');
        const resent = await call('POST', `users/invites/${second.body?.invite?.id}/resend`, { token: S });
        const token3 = tokenOf(resent.body?.link);
        report(resent.status === 200 && token3 && token3 !== token2, 'Resend gives a new link', `${resent.status}`);
        await expect('The link from before the resend is refused', call('GET', `invites/${token2}`), 410, 'INVITE_INVALID');
        await expect('The resent link opens', call('GET', `invites/${token3}`), 200);
        await expect('Cancel the invite', call('DELETE', `users/invites/${second.body?.invite?.id}`, { token: S }), 200);
        await expect('A cancelled invite link is refused', call('GET', `invites/${token3}`), 410, 'INVITE_INVALID');
        await expect('Cancelling it again', call('DELETE', `users/invites/${second.body?.invite?.id}`, { token: S }), 404, 'INVITE_NOT_FOUND');

        // Removing the new reviewer, then inviting the same email again
        await expect('Remove-reviewer on a student', call('PUT', `users/${d.studentA.id}/remove-reviewer`, { token: S }), 400, 'NOT_A_REVIEWER');
        await expect('Remove the new reviewer', call('PUT', `users/${newReviewer.id}/remove-reviewer`, { token: S }), 200);
        await expect('The removed reviewer is refused on the next request', call('GET', 'applications', { token: NR }), 401, 'REVIEWER_REMOVED');
        const nrSession = await loginSessionOf(NR);
        report(!!nrSession?.ended_at && nrSession.end_reason === 'deactivated', 'Removing the reviewer ended their login session (reason deactivated)', `${nrSession?.end_reason}`);
        await expect('The removed reviewer cannot log in', call('POST', 'login', { json: { email: newEmail, password: 'Long-Enough-Pass-1' } }), 403, 'REVIEWER_REMOVED');
        const unassigned = (await pool.query('SELECT assigned_reviewer_id FROM applications WHERE id = $1', [openApp])).rows[0].assigned_reviewer_id;
        report(unassigned === null, 'Their open application has no reviewer now', `${unassigned}`);
        const again = await call('PUT', `users/${newReviewer.id}/remove-reviewer`, { token: S });
        report(again.status === 200 && again.body.alreadyRemoved === true, 'Removing again changes nothing', `${again.status}`);

        const reinvite = await invite({ email: newEmail, programme_code: codeOfB });
        const token4 = tokenOf(reinvite.body?.link);
        report(reinvite.status === 201, "Re-invite a removed reviewer's email (programme has no active reviewer now)", `${reinvite.status} ${reinvite.code || ''}`);
        const shown = await call('GET', `invites/${token4}`);
        report(shown.status === 200 && shown.body.invite.existingName === 'Invited Reviewer', 'The accept page gets the existing name (read-only)', `${shown.body?.invite?.existingName}`);
        const reaccepted = await call('POST', `invites/${token4}/accept`, { json: { name: 'A Different Name', password: 'Another-Pass-Word-2' } });
        const back = (await pool.query('SELECT id, name, deactivated_at FROM users WHERE email = $1', [newEmail])).rows;
        report(reaccepted.status === 200 && reaccepted.body.reactivated === true && back.length === 1 && back[0].id === newReviewer.id
            && back[0].name === 'Invited Reviewer' && !back[0].deactivated_at,
        'Re-invite reactivates the same account, name unchanged', `#${back[0]?.id} "${back[0]?.name}"`);
        // Removal ended their login sessions: the old token stays ended, a new login works
        await expect("The reactivated reviewer's old token stays ended", call('GET', 'applications', { token: NR }), 401, 'SESSION_ENDED');
        const relogin = await call('POST', 'login', { json: { email: newEmail, password: 'Another-Pass-Word-2' } });
        await expect('The reactivated reviewer has access again after logging in', call('GET', 'applications', { token: relogin.body?.token }), 200);
        const reassigned = (await pool.query('SELECT assigned_reviewer_id FROM applications WHERE id = $1', [openApp])).rows[0].assigned_reviewer_id;
        // Not a swap: the open application stays shared (the main reviewer sees everything; round 2 Group 1)
        report(reassigned === null, 'The open application stays shared after the re-invite (only a swap hands applications over)', `${reassigned}`);

        const removedApps = await removeTempApplications();
        const restored = await restoreReviewerAccess();
        console.log(`(removed ${removedApps} temporary application(s); ${restored})`);
        // The original reviewer was retired here (no programme left) and is put back above; the
        // retirement ended their login sessions, so the old token stays ended and they log in again
        await expect("The original reviewer's token from before the retirement stays ended", call('GET', 'applications', { token: R }), 401, 'SESSION_ENDED');
        R = tokenFor(d.reviewer);
        await expect('The original reviewer has access again (new login)', call('GET', 'applications', { token: R }), 200);
    }

    section('4g. Reviewer dashboard (reviewer Groups 3 and 4): list and details, own programme, current semester, no withdrawn');
    {
        const programmeOfB = d.studentB.programme_id;
        const programmeOfA = d.studentA.programme_id;
        const current = (await pool.query("SELECT id FROM semester_bounds WHERE status = 'active' LIMIT 1")).rows[0];
        const oldDecisions = (await pool.query("SELECT count(*)::int AS n FROM applications WHERE status IN ('approved', 'rejected') AND decided_at IS NULL")).rows[0].n;
        console.log(`(decided applications without decision columns, shown as "—": ${oldDecisions})`);

        await expect('Student opens the reviewer list', call('GET', 'reviewer/applications', { token: A }), 403, 'FORBIDDEN_ROLE');
        await expect('Superadmin opens the reviewer list (only by acting as the reviewer)', call('GET', 'reviewer/applications', { token: S }), 403, 'FORBIDDEN_ROLE');

        if (!current) skip('Reviewer list: semesters, withdrawn and other applications', 'no semester is running now');
        else {
            let seq = 0;
            const temp = async (programmeId, status, semesterId) => {
                seq += 1;
                const code = `SECL${Date.now().toString(36)}${seq}`.toUpperCase();
                const decided = status === 'approved' || status === 'rejected';
                const { rows } = await pool.query(
                    `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($6)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id,
                         decided_by_role, decided_at, info_requested_at, info_deadline, final_grade, committee_state, target_course_id)
                     VALUES ($1, $2, '[]', $3, $4, $5::varchar, $6, CASE WHEN $7 THEN 'admin' END, CASE WHEN $7 THEN now() END,
                             CASE WHEN $5::varchar = 'needs_info' THEN now() END, CASE WHEN $5::varchar = 'needs_info' THEN now() + interval '2 days' END,
                             CASE WHEN $5::varchar = 'approved' THEN 4 END, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course)))
                     RETURNING id`,
                    [d.studentA.id, programmeId, JSON.stringify([{ course_code: code, course_name: 'Security check list', credits: 1 }]), code, status, semesterId, decided]
                );
                tempApplicationIds.push(rows[0].id);
                return rows[0].id;
            };
            const past = (await pool.query(INSERT_SEMESTER_SQL, [`Security check past ${Date.now()}`, '2001-02-01', '2001-02-10', '2001-06-30', 'closed'])).rows[0].id;
            tempSemesterIds.push(past);

            const open = await temp(programmeOfB, 'pending', current.id);
            const decidedNow = await temp(programmeOfB, 'approved', current.id);
            const withdrawn = await temp(programmeOfB, 'withdrawn', current.id);
            const decidedPast = await temp(programmeOfB, 'rejected', past);
            const decidedNoSemester = await temp(programmeOfB, 'rejected', null);
            const otherProgramme = programmeOfA !== programmeOfB ? await temp(programmeOfA, 'pending', current.id) : null;
            // Submitted 3 days ago, replied yesterday: the reply is the last action
            await pool.query("UPDATE applications SET created_at = (now() AT TIME ZONE 'UTC') - interval '3 days' WHERE id = $1", [open]);
            await pool.query(
                "INSERT INTO application_events (application_id, kind, actor_role, actor_id, status, note, created_at) VALUES ($1, 'replied', 'student', $2, 'pending', 'Security check', now() - interval '1 day')",
                [open, d.studentA.id]
            );

            const list = await call('GET', 'reviewer/applications', { token: R });
            const rows = list.body?.applications || [];
            const ids = rows.map((r) => r.id);
            const programmes = ids.length
                ? (await pool.query('SELECT DISTINCT programme_id FROM applications WHERE id = ANY($1)', [ids])).rows.map((r) => r.programme_id)
                : [];
            report(list.status === 200 && list.body.reviewer.id === d.reviewer.id && programmes.every((p) => p === programmeOfB),
                "Reviewer list: only the reviewer's programme", `${rows.length} row(s), programmes ${programmes.join(',') || '-'}`);
            if (otherProgramme) report(!ids.includes(otherProgramme), "Another programme's application is not listed", `#${otherProgramme}`);
            report(ids.includes(open) && ids.includes(decidedNow), 'Open and current-semester decided applications are listed');
            report(!ids.includes(withdrawn), 'Withdrawn applications are not listed');
            report(!ids.includes(decidedPast) && !ids.includes(decidedNoSemester), 'Completed shows only the current semester (not an earlier one, not "before semesters")');
            const completedSemesters = rows.filter((r) => r.status === 'approved' || r.status === 'rejected').map((r) => r.semester_id);
            report(completedSemesters.every((id) => id === current.id), 'Every completed row is in the current semester', `${completedSemesters.length} completed`);
            const openRow = rows.find((r) => r.id === open);
            report(openRow?.other_count === 1, '"Other applications" counts only what the reviewer sees (same programme and semester, not withdrawn)', `${openRow?.other_count}`);
            report(openRow?.resubmit_count === 1 && openRow?.waiting_days === 1, 'The reply is the last action: Resubmitted, waiting 1 day', `${openRow?.resubmit_count} / ${openRow?.waiting_days}`);
            const decidedRow = rows.find((r) => r.id === decidedNow);
            report(decidedRow?.decided_by_role === 'admin' && !!decidedRow?.decided_at, 'A completed row says who decided and when', `${decidedRow?.decided_by_role}`);
            report(rows.every((r) => !('email' in r) && !('password' in r)), 'No email addresses or passwords in the list');

            const actingR = await actingTokenFor(S, d.reviewer);
            const asReviewer = await call('GET', 'reviewer/applications', { token: actingR });
            report(asReviewer.status === 200 && asReviewer.body.reviewer.id === d.reviewer.id
                && JSON.stringify(asReviewer.body.applications.map((r) => r.id)) === JSON.stringify(ids),
            "Admin acting as the reviewer gets exactly the reviewer's list and header", `${asReviewer.status}`);
            await call('POST', 'acting/exit', { token: actingR });
            const ignored = await call('GET', `reviewer/applications?as_reviewer=${d.reviewerOfA ? d.reviewerOfA.id : d.reviewer.id}`, { token: R });
            report(ignored.status === 200 && ignored.body.reviewer.id === d.reviewer.id, 'A reviewer adding ?as_reviewer still gets their own list', `${ignored.body?.reviewer?.id}`);

            // The list carries no details (they come from the details route, reviewer Group 4)
            report(rows.every((r) => !('fulfilled_courses_json' in r) && !('student_note' in r) && !('supplemental_files' in r) && !('institutions' in r)),
                'The list rows carry no details (courses, notes, files)', Object.keys(rows[0] || {}).length + ' fields');

            // --- Details (reviewer Group 4): own programme only, files marked as missing or not
            const missingFile = `security-check-missing-${Date.now()}.pdf`;
            await pool.query(
                `UPDATE applications SET fulfilled_courses_json = $2, institutions = $3, supplemental_files = $4 WHERE id = $1`,
                [open, JSON.stringify([{ course_name: 'Security check course', course_code: 'SC1', credits: 2.5, credit_system: 'ECTS', grade: 'A', institution: 0, file: d.fileOfA, syllabus_file: missingFile }]),
                    JSON.stringify([{ name: 'Security Check University', country: 'AT', grading_file: d.fileOfA }]), `${missingFile},`]
            );
            const details = await call('GET', `reviewer/applications/${open}`, { token: R });
            const app = details.body?.application;
            report(details.status === 200 && app?.student?.id === d.studentA.id && app.fulfilled_courses.length === 1 && app.institutions.length === 1
                && app.target_course?.course_code && app.student.programme?.code,
            'Details of an own-programme application: student, programme, target course, courses, institutions', `${details.status}`);
            report(app?.files?.[d.fileOfA]?.exists === true && app?.files?.[missingFile]?.exists === false && app?.extra_files?.includes(missingFile),
                'Every named file is listed; a missing one is marked missing', app ? Object.keys(app.files).length + ' file(s)' : '-');
            report(!JSON.stringify(details.body || {}).includes('@'), 'No email addresses in the details');
            // The history (reviewer Group 5): from application_events, with the note type from application_notes
            const reply = (app?.events || []).find((e) => e.kind === 'replied');
            report(reply?.note_type === 'resubmit' && reply?.actor_name && reply?.note === 'Security check' && !('actor_id' in reply),
                "Details carry the history: the reply with its note type and the student's name, no user ids", app ? `${app.events.length} event(s)` : '-');
            const adminEvent = await pool.query(
                "INSERT INTO application_events (application_id, kind, actor_role, actor_id, status, note) VALUES ($1, 'info_requested', 'admin', $2, 'needs_info', 'Admin question') RETURNING id",
                [open, d.admin.id]
            );
            const again = await call('GET', `reviewer/applications/${open}`, { token: R });
            const adminRow = (again.body?.application?.events || []).find((e) => String(e.id) === String(adminEvent.rows[0].id));
            report(adminRow?.actor_role === 'admin' && adminRow?.actor_name === null && adminRow?.note_type === 'reviewer',
                "An admin's step shows as Admin, without the admin's name", `${adminRow?.actor_name}`);
            if (otherProgramme) await expect("Details of another programme's application", call('GET', `reviewer/applications/${otherProgramme}`, { token: R }), 404, 'APPLICATION_NOT_FOUND');
            await expect('Details of a withdrawn application', call('GET', `reviewer/applications/${withdrawn}`, { token: R }), 404, 'APPLICATION_NOT_FOUND');
            await expect('Details of an application that does not exist', call('GET', 'reviewer/applications/999999999', { token: R }), 404, 'APPLICATION_NOT_FOUND');
            await expect('Student opens reviewer details', call('GET', `reviewer/applications/${open}`, { token: A }), 403, 'FORBIDDEN_ROLE');
            await expect('Superadmin opens reviewer details as themselves', call('GET', `reviewer/applications/${open}`, { token: S }), 403, 'FORBIDDEN_ROLE');
            const actingDetails = await actingTokenFor(S, d.reviewer);
            await expect('Superadmin acting as the reviewer opens the details', call('GET', `reviewer/applications/${open}`, { token: actingDetails }), 200);
            if (otherProgramme) {
                await expect("Superadmin acting as the reviewer: another programme's details", call('GET', `reviewer/applications/${otherProgramme}`, { token: actingDetails }), 404, 'APPLICATION_NOT_FOUND');
            }
            await call('POST', 'acting/exit', { token: actingDetails });

            const removedApps = await removeTempApplications();
            const restored = await restoreSemesters();
            console.log(`(removed ${removedApps} temporary application(s); ${restored})`);
        }
    }

    section('4h. Decisions (reviewer Group 6): allowed changes, one decision at a time, grade and reason');
    {
        const programmeOfB = d.studentB.programme_id;
        const neptun = `SC${Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, 'X')}`.slice(0, 6);
        const student = (await pool.query(
            `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
             VALUES ('Security Check Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id, role, programme_id`,
            [`student-${Date.now().toString(36)}${TEST_DOMAIN}`, neptun, programmeOfB]
        )).rows[0];
        const T = tokenFor(student);
        let seq = 0;
        const appIn = async (status, programmeId = programmeOfB) => {
            seq += 1;
            const code = `SECD${Date.now().toString(36)}${seq}`.toUpperCase();
            const decided = status === 'approved' || status === 'rejected';
            const { rows } = await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status,
                     final_grade, decided_by_role, decided_at, info_requested_at, info_deadline, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5::varchar, CASE WHEN $5::varchar = 'approved' THEN 4 END,
                         CASE WHEN $6 THEN 'reviewer' END, CASE WHEN $6 THEN now() END,
                         CASE WHEN $5::varchar = 'needs_info' THEN now() END, CASE WHEN $5::varchar = 'needs_info' THEN now() + interval '2 days' END, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course)))
                 RETURNING id`,
                [student.id, programmeId, JSON.stringify([{ course_code: code, course_name: 'Decision check', credits: 3 }]), code, status, decided]
            );
            return rows[0].id;
        };
        const decide = (id, json, token = R) => call('PUT', `applications/${id}/status`, { token, json });
        const statusOf = async (id) => (await pool.query(
            'SELECT status, final_grade, reviewer_decision, reviewer_grade, decided_by, decided_by_role, decided_at, decision_rationale, info_deadline, info_deadline = info_reply_deadline(info_requested_at) AS deadline_rule FROM applications WHERE id = $1', [id]
        )).rows[0];

        // Only pending -> approved / rejected / needs_info
        const refusedFrom = { needs_info: 'WAITING_FOR_STUDENT', approved: 'ALREADY_DECIDED', rejected: 'ALREADY_DECIDED', withdrawn: 'APPLICATION_WITHDRAWN' };
        for (const [from, code] of Object.entries(refusedFrom)) {
            const id = await appIn(from);
            for (const json of [{ status: 'approved', final_grade: 4 }, { status: 'rejected', note: 'x' }, { status: 'needs_info', note: 'x' }]) {
                await expect(`From ${from} to ${json.status}`, decide(id, json), 409, code);
            }
            report((await statusOf(id)).status === from, `The refused changes left ${from} as it was`);
        }
        const pendingOne = await appIn('pending');
        await expect('Back to pending (only the student\'s reply does that)', decide(pendingOne, { status: 'pending' }), 400, 'INVALID_STATUS');
        await expect('Set withdrawn (only the student does that)', decide(pendingOne, { status: 'withdrawn' }), 400, 'INVALID_STATUS');

        // What each decision needs
        const invalid = [
            ['Approve without a grade', { status: 'approved' }, 'GRADE_REQUIRED'],
            ['Approve with grade 1', { status: 'approved', final_grade: 1 }, 'INVALID_FINAL_GRADE'],
            ['Approve with grade 6', { status: 'approved', final_grade: 6 }, 'INVALID_FINAL_GRADE'],
            ['Approve with grade 4.5', { status: 'approved', final_grade: 4.5 }, 'INVALID_FINAL_GRADE'],
            ['Approve with grade "4" as text', { status: 'approved', final_grade: '4' }, 'INVALID_FINAL_GRADE'],
            ['Reject without a reason', { status: 'rejected', note: '   ' }, 'RATIONALE_REQUIRED'],
            ['Reject with a grade', { status: 'rejected', note: 'x', final_grade: 4 }, 'GRADE_ONLY_ON_APPROVE'],
            ['Request information without a message', { status: 'needs_info' }, 'MESSAGE_REQUIRED'],
            ['A note of 2001 characters', { status: 'rejected', note: 'x'.repeat(2001) }, 'NOTE_TOO_LONG'],
        ];
        for (const [name, json, code] of invalid) await expect(name, decide(pendingOne, json), 400, code);
        report((await statusOf(pendingOne)).status === 'pending', 'The refused decisions left the application pending');

        // Two decisions at the same moment: exactly one is saved
        const both = await Promise.all([
            decide(pendingOne, { status: 'approved', final_grade: 4, note: 'Security check approval' }),
            decide(pendingOne, { status: 'approved', final_grade: 5 }, S),
        ]);
        const statuses = both.map((r) => `${r.status}${r.code ? ` ${r.code}` : ''}`).sort();
        report(statuses.join(' | ') === '200 | 409 ALREADY_DECIDED', 'Two decisions at once: one saved, the other 409 ALREADY_DECIDED', statuses.join(' | '));
        const decidedEvents = (await pool.query("SELECT count(*)::int AS n FROM application_events WHERE application_id = $1 AND kind = 'decided'", [pendingOne])).rows[0].n;
        const approvedRow = await statusOf(pendingOne);
        // Round 2 Group 2: the decision waits for the committee; the reviewer's grade is kept, no final grade yet
        report(decidedEvents === 1 && approvedRow.status === 'awaiting_committee' && [4, 5].includes(approvedRow.reviewer_grade)
            && approvedRow.final_grade === null && approvedRow.decided_at,
        'One decision in the history, saved with its grade and date (awaiting the committee)', `${decidedEvents} event(s), reviewer grade ${approvedRow.reviewer_grade}`);

        // A reviewer's approval with a note; the admin's rejection
        const approved = await appIn('pending');
        await expect('Reviewer approves with grade 4 and a note', decide(approved, { status: 'approved', final_grade: 4, note: 'Well documented.' }), 200);
        const a = await statusOf(approved);
        report(a.reviewer_decision === 'approved' && a.reviewer_grade === 4 && a.final_grade === null && a.decided_by === d.reviewer.id
            && a.decided_by_role === 'reviewer' && a.decision_rationale === 'Well documented.',
        "Approval saved: the reviewer's grade, reviewer, date and note; no final grade until the committee", `${a.decided_by_role} #${a.decided_by}, grade ${a.reviewer_grade}`);
        const rejected = await appIn('pending');
        await expect('Admin rejects with a reason', decide(rejected, { status: 'rejected', note: 'Different content.' }, S), 200);
        const r = await statusOf(rejected);
        report(r.decided_by_role === 'admin' && r.decided_by === d.admin.id && r.decided_at && r.final_grade === null && r.decision_rationale === 'Different content.',
            'An admin decision is stored as admin, with the date and reason', `${r.decided_by_role} #${r.decided_by}`);

        // Request information: the deadline, and no decision fields
        const asked = await appIn('pending');
        await expect('Reviewer requests information', decide(asked, { status: 'needs_info', note: 'Please send the syllabus.' }), 200);
        const q = await statusOf(asked);
        report(q.status === 'needs_info' && q.deadline_rule === true && q.decided_at === null && q.decided_by_role === null && q.final_grade === null,
            'Request for information: reply deadline by the rule, no decision fields', `${q.info_deadline?.toISOString?.()}`);

        // Another programme: 404 (not 409), whatever its status
        if (d.studentA.programme_id !== programmeOfB) {
            const elsewhere = await appIn('pending', d.studentA.programme_id);
            await expect("Reviewer decides another programme's application", decide(elsewhere, { status: 'approved', final_grade: 4 }), 404, 'APPLICATION_NOT_FOUND');
            report((await statusOf(elsewhere)).status === 'pending', "Another programme's application stays pending");
        } else skip("Reviewer decides another programme's application", 'students A and B are in the same programme');

        // Round 2 Group 2: while the committee hasn't decided, the student sees neither grade nor reason
        // (the final result with its grade and reason: section 4w, after the committee's step)
        const mine = await call('GET', 'applications/mine', { token: T });
        const mineApproved = (mine.body?.applications || []).find((x) => x.id === approved);
        const mineRejected = (mine.body?.applications || []).find((x) => x.id === rejected);
        report(mineApproved?.status === 'awaiting_committee' && mineApproved?.final_grade === null && mineApproved?.decision_rationale === null
            && mineRejected?.status === 'awaiting_committee' && mineRejected?.decision_rationale === null
            && !JSON.stringify(mine.body).includes(String(d.reviewer.name)),
        "The student's list: under committee review, no grade or reason yet, never the reviewer's name", `${mineApproved?.status}`);

        // The database itself refuses an approval without a grade (migration 011)
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const refused = await client.query("UPDATE applications SET status = 'approved', final_grade = NULL WHERE id = $1", [asked]).then(() => 'allowed', (err) => err.constraint || err.message);
            report(refused === 'applications_approved_has_grade', 'The database refuses an approval without a grade', refused);
        } finally {
            await client.query('ROLLBACK').catch(() => {});
            client.release();
        }

        const removed = await removeTestStudents();
        console.log(`(removed the temporary student (${removed}) with their applications and history)`);
    }

    section('4i. Admin overview per programme (reviewer Group 7): superadmin only, no email addresses');
    {
        await expect('Overview without a token', call('GET', 'admin/reviewer-overview'), 401, 'NO_TOKEN');
        await expect('Student: admin overview', call('GET', 'admin/reviewer-overview', { token: A }), 403, 'FORBIDDEN_ROLE');
        await expect('Reviewer: admin overview', call('GET', 'admin/reviewer-overview', { token: R }), 403, 'FORBIDDEN_ROLE');
        const overview = await call('GET', 'admin/reviewer-overview', { token: S });
        const rows = overview.body?.programmes || [];
        const allowed = ['code', 'name_en', 'name_hu', 'name_de', 'reviewer', 'extras', 'pending', 'needs_info'];
        const extra = [...new Set(rows.flatMap((p) => Object.keys(p).filter((k) => !allowed.includes(k))
            .concat(p.reviewer ? Object.keys(p.reviewer).filter((k) => k !== 'name').map((k) => `reviewer.${k}`) : [])
            .concat((p.extras || []).flatMap((x) => Object.keys(x).filter((k) => !['name', 'can_assist'].includes(k)).map((k) => `extras.${k}`)))))];
        report(overview.status === 200 && rows.length > 0 && extra.length === 0 && !JSON.stringify(overview.body).includes('@'),
            'Superadmin: overview with names and numbers only (no email addresses, no ids)', extra.length ? `extra: ${extra.join(', ')}` : `${rows.length} programme(s)`);
        const counts = (await pool.query(
            `SELECT p.code, count(a.id) FILTER (WHERE a.status = 'pending')::int AS pending, count(a.id) FILTER (WHERE a.status = 'needs_info')::int AS needs_info
             FROM programmes p LEFT JOIN applications a ON a.programme_id = p.id GROUP BY p.code`
        )).rows;
        const differ = counts.filter((c) => {
            const row = rows.find((p) => p.code === c.code);
            return !row || row.pending !== c.pending || row.needs_info !== c.needs_info;
        });
        report(differ.length === 0, 'The overview counts match the database for every programme', differ.length ? `differ: ${differ.map((c) => c.code).join(', ')}` : '');
        const withoutReviewer = (await pool.query(
            `SELECT code FROM programmes p WHERE NOT EXISTS (SELECT 1 FROM staff_programmes sp JOIN users r ON r.id = sp.user_id AND r.deactivated_at IS NULL
                                                           WHERE sp.programme_id = p.id AND sp.role = 'main' AND sp.ended_at IS NULL)`
        )).rows.map((r) => r.code);
        report(rows.every((p) => (p.reviewer === null) === withoutReviewer.includes(p.code)), 'Programmes without an active reviewer are shown without one', withoutReviewer.join(', ') || 'none');
    }

    section('4j. Past semesters (reviewer group L3): read-only, own programme only, files kept');
    {
        const programmeOfB = d.studentB.programme_id; // the test reviewer's programme
        const programmeOfA = d.studentA.programme_id;
        const crossProgramme = programmeOfA !== programmeOfB;
        const stamp = Date.now().toString(36);
        const pdf = Buffer.from('%PDF-1.4\n% security check\n%%EOF\n');
        const testFiles = [];
        // A file owned by student A, stored like an upload
        const storeFile = async (label) => {
            const name = `security-check-${stamp}-${label}.pdf`;
            await minioClient.putObject(EVIDENCE_BUCKET, name, pdf, pdf.length, {
                'Content-Type': 'application/pdf', 'X-Amz-Meta-Uploader-Id': String(d.studentA.id), 'X-Amz-Meta-Uploader-Role': 'student',
            });
            testFiles.push(name);
            return name;
        };
        let seq = 0;
        const pastApp = async (programmeId, status, semesterId, file = null) => {
            seq += 1;
            const code = `SECP${stamp}${seq}`.toUpperCase();
            const decided = status === 'approved' || status === 'rejected';
            const { rows } = await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($7)::int, ($5)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, fulfilled_courses_json, target_courses, target_course_code, status, semester_id,
                     decided_by_role, decided_at, final_grade, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5, $6::varchar, $7, CASE WHEN $8 THEN 'admin' END, CASE WHEN $8 THEN now() END,
                         CASE WHEN $6::varchar = 'approved' THEN 4 END, CASE WHEN ($6::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($4)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course)))
                 RETURNING id`,
                [d.studentA.id, programmeId, JSON.stringify(file ? [{ course_name: 'Past semester check', credits: 1, file }] : []),
                    JSON.stringify([{ course_code: code, course_name: 'Security check past', credits: 1 }]), code, status, semesterId, decided]
            );
            tempApplicationIds.push(rows[0].id);
            return rows[0].id;
        };
        const newSemester = async (year) => {
            const { rows } = await pool.query(INSERT_SEMESTER_SQL, [`Security check L3 ${year} ${stamp}`, `${year}-02-01`, `${year}-02-10`, `${year}-06-30`, 'closed']);
            tempSemesterIds.push(rows[0].id);
            return rows[0].id;
        };

        try {
            const past = await newSemester(2002); // has applications of both programmes
            const otherOnly = await newSemester(2003); // only the other programme's
            const fileOwn = await storeFile('own');
            const fileOther = await storeFile('other');
            const decidedOwn = await pastApp(programmeOfB, 'approved', past, fileOwn);
            const pendingOwn = await pastApp(programmeOfB, 'pending', past); // left open (the job would close it)
            const withdrawnOwn = await pastApp(programmeOfB, 'withdrawn', past);
            const otherApp = crossProgramme ? await pastApp(programmeOfA, 'rejected', past, fileOther) : null;
            if (crossProgramme) await pastApp(programmeOfA, 'rejected', otherOnly);

            // The semester list
            const semesters = await call('GET', 'reviewer/semesters', { token: R });
            const pastIds = (semesters.body?.past || []).map((x) => x.id);
            report(semesters.status === 200 && pastIds.includes(past) && (!crossProgramme || !pastIds.includes(otherOnly)),
                "Past semesters: only those with the reviewer's own programme's applications", `${pastIds.length} listed`);
            await expect('Student lists the reviewer semesters', call('GET', 'reviewer/semesters', { token: A }), 403, 'FORBIDDEN_ROLE');

            // The list of a past semester
            const list = await call('GET', `reviewer/applications?semester=${past}`, { token: R });
            const ids = (list.body?.applications || []).map((r) => r.id);
            report(list.status === 200 && list.body.read_only === true && ids.includes(decidedOwn) && ids.includes(pendingOwn)
                && !ids.includes(withdrawnOwn) && (!otherApp || !ids.includes(otherApp)),
            "Past semester list: read-only, own programme only, no withdrawn", `${ids.length} row(s)`);
            // A semester in progress is a filter of the current view (round 2 Group 1), not read-only
            const currentId = (await pool.query("SELECT id FROM semester_bounds WHERE status = 'active' LIMIT 1")).rows[0]?.id;
            if (currentId) {
                const filtered = await call('GET', `reviewer/applications?semester=${currentId}`, { token: R });
                report(filtered.status === 200 && filtered.body.read_only === false && (filtered.body.applications || []).every((a) => a.semester_id === currentId),
                    'A semester in progress: its applications only, not read-only', `${filtered.status}`);
            }
            const setupId = (await pool.query("SELECT id FROM semester_bounds WHERE status = 'setup' LIMIT 1")).rows[0]?.id;
            if (setupId) await expect('A semester still in setup', call('GET', `reviewer/applications?semester=${setupId}`, { token: R }), 404, 'SEMESTER_NOT_FOUND');
            await expect('A semester id that is not a number', call('GET', 'reviewer/applications?semester=abc', { token: R }), 404, 'SEMESTER_NOT_FOUND');
            await expect('A semester that does not exist', call('GET', 'reviewer/applications?semester=999999999', { token: R }), 404, 'SEMESTER_NOT_FOUND');
            const actingPast = await actingTokenFor(S, d.reviewer);
            const asReviewer = await call('GET', `reviewer/applications?semester=${past}`, { token: actingPast });
            report(asReviewer.status === 200 && JSON.stringify((asReviewer.body?.applications || []).map((r) => r.id).sort()) === JSON.stringify([...ids].sort()),
                'Superadmin acting as the reviewer gets the same past semester list', `${asReviewer.status}`);
            await call('POST', 'acting/exit', { token: actingPast });

            // Details
            const details = await call('GET', `reviewer/applications/${decidedOwn}`, { token: R });
            report(details.status === 200 && details.body.application.read_only === true && details.body.application.semester?.id === past,
                'Past semester details open, marked read-only', `${details.status}`);
            if (otherApp) await expect("Another programme's past-semester details", call('GET', `reviewer/applications/${otherApp}`, { token: R }), 404, 'APPLICATION_NOT_FOUND');

            // No change of any kind, for anyone
            await expect('Reviewer decides a pending past-semester application', call('PUT', `applications/${pendingOwn}/status`, { token: R, json: { status: 'approved', final_grade: 4 } }), 409, 'SEMESTER_ENDED');
            await expect('Reviewer requests information on it', call('PUT', `applications/${pendingOwn}/status`, { token: R, json: { status: 'needs_info', note: 'x' } }), 409, 'SEMESTER_ENDED');
            await expect('Superadmin rejects it', call('PUT', `applications/${pendingOwn}/status`, { token: S, json: { status: 'rejected', note: 'x' } }), 409, 'SEMESTER_ENDED');
            await expect('Reviewer changes a decided past-semester application', call('PUT', `applications/${decidedOwn}/status`, { token: R, json: { status: 'rejected', note: 'x' } }), 409, 'SEMESTER_ENDED');
            await expect('The student withdraws a pending past-semester application', call('PUT', `applications/${pendingOwn}/withdraw`, { token: A }), 409, 'SEMESTER_ENDED');
            const after = (await pool.query('SELECT status FROM applications WHERE id = ANY($1) ORDER BY id', [[decidedOwn, pendingOwn]])).rows.map((r) => r.status);
            const history = (await pool.query('SELECT count(*)::int AS n FROM application_events WHERE application_id = ANY($1)', [[decidedOwn, pendingOwn]])).rows[0].n;
            report(JSON.stringify(after) === JSON.stringify(['approved', 'pending']) && history === 0, 'The refused changes saved nothing (status and history)', after.join(', '));
            if (otherApp) await expect("Reviewer decides another programme's past application", call('PUT', `applications/${otherApp}/status`, { token: R, json: { status: 'approved', final_grade: 4 } }), 404, 'APPLICATION_NOT_FOUND');

            // Files of past semesters still open, for the right reviewer only
            await expect("Reviewer opens a past-semester file of their programme", call('GET', `uploads/${encodeURIComponent(fileOwn)}`, { token: R }), 200);
            if (crossProgramme) await expect("Reviewer opens another programme's past-semester file", call('GET', `uploads/${encodeURIComponent(fileOther)}`, { token: R }), 404, 'FILE_NOT_FOUND');

            // A file a submitted application uses can't be deleted; an unused one can
            await expect('Student deletes a file used by a submitted application', call('DELETE', `uploads/${encodeURIComponent(fileOwn)}`, { token: A }), 409, 'FILE_IN_USE');
            report((await getFileOwner(fileOwn)).exists, 'The file is still there');
            const unused = await storeFile('unused');
            await expect('Student deletes an unused file of their own', call('DELETE', `uploads/${encodeURIComponent(unused)}`, { token: A }), 200);
            await expect("Student deletes another student's file", call('DELETE', `uploads/${encodeURIComponent(fileOwn)}`, { token: B }), 403, 'NOT_OWNER');
        } finally {
            const removedApps = await removeTempApplications();
            const restored = await restoreSemesters();
            for (const name of testFiles) await minioClient.removeObject(EVIDENCE_BUCKET, name).catch(() => {});
            console.log(`(removed ${removedApps} temporary application(s), ${testFiles.length} test file(s); ${restored})`);
        }
    }

    section('4k. Admin foundation (admin round Group 1): 401/403/400 on admin routes, acting as a student or reviewer');
    {
        const programmeOfB = d.studentB.programme_id;
        // 403 for students and reviewers on every admin-only route (401 without a token: section 1)
        const adminOnly = [
            ['GET', 'users'], ['GET', 'users/staff'], ['PUT', `users/${d.admin.id}/deactivate-admin`], ['POST', 'admin/semesters/1/close-now'],
            ['GET', 'archive'], ['POST', 'archive/generate'], ['GET', 'archive/x.pdf/download'], ['GET', 'admin/reviewer-overview'],
            ['POST', 'users/invites'], ['GET', 'users/invites'], ['POST', 'users/invites/1/resend'],
            ['DELETE', 'users/invites/1'], ['PUT', `users/${d.reviewer.id}/remove-reviewer`], ['POST', 'acting/start'],
        ];
        for (const [method, path] of adminOnly) {
            const json = method === 'GET' ? undefined : {};
            await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json }), 403, 'FORBIDDEN_ROLE');
        }

        // 400 for bad input
        await expect('Deactivate an admin with id "abc"', call('PUT', 'users/abc/deactivate-admin', { token: S }), 400, 'INVALID_ID');
        await expect('Deactivate an admin with id "0"', call('PUT', 'users/0/deactivate-admin', { token: S }), 400, 'INVALID_ID');
        await expect('Invite with an unknown role', call('POST', 'users/invites', { token: S, json: { email: 'x@security-check.invalid', role: 'owner' } }), 400, 'INVALID_ROLE');
        await expect('The old open/close toggle is gone', call('PUT', 'settings/toggle', { token: S, json: { isOpen: false } }), 404);
        await expect('Close now with a reason that is not text', call('POST', 'admin/semesters/1/close-now', { token: S, json: { reason: 42 } }), 400, 'INVALID_REASON');
        await expect('Term book with a broken date', call('POST', 'archive/generate', { token: S, json: { from: '2026-13-01', to: '2026-12-31' } }), 400, 'INVALID_DATES');
        await expect('Term book download with a strange name', call('GET', 'archive/..%2Fsecret/download', { token: S }), 400, 'INVALID_ARCHIVE_NAME');
        await expect('Resend an invite with id "abc"', call('POST', 'users/invites/abc/resend', { token: S }), 400, 'INVALID_ID');
        await expect('Cancel an invite with id "abc"', call('DELETE', 'users/invites/abc', { token: S }), 400, 'INVALID_ID');
        await expect('Remove a reviewer with id "1.5"', call('PUT', 'users/1.5/remove-reviewer', { token: S }), 400, 'INVALID_ID');
        await expect('Invite with a broken email', call('POST', 'users/invites', { token: S, json: { email: 'not-an-email', role: 'reviewer', programme_code: d.programmeCodes[0] } }), 400);
        await expect('Act as: userId "abc"', call('POST', 'acting/start', { token: S, json: { userId: 'abc' } }), 400, 'INVALID_USER_ID');
        await expect('Act as: no userId', call('POST', 'acting/start', { token: S, json: {} }), 400, 'INVALID_USER_ID');
        await expect('Act as: a user that does not exist', call('POST', 'acting/start', { token: S, json: { userId: d.goneUser.id } }), 404, 'USER_NOT_FOUND');
        await expect('Act as: a superadmin', call('POST', 'acting/start', { token: S, json: { userId: d.admin.id } }), 400, 'CANNOT_ACT_AS_ROLE');
        await expect('Exit without acting', call('POST', 'acting/exit', { token: S }), 400, 'NOT_ACTING');

        // A temporary student (decisions and withdrawals email them; @security-check.invalid)
        const neptun = `SK${Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, 'X')}`.slice(0, 6);
        const student = (await pool.query(
            `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
             VALUES ('Security Check Acting Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id, role, name, programme_id`,
            [`acting-${Date.now().toString(36)}${TEST_DOMAIN}`, neptun, programmeOfB]
        )).rows[0];
        let seq = 0;
        const pendingApp = async () => {
            seq += 1;
            const code = `SECK${Date.now().toString(36)}${seq}`.toUpperCase();
            return (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, 'pending', CASE WHEN ('pending')::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [student.id, programmeOfB, JSON.stringify([{ course_code: code, course_name: 'Acting check', credits: 3 }]), code]
            )).rows[0].id;
        };
        const decision = async (id) => (await pool.query('SELECT decided_by, decided_by_role, reviewed_by FROM applications WHERE id = $1', [id])).rows[0];
        const lastEvent = async (id) => (await pool.query('SELECT actor_role, actor_id FROM application_events WHERE application_id = $1 ORDER BY id DESC LIMIT 1', [id])).rows[0];
        const sessionRow = async (token) => (await pool.query('SELECT * FROM acting_sessions WHERE id = $1', [jwt.decode(token)?.acting?.sessionId || 0])).rows[0];

        // The decision record: the reviewer themselves
        const byReviewer = await pendingApp();
        await expect('Reviewer approves (grade 4)', call('PUT', `applications/${byReviewer}/status`, { token: R, json: { status: 'approved', final_grade: 4 } }), 200);
        const r1 = await decision(byReviewer);
        report(r1?.decided_by_role === 'reviewer' && r1?.decided_by === d.reviewer.id, 'A reviewer\'s approval stores reviewer + their id + date', `${r1?.decided_by_role} #${r1?.decided_by}`);
        // ... the admin as themselves
        const byAdmin = await pendingApp();
        await expect('Admin override: reject', call('PUT', `applications/${byAdmin}/status`, { token: S, json: { status: 'rejected', note: 'Admin check.' } }), 200);
        const r2 = await decision(byAdmin);
        report(r2?.decided_by_role === 'admin' && r2?.decided_by === d.admin.id, 'An admin override stores admin + the admin\'s id', `${r2?.decided_by_role} #${r2?.decided_by}`);

        // Acting as the reviewer
        const AR = await actingTokenFor(S, d.reviewer);
        report(!!AR, 'The admin can start acting as the reviewer');
        const rowR = AR ? await sessionRow(AR) : null;
        report(rowR?.admin_id === d.admin.id && rowR?.person_id === d.reviewer.id && rowR?.person_role === 'reviewer' && rowR?.started_at && !rowR?.ended_at,
            'The acting session is logged: admin, person, started, not ended', `#${rowR?.id}`);
        const header = await call('GET', 'reviewer/applications', { token: AR });
        report(header.status === 200 && header.body?.reviewer?.id === d.reviewer.id, 'Acting as the reviewer opens the reviewer\'s own dashboard', `${header.status}`);
        await expect('Acting as the reviewer: start acting again from inside', call('POST', 'acting/start', { token: AR, json: { userId: student.id } }), 403, 'FORBIDDEN_ROLE');
        await expect('Acting as the reviewer: admin-only route', call('GET', 'users/staff', { token: AR }), 403, 'FORBIDDEN_ROLE');
        const actingApproval = await pendingApp();
        await expect('Acting as the reviewer: approve (grade 5)', call('PUT', `applications/${actingApproval}/status`, { token: AR, json: { status: 'approved', final_grade: 5 } }), 200);
        const r3 = await decision(actingApproval);
        const e3 = await lastEvent(actingApproval);
        report(r3?.decided_by_role === 'admin' && r3?.decided_by === d.admin.id && r3?.reviewed_by === d.admin.id && e3?.actor_role === 'admin' && e3?.actor_id === d.admin.id,
            'An approval while acting as the reviewer is stored as admin (not the reviewer)', `${r3?.decided_by_role} #${r3?.decided_by}, event ${e3?.actor_role} #${e3?.actor_id}`);
        const refreshed = await call('POST', 'refresh-token', { token: AR });
        const refreshedActing = jwt.decode(refreshed.body?.token || '')?.acting;
        report(refreshed.status === 200 && refreshedActing?.sessionId === jwt.decode(AR).acting.sessionId && refreshedActing?.actorId === d.admin.id,
            'Refreshing an acting session keeps it an acting session', `${refreshed.status}`);
        report(jwt.decode(AR).sid === jwt.decode(S).sid && jwt.decode(refreshed.body?.token || '')?.sid === jwt.decode(S).sid,
            'An acting token, and its refresh, carry the admin\'s own login session', `${jwt.decode(AR).sid === jwt.decode(S).sid}`);

        // Acting as the student (starting a new one ends the reviewer one)
        const AT = await actingTokenFor(S, student);
        await expect('The earlier acting session ended when a new one started', call('GET', 'reviewer/applications', { token: AR }), 401, 'ACTING_ENDED');
        await expect('Acting as the student: "my applications"', call('GET', 'applications/mine', { token: AT }), 200);
        const actingWithdraw = await pendingApp();
        await expect('Acting as the student: withdraw', call('PUT', `applications/${actingWithdraw}/withdraw`, { token: AT }), 200);
        const e4 = await lastEvent(actingWithdraw);
        report(e4?.actor_role === 'admin' && e4?.actor_id === d.admin.id, 'A withdrawal while acting as the student is recorded as admin', `${e4?.actor_role} #${e4?.actor_id}`);
        await expect('Acting as the student: another student\'s application', call('GET', `applications/mine/${d.appOfB.id}`, { token: AT }), 404);

        // Exit
        const exit = await call('POST', 'acting/exit', { token: AT });
        const back = jwt.decode(exit.body?.token || '');
        report(exit.status === 200 && back?.id === d.admin.id && back?.role === 'superadmin' && !back?.acting && back?.sessionStart === jwt.decode(AT).sessionStart
            && back?.sid === jwt.decode(S).sid,
            'Exit returns the admin\'s own session (same login session and time)', `${exit.status}`);
        const rowT = await sessionRow(AT);
        report(!!rowT?.ended_at, 'Exit records when the acting session ended');
        await expect('The acting token after Exit', call('GET', 'applications/mine', { token: AT }), 401, 'ACTING_ENDED');
        await expect('The admin\'s token from Exit works', call('GET', 'users', { token: exit.body?.token }), 200);

        // Tokens the server did not issue, and sessions that ran out
        const adminSession = { sid: jwt.decode(S).sid, sessionStart: jwt.decode(S).sessionStart };
        const forged = signSessionToken({ id: student.id, role: 'student' }, { ...adminSession, acting: { sessionId: 999999999, actorId: d.admin.id, name: 'x' } });
        await expect('An acting token for a session that does not exist', call('GET', 'applications/mine', { token: forged }), 401, 'ACTING_ENDED');
        const AT2 = await actingTokenFor(S, student);
        // The reviewer's own login session, so the session check passes and the acting check decides
        const wrongActor = signSessionToken({ id: student.id, role: 'student' }, { sid: jwt.decode(R).sid, sessionStart: now(), acting: { ...jwt.decode(AT2).acting, actorId: d.reviewer.id } });
        await expect('An acting token naming another admin', call('GET', 'applications/mine', { token: wrongActor }), 401, 'ACTING_ENDED');
        const otherPerson = signSessionToken({ id: d.studentA.id, role: 'student' }, { ...adminSession, acting: jwt.decode(AT2).acting });
        await expect('An acting session used for another person', call('GET', 'applications/mine', { token: otherPerson }), 401, 'ACTING_ENDED');
        await pool.query("UPDATE acting_sessions SET started_at = now() - interval '2 hours' WHERE id = $1", [jwt.decode(AT2).acting.sessionId]);
        await expect('An acting session older than one hour', call('GET', 'applications/mine', { token: AT2 }), 401, 'ACTING_ENDED');
        report(!!(await sessionRow(AT2))?.ended_at, 'A session that ran out is closed in the log');

        // Nobody can act as a removed reviewer
        const removedReviewer = (await pool.query(
            `INSERT INTO users (name, email, password, role, is_verified, deactivated_at)
             VALUES ('Security Check Removed Reviewer', $1, 'not-a-password-hash', 'reviewer', true, now()) RETURNING id`,
            [`removed-${Date.now().toString(36)}${TEST_DOMAIN}`]
        )).rows[0];
        await expect('Act as a removed reviewer', call('POST', 'acting/start', { token: S, json: { userId: removedReviewer.id } }), 400, 'CANNOT_ACT_AS_REMOVED_REVIEWER');
        await pool.query('DELETE FROM users WHERE id = $1', [removedReviewer.id]);

        const removed = await removeTestStudents();
        console.log(`(removed the temporary student (${removed}) with their applications, history and acting sessions)`);
    }

    section('4l. Admins and reviewers (admin round Group 2): invites only, admin invites, deactivation, last admin');
    {
        const { spawnSync } = require('child_process');
        const stamp = Date.now().toString(36);
        const adminEmail = `admin-${stamp}${TEST_DOMAIN}`;
        const tokenOf = (link) => String(link || '').split('/invite/')[1] || '';
        const invite = (json) => call('POST', 'users/invites', { token: S, json });

        // Nobody becomes staff by registering
        await expect('Register from an unlisted (staff) domain', call('POST', 'register', { json: { neptun_code: 'ZZZ999', email: `x-${stamp}@staff-unlisted.invalid`, password: 'Long-Enough-Pass-1' } }), 400, 'EMAIL_DOMAIN_NOT_ALLOWED');
        await expect('Register from a subdomain of a listed domain', call('POST', 'register', { json: { neptun_code: 'ZZZ999', email: `x-${stamp}@sub.${TEST_STUDENT_DOMAIN}`, password: 'Long-Enough-Pass-1' } }), 400, 'EMAIL_DOMAIN_NOT_ALLOWED');
        report((await pool.query('SELECT count(*)::int AS n FROM users WHERE email LIKE $1', [`x-${stamp}@%`])).rows[0].n === 0, 'No account was created by those registrations');
        await expect('The role-change route is gone', call('PUT', `users/${d.studentA.id}/role`, { token: S, json: { newRole: 'superadmin' } }), 404);

        // Invite input
        await expect('Admin invite with a programme', invite({ email: adminEmail, role: 'superadmin', programme_code: d.programmeCodes[0] }), 400, 'PROGRAMME_ONLY_FOR_REVIEWERS');
        await expect('Admin invite with replace', invite({ email: adminEmail, role: 'superadmin', replace: true }), 400, 'PROGRAMME_ONLY_FOR_REVIEWERS');
        await expect('Reviewer invite without a programme', invite({ email: adminEmail, role: 'reviewer' }), 400, 'INVALID_PROGRAMME');
        await expect('Invite without a role', invite({ email: adminEmail }), 400, 'INVALID_ROLE');
        await expect('Invite with an unknown language', invite({ email: adminEmail, role: 'superadmin', language: 'fr' }), 400, 'UNSUPPORTED_LANGUAGE');
        await expect("Admin invite to an active admin's email", invite({ email: d.admin.email, role: 'superadmin' }), 409, 'EMAIL_TAKEN');
        await expect("Admin invite to a student's email", invite({ email: d.studentA.email, role: 'superadmin' }), 409, 'EMAIL_TAKEN');
        await expect('Invite list with an unknown status', call('GET', 'users/invites?status=open', { token: S }), 400, 'INVALID_STATUS');

        // An admin invite
        const created = await invite({ email: adminEmail, role: 'superadmin', language: 'en' });
        const token1 = tokenOf(created.body?.link);
        report(created.status === 201 && created.body.invite.role === 'superadmin' && Array.isArray(created.body.invite.programmes) && created.body.invite.programmes.length === 0 && created.body.invite.status === 'sent',
            'Admin invite: created, no programme, status sent', `${created.status} ${created.code || ''}`);
        const page = await call('GET', `invites/${token1}`);
        report(page.status === 200 && page.body.invite.role === 'superadmin' && Array.isArray(page.body.invite.programmes) && page.body.invite.programmes.length === 0, 'The accept page shows an admin invite without a programme', `${page.status}`);
        await expect('Accept the admin invite', call('POST', `invites/${token1}/accept`, { json: { name: 'Security Check Admin', password: 'Long-Enough-Pass-1' } }), 200);
        const newAdmin = (await pool.query('SELECT id, role, programme_id, is_verified, deactivated_at FROM users WHERE email = $1', [adminEmail])).rows[0];
        report(newAdmin?.role === 'superadmin' && newAdmin.programme_id === null && newAdmin.is_verified && !newAdmin.deactivated_at,
            'The new account is an active, verified admin', newAdmin ? `#${newAdmin.id}` : 'missing');
        const accepted = await call('GET', 'users/invites?status=accepted', { token: S });
        report((accepted.body?.invites || []).some((i) => i.email === adminEmail && i.status === 'accepted'), 'The invite now shows as accepted');
        const N = tokenFor(newAdmin);
        await expect('The new admin reads the staff list', call('GET', 'users/staff', { token: N }), 200);
        const staffList = await call('GET', 'users/staff', { token: S });
        const self = (staffList.body?.staff || []).find((p) => p.id === d.admin.id);
        report(self?.is_self === true && (staffList.body?.staff || []).every((p) => ['reviewer', 'committee', 'superadmin'].includes(p.role)), 'The staff list has staff only (reviewers, committee members, admins; never students), and marks yourself');
        await expect('A reviewer cannot remove themselves', call('PUT', `users/${d.reviewer.id}/remove-reviewer`, { token: R }), 403, 'FORBIDDEN_ROLE');

        // Deactivating admins
        await expect('Deactivate yourself', call('PUT', `users/${d.admin.id}/deactivate-admin`, { token: S }), 400, 'CANNOT_DEACTIVATE_SELF');
        await expect('Deactivate-admin on a reviewer', call('PUT', `users/${d.reviewer.id}/deactivate-admin`, { token: S }), 400, 'NOT_AN_ADMIN');
        await expect('Deactivate-admin on a user that does not exist', call('PUT', `users/${d.goneUser.id}/deactivate-admin`, { token: S }), 404, 'USER_NOT_FOUND');
        const actingN = await actingTokenFor(N, d.studentA);
        await expect('Deactivate the new admin', call('PUT', `users/${newAdmin.id}/deactivate-admin`, { token: S }), 200);
        await expect('The deactivated admin is refused on the next request', call('GET', 'users/staff', { token: N }), 401, 'ACCOUNT_DEACTIVATED');
        const nSession = await loginSessionOf(N);
        report(!!nSession?.ended_at && nSession.end_reason === 'deactivated', 'Deactivating the admin ended their login session (reason deactivated)', `${nSession?.end_reason}`);
        await expect('The deactivated admin cannot log in', call('POST', 'login', { json: { email: adminEmail, password: 'Long-Enough-Pass-1' } }), 403, 'ACCOUNT_DEACTIVATED');
        // The acting token carries the admin's own login session, which the deactivation ended
        await expect("The deactivated admin's acting session ends", call('GET', 'applications/mine', { token: actingN }), 401, 'SESSION_ENDED');
        const again = await call('PUT', `users/${newAdmin.id}/deactivate-admin`, { token: S });
        report(again.status === 200 && again.body.alreadyDeactivated === true, 'Deactivating again changes nothing', `${again.status}`);

        // Reactivation: same account, same id, new password
        await expect('Invite a deactivated admin as a reviewer', invite({ email: adminEmail, role: 'reviewer', programme_code: d.programmeCodes[0], replace: true }), 409, 'EMAIL_TAKEN_OTHER_ROLE');
        const reinvite = await invite({ email: adminEmail, role: 'superadmin' });
        const token2 = tokenOf(reinvite.body?.link);
        const shown = await call('GET', `invites/${token2}`);
        report(reinvite.status === 201 && shown.body?.invite?.existingName === 'Security Check Admin', 'Re-invite a deactivated admin: the accept page keeps the name', `${reinvite.status}`);
        // A login session left open from before (normally deactivation ended them all) ends with the new password
        const leftOpen = tokenFor(newAdmin);
        await sessionsSaved();
        const reaccepted = await call('POST', `invites/${token2}/accept`, { json: { password: 'Another-Pass-Word-2' } });
        const leftOpenRow = await loginSessionOf(leftOpen);
        report(leftOpenRow?.end_reason === 'password_reset', 'Accepting the re-invite (a new password) ends any session left open (reason password_reset)', `${leftOpenRow?.end_reason}`);
        const back = (await pool.query('SELECT id, deactivated_at FROM users WHERE email = $1', [adminEmail])).rows;
        report(reaccepted.status === 200 && reaccepted.body.reactivated === true && back.length === 1 && back[0].id === newAdmin.id && !back[0].deactivated_at,
            'Re-invite reactivates the same admin account (same id)', `#${back[0]?.id}`);
        await expect('The reactivated admin logs in with the new password', call('POST', 'login', { json: { email: adminEmail, password: 'Another-Pass-Word-2' } }), 200);
        await expect('The old password no longer works', call('POST', 'login', { json: { email: adminEmail, password: 'Long-Enough-Pass-1' } }), 401, 'INVALID_CREDENTIALS');

        // The last admin: two admins deactivating each other at the same moment leave one
        const otherActive = (await pool.query("SELECT count(*)::int AS n FROM users WHERE role = 'superadmin' AND deactivated_at IS NULL AND id NOT IN ($1, $2)", [d.admin.id, newAdmin.id])).rows[0].n;
        if (otherActive > 0) {
            skip('Two admins deactivating each other', `${otherActive} other active admin(s) in this database`);
        } else {
            adminBackup = { ids: [d.admin.id] };
            const [one, two] = await Promise.all([
                call('PUT', `users/${newAdmin.id}/deactivate-admin`, { token: S }),
                call('PUT', `users/${d.admin.id}/deactivate-admin`, { token: tokenFor(newAdmin) }),
            ]);
            const left = (await pool.query("SELECT count(*)::int AS n FROM users WHERE role = 'superadmin' AND deactivated_at IS NULL")).rows[0].n;
            const wins = [one, two].filter((r) => r.status === 200).length;
            const refusal = [one, two].find((r) => r.status !== 200);
            report(wins === 1 && left === 1 && ['LAST_ADMIN', 'ACCOUNT_DEACTIVATED'].includes(refusal?.code),
                'Two admins deactivating each other: exactly one succeeds, one admin stays active', `${one.status} ${one.code || ''} / ${two.status} ${two.code || ''}, active ${left}`);
            await restoreAdmin();
            S = tokenFor(d.admin); // the race may have deactivated this admin, ending its sessions
        }

        // The admin list shows which programmes have no reviewer (the admin decides those)
        const apps = await call('GET', 'applications', { token: S });
        report(apps.status === 200 && (apps.body.applications || []).every((a) => typeof a.programme_has_reviewer === 'boolean'),
            'The admin application list says whether each programme has an active reviewer');

        // First-admin script: only while no active admin exists, address from the command line or FIRST_ADMIN_EMAIL
        const script = (args, env = {}) => spawnSync(process.execPath, ['admin.js', ...args], { cwd: `${__dirname}/..`, env: { ...process.env, ...env }, encoding: 'utf8' });
        const noEmail = script([], { FIRST_ADMIN_EMAIL: '' });
        report(noEmail.status === 1 && /Usage/.test(noEmail.stderr), 'First-admin script without an address: usage, nothing created');
        const withAdmin = script([`first-${stamp}${TEST_DOMAIN}`]);
        const withEnv = script([], { FIRST_ADMIN_EMAIL: `first-${stamp}${TEST_DOMAIN}` });
        const firstInvites = (await pool.query('SELECT count(*)::int AS n FROM staff_invites WHERE email = $1', [`first-${stamp}${TEST_DOMAIN}`])).rows[0].n;
        report(withAdmin.status === 1 && withEnv.status === 1 && /already exists/.test(withAdmin.stderr) && firstInvites === 0,
            'First-admin script refuses while an active admin exists (argument and FIRST_ADMIN_EMAIL)', `${withAdmin.status} / ${withEnv.status}`);
        // With no active admin (all switched off for a moment, put back right after, also after a crash)
        const activeIds = (await pool.query("SELECT id FROM users WHERE role = 'superadmin' AND deactivated_at IS NULL")).rows.map((r) => r.id);
        adminBackup = { ids: activeIds };
        try {
            await pool.query('UPDATE users SET deactivated_at = now() WHERE id = ANY($1)', [activeIds]);
            const firstEmail = `first-${stamp}${TEST_DOMAIN}`;
            const ok = script([], { FIRST_ADMIN_EMAIL: firstEmail.toUpperCase() });
            const firstLink = (ok.stdout.match(/\/invite\/([0-9a-f]{64})/) || [])[1];
            const row = (await pool.query(
                `SELECT i.role, i.invited_by, (SELECT count(*)::int FROM staff_invite_programmes ip WHERE ip.invite_id = i.id) AS programmes
                 FROM staff_invites i WHERE i.email = $1 AND i.accepted_at IS NULL AND i.cancelled_at IS NULL`, [firstEmail]
            )).rows[0];
            report(ok.status === 0 && !!firstLink && row?.role === 'superadmin' && row.programmes === 0,
                'First-admin script with no active admin: creates an admin invite and prints its link', `${ok.status}`);
            const firstPage = firstLink ? await call('GET', `invites/${firstLink}`) : { status: 0 };
            report(firstPage.status === 200 && firstPage.body.invite.role === 'superadmin', 'The printed link opens the admin accept page', `${firstPage.status}`);
        } finally {
            await restoreAdmin();
        }

        const removed = await removeTestAdmins();
        console.log(`(removed ${removed} temporary admin(s) and their invites)`);
    }

    section('4m. Students and domains (admin round Group 3): allowed domains, registration, search (the programme change is gone since user management Group 1)');
    {
        const stamp = Date.now().toString(36);
        const domains = () => call('GET', 'admin/domains', { token: S });
        const adminOnly = [['GET', 'admin/domains'], ['POST', 'admin/domains'], ['DELETE', 'admin/domains/1'], ['GET', 'admin/students?q=ab'],
            ['GET', 'admin/students/1/programme-changes']];
        for (const [method, path] of adminOnly) {
            await expect(`No token: ${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
            await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
        }

        // Domain format, checked on the server
        for (const bad of ['', 'no-dot', 'has space.example', '*.example', 'a..example', '-bad.example', 'user@host.example', 'x'.repeat(250) + '.example']) {
            await expect(`Add domain "${bad.length > 30 ? `${bad.slice(0, 20)}…` : bad}"`, call('POST', 'admin/domains', { token: S, json: { domain: bad } }), 400, 'INVALID_DOMAIN');
        }
        await expect('Add a domain that is not text', call('POST', 'admin/domains', { token: S, json: { domain: 42 } }), 400, 'INVALID_DOMAIN');
        await expect('Add the test domain again', call('POST', 'admin/domains', { token: S, json: { domain: ` @${TEST_STUDENT_DOMAIN.toUpperCase()} ` } }), 409, 'DOMAIN_EXISTS');
        await expect('Remove a domain with id "abc"', call('DELETE', 'admin/domains/abc', { token: S }), 400, 'INVALID_ID');
        await expect('Remove a domain that does not exist', call('DELETE', 'admin/domains/999999999', { token: S }), 404, 'DOMAIN_NOT_FOUND');

        // Registration: only from a listed domain, always a student; name and programme from the roster
        const neptun = `S${stamp.slice(-5).toUpperCase().padStart(5, 'X')}`.slice(0, 6).replace(/[^A-Z0-9]/g, 'X');
        const email = `domain-${stamp}${TEST_DOMAIN}`;
        const programmeIdOf = async (code) => (await pool.query('SELECT id FROM programmes WHERE code = $1', [code])).rows[0].id;
        await addToRoster(neptun, 'Domain Check Student', email, await programmeIdOf(d.programmeCodes[0]));
        const registered = await call('POST', 'register', { json: { name: 'A Name Typed By Hand', email: email.toUpperCase(), password: 'Long-Enough-Pass-1', neptun_code: ` ${neptun.toLowerCase()} `, programme_code: d.programmeCodes[1] || 'NOPE', role: 'superadmin', language: 'en' } });
        const account = (await pool.query('SELECT id, role, name, programme_id FROM users WHERE email = $1', [email])).rows[0];
        report(registered.status === 200 && account?.role === 'student', 'Register from a listed domain: a student (a "role" in the request is ignored)', `${registered.status} ${account?.role}`);
        report(account?.name === 'Domain Check Student' && account.programme_id === null,
            'The name comes from the roster (a typed one is ignored); users.programme_id is not written', `${account?.name} ${account?.programme_id}`);
        await expect('The same Neptun code registers again', call('POST', 'register', { json: { email, password: 'Long-Enough-Pass-1', neptun_code: neptun } }), 409, 'ALREADY_REGISTERED');

        const listed = await domains();
        const testDomain = (listed.body?.domains || []).find((row) => row.domain === TEST_STUDENT_DOMAIN);
        report(listed.status === 200 && !!testDomain, 'The domain list shows the test domain', `${listed.status}`);
        await expect('Remove the test domain', call('DELETE', `admin/domains/${testDomain?.id}`, { token: S }), 200);
        addedTestDomain = false; // removed through the API; added back below
        const blocked = `domain2-${stamp}${TEST_DOMAIN}`;
        await expect('Register after the domain was removed', call('POST', 'register', { json: { email: blocked, password: 'Long-Enough-Pass-1', neptun_code: 'ZZZ998' } }), 400, 'EMAIL_DOMAIN_NOT_ALLOWED');
        report((await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [blocked])).rows[0].n === 0, 'Nothing was created for the refused registration');
        await pool.query('UPDATE users SET is_verified = true WHERE id = $1', [account?.id || 0]);
        await expect('An existing account from the removed domain still logs in', call('POST', 'login', { json: { email, password: 'Long-Enough-Pass-1' } }), 200);
        const readded = await call('POST', 'admin/domains', { token: S, json: { domain: `@${TEST_STUDENT_DOMAIN}` } });
        if (readded.status === 201) addedTestDomain = true;
        report(readded.status === 201 && readded.body.domain.domain === TEST_STUDENT_DOMAIN, 'Add a domain ("@" removed, lowercased)', `${readded.status}`);

        // Searching students
        await expect('Search with 1 character', call('GET', 'admin/students?q=a', { token: S }), 400, 'INVALID_SEARCH');
        const byNeptun = await call('GET', `admin/students?q=${neptun.toLowerCase()}`, { token: S });
        report(byNeptun.status === 200 && byNeptun.body.students.some((st) => st.user_id === account?.id && st.registered), 'Search finds the student by Neptun code', `${byNeptun.body?.students?.length}`);
        const wildcard = await call('GET', `admin/students?q=${encodeURIComponent('%_')}`, { token: S });
        report(wildcard.status === 200 && wildcard.body.students.every((st) => `${st.name}${st.email}${st.neptun_code}`.includes('%_')), 'Search treats % and _ literally', `${wildcard.body?.students?.length}`);
        report((await call('GET', `admin/students?q=${encodeURIComponent(d.reviewer.email)}`, { token: S })).body?.students?.length === 0, 'Search lists students only (not reviewers)');

        // The old "fix a student's programme" action is gone (user management Group 1: the roster
        // decides a student's programmes); its history is still listed
        await expect('The old programme change route is gone', call('PUT', `admin/students/${account?.id || 1}/programme`, { token: S, json: { programme_code: d.programmeCodes[0] } }), 404);
        await expect('The history of earlier programme changes is still listed', call('GET', `admin/students/${account?.id || 1}/programme-changes`, { token: S }), 200);

        const removed = await removeTestStudents();
        console.log(`(removed ${removed} temporary student(s) with their applications and programme changes)`);
    }

    section('4n. Semesters and catalogue (admin round Group 4): semesters, Neptun import preview and confirm, Keep / Hide / Delete, hidden items');
    {
        const stamp = Date.now().toString(36).toUpperCase().slice(-5);
        const code = `SC${stamp}`.slice(0, 20);
        const routes = [['GET', 'admin/semesters'], ['POST', 'admin/semesters'], ['PUT', 'admin/semesters/1'], ['POST', 'admin/semesters/1/activate'],
            ['GET', 'admin/semesters/1/warnings'], ['GET', 'admin/catalogue?semester_id=1'], ['PUT', 'admin/programmes/1/status'],
            ['DELETE', 'admin/programmes/1'], ['PUT', 'admin/courses/1/status'], ['DELETE', 'admin/courses/1']];
        for (const [method, path] of routes) {
            await expect(`No token: ${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
            await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
        }
        await expect('No token: import preview', callForm('admin/catalogue/preview', {}), 401, 'NO_TOKEN');
        await expect('Reviewer: import preview', callForm('admin/catalogue/preview', { token: R, file: 'x' }), 403, 'FORBIDDEN_ROLE');

        // Semesters: input checks, a setup semester far ahead, several in progress (round 2 Group 1)
        const semester = (json) => call('POST', 'admin/semesters', { token: S, json });
        const good = { name: `Security check ${stamp}`, opens_at: '2097-02-01T08:00', closes_at: '2097-02-28T23:59', end_date: '2097-06-30' };
        await expect('Semester without a name', semester({ ...good, name: ' ' }), 400, 'INVALID_SEMESTER_NAME');
        await expect('Semester with a broken time', semester({ ...good, opens_at: '2097-02-30T08:00' }), 400, 'INVALID_TIME');
        await expect('Semester closing before it opens', semester({ ...good, closes_at: '2097-01-01T08:00' }), 400, 'CLOSE_BEFORE_OPEN');
        await expect('Review deadline before applications close', semester({ ...good, review_end_at: '2097-02-20T10:00' }), 400, 'REVIEW_BEFORE_CLOSE');
        const created = await semester(good);
        const semesterId = created.body?.semester?.id;
        if (semesterId) catalogueBackup.semesterIds.push(semesterId);
        const opensBp = created.body?.semester?.opens_at;
        report(created.status === 201 && created.body.semester.status === 'setup' && opensBp === new Date('2097-02-01T07:00:00Z').toISOString(),
            'New semester: in setup, times stored in UTC from Budapest time (08:00 Budapest = 07:00 UTC in winter)', `${created.status} ${opensBp}`);
        report(created.body?.semester?.review_end_at === new Date('2097-03-14T22:59:00Z').toISOString(),
            'Without a review deadline: applications close + 14 days (23:59 Budapest)', `${created.body?.semester?.review_end_at}`);
        await expect('A second semester with the same name', semester({ ...good, opens_at: '2096-02-01T08:00', closes_at: '2096-02-28T23:59', end_date: '2096-06-30' }), 409, 'SEMESTER_NAME_TAKEN');
        await expect('A semester whose application period overlaps it', semester({ ...good, name: `Overlap ${stamp}`, opens_at: '2097-02-20T08:00', closes_at: '2097-03-10T23:59' }), 409, 'SEMESTERS_OVERLAP');
        // The next period may open while this one is still being reviewed: only the application periods must not overlap
        const next = await semester({ ...good, name: `Next ${stamp}`, opens_at: '2097-03-01T00:00', closes_at: '2097-03-10T23:59' });
        if (next.body?.semester?.id) catalogueBackup.semesterIds.push(next.body.semester.id);
        report(next.status === 201, 'A next semester whose period starts during this one\'s review time (same semester dates): allowed', `${next.status} ${next.code || ''}`);
        // Several semesters in progress at once (round 2 Group 1); put back in setup right after
        const activated = await call('POST', `admin/semesters/${semesterId}/activate`, { token: S });
        const inProgress = (await pool.query("SELECT count(*)::int AS n FROM semesters WHERE status = 'active'")).rows[0].n;
        report(activated.status === 200 && inProgress >= 1, 'Activate while another semester is in progress: allowed', `${activated.status} ${activated.code || ''}, ${inProgress} in progress`);
        await pool.query("UPDATE semesters SET status = 'setup' WHERE id = $1", [semesterId]);
        const warnings = await call('GET', `admin/semesters/${semesterId}/warnings`, { token: S });
        report(warnings.status === 200 && warnings.body.warnings.every((w) => w.no_courses), 'Warnings: the new semester has no courses yet for each programme', `${warnings.body?.warnings?.length}`);

        // Import: preview saves nothing; a bad row is reported by number and doesn't block the others
        const header = 'programme_code;programme_name_hu;programme_name_en;programme_name_de;course_code;course_name;credits';
        const row = (c, name, credits, hu = 'Biztonsági teszt') => `${code};${hu};Security check;Sicherheitstest;${c};${name};${credits}`;
        const file1 = `﻿${[header, row('SC1', 'First', 5), row('SC2', 'Second', 'x'), row('SC3', 'Third', 4), row('SC4', 'Fourth', 3, 'Más név'), row('SC5', 'Fifth', 6)].join('\r\n')}\r\n`;
        const programmesBefore = (await pool.query('SELECT count(*)::int AS n FROM programmes')).rows[0].n;
        const hiddenBefore = (await pool.query("SELECT count(*)::int AS n FROM programmes WHERE status = 'hidden'")).rows[0].n;
        // Fixes 1b: one programme per import, chosen first (here a new one)
        const newChoice = JSON.stringify({ new: { code, name_hu: 'Biztonsági teszt', name_en: 'Security check', name_de: 'Sicherheitstest' }, confirmed_different: true });
        const preview1 = await callForm('admin/catalogue/preview', { token: S, fields: { semester_id: semesterId, programme: newChoice }, file: file1 });
        const p1 = preview1.body?.preview || {};
        report(preview1.status === 200 && p1.newProgrammes?.some((p) => p.code === code) && p1.newCourses?.length === 3
            && p1.errors?.some((e) => e.row === 3 && e.code === 'CREDITS_NOT_A_NUMBER') && p1.errors?.some((e) => e.row === 5 && e.code === 'PROGRAMME_NAME_CONFLICT'),
        'Preview: new programme, 3 valid courses, bad rows 3 and 5 reported by number', `${preview1.status} ${p1.newCourses?.length} ${JSON.stringify(p1.errors)}`);
        report(p1.missingProgrammes === undefined, 'Other programmes are not part of the import (one programme per import)');
        report((await pool.query('SELECT count(*)::int AS n FROM programmes')).rows[0].n === programmesBefore, 'The preview saved nothing');
        await expect('Preview without a file', callForm('admin/catalogue/preview', { token: S, fields: { semester_id: semesterId, programme: newChoice } }), 400, 'NO_FILE');
        await expect('Preview of a file that is not UTF-8', callForm('admin/catalogue/preview', { token: S, fields: { semester_id: semesterId, programme: newChoice }, file: Buffer.from([0x41, 0xff, 0x3b]) }), 400, 'NOT_UTF8');
        await expect('Preview of a file without the columns', callForm('admin/catalogue/preview', { token: S, fields: { semester_id: semesterId, programme: newChoice }, file: 'a;b\n1;2' }), 400, 'MISSING_COLUMNS');
        await expect('Preview without choosing the programme', callForm('admin/catalogue/preview', { token: S, fields: { semester_id: semesterId }, file: file1 }), 400, 'INVALID_PROGRAMME');
        await expect('Confirm with another file than the preview', callForm('admin/catalogue/import', { token: S, fields: { semester_id: semesterId, hash: 'x'.repeat(64), programme: newChoice }, file: file1 }), 409, 'PREVIEW_MISMATCH');
        const confirmed1 = await callForm('admin/catalogue/import', { token: S, fields: { semester_id: semesterId, hash: p1.hash, programme: newChoice, decisions: '{}' }, file: file1 });
        catalogueBackup.programmeCodes.push(code);
        report(confirmed1.status === 200 && confirmed1.body.summary.programmesAdded === 1 && confirmed1.body.summary.coursesAdded === 3 && confirmed1.body.summary.rowsSkipped === 2,
            'Confirm: 1 programme and 3 courses saved, 2 rows skipped', `${confirmed1.status} ${JSON.stringify(confirmed1.body?.summary || confirmed1.body)}`);
        const realHidden = (await pool.query("SELECT count(*)::int AS n FROM programmes WHERE status = 'hidden' AND code <> $1", [code])).rows[0].n;
        report(realHidden === hiddenBefore, 'The import left every other programme as it was', `${hiddenBefore} hidden before, ${realHidden} after`);

        // Second file: SC1 changed, SC3 and SC5 missing (default Hide); an application uses SC3
        const courseId = async (c) => (await pool.query('SELECT c.id FROM courses c JOIN programmes p ON p.id = c.programme_id WHERE p.code = $1 AND c.course_code = $2 AND c.semester_id = $3', [code, c, semesterId])).rows[0]?.id;
        const sc3 = await courseId('SC3');
        const sc5 = await courseId('SC5');
        const programmeId = (await pool.query('SELECT id FROM programmes WHERE code = $1', [code])).rows[0].id;
        const existingChoice = JSON.stringify({ id: programmeId });
        const snapshot = [{ course_id: sc3, course_code: 'SC3', course_name: 'Third', credits: 4 }];
        const usingApp = (await pool.query(
            `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($4)::int, ('SC3')::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, committee_state, target_course_id)
             VALUES ($1, $2, '[]', $3, 'SC3', 'pending', $4, CASE WHEN ('pending')::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
            [d.studentA.id, programmeId, JSON.stringify(snapshot), semesterId]
        )).rows[0].id;
        const file2 = `${[header, row('SC1', 'First, renamed', 6)].join('\n')}\n`;
        const preview2 = await callForm('admin/catalogue/preview', { token: S, fields: { semester_id: semesterId, programme: existingChoice }, file: file2 });
        const p2 = preview2.body?.preview || {};
        const missing3 = p2.missingCourses?.find((c) => c.id === sc3);
        const missing5 = p2.missingCourses?.find((c) => c.id === sc5);
        report(p2.changedCourses?.some((c) => c.course_code === 'SC1' && c.before.credits === 5 && c.after.credits === 6), 'Preview: the changed course, old and new values');
        report(missing3?.default === 'hide' && missing5?.default === 'hide', "The programme's courses missing from the file default to Hide");
        report(missing3?.canDelete === false && missing3.blockedBy.includes('HAS_APPLICATIONS') && missing5?.canDelete === true, 'Delete is refused (with the reason) only for the course in use');
        const refused = await callForm('admin/catalogue/import', { token: S, fields: { semester_id: semesterId, hash: p2.hash, programme: existingChoice, decisions: JSON.stringify({ courses: { [sc3]: 'delete' } }) }, file: file2 });
        report(refused.status === 409 && refused.code === 'DELETE_IN_USE' && (await pool.query('SELECT credits FROM courses WHERE id = (SELECT id FROM courses WHERE course_code = $1 AND semester_id = $2)', ['SC1', semesterId])).rows[0].credits === 5,
            'Deleting a course in use is refused and nothing is saved', `${refused.status} ${refused.code}`);
        const confirmed2 = await callForm('admin/catalogue/import', { token: S, fields: { semester_id: semesterId, hash: p2.hash, programme: existingChoice, decisions: JSON.stringify({ courses: { [sc5]: 'delete' } }) }, file: file2 });
        const after = Object.fromEntries((await pool.query('SELECT id, status, credits FROM courses WHERE id = ANY($1)', [[sc3, sc5]])).rows.map((r) => [r.id, r]));
        report(confirmed2.status === 200 && after[sc3]?.status === 'hidden' && !after[sc5], 'Confirm: the course in use is hidden (all data kept), the unused one deleted', `${confirmed2.status}`);
        const kept = (await pool.query('SELECT target_courses, status FROM applications WHERE id = $1', [usingApp])).rows[0];
        const keptCourse = kept.target_courses?.[0] || {};
        report(kept.target_courses?.length === 1 && Object.entries(snapshot[0]).every(([key, value]) => keptCourse[key] === value) && kept.status === 'pending',
            'The import never changed the submitted application', JSON.stringify(kept.target_courses));

        // Programmes & Courses page and its Delete rule
        const page = await call('GET', `admin/catalogue?semester_id=${semesterId}`, { token: S });
        const own = page.body?.programmes?.find((p) => p.code === code);
        report(page.status === 200 && own && own.applications === 1 && own.canDelete === false, 'The page counts the applications and refuses Delete for a programme in use');
        await expect('Delete a programme in use', call('DELETE', `admin/programmes/${programmeId}?semester_id=${semesterId}`, { token: S }), 409, 'DELETE_IN_USE');
        await expect('Delete a course in use', call('DELETE', `admin/courses/${sc3}`, { token: S }), 409, 'DELETE_IN_USE');
        await expect('Change a status to something unknown', call('PUT', `admin/courses/${sc3}/status`, { token: S, json: { status: 'gone' } }), 400, 'INVALID_STATUS');

        // Student side: hidden courses and programmes are never offered
        const current = (await pool.query("SELECT id FROM semesters WHERE status = 'active'")).rows[0];
        const courseOfA = current && (await pool.query("SELECT id FROM courses WHERE programme_id = $1 AND semester_id = $2 AND status = 'active' LIMIT 1", [d.studentA.programme_id, current.id])).rows[0];
        if (!courseOfA) {
            skip('Hidden course and programme for students', 'no active semester course for student A');
        } else {
            catalogueBackup.hiddenCourses.push(courseOfA.id);
            await expect('Hide a course', call('PUT', `admin/courses/${courseOfA.id}/status`, { token: S, json: { status: 'hidden' } }), 200);
            const list = await call('GET', 'pte-courses', { token: A });
            report(list.status === 200 && !list.body.courses.some((c) => c.id === courseOfA.id), 'A hidden course is not offered to the student');
            await expect('Show it again', call('PUT', `admin/courses/${courseOfA.id}/status`, { token: S, json: { status: 'active' } }), 200);
            catalogueBackup.hiddenCourses.splice(0);

            const codeOfA = (await pool.query('SELECT code FROM programmes WHERE id = $1', [d.studentA.programme_id])).rows[0].code;
            catalogueBackup.hiddenProgrammes.push(d.studentA.programme_id);
            await expect('Hide student A\'s programme', call('PUT', `admin/programmes/${d.studentA.programme_id}/status`, { token: S, json: { status: 'hidden' } }), 200);
            const publicList = await call('GET', 'programmes');
            report(!publicList.body.programmes.some((p) => p.code === codeOfA), 'A hidden programme is not offered on the request-access form');
            await expect('Request access for a hidden programme', call('POST', 'access-requests', { json: { name: 'Hidden', email: `hidden-${stamp}${TEST_DOMAIN}`, neptun_code: 'ZZZ997', programme_code: codeOfA } }), 400, 'INVALID_PROGRAMME');
            const status = await call('GET', 'settings/status', { token: A });
            report(status.body?.submission?.state === 'programme_hidden' && status.body.submission.canSubmit === false, 'Its students see that no new application is possible');
            const blocked = await call('POST', 'applications', { token: A, json: { target_course_ids: [courseOfA.id] } });
            report(blocked.status === 403 && ['PROGRAMME_HIDDEN', 'SUBMISSIONS_CLOSED', 'NO_APPLICATION_PERIOD', 'APPLICATION_PERIOD_NOT_STARTED'].includes(blocked.code),
                'Its students cannot submit (refused by the server)', `${blocked.status} ${blocked.code}`);
            const mine = await call('GET', 'applications/mine', { token: A });
            report(mine.status === 200, 'They still see their existing applications');
            await expect('Show the programme again', call('PUT', `admin/programmes/${d.studentA.programme_id}/status`, { token: S, json: { status: 'active' } }), 200);
            catalogueBackup.hiddenProgrammes.splice(0);
        }

        await restoreCatalogue();
        report((await pool.query('SELECT count(*)::int AS n FROM programmes WHERE code = $1', [code])).rows[0].n === 0, '(the temporary programme and semester were removed)');
    }

    section('4o. Application period (admin round Group 5): Close now, Reopen until, late access, the closed period, the admin summary');
    {
        const stamp = Date.now().toString(36);
        const routes = [['POST', 'admin/semesters/1/close-now'], ['POST', 'admin/semesters/1/reopen'], ['GET', 'admin/late-access'],
            ['POST', 'admin/late-access'], ['DELETE', 'admin/late-access/1'], ['GET', 'admin/summary']];
        for (const [method, path] of routes) {
            await expect(`No token: ${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
            await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
        }
        const publicPeriod = await call('GET', 'settings/period');
        report(publicPeriod.status === 200 && publicPeriod.body.period && !('lateAccess' in publicPeriod.body.period) && !JSON.stringify(publicPeriod.body).includes('"id"'),
            'The public period (registration page): no ids, no late access', `${publicPeriod.status}`);

        const active = (await pool.query("SELECT id FROM semesters WHERE status = 'active'")).rows[0];
        if (!active) {
            skip('All application period controls', 'no active semester in this database');
        } else {
            const sid = active.id;
            semesterBackup = (await pool.query('SELECT id, applications_open_at, applications_close_at, review_end_at, end_date, close_reason, last_days_warning_days FROM semesters WHERE id = $1', [sid])).rows[0];
            const day = (offset) => pool.query(`SELECT to_char((now() AT TIME ZONE 'Europe/Budapest')::date + $1::int, 'YYYY-MM-DD') AS d`, [offset]).then((r) => r.rows[0].d);
            const endDay = await day(40);
            await pool.query(
                `UPDATE semesters SET applications_open_at = ((now() AT TIME ZONE 'Europe/Budapest')::date - 10)::timestamp AT TIME ZONE 'Europe/Budapest',
                     applications_close_at = (((now() AT TIME ZONE 'Europe/Budapest')::date + 20)::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest',
                     review_end_at = (((now() AT TIME ZONE 'Europe/Budapest')::date + 34)::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest',
                     end_date = $2::date, close_reason = NULL WHERE id = $1`,
                [sid, endDay]
            );
            const stateOf = async (token) => (await call('GET', 'settings/status', { token })).body?.submission;

            // Close now
            await expect('Close now with a 301-character reason', call('POST', `admin/semesters/${sid}/close-now`, { token: S, json: { reason: 'x'.repeat(301) } }), 400, 'REASON_TOO_LONG');
            await expect('Close now', call('POST', `admin/semesters/${sid}/close-now`, { token: S, json: { reason: 'Technical maintenance' } }), 200);
            const closed = await stateOf(A);
            report(closed?.state === 'closed_by_admin' && closed.canSubmit === false && closed.semester.closeReason === 'Technical maintenance',
                'Closed at once, with the reason shown to students', `${closed?.state}`);
            await expect('Submitting while closed (direct API call)', call('POST', 'applications', { token: A, json: {} }), 403, 'SUBMISSIONS_CLOSED');
            await expect('Saving a draft while closed', call('PUT', 'drafts/mine', { token: A, json: { version: 1, data: {} } }), 403, 'SUBMISSIONS_CLOSED');
            await expect('Registering while closed (direct API call)', call('POST', 'register', { json: { email: `closed-${stamp}${TEST_DOMAIN}`, password: 'Long-Enough-Pass-1', neptun_code: 'ZZZ996' } }), 403, 'APPLICATIONS_CLOSED');
            report((await call('GET', 'settings/period')).body?.period?.state === 'closed_by_admin', 'The registration page knows it is closed');
            await expect('Close now while already closed', call('POST', `admin/semesters/${sid}/close-now`, { token: S, json: {} }), 409, 'PERIOD_NOT_OPEN');
            report((await stateOf(R)) !== undefined, 'Reviewers keep working (their status still answers)');

            // A closed-period student: the needs-info application can still be answered, a pending one withdrawn
            let seq = 0;
            const tempOfA = async (status) => {
                seq += 1;
                const c = `SECO${stamp}${seq}`.toUpperCase();
                const id = (await pool.query(
                    `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($6)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, info_requested_at, info_deadline, committee_state, target_course_id)
                     VALUES ($1, $2, '[]', $3, $4, $5::varchar, $6, CASE WHEN $5::varchar = 'needs_info' THEN now() END, CASE WHEN $5::varchar = 'needs_info' THEN now() + interval '2 days' END, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                    [d.studentA.id, d.studentA.programme_id, JSON.stringify([{ course_code: c, course_name: 'Period check', credits: 1 }]), c, status, sid]
                )).rows[0].id;
                tempApplicationIds.push(id);
                return id;
            };
            const waiting = await tempOfA('needs_info');
            // A reply naming A's own upload that was removed from storage a moment before (as the clean-up of
            // unused files does): refused, and nothing changes; checked under the file-use lock, in the
            // transaction that would save the reply
            const replyUpload = new FormData();
            replyUpload.append('file', new Blob([Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(55, 0x20)])], { type: 'application/pdf' }), 'reply-cleaned-up.pdf');
            const replyFile = await fetch(`${API}/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${A}` }, body: replyUpload })
                .then((r) => r.json()).catch(() => null);
            if (replyFile?.fileName) {
                await minioClient.removeObject(EVIDENCE_BUCKET, replyFile.fileName);
                await expect("A reply with A's own file, deleted from storage just before (as the clean-up does)",
                    call('PUT', `applications/${waiting}/resubmit`, { token: A, json: { student_resubmit_note: 'With a removed file', new_files: replyFile.fileName } }), 403, 'FILES_NOT_OWNED');
                const afterRefusal = (await pool.query('SELECT status, supplemental_files FROM applications WHERE id = $1', [waiting])).rows[0];
                report(afterRefusal?.status === 'needs_info' && !afterRefusal.supplemental_files, 'The refused reply changed nothing', `${afterRefusal?.status} / ${afterRefusal?.supplemental_files || 'no files'}`);
            } else {
                skip("A reply with A's own file, deleted from storage just before", 'the test upload did not work');
            }
            await expect('While closed: reply to the needs-info application', call('PUT', `applications/${waiting}/resubmit`, { token: A, json: { student_resubmit_note: 'Here is the syllabus.' } }), 200);
            const pendingOfA = await tempOfA('pending');
            await expect('While closed: withdraw a pending application', call('PUT', `applications/${pendingOfA}/withdraw`, { token: A }), 200);
            const withdrawnBy = (await pool.query("SELECT actor_role, actor_id FROM application_events WHERE application_id = $1 AND kind = 'withdrawn'", [pendingOfA])).rows[0];
            report(withdrawnBy?.actor_role === 'student' && withdrawnBy.actor_id === d.studentA.id, 'Recorded as the student\'s own withdrawal');

            // Reopen until
            await expect('Reopen with a broken time', call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: 'tomorrow' } }), 400, 'INVALID_TIME');
            await expect('Reopen until a time in the past', call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(-1)}T10:00` } }), 400, 'TIME_NOT_IN_FUTURE');
            await expect('Reopen until after the review deadline', call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(45)}T10:00` } }), 400, 'AFTER_REVIEW_DEADLINE');
            await expect('Reopen until a future time', call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(5)}T23:59` } }), 200);
            const reopened = await stateOf(A);
            report(['open', 'last_days'].includes(reopened?.state) && reopened.canSubmit && !reopened.semester.closeReason, 'Open again for everyone, the reason cleared', `${reopened?.state}`);
            const closesNow = (await pool.query("SELECT to_char(applications_close_at AT TIME ZONE 'Europe/Budapest', 'YYYY-MM-DD HH24:MI') AS c FROM semesters WHERE id = $1", [sid])).rows[0].c;
            report(closesNow === `${await day(5)} 23:59`, 'The closing time is the new one (Budapest time)', closesNow);
            // Up to the review deadline (round 2 Group 1); fewer than 7 days left for reviewing: "tight"
            const tight = await call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(30)}T23:59` } });
            report(tight.status === 200 && tight.body.tight === true, 'Reopen until 4 days before the review deadline: allowed, marked tight (the screen offers to move it)', `${tight.status} ${tight.body?.tight}`);
            const moved = await call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(45)}T23:59`, review_end_at: `${await day(60)}T23:59` } });
            const reviewNow = (await pool.query("SELECT to_char(review_end_at AT TIME ZONE 'Europe/Budapest', 'YYYY-MM-DD HH24:MI') AS r FROM semesters WHERE id = $1", [sid])).rows[0].r;
            report(moved.status === 200 && moved.body.tight === false && reviewNow === `${await day(60)} 23:59`, 'Reopen until later, moving the review deadline in the same step', `${moved.status} ${reviewNow}`);
            await expect('Reopen with a review deadline before the new close', call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(45)}T23:59`, review_end_at: `${await day(44)}T23:59` } }), 400, 'AFTER_REVIEW_DEADLINE');
            await expect('Reopen until a future time (back to 5 days)', call('POST', `admin/semesters/${sid}/reopen`, { token: S, json: { until: `${await day(5)}T23:59` } }), 200);
            await expect('Last-days warning of 61 days', call('PUT', `admin/semesters/${sid}`, { token: S, json: { name: 'x', opens_at: '2026-01-01T00:00', closes_at: '2026-01-02T00:00', end_date: '2026-02-01', last_days: 61 } }), 400, 'INVALID_LAST_DAYS');

            // Late access while closed
            await call('POST', `admin/semesters/${sid}/close-now`, { token: S, json: {} });
            const lateEmail = `late-${stamp}${TEST_DOMAIN}`;
            const deadline = `${await day(2)}T23:59`;
            await expect('Late access without addresses', call('POST', 'admin/late-access', { token: S, json: { emails: ' ', deadline } }), 400, 'NO_EMAILS');
            await expect('Late access with a past deadline', call('POST', 'admin/late-access', { token: S, json: { emails: lateEmail, deadline: `${await day(-1)}T10:00` } }), 400, 'TIME_NOT_IN_FUTURE');
            await expect('Late access after the review deadline', call('POST', 'admin/late-access', { token: S, json: { emails: lateEmail, deadline: `${await day(70)}T10:00`, semester_id: sid } }), 400, 'AFTER_REVIEW_DEADLINE');
            await expect('Late access for a semester not in progress', call('POST', 'admin/late-access', { token: S, json: { emails: lateEmail, deadline, semester_id: 999999 } }), 404, 'SEMESTER_NOT_FOUND');
            const granted = await call('POST', 'admin/late-access', { token: S, json: { emails: `${lateEmail.toUpperCase()}, not-an-email, x-${stamp}@unlisted.invalid, ${d.reviewer.email}`, deadline, language: 'en' } });
            const result = Object.fromEntries((granted.body?.results || []).map((r) => [r.email, r]));
            report(granted.status === 201 && result[lateEmail]?.ok === true && result['not-an-email']?.code === 'INVALID_EMAIL'
                && result[`x-${stamp}@unlisted.invalid`]?.code === 'EMAIL_DOMAIN_NOT_ALLOWED' && result[d.reviewer.email]?.code === 'NOT_A_STUDENT_EMAIL',
            'Late access: granted (lowercased); bad address, unlisted domain and staff address each refused on their own', JSON.stringify(granted.body?.results));
            const lateNeptun = `L${stamp.slice(-5).toUpperCase()}`.slice(0, 6).replace(/[^A-Z0-9]/g, 'X').padEnd(6, 'X');
            await addToRoster(lateNeptun, 'Late Student', lateEmail, (await pool.query('SELECT id FROM programmes WHERE code = $1', [d.programmeCodes[0]])).rows[0].id);
            const registered = await call('POST', 'register', { json: { email: lateEmail.toUpperCase(), password: 'Long-Enough-Pass-1', neptun_code: lateNeptun } });
            report(registered.status === 200, 'With late access, registering while closed works (address matched without case)', `${registered.status} ${registered.code || ''}`);
            const lateStudent = (await pool.query('SELECT id FROM users WHERE email = $1', [lateEmail])).rows[0];
            if (lateStudent) {
                await pool.query('UPDATE users SET is_verified = true WHERE id = $1', [lateStudent.id]);
                const L = tokenFor({ id: lateStudent.id, role: 'student' });
                const lateState = await stateOf(L);
                report(lateState?.canSubmit === true && !!lateState.lateAccess?.deadline && lateState.state === 'closed_by_admin', 'They can submit until their deadline, which is shown');
                await expect('Submitting with late access passes the period check', call('POST', 'applications', { token: L, json: {} }), 400);
                report((await stateOf(A))?.canSubmit === false, 'Other students still cannot');
                const list = await call('GET', 'admin/late-access', { token: S });
                const grant = (list.body?.grants || []).find((g) => g.email === lateEmail);
                report(grant?.status === 'active' && grant.registered === true && grant.granted_by_name, 'The admin sees the grant: active, registered, who granted it');
                await expect('Revoke the late access', call('DELETE', `admin/late-access/${grant?.id}`, { token: S }), 200);
                report((await stateOf(L))?.canSubmit === false, 'Revoking takes effect at once');
                await expect('Submitting after it was revoked', call('POST', 'applications', { token: L, json: {} }), 403, 'SUBMISSIONS_CLOSED');
                const again = await call('DELETE', `admin/late-access/${grant?.id}`, { token: S });
                report(again.status === 200 && again.body.alreadyRevoked === true, 'Revoking again changes nothing');
            }
            await expect('Revoke a grant that does not exist', call('DELETE', 'admin/late-access/999999999', { token: S }), 404, 'LATE_ACCESS_NOT_FOUND');

            // The admin menu's summary matches the database
            const summary = (await call('GET', 'admin/summary', { token: S })).body?.summary;
            const truth = (await pool.query(
                `SELECT (SELECT count(*)::int FROM applications WHERE semester_id = $1 AND status = 'pending') AS pending,
                        (SELECT count(*)::int FROM allowed_domains) AS domains`, [sid]
            )).rows[0];
            report(summary?.pending === truth.pending && summary?.domains === truth.domains && summary?.activeSemester?.id === sid,
                'The admin summary (menu badges) matches the database', `${summary?.pending}/${truth.pending}`);

            const removedApps = await removeTempApplications();
            const restored = await restoreSemesters();
            const removedStudents = await removeTestStudents();
            console.log(`(removed ${removedApps} temporary application(s) and ${removedStudents} student(s) with their late access; ${restored})`);
        }
    }

    section('4p. Closing the semester (admin round Group 6; round 2: only when everything is decided, nobody rejected): preview = result, PDF book, read-only for everyone, Past semesters');
    {
        const stamp = Date.now().toString(36);
        const routes = [['GET', 'admin/semesters/1/close-preview'], ['POST', 'admin/semesters/1/close'], ['GET', 'admin/past-semesters'],
            ['GET', 'admin/past-semesters/1/applications'], ['GET', 'admin/past-semesters/1/applications/1'], ['GET', 'admin/past-semesters/1/export.csv'],
            ['GET', 'admin/past-semesters/1/book'], ['POST', 'admin/past-semesters/1/book']];
        for (const [method, path] of routes) {
            await expect(`No token: ${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
            await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
        }

        const realActive = (await pool.query("SELECT id, name FROM semesters WHERE status = 'active'")).rows[0];
        if (!realActive) {
            skip('Closing a semester', 'no active semester in this database');
        } else {
            closeBackup.drafts = (await pool.query('SELECT * FROM application_drafts')).rows;
            const tempName = `Security check close ${stamp}`;
            const tempId = (await pool.query(INSERT_SEMESTER_SQL, [tempName, '2001-02-01', '2001-03-01', '2001-06-30', 'setup'])).rows[0].id;
            closeBackup.tempSemesterId = tempId;
            closeBackup.realActiveId = realActive.id;
            await pool.query("UPDATE semesters SET status = 'setup' WHERE id = $1", [realActive.id]);
            await pool.query("UPDATE semesters SET status = 'active' WHERE id = $1", [tempId]);

            // A temporary student of the reviewer's programme (the emails go to @security-check.invalid)
            const neptun = `C${stamp.slice(-5).toUpperCase()}`.replace(/[^A-Z0-9]/g, 'X').padEnd(6, 'X').slice(0, 6);
            const student = (await pool.query(
                `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                 VALUES ('Security Check Close', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id, role`,
                [`close-${stamp}${TEST_DOMAIN}`, neptun, d.reviewer.programme_id]
            )).rows[0];
            let seq = 0;
            const app = async (status) => {
                seq += 1;
                const c = `SECP${stamp}${seq}`.toUpperCase();
                return (await pool.query(
                    `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($6)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id,
                         final_grade, decided_by_role, decided_at, info_requested_at, info_deadline, committee_state, target_course_id)
                     VALUES ($1, $2, '[]', $3, $4, $5::varchar, $6, CASE WHEN $5::varchar = 'approved' THEN 4 END, CASE WHEN $5::varchar = 'approved' THEN 'reviewer' END,
                             CASE WHEN $5::varchar = 'approved' THEN now() END, CASE WHEN $5::varchar = 'needs_info' THEN now() END,
                             CASE WHEN $5::varchar = 'needs_info' THEN now() + interval '2 days' END, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                    [student.id, d.reviewer.programme_id, JSON.stringify([{ course_code: c, course_name: 'Close check', credits: 3 }]), c, status, tempId]
                )).rows[0].id;
            };
            const pendingId = await app('pending');
            await app('pending');
            const waitingId = await app('needs_info');
            const approvedId = await app('approved');
            await pool.query("INSERT INTO late_access (email, semester_id, deadline) VALUES ($1, $2, now() + interval '1 day')", [`late-close-${stamp}${TEST_DOMAIN}`, tempId]);

            // Round 2 Group 1: closing needs the period over, no late access running and nothing undecided
            const tempOf = (summary) => (summary?.semesters || []).find((x) => x.id === tempId);
            report(tempOf((await call('GET', 'admin/summary', { token: S })).body?.summary)?.canClose === false,
                'Not ready to close while applications are undecided and late access runs (summary)');
            const appsList = await call('GET', 'applications', { token: S });
            report((appsList.body?.applications || []).every((a) => a.semester_id === tempId), 'The admin\'s Applications list shows the semesters in progress only');

            const preview = (await call('GET', `admin/semesters/${tempId}/close-preview`, { token: S })).body?.preview;
            const draftsBefore = (await pool.query('SELECT count(*)::int AS n FROM application_drafts')).rows[0].n;
            const programmeRow = (preview?.undecidedByProgramme || []).find((p) => p.pending === 2 && p.needs_info === 1);
            report(preview?.canClose === false && JSON.stringify(preview.blockers) === JSON.stringify(['LATE_ACCESS_ACTIVE', 'UNDECIDED_APPLICATIONS'])
                && !!programmeRow && preview.drafts + preview.draftsKept === draftsBefore,
            'Close preview: blocked by the late access and the undecided applications, listed per programme', JSON.stringify(preview));
            await expect('Close with a wrong name', call('POST', `admin/semesters/${tempId}/close`, { token: S, json: { confirm_name: 'Wrong name' } }), 400, 'CONFIRM_NAME_MISMATCH');
            await expect('Close without a name', call('POST', `admin/semesters/${tempId}/close`, { token: S, json: {} }), 400, 'CONFIRM_NAME_MISMATCH');
            await expect('Close a semester that is not in progress', call('POST', `admin/semesters/${realActive.id}/close`, { token: S, json: { confirm_name: realActive.name } }), 409, 'SEMESTER_NOT_ACTIVE');
            await expect('Close while late access runs', call('POST', `admin/semesters/${tempId}/close`, { token: S, json: { confirm_name: tempName } }), 409, 'LATE_ACCESS_ACTIVE');
            await pool.query('UPDATE late_access SET revoked_at = now() WHERE semester_id = $1 AND revoked_at IS NULL', [tempId]);
            await expect('Close while applications are undecided', call('POST', `admin/semesters/${tempId}/close`, { token: S, json: { confirm_name: tempName } }), 409, 'UNDECIDED_APPLICATIONS');
            report((await pool.query("SELECT count(*)::int AS n FROM application_events e JOIN applications a ON a.id = e.application_id WHERE a.semester_id = $1 AND e.kind = 'auto_rejected'", [tempId])).rows[0].n === 0,
                'Refused closes reject nobody');

            // Everything decided (the reviewer decides two, the student withdraws the one waiting for them)
            const secondPending = (await pool.query("SELECT id FROM applications WHERE semester_id = $1 AND status = 'pending' AND id <> $2", [tempId, pendingId])).rows[0].id;
            const T0 = tokenFor(student);
            await expect('The reviewer approves one', call('PUT', `applications/${pendingId}/status`, { token: R, json: { status: 'approved', final_grade: 4, note: 'Close check' } }), 200);
            await expect('The reviewer rejects one', call('PUT', `applications/${secondPending}/status`, { token: R, json: { status: 'rejected', note: 'Close check' } }), 200);
            await expect('The student withdraws the needs-info one', call('PUT', `applications/${waitingId}/withdraw`, { token: T0 }), 200);
            // Round 2 Group 2: the two decisions wait for the committee, which blocks the close
            await expect('Close while decisions await the committee', call('POST', `admin/semesters/${tempId}/close`, { token: S, json: { confirm_name: tempName } }), 409, 'AWAITING_COMMITTEE');
            // The committee keeps both (recorded directly here; the committee's own route: section 4w)
            await pool.query(
                `UPDATE applications SET status = reviewer_decision, final_grade = reviewer_grade, committee_state = 'kept',
                     committee_by_role = 'committee', committee_at = now() WHERE semester_id = $1 AND status = 'awaiting_committee'`, [tempId]
            );
            report((await call('GET', 'admin/summary', { token: S })).body?.summary?.readyToClose === true && tempOf((await call('GET', 'admin/summary', { token: S })).body?.summary)?.canClose === true,
                'Now the admin summary says "Ready to close" (Semester badge)');
            const ready = (await call('GET', `admin/semesters/${tempId}/close-preview`, { token: S })).body?.preview;
            report(ready?.canClose === true && ready.blockers.length === 0, 'Close preview: nothing blocks it', JSON.stringify(ready?.blockers));

            const closed = await call('POST', `admin/semesters/${tempId}/close`, { token: S, json: { confirm_name: tempName } });
            const summary = closed.body?.summary || {};
            closeBackup.bookName = (await pool.query('SELECT book_name FROM semesters WHERE id = $1', [tempId])).rows[0].book_name;
            report(closed.status === 200 && summary.drafts === ready?.drafts && summary.rejected === undefined, 'The close did what the preview said, and rejected nobody', JSON.stringify(summary));
            report(!!summary.book?.name && !!closeBackup.bookName, 'The PDF book was created after the close', JSON.stringify(summary.book));
            const rows = Object.fromEntries((await pool.query('SELECT id, status, decided_by_role FROM applications WHERE semester_id = $1', [tempId])).rows.map((r) => [r.id, r]));
            report(rows[pendingId].status === 'approved' && rows[secondPending].status === 'rejected' && rows[secondPending].decided_by_role === 'reviewer'
                && rows[waitingId].status === 'withdrawn' && rows[approvedId].status === 'approved', 'Every decision kept as it was made; no System rejection');
            const semester = (await pool.query('SELECT status, closed_at, closed_by FROM semesters WHERE id = $1', [tempId])).rows[0];
            report(semester.status === 'closed' && semester.closed_at && semester.closed_by === d.admin.id, 'Closed, with the time and who closed it');
            report((await pool.query('SELECT count(*)::int AS n FROM late_access WHERE semester_id = $1 AND revoked_at IS NULL', [tempId])).rows[0].n === 0, 'Its late access ended');
            report((await pool.query('SELECT count(*)::int AS n FROM applications WHERE semester_id = $1', [tempId])).rows[0].n === 4, 'No application was deleted');
            await expect('Closing it again', call('POST', `admin/semesters/${tempId}/close`, { token: S, json: { confirm_name: tempName } }), 409, 'ALREADY_CLOSED');

            // Read-only for everyone, also through the API directly
            const stillPending = await app('pending');
            const stillWaiting = await app('needs_info');
            const T = tokenFor(student);
            const decide = (token, id) => call('PUT', `applications/${id}/status`, { token, json: { status: 'approved', final_grade: 4 } });
            await expect('Closed semester: the reviewer decides', decide(R, stillPending), 409, 'SEMESTER_ENDED');
            await expect('Closed semester: the admin decides (Decide / overrides)', decide(S, stillPending), 409, 'SEMESTER_ENDED');
            const actingR = await actingTokenFor(S, d.reviewer);
            await expect('Closed semester: the admin acting as the reviewer decides', decide(actingR, stillPending), 409, 'SEMESTER_ENDED');
            await call('POST', 'acting/exit', { token: actingR });
            await expect('Closed semester: the student withdraws', call('PUT', `applications/${stillPending}/withdraw`, { token: T }), 409, 'SEMESTER_ENDED');
            await expect('Closed semester: the student replies to a request for information', call('PUT', `applications/${stillWaiting}/resubmit`, { token: T, json: { student_resubmit_note: 'Late reply' } }), 409, 'SEMESTER_ENDED');
            const actingT = await actingTokenFor(S, student);
            await expect('Closed semester: the admin acting as the student withdraws', call('PUT', `applications/${stillPending}/withdraw`, { token: actingT }), 409, 'SEMESTER_ENDED');
            await call('POST', 'acting/exit', { token: actingT });
            await expect('Closed semester: edit its dates', call('PUT', `admin/semesters/${tempId}`, { token: S, json: { name: tempName, opens_at: '2001-02-01T00:00', closes_at: '2001-03-01T23:59', end_date: '2001-07-30' } }), 409, 'SEMESTER_CLOSED');
            await expect('Closed semester: Close now', call('POST', `admin/semesters/${tempId}/close-now`, { token: S, json: {} }), 409, 'SEMESTER_NOT_ACTIVE');
            await expect('Closed semester: Reopen', call('POST', `admin/semesters/${tempId}/reopen`, { token: S, json: { until: '2099-01-01T10:00' } }), 409, 'SEMESTER_NOT_ACTIVE');
            await expect('Closed semester: activate it again', call('POST', `admin/semesters/${tempId}/activate`, { token: S }), 409, 'SEMESTER_CLOSED');
            report((await pool.query('SELECT status FROM applications WHERE id = $1', [stillPending])).rows[0].status === 'pending', 'Nothing changed in the closed semester');

            // A setup semester can be activated after the close (this also puts the real one back)
            await expect('After the close: activate the semester waiting in setup', call('POST', `admin/semesters/${realActive.id}/activate`, { token: S }), 200);
            closeBackup.realActiveId = null;

            // Past semesters
            const past = await call('GET', 'admin/past-semesters', { token: S });
            const listed = (past.body?.semesters || []).find((x) => x.id === tempId);
            report(listed?.has_book === true && listed.applications === 6, 'Past semesters lists it, with its PDF book and every application', JSON.stringify(listed));
            const found = await call('GET', `admin/past-semesters/${tempId}/applications?q=${encodeURIComponent('Security Check Close')}`, { token: S });
            report(found.status === 200 && found.body.total === 6, 'Search by student name', `${found.body?.total}`);
            // (closing rejects nobody now: the two the reviewer approved earlier are the approved ones)
            const byNeptun = await call('GET', `admin/past-semesters/${tempId}/applications?q=${neptun.toLowerCase()}&status=approved`, { token: S });
            report(byNeptun.body?.total === 2, 'Search by Neptun code and status', `${byNeptun.body?.total}`);
            const byCourse = await call('GET', `admin/past-semesters/${tempId}/applications?q=SECP${stamp}1`, { token: S });
            report(byCourse.body?.total >= 1, 'Search by course code');
            await expect('Search with an unknown status', call('GET', `admin/past-semesters/${tempId}/applications?status=lost`, { token: S }), 400, 'INVALID_STATUS');
            await expect('Search a semester that is not closed', call('GET', `admin/past-semesters/${realActive.id}/applications`, { token: S }), 404, 'SEMESTER_NOT_FOUND');
            const detail = await call('GET', `admin/past-semesters/${tempId}/applications/${pendingId}`, { token: S });
            report(detail.status === 200 && detail.body.application.read_only === true && detail.body.application.status === 'approved', 'One application opens read-only');
            await expect('An application of another semester', call('GET', `admin/past-semesters/${tempId}/applications/${d.appOfB.id}`, { token: S }), 404, 'APPLICATION_NOT_FOUND');
            const csv = await fetch(`${API}/admin/past-semesters/${tempId}/export.csv?status=approved&lang=hu`, { headers: { Authorization: `Bearer ${S}` } });
            const csvBytes = Buffer.from(await csv.arrayBuffer()); // .text() would drop the BOM
            const csvText = csvBytes.toString('utf8');
            const csvLines = csvText.replace(/^\uFEFF/, '').trim().split('\r\n');
            report(csv.status === 200 && csvBytes[0] === 0xEF && csvBytes[1] === 0xBB && csvBytes[2] === 0xBF && csvLines.length === 3 && csvLines[0].startsWith('"Kérelem";') && csvLines.slice(1).every((l) => l.includes('Elfogadva')),
                'CSV export: the search results (2 + header), UTF-8 with BOM, in the chosen language', `${csvLines.length} lines`);
            const book = await fetch(`${API}/admin/past-semesters/${tempId}/book`, { headers: { Authorization: `Bearer ${S}` } });
            report(book.status === 200 && (book.headers.get('content-type') || '').includes('application/pdf'), 'The PDF book downloads');
            const previousBook = closeBackup.bookName;
            const again = await call('POST', `admin/past-semesters/${tempId}/book`, { token: S });
            report(again.status === 200 && again.body.book && again.body.book !== previousBook, 'Generate the PDF again, without reopening anything');
            await minioClient.removeObject(ARCHIVE_BUCKET, previousBook).catch(() => {});
            closeBackup.bookName = again.body?.book || null;
            report((await pool.query('SELECT status FROM semesters WHERE id = $1', [tempId])).rows[0].status === 'closed', 'Still closed');

            await removeTestStudents();
            await restoreClose();
            console.log('(removed the temporary semester, its student, applications and PDF books; the real semester is active again; drafts put back)');
        }
    }

    section('4q. Analytics and reports (admin round Group 7): hand counts, time to decision without System, CSV, "review deadline" warnings');
    {
        const stamp = Date.now().toString(36);
        for (const path of ['admin/analytics', 'admin/analytics/export.csv?table=status']) {
            await expect(`No token: GET /api/${path}`, call('GET', path), 401, 'NO_TOKEN');
            await expect(`Student: GET /api/${path}`, call('GET', path, { token: A }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: GET /api/${path}`, call('GET', path, { token: R }), 403, 'FORBIDDEN_ROLE');
        }
        await expect('Analytics with semester_id "abc"', call('GET', 'admin/analytics?semester_id=abc', { token: S }), 400, 'INVALID_ID');
        await expect('Analytics of a semester that does not exist', call('GET', 'admin/analytics?semester_id=999999999', { token: S }), 404, 'SEMESTER_NOT_FOUND');
        await expect('Export an unknown table', call('GET', 'admin/analytics/export.csv?table=secrets', { token: S }), 400, 'INVALID_TABLE');
        const setup = (await pool.query(INSERT_SEMESTER_SQL, [`Security check analytics setup ${stamp}`, '2095-02-01', '2095-03-01', '2095-06-30', 'setup'])).rows[0].id;
        tempSemesterIds.push(setup);
        await expect('Analytics of a semester in setup', call('GET', `admin/analytics?semester_id=${setup}`, { token: S }), 400, 'SEMESTER_IN_SETUP');

        // A closed semester with applications counted by hand
        const closedId = (await pool.query(INSERT_SEMESTER_SQL, [`Security check analytics ${stamp}`, '2002-02-01', '2002-03-01', '2002-06-30', 'closed'])).rows[0].id;
        tempSemesterIds.push(closedId);
        const T0 = new Date('2002-02-10T09:00:00Z');
        const dayAt = (n) => new Date(T0.getTime() + n * 24 * 3600 * 1000);
        let seq = 0;
        const closedApp = async ({ status, course, after = null, by = null }) => {
            seq += 1;
            const student = (await pool.query(
                `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                 VALUES ('Security Check Analytics', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id`,
                [`analytics-${stamp}-${seq}${TEST_DOMAIN}`, `Q${stamp.slice(-4).toUpperCase()}${seq}`.replace(/[^A-Z0-9]/g, 'X').slice(0, 6).padEnd(6, '0'), d.studentA.programme_id]
            )).rows[0];
            const id = (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($6)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, created_at,
                     final_grade, decided_by_role, decided_at, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5::varchar, $6, $7::timestamptz AT TIME ZONE 'UTC', CASE WHEN $5::varchar = 'approved' THEN 4 END, $8, $9, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [student.id, d.studentA.programme_id, JSON.stringify([{ course_code: course.toUpperCase(), course_name: 'Analytics check', credits: 3 }]), course.toUpperCase(), status, closedId, T0,
                    after === null ? null : by, after === null ? null : dayAt(after)]
            )).rows[0].id;
            return id;
        };
        await closedApp({ status: 'approved', course: `SQA${stamp}`, after: 2, by: 'reviewer' });
        const waited = await closedApp({ status: 'approved', course: `SQA${stamp}`, after: 4, by: 'admin' });
        await pool.query("INSERT INTO application_events (application_id, kind, actor_role, status, created_at) VALUES ($1, 'info_requested', 'reviewer', 'needs_info', $2), ($1, 'replied', 'student', 'pending', $3)", [waited, dayAt(1), dayAt(3)]);
        await closedApp({ status: 'rejected', course: `SQB${stamp}`, after: 30, by: 'system' });
        await closedApp({ status: 'withdrawn', course: `SQB${stamp}` });
        const closed = (await call('GET', `admin/analytics?semester_id=${closedId}`, { token: S })).body?.analytics;
        report(closed && JSON.stringify(closed.status.overall) === JSON.stringify({ pending: 0, needs_info: 0, awaiting_committee: 0, approved: 2, rejected: 1, withdrawn: 1, total: 4 }),
            'Closed semester: applications by status match the hand count', JSON.stringify(closed?.status?.overall));
        const t = closed?.turnaround?.overall;
        report(t && t.decided === 2 && t.averageDays === 3 && t.medianDays === 3 && t.averageDaysWithoutWaiting === 2 && t.medianDaysWithoutWaiting === 2,
            'Time to decision: 2 and 4 days (System left out); without waiting 2 and 2', JSON.stringify(t));
        report(JSON.stringify((closed?.topCourses || []).map((c) => [c.courseCode, c.applications])) === JSON.stringify([[`SQA${stamp}`.toUpperCase(), 2], [`SQB${stamp}`.toUpperCase(), 1]]),
            'Top courses: withdrawn left out, the System rejection counted', JSON.stringify(closed?.topCourses?.map((c) => [c.courseCode, c.applications])));

        // The active semester against an independent count
        const active = await call('GET', 'admin/analytics', { token: S });
        if (!active.body?.semester) {
            skip('Analytics of the active semester', 'no active semester in this database');
        } else {
            const sid = active.body.semester.id;
            const truth = (await pool.query(
                `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status = 'approved')::int AS approved,
                        count(*)::int AS total,
                        -- decided by a reviewer or admin, also while it awaits the committee (round 2 Group 2)
                        count(*) FILTER (WHERE status IN ('approved', 'rejected', 'awaiting_committee') AND decided_by_role IN ('reviewer', 'admin'))::int AS decided
                 FROM applications WHERE semester_id = $1`, [sid]
            )).rows[0];
            const a = active.body.analytics;
            report(active.body.semester.status === 'active' && a.status.overall.pending === truth.pending && a.status.overall.approved === truth.approved
                && a.status.overall.total === truth.total && a.turnaround.overall.decided === truth.decided,
            'Active semester (the default): the numbers match an independent count', `${a.status.overall.total}/${truth.total}`);
            report(active.body.semesters.every((x) => ['active', 'closed'].includes(x.status)), 'Only active and closed semesters to choose from');
        }

        // CSV
        const csv = await fetch(`${API}/admin/analytics/export.csv?semester_id=${closedId}&table=turnaround&lang=en`, { headers: { Authorization: `Bearer ${S}` } });
        const bytes = Buffer.from(await csv.arrayBuffer());
        const csvLines = bytes.toString('utf8').replace(/^﻿/, '').trim().split('\r\n');
        report(csv.status === 200 && bytes[0] === 0xEF && csvLines[0].startsWith('"Programme";') && csvLines.at(-1).startsWith('"All programmes";"2";"3";"3";"2";"2"'),
            'CSV export of a table: header, rows and the overall line', csvLines.at(-1));

        // "Review deadline soon / passed" (round 2 Group 1): from 7 days before the review deadline while
        // something is undecided; after it, the undecided counts per programme and NOTHING rejected
        const sid = (await pool.query("SELECT id FROM semesters WHERE status = 'active' ORDER BY applications_open_at LIMIT 1")).rows[0]?.id;
        if (!sid) {
            skip('"Review deadline" warnings', 'no semester in progress');
        } else {
            semesterBackup = (await pool.query('SELECT id, applications_open_at, applications_close_at, review_end_at, end_date, close_reason, last_days_warning_days FROM semesters WHERE id = $1', [sid])).rows[0];
            // One undecided application of our own, so the warning always has something to show
            const own = (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($5)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, 'pending', $5, CASE WHEN ('pending')::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [d.studentA.id, d.studentA.programme_id, JSON.stringify([{ course_code: `SECRD${stamp}`, course_name: 'Review deadline check', credits: 1 }]), `SECRD${stamp}`.toUpperCase().slice(0, 20), sid]
            )).rows[0].id;
            tempApplicationIds.push(own);
            const undecided = (await pool.query("SELECT count(*)::int AS n FROM applications WHERE semester_id = $1 AND status IN ('pending', 'needs_info')", [sid])).rows[0].n;
            const setReview = (offset) => pool.query(
                `UPDATE semesters SET applications_open_at = ((now() AT TIME ZONE 'Europe/Budapest')::date - 60)::timestamp AT TIME ZONE 'Europe/Budapest',
                     applications_close_at = ((now() AT TIME ZONE 'Europe/Budapest')::date - 30)::timestamp AT TIME ZONE 'Europe/Budapest',
                     review_end_at = (((now() AT TIME ZONE 'Europe/Budapest')::date + $2::int)::timestamp + time '23:59') AT TIME ZONE 'Europe/Budapest'
                 WHERE id = $1`, [sid, offset]);
            const entry = async () => ((await call('GET', 'admin/summary', { token: S })).body?.summary?.semesters || []).find((x) => x.id === sid);
            await setReview(10);
            const far = await entry();
            report(far && !far.reviewSoon && !far.reviewPassed, '"Review deadline soon": not 10 days before it', JSON.stringify(far && { soon: far.reviewSoon, passed: far.reviewPassed }));
            await setReview(3);
            const near = await entry();
            report(near?.reviewSoon === true && near.pending + near.needsInfo === undecided, '"Review deadline soon": 3 days before, with both numbers', JSON.stringify(near && { soon: near.reviewSoon, pending: near.pending, needsInfo: near.needsInfo }));
            await setReview(-5);
            const after = await entry();
            const perProgramme = (after?.undecidedByProgramme || []).reduce((n, p) => n + p.pending + p.needs_info, 0);
            report(after?.reviewPassed === true && perProgramme === undecided, '"Review deadline passed": the undecided counts per programme', JSON.stringify(after?.undecidedByProgramme));
            report((await pool.query('SELECT status FROM applications WHERE id = $1', [own])).rows[0].status === 'pending', 'Nothing rejected at the review deadline');
            // Only this semester's dates back (the temporary semesters go at the end of this section)
            const b = semesterBackup;
            await pool.query('UPDATE semesters SET applications_open_at = $2, applications_close_at = $3, end_date = $4, close_reason = $5, last_days_warning_days = $6, review_end_at = $7 WHERE id = $1',
                [b.id, b.applications_open_at, b.applications_close_at, b.end_date, b.close_reason, b.last_days_warning_days, b.review_end_at]);
            semesterBackup = null;
            await removeTempApplications();
        }

        // The PDF book with the decision line: generate it for the closed test semester
        const book = await call('POST', `admin/past-semesters/${closedId}/book`, { token: S });
        report(book.status === 200 && !!book.body.book, 'An older semester\'s PDF book is generated again with the decision line', `${book.status}`);
        const bookName = (await pool.query('SELECT book_name FROM semesters WHERE id = $1', [closedId])).rows[0].book_name;
        if (bookName) await minioClient.removeObject(ARCHIVE_BUCKET, bookName).catch(() => {});

        await pool.query('DELETE FROM applications WHERE semester_id = $1', [closedId]);
        const removedStudents = await removeTestStudents();
        await restoreSemesters();
        console.log(`(removed the temporary semesters, ${removedStudents} student(s) and the PDF book)`);
    }

    section('4r. Staff linked to programmes (round 2 Group 1): one main per programme, extra reviewers on standby or assisting');
    {
        const programmeOfB = d.studentB.programme_id; // d.reviewer is its main reviewer
        const programmeOfA = d.studentA.programme_id;
        const codeOf = async (id) => (await pool.query('SELECT code FROM programmes WHERE id = $1', [id])).rows[0].code;
        const codeOfB = await codeOf(programmeOfB);
        const stamp = Date.now().toString(36);
        const email = (n) => `${STAFF_TEST_PREFIX}${n}-${stamp}${TEST_DOMAIN}`;
        const invite = (json) => call('POST', 'users/invites', { token: S, json: { role: 'reviewer', ...json } });
        const tokenOf = (link) => String(link || '').split('/invite/')[1] || '';
        const dbRefuses = async (sql, params, constraint) => {
            try {
                await pool.query(sql, params);
                return false;
            } catch (err) {
                return err.constraint === constraint;
            }
        };
        try {
            // Database rules
            report(await dbRefuses("INSERT INTO staff_programmes (user_id, programme_id, role) VALUES ($1, $2, 'main')", [d.admin.id, programmeOfB], 'staff_programmes_one_main'),
                'The database refuses a second main reviewer for a programme (staff_programmes_one_main)');
            report(await dbRefuses('UPDATE users SET programme_id = $2 WHERE id = $1', [d.reviewer.id, programmeOfB], 'users_programme_only_students'),
                "The database refuses a programme on a reviewer's account (users_programme_only_students)");
            report(await dbRefuses("INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, 'main', true)", [d.admin.id, programmeOfA], 'staff_programmes_assist_only_extra'),
                'The database refuses "allowed to assist" on a main reviewer');

            // Invite choices
            await expect('Invite: an extra reviewer that replaces someone', invite({ email: email('x'), programmes: [{ code: codeOfB, role: 'extra', replace: true }] }), 400, 'REPLACE_ONLY_MAIN');
            await expect('Invite: the same programme twice', invite({ email: email('x'), programmes: [{ code: codeOfB, role: 'extra' }, { code: codeOfB, role: 'main' }] }), 400, 'DUPLICATE_PROGRAMME');
            await expect('Invite: an unknown role in a programme', invite({ email: email('x'), programmes: [{ code: codeOfB, role: 'boss' }] }), 400, 'INVALID_STAFF_ROLE');
            await expect('Invite: a second main reviewer without replace', invite({ email: email('x'), programmes: [{ code: codeOfB, role: 'main' }] }), 409, 'PROGRAMME_HAS_REVIEWER');
            await expect('Invite: no programme at all', invite({ email: email('x'), programmes: [] }), 400, 'INVALID_PROGRAMME');

            // An extra reviewer never replaces anyone
            const created = await invite({ email: email('extra'), programmes: [{ code: codeOfB, role: 'extra' }], language: 'en' });
            report(created.status === 201 && created.body.invite.programmes.length === 1 && created.body.invite.programmes[0].role === 'extra',
                'Invite an extra reviewer for a programme that has a main one: created, role extra', `${created.status} ${created.code || ''}`);
            const page = await call('GET', `invites/${tokenOf(created.body?.link)}`);
            report(page.status === 200 && page.body.invite.programmes?.[0]?.role === 'extra' && page.body.invite.programmes[0].code === codeOfB,
                'The accept page shows the programme and the role', `${page.status}`);
            await expect('Accept the extra invite', call('POST', `invites/${tokenOf(created.body?.link)}/accept`, { json: { name: 'Security Check Extra', password: 'Long-Enough-Pass-1' } }), 200);
            const extra = (await pool.query("SELECT id, role FROM users WHERE email = $1", [email('extra')])).rows[0];
            const main = (await pool.query(
                "SELECT u.id, u.deactivated_at FROM staff_programmes sp JOIN users u ON u.id = sp.user_id WHERE sp.programme_id = $1 AND sp.role = 'main' AND sp.ended_at IS NULL", [programmeOfB]
            )).rows[0];
            report(main && main.id === d.reviewer.id && !main.deactivated_at, 'The main reviewer is still the main reviewer, still active', `#${main?.id}`);
            await expect('The main reviewer keeps full access', call('GET', 'reviewer/applications', { token: R }), 200);

            // An open application of the programme, naming one of student B's files
            const code = `SECX${stamp}`.toUpperCase().slice(0, 20);
            const temp = (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($5)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, fulfilled_courses_json, target_courses, target_course_code, status, student_note, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5, 'pending', 'Temporary application of the security check', CASE WHEN ('pending')::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($4)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [d.studentA.id, programmeOfB, JSON.stringify([{ course_name: 'Security check', file: d.fileOfB }]),
                    JSON.stringify([{ course_code: code, course_name: 'Security check', credits: 1 }]), code]
            )).rows[0].id;
            tempApplicationIds.push(temp);
            const X = tokenFor(extra);
            const sees = async () => {
                const list = await call('GET', 'reviewer/applications', { token: X });
                const all = await call('GET', 'applications', { token: X });
                const details = await call('GET', `reviewer/applications/${temp}`, { token: X });
                const file = await call('GET', `uploads/${encodeURIComponent(d.fileOfB)}`, { token: X });
                return {
                    inList: (list.body?.applications || []).some((a) => a.id === temp),
                    inAll: (all.body?.applications || []).some((a) => a.id === temp),
                    details: details.status, file: file.status, header: list.body?.reviewer, listStatus: list.status, allStatus: all.status,
                };
            };

            // Standby (allowed to assist off): nothing of the programme
            const standby = await sees();
            report(!standby.inList && !standby.inAll, 'A standby extra reviewer does not see the programme\'s applications (dashboard and list)');
            report(standby.details === 404, 'A standby extra reviewer cannot open an application of the programme (404)', `${standby.details}`);
            report(standby.file === 404, 'A standby extra reviewer cannot open a file of the programme (404)', `${standby.file}`);
            report(standby.header?.programmes?.[0]?.sees === false && standby.header.programmes[0].role === 'extra',
                'The dashboard tells the standby extra reviewer their role (sees: false)', JSON.stringify(standby.header?.programmes || []));

            // Assisting: sees and can open (read from the database on the next request, no new login)
            await pool.query("UPDATE staff_programmes SET can_assist = true WHERE user_id = $1 AND programme_id = $2 AND ended_at IS NULL", [extra.id, programmeOfB]);
            const assisting = await sees();
            report(assisting.inList && assisting.inAll, 'An assisting extra reviewer sees the programme\'s applications (from the next request on)', `dashboard ${assisting.inList} (${assisting.listStatus}), list ${assisting.inAll} (${assisting.allStatus})`);
            report(assisting.details === 200 && assisting.file === 200, 'An assisting extra reviewer opens the application and its file', `${assisting.details} / ${assisting.file}`);
            await pool.query("UPDATE staff_programmes SET can_assist = false WHERE user_id = $1 AND programme_id = $2 AND ended_at IS NULL", [extra.id, programmeOfB]);
            report((await sees()).details === 404, 'Assisting turned off: the application is out of reach again at once');

            // The admin's link actions (no invite for an existing account)
            const link = (json) => call('POST', `users/${extra.id}/programmes`, { token: S, json });
            await expect('Link: same role again', link({ programme_code: codeOfB, role: 'extra' }), 409, 'ALREADY_LINKED');
            await expect('Link: main without replace while there is one', link({ programme_code: codeOfB, role: 'main' }), 409, 'PROGRAMME_HAS_REVIEWER');
            await expect('Link: unknown programme', link({ programme_code: 'NOPE', role: 'extra' }), 400, 'INVALID_PROGRAMME');
            await expect('Link: reviewer only (an admin account)', call('POST', `users/${d.admin.id}/programmes`, { token: S, json: { programme_code: codeOfB, role: 'extra' } }), 400, 'NOT_A_REVIEWER');
            await expect('Link: a reviewer cannot change links', call('POST', `users/${extra.id}/programmes`, { token: R, json: { programme_code: codeOfB, role: 'extra' } }), 403, 'FORBIDDEN_ROLE');
            await expect("Unlink: the reviewer's only programme", call('DELETE', `users/${extra.id}/programmes/${codeOfB}`, { token: S }), 409, 'LAST_PROGRAMME');
            if (programmeOfA !== programmeOfB) {
                const codeOfA = await codeOf(programmeOfA);
                const second = await link({ programme_code: codeOfA, role: 'extra' });
                report(second.status === 201, 'Link the extra reviewer to a second programme (any number allowed)', `${second.status} ${second.code || ''}`);
                const links = (await pool.query('SELECT count(*)::int AS n FROM staff_programmes WHERE user_id = $1 AND ended_at IS NULL', [extra.id])).rows[0].n;
                report(links === 2, 'Two current links', `${links}`);
                await expect('Unlink one of two programmes', call('DELETE', `users/${extra.id}/programmes/${codeOfA}`, { token: S }), 200);
            } else {
                skip('Link the extra reviewer to a second programme', 'students A and B are in the same programme');
            }
            // Removing the reviewer ends every link (kept for history)
            await expect('Remove the extra reviewer', call('PUT', `users/${extra.id}/remove-reviewer`, { token: S }), 200);
            const ended = (await pool.query('SELECT count(*) FILTER (WHERE ended_at IS NULL)::int AS current, count(*)::int AS kept FROM staff_programmes WHERE user_id = $1', [extra.id])).rows[0];
            report(ended.current === 0 && ended.kept >= 1, 'A removed reviewer has no current link; the ended links are kept', `${ended.current} current, ${ended.kept} kept`);
        } finally {
            await removeTempApplications();
            const removed = await removeTestStaff();
            console.log(`(removed ${removed} temporary extra reviewer(s) with their links and invites)`);
        }
    }

    section('4s. Sharing work (round 2 Group 1): assist, assign, distribute, first decision wins, main reviewer gone');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_en, name_hu, name_de) VALUES ($1, 'Security Check Sharing', 'Security Check Sharing', 'Security Check Sharing') RETURNING id", [code]
            )).rows[0].id;
            const person = async (key, role, canAssist = false) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-password-hash', 'reviewer', true) RETURNING id, role, name",
                    [`Sharing ${key}`, `${STAFF_TEST_PREFIX}share-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`]
                )).rows[0];
                await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, $3, $4)', [user.id, programmeId, role, canAssist]);
                return user;
            };
            const M = await person('main', 'main');
            const E1 = await person('assist', 'extra', true);
            const E2 = await person('standby', 'extra', false);
            const student = (await pool.query(
                `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                 VALUES ('Security Check Sharing Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id`,
                [`share-student-${stamp.toLowerCase()}${TEST_DOMAIN}`, `Q${stamp.slice(-5)}`.padEnd(6, 'Q').slice(0, 6), programmeId]
            )).rows[0];
            const app = async (n, status) => (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, student_note,
                     info_requested_at, info_deadline, committee_state, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5::varchar, 'Temporary application of the security check',
                         CASE WHEN $5::varchar = 'needs_info' THEN now() END, CASE WHEN $5::varchar = 'needs_info' THEN now() + interval '2 days' END, CASE WHEN ($5::varchar)::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [student.id, programmeId, JSON.stringify([{ course_code: `SHR${n}`, course_name: 'Security check', credits: 1 }]), `SHR${n}${stamp}`.slice(0, 20), status]
            )).rows[0].id;
            const [a1, a2, a3, a4] = [await app(1, 'pending'), await app(2, 'pending'), await app(3, 'pending'), await app(4, 'pending')];
            const a5 = await app(5, 'needs_info');
            const withdrawn = await app(6, 'withdrawn');
            // Any application of another programme (its status does not matter: it is not this programme's)
            const otherProgrammeApp = await app(7, 'pending').then(async (id) => {
                await pool.query('UPDATE applications SET programme_id = $2 WHERE id = $1', [id, d.studentB.programme_id]);
                tempApplicationIds.push(id);
                return id;
            });
            const [TM, TE1, TE2] = [tokenFor(M), tokenFor(E1), tokenFor(E2)];
            const base = `admin/sharing/${code}`;
            const assigned = async (id) => (await pool.query('SELECT assigned_reviewer_id FROM applications WHERE id = $1', [id])).rows[0].assigned_reviewer_id;

            // Only the admin
            await expect('Reviewer: the sharing panel', call('GET', base, { token: TM }), 403, 'FORBIDDEN_ROLE');
            await expect('Reviewer: assign applications', call('POST', `${base}/assign`, { token: TM, json: { application_ids: [a1], reviewer_id: M.id } }), 403, 'FORBIDDEN_ROLE');
            await expect('Student: turn assisting on', call('PUT', `${base}/assist/${E2.id}`, { token: A, json: { can_assist: true } }), 403, 'FORBIDDEN_ROLE');
            const panel = await call('GET', base, { token: S });
            report(panel.status === 200 && panel.body.reviewers.length === 3 && panel.body.applications.length === 5
                && !panel.body.applications.some((x) => x.id === withdrawn) && !JSON.stringify(panel.body).includes('@'),
            'Admin: the programme\'s 3 reviewers and its 5 open applications (no withdrawn one, no email addresses)', `${panel.status} ${panel.body?.reviewers?.length}/${panel.body?.applications?.length}`);

            // Assigning: only to someone who can see the programme, only open applications of it, all or nothing
            await expect('Assign to a standby extra reviewer', call('POST', `${base}/assign`, { token: S, json: { application_ids: [a1], reviewer_id: E2.id } }), 409, 'REVIEWER_CANNOT_SEE');
            await expect('Assign to a reviewer of another programme', call('POST', `${base}/assign`, { token: S, json: { application_ids: [a1], reviewer_id: d.reviewer.id } }), 409, 'REVIEWER_CANNOT_SEE');
            await expect('Assign a withdrawn application (with an open one)', call('POST', `${base}/assign`, { token: S, json: { application_ids: [a1, withdrawn], reviewer_id: M.id } }), 409, 'NOT_ASSIGNABLE');
            report(await assigned(a1) === null, 'All or nothing: the open application was not assigned either');
            if (otherProgrammeApp) await expect('Assign another programme\'s application', call('POST', `${base}/assign`, { token: S, json: { application_ids: [otherProgrammeApp], reviewer_id: M.id } }), 409, 'NOT_ASSIGNABLE');
            else skip('Assign another programme\'s application', 'no open application in student B\'s programme');
            await expect('Assign with a broken id list', call('POST', `${base}/assign`, { token: S, json: { application_ids: [a1, a1], reviewer_id: M.id } }), 400, 'INVALID_FIELD');
            await expect('Assign a1 to the assisting extra reviewer', call('POST', `${base}/assign`, { token: S, json: { application_ids: [a1], reviewer_id: E1.id } }), 200);
            const mainList = await call('GET', 'reviewer/applications', { token: TM });
            const row = (mainList.body?.applications || []).find((x) => x.id === a1);
            report(row && row.assigned_reviewer_id === E1.id && row.assigned_name === E1.name,
                'The main reviewer still sees it, marked "Assigned to" the extra reviewer', row ? `${row.assigned_name}` : 'missing');
            const standbyList = await call('GET', 'reviewer/applications', { token: TE2 });
            report(standbyList.status === 200 && (standbyList.body.applications || []).length === 0, 'The standby extra reviewer sees nothing of the programme');

            // Distribute evenly: the unassigned PENDING ones (a2, a3, a4), each to the ticked reviewer with the fewest
            const spread = await call('POST', `${base}/distribute`, { token: S, json: { reviewer_ids: [M.id, E1.id] } });
            const totals = Object.fromEntries((spread.body?.perReviewer || []).map((x) => [x.reviewer_id, x.total]));
            report(spread.status === 200 && spread.body.distributed === 3 && totals[M.id] === 2 && totals[E1.id] === 2,
                'Distribute evenly: 3 unassigned pending applications, 2 open each afterwards (a1 counted)', `${spread.status} ${JSON.stringify(totals)}`);
            report(await assigned(a5) === null, 'Distribute leaves needs-info applications alone');
            await expect('Distribute to a standby reviewer', call('POST', `${base}/distribute`, { token: S, json: { reviewer_ids: [M.id, E2.id] } }), 409, 'REVIEWER_CANNOT_SEE');
            await expect('Unassign a2 (shared again)', call('POST', `${base}/assign`, { token: S, json: { application_ids: [a2], reviewer_id: null } }), 200);
            report(await assigned(a2) === null, 'a2 is shared again');

            // First decision wins: two reviewers approve the same application at the same moment
            const target = a3;
            const decide = (token) => call('PUT', `applications/${target}/status`, { token, json: { status: 'approved', final_grade: 4, note: 'Security check' } });
            const [first, second] = await Promise.all([decide(TM), decide(TE1)]);
            const statuses = [first.status, second.status].sort();
            report(statuses[0] === 200 && statuses[1] === 409 && [first.code, second.code].includes('ALREADY_DECIDED'),
                'Two reviewers deciding at once: one 200, the other 409 ALREADY_DECIDED', `${first.status} ${first.code || ''} / ${second.status} ${second.code || ''}`);

            // Assisting off: their open assigned applications become shared, and out of reach at once
            const e1Open = (await pool.query("SELECT array_agg(id) AS ids FROM applications WHERE assigned_reviewer_id = $1 AND status IN ('pending', 'needs_info')", [E1.id])).rows[0].ids || [];
            const off = await call('PUT', `${base}/assist/${E1.id}`, { token: S, json: { can_assist: false } });
            report(off.status === 200 && off.body.unassigned === e1Open.length, 'Assisting off: their open assigned applications become shared', `${off.status} ${off.body?.unassigned}/${e1Open.length}`);
            report(e1Open.length === 0 || (await pool.query('SELECT count(*)::int AS n FROM applications WHERE id = ANY($1) AND assigned_reviewer_id IS NOT NULL', [e1Open])).rows[0].n === 0, 'None of them is assigned now');
            await expect('Standby again: the application is out of reach', call('GET', `reviewer/applications/${a1}`, { token: TE1 }), 404, 'APPLICATION_NOT_FOUND');
            await expect('Assist on a main reviewer', call('PUT', `${base}/assist/${M.id}`, { token: S, json: { can_assist: true } }), 400, 'ASSIST_ONLY_EXTRA');
            await expect('Assist with a broken value', call('PUT', `${base}/assist/${E1.id}`, { token: S, json: { can_assist: 'yes' } }), 400, 'INVALID_FIELD');
            await expect('Assist on again', call('PUT', `${base}/assist/${E1.id}`, { token: S, json: { can_assist: true } }), 200);

            // The main reviewer leaves while an extra reviewer assists: nobody is promoted, the extra keeps working, the admin is warned
            const summaryBefore = (await call('GET', 'admin/summary', { token: S })).body?.summary;
            await expect('Remove the main reviewer', call('PUT', `users/${M.id}/remove-reviewer`, { token: S }), 200);
            const mains = (await pool.query("SELECT count(*)::int AS n FROM staff_programmes WHERE programme_id = $1 AND role = 'main' AND ended_at IS NULL", [programmeId])).rows[0].n;
            report(mains === 0, 'No automatic promotion: the programme has no main reviewer now');
            await expect('The assisting extra reviewer keeps working', call('GET', `reviewer/applications/${a1}`, { token: TE1 }), 200);
            const summaryAfter = (await call('GET', 'admin/summary', { token: S })).body?.summary;
            report(summaryAfter?.programmesWithoutMain === (summaryBefore?.programmesWithoutMain ?? 0) + 1,
                'The admin summary counts the programme without a main reviewer (Overview warning, menu badge)', `${summaryBefore?.programmesWithoutMain} -> ${summaryAfter?.programmesWithoutMain}`);
            // Standby too: nobody can see it now, it waits for the admin
            await call('PUT', `${base}/assist/${E1.id}`, { token: S, json: { can_assist: false } });
            const summaryNobody = (await call('GET', 'admin/summary', { token: S })).body?.summary;
            report(summaryNobody?.programmesWithoutReviewer === (summaryBefore?.programmesWithoutReviewer ?? 0) + 1,
                'With only standby extra reviewers nobody can review it: counted as a programme without a reviewer', `${summaryBefore?.programmesWithoutReviewer} -> ${summaryNobody?.programmesWithoutReviewer}`);
            // The admin chooses: make an extra reviewer the main one
            await expect('Make the standby extra reviewer the main one', call('POST', `users/${E2.id}/programmes`, { token: S, json: { programme_code: code, role: 'main' } }), 200);
            await expect('The new main reviewer sees the programme', call('GET', `reviewer/applications/${a1}`, { token: TE2 }), 200);
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary sharing programme (${removed}) with its reviewers, student and applications)`);
        }
    }

    section('4t. PDFs for reviewers and admins (round 2 Group 1): own programmes only, checked on the server');
    {
        const stamp = Date.now().toString(36);
        const pdf = async (path, token) => {
            const res = await fetch(`${API}/${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
            const bytes = Buffer.from(await res.arrayBuffer());
            const isPdf = bytes.subarray(0, 4).toString() === '%PDF';
            let code = null;
            if (!isPdf) { try { code = JSON.parse(bytes.toString('utf8')).code; } catch { code = null; } }
            return { status: res.status, isPdf, code, type: res.headers.get('content-type') || '' };
        };
        const programmeOfB = d.studentB.programme_id;
        const inProgress = (await pool.query("SELECT id FROM semesters WHERE status = 'active' ORDER BY applications_open_at LIMIT 1")).rows[0]?.id;
        // One pending application of our own in the reviewer's programme (removed at the end of this section)
        const ownCode = `SECPDO${stamp}`.toUpperCase().slice(0, 20);
        const ownApp = (await pool.query(
            `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, committee_state, target_course_id)
             VALUES ($1, $2, '[]', $3, $4, 'pending', CASE WHEN ('pending')::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
            [d.studentA.id, programmeOfB, JSON.stringify([{ course_code: ownCode, course_name: 'PDF check' }]), ownCode]
        )).rows[0].id;
        tempApplicationIds.push(ownApp);
        const otherApp = (await pool.query("SELECT id FROM applications WHERE programme_id <> $1 ORDER BY id LIMIT 1", [programmeOfB])).rows[0]?.id;

        for (const path of ['reviewer/book.pdf?semester=1', 'reviewer/applications/1/pdf', 'admin/applications/1/pdf']) {
            const noToken = await pdf(path);
            report(noToken.status === 401 && noToken.code === 'NO_TOKEN', `No token: GET /api/${path} -> 401`, `${noToken.status}`);
            const student = await pdf(path, A);
            report(student.status === 403 && student.code === 'FORBIDDEN_ROLE', `Student: GET /api/${path} -> 403`, `${student.status}`);
        }
        const reviewerOnAdmin = await pdf('admin/applications/1/pdf', R);
        report(reviewerOnAdmin.status === 403, 'Reviewer: the admin\'s application PDF -> 403', `${reviewerOnAdmin.status}`);

        if (inProgress) {
            const book = await pdf(`reviewer/book.pdf?semester=${inProgress}`, R);
            report(book.status === 200 && book.isPdf && book.type.includes('application/pdf'), 'Reviewer: the book of their programmes for the semester in progress (interim)', `${book.status}`);
        } else skip('Reviewer: the interim book', 'no semester in progress');
        const noSemester = await pdf('reviewer/book.pdf', R);
        report(noSemester.status === 404 && noSemester.code === 'SEMESTER_NOT_FOUND', 'Reviewer book without a semester -> 404', `${noSemester.status}`);
        const setup = (await pool.query("SELECT id FROM semesters WHERE status = 'setup' LIMIT 1")).rows[0]?.id;
        if (setup) {
            const res = await pdf(`reviewer/book.pdf?semester=${setup}`, R);
            report(res.status === 404 && res.code === 'SEMESTER_NOT_FOUND', 'Reviewer book of a semester in setup -> 404', `${res.status}`);
        }
        if (ownApp) {
            const own = await pdf(`reviewer/applications/${ownApp}/pdf`, R);
            report(own.status === 200 && own.isPdf, 'Reviewer: one application of their programme as a PDF', `${own.status}`);
            const admin = await pdf(`admin/applications/${ownApp}/pdf`, S);
            report(admin.status === 200 && admin.isPdf, 'Admin: the same application as a PDF', `${admin.status}`);
        } else skip('Single application PDFs', 'no application in student B\'s programme');
        if (otherApp) {
            const other = await pdf(`reviewer/applications/${otherApp}/pdf`, R);
            report(other.status === 404 && other.code === 'APPLICATION_NOT_FOUND', "Reviewer: another programme's application PDF -> 404 (like one that doesn't exist)", `${other.status}`);
        } else skip("Reviewer: another programme's application PDF", 'no application in another programme');
        const unknown = await pdf('admin/applications/999999999/pdf', S);
        report(unknown.status === 404 && unknown.code === 'APPLICATION_NOT_FOUND', 'Admin: an application that does not exist -> 404', `${unknown.status}`);

        // A withdrawn application of the reviewer's programme is not shown to reviewers
        const code = `SECPDF${stamp}`.toUpperCase().slice(0, 20);
        const withdrawn = (await pool.query(
            `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, committee_state, target_course_id)
             VALUES ($1, $2, '[]', $3, $4, 'withdrawn', CASE WHEN ('withdrawn')::varchar IN ('approved', 'rejected') THEN 'before_committee' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
            [d.studentA.id, programmeOfB, JSON.stringify([{ course_code: code, course_name: 'PDF check' }]), code]
        )).rows[0].id;
        tempApplicationIds.push(withdrawn);
        const w = await pdf(`reviewer/applications/${withdrawn}/pdf`, R);
        report(w.status === 404, 'Reviewer: a withdrawn application PDF -> 404', `${w.status}`);
        const wAdmin = await pdf(`admin/applications/${withdrawn}/pdf`, S);
        report(wAdmin.status === 200 && wAdmin.isPdf, 'Admin: a withdrawn application PDF (as in the admin\'s book)', `${wAdmin.status}`);

        // A standby extra reviewer of the programme gets nothing
        try {
            const standby = (await pool.query(
                "INSERT INTO users (name, email, password, role, is_verified) VALUES ('PDF Standby', $1, 'not-a-password-hash', 'reviewer', true) RETURNING id, role",
                [`${STAFF_TEST_PREFIX}pdf-${stamp}${TEST_DOMAIN}`]
            )).rows[0];
            await pool.query("INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, 'extra', false)", [standby.id, programmeOfB]);
            const T = tokenFor(standby);
            if (inProgress) {
                const book = await pdf(`reviewer/book.pdf?semester=${inProgress}`, T);
                report(book.status === 404 && book.code === 'NO_PROGRAMME', 'Standby extra reviewer: no book -> 404 NO_PROGRAMME', `${book.status} ${book.code}`);
            }
            if (ownApp) {
                const one = await pdf(`reviewer/applications/${ownApp}/pdf`, T);
                report(one.status === 404, 'Standby extra reviewer: no application PDF -> 404', `${one.status}`);
            }
        } finally {
            await removeTempApplications();
            await removeTestStaff();
        }
    }

    section('4u. The committee role (round 2 Group 2 Part A): invites, links on their own side, access from current links');
    {
        const stamp = Date.now().toString(36);
        const programmeOfB = d.studentB.programme_id;
        const codeOfB = (await pool.query('SELECT code FROM programmes WHERE id = $1', [programmeOfB])).rows[0].code;
        const email = (n) => `${STAFF_TEST_PREFIX}cm-${n}-${stamp}${TEST_DOMAIN}`;
        const invite = (json) => call('POST', 'users/invites', { token: S, json: { role: 'committee', ...json } });
        const tokenOf = (link) => String(link || '').split('/invite/')[1] || '';
        try {
            // Invites
            await expect('Committee invite with a main reviewer link', invite({ email: email('x'), programmes: [{ code: codeOfB, role: 'main' }] }), 400, 'INVALID_STAFF_ROLE');
            await expect('Committee invite without a programme', invite({ email: email('x'), programmes: [] }), 400, 'INVALID_PROGRAMME');
            await expect('Committee invite that replaces someone', invite({ email: email('x'), programme_code: codeOfB, replace: true }), 400, 'REPLACE_ONLY_MAIN');
            await expect('Reviewer: invite a committee member', call('POST', 'users/invites', { token: R, json: { role: 'committee', email: email('x'), programme_code: codeOfB } }), 403, 'FORBIDDEN_ROLE');
            const created = await invite({ email: email('member'), programme_code: codeOfB, language: 'en' });
            report(created.status === 201 && created.body.invite.role === 'committee' && created.body.invite.programmes?.[0]?.role === 'committee',
                'Committee invite (short form): created, the programme as a committee link', `${created.status} ${created.code || ''}`);
            const page = await call('GET', `invites/${tokenOf(created.body?.link)}`);
            report(page.status === 200 && page.body.invite.role === 'committee' && page.body.invite.programmes?.[0]?.role === 'committee', 'The accept page shows a committee invite');
            await expect('Accept the committee invite', call('POST', `invites/${tokenOf(created.body?.link)}/accept`, { json: { name: 'Security Check Member', password: 'Long-Enough-Pass-1' } }), 200);
            const member = (await pool.query('SELECT id, role, programme_id FROM users WHERE email = $1', [email('member')])).rows[0];
            const links = (await pool.query('SELECT role FROM staff_programmes WHERE user_id = $1 AND ended_at IS NULL', [member.id])).rows.map((r) => r.role);
            report(member.role === 'committee' && member.programme_id === null && JSON.stringify(links) === '["committee"]',
                'The account: role committee, no users.programme_id, one committee link', JSON.stringify({ role: member.role, links }));
            const M = tokenFor(member);

            // Access from the current links
            const me = await call('GET', 'committee/me', { token: M });
            report(me.status === 200 && me.body.programmes.length === 1 && me.body.programmes[0].code === codeOfB && !JSON.stringify(me.body).includes('@'),
                'The member sees their committee programme (no email addresses)', `${me.status}`);
            await expect('Committee page without a token', call('GET', 'committee/me'), 401, 'NO_TOKEN');
            await expect('Committee page as a student', call('GET', 'committee/me', { token: A }), 403, 'FORBIDDEN_ROLE');
            await expect('Committee page as a reviewer without committee links', call('GET', 'committee/me', { token: R }), 403, 'FORBIDDEN_ROLE');
            await expect('Committee page as the admin', call('GET', 'committee/me', { token: S }), 403, 'FORBIDDEN_ROLE');
            await expect('A committee member on the reviewer dashboard', call('GET', 'reviewer/applications', { token: M }), 403, 'FORBIDDEN_ROLE');
            await expect('A committee member on the applications list', call('GET', 'applications', { token: M }), 403, 'FORBIDDEN_ROLE');
            await expect('A committee member on an admin route', call('GET', 'admin/summary', { token: M }), 403, 'FORBIDDEN_ROLE');
            await expect('A committee member: a reviewer link', call('POST', `users/${member.id}/programmes`, { token: S, json: { programme_code: codeOfB, role: 'main' } }), 400, 'COMMITTEE_ONLY');
            const staff = (await call('GET', 'users/staff', { token: S })).body?.staff || [];
            report(staff.some((p) => p.id === member.id && p.role === 'committee' && p.programmes.some((l) => l.role === 'committee')), 'The staff list shows the member with the committee link');

            // A reviewer joins the committee of their own programme: a second link, on its own side
            const joined = await call('POST', `users/${d.reviewer.id}/programmes`, { token: S, json: { programme_code: codeOfB, role: 'committee' } });
            report(joined.status === 201, "A reviewer joins their own programme's committee (no new account)", `${joined.status} ${joined.code || ''}`);
            await expect('The same committee link again', call('POST', `users/${d.reviewer.id}/programmes`, { token: S, json: { programme_code: codeOfB, role: 'committee' } }), 409, 'ALREADY_LINKED');
            const both = await call('GET', 'committee/me', { token: R });
            report(both.status === 200 && both.body.alsoReviewer === true, 'The reviewer now reaches the committee page too (the switch)', `${both.status}`);
            await expect('…and the reviewer dashboard as before', call('GET', 'reviewer/applications', { token: R }), 200);
            let refused = false;
            try { await pool.query("INSERT INTO staff_programmes (user_id, programme_id, role) VALUES ($1, $2, 'committee')", [d.reviewer.id, programmeOfB]); } catch (err) { refused = err.constraint === 'staff_programmes_one_current_link'; }
            report(refused, 'The database allows one current committee link per person and programme');
            await expect('End only the committee link', call('DELETE', `users/${d.reviewer.id}/programmes/${codeOfB}?side=committee`, { token: S }), 200);
            await expect('The committee page is closed again', call('GET', 'committee/me', { token: R }), 403, 'FORBIDDEN_ROLE');
            await expect('The reviewer link is untouched', call('GET', 'reviewer/applications', { token: R }), 200);
            await pool.query("DELETE FROM staff_programmes WHERE user_id = $1 AND role = 'committee'", [d.reviewer.id]); // leave no history row behind

            // The admin acts as the member; then the member is removed
            const acting = await call('POST', 'acting/start', { token: S, json: { userId: member.id } });
            report(acting.status === 200 && acting.body.role === 'committee', 'The admin acts as a committee member', `${acting.status} ${acting.code || ''}`);
            if (acting.body?.token) {
                await expect('Acting: the committee page', call('GET', 'committee/me', { token: acting.body.token }), 200);
                await call('POST', 'acting/exit', { token: acting.body.token });
            }
            await expect('Remove the committee member', call('PUT', `users/${member.id}/remove-reviewer`, { token: S }), 200);
            await expect('A removed member: the committee page', call('GET', 'committee/me', { token: M }), 401, 'ACCOUNT_DEACTIVATED');
            await expect('A removed member: login', call('POST', 'login', { json: { email: email('member'), password: 'Long-Enough-Pass-1' } }), 403, 'ACCOUNT_DEACTIVATED');
            const ended = (await pool.query('SELECT count(*) FILTER (WHERE ended_at IS NULL)::int AS current FROM staff_programmes WHERE user_id = $1', [member.id])).rows[0].current;
            report(ended === 0, 'Every committee link ended (kept for history)');
        } finally {
            await pool.query("DELETE FROM staff_programmes WHERE user_id = $1 AND role = 'committee'", [d.reviewer.id]);
            const removed = await removeTestStaff();
            console.log(`(removed ${removed} temporary committee member(s) and their invites)`);
        }
    }

    section('4v. The committee step (round 2 Group 2 Part B): a decision waits, the student sees nothing of it, System decisions are final');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const programmeOfB = d.studentB.programme_id;
        const student = (await pool.query(
            `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
             VALUES ('Security Check Committee Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id, role`,
            [`committee-${stamp.toLowerCase()}${TEST_DOMAIN}`, `V${stamp.slice(-5)}`.padEnd(6, 'V').slice(0, 6), programmeOfB]
        )).rows[0];
        const T = tokenFor(student);
        const app = async (n, status, extra = '') => (await pool.query(
            `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, student_note,
                 info_requested_at, info_deadline, target_course_id)
             VALUES ($1, $2, '[]', $3, $4, $5::varchar, 'Committee check',
                     CASE WHEN $5::varchar = 'needs_info' THEN now() - interval '5 days' END, CASE WHEN $5::varchar = 'needs_info' THEN now() - interval '1 hour' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
            [student.id, programmeOfB, JSON.stringify([{ course_code: `SCV${n}${extra}`, course_name: 'Committee check' }]), `SCV${n}${stamp}`.slice(0, 20), status]
        )).rows[0].id;
        try {
            const approved = await app(1, 'pending');
            await expect('The reviewer approves (grade 4, a note)', call('PUT', `applications/${approved}/status`, { token: R, json: { status: 'approved', final_grade: 4, note: 'Reviewer note SECRET' } }), 200);
            const row = (await pool.query('SELECT status, final_grade, reviewer_decision, reviewer_grade, committee_state, decided_by FROM applications WHERE id = $1', [approved])).rows[0];
            report(row.status === 'awaiting_committee' && row.final_grade === null && row.reviewer_decision === 'approved' && row.reviewer_grade === 4
                && row.committee_state === 'awaiting' && row.decided_by === d.reviewer.id,
            "The decision waits for the committee; the reviewer's decision and grade are kept in their own columns, no final grade yet", JSON.stringify(row));
            await expect('Deciding it again', call('PUT', `applications/${approved}/status`, { token: R, json: { status: 'rejected', note: 'x' } }), 409, 'ALREADY_DECIDED');

            // The student sees nothing of the reviewer's decision (server side)
            const list = await call('GET', 'applications/mine', { token: T });
            const mine = (list.body?.applications || []).find((a) => a.id === approved);
            const one = await call('GET', `applications/mine/${approved}`, { token: T });
            const text = JSON.stringify([mine, one.body]);
            report(mine && mine.status === 'awaiting_committee' && mine.final_grade === null && mine.decision_rationale === null && mine.reviewer_note === null
                && mine.decided_by !== 'reviewer', 'The student\'s list: "under committee review", no grade, reason or note', JSON.stringify(mine && { s: mine.status, g: mine.final_grade, by: mine.decided_by }));
            report(one.status === 200 && !(one.body.application?.events || []).some((e) => e.kind === 'decided'), "The student's history leaves out the reviewer's decision");
            report(!text.includes('SECRET') && !text.includes('reviewer_decision') && !text.includes('reviewer_grade') && !/"approved"/.test(text),
                "Nothing of the reviewer's decision reaches the student's browser (no note, outcome or grade)");
            await expect('The student withdraws it while it awaits the committee', call('PUT', `applications/${approved}/withdraw`, { token: T }), 409, 'AWAITING_COMMITTEE');

            // A reviewer rejection waiting for the committee still blocks a second application for the course
            const rejected = await app(2, 'pending');
            await expect('The reviewer rejects another one', call('PUT', `applications/${rejected}/status`, { token: R, json: { status: 'rejected', note: 'Different content' } }), 200);
            let blocked = false;
            try {
                await pool.query(
                    `INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, target_course_id)
                     SELECT student_id, programme_id, '[]', target_courses, target_course_code, 'pending', target_course_id FROM applications WHERE id = $1`, [rejected]
                );
            } catch (err) { blocked = err.constraint === 'applications_one_active_per_course'; }
            report(blocked, 'The duplicate rule counts an application awaiting the committee, even one the reviewer rejected');

            // System decisions never reach the committee
            const overdue = await app(3, 'needs_info');
            const { rejectOverdueInfoRequests } = require('../jobs/applicationJobs');
            await rejectOverdueInfoRequests({ now: new Date(), notify: async () => {}, only: [overdue] });
            const sys = (await pool.query('SELECT status, committee_state, decided_by_role FROM applications WHERE id = $1', [overdue])).rows[0];
            report(sys.status === 'rejected' && sys.committee_state === 'not_needed' && sys.decided_by_role === 'system',
                'A System rejection (no reply in time) is final at once and never awaits the committee', JSON.stringify(sys));
        } finally {
            await removeTestStudents(); // the student and their applications
        }
    }

    section('4w. The committee decides (round 2 Group 2 Part C): what members see, keep or change, one step only, never their own decision');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}C${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_en, name_hu, name_de) VALUES ($1, 'Security Check Committee', 'Security Check Committee', 'Security Check Committee') RETURNING id", [code]
            )).rows[0].id;
            const person = async (key, role, links) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-password-hash', $3, true) RETURNING id, role, name",
                    [`Committee ${key}`, `${STAFF_TEST_PREFIX}cw-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`, role]
                )).rows[0];
                for (const [linkRole, assist] of links) {
                    await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, $3, $4)', [user.id, programmeId, linkRole, assist]);
                }
                return user;
            };
            const M = await person('main', 'reviewer', [['main', false]]);
            const C1 = await person('one', 'committee', [['committee', false]]);
            const C2 = await person('two', 'committee', [['committee', false]]);
            const RC = await person('both', 'reviewer', [['extra', true], ['committee', false]]); // assisting reviewer AND committee member
            const student = (await pool.query(
                `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                 VALUES ('Committee Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id, role`,
                [`cw-student-${stamp.toLowerCase()}${TEST_DOMAIN}`, `W${stamp.slice(-5)}`.padEnd(6, 'W').slice(0, 6), programmeId]
            )).rows[0];
            const [TM, T1, T2, TRC, TS] = [tokenFor(M), tokenFor(C1), tokenFor(C2), tokenFor(RC), tokenFor(student)];
            const app = async (n, status = 'pending') => (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, info_requested_at, info_deadline, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, $5::varchar, CASE WHEN $5::varchar = 'needs_info' THEN now() END, CASE WHEN $5::varchar = 'needs_info' THEN now() + interval '2 days' END, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [student.id, programmeId, JSON.stringify([{ course_code: `CW${n}`, course_name: `Committee course ${n}` }]), `CW${n}${stamp}`.slice(0, 20), status]
            )).rows[0].id;
            const decide = (id, json, token = TM) => call('PUT', `applications/${id}/status`, { token, json });
            const step = (id, json, token = T1) => call('PUT', `committee/applications/${id}/decision`, { token, json });
            const listOf = async (token, tab = 'waiting') => ((await call('GET', `committee/applications?tab=${tab}`, { token })).body?.applications || []).map((a) => a.id);

            // What a member sees: decided ones only, of their programmes
            const pending = await app(1);
            const waitingForStudent = await app(2, 'needs_info');
            const a3 = await app(3);
            await expect('The reviewer approves (grade 4)', decide(a3, { status: 'approved', final_grade: 4, note: 'Reviewer reason' }), 200);
            const waitingList = await listOf(T1);
            report(waitingList.includes(a3) && !waitingList.includes(pending) && !waitingList.includes(waitingForStudent),
                'Waiting list: the decided application, never pending or needs info', JSON.stringify(waitingList));
            await expect('A member opens a pending application', call('GET', `committee/applications/${pending}`, { token: T1 }), 404, 'APPLICATION_NOT_FOUND');
            await expect('A member opens a needs-info application', call('GET', `committee/applications/${waitingForStudent}`, { token: T1 }), 404, 'APPLICATION_NOT_FOUND');
            await expect('A member takes the step on a pending application', step(pending, { action: 'keep' }), 404, 'APPLICATION_NOT_FOUND');
            const otherAwaiting = (await pool.query("SELECT id FROM applications WHERE status = 'awaiting_committee' AND programme_id <> $1 LIMIT 1", [programmeId])).rows[0]?.id;
            if (otherAwaiting) await expect("A member opens another programme's decision", call('GET', `committee/applications/${otherAwaiting}`, { token: T1 }), 404, 'APPLICATION_NOT_FOUND');
            const details = await call('GET', `committee/applications/${a3}`, { token: T1 });
            report(details.status === 200 && details.body.application.decision.reviewer_decision === 'approved' && details.body.application.decision.reviewer_grade === 4,
                "A member opens the decided application with the reviewer's decision and grade", `${details.status}`);
            await expect('A reviewer without committee links on the committee list', call('GET', 'committee/applications', { token: TM }), 403, 'FORBIDDEN_ROLE');
            await expect('A student on the committee list', call('GET', 'committee/applications', { token: TS }), 403, 'FORBIDDEN_ROLE');

            // The rules of the step
            await expect('An unknown action', step(a3, { action: 'reopen' }), 400, 'INVALID_ACTION');
            await expect('Change without a note', step(a3, { action: 'change' }), 400, 'COMMITTEE_NOTE_REQUIRED');
            await expect('A grade of 6', step(a3, { action: 'keep', final_grade: 6 }), 400, 'INVALID_FINAL_GRADE');
            // Fixes Part A: Keep leaves the reviewer's grade; another grade is Change the grade
            await expect('Keep the approval with another grade', step(a3, { action: 'keep', final_grade: 3 }), 400, 'GRADE_NOT_ON_KEEP');
            await expect('Change the grade to 3', step(a3, { action: 'change_grade', final_grade: 3, note: 'Grade adjusted' }), 200);
            const kept = (await pool.query('SELECT status, final_grade, reviewer_grade, committee_grade, committee_state, committee_by, committee_by_role FROM applications WHERE id = $1', [a3])).rows[0];
            report(kept.status === 'approved' && kept.final_grade === 3 && kept.reviewer_grade === 4 && kept.committee_grade === 3 && kept.committee_state === 'changed' && kept.committee_by === C1.id && kept.committee_by_role === 'committee',
                "Grade changed: final approved with the committee's grade; the reviewer's grade stays; who acted recorded", JSON.stringify(kept));
            await expect('A second step on it', step(a3, { action: 'change', note: 'x' }, T2), 409, 'ALREADY_DECIDED');
            const mine = (await call('GET', 'applications/mine', { token: TS })).body?.applications || [];
            const studentKept = mine.find((a) => a.id === a3);
            report(studentKept?.status === 'approved' && studentKept.final_grade === 3 && studentKept.decided_by === 'committee'
                && studentKept.decision_rationale === 'Reviewer reason' && studentKept.committee_note === 'Grade adjusted' && !JSON.stringify(mine).includes('"reviewer_grade"'),
            'The student: approved, the final grade only, "decided by: committee", the reason and the committee note', JSON.stringify(studentKept && { s: studentKept.status, g: studentKept.final_grade, by: studentKept.decided_by }));
            const history = (await call('GET', `applications/mine/${a3}`, { token: TS })).body?.application?.events || [];
            report(history.some((e) => e.kind === 'committee_changed' && e.actor_role === 'committee') && !history.some((e) => e.kind === 'decided'),
                "The student's history: the committee's step as \"committee\", never the reviewer's");

            // Reviewer rejected, committee changes to approved: a grade is required
            const a4 = await app(4);
            await expect('The reviewer rejects', decide(a4, { status: 'rejected', note: 'Different content' }), 200);
            await expect('Change reject -> approve without a grade', step(a4, { action: 'change', note: 'Equivalent after all' }), 400, 'GRADE_REQUIRED');
            await expect('Keep a rejection with a grade', step(a4, { action: 'keep', final_grade: 4 }), 400, 'GRADE_NOT_ON_KEEP');
            await expect('Change reject -> approve with grade 5', step(a4, { action: 'change', final_grade: 5, note: 'Equivalent after all' }), 200);
            const changed = (await call('GET', 'applications/mine', { token: TS })).body?.applications?.find((a) => a.id === a4);
            report(changed?.status === 'approved' && changed.final_grade === 5 && changed.decision_rationale === null && changed.committee_note === 'Equivalent after all',
                "Changed: the student sees the committee's note only, never the reviewer's reason", JSON.stringify(changed && { s: changed.status, r: changed.decision_rationale }));

            // Two members at the same moment: one step
            const a5 = await app(5);
            await decide(a5, { status: 'approved', final_grade: 4 });
            const both = await Promise.all([step(a5, { action: 'keep' }, T1), step(a5, { action: 'change', note: 'No' }, T2)]);
            const answers = both.map((r) => `${r.status}${r.code ? ` ${r.code}` : ''}`).sort();
            report(answers.join(' | ') === '200 | 409 ALREADY_DECIDED', 'Two members at once: one saved, the other 409 ALREADY_DECIDED', answers.join(' | '));
            report((await pool.query("SELECT count(*)::int AS n FROM application_events WHERE application_id = $1 AND kind LIKE 'committee_%'", [a5])).rows[0].n === 1, 'One committee step in the history');

            // Never your own decision
            const a6 = await app(6);
            await expect('The assisting reviewer (also a committee member) decides', decide(a6, { status: 'rejected', note: 'Mine' }, TRC), 200);
            await expect('…and tries the committee step on it', step(a6, { action: 'keep' }, TRC), 409, 'OWN_DECISION');
            report((await listOf(TRC)).includes(a6), 'They still see it in the committee list (marked as their own)');
            await expect('Another member takes the step', step(a6, { action: 'keep' }, T2), 200);

            // The admin takes the step directly: recorded as the admin
            const a7 = await app(7);
            await decide(a7, { status: 'approved', final_grade: 2 });
            await expect('A reviewer on the admin route', call('PUT', `admin/applications/${a7}/committee`, { token: TM, json: { action: 'keep' } }), 403, 'FORBIDDEN_ROLE');
            await expect('The admin keeps it', call('PUT', `admin/applications/${a7}/committee`, { token: S, json: { action: 'keep' } }), 200);
            const byAdmin = (await pool.query("SELECT a.committee_by_role, e.actor_role FROM applications a JOIN application_events e ON e.application_id = a.id AND e.kind = 'committee_kept' WHERE a.id = $1", [a7])).rows[0];
            report(byAdmin?.committee_by_role === 'admin' && byAdmin.actor_role === 'admin', 'The admin\'s step is recorded as the admin ("Admin, as committee")', JSON.stringify(byAdmin));
            const forStudent = (await call('GET', 'applications/mine', { token: TS })).body?.applications?.find((a) => a.id === a7);
            report(forStudent?.decided_by === 'committee', 'The student still sees "decided by: committee"');
            const a8 = await app(8);
            await decide(a8, { status: 'approved', final_grade: 4 }, S);
            await expect('The admin confirms their own decision', call('PUT', `admin/applications/${a8}/committee`, { token: S, json: { action: 'keep' } }), 409, 'OWN_DECISION');
            const handled = await listOf(T1, 'handled');
            report([a3, a4, a5, a6, a7].every((id) => handled.includes(id)) && !handled.includes(a8), 'Handled list: the decided ones, not the one still waiting');
            const pdf = await fetch(`${API}/committee/applications/${a3}/pdf`, { headers: { Authorization: `Bearer ${T1}` } });
            report(pdf.status === 200 && Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString() === '%PDF', 'A member downloads the application as a PDF');
            const noPdf = await fetch(`${API}/committee/applications/${pending}/pdf`, { headers: { Authorization: `Bearer ${T1}` } });
            report(noPdf.status === 404, "…but not a pending application's PDF", `${noPdf.status}`);
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary committee programme (${removed}) with its people and applications)`);
        }
    }

    section('4x. Committee members and files (round 2 Group 2 Part D): only files of applications their committee can see');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}F${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_en, name_hu, name_de) VALUES ($1, 'Security Check Files', 'Security Check Files', 'Security Check Files') RETURNING id", [code]
            )).rows[0].id;
            const person = async (key, role, linkRole) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-password-hash', $3, true) RETURNING id, role",
                    [`Files ${key}`, `${STAFF_TEST_PREFIX}cx-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`, role]
                )).rows[0];
                await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role) VALUES ($1, $2, $3)', [user.id, programmeId, linkRole]);
                return user;
            };
            const main = await person('main', 'reviewer', 'main');
            const member = await person('member', 'committee', 'committee');
            const [TM, TC] = [tokenFor(main), tokenFor(member)];
            const file = (name) => call('GET', `uploads/${encodeURIComponent(name)}`, { token: TC });
            // A temporary application of student A in this programme naming one file, in the given state
            const app = async (n, fileName, status, extra = {}) => (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($6)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, fulfilled_courses_json, target_courses, target_course_code, status,
                     info_requested_at, info_deadline, decided_by_role, decided_at, committee_state, target_course_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::varchar, CASE WHEN $7::varchar = 'needs_info' THEN now() END, CASE WHEN $7::varchar = 'needs_info' THEN now() + interval '2 days' END,
                         $8, $9, $10, COALESCE((($5)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [d.studentA.id, programmeId, JSON.stringify(extra.institutions || []), JSON.stringify(extra.courses || [{ course_name: 'File check', file: fileName }]),
                    JSON.stringify([{ course_code: `CX${n}`, course_name: 'File check' }]), `CX${n}${stamp}`.slice(0, 20), status,
                    extra.by || null, extra.by ? new Date() : null, extra.state || null]
            )).rows[0].id;

            const fileB = d.fileOfB; // a real file of student B, named by applications of another programme only
            const fileA = d.fileOfA;
            const before = await file(fileB);
            report(before.status === 404 && before.code === 'FILE_NOT_FOUND', "A member can't open another programme's file", `${before.status}`);
            await expect('A member: no token', call('GET', `uploads/${encodeURIComponent(fileB)}`), 401, 'NO_TOKEN');

            // Named in a pending application of the member's programme: still refused
            const pending = await app(1, fileB, 'pending');
            report((await file(fileB)).status === 404, "A pending application's file (transcript): refused");
            await pool.query("UPDATE applications SET status = 'needs_info', info_requested_at = now(), info_deadline = now() + interval '2 days' WHERE id = $1", [pending]);
            report((await file(fileB)).status === 404, "A needs-info application's file: refused");
            // A withdrawn one, and a System decision, naming the other file (as a grading document)
            await app(2, null, 'withdrawn', { courses: [], institutions: [{ name: 'X', country: 'AT', grading_file: fileA }] });
            await app(3, null, 'rejected', { courses: [], institutions: [{ name: 'X', country: 'AT', grading_file: fileA }], by: 'system', state: 'not_needed' });
            report((await file(fileA)).status === 404, 'Files of withdrawn and System-decided applications: refused');

            // The reviewer decides: now it is the committee's, and so is its file
            await pool.query("UPDATE applications SET status = 'pending', info_requested_at = NULL, info_deadline = NULL WHERE id = $1", [pending]);
            await expect('The reviewer approves it', call('PUT', `applications/${pending}/status`, { token: TM, json: { status: 'approved', final_grade: 4 } }), 200);
            const allowed = await call('GET', `uploads/${encodeURIComponent(fileB)}`, { token: TC });
            report(allowed.status === 200, "Awaiting the committee: the member opens the application's file", `${allowed.status} ${allowed.code || ''}`);
            report((await file(fileA)).status === 404, 'Still not the file named only by the withdrawn and System-decided ones');
            // Handled by the committee: still theirs to see (read-only)
            await expect('The member keeps the decision', call('PUT', `committee/applications/${pending}/decision`, { token: TC, json: { action: 'keep' } }), 200);
            report((await file(fileB)).status === 200, 'Handled by the committee: the file still opens');

            // The link ends, or the member is removed: refused from the next request on
            await pool.query("UPDATE staff_programmes SET ended_at = now() WHERE user_id = $1 AND role = 'committee'", [member.id]);
            report((await file(fileB)).status === 404, 'The committee link ended: the file is refused at once');
            await pool.query("UPDATE staff_programmes SET ended_at = NULL WHERE user_id = $1 AND role = 'committee'", [member.id]);
            await pool.query('UPDATE users SET deactivated_at = now() WHERE id = $1', [member.id]);
            const removed = await file(fileB);
            report(removed.status === 401, 'A removed member is refused', `${removed.status} ${removed.code || ''}`);
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary files programme (${removed}) with its people and applications)`);
        }
    }

    section('4y. Who sees what of the committee (round 2 Group 2 Part E): the student, the reviewer, the member, the admin');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}E${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_en, name_hu, name_de) VALUES ($1, 'Security Check Views', 'Security Check Views', 'Security Check Views') RETURNING id", [code]
            )).rows[0].id;
            const person = async (key, role, linkRole) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-password-hash', $3, true) RETURNING id, role, name",
                    [`Views ${key}`, `${STAFF_TEST_PREFIX}cy-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`, role]
                )).rows[0];
                await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role) VALUES ($1, $2, $3)', [user.id, programmeId, linkRole]);
                return user;
            };
            const main = await person('main', 'reviewer', 'main');
            const member = await person('member', 'committee', 'committee');
            const [TM, TC] = [tokenFor(main), tokenFor(member)];
            const activeSemester = (await pool.query("SELECT id FROM semesters WHERE status = 'active' ORDER BY id LIMIT 1")).rows[0]?.id || null;
            const app = async (n) => (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($5)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, 'pending', $5, COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [d.studentA.id, programmeId, JSON.stringify([{ course_code: `CY${n}`, course_name: 'Views check' }]), `CY${n}${stamp}`.slice(0, 20), activeSemester]
            )).rows[0].id;
            const changed = await app(1);
            const waiting = await app(2);
            await expect('The reviewer approves (grade 4, with a note)', call('PUT', `applications/${changed}/status`, { token: TM, json: { status: 'approved', final_grade: 4, note: 'Reviewer reason CY' } }), 200);
            await expect('The reviewer approves the second one', call('PUT', `applications/${waiting}/status`, { token: TM, json: { status: 'approved', final_grade: 3 } }), 200);
            await expect('The member changes it to rejected', call('PUT', `committee/applications/${changed}/decision`, { token: TC, json: { action: 'change', note: 'Committee note CY' } }), 200);

            // The student: the final result only, by "committee"; on Change only the committee's note
            const mine = (await call('GET', `applications/mine/${changed}`, { token: A })).body?.application || {};
            report(mine.status === 'rejected' && mine.decided_by === 'committee', 'The student: final status, decided by the committee', `${mine.status} ${mine.decided_by}`);
            report(mine.committee_note === 'Committee note CY' && !mine.decision_rationale && mine.final_grade == null, "The student: the committee's note only, no reviewer reason or grade");
            report(!JSON.stringify(mine).includes('Reviewer reason CY') && !(mine.events || []).some((e) => e.kind === 'decided'), "The student never gets the reviewer's reason or decided step");
            report(!('committee_by' in mine) && !('reviewer_decision' in mine) && !('reviewer_grade' in mine), "The student: nothing of who acted or the reviewer's decision");

            // The reviewer: Kept/Changed and the final result, never who in the committee acted
            const reviewerRow = ((await call('GET', 'applications', { token: TM })).body?.applications || []).find((a) => a.id === changed) || {};
            report(reviewerRow.committee_state === 'changed' && reviewerRow.committee_note === 'Committee note CY', 'The reviewer list: changed, with the note');
            report(!('committee_by' in reviewerRow) && !('committee_by_role' in reviewerRow) && !('committee_by_name' in reviewerRow), "The reviewer list: not who in the committee acted");
            const reviewerDetails = (await call('GET', `reviewer/applications/${changed}`, { token: TM })).body?.application || {};
            report(reviewerDetails.decision?.committee_state === 'changed' && reviewerDetails.decision?.reviewer_decision === 'approved' && reviewerDetails.decision?.reviewer_grade === 4,
                'The reviewer details: their decision and grade kept, changed by the committee');
            report(reviewerDetails.decision?.committee_by_role === null && reviewerDetails.decision?.committee_by_name === null, 'The reviewer details: not who acted');
            const step = (reviewerDetails.events || []).find((e) => e.kind === 'committee_changed') || {};
            report(step.actor_role === 'committee' && step.actor_name === null, 'The reviewer history: "Committee", no name', `${step.actor_role} ${step.actor_name}`);
            const memberDetails = (await call('GET', `committee/applications/${changed}`, { token: TC })).body?.application || {};
            report(memberDetails.decision?.committee_by_role === null && memberDetails.decision?.committee_by_name === null, 'The member details: not who acted either');

            // The admin: who acted, by name
            const adminRow = ((await call('GET', 'applications', { token: S })).body?.applications || []).find((a) => a.id === changed) || {};
            report(adminRow.committee_by_role === 'committee' && adminRow.committee_by_name === member.name, 'The admin list: the member who acted, by name', `${adminRow.committee_by_role} ${adminRow.committee_by_name}`);
            const adminWaiting = ((await call('GET', 'applications', { token: S })).body?.applications || []).find((a) => a.id === waiting) || {};
            report(adminWaiting.committee_state === 'awaiting' && adminWaiting.status === 'awaiting_committee', 'The admin list: the other one awaits the committee');
            // PDFs (Part G): everyone's PDF has the committee's step; only the admin's says who acted
            const pdfOf = async (path, token) => {
                const res = await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
                return { status: res.status, type: res.headers.get('content-type') || '' };
            };
            for (const [who, path, token] of [['the reviewer', `reviewer/applications/${changed}/pdf`, TM], ['the member', `committee/applications/${changed}/pdf`, TC], ['the admin', `admin/applications/${changed}/pdf`, S]]) {
                const pdf = await pdfOf(path, token);
                report(pdf.status === 200 && pdf.type.includes('application/pdf'), `The application PDF for ${who}`, `${pdf.status}`);
            }
            const plain = (await getApplicationTermData(changed)).applications[0].decision;
            const forAdmin = (await getApplicationTermData(changed, { showCommitteeMember: true })).applications[0].decision;
            report(plain.reviewerDecision === 'approved' && plain.reviewerGrade === 4 && plain.committee?.state === 'changed' && plain.committee?.note === 'Committee note CY',
                "The PDF has the reviewer's decision and the committee's step and note");
            report(plain.committee?.by === null && forAdmin.committee?.by === member.name, "Who acted: only in the admin's PDF", `${plain.committee?.by} / ${forAdmin.committee?.by}`);

            if (activeSemester) {
                // Analytics (Part G): the committee's numbers, for the admin only
                const analytics = (await call('GET', `admin/analytics?semester_id=${activeSemester}`, { token: S })).body?.analytics;
                report(analytics?.committee?.overall?.changed >= 1 && analytics?.committee?.overall?.awaiting >= 1, 'Analytics count the committee (changed, awaiting)');
                const csv = await fetch(`${API}/admin/analytics/export.csv?semester_id=${activeSemester}&table=committee&lang=en`, { headers: { Authorization: `Bearer ${S}` } });
                const text = csv.status === 200 ? await csv.text() : '';
                report(csv.status === 200 && text.includes('Awaiting the committee') && text.includes(code), 'The committee CSV for the admin', `${csv.status}`);
                for (const [who, token] of [['the member', TC], ['the reviewer', TM]]) {
                    const refused = await call('GET', `admin/analytics/export.csv?semester_id=${activeSemester}&table=committee`, { token });
                    report(refused.status === 403, `Not for ${who}`, `${refused.status}`);
                }
                const summary = (await call('GET', 'admin/summary', { token: S })).body?.summary || {};
                const row = (summary.semesters || []).find((x) => x.id === activeSemester)?.awaitingByProgramme?.find((p) => p.code === code);
                report(row?.awaiting === 1, 'The admin overview: awaiting the committee per programme', JSON.stringify(row));
            } else {
                skip('The admin overview: awaiting per programme', 'no semester in progress');
            }
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary views programme (${removed}) with its people and applications)`);
        }
    }

    section('4z. The committee deadline (round 2 Group 2 Part F): only the admin sets it; never before the review deadline');
    {
        // A temporary semester in setup, far in the future (deleted at the end, also after a crash)
        const base = { name: `Security check committee ${Date.now()}`, opens_at: '2097-02-01T08:00', closes_at: '2097-02-28T23:59', review_end_at: '2097-03-14T23:59', end_date: '2097-06-30', last_days: 3 };
        const created = await call('POST', 'admin/semesters', { token: S, json: base });
        report(created.status === 201, 'The admin creates a semester without a committee deadline', `${created.status} ${created.code || ''}`);
        const semester = created.body?.semester;
        if (semester) {
            tempSemesterIds.push(semester.id);
            report(semester.committee_end_default === true && new Date(semester.committee_end_at).toISOString() === '2097-03-28T22:59:00.000Z',
                'The default: the review deadline + 14 days, 23:59 Budapest', `${semester.committee_end_at}`);
            await expect('A committee deadline before the review deadline', call('PUT', `admin/semesters/${semester.id}`, { token: S, json: { ...base, committee_end_at: '2097-03-10T23:59' } }), 400, 'COMMITTEE_BEFORE_REVIEW');
            await expect('Not a date and time', call('PUT', `admin/semesters/${semester.id}`, { token: S, json: { ...base, committee_end_at: 'soon' } }), 400, 'INVALID_TIME');
            const { review_end_at: _review, ...withoutReview } = base;
            await expect('Before the saved review deadline (checked by the database too)', call('PUT', `admin/semesters/${semester.id}`, { token: S, json: { ...withoutReview, committee_end_at: '2097-03-12T23:59' } }), 400, 'COMMITTEE_BEFORE_REVIEW');
            const chosen = await call('PUT', `admin/semesters/${semester.id}`, { token: S, json: { ...base, committee_end_at: '2097-04-15T12:00' } });
            report(chosen.status === 200 && chosen.body?.semester?.committee_end_default === false, 'The admin chooses one');
            const kept = await call('PUT', `admin/semesters/${semester.id}`, { token: S, json: { ...withoutReview } });
            report(kept.body?.semester?.committee_end_default === false, 'An edit without it keeps the chosen one');
            const back = await call('PUT', `admin/semesters/${semester.id}`, { token: S, json: { ...base, committee_end_at: null } });
            report(back.body?.semester?.committee_end_default === true, 'null: back to the default');
            for (const [who, token] of [['A reviewer', R], ['A student', A]]) {
                const refused = await call('PUT', `admin/semesters/${semester.id}`, { token, json: { ...base, committee_end_at: '2097-04-15T12:00' } });
                report(refused.status === 403, `${who} can't set the committee deadline`, `${refused.status}`);
            }
        }
        const summary = (await call('GET', 'admin/summary', { token: S })).body?.summary || {};
        report((summary.semesters || []).every((x) => 'committeeEndsAt' in x && 'committeeSoon' in x && 'committeePassed' in x), 'The admin overview has the committee deadline of each semester in progress');
    }

    section('4aa. Activate and delete staff accounts (fixes 1a): the same account back; deleted for real, or hidden with its history');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}A${stamp}`.slice(0, 20);
        const NAME = `Security check 4aa ${stamp}`; // hidden accounts lose their test address: found by this name
        const made = [];
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_en, name_hu, name_de) VALUES ($1, 'Security Check Accounts', 'Security Check Accounts', 'Security Check Accounts') RETURNING id", [code]
            )).rows[0].id;
            const passwordHash = await bcrypt.hash('Check-Password-1234', 4);
            const person = async (key, role, links = []) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, $3, $4, true) RETURNING id, role, name, email",
                    [`${NAME} ${key}`, `${STAFF_TEST_PREFIX}aa-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`, passwordHash, role]
                )).rows[0];
                for (const [linkRole, canAssist = false] of links) {
                    await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, $3, $4)', [user.id, programmeId, linkRole, canAssist]);
                }
                made.push(user.id);
                return user;
            };
            const logIn = (email) => call('POST', 'login', { json: { email, password: 'Check-Password-1234' } });
            const linksOf = async (id) => (await pool.query(
                "SELECT role || CASE WHEN role = 'extra' THEN CASE WHEN can_assist THEN '+assist' ELSE '+standby' END ELSE '' END AS l FROM staff_programmes WHERE user_id = $1 AND ended_at IS NULL ORDER BY role", [id]
            )).rows.map((r) => r.l).join(',');

            // Who may: the superadmin only
            const target = await person('target', 'reviewer', [['main']]);
            for (const [who, token] of [['no token', null], ['a student', A], ['a reviewer', R]]) {
                const activate = await call('PUT', `users/${target.id}/activate`, { token });
                const remove = await call('DELETE', `users/${target.id}`, { token });
                report(activate.status === (token ? 403 : 401) && remove.status === (token ? 403 : 401), `Activate and Delete refused: ${who}`, `${activate.status} / ${remove.status}`);
            }

            // A reviewer who also sits on the committee: removed, still refused, then Activate gives both sides back
            const dual = await person('dual', 'reviewer', [['extra', true], ['committee']]);
            const before = await linksOf(dual.id);
            await expect('Remove the reviewer who is also on the committee', call('PUT', `users/${dual.id}/remove-reviewer`, { token: S }), 200);
            await expect('A deactivated person still cannot log in', logIn(dual.email), 403, 'REVIEWER_REMOVED');
            const activated = await call('PUT', `users/${dual.id}/activate`, { token: S });
            report(activated.status === 200 && (activated.body?.restored || []).length === 2 && (await linksOf(dual.id)) === before,
                'Activate: the same links back, both sides, assisting kept', `${before} -> ${await linksOf(dual.id)}`);
            const back = await logIn(dual.email);
            report(back.status === 200, 'Activated: logs in with the OLD password', `${back.status} ${back.body?.code || ''}`);
            const mine = await call('GET', 'committee/me', { token: back.body?.token });
            report(mine.status === 200 && (mine.body?.programmes || []).some((p) => p.code === code), 'Activated: sees their committee programme again');
            report((await call('PUT', `users/${dual.id}/activate`, { token: S })).body?.alreadyActive === true, 'Activate an active account: nothing changes');

            // A main reviewer removed while someone else becomes main: back as a standby extra
            await expect('Remove the main reviewer', call('PUT', `users/${target.id}/remove-reviewer`, { token: S }), 200);
            await person('newmain', 'reviewer', [['main']]);
            const swapped = await call('PUT', `users/${target.id}/activate`, { token: S });
            report(swapped.status === 200 && (swapped.body?.becameExtra || []).includes(code) && (await linksOf(target.id)) === 'extra+standby',
                'One main reviewer per programme: the old main one comes back as a standby extra', JSON.stringify(swapped.body?.becameExtra));

            // Delete without history: gone for good
            const fresh = await person('fresh', 'committee', [['committee']]);
            const gone = await call('DELETE', `users/${fresh.id}`, { token: S });
            report(gone.body?.outcome === 'deleted' && (await pool.query('SELECT 1 FROM users WHERE id = $1', [fresh.id])).rows.length === 0, 'Delete without history: the account is gone');

            // An account made by accepting an invite, without history: its accepted invite goes with it
            const invitedEmail = `${STAFF_TEST_PREFIX}aa-invited-${stamp.toLowerCase()}${TEST_DOMAIN}`;
            const invited = await call('POST', 'users/invites', { token: S, json: { email: invitedEmail, role: 'committee', language: 'en', programmes: [{ code, role: 'committee' }] } });
            const accepted = invited.body?.link
                ? await call('POST', `invites/${invited.body.link.split('/').pop()}/accept`, { json: { name: `${NAME} invited`, password: 'Check-Password-1234' } })
                : { status: invited.status };
            const invitedUser = (await pool.query('SELECT id FROM users WHERE email = $1', [invitedEmail])).rows[0];
            report(accepted.status === 200 && invitedUser, 'Invite and accept a new committee member', `${invited.status} / ${accepted.status}`);
            if (invitedUser) {
                const deleted = await call('DELETE', `users/${invitedUser.id}`, { token: S });
                report(deleted.status === 200 && deleted.body?.outcome === 'deleted', 'Delete an invited account without history: deleted for real, no error', `${deleted.status} ${deleted.body?.outcome || deleted.code || ''}`);
                report((await pool.query('SELECT 1 FROM users WHERE id = $1', [invitedUser.id])).rows.length === 0
                    && (await pool.query('SELECT 1 FROM staff_invites WHERE accepted_user_id = $1', [invitedUser.id])).rows.length === 0,
                'The account and its accepted invite are gone');
                const invitedAgain = await call('POST', 'users/invites', { token: S, json: { email: invitedEmail, role: 'committee', language: 'en', programmes: [{ code, role: 'committee' }] } });
                report(invitedAgain.status === 201, 'The same address can be invited again', `${invitedAgain.status} ${invitedAgain.code || ''}`);
            }

            // Delete with history: hidden, the name stays, the address is free again
            const hist = await person('hist', 'reviewer', [['extra', true]]);
            const appId = (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, 'pending', COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [d.studentA.id, programmeId, JSON.stringify([{ course_code: 'AA1', course_name: 'Accounts check' }]), `AA1${stamp}`.slice(0, 20)]
            )).rows[0].id;
            await pool.query("INSERT INTO application_events (application_id, kind, actor_role, actor_id, status, note) VALUES ($1, 'info_requested', 'reviewer', $2, 'needs_info', 'x')", [appId, hist.id]);
            const hidden = await call('DELETE', `users/${hist.id}`, { token: S });
            const row = (await pool.query('SELECT name, email, deleted_at, deactivated_at FROM users WHERE id = $1', [hist.id])).rows[0];
            report(hidden.body?.outcome === 'hidden' && row?.name === hist.name && row?.email === `deleted-${hist.id}@invalid` && row.deleted_at && row.deactivated_at,
                'Delete with history: kept with its name, the address replaced', row?.email);
            const who = (await pool.query('SELECT u.name FROM application_events e JOIN users u ON u.id = e.actor_id WHERE e.application_id = $1', [appId])).rows[0];
            report(who?.name === hist.name, 'The name stays on their history entry');
            await expect('A deleted account cannot log in with its old address', logIn(hist.email), 401, 'INVALID_CREDENTIALS');
            await expect('Nor with the placeholder', call('POST', 'login', { json: { email: `deleted-${hist.id}@invalid`, password: 'Check-Password-1234' } }), 401, 'INVALID_CREDENTIALS');
            const staffList = (await call('GET', 'users/staff', { token: S })).body?.staff || [];
            report(!staffList.some((p) => p.id === hist.id), 'A deleted account is in no list');
            const reinvite = await call('POST', 'users/invites', { token: S, json: { email: hist.email, role: 'reviewer', language: 'en', programmes: [{ code, role: 'extra' }] } });
            report(reinvite.status === 201, 'Its address can be invited again as a new account', `${reinvite.status} ${reinvite.code || ''}`);
            await expect('A deleted account cannot be activated', call('PUT', `users/${hist.id}/activate`, { token: S }), 404, 'USER_NOT_FOUND');
            await expect('Nor deleted twice', call('DELETE', `users/${hist.id}`, { token: S }), 404, 'USER_NOT_FOUND');

            // Admins: never yourself; a student is never deleted here; a deactivated admin comes back
            await expect('You cannot delete yourself', call('DELETE', `users/${d.admin.id}`, { token: S }), 400, 'CANNOT_DELETE_SELF');
            await expect('A student is not deleted here', call('DELETE', `users/${d.studentB.id}`, { token: S }), 400, 'NOT_STAFF');
            const admin2 = (await pool.query(
                "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, $3, 'superadmin', true) RETURNING id, email",
                [`${NAME} admin`, `aa-admin-${stamp.toLowerCase()}${TEST_DOMAIN}`, passwordHash]
            )).rows[0];
            made.push(admin2.id);
            await expect('Deactivate the second admin', call('PUT', `users/${admin2.id}/deactivate-admin`, { token: S }), 200);
            await expect('A deactivated admin cannot log in', logIn(admin2.email), 403, 'ACCOUNT_DEACTIVATED');
            await expect('Activate the admin', call('PUT', `users/${admin2.id}/activate`, { token: S }), 200);
            await expect('Activated admin: logs in with the old password', logIn(admin2.email), 200);
            const adminGone = await call('DELETE', `users/${admin2.id}`, { token: S });
            report(adminGone.body?.outcome === 'deleted', 'Delete an admin without history while another stays', adminGone.body?.outcome || adminGone.code);
        } finally {
            // The temporary programme first: its applications take their (append-only) history with them.
            // Hidden accounts no longer have their test address: found by name.
            const removed = await removeSharingProgramme();
            const left = (await pool.query('SELECT id FROM users WHERE name LIKE $1', [`${NAME}%`])).rows.map((r) => r.id);
            if (left.length) {
                await pool.query('DELETE FROM acting_sessions WHERE person_id = ANY($1) OR admin_id = ANY($1)', [left]);
                await pool.query('UPDATE applications SET assigned_reviewer_id = NULL WHERE assigned_reviewer_id = ANY($1)', [left]);
                await pool.query('DELETE FROM users WHERE id = ANY($1)', [left]);
            }
            console.log(`(removed the temporary accounts programme (${removed}) and ${left.length} temporary account(s))`);
        }
    }

    section('4ab. One programme per import (fixes 1b): the programme chosen first, look-alikes, rows that do not match, other codes');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const base = `${SHARING_PROGRAMME_PREFIX}Q${stamp}`.slice(0, 16);
        const codeA = `${base}AB`;
        const word = `Qwopf${stamp}`; // names that look like nothing else in the database
        const header = 'programme_code;programme_name_hu;programme_name_en;programme_name_de;course_code;course_name;credits';
        const file = (rows) => [header, ...rows].join('\n');
        const counts = async () => (await pool.query(
            'SELECT (SELECT count(*)::int FROM programmes) AS p, (SELECT count(*)::int FROM courses) AS c, (SELECT count(*)::int FROM programme_aliases) AS a'
        )).rows[0];
        try {
            const idA = (await pool.query(
                'INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, $2, $3, $4) RETURNING id',
                [codeA, `${word} Alpha szak`, `${word} Alpha Studies`, `${word} Alpha Studien`]
            )).rows[0].id;
            const semesterId = (await pool.query(INSERT_SEMESTER_SQL, [`Security check programmes ${stamp}`, '2096-02-01', '2096-03-01', '2096-06-30', 'setup'])).rows[0].id;
            tempSemesterIds.push(semesterId);
            const check = (json, token = S) => call('POST', 'admin/catalogue/programme-check', { token, json });
            const fields = (programme, extra = {}) => ({ semester_id: semesterId, programme: JSON.stringify(programme), ...extra });
            const preview = (csv, programme, mismatches = {}) => callForm('admin/catalogue/preview', { token: S, file: csv, fields: fields(programme, { mismatches: JSON.stringify(mismatches) }) });
            const importIt = (csv, programme, hash, mismatches = {}) => callForm('admin/catalogue/import', { token: S, file: csv, fields: fields(programme, { hash, mismatches: JSON.stringify(mismatches), decisions: '{}' }) });

            // Who may
            for (const [method, path] of [['GET', 'admin/programmes'], ['POST', 'admin/catalogue/programme-check']]) {
                await expect(`No token: ${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
                await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
                await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
            }
            await expect('The old merge route is gone', call('POST', `admin/programmes/${idA}/merge`, { token: S, json: { into_id: idA } }), 404);
            const list = await call('GET', 'admin/programmes', { token: S });
            report(list.status === 200 && list.body.programmes.some((p) => p.id === idA && Array.isArray(p.aliases)), 'The admin gets every programme with its other codes');

            // Step 1: a new programme is checked against the existing ones
            await expect('Check without a code', check({ name_hu: 'x' }), 400, 'MISSING_VALUE');
            await expect('Check with a bad code', check({ code: 'a b', name_hu: 'x' }), 400, 'INVALID_PROGRAMME_CODE');
            await expect('Check without the Hungarian name', check({ code: `${base}NEW` }), 400, 'MISSING_VALUE');
            const prefix = await check({ code: `${base}A`, name_hu: `${word} Más` });
            report(prefix.status === 200 && prefix.body.lookalikes.some((l) => l.id === idA && l.reasons.includes('similar_code')), 'A code starting like an existing one is a look-alike');
            const sameName = await check({ code: `${base}ZZ`, name_hu: `  ${word.toLowerCase()}   ALPHA szak ` });
            report(sameName.body?.lookalikes?.some((l) => l.id === idA && l.reasons.includes('same_name')), 'The same name (case and spaces aside) is a look-alike');
            const sameCode = await check({ code: codeA.toLowerCase(), name_hu: 'x' });
            report(sameCode.body?.codeTaken === true, 'The same code: it can only be the same programme');

            // The server asks again: a look-alike new programme is refused without the answer
            const newA = { new: { code: `${base}A`, name_hu: `${word} Gamma` } };
            const csvNew = file([`${base}A;${word} Gamma;;;QW1;New course;3`]);
            const before = await counts();
            const refusedNew = await preview(csvNew, newA);
            report(refusedNew.status === 409 && refusedNew.code === 'PROGRAMME_LOOKALIKE' && refusedNew.body?.lookalikes?.some((l) => l.id === idA),
                'Preview of a look-alike new programme without an answer: refused, with the look-alikes', `${refusedNew.status} ${refusedNew.code}`);
            const csvNewHash = require('crypto').createHash('sha256').update(Buffer.from(csvNew, 'utf8')).digest('hex');
            await expect('Import it without an answer', importIt(csvNew, newA, csvNewHash), 409, 'PROGRAMME_LOOKALIKE');
            await expect('A new programme with an existing code, even "Different"', preview(csvNew, { new: { code: codeA, name_hu: 'x' }, confirmed_different: true }), 409, 'PROGRAMME_CODE_TAKEN');
            await expect('An existing programme that does not exist', preview(csvNew, { id: 999999999 }), 404, 'PROGRAMME_NOT_FOUND');
            await expect('A programme choice that is not JSON', callForm('admin/catalogue/preview', { token: S, file: csvNew, fields: { semester_id: semesterId, programme: '{oops' } }), 400, 'INVALID_PROGRAMME');

            // Step 3: rows with another code stop the import until answered
            const otherCode = `${base}XY`;
            const csvMixed = file([
                `${codeA};${word} Alpha szak;${word} Alpha Studies;${word} Alpha Studien;QW10;Own row;3`,
                `${otherCode};${word} Other szak;;;QW11;Other row;3`,
                `${otherCode};${word} Other szak;;;QW12;Other row two;3`,
            ]);
            const stopped = await preview(csvMixed, { id: idA });
            const group = stopped.body?.preview?.mismatches?.[0];
            report(stopped.status === 200 && stopped.body.preview.ready === false && group?.code === otherCode && group.rowRanges === '3–4',
                'Rows with another code stop the import, grouped by code with their rows', JSON.stringify(stopped.body?.preview?.mismatches));
            const hash = stopped.body?.preview?.hash;
            await expect('Import without answering the group', importIt(csvMixed, { id: idA }, hash), 409, 'MISMATCH_DECISION_NEEDED');
            await expect('An answer other than "same"', importIt(csvMixed, { id: idA }, hash, { [otherCode]: 'merge' }), 400, 'INVALID_DECISIONS');
            const unchanged = await counts();
            report(JSON.stringify(unchanged) === JSON.stringify(before), 'Nothing was saved by the refused requests', `${JSON.stringify(before)} -> ${JSON.stringify(unchanged)}`);
            const done = await importIt(csvMixed, { id: idA }, hash, { [otherCode]: 'same' });
            report(done.status === 200 && done.body?.summary?.aliasesSaved === 1 && done.body.summary.coursesAdded === 3, 'Treat as the same programme: all rows imported, the code saved', `${done.status} ${JSON.stringify(done.body?.summary || done.code)}`);
            report((await pool.query('SELECT 1 FROM programmes WHERE code = $1', [otherCode])).rows.length === 0, 'No second programme was made');
            const again = await preview(file([`${otherCode};${word} Other szak;;;QW13;Later;3`]), { id: idA });
            report(again.body?.preview?.ready === true && again.body.preview.mismatches.length === 0, 'The next import with that code matches by itself');
            const page = await call('GET', `admin/catalogue?semester_id=${semesterId}`, { token: S });
            report((page.body?.programmes || []).find((p) => p.id === idA)?.aliases?.includes(otherCode), 'The Programmes table shows the other code');

            // A code of another programme can never be treated as this one; a new programme can't take it either
            const newB = { new: { code: `${base}QQ`, name_hu: `${word} Beta` }, confirmed_different: true };
            const csvOwned = file([`${base}QQ;${word} Beta;;;QW20;Beta;3`, `${otherCode};${word} Other szak;;;QW21;Owned;3`]);
            const owned = await preview(csvOwned, newB);
            report(owned.body?.preview?.mismatches?.[0]?.owner?.id === idA, 'Rows with another programme\'s code name that programme');
            const beforeOwned = await counts();
            await expect('Treating them as the same', importIt(csvOwned, newB, owned.body?.preview?.hash, { [otherCode]: 'same' }), 409, 'ALIAS_TAKEN');
            report(JSON.stringify(await counts()) === JSON.stringify(beforeOwned), 'Refused: nothing saved, not even the new programme');
            await expect('A new programme with another programme\'s other code', preview(csvOwned, { new: { code: otherCode, name_hu: 'x' }, confirmed_different: true }), 409, 'PROGRAMME_CODE_TAKEN');
        } finally {
            const ids = (await pool.query('SELECT id FROM programmes WHERE code LIKE $1', [`${base}%`])).rows.map((r) => r.id);
            if (ids.length) await pool.query('DELETE FROM courses WHERE programme_id = ANY($1)', [ids]);
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary import programmes (${removed}))`);
        }
    }

    section('4ac. Overview: programmes with students but no courses this semester (fixes)');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}N${stamp}`.slice(0, 20);
        const summary = async () => (await call('GET', 'admin/summary', { token: S })).body?.summary || {};
        const first = await summary();
        // Fixes: counted only with a registered student (drafts belong to one) or an application there
        const semesterId = first.catalogueSemester?.id;
        if (!semesterId) {
            skip('Programmes without courses on the Overview', 'no semester students apply to');
        } else {
            let programmeId = null;
            try {
                const n0 = first.programmesWithoutCourses;
                const counted = async (expected, name) => {
                    const n = (await summary()).programmesWithoutCourses;
                    report(n === n0 + expected, name, `${n0} before, ${n} now`);
                };
                const chip = async () => ((await call('GET', `admin/catalogue?semester_id=${semesterId}`, { token: S })).body?.programmes || []).find((p) => p.id === programmeId)?.no_courses;
                programmeId = (await pool.query(
                    "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Kurzus nélkül', 'No courses', 'Ohne Kurse') RETURNING id", [code]
                )).rows[0].id;
                await counted(0, 'A programme without courses and without students, applications or drafts is not counted');
                report((await chip()) === true, 'The Programmes table marks it: no courses this semester');

                const neptun = `N${stamp.slice(-5)}`.replace(/[^A-Z0-9]/g, 'X').padEnd(6, 'X').slice(0, 6);
                // users.programme_id no longer counts (user management Group 1): the roster does
                const email = `nocourses-${stamp}${TEST_DOMAIN}`.toLowerCase();
                const studentId = (await pool.query(
                    `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                     VALUES ('Security Check No Courses', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id`,
                    [email, neptun, programmeId]
                )).rows[0].id;
                await counted(0, 'An account\'s old programme field does not count (only the roster does)');
                // Not stamped with this semester (an earlier import): a current row counts all the same (migration 036)
                await pool.query(
                    `INSERT INTO student_roster (neptun_code, name, email, programme_id, last_seen_semester_id, source)
                     VALUES ($1, 'Security Check No Courses', $2, $3, NULL, 'manual')`,
                    [neptun, email, programmeId]
                );
                await counted(1, 'With a current student on its roster it is counted, whatever semester stamped the row');
                // The student left; an application of this programme still counts
                await pool.query('UPDATE student_roster SET left_at = now() WHERE neptun_code = $1 AND programme_id = $2', [neptun, programmeId]);
                await counted(0, 'Once its only student left, without applications or drafts it is not counted');
                await pool.query(
                    `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, ($3)::int, ('NC0')::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, semester_id, target_course_id)
                     VALUES ($1, $2, '[]', '[{"course_code":"NC0","course_name":"No courses"}]', 'NC0', 'pending', $3, COALESCE((('[{"course_code":"NC0","course_name":"No courses"}]')::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course)))`,
                    [studentId, programmeId, semesterId]
                );
                await counted(1, 'An application in that semester counts');
                const courseId = (await pool.query(
                    "INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($1, $2, 'NC1', 'No courses', 3, 'active') RETURNING id",
                    [programmeId, semesterId]
                )).rows[0].id;
                await counted(0, 'With an active course there it is not counted');
                report((await chip()) === false, 'The table no longer marks it');
                await pool.query("UPDATE courses SET status = 'hidden' WHERE id = $1", [courseId]);
                await counted(1, 'A hidden course does not count as a course');
                await pool.query("UPDATE programmes SET status = 'hidden' WHERE id = $1", [programmeId]);
                await counted(0, 'A hidden programme is not counted');
            } finally {
                // Its courses go with it (removeSharingProgramme: after the applications that point to them)
                const removed = await removeSharingProgramme();
                console.log(`(removed the temporary programme without courses (${removed}))`);
            }
        }
    }

    section('4ad. The committee changes the grade (fixes Part A); students download their own PDF (fixes 4a)');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}G${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_en, name_hu, name_de) VALUES ($1, 'Security Check Grade', 'Security Check Grade', 'Security Check Grade') RETURNING id", [code]
            )).rows[0].id;
            const person = async (key, role, linkRole) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-password-hash', $3, true) RETURNING id, role",
                    [`Grade ${key}`, `${STAFF_TEST_PREFIX}cg-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`, role]
                )).rows[0];
                await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, $3, false)', [user.id, programmeId, linkRole]);
                return user;
            };
            const M = await person('main', 'reviewer', 'main');
            const C = await person('member', 'committee', 'committee');
            const student = (await pool.query(
                `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                 VALUES ('Grade Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id, role`,
                [`cg-student-${stamp.toLowerCase()}${TEST_DOMAIN}`, `G${stamp.slice(-5)}`.padEnd(6, 'G').slice(0, 6), programmeId]
            )).rows[0];
            const [TM, TC, TS] = [tokenFor(M), tokenFor(C), tokenFor(student)];
            const app = async (n) => (await pool.query(
                `WITH fixture_course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($2, (NULL)::int, ($4)::varchar, 'Fixture course (tests)', 3, 'hidden') ON CONFLICT ON CONSTRAINT courses_programme_semester_code_key DO UPDATE SET course_code = EXCLUDED.course_code RETURNING id) INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, status, target_course_id)
                 VALUES ($1, $2, '[]', $3, $4, 'pending', COALESCE((($3)::jsonb->0->>'course_id')::int, (SELECT id FROM fixture_course))) RETURNING id`,
                [student.id, programmeId, JSON.stringify([{ course_code: `CG${n}`, course_name: `Grade course ${n}` }]), `CG${n}${stamp}`.slice(0, 20)]
            )).rows[0].id;
            const decide = (id, json) => call('PUT', `applications/${id}/status`, { token: TM, json });
            const step = (id, json, token = TC) => call('PUT', `committee/applications/${id}/decision`, { token, json });

            const b1 = await app(1);
            await expect('The reviewer approves with 4', decide(b1, { status: 'approved', final_grade: 4, note: 'Reviewer reason' }), 200);
            await expect('Change the grade without a grade', step(b1, { action: 'change_grade' }), 400, 'GRADE_REQUIRED');
            await expect("Change the grade to the reviewer's grade", step(b1, { action: 'change_grade', final_grade: 4 }), 400, 'GRADE_UNCHANGED');
            await expect('Change the grade to 9', step(b1, { action: 'change_grade', final_grade: 9 }), 400, 'INVALID_FINAL_GRADE');
            await expect('Change the grade to 3, no note', step(b1, { action: 'change_grade', final_grade: 3 }), 200);
            const row = (await pool.query('SELECT status, final_grade, reviewer_grade, committee_grade, committee_state FROM applications WHERE id = $1', [b1])).rows[0];
            report(row.status === 'approved' && row.final_grade === 3 && row.reviewer_grade === 4 && row.committee_grade === 3 && row.committee_state === 'changed',
                'Still approved, final grade 3, the reviewer\'s 4 kept, counted as changed', JSON.stringify(row));
            await expect('Change the grade again', step(b1, { action: 'change_grade', final_grade: 2 }), 409, 'ALREADY_DECIDED');
            const seen = (await call('GET', 'applications/mine', { token: TS })).body?.applications?.find((a) => a.id === b1);
            report(seen?.status === 'approved' && seen.final_grade === 3 && seen.decision_rationale === 'Reviewer reason' && !('reviewer_grade' in (seen || {})),
                'The student sees only the final result: approved, 3, with the reviewer\'s reason', JSON.stringify(seen && { s: seen.status, g: seen.final_grade }));

            const b2 = await app(2);
            await decide(b2, { status: 'rejected', note: 'Different content' });
            await expect('Change the grade of a rejection', step(b2, { action: 'change_grade', final_grade: 3 }), 400, 'NOT_APPROVED');
            const b3 = await app(3);
            await decide(b3, { status: 'approved', final_grade: 4 });
            await expect('The admin, as committee, changes the grade to 5', call('PUT', `admin/applications/${b3}/committee`, { token: S, json: { action: 'change_grade', final_grade: 5 } }), 200);
            report((await pool.query('SELECT committee_by_role, final_grade FROM applications WHERE id = $1', [b3])).rows[0].committee_by_role === 'admin', 'Recorded as the admin');

            // The student's own PDF
            const pdfOf = (id, token) => fetch(`${API}/applications/mine/${id}/pdf`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
            const own = await pdfOf(b1, TS);
            const ownBody = Buffer.from(await own.arrayBuffer());
            report(own.status === 200 && own.headers.get('content-type') === 'application/pdf' && ownBody.subarray(0, 4).toString() === '%PDF'
                && (own.headers.get('content-disposition') || '').includes(`application-${b1}.pdf`), 'The student downloads their own application as application-<id>.pdf', `${own.status}`);
            report((await pdfOf(b1, A)).status === 404, "Another student: 404, the same as an id that doesn't exist");
            report((await pdfOf(999999999, TS)).status === 404, 'An id that does not exist: 404');
            report((await pdfOf('abc', TS)).status === 404, 'An id that is not a number: 404');
            report((await pdfOf(b1, TM)).status === 403, 'A reviewer on the student route: 403');
            report((await pdfOf(b1, S)).status === 403, 'The admin on the student route: 403');
            report((await pdfOf(b1, null)).status === 401, 'No token: 401');
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary grade programme (${removed}) with its people and applications)`);
        }
    }

    section('4ae. Each application points to its course (DB cleanup 1, migration 028): delete refused, hide allowed, analytics by the course');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}T${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Kurzus mutató', 'Course pointer', 'Kurszeiger') RETURNING id", [code]
            )).rows[0].id;
            const semesterId = (await pool.query(INSERT_SEMESTER_SQL, [`Security check pointer ${stamp}`, '2095-02-01', '2095-03-01', '2095-06-30', 'setup'])).rows[0].id;
            tempSemesterIds.push(semesterId);
            const course = async (courseCode) => (await pool.query(
                "INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($1, $2, $3, 'Pointer course', 4, 'active') RETURNING id",
                [programmeId, semesterId, courseCode]
            )).rows[0].id;
            const used = await course('PT1');
            const unused = await course('PT2');
            const student = (await pool.query(
                `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
                 VALUES ('Pointer Student', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id`,
                [`tc-student-${stamp.toLowerCase()}${TEST_DOMAIN}`, `P${stamp.slice(-5)}`.padEnd(6, 'P').slice(0, 6), programmeId]
            )).rows[0];
            const appId = (await pool.query(
                `INSERT INTO applications (student_id, programme_id, institutions, target_courses, target_course_code, target_course_id, status, semester_id)
                 VALUES ($1, $2, '[]', $3, 'PT1', $4, 'pending', $5) RETURNING id`,
                [student.id, programmeId, JSON.stringify([{ course_id: used, course_code: 'PT1', course_name: 'Pointer course', credits: 4 }]), used, semesterId]
            )).rows[0].id;
            const TS = tokenFor({ id: student.id, role: 'student' });

            const catalogue = (await call('GET', `admin/catalogue?semester_id=${semesterId}`, { token: S })).body?.courses || [];
            const usedRow = catalogue.find((c) => c.id === used);
            report(usedRow?.applications === 1 && usedRow.canDelete === false && usedRow.blockedBy.includes('HAS_APPLICATIONS'),
                'The Programmes & Courses page counts the application through its course and refuses Delete', JSON.stringify(usedRow && { n: usedRow.applications, d: usedRow.canDelete }));
            const refusedDelete = await call('DELETE', `admin/courses/${used}`, { token: S });
            report(refusedDelete.status === 409 && refusedDelete.code === 'DELETE_IN_USE' && (refusedDelete.body?.blockedBy || []).includes('HAS_APPLICATIONS'),
                'Delete a course an application points to', `${refusedDelete.status} ${refusedDelete.code}`);
            let dbRefused = false;
            try { await pool.query('DELETE FROM courses WHERE id = $1', [used]); } catch (err) { dbRefused = err.constraint === 'applications_target_course_id_fkey'; }
            report(dbRefused, 'The database itself refuses to delete it (not only the route)');
            await pool.query("UPDATE applications SET status = 'withdrawn' WHERE id = $1", [appId]);
            await expect('…also once the application is withdrawn (it stays in the history)', call('DELETE', `admin/courses/${used}`, { token: S }), 409, 'DELETE_IN_USE');
            await pool.query("UPDATE applications SET status = 'pending' WHERE id = $1", [appId]);
            await expect('Delete an unused course', call('DELETE', `admin/courses/${unused}`, { token: S }), 200);
            await expect('Delete the programme while a course is in use', call('DELETE', `admin/programmes/${programmeId}?semester_id=${semesterId}`, { token: S }), 409, 'DELETE_IN_USE');

            await expect('Hide a course an application points to', call('PUT', `admin/courses/${used}/status`, { token: S, json: { status: 'hidden' } }), 200);
            const mine = (await call('GET', 'applications/mine', { token: TS })).body?.applications?.find((a) => a.id === appId);
            report(mine?.course_no_longer_offered === true && mine.target_courses?.[0]?.course_name === 'Pointer course' && !('pte_course_names' in (mine || {})),
                'The student: "no longer offered" from the course itself, the saved name kept, no pte_course_names', JSON.stringify(mine && { off: mine.course_no_longer_offered }));
            await pool.query("UPDATE courses SET status = 'active', course_name = 'Pointer course, renamed' WHERE id = $1", [used]);

            // A semester in setup has no analytics page yet: the numbers are read the way the page reads them
            const { semesterAnalytics } = require('../utils/analytics');
            const top = ((await semesterAnalytics(pool, semesterId)).topCourses || []).find((c) => c.courseCode === 'PT1');
            report(top?.applications === 1 && top.courseName === 'Pointer course, renamed', 'Analytics count the application under its course', JSON.stringify(top));
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary pointer programme (${removed}))`);
        }
    }

    section('4af. Programmes are never deleted along with their links (DB cleanup 2, migration 029)');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        let seq = 0;
        try {
            const programme = async () => {
                seq += 1;
                return (await pool.query(
                    "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Törlés', 'Delete check', 'Löschen') RETURNING id",
                    [`${SHARING_PROGRAMME_PREFIX}D${stamp}${seq}`.slice(0, 20)]
                )).rows[0].id;
            };
            const reviewer = (await pool.query(
                "INSERT INTO users (name, email, password, role, is_verified) VALUES ('Delete Check', $1, 'not-a-password-hash', 'reviewer', true) RETURNING id",
                [`${STAFF_TEST_PREFIX}pd-${stamp.toLowerCase()}${TEST_DOMAIN}`]
            )).rows[0];
            const deleteRoute = (id) => call('DELETE', `admin/programmes/${id}`, { token: S });
            const sqlRefusal = async (id) => {
                try { await pool.query('DELETE FROM programmes WHERE id = $1', [id]); return 'deleted'; } catch (err) { return err.constraint; }
            };
            const exists = async (id) => (await pool.query('SELECT 1 FROM programmes WHERE id = $1', [id])).rows.length > 0;

            const current = await programme();
            await pool.query("INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, 'extra', false)", [reviewer.id, current]);
            const ended = await programme();
            await pool.query("INSERT INTO staff_programmes (user_id, programme_id, role, can_assist, ended_at) VALUES ($1, $2, 'extra', false, now())", [reviewer.id, ended]);
            const invited = await programme();
            const inviteId = (await pool.query(
                "INSERT INTO staff_invites (email, role, token_hash, expires_at) VALUES ($1, 'reviewer', $2, now() + interval '1 day') RETURNING id",
                [`${STAFF_TEST_PREFIX}pd-invite-${stamp.toLowerCase()}${TEST_DOMAIN}`, `pd${stamp}`.toLowerCase().padEnd(64, '0').slice(0, 64)]
            )).rows[0].id;
            await pool.query("INSERT INTO staff_invite_programmes (invite_id, programme_id, role) VALUES ($1, $2, 'extra')", [inviteId, invited]);

            for (const [name, id, reason, constraint] of [
                ['a current staff link', current, 'HAS_PEOPLE', 'staff_programmes_programme_id_fkey'],
                ['an ended staff link', ended, 'HAS_PEOPLE', 'staff_programmes_programme_id_fkey'],
                ['an invite line', invited, 'HAS_RECORDS', 'staff_invite_programmes_programme_id_fkey'],
            ]) {
                const r = await deleteRoute(id);
                report(r.status === 409 && r.code === 'DELETE_IN_USE' && (r.body?.blockedBy || []).includes(reason), `Delete a programme with ${name}: 409 with its reason`, `${r.status} ${r.code} ${JSON.stringify(r.body?.blockedBy)}`);
                report(await sqlRefusal(id) === constraint, `…and the database refuses it directly in SQL (${constraint})`);
                report(await exists(id), '…the programme and its link are still there');
            }

            const unused = await programme();
            await pool.query('INSERT INTO programme_aliases (programme_id, alias_code) VALUES ($1, $2)', [unused, `${SHARING_PROGRAMME_PREFIX}DA${stamp}`.slice(0, 20)]);
            report(await sqlRefusal(unused) === 'programme_aliases_programme_id_fkey', 'Directly in SQL, even its other code keeps a programme (nothing goes along with it)');
            await expect('Delete an unused programme with another code', deleteRoute(unused), 200);
            report(!(await exists(unused)) && (await pool.query('SELECT count(*)::int AS n FROM programme_aliases WHERE programme_id = $1', [unused])).rows[0].n === 0,
                'The programme and its other code are gone');
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary delete-check programmes (${removed}))`);
        }
    }

    section('4ag. Courses without universities (DB cleanup 3, migration 030): one course code per programme and semester');
    {
        const gone = (await pool.query(
            `SELECT to_regclass('public.universities') IS NULL
                AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'courses' AND column_name = 'university_id') AS gone`
        )).rows[0].gone;
        report(gone, 'The universities table and courses.university_id are gone', gone ? '' : 'run "npm run migrate" in backend/');
        const stamp = Date.now().toString(36).toUpperCase();
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Kurzuskód', 'Course code', 'Kurscode') RETURNING id", [`${SHARING_PROGRAMME_PREFIX}U${stamp}`.slice(0, 20)]
            )).rows[0].id;
            const add = () => pool.query(
                "INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($1, NULL, 'UC1', 'Twice', 3, 'hidden')", [programmeId]
            );
            await add();
            let refused = null;
            try { await add(); } catch (err) { refused = err.constraint; }
            report(refused === 'courses_programme_semester_code_key', 'A second course with the same code in a programme and semester is refused by the database', refused || 'saved');
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary course-code programme (${removed}))`);
        }
    }

    section('4ah. Daily summary switches (migration 031): own settings only, the ones that apply, never while acting');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}E${stamp}`.slice(0, 20);
        try {
            const programmeId = (await pool.query(
                "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Értesítés', 'Email settings', 'E-Mail') RETURNING id", [code]
            )).rows[0].id;
            const person = async (key, role, links) => {
                const user = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-password-hash', $3, true) RETURNING id, role",
                    [`Email ${key}`, `${STAFF_TEST_PREFIX}em-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`, role]
                )).rows[0];
                for (const linkRole of links) {
                    await pool.query('INSERT INTO staff_programmes (user_id, programme_id, role, can_assist) VALUES ($1, $2, $3, false)', [user.id, programmeId, linkRole]);
                }
                return user;
            };
            const reviewerOnly = await person('reviewer', 'reviewer', ['main']);
            const both = await person('both', 'reviewer', ['extra', 'committee']);
            const member = await person('member', 'committee', ['committee']);
            const [TR, TB, TM] = [tokenFor(reviewerOnly), tokenFor(both), tokenFor(member)];
            const get = (token) => call('GET', 'me/email-settings', { token });
            const put = (token, json) => call('PUT', 'me/email-settings', { token, json });

            await expect('Email settings without a token', get(null), 401, 'NO_TOKEN');
            report(JSON.stringify((await get(TR)).body?.settings) === '{"reviewerSummary":true}', 'A reviewer: only the reviewer summary, on');
            report(JSON.stringify((await get(TB)).body?.settings) === '{"reviewerSummary":true,"committeeSummary":true}', 'A reviewer on a committee: both, on');
            report(JSON.stringify((await get(TM)).body?.settings) === '{"committeeSummary":true}', 'A committee member: only the committee summary, on');
            report(JSON.stringify((await get(A)).body?.settings) === '{}', 'A student: none');
            report(JSON.stringify((await get(S)).body?.settings) === '{}', 'An admin: none (their alerts always come)');

            const off = await put(TB, { committeeSummary: false });
            report(off.status === 200 && off.body?.settings?.committeeSummary === false && off.body.settings.reviewerSummary === true, 'Switch one side off: only that one changes', `${off.status}`);
            report((await pool.query('SELECT committee_summary_email FROM users WHERE id = $1', [both.id])).rows[0].committee_summary_email === false, '…saved for that person');
            report((await pool.query('SELECT committee_summary_email FROM users WHERE id = $1', [member.id])).rows[0].committee_summary_email === true, '…nobody else changed');
            await expect('Back on', put(TB, { committeeSummary: true }), 200);
            await expect('A reviewer switches the committee summary (not theirs)', put(TR, { committeeSummary: false }), 400, 'EMAIL_SETTING_NOT_YOURS');
            await expect('A student switches anything', put(A, { reviewerSummary: false }), 400, 'EMAIL_SETTING_NOT_YOURS');
            await expect('A switch as text', put(TR, { reviewerSummary: 'false' }), 400, 'INVALID_EMAIL_SETTINGS');
            await expect('An unknown switch (reminders have none)', put(TR, { deadlineReminders: false }), 400, 'INVALID_EMAIL_SETTINGS');
            await expect('An empty change', put(TR, {}), 400, 'INVALID_EMAIL_SETTINGS');
            await expect('Someone else\'s id in the body is not a switch', put(TR, { userId: member.id, reviewerSummary: false }), 400, 'INVALID_EMAIL_SETTINGS');

            const acting = await actingTokenFor(S, both);
            if (!acting) {
                report(false, 'The admin starts acting as the reviewer on a committee', 'no acting token');
            } else {
                report(JSON.stringify((await get(acting)).body?.settings) === '{"reviewerSummary":true,"committeeSummary":true}', 'Acting: their settings can be seen');
                await expect('Acting: changing them is refused', put(acting, { reviewerSummary: false }), 403, 'NOT_WHILE_ACTING');
                report((await pool.query('SELECT reviewer_summary_email FROM users WHERE id = $1', [both.id])).rows[0].reviewer_summary_email === true, '…nothing changed');
                await call('POST', 'acting/exit', { token: acting });
            }
        } finally {
            const removed = await removeSharingProgramme();
            console.log(`(removed the temporary email-settings programme (${removed}) and its people)`);
        }
    }

    section('4ai. The student roster (user management Group 1): import, by hand, the Students search, requests for access; superadmin only');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const code = `${SHARING_PROGRAMME_PREFIX}R${stamp}`.slice(0, 20);
        const unknown = `ZQK${stamp}`.slice(0, 20);
        const nep = (n) => `R${stamp.slice(-3)}${String(n).padStart(2, '0')}`;
        const mail = (key) => `roster-${key}-${stamp.toLowerCase()}${TEST_DOMAIN}`;
        const semesterId = (await pool.query(`SELECT ${SEMESTER_NOW} AS id`)).rows[0].id;

        const routes = [['POST', 'admin/roster/students'], ['DELETE', 'admin/roster/1'], ['POST', 'admin/roster/1/leave'], ['POST', 'admin/roster/1/return'],
            ['GET', 'admin/access-requests'], ['POST', 'admin/access-requests/1/approve'], ['POST', 'admin/access-requests/1/reject']];
        for (const [method, path] of routes) {
            await expect(`No token: ${method} /api/${path}`, call(method, path), 401, 'NO_TOKEN');
            await expect(`Student: ${method} /api/${path}`, call(method, path, { token: A, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
            await expect(`Reviewer: ${method} /api/${path}`, call(method, path, { token: R, json: method === 'GET' ? undefined : {} }), 403, 'FORBIDDEN_ROLE');
        }
        await expect('No token: roster preview', callForm('admin/roster/preview', {}), 401, 'NO_TOKEN');
        await expect('Reviewer: roster preview', callForm('admin/roster/preview', { token: R, file: 'x' }), 403, 'FORBIDDEN_ROLE');
        await expect('Student: roster import', callForm('admin/roster/import', { token: A, file: 'x' }), 403, 'FORBIDDEN_ROLE');

        // With or without a semester (migration 036): the import stamps the rows with the current
        // semester if there is one (information only); who may apply is decided by left_at
        {
            try {
                const programmeId = (await pool.query(
                    "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Névsor', 'Roster', 'Liste') RETURNING id", [code]
                )).rows[0].id;
                const csv = (rows) => ['neptun_code;name;email;programme_code', ...rows.map((r) => r.join(';'))].join('\n');
                const preview = (file, answers = null, fileName = 'list.csv', mode = 'add') => callForm('admin/roster/preview', {
                    token: S, fields: { mode, ...(answers ? { answers: JSON.stringify(answers) } : {}) }, file, fileName,
                });
                const importFile = (file, hash, answers = null, fileName = 'list.csv', mode = 'add', leavers = null) => callForm('admin/roster/import', {
                    token: S, fields: { mode, hash, ...(answers ? { answers: JSON.stringify(answers) } : {}), ...(leavers !== null ? { leavers: typeof leavers === 'string' ? leavers : JSON.stringify(leavers) } : {}) }, file, fileName,
                });

                // The file and the mode
                await expect('Preview without a file', callForm('admin/roster/preview', { token: S, fields: { mode: 'add' } }), 400, 'NO_FILE');
                await expect('Preview without a mode', callForm('admin/roster/preview', { token: S, file: csv([]) }), 400, 'INVALID_MODE');
                await expect('Preview with an unknown mode', callForm('admin/roster/preview', { token: S, fields: { mode: 'replace' }, file: csv([]) }), 400, 'INVALID_MODE');
                await expect('Import without a mode', callForm('admin/roster/import', { token: S, fields: { hash: 'x' }, file: csv([]) }), 400, 'INVALID_MODE');
                const missing = await preview('neptun;name\nABC123;A');
                report(missing.status === 400 && missing.code === 'MISSING_COLUMNS' && (missing.body?.columns || []).includes('email'),
                    'A file without the email column is refused, the column named', `${missing.status} ${missing.code}`);
                await expect('Answers that are not JSON', callForm('admin/roster/preview', { token: S, fields: { mode: 'add', answers: 'nope' }, file: csv([]) }), 400, 'INVALID_ANSWER');
                await expect('The old .xls format', preview(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]), null, 'list.xls'), 400, 'XLS_NOT_SUPPORTED');

                // An unknown programme stops it; answered, the .xlsx preview is grouped by programme
                const rows = [[nep(1), 'Roster One', mail('one'), code], [nep(2), 'Roster Two', mail('two'), unknown]];
                const first = await preview(csv(rows));
                report(first.status === 200 && first.body.preview.ready === false && first.body.preview.programmes.find((g) => g.code === unknown)?.kind === 'unknown',
                    'An unknown programme stops the preview and asks', `${first.status} ${first.body?.preview?.ready}`);
                await expect('Import while a programme is unanswered', importFile(csv(rows), first.body?.preview?.hash), 409, 'PROGRAMME_DECISION_NEEDED');
                await expect('Import another file than the one previewed', importFile(csv(rows), 'not-the-hash'), 409, 'PREVIEW_MISMATCH');
                const answers = { [unknown]: { id: programmeId } };
                const workbook = new ExcelJS.Workbook();
                const sheet = workbook.addWorksheet('Hallgatók');
                sheet.addRow(['Neptun kód', 'Név', 'E-mail', 'Szak kód']);
                rows.forEach((r) => sheet.addRow(r));
                const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
                const ready = await preview(xlsx, answers, 'list.xlsx');
                const group = ready.body?.preview?.groups?.[0];
                report(ready.status === 200 && ready.body.preview.ready && ready.body.preview.format === 'xlsx' && group?.programme?.id === programmeId && group.newRows.length === 2,
                    'The .xlsx preview, grouped by programme: 2 new rows', `${ready.status} ${group?.newRows?.length}`);
                report(ready.status === 200 && !('plan' in ready.body.preview), 'The preview never carries the saving plan');
                const imported = await importFile(xlsx, ready.body?.preview?.hash, answers, 'list.xlsx');
                report(imported.status === 200 && imported.body.summary.added === 2 && imported.body.summary.aliasesSaved === 1,
                    'Import: 2 rows added, the unknown code saved as the programme\'s other code', `${imported.status} ${JSON.stringify(imported.body?.summary)}`);
                const saved = (await pool.query('SELECT last_seen_semester_id, left_at, source FROM student_roster WHERE programme_id = $1', [programmeId])).rows;
                report(saved.length === 2 && saved.every((r) => r.last_seen_semester_id === semesterId && r.left_at === null && r.source === 'import'),
                    'Both rows current, stamped with the current semester (or none without one)', JSON.stringify(saved));
                const again = await preview(xlsx, null, 'list.xlsx');
                report(again.body?.preview?.ready === true && again.body.preview.totals.seenAgain === 2 && again.body.preview.totals.added === 0,
                    'The same file again: only seen again; the code now matches by itself', JSON.stringify(again.body?.preview?.totals));

                // Neptun wins, through the route
                const account = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified, neptun_code) VALUES ('Roster One', $1, 'not-a-password-hash', 'student', true, $2) RETURNING id",
                    [mail('one'), nep(1)]
                )).rows[0];
                const moved = csv([[nep(1), 'Roster One Renamed', mail('one-new'), code]]);
                const movedPreview = await preview(moved);
                report(movedPreview.body?.preview?.accountChanges?.[0]?.userId === account.id, 'The preview shows the account whose email changes');
                const movedImport = await importFile(moved, movedPreview.body?.preview?.hash);
                const after = (await pool.query('SELECT name, email, is_verified FROM users WHERE id = $1', [account.id])).rows[0];
                report(movedImport.status === 200 && movedImport.body.summary.emailsChanged === 1 && after.email === mail('one-new') && after.name === 'Roster One Renamed' && after.is_verified === true,
                    'Neptun wins: the login email and name follow the file, still verified', `${movedImport.status} ${after.email}`);

                // Students who may have left (migration 036): listed by a full import, marked only when ticked
                const rowOf = async (n) => (await pool.query('SELECT id, left_at, left_by FROM student_roster WHERE neptun_code = $1 AND programme_id = $2', [nep(n), programmeId])).rows[0];
                const row2 = await rowOf(2);
                const currentStudents = async () => (await call('GET', 'admin/summary', { token: S })).body?.summary?.currentStudents;
                const currentBefore = await currentStudents();
                report(Number.isInteger(currentBefore) && currentBefore >= 2, 'The admin summary counts the current students', `${currentBefore}`);
                const onlyOne = csv([[nep(1), 'Roster One Renamed', mail('one-new'), code]]);
                const addPreview = await preview(onlyOne);
                report(addPreview.status === 200 && addPreview.body.preview.mode === 'add' && addPreview.body.preview.possibleLeavers.length === 0 && addPreview.body.preview.notCompared === null,
                    'Mode add: nobody is listed as possibly left', `${addPreview.status} ${JSON.stringify(addPreview.body?.preview?.possibleLeavers)}`);
                const fullPreview = await preview(onlyOne, null, 'list.csv', 'full');
                const listed = fullPreview.body?.preview?.possibleLeavers || [];
                report(fullPreview.status === 200 && listed.length === 1 && listed[0].id === row2?.id && listed[0].neptun_code === nep(2) && listed[0].reason === 'missing'
                    && listed[0].programme?.id === programmeId && listed[0].openApplications === 0 && fullPreview.body.preview.totals.possibleLeavers === 1,
                    'Mode full: the student of the file\'s programme not in the file is listed as missing, once', JSON.stringify(listed));
                report(Array.isArray(fullPreview.body?.preview?.notCompared?.programmes) && !fullPreview.body.preview.notCompared.programmes.some((p) => p.id === programmeId),
                    'Mode full: the programmes not in the file are named as not compared, the file\'s own is not among them');
                const fullHash = fullPreview.body?.preview?.hash;
                await expect('Leavers that are not a list of ids', importFile(onlyOne, fullHash, null, 'list.csv', 'full', 'nope'), 400, 'INVALID_LEAVERS');
                const row1 = await rowOf(1);
                await expect('Ticking a row that is not on the list of possible leavers', importFile(onlyOne, fullHash, null, 'list.csv', 'full', [row1.id]), 409, 'PREVIEW_CHANGED');
                report((await rowOf(1)).left_at === null && (await rowOf(2)).left_at === null, 'Refused: nobody is marked as left');
                const unticked = await importFile(onlyOne, fullHash, null, 'list.csv', 'full', []);
                report(unticked.status === 200 && unticked.body.summary.left === 0 && (await rowOf(2)).left_at === null,
                    'Mode full, nothing ticked: the missing student stays current', `${unticked.status} ${JSON.stringify(unticked.body?.summary)}`);
                const ticked = await importFile(onlyOne, fullHash, null, 'list.csv', 'full', [row2.id]);
                const row2left = await rowOf(2);
                report(ticked.status === 200 && ticked.body.summary.left === 1 && row2left.left_at !== null && row2left.left_by === d.admin.id && (await rowOf(1)).left_at === null,
                    'Mode full, the row ticked: only it is marked as left, by the admin', `${ticked.status} ${JSON.stringify(ticked.body?.summary)}`);
                report(await currentStudents() === currentBefore - 1, 'The summary counts one current student less');
                const backFile = csv([rows[1]]);
                const backPreview = await preview(backFile);
                report(backPreview.body?.preview?.totals?.returned === 1, 'The preview counts the student who left as returned', JSON.stringify(backPreview.body?.preview?.totals));
                const back = await importFile(backFile, backPreview.body?.preview?.hash);
                const row2back = await rowOf(2);
                report(back.status === 200 && back.body.summary.returned === 1 && row2back.left_at === null && row2back.left_by === null && await currentStudents() === currentBefore,
                    'Imported again: the student is current again, counted as returned', `${back.status} ${JSON.stringify(back.body?.summary)}`);

                // By hand
                const byHand = (json) => call('POST', 'admin/roster/students', { token: S, json });
                const walkIn = { neptun_code: nep(3).toLowerCase(), name: 'Walk In', email: mail('walkin').toUpperCase(), programme_id: programmeId };
                await expect('By hand: a new student', byHand(walkIn), 201);
                const twice = await byHand(walkIn);
                report(twice.status === 200 && twice.body.outcome === 'seen_again', 'By hand again: only seen again', `${twice.status} ${twice.body?.outcome}`);
                await expect('By hand: another email than the student already has', byHand({ ...walkIn, email: mail('walkin-other') }), 409, 'EMAIL_DIFFERS_FROM_EXISTING');
                await expect("By hand: another account's email", byHand({ ...walkIn, neptun_code: nep(4), email: mail('one-new') }), 409, 'EMAIL_TAKEN_BY_ACCOUNT');
                await expect('By hand: a domain not on the list', byHand({ ...walkIn, neptun_code: nep(4), email: `x-${stamp.toLowerCase()}@not-listed.invalid` }), 400, 'EMAIL_DOMAIN_NOT_ALLOWED');
                await expect('By hand: a bad Neptun code', byHand({ ...walkIn, neptun_code: 'AB' }), 400, 'INVALID_NEPTUN');
                await expect('By hand: an unknown programme', byHand({ ...walkIn, programme_id: 999999999 }), 404, 'PROGRAMME_NOT_FOUND');
                await expect('By hand: nothing sent', call('POST', 'admin/roster/students', { token: S }), 400, 'MISSING_VALUE');

                // The Students search: also students only on the roster; editing their rows
                const search = await call('GET', `admin/students?q=${nep(3).toLowerCase()}`, { token: S });
                const walk = (search.body?.students || []).find((st) => st.neptun_code === nep(3));
                const row = walk?.programmes?.[0];
                report(search.status === 200 && walk?.registered === false && walk.user_id === null && row?.id === programmeId && row.current === true && row.left_at === null
                    && (search.body.currentSemester?.id ?? null) === semesterId,
                    'The Students search finds a student only on the roster, with the programme current', `${search.status} ${walk?.registered} ${row?.current}`);
                const hit = ((await call('GET', `admin/students?q=${nep(1)}`, { token: S })).body?.students || []).find((st) => st.neptun_code === nep(1));
                report(hit?.registered === true && hit.user_id === account.id && hit.email === mail('one-new'), 'A registered student is found with their account');
                const left = await call('POST', `admin/roster/${row?.roster_id}/leave`, { token: S });
                const leftRow = (await pool.query('SELECT left_at, left_by FROM student_roster WHERE id = $1', [row?.roster_id])).rows[0];
                report(left.status === 200 && !!left.body.left_at && leftRow?.left_at !== null && leftRow.left_by === d.admin.id, 'Mark a row as left: saved, by the admin', `${left.status}`);
                await expect('Mark it as left again', call('POST', `admin/roster/${row?.roster_id}/leave`, { token: S }), 409, 'ALREADY_LEFT');
                const leftSearch = ((await call('GET', `admin/students?q=${nep(3).toLowerCase()}`, { token: S })).body?.students || []).find((st) => st.neptun_code === nep(3));
                report(leftSearch?.programmes?.[0]?.current === false && !!leftSearch.programmes[0].left_at, 'The Students search shows the row as left');
                const returned = await call('POST', `admin/roster/${row?.roster_id}/return`, { token: S });
                report(returned.status === 200 && returned.body.left_at === null
                    && (await pool.query('SELECT left_at, left_by FROM student_roster WHERE id = $1', [row?.roster_id])).rows[0]?.left_at === null, 'Mark it as back: current again', `${returned.status}`);
                await expect('Mark a current row as back', call('POST', `admin/roster/${row?.roster_id}/return`, { token: S }), 409, 'NOT_LEFT');
                await expect('Mark a row that does not exist as left', call('POST', 'admin/roster/999999999/leave', { token: S }), 404, 'ROSTER_ROW_NOT_FOUND');
                await expect('Mark a row with id "abc" as back', call('POST', 'admin/roster/abc/return', { token: S }), 400, 'INVALID_ID');
                await expect('The old unstamp route is gone', call('POST', `admin/roster/${row?.roster_id}/unstamp`, { token: S }), 404);
                await expect('Remove the row', call('DELETE', `admin/roster/${row?.roster_id}`, { token: S }), 200);
                await expect('Remove it again', call('DELETE', `admin/roster/${row?.roster_id}`, { token: S }), 404, 'ROSTER_ROW_NOT_FOUND');
                await expect('Remove a row with id "abc"', call('DELETE', 'admin/roster/abc', { token: S }), 400, 'INVALID_ID');
                const ownRow = (await pool.query('SELECT id FROM student_roster WHERE neptun_code = $1', [nep(1)])).rows[0];
                await expect("Remove a registered student's row", call('DELETE', `admin/roster/${ownRow?.id}`, { token: S }), 200);
                report((await pool.query('SELECT count(*)::int AS n FROM users WHERE id = $1 AND deactivated_at IS NULL', [account.id])).rows[0].n === 1,
                    'Removing roster rows never touches the account');

                // Requests for access (sent while logged out: the public form comes with registration)
                const openCount = async () => (await call('GET', 'admin/summary', { token: S })).body?.summary?.accessRequests;
                const before = await openCount();
                const request = async (key, neptunCode) => (await pool.query(
                    `INSERT INTO access_requests (neptun_code, name, email, programme_id, message, language)
                     VALUES ($1, $2, $3, $4, 'Please add me', 'en') RETURNING id`,
                    [neptunCode, `Request ${key}`, mail(`req-${key}`), programmeId]
                )).rows[0].id;
                const r1 = await request('one', nep(5));
                const r2 = await request('two', nep(6));
                const r3 = await request('three', nep(2)); // nep(2) is on the list with another email
                report(await openCount() === before + 3, 'The admin summary counts the open requests (the Students badge)', `${before} -> ${await openCount()}`);
                const queue = await call('GET', 'admin/access-requests', { token: S });
                report(queue.status === 200 && [r1, r2, r3].every((id) => queue.body.requests.some((r) => r.id === id)), 'The queue lists the open requests');
                report((queue.body?.requests || []).find((r) => r.id === r3)?.neptun_on_roster === true, 'The queue says when the Neptun code is on the list already');
                await expect('The queue with an unknown status', call('GET', 'admin/access-requests?status=maybe', { token: S }), 400, 'INVALID_STATUS');

                const approved = await call('POST', `admin/access-requests/${r1}/approve`, { token: S });
                const r1row = (await pool.query('SELECT source, last_seen_semester_id, left_at FROM student_roster WHERE neptun_code = $1', [nep(5)])).rows[0];
                const r1req = (await pool.query('SELECT status, decided_by, decided_at FROM access_requests WHERE id = $1', [r1])).rows[0];
                report(approved.status === 200 && r1row?.source === 'request' && r1row.left_at === null && r1row.last_seen_semester_id === semesterId && r1req.status === 'approved' && r1req.decided_by === d.admin.id && !!r1req.decided_at,
                    'Approve: a current row on the list (stamped with the current semester, if any); the request recorded as approved, by whom and when', `${approved.status} ${r1req?.status}`);
                await expect('Approve it again', call('POST', `admin/access-requests/${r1}/approve`, { token: S }), 409, 'REQUEST_ALREADY_DECIDED');
                await expect('Reject an approved request', call('POST', `admin/access-requests/${r1}/reject`, { token: S, json: { reason: 'No' } }), 409, 'REQUEST_ALREADY_DECIDED');
                await expect('Reject without a reason', call('POST', `admin/access-requests/${r2}/reject`, { token: S, json: { reason: '   ' } }), 400, 'REASON_REQUIRED');
                await expect('Reject with a reason that is too long', call('POST', `admin/access-requests/${r2}/reject`, { token: S, json: { reason: 'x'.repeat(301) } }), 400, 'REASON_TOO_LONG');
                await expect('Reject with a reason', call('POST', `admin/access-requests/${r2}/reject`, { token: S, json: { reason: ' Not a PTE student ' } }), 200);
                const r2req = (await pool.query('SELECT status, reject_reason FROM access_requests WHERE id = $1', [r2])).rows[0];
                report(r2req.status === 'rejected' && r2req.reject_reason === 'Not a PTE student', 'The rejection is saved with its reason');
                report((await pool.query('SELECT count(*)::int AS n FROM student_roster WHERE neptun_code = $1', [nep(6)])).rows[0].n === 0, 'A rejected request adds nobody to the list');
                await expect("Approve a request whose student already has another email", call('POST', `admin/access-requests/${r3}/approve`, { token: S }), 409, 'EMAIL_DIFFERS_FROM_EXISTING');
                report((await pool.query('SELECT status FROM access_requests WHERE id = $1', [r3])).rows[0].status === 'open', 'Refused: the request stays open');
                const rejected = await call('GET', 'admin/access-requests?status=rejected', { token: S });
                report((rejected.body?.requests || []).some((r) => r.id === r2 && r.reject_reason === 'Not a PTE student'), 'The rejected list shows the reason');
                await expect('Approve a request that does not exist', call('POST', 'admin/access-requests/999999999/approve', { token: S }), 404, 'REQUEST_NOT_FOUND');

                // While acting as a student, the admin's session is the student's: no roster routes
                const acting = await actingTokenFor(S, { id: account.id });
                await expect('The admin acting as a student cannot use the roster routes', call('GET', 'admin/access-requests', { token: acting }), 403, 'FORBIDDEN_ROLE');
                await call('POST', 'acting/exit', { token: acting });
            } finally {
                await removeTestStudents(); // the test account, roster rows and requests (by their test addresses)
                const removed = await removeSharingProgramme();
                console.log(`(removed the temporary roster programme (${removed}), its roster rows and requests)`);
            }
        }
    }

    section('4aj. Who may apply for what (user management Group 1): only programmes with a current roster row (migration 036), chosen by the student, checked on the server');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const semesterId = (await pool.query(`SELECT ${SEMESTER_NOW} AS id`)).rows[0].id;
        const open = canSubmitNow(await call('GET', 'settings/status', { token: A }));
        if (!semesterId || !open) {
            skip('Who may apply for what', 'needs an open application period');
        } else {
            let student = null;
            try {
                const programme = async (letter) => {
                    const id = (await pool.query(
                        "INSERT INTO programmes (code, name_hu, name_en, name_de) VALUES ($1, 'Választás', 'Choice', 'Wahl') RETURNING id", [`${SHARING_PROGRAMME_PREFIX}${letter}${stamp}`.slice(0, 20)]
                    )).rows[0].id;
                    const course = (await pool.query(
                        "INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status) VALUES ($1, $2, $3, 'Choice course', 3, 'active') RETURNING id",
                        [id, semesterId, `CH${letter}${stamp}`.slice(0, 20)]
                    )).rows[0].id;
                    return { id, course };
                };
                const X = await programme('X');
                const Y = await programme('Y');
                const neptunCode = `C${stamp.slice(-5)}`;
                const email = `choice-${stamp.toLowerCase()}${TEST_DOMAIN}`;
                student = (await pool.query(
                    "INSERT INTO users (name, email, password, role, is_verified, neptun_code) VALUES ('Choice Student', $1, 'not-a-password-hash', 'student', true, $2) RETURNING id, role",
                    [email, neptunCode]
                )).rows[0];
                const T = tokenFor(student);
                const status = async () => (await call('GET', 'settings/status', { token: T })).body?.submission;
                const courses = async (programmeId) => call('GET', `pte-courses${programmeId ? `?programme_id=${programmeId}` : ''}`, { token: T });
                const courseIds = async (programmeId) => ((await courses(programmeId)).body?.courses || []).map((c) => c.id);
                // B's files: past the programme and course checks, the file check still refuses, so nothing is ever saved
                const form = (courseId, programmeId) => ({
                    ...(programmeId ? { programme_id: programmeId } : {}),
                    institutions: [{ name: 'Security Check University', country: 'AT', grading_file: d.fileOfB }],
                    fulfilled_courses: [{ institution: 0, course_name: 'Security check', course_code: 'SC-1', credits: 60, credit_system: 'ECTS', grade: 'A', file: d.fileOfB, syllabus_file: d.fileOfB }],
                    target_course_ids: [courseId],
                });
                const submit = (courseId, programmeId) => call('POST', 'applications', { token: T, json: form(courseId, programmeId) });
                const saveDraft = (data) => call('PUT', 'drafts/mine', { token: T, json: { version: 1, data } });
                // A roster row, current or marked as left (migration 036). Never stamped with this semester:
                // the stamp is information only, a row from an earlier semester's import stays current
                const roster = (programmeId, current) => pool.query(
                    `INSERT INTO student_roster (neptun_code, name, email, programme_id, last_seen_semester_id, source, left_at) VALUES ($1, 'Choice Student', $2, $3, NULL, 'manual', $4)
                     ON CONFLICT ON CONSTRAINT student_roster_neptun_programme_key DO UPDATE SET left_at = EXCLUDED.left_at`,
                    [neptunCode, email, programmeId, current ? null : new Date()]
                );

                // Not on the list: can log in and see their history, cannot start anything
                let s = await status();
                report(s?.state === 'not_on_roster' && s.canSubmit === false && s.programmes?.length === 0, 'Not on the list: the status says so, nothing to apply for', `${s?.state}`);
                await expect('Not on the list: submit', submit(X.course, X.id), 403, 'NOT_ON_ROSTER');
                await expect('Not on the list: save a draft', saveDraft({}), 403, 'NOT_ON_ROSTER');
                report((await courseIds()).length === 0, 'Not on the list: no courses offered');
                await expect('Not on the list: their applications can still be read', call('GET', 'applications/mine', { token: T }), 200);
                await roster(X.id, false);
                s = await status();
                const me = (await call('GET', 'me', { token: T })).body?.user;
                report(s?.state === 'not_on_roster' && me?.programmes?.length === 1 && me.programmes[0].canApply === false,
                    'On the list, but marked as left: cannot apply (the profile shows the programme, not open to apply)', `${s?.state} ${JSON.stringify(me?.programmes)}`);
                await expect('Marked as left: submit', submit(X.course, X.id), 403, 'NOT_ON_ROSTER');
                await expect('Marked as left: save a draft', saveDraft({ programme_id: X.id }), 403, 'NOT_ON_ROSTER');
                report((await courseIds(X.id)).length === 0, 'Marked as left: no courses offered');
                await expect('Marked as left: their applications can still be read', call('GET', 'applications/mine', { token: T }), 200);

                // One current programme on the list (from an earlier import, not stamped with this semester): it is the one, chosen or not
                await roster(X.id, true);
                s = await status();
                report(s?.canSubmit === true && s.programmes.map((p) => p.id).join() === String(X.id), 'Current on the list for one programme (whatever semester stamped it): it is offered');
                report((await courseIds()).join() === String(X.course), 'Its courses are offered without choosing');
                await expect('One programme, none chosen: passes the programme and course checks', submit(X.course), 403, 'FILES_NOT_OWNED');
                await expect("A course of another programme", submit(Y.course), 400, 'COURSE_NOT_IN_PROGRAMME');

                // Two programmes: the student chooses; only these two
                await roster(Y.id, true);
                s = await status();
                report(s?.programmes?.map((p) => p.id).sort().join() === [X.id, Y.id].sort().join(), 'Two programmes on the list: both offered');
                report((await courseIds()).length === 0 && (await courseIds(Y.id)).join() === String(Y.course), 'Courses only for the chosen programme');
                await expect('Courses of a programme they are not on the list for', courses(d.studentA.programme_id), 403, 'NOT_ELIGIBLE_FOR_PROGRAMME');
                await expect('Two programmes, none chosen', submit(Y.course), 400, 'PROGRAMME_REQUIRED');
                await expect('The second programme, its course: passes the programme and course checks', submit(Y.course, Y.id), 403, 'FILES_NOT_OWNED');
                await expect('The second programme with the first one\'s course', submit(X.course, Y.id), 400, 'COURSE_NOT_IN_PROGRAMME');
                await expect('A programme they are not on the list for', submit(X.course, d.studentA.programme_id), 403, 'NOT_ELIGIBLE_FOR_PROGRAMME');
                await expect('A draft for the second programme', saveDraft({ programme_id: Y.id }), 200);
                await expect('A draft with no programme chosen yet', saveDraft({}), 200);
                await expect('A draft for a programme they are not on the list for', saveDraft({ programme_id: d.studentA.programme_id }), 403, 'NOT_ELIGIBLE_FOR_PROGRAMME');

                // A hidden programme takes no new applications
                await pool.query("UPDATE programmes SET status = 'hidden' WHERE id = $1", [Y.id]);
                report((await status())?.programmes?.map((p) => p.id).join() === String(X.id), 'A hidden programme is no longer offered');
                await expect('Applying for the hidden one', submit(Y.course, Y.id), 403, 'NOT_ELIGIBLE_FOR_PROGRAMME');
                await pool.query("UPDATE programmes SET status = 'hidden' WHERE id = $1", [X.id]);
                s = await status();
                report(s?.state === 'programme_hidden' && s.canSubmit === false, 'Only hidden programmes on the list: the status says so');
                await expect('Only hidden programmes: submit', submit(X.course, X.id), 403, 'PROGRAMME_HIDDEN');
            } finally {
                if (student) await pool.query('DELETE FROM application_drafts WHERE student_id = $1', [student.id]);
                await removeTestStudents();
                const removed = await removeSharingProgramme();
                console.log(`(removed the temporary programmes of the choice check (${removed}), the student and their roster rows)`);
            }
        }
    }

    section('5. Allowed reads still work -> 200');
    await expect('Student A reads own applications', call('GET', 'applications/mine', { token: A }), 200);
    await expect('Student B opens own file', call('GET', `uploads/${fileB}`, { token: B }), 200);
    await expect('Reviewer reads the application list', call('GET', 'applications', { token: R }), 200);
    await expect("Reviewer opens a student's file", call('GET', `uploads/${fileB}`, { token: R }), 200);
    await expect('Superadmin reads the settings', call('GET', 'settings/status', { token: S }), 200);
    await expect('Superadmin reads the user list', call('GET', 'users', { token: S }), 200);

    section('6. Public routes work without a token');
    await expect('Login, unknown email', call('POST', 'login', { json: { email: UNKNOWN_EMAIL, password: 'wrong' } }), 401, 'INVALID_CREDENTIALS');
    await expect('Login, real email + wrong password (same answer)', call('POST', 'login', { json: { email: d.studentA.email, password: 'definitely-wrong-password' } }), 401, 'INVALID_CREDENTIALS');
    await expect('Register with empty fields', call('POST', 'register', { json: {} }), 400, 'MISSING_FIELDS');
    const programmes = await call('GET', 'programmes');
    report(programmes.status === 200 && Array.isArray(programmes.body?.programmes)
        && d.programmeCodes.every((code) => programmes.body.programmes.some((p) => p.code === code && p.name_en && p.name_hu && p.name_de)),
        'Programme list is public, with EN/HU/DE names', `${programmes.status}, ${programmes.body?.programmes?.length ?? 0} programmes`);
    const countries = await call('GET', 'countries');
    report(countries.status === 200 && Array.isArray(countries.body?.countries) && ['HU', 'AT', 'XK'].every((c) => countries.body.countries.includes(c))
        && countries.body.countries.every((c) => /^[A-Z]{2}$/.test(c)),
        'Country list is public, ISO codes only', `${countries.status}, ${countries.body?.countries?.length ?? 0} codes`);
    // The institution (config/institution.js): the frontend loads it before the first page, so it is
    // public; it gives the short name and the Hungarian article from .env and nothing else
    const institution = await call('GET', 'settings/institution');
    const named = institution.body?.institution;
    // The logo files are optional (INSTITUTION_LOGO_FILE, INSTITUTION_ICON_FILE): the answer only says
    // whether they are configured, never where they are
    const configured = { logo: Boolean((process.env.INSTITUTION_LOGO_FILE || '').trim()), icon: Boolean((process.env.INSTITUTION_ICON_FILE || '').trim()) };
    report(institution.status === 200 && institution.body?.success === true && named
        && Object.keys(institution.body).sort().join() === 'institution,success'
        && Object.keys(named).sort().join() === 'articleHu,hasIcon,hasLogo,shortName'
        && named.shortName === process.env.INSTITUTION_SHORT_NAME && named.articleHu === process.env.INSTITUTION_ARTICLE_HU
        && named.hasLogo === configured.logo && named.hasIcon === configured.icon,
        'Institution setting is public: only shortName, articleHu, hasLogo and hasIcon, as in .env', `${institution.status}, ${JSON.stringify(named)}`);
    await expect('Institution setting ignores a stale token', call('GET', 'settings/institution', { token: expiredToken(d.studentA) }), 200);
    // The logo and the icon: public, exactly the configured file with its type and the safety headers,
    // or 404 LOGO_NOT_CONFIGURED and nothing else; never a path, never another file
    for (const kind of ['logo', 'icon']) {
        const image = await call('GET', `settings/institution/${kind}`);
        const type = image.headers.get('content-type') || '';
        if (configured[kind]) {
            report(image.status === 200 && /^image\/(svg\+xml|png)$/.test(type)
                && image.headers.get('x-content-type-options') === 'nosniff'
                && /sandbox/.test(image.headers.get('content-security-policy') || '') && /default-src 'none'/.test(image.headers.get('content-security-policy') || '')
                && /^public, max-age=\d+$/.test(image.headers.get('cache-control') || ''),
                `The institution ${kind} is public: the file, its type, nosniff, a sandboxing policy and a cache header`, `${image.status} ${type}`);
        } else {
            report(image.status === 404 && image.code === 'LOGO_NOT_CONFIGURED' && Object.keys(image.body || {}).sort().join() === 'code,error',
                `No institution ${kind} configured: 404 LOGO_NOT_CONFIGURED, nothing else`, `${image.status} ${image.code}`);
        }
        const withToken = await call('GET', `settings/institution/${kind}`, { token: A });
        report(withToken.status === image.status, `The institution ${kind} answers the same with a token`, `${withToken.status}`);
        await expect(`The institution ${kind} refuses POST`, call('POST', `settings/institution/${kind}`, { json: {} }), 404);
        for (const tricky of [`settings/institution/${kind}/..%2F..%2F.env`, `settings/institution/${kind}/x.svg`, `settings/institution/${kind}.svg`, `settings/institution/%2e%2e/${kind}`]) {
            const res = await call('GET', tricky);
            report(res.status === 404 && !/^image\//.test(res.headers.get('content-type') || ''), `No file through ${tricky}`, `${res.status}`);
        }
        const leaks = JSON.stringify(image.body || '') + (image.status === 200 ? '' : JSON.stringify(image.headers.get('content-type')));
        report(!/branding|INSTITUTION_|\/Users\/|[A-Z]:\\/.test(leaks), `The institution ${kind} answer names no path or setting`);
    }
    // Student registrations below are all refused before anything is saved (no account, no email).
    // User management Group 1: only the Neptun code, email and password are read; the Neptun code
    // AND the email must be on the same roster row(s), and a refusal never says which one was wrong.
    const newStudent = (extra) => ({ email: `security-check-${Date.now()}${TEST_DOMAIN}`, password: 'x-Security-Check-1', ...extra });
    await expect('Register student without Neptun code', call('POST', 'register', { json: newStudent({}) }), 400, 'MISSING_FIELDS');
    await expect('Register student with a 5-character Neptun code', call('POST', 'register', { json: newStudent({ neptun_code: 'ABC12' }) }), 400, 'INVALID_NEPTUN');
    await expect('Register student with symbols in the Neptun code', call('POST', 'register', { json: newStudent({ neptun_code: 'AB-12C' }) }), 400, 'INVALID_NEPTUN');
    await expect('Register with an email that is not text', call('POST', 'register', { json: { neptun_code: 'ZZZ999', email: 123, password: 'x' } }), 400, 'MISSING_FIELDS');
    {
        const stamp = Date.now().toString(36).toUpperCase();
        const rosterNeptun = `Q${stamp.slice(-5)}`;
        const rosterEmail = `roster-reg-${stamp.toLowerCase()}${TEST_DOMAIN}`;
        const programmeId = (await pool.query('SELECT id FROM programmes WHERE code = $1', [d.programmeCodes[0]])).rows[0].id;
        await addToRoster(rosterNeptun, 'Roster Registration', rosterEmail, programmeId);
        const unknownCode = await call('POST', 'register', { json: newStudent({ neptun_code: 'ZZZ999', email: rosterEmail }) });
        const otherEmail = await call('POST', 'register', { json: newStudent({ neptun_code: rosterNeptun }) });
        report(unknownCode.status === 400 && unknownCode.code === 'ROSTER_NO_MATCH' && otherEmail.status === 400 && otherEmail.code === 'ROSTER_NO_MATCH'
            && unknownCode.body?.error === otherEmail.body?.error && !unknownCode.body?.field && !otherEmail.body?.field,
        'Not on the list: a wrong Neptun code and a wrong email get the same answer, naming no field', `${unknownCode.code} / ${otherEmail.code}`);
        report((await pool.query('SELECT count(*)::int AS n FROM users WHERE neptun_code = $1', [rosterNeptun])).rows[0].n === 0, 'Nothing was created for them');
        // A student who left (migration 036): the right Neptun code and email, the same answer as not on the list
        await pool.query('UPDATE student_roster SET left_at = now() WHERE neptun_code = $1', [rosterNeptun]);
        const leftStudent = await call('POST', 'register', { json: newStudent({ neptun_code: rosterNeptun, email: rosterEmail }) });
        report(leftStudent.status === 400 && leftStudent.code === 'ROSTER_NO_MATCH' && leftStudent.body?.error === unknownCode.body?.error && !leftStudent.body?.field
            && (await pool.query('SELECT count(*)::int AS n FROM users WHERE neptun_code = $1', [rosterNeptun])).rows[0].n === 0,
        'Marked as left: registering gets the same answer as not on the list, nothing created', `${leftStudent.status} ${leftStudent.code}`);
        if (d.studentA.neptun_code) {
            // Lower case and spaces must not get around the one-account rule
            const added = await pool.query(
                `INSERT INTO student_roster (neptun_code, name, email, programme_id, source) VALUES ($1, 'Student A', $2, $3, 'manual')
                 ON CONFLICT ON CONSTRAINT student_roster_neptun_programme_key DO NOTHING RETURNING id`,
                [d.studentA.neptun_code, d.studentA.email, programmeId]
            );
            const onList = (await pool.query('SELECT 1 FROM student_roster WHERE neptun_code = $1 AND email = $2', [d.studentA.neptun_code, d.studentA.email])).rows.length > 0;
            if (onList) {
                await expect('Register a Neptun code that already has an account', call('POST', 'register', { json: newStudent({ neptun_code: ` ${d.studentA.neptun_code.toLowerCase()} `, email: d.studentA.email.toUpperCase() }) }), 409, 'ALREADY_REGISTERED');
            } else {
                skip('Register a Neptun code that already has an account', "student A's Neptun code is on the list with another email");
            }
            if (added.rows[0]) await pool.query('DELETE FROM student_roster WHERE id = $1', [added.rows[0].id]);
        } else {
            skip('Register a Neptun code that already has an account', 'student A has no Neptun code');
        }

        // Request access (logged out): checked on the server, one open request per email and per Neptun code
        const ask = (json) => call('POST', 'access-requests', { json });
        const reqNeptun = `P${stamp.slice(-5)}`;
        const reqEmail = `request-${stamp.toLowerCase()}${TEST_DOMAIN}`;
        const good = { neptun_code: ` ${reqNeptun.toLowerCase()} `, name: '  Request   Person ', email: reqEmail.toUpperCase(), programme_code: d.programmeCodes[0], message: 'I started this semester', language: 'de' };
        await expect('Request access with nothing', ask({}), 400, 'MISSING_VALUE');
        await expect('Request access with a bad Neptun code', ask({ ...good, neptun_code: 'AB' }), 400, 'INVALID_NEPTUN');
        await expect('Request access without a name', ask({ ...good, name: '  ' }), 400, 'MISSING_VALUE');
        await expect('Request access with a bad email', ask({ ...good, email: 'nope' }), 400, 'INVALID_EMAIL');
        await expect('Request access from an unlisted domain', ask({ ...good, email: `x-${stamp.toLowerCase()}@unlisted.invalid` }), 400, 'EMAIL_DOMAIN_NOT_ALLOWED');
        await expect('Request access for an unknown programme', ask({ ...good, programme_code: 'NOPE' }), 400, 'INVALID_PROGRAMME');
        await expect('Request access with a message that is not text', ask({ ...good, message: 42 }), 400, 'INVALID_MESSAGE');
        await expect('Request access with a message that is too long', ask({ ...good, message: 'x'.repeat(1001) }), 400, 'MESSAGE_TOO_LONG');
        await expect('Request access', ask(good), 201);
        const saved = (await pool.query('SELECT id, neptun_code, name, email, status, language, message FROM access_requests WHERE email = $1', [reqEmail])).rows;
        report(saved.length === 1 && saved[0].neptun_code === reqNeptun && saved[0].name === 'Request Person' && saved[0].status === 'open' && saved[0].language === 'de' && saved[0].message === 'I started this semester',
            'The request is saved open, tidied (Neptun code upper case, email lower case), in its language', JSON.stringify(saved[0]));
        const sameEmail = await ask({ ...good, neptun_code: `O${stamp.slice(-5)}` });
        const sameNeptun = await ask({ ...good, email: `request-2-${stamp.toLowerCase()}${TEST_DOMAIN}` });
        report(sameEmail.status === 409 && sameEmail.code === 'REQUEST_ALREADY_OPEN' && sameEmail.body.field === 'email'
            && sameNeptun.status === 409 && sameNeptun.code === 'REQUEST_ALREADY_OPEN' && sameNeptun.body.field === 'neptun_code',
        'A second open request with the same email or Neptun code is refused', `${sameEmail.code} ${sameEmail.body?.field} / ${sameNeptun.code} ${sameNeptun.body?.field}`);
        await expect('The admin rejects it', call('POST', `admin/access-requests/${saved[0]?.id}/reject`, { token: S, json: { reason: 'Security check' } }), 200);
        await expect('Once decided, a new request is possible', ask(good), 201);
        await removeTestStudents(); // the roster rows and requests of these test addresses
    }
    const forgot = await call('POST', 'forgot-password', { json: { email: UNKNOWN_EMAIL } });
    report(forgot.status === 200 && forgot.body && forgot.body.success === true && forgot.body.message === FORGOT_MESSAGE,
        'Forgot password, unknown address (no email sent)', `${forgot.status}, same text as for a real address`);
    await expect('Forgot password, email that is not text', call('POST', 'forgot-password', { json: { email: 123 } }), 400, 'MISSING_FIELDS');
    await expect('Reset password, bad link', call('POST', 'reset-password/not-a-real-link', { json: { newPassword: 'A-New-Password-2026' } }), 400, 'INVALID_RESET_LINK');
    await expect('Verify email, bad link', call('GET', 'verify/not-a-real-link'), 400, 'INVALID_VERIFY_LINK');
    await expect('Email link, bad link', call('GET', 'email-link/not-a-real-link'), 410, 'INVALID_LINK');
    await expect('Public route ignores a stale token', call('POST', 'login', { token: expiredToken(d.studentA), json: { email: UNKNOWN_EMAIL, password: 'x' } }), 401, 'INVALID_CREDENTIALS');

    section('6b. Password rule and login lock (NIST SP 800-63B-4)');
    {
        await resetOwnIpRows(); // a full register and login quota for this section
        const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        const short = 'x'.repeat(MIN_PASSWORD_LENGTH - 1);
        const tooLong = 'x'.repeat(MAX_PASSWORD_LENGTH + 1);
        const fieldOf = (r) => r.body?.errors?.[0]?.field;

        // Register: the rule is checked before anything is looked up (any Neptun code will do)
        const regEmail = testEmail('pw');
        const register = (password) => call('POST', 'register', { json: { neptun_code: 'ZZZ999', email: regEmail, password } });
        const regShort = await register(short);
        report(regShort.status === 400 && regShort.code === 'PASSWORD_TOO_SHORT' && fieldOf(regShort) === 'password' && regShort.body.errors[0].params?.min === MIN_PASSWORD_LENGTH,
            `Register: ${MIN_PASSWORD_LENGTH - 1} characters is refused under the password field`, `${regShort.status} ${regShort.code} ${fieldOf(regShort)}`);
        const regLong = await register(tooLong);
        report(regLong.status === 400 && regLong.code === 'PASSWORD_TOO_LONG' && regLong.body.errors[0].params?.max === MAX_PASSWORD_LENGTH,
            `Register: ${MAX_PASSWORD_LENGTH + 1} characters is refused`, `${regLong.status} ${regLong.code}`);
        const regBytes = await register('😀'.repeat(19)); // 19 characters but 76 bytes: bcrypt would cut it
        report(regBytes.status === 400 && regBytes.code === 'PASSWORD_TOO_LONG', 'Register: more than 72 bytes is refused', `${regBytes.status} ${regBytes.code}`);
        await expect('Register: the email as the password', register(regEmail.toUpperCase()), 400, 'PASSWORD_TOO_COMMON');
        await expect('Register: a very common password', register('password12345678'), 400, 'PASSWORD_TOO_COMMON');

        // Two temporary students with test addresses (removed with removeTestStudents)
        const goodPassword = 'a quiet river at dawn';
        const hash = await bcrypt.hash(goodPassword, 4);
        // A made-up Neptun code (every student has one), 'W' + 5 random letters or digits
        const neptunCode = () => `W${crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 5)}`;
        const temp = async (label, verified) => (await pool.query(
            `INSERT INTO users (name, email, password, role, is_verified, neptun_code) VALUES ($1, $2, $3, 'student', $4, $5) RETURNING id, email`,
            [`Security Check ${label}`, testEmail(label), hash, verified, neptunCode()]
        )).rows[0];
        const locked = await temp(`lock-${stamp}`, true);
        const unverified = await temp(`unverified-${stamp}`, false);
        const login = (email, password) => call('POST', 'login', { json: { email, password } });
        // A reset link as the server makes it: the database holds the hash, the link the raw token
        const resetLink = async (user, minutesLeft = LINK_LIFETIMES.resetMinutes) => {
            const token = `security-check-${stamp}-${user.id}-${Math.random().toString(36).slice(2)}`;
            await pool.query('UPDATE users SET reset_password_token = $2, reset_password_expires = $3 WHERE id = $1', [user.id, hashToken(token), Date.now() + minutesLeft * 60 * 1000]);
            return token;
        };
        // Forgot password replies first and saves its link afterwards (so known and unknown addresses
        // answer at the same moment). The stored value is read BEFORE the request, then the check waits
        // (at most 3 s) until it differs: only then has the server's link been saved, and a link the
        // check writes itself can no longer be overwritten by it. saved is null if none appeared.
        const storedResetLink = async (userId) => (await pool.query(
            'SELECT reset_password_token, reset_password_expires FROM users WHERE id = $1', [userId])).rows[0];
        const forgotAndWait = async (user) => {
            const earlier = (await storedResetLink(user.id)).reset_password_token;
            const reply = await call('POST', 'forgot-password', { json: { email: user.email } });
            for (let i = 0; i < 30; i += 1) {
                const row = await storedResetLink(user.id);
                if (row.reset_password_token && row.reset_password_token !== earlier) return { reply, saved: row };
                await new Promise((r) => setTimeout(r, 100));
            }
            return { reply, saved: null };
        };

        // Reset: the same rule, under newPassword, and the account's own email is refused
        const token = await resetLink(locked);
        const reset = (newPassword) => call('POST', `reset-password/${token}`, { json: { newPassword } });
        const resetShort = await reset(short);
        report(resetShort.status === 400 && resetShort.code === 'PASSWORD_TOO_SHORT' && fieldOf(resetShort) === 'newPassword',
            `Reset: ${MIN_PASSWORD_LENGTH - 1} characters is refused under the newPassword field`, `${resetShort.status} ${resetShort.code} ${fieldOf(resetShort)}`);
        await expect('Reset: too long', reset(tooLong), 400, 'PASSWORD_TOO_LONG');
        await expect("Reset: the account's email as the password", reset(locked.email), 400, 'PASSWORD_TOO_COMMON');
        await expect("Reset: the part before the @", reset(locked.email.split('@')[0]), 400, 'PASSWORD_TOO_COMMON');
        report((await pool.query('SELECT password FROM users WHERE id = $1', [locked.id])).rows[0].password === hash, 'Refused resets changed nothing');

        await expect('Login with an email that is not text', call('POST', 'login', { json: { email: 123, password: 'x' } }), 400, 'MISSING_FIELDS');
        await expect('Login with a password that is not text', call('POST', 'login', { json: { email: locked.email, password: { $ne: '' } } }), 400, 'MISSING_FIELDS');

        // The lock: LOGIN_MAX_FAILURES wrong passwords, then refused, even with the right password
        const failures = async (email) => {
            const answers = [];
            for (let i = 0; i < LIMITS.loginMaxFailures; i += 1) answers.push(await login(email, `wrong password number ${i}`));
            return answers;
        };
        const lockedAnswer = (r) => r.status === 429 && r.code === 'LOGIN_LOCKED' && r.body?.params?.minutes === LIMITS.loginLockMinutes;
        const realFails = await failures(locked.email);
        report(realFails.every((r) => r.status === 401 && r.code === 'INVALID_CREDENTIALS'),
            `${LIMITS.loginMaxFailures} wrong passwords: each one the generic 401`, realFails.map((r) => r.status).join(','));
        const rightWhileLocked = await login(locked.email, goodPassword);
        report(lockedAnswer(rightWhileLocked), `Then locked for ${LIMITS.loginLockMinutes} minutes, even with the right password`, `${rightWhileLocked.status} ${rightWhileLocked.code} ${JSON.stringify(rightWhileLocked.body?.params)}`);
        report(!rightWhileLocked.body?.token, 'No token while locked');

        // An email with no account: exactly the same answers and the same lock
        const nobody = testEmail(`nobody-${stamp}`);
        const unknownFails = await failures(nobody);
        const unknownLocked = await login(nobody, goodPassword);
        report(unknownFails.every((r) => r.status === 401 && r.code === 'INVALID_CREDENTIALS' && r.body?.error === realFails[0].body?.error) && lockedAnswer(unknownLocked),
            'An unknown email: the same 401s, then the same lock', `${unknownFails.map((r) => r.status).join(',')} then ${unknownLocked.status} ${unknownLocked.code}`);

        // Forgot password still works during the lock, and a reset unlocks at once
        const { reply: forgotLocked, saved: lockedLinkSaved } = await forgotAndWait(locked);
        report(forgotLocked.status === 200 && forgotLocked.body?.message === FORGOT_MESSAGE, 'Forgot password works while locked', `${forgotLocked.status}`);
        // The checks below reset the password with the check's own link, so they wait for the server's
        // link first. Without one they would only fail one after another: one failure, the rest skipped.
        const afterLockedReset = [
            'Reset while locked',
            'After the reset: logs in at once with the new password',
            'Locked again (one lock row; its failures were cleared)',
            'After the lock time: the first wrong password is a normal 401',
            '... and the right password works',
        ];
        const newPassword = 'a new quiet river at dusk';
        if (!lockedLinkSaved) {
            report(false, afterLockedReset[0], 'the server saved no reset link within 3 s of forgot password');
            for (const name of afterLockedReset.slice(1)) skip(name, 'the server saved no reset link');
        } else {
            await expect(afterLockedReset[0], call('POST', `reset-password/${await resetLink(locked)}`, { json: { newPassword } }), 200);
            await expect(afterLockedReset[1], login(locked.email, newPassword), 200);

            // The lock lasts LOGIN_LOCK_MINUTES from the failure that locked it, then the count starts
            // from zero: the first wrong password after it is a normal 401, not a new lock
            await failures(locked.email);
            const lockRows = await pool.query(
                "UPDATE rate_limit_hits SET hit_at = hit_at - make_interval(mins => $3) WHERE bucket = $1 AND key_hash = $2 RETURNING id",
                [LOGIN_BUCKETS.LOCK, hashKey(normalizeEmail(locked.email)), LIMITS.loginLockMinutes]
            );
            report(lockRows.rowCount === 1, afterLockedReset[2], `${lockRows.rowCount} lock row(s)`);
            await expect(afterLockedReset[3], login(locked.email, 'wrong again after the lock'), 401, 'INVALID_CREDENTIALS');
            await expect(afterLockedReset[4], login(locked.email, newPassword), 200);
        }

        // Unverified: a wrong password says nothing about the account; the right one says "verify"
        await expect('Unverified account, wrong password: the generic 401', login(unverified.email, 'not the password at all'), 401, 'INVALID_CREDENTIALS');
        await expect('Unverified account, right password: verify your email', login(unverified.email, goodPassword), 403, 'EMAIL_NOT_VERIFIED');

        // Section 6c: the email links (migration 033). Only a hash of each token is stored, links expire.
        section('6c. Email links: hashed tokens, expiry, resend verification');
        if (lockedLinkSaved) {
            const raw = await storedResetLink(locked.id);
            report(raw.reset_password_token === null, 'A used reset link is cleared', String(raw.reset_password_token));
        } else {
            skip('A used reset link is cleared', 'the server saved no reset link (section 6b)');
        }
        // A forgot-password request stores a link: only its hash, valid RESET_LINK_MINUTES
        const forgotUser = await temp(`forgot-${stamp}`, true);
        const before = Date.now();
        const { saved: stored } = await forgotAndWait(forgotUser);
        const lifetime = Number(stored?.reset_password_expires) - before;
        report(/^[0-9a-f]{64}$/.test(stored?.reset_password_token || '')
            && lifetime > (LINK_LIFETIMES.resetMinutes - 1) * 60000 && lifetime <= (LINK_LIFETIMES.resetMinutes + 1) * 60000,
        `Forgot password stores only a SHA-256 hash, valid ${LINK_LIFETIMES.resetMinutes} minutes`,
        stored ? `${Math.round(lifetime / 60000)} min` : 'the server saved no reset link within 3 s');
        if (stored) {
            await expect('The stored hash itself is not a working reset link', call('POST', `reset-password/${stored.reset_password_token}`, { json: { newPassword: 'a hash is not the link' } }), 400, 'INVALID_RESET_LINK');
        } else {
            skip('The stored hash itself is not a working reset link', 'the server saved no reset link');
        }
        const expiredReset = await resetLink(forgotUser, -1);
        await expect('An expired reset link is refused', call('POST', `reset-password/${expiredReset}`, { json: { newPassword: 'too late for this link' } }), 400, 'INVALID_RESET_LINK');
        report((await pool.query('SELECT password FROM users WHERE id = $1', [forgotUser.id])).rows[0].password === hash, 'The refused resets changed nothing');

        // Verification links: the hash is stored; a link works until verification_expires
        const verifyLink = async (user, hoursLeft) => {
            const token = `security-check-verify-${stamp}-${user.id}-${Math.random().toString(36).slice(2)}`;
            await pool.query('UPDATE users SET verification_token = $2, verification_expires = now() + make_interval(secs => $3) WHERE id = $1', [user.id, hashToken(token), hoursLeft * 3600]);
            return token;
        };
        const verifyState = async (user) => (await pool.query('SELECT is_verified, verification_token, verification_expires FROM users WHERE id = $1', [user.id])).rows[0];
        const expiredVerify = await verifyLink(unverified, -1);
        await expect('An expired verification link', call('GET', `verify/${expiredVerify}`), 410, 'VERIFY_LINK_EXPIRED');
        report((await verifyState(unverified)).is_verified === false, '... verifies nothing');
        await expect('A wrong verification link', call('GET', 'verify/not-a-real-link'), 400, 'INVALID_VERIFY_LINK');
        await expect('The stored hash itself is not a working verification link', call('GET', `verify/${hashToken(expiredVerify)}`), 400, 'INVALID_VERIFY_LINK');

        // Resend: the same answer for an unverified account, an unknown address and a verified account;
        // only the unverified account gets a new link, which replaces the old one
        const resend = (email) => call('POST', 'resend-verification', { json: { email } });
        const oldState = await verifyState(unverified);
        const answers = [await resend(` ${unverified.email.toUpperCase()} `), await resend(testEmail(`nobody-resend-${stamp}`)), await resend(locked.email)];
        report(answers.every((r) => r.status === 200 && r.body?.success === true && r.body?.message === answers[0].body?.message),
            'Resend verification: the same answer for an unverified, an unknown and a verified address', answers.map((r) => r.status).join(','));
        await expect('Resend with an email that is not text', call('POST', 'resend-verification', { json: { email: 42 } }), 400, 'MISSING_FIELDS');
        let newState = oldState;
        for (let i = 0; i < 30 && newState.verification_token === oldState.verification_token; i += 1) {
            await new Promise((r) => setTimeout(r, 100));
            newState = await verifyState(unverified);
        }
        const hoursLeft = (new Date(newState.verification_expires) - Date.now()) / 3600000;
        report(newState.verification_token !== oldState.verification_token && /^[0-9a-f]{64}$/.test(newState.verification_token || '')
            && hoursLeft > LINK_LIFETIMES.verifyHours - 0.1 && hoursLeft <= LINK_LIFETIMES.verifyHours,
        `The unverified account got a new link (hash only, valid ${LINK_LIFETIMES.verifyHours} hours)`, `${hoursLeft.toFixed(2)} h`);
        await expect('The old link stops working after a resend', call('GET', `verify/${expiredVerify}`), 400, 'INVALID_VERIFY_LINK');
        report((await verifyState(locked)).verification_token === null, 'A verified account gets no link');
        // The new link itself is only in the email; a link made the same way (hash stored) verifies once
        const working = await verifyLink(unverified, LINK_LIFETIMES.verifyHours);
        await expect('A valid verification link verifies the account', call('GET', `verify/${working}`), 200);
        const done = await verifyState(unverified);
        report(done.is_verified === true && done.verification_token === null && done.verification_expires === null, '... and clears the token and its expiry');
        await expect('The same link a second time', call('GET', `verify/${working}`), 400, 'INVALID_VERIFY_LINK');
        await expect('Now verified: the right password logs in', login(unverified.email, goodPassword), 200);

        section('6d. Login sessions on the server: login, logout, a second browser, password reset, acting');
        {
            const who = unverified; // verified by now, password goodPassword
            const first = await login(who.email, goodPassword);
            const second = await login(who.email, goodPassword);
            const [T1, T2] = [first.body?.token, second.body?.token];
            const row1 = await loginSessionOf(T1);
            report(first.status === 200 && row1?.user_id === who.id && !row1.ended_at, 'A login creates an open session of the user, named in the token', `${first.status}`);
            report(jwt.decode(T1)?.sid !== jwt.decode(T2)?.sid, 'Each login gets its own session (a second browser)');
            await expect('Logout', call('POST', 'logout', { token: T1 }), 200);
            const ended1 = await loginSessionOf(T1);
            report(!!ended1?.ended_at && ended1.end_reason === 'logout', 'Logout ends the session on the server (reason logout)', `${ended1?.end_reason}`);
            await expect('The same token after logout', call('GET', 'applications/mine', { token: T1 }), 401, 'SESSION_ENDED');
            await expect('Renewing the token after logout', call('POST', 'refresh-token', { token: T1 }), 401, 'SESSION_ENDED');
            await expect('Logging out again with it', call('POST', 'logout', { token: T1 }), 401, 'SESSION_ENDED');
            await expect('Logout without a token', call('POST', 'logout'), 401, 'NO_TOKEN');
            await expect('An expired token cannot log out', call('POST', 'logout', { token: expiredToken(who) }), 401, 'TOKEN_EXPIRED');
            await expect('The second browser is still logged in', call('GET', 'applications/mine', { token: T2 }), 200);

            // A password reset ends every session of the user, in the same transaction as the new password
            const T3 = (await login(who.email, goodPassword)).body?.token;
            const link = await resetLink(who);
            const newPassword = 'a calm lake under evening stars';
            await expect('Reset the password', call('POST', `reset-password/${link}`, { json: { newPassword } }), 200);
            for (const [label, token] of [['the second browser', T2], ['a login just before the reset', T3]]) {
                await expect(`After the reset: ${label}`, call('GET', 'applications/mine', { token }), 401, 'SESSION_ENDED');
                const row = await loginSessionOf(token);
                report(row?.end_reason === 'password_reset', `... its session ended with reason password_reset (${label})`, `${row?.end_reason}`);
            }
            await expect('The same reset link a second time', call('POST', `reset-password/${link}`, { json: { newPassword: 'another long new password here' } }), 400, 'INVALID_RESET_LINK');
            const fresh = await login(who.email, newPassword);
            await expect('The new password logs in, with a working session', call('GET', 'applications/mine', { token: fresh.body?.token }), 200);

            // Acting: the admin's own session carries the acting token, so the admin's logout ends both
            const S2 = tokenFor(d.admin);
            const AT = await actingTokenFor(S2, d.studentA);
            await expect('Acting token works', call('GET', 'applications/mine', { token: AT }), 200);
            await expect('The admin logs out (own token)', call('POST', 'logout', { token: S2 }), 200);
            await expect('The acting token after the admin logged out', call('GET', 'applications/mine', { token: AT }), 401, 'SESSION_ENDED');
            const actingRow = (await pool.query('SELECT ended_at FROM acting_sessions WHERE id = $1', [jwt.decode(AT).acting.sessionId])).rows[0];
            report(!!actingRow?.ended_at, 'Logging out closed the open acting session in its log');
            const S3 = tokenFor(d.admin);
            const AT3 = await actingTokenFor(S3, d.studentA);
            await expect('Logging out while acting (the Log out button during acting)', call('POST', 'logout', { token: AT3 }), 200);
            await expect("... ends the admin's own session too", call('GET', 'users', { token: S3 }), 401, 'SESSION_ENDED');
            await expect('The main admin token is untouched', call('GET', 'users', { token: S }), 200);
        }

        const removed = await removeTestStudents();
        console.log(`(removed the ${removed} temporary student(s) of the password, lock and email-link checks)`);
    }

    section('7. CORS');
    const allowed = await call('GET', 'settings/status', { headers: { Origin: FRONTEND_ORIGIN } });
    report(allowed.headers.get('access-control-allow-origin') === FRONTEND_ORIGIN, `Frontend origin ${FRONTEND_ORIGIN} is allowed`);
    report((allowed.headers.get('access-control-expose-headers') || '').includes('Content-Disposition'), 'Download file names (Content-Disposition) are readable');
    const foreign = await call('GET', 'settings/status', { headers: { Origin: 'https://evil.example' } });
    report(!foreign.headers.get('access-control-allow-origin') && foreign.status !== 500, 'Foreign origin gets no CORS headers (and no 500)');

    section('8. Rate limits (no emails: only addresses that do not exist)');
    const sameForgotReply = (r) => r.status === 200 && r.body && r.body.success === true && r.body.message === FORGOT_MESSAGE;
    const forgotFor = (email) => call('POST', 'forgot-password', { json: { email } });

    // The per-address tests need more requests than the per-address limit, from this one computer.
    // Each test starts by clearing this run's IP rows, so earlier tests don't use up its quota.
    const addressTries = LIMITS.forgotPerEmail + 2;
    await resetOwnIpRows();
    const ipUsed = await countHits('forgot_ip', LOCAL_IP_HASHES); // left from before this run
    if (ipUsed + addressTries > LIMITS.forgotPerIp) {
        skip('Forgot password per-address limit', `needs ${addressTries} requests from this computer, but only ${LIMITS.forgotPerIp - ipUsed} of the per-IP limit are left this hour`);
        skip('Simultaneous requests cannot exceed the limit', 'same reason');
    } else {
        // Per address: requests spelled differently (case, spaces) -> one count, stopped at the limit
        const base = testEmail('address');
        const variants = [base, base.toUpperCase(), `  ${base}`, `${base}  `, base.replace(/^rl/, 'RL')];
        const spellings = Array.from({ length: addressTries }, (_, i) => variants[i % variants.length]);
        const replies = [];
        for (const spelling of spellings) replies.push(await forgotFor(spelling));
        const counted = await countHits('forgot_email', [hashKey(normalizeEmail(base))]);
        report(replies.every(sameForgotReply) && counted === LIMITS.forgotPerEmail,
            `Forgot password per address: ${spellings.length} requests, same reply each time, ${LIMITS.forgotPerEmail} counted`,
            `counted ${counted}; spelling (case/spaces) does not matter`);

        // The same number of requests at the same moment for one address -> still only the limit
        await resetOwnIpRows();
        const parallel = testEmail('parallel');
        const parallelReplies = await Promise.all(Array.from({ length: addressTries }, () => forgotFor(parallel)));
        const parallelCounted = await countHits('forgot_email', [hashKey(normalizeEmail(parallel))]);
        report(parallelReplies.every(sameForgotReply) && parallelCounted === LIMITS.forgotPerEmail,
            'Simultaneous requests cannot exceed the limit', `${addressTries} at once, ${parallelCounted} counted`);
    }

    // Per IP: fill up this computer's forgot-password quota (different unknown addresses), then one more
    await resetOwnIpRows();
    const ipBefore = await countHits('forgot_ip', LOCAL_IP_HASHES);
    const ipRequests = Math.max(LIMITS.forgotPerIp - ipBefore, 0) + 1;
    const ipReplies = [];
    for (let i = 0; i < ipRequests; i += 1) ipReplies.push(await forgotFor(testEmail('ip')));
    const ipAfter = await countHits('forgot_ip', LOCAL_IP_HASHES);
    report(ipReplies.every(sameForgotReply) && ipAfter === LIMITS.forgotPerIp,
        `Forgot password per IP: same reply over the limit, stopped at ${LIMITS.forgotPerIp}`, `${ipRequests} requests, ${ipAfter} counted`);

    // Register per IP: empty attempts (nothing is created) until the limit, then 429
    const regBefore = await countHits('register_ip', LOCAL_IP_HASHES);
    const regReplies = [];
    for (let i = 0; i < Math.max(LIMITS.registerPerIp - regBefore, 0); i += 1) regReplies.push(await call('POST', 'register', { json: {} }));
    const overLimit = await call('POST', 'register', { json: {} });
    report(regReplies.every((r) => r.status === 400) && overLimit.status === 429 && overLimit.code === 'TOO_MANY_REQUESTS',
        `Register per IP: 429 TOO_MANY_REQUESTS after ${LIMITS.registerPerIp} attempts`, `${overLimit.status} ${overLimit.code || ''}`);

    // Request access per IP (user management Group 1): empty requests (nothing is saved) until the limit, then 429
    const askBefore = await countHits('access_request_ip', LOCAL_IP_HASHES);
    const askReplies = [];
    for (let i = 0; i < Math.max(LIMITS.accessRequestPerIp - askBefore, 0); i += 1) askReplies.push(await call('POST', 'access-requests', { json: {} }));
    const askOver = await call('POST', 'access-requests', { json: {} });
    report(askReplies.every((r) => r.status === 400) && askOver.status === 429 && askOver.code === 'TOO_MANY_REQUESTS',
        `Request access per IP: 429 TOO_MANY_REQUESTS after ${LIMITS.accessRequestPerIp} requests`, `${askOver.status} ${askOver.code || ''}`);

    console.log(`\n${results.pass} passed, ${results.fail} failed, ${results.skip} skipped`);
    if (results.skip > 0) console.log('Skipped checks did NOT run: see the SKIP lines above for the reason.');
    return results.fail === 0;
};

// Removes this run's temporary applications and rate-limit rows and puts the drafts back, also after a crash
const finish = async (ok) => {
    try {
        await restoreRoster();
    } catch (err) {
        console.error('Could not put back the roster rows of students A and B:', err.message);
    }
    try {
        await removeTempApplications();
    } catch (err) {
        console.error('Could not remove the temporary applications:', err.message);
    }
    try {
        await removeTestStudents();
    } catch (err) {
        console.error('Could not remove the temporary test student:', err.message);
    }
    try {
        await restoreClose();
    } catch (err) {
        console.error('Could not put back the semesters of section 4p:', err.message);
    }
    try {
        await restoreCatalogue();
    } catch (err) {
        console.error('Could not put back the catalogue of section 4n:', err.message);
    }
    try {
        await removeTestDomain();
    } catch (err) {
        console.error('Could not remove the test domain:', err.message);
    }
    try {
        await restoreAdmin();
        await removeTestAdmins();
    } catch (err) {
        console.error('Could not put back the admins of section 4l:', err.message);
    }
    try {
        await removeSharingProgramme();
    } catch (err) {
        console.error('Could not remove the temporary programme of section 4s:', err.message);
    }
    try {
        await removeTestStaff();
    } catch (err) {
        console.error('Could not remove the temporary extra reviewers of section 4r:', err.message);
    }
    try {
        const restored = await restoreReviewerAccess();
        if (restored !== 'nothing to put back') console.log(`(${restored})`);
    } catch (err) {
        console.error('Could not put back the reviewer access test data:', err.message);
    }
    try {
        await restoreSemesters();
    } catch (err) {
        console.error('Could not put back the semester times:', err.message);
    }
    try {
        await restoreDrafts();
    } catch (err) {
        console.error('Could not put back the drafts of students A and B:', err.message);
    }
    try {
        if (runStartedAt) await pool.query('DELETE FROM acting_sessions WHERE started_at >= $1', [runStartedAt]);
    } catch (err) {
        console.error('Could not remove this run\'s acting sessions:', err.message);
    }
    try {
        // The hidden courses the fixtures made for their applications (migration 028), once unused
        const courses = await removeFixtureCourses(pool);
        if (courses) console.log(`(removed ${courses} fixture course(s))`);
    } catch (err) {
        console.error('Could not remove the fixture courses:', err.message);
    }
    try {
        const sessions = await cleanupLoginSessions();
        if (sessions) console.log(`(removed ${sessions} login sessions created by this run)`);
    } catch (err) {
        console.error('Could not remove this run\'s login sessions:', err.message);
    }
    try {
        const removed = await cleanupRateLimitRows();
        if (removed) console.log(`(removed ${removed} rate-limit rows created by this run)`);
    } catch (err) {
        console.error('Could not remove this run\'s rate-limit rows:', err.message);
    }
    process.exit(ok ? 0 : 1);
};

run()
    .then(finish)
    .catch((err) => {
        console.error('Security check crashed:', err.message);
        return finish(false);
    });
