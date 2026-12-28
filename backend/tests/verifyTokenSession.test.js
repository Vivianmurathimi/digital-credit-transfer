// verifyToken and the login session (migration 034) against the database:   npm test
// Every request needs a token whose sid names an open session of that user; the 8-hour limit
// counts from the session's start in the database; a removed or deactivated account still gets its
// own message. Runs the middleware directly (no server) on two made-up committee accounts, deleted
// at the end. The request-level checks (login, refresh, acting) are in npm run security-check.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const verifyToken = require('../middleware/verifyToken');
const { JWT_SECRET, ALGORITHM, signSessionToken } = require('../config/jwt');
const { createLoginSession, endLoginSession, END_REASONS } = require('../utils/loginSessions');

const tag = crypto.randomBytes(4).toString('hex');
const users = [];
const newUser = async (n) => {
    const { rows } = await pool.query(
        "INSERT INTO users (name, email, password, role, is_verified) VALUES ($1, $2, 'not-a-real-hash', 'committee', true) RETURNING id",
        [`Token test ${n}`, `token-test-${tag}-${n}@nowhere.example`]
    );
    users.push(rows[0].id);
    return rows[0].id;
};
const login = async (userId) => {
    const session = await createLoginSession(pool, userId);
    return { session, token: signSessionToken({ id: userId, role: 'committee' }, { sid: session.id, sessionStart: session.startedAt }) };
};
// Runs verifyToken: { next: true, req } or { status, code }
const check = (token) => new Promise((resolve) => {
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ status: this.statusCode, code: body?.code }); return this; },
    };
    verifyToken(req, res, () => resolve({ next: true, req }));
});
const signed = (claims) => jwt.sign({ sessionStart: Math.floor(Date.now() / 1000), ...claims }, JWT_SECRET, { algorithm: ALGORITHM, expiresIn: '30m' });

test.after(async () => {
    if (users.length) await pool.query('DELETE FROM users WHERE id = ANY($1)', [users]);
    await pool.end();
});

test('a token with an open session of its user passes, with the session id and the login time from the database', async () => {
    const user = await newUser(1);
    const { session, token } = await login(user);
    const result = await check(token);
    assert.equal(result.next, true, JSON.stringify(result));
    assert.equal(result.req.user.id, user);
    assert.equal(result.req.sessionId, session.id);
    assert.equal(result.req.sessionStart, session.startedAt);
});

test('refused with SESSION_ENDED: no sid, a made-up sid, an unknown one, another user\'s, an ended one', async () => {
    const [user, other] = [users[0], await newUser(2)];
    const otherLogin = await login(other);
    const cases = [
        ['no sid (a token from before migration 034)', signed({ id: user, role: 'committee' })],
        ['not a session id', signed({ id: user, role: 'committee', sid: "x' OR 1=1 --" })],
        ['a session that does not exist', signed({ id: user, role: 'committee', sid: crypto.randomUUID() })],
        ['another user\'s session', signed({ id: user, role: 'committee', sid: otherLogin.session.id })],
    ];
    for (const [what, token] of cases) {
        assert.deepEqual(await check(token), { status: 401, code: 'SESSION_ENDED' }, what);
    }
    const { session, token } = await login(user);
    await endLoginSession(pool, session.id, END_REASONS.LOGOUT);
    assert.deepEqual(await check(token), { status: 401, code: 'SESSION_ENDED' }, 'after logout');
    assert.equal((await check(otherLogin.token)).next, true, 'the other user is still logged in');
});

test('the 8-hour limit counts from the session\'s start in the database, whatever the token says', async () => {
    const { session, token } = await login(users[0]);
    await pool.query("UPDATE login_sessions SET started_at = now() - interval '8 hours 1 minute' WHERE id = $1", [session.id]);
    assert.deepEqual(await check(token), { status: 401, code: 'SESSION_TOO_OLD' });
});

test('a deactivated account keeps its own message, even with its session still open', async () => {
    const user = await newUser(3);
    const { token } = await login(user);
    await pool.query('UPDATE users SET deactivated_at = now() WHERE id = $1', [user]);
    assert.deepEqual(await check(token), { status: 401, code: 'ACCOUNT_DEACTIVATED' });
});

test('a session token is never signed without a session', () => {
    assert.throws(() => signSessionToken({ id: 1, role: 'student' }, { sessionStart: 1 }), /sid/);
    assert.throws(() => signSessionToken({ id: 1, role: 'student' }, { sid: crypto.randomUUID() }), /sessionStart/);
});
