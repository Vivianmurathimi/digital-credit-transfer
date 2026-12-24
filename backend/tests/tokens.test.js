// The email-link tokens (utils/tokens.js): the raw token goes into the email, only its SHA-256
// hash into the database (verification, reset and staff invite links). No database needed.
const test = require('node:test');
const assert = require('node:assert');

const fresh = (env) => {
    const saved = {};
    for (const [key, value] of Object.entries(env)) {
        saved[key] = process.env[key];
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete require.cache[require.resolve('../utils/tokens')];
    try { return require('../utils/tokens'); } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
};

test('a new token is 64 hex characters, different every time', () => {
    const { newToken } = fresh({});
    const tokens = new Set(Array.from({ length: 50 }, newToken));
    assert.strictEqual(tokens.size, 50);
    for (const token of tokens) assert.match(token, /^[0-9a-f]{64}$/);
});

test('the hash is plain SHA-256 in hex (the same as migration 033 and the invites)', () => {
    const { hashToken } = fresh({});
    assert.strictEqual(hashToken('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const { newToken } = fresh({});
    const token = newToken();
    assert.notStrictEqual(hashToken(token), token);
    assert.strictEqual(hashToken(token), hashToken(token));
});

test('the invites use the same helpers', () => {
    const tokens = require('../utils/tokens');
    const invites = require('../utils/staffInvites');
    assert.strictEqual(invites.hashToken('x'), tokens.hashToken('x'));
});

test('link lifetimes: 30 minutes and 24 hours by default, or from .env', () => {
    assert.deepStrictEqual(fresh({ RESET_LINK_MINUTES: undefined, VERIFY_LINK_HOURS: undefined }).LINK_LIFETIMES, { resetMinutes: 30, verifyHours: 24 });
    assert.deepStrictEqual(fresh({ RESET_LINK_MINUTES: '10', VERIFY_LINK_HOURS: '48' }).LINK_LIFETIMES, { resetMinutes: 10, verifyHours: 48 });
});

test('a setting that is not a whole number of at least 1 stops the server', () => {
    assert.throws(() => fresh({ RESET_LINK_MINUTES: '0' }), /RESET_LINK_MINUTES/);
    assert.throws(() => fresh({ VERIFY_LINK_HOURS: '1.5' }), /VERIFY_LINK_HOURS/);
    assert.throws(() => fresh({ VERIFY_LINK_HOURS: 'a day' }), /VERIFY_LINK_HOURS/);
});
