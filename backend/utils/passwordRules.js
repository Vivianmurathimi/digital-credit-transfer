// The password rule, in one place. Used by student registration, the password reset and the
// staff invite (also when an invite gives a removed account a new password).
// The frontend checks the same numbers from frontend/src/passwordRules.js: keep them equal.
//
// It follows NIST SP 800-63B-4: at least 15 characters for a password that is the only login
// factor, at least 64 allowed, no composition rules ("a digit and a symbol"), and a check against
// common and context-specific passwords (the user's own email). Existing passwords are not
// re-checked: the rule applies only when a password is set. Login never checks the length.

const MIN_PASSWORD_LENGTH = 15;
const MAX_PASSWORD_LENGTH = 64;
// bcrypt ignores everything after 72 bytes, so a longer password would be cut off without notice.
// 64 characters can be more than 72 bytes (accented letters, emoji): both limits apply.
const MAX_PASSWORD_BYTES = 72;

// Very common passwords of 15+ characters (from public leaked-password lists). Compared in
// lower case. Short ones are already refused by the length.
const COMMON_PASSWORDS = new Set([
    'password12345678', 'password123456789', 'password1234567890', 'passwordpassword',
    '123456789012345', '1234567890123456', '12345678901234567890', '111111111111111',
    '000000000000000', 'qwertyuiopasdfg', 'qwertyuiopasdfgh', 'qwertyuiopasdfghjkl',
    'qwertyuiop123456', '1q2w3e4r5t6y7u8i', 'iloveyou12345678', 'abcdefghijklmno',
    'abcdefghijklmnop', 'abc123456789012', 'letmeinletmein1', 'welcome123456789',
    'administrator123', 'changeme12345678', 'aaaaaaaaaaaaaaa', 'passwort12345678',
    'jelszo123456789', 'jelszo1234567890',
]);

// Optional words of this deployment (e.g. the university's short name) that must not make up a
// password with only digits or symbols around them: PASSWORD_BLOCKED_WORDS=pte,pecs in backend/.env.
// Empty by default, so no name is written in the code.
const blockedWords = () => (process.env.PASSWORD_BLOCKED_WORDS || '')
    .split(',').map((word) => word.trim().toLowerCase()).filter(Boolean);

const tooShort = () => ({
    code: 'PASSWORD_TOO_SHORT',
    message: `The password must be at least ${MIN_PASSWORD_LENGTH} characters long`,
    params: { min: MIN_PASSWORD_LENGTH },
});
const tooLong = () => ({
    code: 'PASSWORD_TOO_LONG',
    message: `The password is too long (at most ${MAX_PASSWORD_LENGTH} characters)`,
    params: { max: MAX_PASSWORD_LENGTH },
});
const tooCommon = () => ({
    code: 'PASSWORD_TOO_COMMON',
    message: 'This password is too easy to guess. Choose another one.',
    params: {},
});

// The password without digits, symbols and spaces, in lower case: "PTE-2026!!" -> "pte"
const lettersOnly = (value) => value.toLowerCase().replace(/[^\p{L}]/gu, '');

/**
 * @param {string} password
 * @param {{ email?: string }} [context] the account's email: it, and the part before the @,
 *   may not be the password
 * @returns {null | { code: string, message: string, params: object }} null when the password is fine
 */
const checkPassword = (password, { email } = {}) => {
    // Counted in characters (Unicode code points), not bytes: "é" and "😀" are one each
    if (typeof password !== 'string') return tooShort();
    const length = [...password].length;
    if (length < MIN_PASSWORD_LENGTH) return tooShort();
    if (length > MAX_PASSWORD_LENGTH || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) return tooLong();

    const lower = password.trim().toLowerCase();
    if (COMMON_PASSWORDS.has(lower)) return tooCommon();
    if (typeof email === 'string' && email.trim()) {
        const address = email.trim().toLowerCase();
        const localPart = address.split('@')[0];
        if (lower === address || (localPart && lower === localPart)) return tooCommon();
    }
    const letters = lettersOnly(password);
    if (letters && blockedWords().includes(letters)) return tooCommon();
    return null;
};

module.exports = { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH, MAX_PASSWORD_BYTES, checkPassword };
