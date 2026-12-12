// The password rule, the same numbers as the backend (backend/utils/passwordRules.js, which
// always checks it too, also against a list of common passwords). Used by Register, the password
// reset and the invite page, before sending; the server's answer is shown the same way.
export const MIN_PASSWORD_LENGTH = 15;
export const MAX_PASSWORD_LENGTH = 64;
// bcrypt ignores everything after 72 bytes
export const MAX_PASSWORD_BYTES = 72;

/**
 * @param {string} password
 * @param {string} [email] the account's email: it, and the part before the @, may not be the password
 * @returns {null | 'PASSWORD_TOO_SHORT' | 'PASSWORD_TOO_LONG' | 'PASSWORD_TOO_COMMON'}
 */
export const isPasswordValid = (password, email) => {
    // Counted in characters (Unicode code points), like the backend ("é" is one)
    const length = [...(password || '')].length;
    if (length < MIN_PASSWORD_LENGTH) return 'PASSWORD_TOO_SHORT';
    if (length > MAX_PASSWORD_LENGTH || new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES) return 'PASSWORD_TOO_LONG';
    const lower = password.trim().toLowerCase();
    const address = (email || '').trim().toLowerCase();
    if (address && (lower === address || lower === address.split('@')[0])) return 'PASSWORD_TOO_COMMON';
    return null;
};

// The translated text for a code from isPasswordValid
export const passwordErrorText = (code, t) => (code
    ? t(`errors.${code}`, { min: MIN_PASSWORD_LENGTH, max: MAX_PASSWORD_LENGTH })
    : '');
