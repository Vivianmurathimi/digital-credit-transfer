// The clean-up of unused evidence files (migration 035, config/fileCleanup.js):   npm test
// The two settings are required whole numbers of days, the backend does not start without them, and
// the record tables accept only sensible rows. Table checks run inside a transaction that is rolled
// back, so nothing is left behind.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const pool = require('../db');
const { MAX_RETENTION_DAYS } = require('../config/sessions');
const { unusedFileMinAgeDays, deletedFileRecordRetentionDays, checkFileCleanupSettings } = require('../config/fileCleanup');

test.after(() => pool.end());

// ---------- the settings ----------
const withEnv = (values, fn) => {
    const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
    const set = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
    for (const [name, value] of Object.entries(values)) set(name, value);
    try { return fn(); } finally {
        for (const [name, value] of Object.entries(saved)) set(name, value);
    }
};

for (const [name, read] of [['UNUSED_FILE_MIN_AGE_DAYS', unusedFileMinAgeDays], ['DELETED_FILE_RECORD_RETENTION_DAYS', deletedFileRecordRetentionDays]]) {
    test(`${name}: a whole number of days, required, with a clear message`, () => {
        withEnv({ [name]: '30' }, () => assert.equal(read(), 30));
        withEnv({ [name]: ' 7 ' }, () => assert.equal(read(), 7));
        withEnv({ [name]: '1' }, () => assert.equal(read(), 1));
        withEnv({ [name]: String(MAX_RETENTION_DAYS) }, () => assert.equal(read(), MAX_RETENTION_DAYS));
        withEnv({ [name]: undefined }, () => assert.throws(read, new RegExp(`${name} is missing.*backend/\\.env`)));
        withEnv({ [name]: '' }, () => assert.throws(read, /is missing/));
        for (const bad of ['abc', '3.5', '-1', '30 days', '1e3']) {
            withEnv({ [name]: bad }, () => assert.throws(read, /whole number/, bad));
        }
        withEnv({ [name]: '0' }, () => assert.throws(read, /between 1 and/));
        withEnv({ [name]: String(MAX_RETENTION_DAYS + 1) }, () => assert.throws(read, /between 1 and/));
    });
}

test('checkFileCleanupSettings returns both settings', () => {
    withEnv({ UNUSED_FILE_MIN_AGE_DAYS: '30', DELETED_FILE_RECORD_RETENTION_DAYS: '365' }, () => {
        assert.deepEqual(checkFileCleanupSettings(), { minAgeDays: 30, recordRetentionDays: 365 });
    });
});

test('the backend refuses to start without either setting, naming the missing one', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'no-env-')); // no backend/.env here
    const base = {
        PATH: process.env.PATH, JWT_SECRET: 'start-up-test-secret', JOBS_DISABLED: '1', DOTENV_CONFIG_QUIET: 'true',
        INSTITUTION_SHORT_NAME: 'PTE', INSTITUTION_ARTICLE_HU: 'a', LOGIN_SESSION_RETENTION_DAYS: '30',
    };
    const start = (extra) => spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        cwd: empty, env: { ...base, ...extra }, encoding: 'utf8', timeout: 20000,
    });
    try {
        const noAge = start({ DELETED_FILE_RECORD_RETENTION_DAYS: '365' });
        assert.equal(noAge.status, 1, noAge.stdout + noAge.stderr);
        assert.match(noAge.stderr, /UNUSED_FILE_MIN_AGE_DAYS is missing/);
        const noRetention = start({ UNUSED_FILE_MIN_AGE_DAYS: '30' });
        assert.equal(noRetention.status, 1, noRetention.stdout + noRetention.stderr);
        assert.match(noRetention.stderr, /DELETED_FILE_RECORD_RETENTION_DAYS is missing/);
        const wrong = start({ UNUSED_FILE_MIN_AGE_DAYS: '0', DELETED_FILE_RECORD_RETENTION_DAYS: '365' });
        assert.equal(wrong.status, 1, wrong.stdout + wrong.stderr);
        assert.match(wrong.stderr, /UNUSED_FILE_MIN_AGE_DAYS must be between 1 and/);
    } finally {
        fs.rmSync(empty, { recursive: true, force: true });
    }
});

