// Login sessions on the server (migration 034, utils/loginSessions.js, config/sessions.js):   npm test
// Against the database: a login creates an open row, logout ends one session and not the user's
// other one, "end all" ends every open one, the end reasons are limited, and the clean-up deletes only
// old rows. Uses two made-up committee accounts (no programme, no emails) and deletes them at the end.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const pool = require('../db');
const { MAX_SESSION_SECONDS } = require('../config/jwt');
const { sessionRetentionDays, checkSessionSettings, MAX_RETENTION_DAYS } = require('../config/sessions');
const {
    END_REASONS, isSessionId, createLoginSession, endLoginSession, endAllLoginSessions, cleanUpLoginSessions,
} = require('../utils/loginSessions');

const tag = crypto.randomBytes(4).toString('hex');
const users = [];
const newUser = async (n) => {
    const { rows } = await pool.query(
        "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-real-hash', 'committee', true) RETURNING id",
        [`Session test ${n}`, `session-test-${tag}-${n}@nowhere.example`]
    );
    users.push(rows[0].id);
    return rows[0].id;
};
const row = async (id) => (await pool.query('SELECT user_id, started_at, ended_at, end_reason FROM login_sessions WHERE id = $1', [id])).rows[0];
const exists = async (id) => Boolean(await row(id));
// Moves a session back in time, as if it had started (and, if ended, ended) `seconds` ago
const age = (id, seconds) => pool.query(
    `UPDATE login_sessions SET started_at = now() - make_interval(secs => $2),
                               ended_at = CASE WHEN ended_at IS NULL THEN NULL ELSE now() - make_interval(secs => $2) END
     WHERE id = $1`,
    [id, seconds]
);
const DAY = 24 * 60 * 60;

test.after(async () => {
    if (users.length) await pool.query('DELETE FROM users WHERE id = ANY($1)', [users]); // the rows go with them
    await pool.end();
});

// ---------- the setting ----------
const withRetention = (value, fn) => {
    const saved = process.env.LOGIN_SESSION_RETENTION_DAYS;
    if (value === undefined) delete process.env.LOGIN_SESSION_RETENTION_DAYS; else process.env.LOGIN_SESSION_RETENTION_DAYS = value;
    try { return fn(); } finally {
        if (saved === undefined) delete process.env.LOGIN_SESSION_RETENTION_DAYS; else process.env.LOGIN_SESSION_RETENTION_DAYS = saved;
    }
};

test('LOGIN_SESSION_RETENTION_DAYS: a whole number of days, required, with a clear message', () => {
    withRetention('30', () => assert.deepEqual(checkSessionSettings(), { retentionDays: 30 }));
    withRetention(' 7 ', () => assert.equal(sessionRetentionDays(), 7));
    withRetention(String(MAX_RETENTION_DAYS), () => assert.equal(sessionRetentionDays(), MAX_RETENTION_DAYS));
    withRetention(undefined, () => assert.throws(sessionRetentionDays, /LOGIN_SESSION_RETENTION_DAYS is missing.*backend\/\.env/));
    withRetention('', () => assert.throws(sessionRetentionDays, /is missing/));
    for (const bad of ['abc', '3.5', '-1', '30 days', '1e3']) {
        withRetention(bad, () => assert.throws(sessionRetentionDays, /whole number/, bad));
    }
    withRetention('0', () => assert.throws(sessionRetentionDays, /between 1 and/));
    withRetention(String(MAX_RETENTION_DAYS + 1), () => assert.throws(sessionRetentionDays, /between 1 and/));
});

test('the backend refuses to start without LOGIN_SESSION_RETENTION_DAYS', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'no-env-')); // no backend/.env here
    const env = {
        PATH: process.env.PATH, JWT_SECRET: 'start-up-test-secret', JOBS_DISABLED: '1',
        INSTITUTION_SHORT_NAME: 'PTE', INSTITUTION_ARTICLE_HU: 'a', DOTENV_CONFIG_QUIET: 'true',
    };
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], { cwd: empty, env, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /LOGIN_SESSION_RETENTION_DAYS is missing/);
});

// ---------- the rows ----------
test('a login creates an open session with a random id, owned by the user', async () => {
    const user = await newUser(1);
    const before = Math.floor(Date.now() / 1000);
    const session = await createLoginSession(pool, user);
    assert.ok(isSessionId(session.id), session.id);
    assert.ok(Math.abs(session.startedAt - before) <= 5, 'startedAt is the login time in seconds');
    const saved = await row(session.id);
    assert.equal(saved.user_id, user);
    assert.equal(saved.ended_at, null);
    assert.notEqual((await createLoginSession(pool, user)).id, session.id, 'every login gets its own id');
});

test('logout ends that session only: a second login of the same user stays open', async () => {
    const user = await newUser(2);
    const first = await createLoginSession(pool, user);
    const second = await createLoginSession(pool, user);
    assert.equal(await endLoginSession(pool, first.id, END_REASONS.LOGOUT), true);
    assert.equal((await row(first.id)).end_reason, 'logout');
    assert.ok((await row(first.id)).ended_at);
    assert.equal((await row(second.id)).ended_at, null, 'the other browser is still logged in');
    assert.equal(await endLoginSession(pool, first.id, END_REASONS.LOGOUT), false, 'ending it again changes nothing');
    assert.equal(await endLoginSession(pool, 'not-a-session-id', END_REASONS.LOGOUT), false, 'a made-up id: no query error');
});

