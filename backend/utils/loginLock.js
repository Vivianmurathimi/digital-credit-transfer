// The login lock: LOGIN_MAX_FAILURES wrong passwords for one email lock it for exactly
// LOGIN_LOCK_MINUTES, counted from the failure that locked it. One IP may fail at most
// RATE_LIMIT_LOGIN_PER_IP times in LOGIN_LOCK_MINUTES (one computer trying many emails).
//
// Everything lives in rate_limit_hits (utils/rateLimit.js), keyed by the HMAC of the normalised
// email, so an email with no account is counted and locked exactly like a real one: the answers
// never tell whether an account exists. No user columns.
//
// Buckets: login_fail (one row per wrong password, per email), login_lock (one row when an email
// gets locked; its age is the time served) and login_fail_ip (one row per wrong password, per IP).
// When an email reaches the limit, its failures are cleared and one lock row is written, so after
// the lock the count starts from zero (no instant new lock from old failures).
// Only failed logins count for the IP, so a campus behind one IP can still log in freely.

const pool = require('../db');
const { LIMITS, lockKey, countRecentHits, recordHit, clearHits } = require('./rateLimit');

const FAIL = 'login_fail';
const LOCK = 'login_lock';
const FAIL_IP = 'login_fail_ip';

const minutesLeft = (ageSeconds) => Math.max(1, Math.ceil((LIMITS.loginLockMinutes * 60 - ageSeconds) / 60));

/**
 * Is this email (or this IP) locked right now? Checked before the user is looked up.
 * @returns {Promise<null | { minutes: number }>} null = may try
 */
const loginLockFor = async (email, ip) => {
    const lock = await countRecentHits(LOCK, email, LIMITS.loginLockMinutes);
    if (lock.hits > 0) return { minutes: minutesLeft(lock.newestAge) };
    const byIp = await countRecentHits(FAIL_IP, ip, LIMITS.loginLockMinutes);
    // Refused attempts are not recorded, so the IP is free again when its oldest failure ages out
    if (byIp.hits >= LIMITS.loginPerIp) return { minutes: minutesLeft(byIp.oldestAge) };
    return null;
};

/**
 * One wrong password (or an unknown or deleted email). The email's count and the lock are
 * written under one lock, so simultaneous failures can't skip the limit.
 */
const recordLoginFailure = async (email, ip) => {
    await recordHit(FAIL_IP, ip);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await lockKey(client, FAIL, email);
        await recordHit(FAIL, email, client);
        const { hits } = await countRecentHits(FAIL, email, LIMITS.loginLockMinutes, client);
        if (hits >= LIMITS.loginMaxFailures) {
            await recordHit(LOCK, email, client);
            await clearHits(FAIL, email, client);
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
};

// A correct password or a password reset: the email's failures and its lock are gone.
// (The IP's failures stay: they are about the computer, not the account.)
const clearLoginFailures = async (email) => {
    await clearHits(FAIL, email);
    await clearHits(LOCK, email);
};

module.exports = { loginLockFor, recordLoginFailure, clearLoginFailures, LOGIN_BUCKETS: { FAIL, LOCK, FAIL_IP } };