// ---------- the record tables (migration 035) ----------
// Runs `fn` with a client inside a transaction that is always rolled back
const rolledBack = async (fn) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await fn(client);
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
    }
};

// Expects the statement to fail with this constraint, without ending the transaction
const refused = async (client, sql, params, constraint) => {
    await client.query('SAVEPOINT attempt');
    await assert.rejects(client.query(sql, params), (err) => err.constraint === constraint, constraint);
    await client.query('ROLLBACK TO SAVEPOINT attempt');
};

const RECORD = 'INSERT INTO deleted_files (bucket, stored_name, uploader_id, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5)';
const name = () => `cleanup-test-${process.pid}-${Math.random().toString(16).slice(2)}.pdf`;

test('deleted_files: one record per file, valid values only, no foreign key to users', async () => {
    await rolledBack(async (client) => {
        const stored = name();
        await client.query(RECORD, ['transcripts', stored, 1, 1234, new Date('2026-01-01T10:00:00Z')]);
        const { rows } = await client.query('SELECT uploader_id, size_bytes, deleted_at FROM deleted_files WHERE stored_name = $1', [stored]);
        assert.equal(rows[0].uploader_id, 1);
        assert.equal(Number(rows[0].size_bytes), 1234);
        assert.ok(rows[0].deleted_at instanceof Date, 'deleted_at is filled in');

        await refused(client, RECORD, ['transcripts', stored, 1, 1, new Date()], 'deleted_files_once');
        // The same name in another bucket is another file
        await client.query(RECORD, ['other-bucket', stored, 1, 1, new Date()]);
        // An old file without uploader metadata, and an uploader id no account has (the account may be gone)
        await client.query(RECORD, ['transcripts', name(), null, 0, new Date()]);
        await client.query(RECORD, ['transcripts', name(), 2147483647, 10, new Date()]);

        await refused(client, RECORD, ['transcripts', '', 1, 1, new Date()], 'deleted_files_name_given');
        await refused(client, RECORD, ['', name(), 1, 1, new Date()], 'deleted_files_name_given');
        await refused(client, RECORD, ['transcripts', name(), 0, 1, new Date()], 'deleted_files_uploader_valid');
        await refused(client, RECORD, ['transcripts', name(), 1, -1, new Date()], 'deleted_files_size_valid');
    });
});

test('file_cleanup_runs: one row per day; the counts only together, when finished, and adding up', async () => {
    await rolledBack(async (client) => {
        const day = '2099-06-15'; // far in the future: never a real run's day
        const START = 'INSERT INTO file_cleanup_runs (day) VALUES ($1) ON CONFLICT (day) DO NOTHING RETURNING day';
        assert.equal((await client.query(START, [day])).rowCount, 1, 'the first run of the day goes ahead');
        assert.equal((await client.query(START, [day])).rowCount, 0, 'a second run the same day finds the row and does nothing');

        const FINISH = 'UPDATE file_cleanup_runs SET finished_at = now(), checked = $2, kept = $3, deleted = $4 WHERE day = $1';
        await refused(client, FINISH, [day, 5, 3, 1], 'file_cleanup_runs_counts_valid');
        await refused(client, FINISH, [day, -1, -1, 0], 'file_cleanup_runs_counts_valid');
        await refused(client, 'UPDATE file_cleanup_runs SET checked = 1, kept = 1, deleted = 0 WHERE day = $1', [day], 'file_cleanup_runs_counts_valid');
        await refused(client, "UPDATE file_cleanup_runs SET finished_at = started_at - interval '1 second', checked = 0, kept = 0, deleted = 0 WHERE day = $1", [day], 'file_cleanup_runs_end_after_start');
        await client.query(FINISH, [day, 5, 3, 2]);
        const { rows } = await client.query('SELECT checked, kept, deleted FROM file_cleanup_runs WHERE day = $1', [day]);
        assert.deepEqual(rows[0], { checked: 5, kept: 3, deleted: 2 });
    });
});
