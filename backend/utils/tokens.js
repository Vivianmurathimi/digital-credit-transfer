const crypto = require('crypto');

// Tokens for links sent by email: the staff invite, the email verification and the password reset.
// The email holds the raw token; the database only a SHA-256 hash of it, so a copy of the
// database never holds a working link. Every lookup hashes the token from the link first.

const newToken = () => crypto.randomBytes(32).toString('hex');
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// How long the links work (backend/.env, with defaults)
const readSetting = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`${name} in backend/.env must be a whole number of at least 1, got "${raw}"`);
    }
    return value;
};
const LINK_LIFETIMES = {
    resetMinutes: readSetting('RESET_LINK_MINUTES', 30),
    verifyHours: readSetting('VERIFY_LINK_HOURS', 24),
};

module.exports = { newToken, hashToken, LINK_LIFETIMES };
