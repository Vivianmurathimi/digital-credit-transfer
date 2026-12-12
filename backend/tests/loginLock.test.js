// The login lock (utils/loginLock.js) against the database: 5 failures lock the email for exactly
// LOGIN_LOCK_MINUTES from the 5th one, the failures start from zero after a lock, a clear unlocks,
// and the IP limit counts failures only. Uses made-up emails and IPs and removes its rows at the
// end; never touches a real account.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const pool = require('../db');
const { LIMITS, hashKey } = require('../utils/rateLimit');
const { loginLockFor, recordLoginFailure, clearLoginFailures, LOGIN_BUCKETS } = require('../utils/loginLock');

const tag = crypto.randomBytes(4).toString('hex');
const email = `lock-test-${tag}@nowhere.example`;
const ip = `test-ip-${tag}`;
const keys = [hashKey(email), hashKey(ip)];

const fail = async (times, who = email, from = ip) => {
    for (let i = 0; i < times; i += 1) await recordLoginFailure(who, from);
};
// Moves this email's lock row back in time, as if `minutes` had passed
const ageLock = (minutes) => pool.query(
    "UPDATE rate_limit_hits SET hit_at = hit_at - make_interval(mins => $3) WHERE bucket = $1 AND key_hash = $2",
    [LOGIN_BUCKETS.LOCK, hashKey(email), minutes]
);

test.after(async () => {
    await pool.query('DELETE FROM rate_limit_hits WHERE key_hash = ANY($1)', [keys]);
    await pool.end();
});

test('4 failures: not locked; the 5th locks for the whole lock time', async () => {
    await fail(LIMITS.loginMaxFailures - 1);
    assert.strictEqual(await loginLockFor(email, ip), null);
    await fail(1);
    assert.deepStrictEqual(await loginLockFor(email, ip), { minutes: LIMITS.loginLockMinutes });
});

test('the lock counts from the 5th failure: minutes left go down, and it ends on time', async () => {
    await ageLock(LIMITS.loginLockMinutes - 3);
    assert.deepStrictEqual(await loginLockFor(email, ip), { minutes: 3 });
    await ageLock(3);
    assert.strictEqual(await loginLockFor(email, ip), null);
});

test('after a lock ends, one more failure does not lock again (the count started from zero)', async () => {
    await fail(1);
    assert.strictEqual(await loginLockFor(email, ip), null);
    const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM rate_limit_hits WHERE bucket = $1 AND key_hash = $2",
        [LOGIN_BUCKETS.FAIL, hashKey(email)]
    );
    assert.strictEqual(rows[0].n, 1);
});

test('a clear (correct password or reset) removes the lock and the failures', async () => {
    await fail(LIMITS.loginMaxFailures);
    assert.ok(await loginLockFor(email, ip));
    await clearLoginFailures(email);
    assert.strictEqual(await loginLockFor(email, ip), null);
});

test('the IP limit: only failures count, and it applies to every email from that IP', async () => {
    const otherIp = `test-ip2-${tag}`;
    keys.push(hashKey(otherIp));
    // Many different emails, few failures each: no email gets locked, but the IP does
    const emails = Array.from({ length: LIMITS.loginPerIp }, (_, i) => `ip-test-${tag}-${i}@nowhere.example`);
    keys.push(...emails.map(hashKey));
    for (const other of emails) await recordLoginFailure(other, otherIp);
    const fresh = `fresh-${tag}@nowhere.example`;
    keys.push(hashKey(fresh));
    assert.ok((await loginLockFor(fresh, otherIp)).minutes >= 1);
    // The same email from another IP is fine
    assert.strictEqual(await loginLockFor(fresh, `test-ip3-${tag}`), null);
});
