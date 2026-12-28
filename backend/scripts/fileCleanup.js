/**
 * The clean-up of unused evidence files, by hand (utils/fileCleanup.js). The backend's background
 * jobs already run it once a day; use this to see what it would do, or to run it now.
 *
 *   npm run files:cleanup -- --dry-run    only report: how many files would be deleted, their size, the oldest
 *   npm run files:cleanup                 the same report, then asks before deleting (type yes)
 *
 * Deleted are only evidence files that no submitted application and no draft names and that were
 * uploaded at least UNUSED_FILE_MIN_AGE_DAYS ago; each deletion is recorded in deleted_files. The
 * database and the bucket are the ones in backend/.env (shown in the report). Run it against the
 * database that belongs to these files, never against a copy: a copy shares the real files and would
 * not know about applications made after it was taken. The run takes the jobs lock, so it never runs
 * at the same moment as the backend's own clean-up.
 */
process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();

const readline = require('readline');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

const stop = (message) => {
    console.error(message);
    process.exit(1);
};

const unknown = args.filter((a) => a !== '--dry-run');
if (unknown.length) stop(`Unknown option(s): ${unknown.join(' ')}. Usage: npm run files:cleanup -- --dry-run (or without it, to delete after confirming)`);

// The settings first, with their own clear message, before anything connects
let settings;
try {
    settings = require('../config/fileCleanup').checkFileCleanupSettings();
} catch (err) {
    stop(`❌ ${err.message}`);
}

const pool = require('../db');
const { EVIDENCE_BUCKET } = require('../config/buckets');
const { cleanUpUnusedFiles } = require('../utils/fileCleanup');

const ask = (question) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
});

const size = (bytes) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
const budapest = (date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Budapest', dateStyle: 'long', timeStyle: 'short' }).format(date);

const report = (result) => {
    console.log(`  files in the bucket:  ${result.checked}`);
    console.log(`  kept:                 ${result.kept} (in use, or uploaded less than ${settings.minAgeDays} days ago, or unclear)`);
    console.log(`  ${result.dryRun ? 'would be deleted:' : 'deleted:         '}     ${result.deleted}, ${size(result.bytes)} in total`);
    if (result.dryRun && result.oldest) console.log(`  oldest of them:       uploaded ${budapest(result.oldest)} Budapest time`);
};

const main = async () => {
    console.log(`Unused evidence files in bucket "${EVIDENCE_BUCKET}", checked against database "${process.env.DB_NAME}"`);
    console.log(`(older than UNUSED_FILE_MIN_AGE_DAYS=${settings.minAgeDays}; nothing named by an application or a draft)\n`);

    // Always the dry run first: it only reads
    const preview = await cleanUpUnusedFiles({ dryRun: true });
    console.log('Dry run, nothing deleted:');
    report(preview);
    if (dryRun) return;
    if (preview.deleted === 0) {
        console.log('\nNothing to delete.');
        return;
    }

    const answer = await ask(`\nDelete these ${preview.deleted} file(s) for good? Each one is recorded in deleted_files. Type yes to continue: `);
    if (answer !== 'yes') {
        console.log('Nothing was deleted.');
        return;
    }
    // Checked again, file by file, while deleting: the result can differ a little from the preview
    // Loaded only now: the jobs module also loads the email settings, which a dry run never needs
    const { withJobsLock } = require('../jobs/applicationJobs');
    const run = await withJobsLock(() => cleanUpUnusedFiles());
    if (run.skipped) stop('Skipped: the backend is running its background jobs right now. Nothing was deleted; try again in a moment.');
    console.log('\nDone:');
    report(run.result);
    if (run.result.recordsRemoved > 0) console.log(`  old records removed:  ${run.result.recordsRemoved} (older than DELETED_FILE_RECORD_RETENTION_DAYS=${settings.recordRetentionDays})`);
};

main()
    .then(async () => { await pool.end(); process.exit(0); })
    .catch(async (err) => {
        console.error(`❌ Clean-up stopped, nothing more was deleted: ${err.message}`);
        await pool.end().catch(() => {});
        process.exit(1);
    });