test('end all: every open session of the user ends, ended ones keep their reason, other users are untouched', async () => {
    const user = users[1];
    const other = users[0];
    const otherOpen = await createLoginSession(pool, other);
    const a = await createLoginSession(pool, user);
    const b = await createLoginSession(pool, user);
    const { rows: [loggedOut] } = await pool.query("SELECT id FROM login_sessions WHERE user_id = $1 AND end_reason = 'logout'", [user]);
    const ended = await endAllLoginSessions(pool, user, END_REASONS.PASSWORD_RESET);
    assert.equal(ended, 3, 'a, b and the second login from the test before');
    for (const id of [a.id, b.id]) assert.equal((await row(id)).end_reason, 'password_reset');
    assert.equal((await row(loggedOut.id)).end_reason, 'logout', 'an earlier logout stays a logout');
    assert.equal((await row(otherOpen.id)).ended_at, null);
    assert.equal(await endAllLoginSessions(pool, user, END_REASONS.DEACTIVATED), 0);
});

test('end all runs inside the caller\'s transaction: a rollback keeps the sessions open', async () => {
    const user = users[0];
    const open = await createLoginSession(pool, user);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        assert.ok(await endAllLoginSessions(client, user, END_REASONS.DEACTIVATED) >= 1);
        await client.query('ROLLBACK');
    } finally {
        client.release();
    }
    assert.equal((await row(open.id)).ended_at, null);
});

test('only the known end reasons: in the code and in the database (CHECK constraint)', async () => {
    const user = users[0];
    const open = await createLoginSession(pool, user);
    await assert.rejects(endLoginSession(pool, open.id, 'expired'), /Unknown reason/);
    await assert.rejects(endAllLoginSessions(pool, user, 'kicked'), /Unknown reason/);
    await assert.rejects(
        pool.query("UPDATE login_sessions SET ended_at = now(), end_reason = 'kicked' WHERE id = $1", [open.id]),
        (err) => err.constraint === 'login_sessions_end_reason_known'
    );
    await assert.rejects(
        pool.query('UPDATE login_sessions SET ended_at = now() WHERE id = $1', [open.id]),
        (err) => err.constraint === 'login_sessions_ended_with_reason'
    );
    assert.equal((await row(open.id)).ended_at, null);
});

test('deleting a user deletes their sessions', async () => {
    const user = await newUser(3);
    const session = await createLoginSession(pool, user);
    await pool.query('DELETE FROM users WHERE id = $1', [user]);
    assert.equal(await exists(session.id), false);
});

test('the clean-up deletes only old rows: ended past the retention, or ran out past 8 hours plus the retention', async () => {
    const user = await newUser(4);
    const days = 30;
    const make = async (ageSeconds, endReason = null) => {
        const s = await createLoginSession(pool, user);
        if (endReason) await endLoginSession(pool, s.id, endReason);
        await age(s.id, ageSeconds);
        return s.id;
    };
    const oldLogout = await make((days + 1) * DAY, END_REASONS.LOGOUT);
    const recentLogout = await make((days - 1) * DAY, END_REASONS.LOGOUT);
    const oldRunOut = await make(MAX_SESSION_SECONDS + (days + 1) * DAY);
    const recentRunOut = await make(MAX_SESSION_SECONDS + (days - 1) * DAY);
    const open = await make(60);
    const deleted = await cleanUpLoginSessions(pool, days);
    assert.ok(deleted >= 2, `deleted ${deleted}`);
    assert.equal(await exists(oldLogout), false, 'ended more than 30 days ago');
    assert.equal(await exists(oldRunOut), false, 'ran out more than 30 days ago');
    assert.equal(await exists(recentLogout), true, 'ended 29 days ago');
    assert.equal(await exists(recentRunOut), true, 'ran out 29 days ago');
    assert.equal(await exists(open), true, 'open');
});

test('the clean-up reads LOGIN_SESSION_RETENTION_DAYS when no number is given', async () => {
    await withRetention('abc', () => assert.rejects(() => cleanUpLoginSessions(pool), /whole number/));
});

test('the clean-up with a given "now" (npm run jobs:run -- --now=...): rows count as old from that moment', async () => {
    const user = await newUser(5);
    const s = await createLoginSession(pool, user);
    await endLoginSession(pool, s.id, END_REASONS.LOGOUT);
    // Inside a transaction that is rolled back: a moment 31 days ahead would also delete real rows
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await cleanUpLoginSessions(client, 30, new Date(Date.now() + 29 * DAY * 1000));
        assert.equal((await client.query('SELECT 1 FROM login_sessions WHERE id = $1', [s.id])).rows.length, 1, 'ended 29 days before that moment: kept');
        await cleanUpLoginSessions(client, 30, new Date(Date.now() + 31 * DAY * 1000));
        assert.equal((await client.query('SELECT 1 FROM login_sessions WHERE id = $1', [s.id])).rows.length, 0, 'ended 31 days before that moment: deleted');
        await client.query('ROLLBACK');
    } finally {
        client.release();
    }
    assert.equal(await exists(s.id), true, 'nothing changed outside the transaction');
});

test('the background jobs delete old sessions, except in a run limited to some applications (the tests)', async () => {
    const { runApplicationJobs, removeOldLoginSessions } = require('../jobs/applicationJobs');
    const user = await newUser(6);
    const s = await createLoginSession(pool, user);
    await endLoginSession(pool, s.id, END_REASONS.LOGOUT);
    await age(s.id, (sessionRetentionDays() + 1) * DAY);
    const limited = await runApplicationJobs({
        notify: async () => {}, remind: async () => {}, alert: async () => {}, only: [], onlyDraftsOf: [],
    });
    assert.equal(limited['old login sessions'], 0);
    assert.equal(await exists(s.id), true, 'a limited run leaves the sessions alone');
    // The step as the scheduler runs it (every 5 minutes): the database's clock, the setting's days
    assert.ok(await removeOldLoginSessions({ now: null, only: null }) >= 1);
    assert.equal(await exists(s.id), false, 'ended longer ago than LOGIN_SESSION_RETENTION_DAYS: deleted');
});
