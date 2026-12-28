// Login sessions on the server (migration 034, utils/loginSessions.js): how long old rows are kept.
//
//   LOGIN_SESSION_RETENTION_DAYS   ended sessions are deleted this many days after they ended, and
//                                  sessions that simply ran out this many days after their 8-hour
//                                  limit (a whole number, 1 or more)
//
// Required: the server stops at start-up without it (checkSessionSettings in server.js). Read when it
// is used, not when this file is loaded, so the check can name the problem clearly.

// Only a sanity bound against typing mistakes (ten years), not a setting
const MAX_RETENTION_DAYS = 3650;

const fail = (message) => { throw new Error(`${message} (backend/.env; see .env.example)`); };

const sessionRetentionDays = () => {
    const raw = (process.env.LOGIN_SESSION_RETENTION_DAYS || '').trim();
    if (!raw) fail('LOGIN_SESSION_RETENTION_DAYS is missing: how many days old login sessions are kept, e.g. LOGIN_SESSION_RETENTION_DAYS=30');
    if (!/^\d+$/.test(raw)) fail(`LOGIN_SESSION_RETENTION_DAYS must be a whole number of days, got "${raw}"`);
    const days = Number(raw);
    if (days < 1 || days > MAX_RETENTION_DAYS) fail(`LOGIN_SESSION_RETENTION_DAYS must be between 1 and ${MAX_RETENTION_DAYS}, got ${days}`);
    return days;
};

// Called by server.js at start-up
const checkSessionSettings = () => ({ retentionDays: sessionRetentionDays() });

module.exports = { sessionRetentionDays, checkSessionSettings, MAX_RETENTION_DAYS };
