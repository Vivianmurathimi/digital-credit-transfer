// The password rule (utils/passwordRules.js): length in characters, the 64-character and
// 72-byte limits, the account's own email, common passwords and the optional blocked words.
const test = require('node:test');
const assert = require('node:assert');
const { checkPassword, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } = require('../utils/passwordRules');

const codeOf = (password, context) => checkPassword(password, context)?.code || null;

test('the numbers follow NIST SP 800-63B-4', () => {
    assert.strictEqual(MIN_PASSWORD_LENGTH, 15);
    assert.strictEqual(MAX_PASSWORD_LENGTH, 64);
});

test('14 characters is too short, 15 is fine', () => {
    assert.strictEqual(codeOf('a'.repeat(5) + 'bcdefghij'), 'PASSWORD_TOO_SHORT'); // 14
    assert.deepStrictEqual(checkPassword('abcdefghijklmn').params, { min: 15 });
    assert.strictEqual(codeOf('my cat eats fish'.slice(0, 15)), null); // 15
});

test('not a string counts as too short (never a crash)', () => {
    assert.strictEqual(codeOf(undefined), 'PASSWORD_TOO_SHORT');
    assert.strictEqual(codeOf(12345678901234567), 'PASSWORD_TOO_SHORT');
});

test('accented letters and emoji count as one character each', () => {
    // 14 accented letters: 28 bytes, but only 14 characters
    assert.strictEqual(codeOf('éáőűöüóíéáőűöü'), 'PASSWORD_TOO_SHORT');
    assert.strictEqual(codeOf('éáőűöüóíéáőűöüú'), null); // 15 characters, 30 bytes
    // 14 emoji are 14 characters (28 UTF-16 units)
    assert.strictEqual(codeOf('😀'.repeat(14)), 'PASSWORD_TOO_SHORT');
    assert.strictEqual(codeOf('😀'.repeat(15) + 'x'), null); // 16 characters, 61 bytes
});

test('64 characters is fine, 65 is too long', () => {
    assert.strictEqual(codeOf('correct horse battery staple '.repeat(3).slice(0, 64)), null);
    const tooLong = checkPassword('correct horse battery staple '.repeat(3).slice(0, 65));
    assert.strictEqual(tooLong.code, 'PASSWORD_TOO_LONG');
    assert.deepStrictEqual(tooLong.params, { max: 64 });
});

test('more than 72 bytes is too long, even under 64 characters', () => {
    // 19 emoji = 76 bytes, only 19 characters: bcrypt would ignore the end
    assert.strictEqual(codeOf('😀'.repeat(19)), 'PASSWORD_TOO_LONG');
    assert.strictEqual(codeOf('😀'.repeat(18)), null); // 72 bytes exactly
});

test('the email, or the part before the @, is refused', () => {
    const email = 'Long.Student.Name@students.example';
    assert.strictEqual(codeOf('long.student.name@students.example', { email }), 'PASSWORD_TOO_COMMON');
    assert.strictEqual(codeOf('  LONG.STUDENT.NAME  ', { email }), 'PASSWORD_TOO_COMMON');
    assert.strictEqual(codeOf('long.student.name and more', { email }), null);
    // Without an email the same password is fine
    assert.strictEqual(codeOf('long.student.name'), null);
});

test('a very common password is refused, in any case', () => {
    assert.strictEqual(codeOf('password12345678'), 'PASSWORD_TOO_COMMON');
    assert.strictEqual(codeOf('PASSWORD12345678'), 'PASSWORD_TOO_COMMON');
    assert.strictEqual(codeOf('123456789012345'), 'PASSWORD_TOO_COMMON');
});

test('PASSWORD_BLOCKED_WORDS refuses a word with only digits or symbols around it', () => {
    const before = process.env.PASSWORD_BLOCKED_WORDS;
    try {
        process.env.PASSWORD_BLOCKED_WORDS = 'Uni, campus';
        assert.strictEqual(codeOf('uni-202620262026'), 'PASSWORD_TOO_COMMON');
        assert.strictEqual(codeOf('CAMPUS!!12345678'), 'PASSWORD_TOO_COMMON');
        assert.strictEqual(codeOf('my uni has a big library'), null);
        delete process.env.PASSWORD_BLOCKED_WORDS;
        assert.strictEqual(codeOf('uni-202620262026'), null);
    } finally {
        if (before === undefined) delete process.env.PASSWORD_BLOCKED_WORDS;
        else process.env.PASSWORD_BLOCKED_WORDS = before;
    }
});

test('no composition rules: a long lower-case sentence is fine', () => {
    assert.strictEqual(codeOf('the river is quiet today'), null);
});
