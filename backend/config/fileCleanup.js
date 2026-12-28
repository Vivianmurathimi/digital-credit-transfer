// The clean-up of unused evidence files (migration 035, utils/fileCleanup.js): when an uploaded file
// that no application and no draft names may be deleted, and how long the record of a deletion is kept.
//
//   UNUSED_FILE_MIN_AGE_DAYS             a file is deleted only when it was uploaded at least this many
//                                        days ago, so a file chosen a moment ago, whose draft is not
//                                        saved yet, is never removed (a whole number, 1 or more)
//   DELETED_FILE_RECORD_RETENTION_DAYS   the record of a deleted file (deleted_files) and of a clean-up
//                                        run (file_cleanup_runs) is removed this many days later
//                                        (a whole number, 1 or more)
//
// Both are required: the server stops at start-up without them (checkFileCleanupSettings in server.js).
// Read when they are used, not when this file is loaded, so the check can name the problem clearly.

const { MAX_RETENTION_DAYS } = require('./sessions');

const fail = (message) => { throw new Error(`${message} (backend/.env; see .env.example)`); };

// A whole number of days from 1 to MAX_RETENTION_DAYS (a sanity bound against typing mistakes)
const readDays = (name, meaning, example) => {
    const raw = (process.env[name] || '').trim();
    if (!raw) fail(`${name} is missing: ${meaning}, e.g. ${name}=${example}`);
    if (!/^\d+$/.test(raw)) fail(`${name} must be a whole number of days, got "${raw}"`);
    const days = Number(raw);
    if (days < 1 || days > MAX_RETENTION_DAYS) fail(`${name} must be between 1 and ${MAX_RETENTION_DAYS}, got ${days}`);
    return days;
};

const unusedFileMinAgeDays = () => readDays(
    'UNUSED_FILE_MIN_AGE_DAYS', 'how many days after its upload an unused file may be deleted', 30
);

const deletedFileRecordRetentionDays = () => readDays(
    'DELETED_FILE_RECORD_RETENTION_DAYS', 'how many days the record of a deleted file is kept', 365
);

// Called by server.js at start-up
const checkFileCleanupSettings = () => ({
    minAgeDays: unusedFileMinAgeDays(),
    recordRetentionDays: deletedFileRecordRetentionDays(),
});

module.exports = { unusedFileMinAgeDays, deletedFileRecordRetentionDays, checkFileCleanupSettings };
