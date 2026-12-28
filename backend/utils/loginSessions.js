const pool = require('../db');
const { MAX_SESSION_SECONDS } = require('../config/jwt');
const { sessionRetentionDays } = require('../config/sessions');

// Login sessions on the server (migration 034): one row per login, its id travels in the session
// token as `sid`, and middleware/verifyToken.js checks the row on every request.
// Every function takes the database to use as `db`: the pool, or the client of a transaction, so
// ending the sessions happens together with the change that causes it (a password reset, a
// deactivation) or not at all.

// The reasons the server ends a session (the CHECK constraint in migration 034 allows only these)
const END_REASONS = Object.freeze({
    LOGOUT: 'logout',
    PASSWORD_RESET: 'password_reset',
    DEACTIVATED: 'deactivated',
});
const KNOWN_REASONS = Object.values(END_REASONS);

// A session id as gen_random_uuid() makes it. Checked before any query, so a made-up sid in a token
// is refused without a database error.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isSessionId = (value) => typeof value === 'string' && SESSION_ID.test(value);

const checkReason = (reason) => {
    if (!KNOWN_REASONS.includes(reason)) throw new Error(`Unknown reason for ending a session: ${reason}`);
};

/**
 * A new session at login.
 * @returns {Promise<{ id: string, startedAt: number }>} the sid, and the start in seconds (for the token's sessionStart)
 */
const createLoginSession = async (db, userId) => {
    const { rows } = await db.query(
        'INSERT INTO login_sessions (user_id) VALUES ($1) RETURNING id, floor(extract(epoch FROM started_at))::bigint AS started_at',
        [userId]
    );
    return { id: rows[0].id, startedAt: Number(rows[0].started_at) };
};

/**
 * Ends one session (logout). Ending an ended session changes nothing.
 * @returns {Promise<boolean>} true if it was open and is ended now
 */
const endLoginSession = async (db, sessionId, reason) => {
    checkReason(reason);
    if (!isSessionId(sessionId)) return false;
    const { rowCount } = await db.query(
        'UPDATE login_sessions SET ended_at = now(), end_reason = $2 WHERE id = $1 AND ended_at IS NULL',
        [sessionId, reason]
    );
    return rowCount > 0;
};

/**
 * Ends every open session of a user (password reset, deactivation). Pass the transaction's client.
 * @returns {Promise<number>} how many were open
 */
const endAllLoginSessions = async (db, userId, reason) => {
    checkReason(reason);
    const { rowCount } = await db.query(
        'UPDATE login_sessions SET ended_at = now(), end_reason = $2 WHERE user_id = $1 AND ended_at IS NULL',
        [userId, reason]
    );
    return rowCount;
};

/**
 * Deletes old rows: ended ones LOGIN_SESSION_RETENTION_DAYS after they ended, and ones that simply
 * ran out (never ended, past the 8-hour limit) the same number of days after that limit.
 * Open sessions within their 8 hours are never touched. `now` is the database's clock unless
 * given (npm run jobs:run -- --now=... pretends it is another moment).
 * @returns {Promise<number>} how many rows were deleted
 */
const cleanUpLoginSessions = async (db = pool, days = sessionRetentionDays(), now = null) => {
    const { rowCount } = await db.query(
        `DELETE FROM login_sessions
         WHERE (ended_at IS NOT NULL AND ended_at < COALESCE($3::timestamptz, now()) - make_interval(days => $1))
            OR (ended_at IS NULL AND started_at < COALESCE($3::timestamptz, now()) - make_interval(secs => $2) - make_interval(days => $1))`,
        [days, MAX_SESSION_SECONDS, now]
    );
    return rowCount;
};

module.exports = {
    END_REASONS,
    isSessionId,
    createLoginSession,
    endLoginSession,
    endAllLoginSessions,
    cleanUpLoginSessions,
};
