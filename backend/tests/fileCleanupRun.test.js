// The clean-up of unused evidence files (utils/fileCleanup.js):   npm test
//
// Needs the database (run "npm run migrate" first) and MinIO from backend/.env. The tests store their
// own small test files (named file-cleanup-test-<run>-...), with a temporary programme, student,
// applications and draft naming some of them, and remove whatever is left at the end, with their
// deletion records. Every clean-up here is limited to the test's own files (`onlyFiles`), so a real
// file is never looked at, whatever the clock says: the age is measured against a time 31 days ahead
// (`now`), with the minimum age 30 days, so the new test files count as old.
process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Readable } = require('stream');
const pool = require('../db');
const minioClient = require('../minio');
const { EVIDENCE_BUCKET, ARCHIVE_BUCKET } = require('../config/buckets');
const { removeFixtureCourses, FIXTURE_COURSE_NAME } = require('./fixtureCourses');
const { cleanUpUnusedFiles, removeOldCleanupRecords, FILE_USE_LOCK_KEY } = require('../utils/fileCleanup');
const { removeUnusedFiles } = require('../jobs/applicationJobs');
const path = require('path');
const { spawnSync } = require('child_process');

const DAY = 24 * 60 * 60 * 1000;
const MIN_AGE = 30;
const LATER = () => new Date(Date.now() + 31 * DAY); // the test files are "old" at this time
const tag = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
const stored = []; // [bucket, name] of every test file, removed at the end
let programmeId;
let student;
let next = 0;

const name = (what) => `file-cleanup-test-${tag}-${what}.pdf`;

// A small test file, tagged like an upload (routes/uploads.js), unless `uploader` is null
const putFile = async (what, { bucket = EVIDENCE_BUCKET, uploader = student, body = `test file ${what}` } = {}) => {
    const fileName = name(what);
    const meta = { 'Content-Type': 'application/pdf', ...(uploader ? { 'X-Amz-Meta-Uploader-Id': String(uploader) } : {}) };
    await minioClient.putObject(bucket, fileName, Buffer.from(body), Buffer.byteLength(body), meta);
    stored.push([bucket, fileName]);
    return fileName;
};
const exists = async (fileName, bucket = EVIDENCE_BUCKET) => {
    try { await minioClient.statObject(bucket, fileName); return true; } catch (err) {
        if (err.code === 'NotFound' || err.code === 'NoSuchKey') return false;
        throw err;
    }
};
const recordsOf = async (names) => (await pool.query(
    'SELECT bucket, stored_name, uploader_id, size_bytes, uploaded_at, deleted_at FROM deleted_files WHERE stored_name = ANY($1) ORDER BY stored_name',
    [names]
)).rows;
const run = (onlyFiles, options = {}) => cleanUpUnusedFiles({ now: LATER(), minAgeDays: MIN_AGE, recordRetentionDays: 365, onlyFiles, ...options });

// A submitted application of the test student
const application = async ({ status = 'pending', institutions = [], courses = [], supplemental = null } = {}) => {
    next += 1;
    const code = `FC${tag}${next}`.toUpperCase().slice(0, 40);
    const { rows } = await pool.query(
        `WITH course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status)
                         VALUES ($2, NULL, $4, $7, 3, 'hidden') RETURNING id)
         INSERT INTO applications (student_id, programme_id, institutions, fulfilled_courses_json, target_courses, target_course_code,
                                   status, supplemental_files, target_course_id)
         VALUES ($1, $2, $3, $5, $6, $4, $8, $9, (SELECT id FROM course)) RETURNING id`,
        [student, programmeId, JSON.stringify(institutions), code, JSON.stringify(courses),
            JSON.stringify([{ course_code: code, course_name: 'File cleanup test', credits: 3 }]), FIXTURE_COURSE_NAME, status, supplemental]
    );
    return rows[0].id;
};

before(async () => {
    if (process.env.NODE_ENV === 'production') throw new Error('Not on a production database');
    if (!(await minioClient.bucketExists(EVIDENCE_BUCKET))) await minioClient.makeBucket(EVIDENCE_BUCKET, 'us-east-1');
    if (!(await minioClient.bucketExists(ARCHIVE_BUCKET))) await minioClient.makeBucket(ARCHIVE_BUCKET, 'us-east-1');
    programmeId = (await pool.query(
        "INSERT INTO programmes (code, name_hu, name_en, name_de, status) VALUES ($1, 'Fc', 'Fc', 'Fc', 'hidden') RETURNING id", [`FC${tag}`.toUpperCase().slice(0, 20)]
    )).rows[0].id;
    student = (await pool.query(
        `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
         VALUES ('File Cleanup Test', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id`,
        [`file-cleanup-${tag}@file-cleanup-test.invalid`, `C${tag.slice(-5)}`.toUpperCase(), programmeId]
    )).rows[0].id;
});

after(async () => {
    for (const [bucket, fileName] of stored) await minioClient.removeObject(bucket, fileName).catch(() => {});
    const names = stored.map(([, fileName]) => fileName);
    if (names.length) await pool.query('DELETE FROM deleted_files WHERE stored_name = ANY($1)', [names]);
    await pool.query('DELETE FROM applications WHERE student_id = $1', [student]); // their history goes with them
    await removeFixtureCourses(pool);
    if (student) await pool.query('DELETE FROM users WHERE id = $1', [student]); // the draft goes with them
    if (programmeId) await pool.query('DELETE FROM programmes WHERE id = $1', [programmeId]);
    await pool.end();
});

test('a file a submitted application uses (each of the five places) is kept, however old', async () => {
    const files = {
        transcript: await putFile('used-transcript'),
        syllabus: await putFile('used-syllabus'),
        grading: await putFile('used-grading'),
        supplemental: await putFile('used-supplemental'),
        reply: await putFile('used-reply'),
    };
    await application({ courses: [{ course_name: 'Statics', file: files.transcript, syllabus_file: files.syllabus }] });
    await application({ status: 'rejected', institutions: [{ name: 'TU Berlin', country: 'DE', grading_file: files.grading }] });
    await application({ supplemental: `${files.supplemental},` });
    const replied = await application();
    await pool.query(
        "INSERT INTO application_events (application_id, kind, actor_role, status, files) VALUES ($1, 'replied', 'student', 'pending', $2)",
        [replied, [files.reply]]
    );
    const names = Object.values(files);
    const result = await run(names);
    assert.deepEqual({ checked: result.checked, kept: result.kept, deleted: result.deleted }, { checked: 5, kept: 5, deleted: 0 });
    for (const fileName of names) assert.equal(await exists(fileName), true, fileName);
    assert.equal((await recordsOf(names)).length, 0);
});

test('a file named only in a draft is kept', async () => {
    const files = [await putFile('draft-grading'), await putFile('draft-transcript'), await putFile('draft-syllabus')];
    await pool.query(
        `INSERT INTO application_drafts (student_id, version, data) VALUES ($1, 1, $2)
         ON CONFLICT (student_id) DO UPDATE SET data = EXCLUDED.data`,
        [student, JSON.stringify({ institutions: [{ grading_file: files[0] }], rows: [{ file: files[1], syllabus_file: files[2] }] })]
    );
    const result = await run(files);
    assert.equal(result.deleted, 0);
    for (const fileName of files) assert.equal(await exists(fileName), true, fileName);
});

test('an unused file younger than the minimum age is kept', async () => {
    const fileName = await putFile('young');
    const result = await run([fileName], { now: new Date() });
    assert.deepEqual({ checked: result.checked, kept: result.kept, deleted: result.deleted }, { checked: 1, kept: 1, deleted: 0 });
    // One day before the minimum age is reached: still kept
    assert.equal((await run([fileName], { now: new Date(Date.now() + (MIN_AGE - 1) * DAY) })).deleted, 0);
    assert.equal(await exists(fileName), true);
});

test('an unused file older than the minimum age is deleted and recorded (also an old file without an uploader)', async () => {
    const tagged = await putFile('old-unused', { body: 'twenty-two bytes long!' });
    const untagged = await putFile('old-unused-no-uploader', { uploader: null });
    const before = Date.now();
    const result = await run([tagged, untagged]);
    assert.deepEqual({ checked: result.checked, kept: result.kept, deleted: result.deleted }, { checked: 2, kept: 0, deleted: 2 });
    assert.equal(await exists(tagged), false);
    assert.equal(await exists(untagged), false);
    const records = await recordsOf([tagged, untagged]);
    assert.equal(records.length, 2);
    const byName = Object.fromEntries(records.map((r) => [r.stored_name, r]));
    assert.equal(byName[tagged].bucket, EVIDENCE_BUCKET);
    assert.equal(byName[tagged].uploader_id, student);
    assert.equal(Number(byName[tagged].size_bytes), 22);
    assert.ok(byName[tagged].uploaded_at.getTime() <= Date.now() && byName[tagged].uploaded_at.getTime() > before - 10 * 60 * 1000, 'the upload time');
    assert.ok(byName[tagged].deleted_at.getTime() >= before - 5000, 'the real deletion time, not the test clock');
    assert.equal(byName[untagged].uploader_id, null);
    assert.equal(result.bytes, 22 + Buffer.byteLength('test file old-unused-no-uploader'));
});

test('a file in the archive bucket is never touched', async () => {
    const fileName = await putFile('archive', { bucket: ARCHIVE_BUCKET });
    const result = await run([fileName]);
    assert.equal(result.checked, 0, 'the archive bucket is not even listed');
    assert.equal(await exists(fileName, ARCHIVE_BUCKET), true);
    assert.equal((await recordsOf([fileName])).length, 0);
});

test('a database error during the check: nothing is deleted', async () => {
    const fileName = await putFile('db-error');
    const failing = (when) => ({
        query: (sql, params) => (when(sql) ? Promise.reject(new Error('database unavailable (test)')) : pool.query(sql, params)),
        connect: () => pool.connect(),
    });
    await assert.rejects(run([fileName], { db: failing(() => true) }), /database unavailable/);
    await assert.rejects(run([fileName], { db: failing((sql) => /unnest/.test(sql)) }), /database unavailable/, 'the applications check');
    await assert.rejects(run([fileName], { db: failing((sql) => /application_drafts/.test(sql)) }), /database unavailable/, 'the drafts');
    assert.equal(await exists(fileName), true);
    assert.equal((await recordsOf([fileName])).length, 0);
});

test('two runs at the same moment: each file deleted once, one record each', async () => {
    const files = [];
    for (let i = 0; i < 6; i += 1) files.push(await putFile(`twice-${i}`));
    const [a, b] = await Promise.all([run(files), run(files)]);
    assert.equal(a.deleted + b.deleted, files.length);
    for (const fileName of files) assert.equal(await exists(fileName), false, fileName);
    const records = await recordsOf(files);
    assert.deepEqual(records.map((r) => r.stored_name), [...files].sort());
});

test('the dry run reports what would be deleted and deletes nothing', async () => {
    const files = [await putFile('dry-1', { body: 'aaaa' }), await putFile('dry-2', { body: 'bbbbbbbb' })];
    const third = await putFile('dry-3');
    const result = await run([...files, third], { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.deepEqual({ checked: result.checked, kept: result.kept, deleted: result.deleted, bytes: result.bytes }, { checked: 3, kept: 0, deleted: 3, bytes: 4 + 8 + Buffer.byteLength('test file dry-3') });
    assert.ok(result.oldest instanceof Date);
    for (const fileName of [...files, third]) assert.equal(await exists(fileName), true, fileName);
    assert.equal((await recordsOf([...files, third])).length, 0);
});

test('a file whose age cannot be read is kept', async () => {
    const fileName = await putFile('no-date');
    const storage = {
        listObjectsV2: () => Readable.from([{ name: fileName, size: 10, lastModified: undefined }, { name: name('no-size'), size: undefined, lastModified: new Date(0) }]),
        statObject: (...args) => minioClient.statObject(...args),
        removeObject: (...args) => minioClient.removeObject(...args),
    };
    const result = await run([fileName, name('no-size')], { storage });
    assert.deepEqual({ checked: result.checked, kept: result.kept, deleted: result.deleted }, { checked: 2, kept: 2, deleted: 0 });
    assert.equal(await exists(fileName), true);
});

test('a delete that fails in the storage: the file stays and its record is undone', async () => {
    const failing = await putFile('remove-fails');
    const fine = await putFile('remove-works');
    const storage = {
        listObjectsV2: (...args) => minioClient.listObjectsV2(...args),
        statObject: (...args) => minioClient.statObject(...args),
        removeObject: (bucket, fileName) => (fileName === failing ? Promise.reject(new Error('storage down (test)')) : minioClient.removeObject(bucket, fileName)),
    };
    const result = await run([failing, fine], { storage });
    assert.equal(result.deleted, 1);
    assert.equal(await exists(failing), true);
    assert.equal(await exists(fine), false);
    assert.deepEqual((await recordsOf([failing, fine])).map((r) => r.stored_name), [fine]);
});

test('a file that a draft names by the time the lock is held is kept (checked again before deleting)', async () => {
    const fileName = await putFile('named-meanwhile');
    await pool.query('DELETE FROM application_drafts WHERE student_id = $1', [student]);
    // A database whose transaction, right after taking the lock, sees a draft saved a moment before
    const db = {
        query: (...args) => pool.query(...args),
        connect: async () => {
            const client = await pool.connect();
            return {
                release: () => client.release(),
                query: async (sql, params) => {
                    const result = await client.query(sql, params);
                    if (/pg_advisory_xact_lock/.test(sql)) {
                        await pool.query('INSERT INTO application_drafts (student_id, version, data) VALUES ($1, 1, $2)', [student, JSON.stringify({ rows: [{ file: fileName }] })]);
                    }
                    return result;
                },
            };
        },
    };
    const result = await run([fileName], { db });
    assert.equal(result.deleted, 0);
    assert.equal(await exists(fileName), true);
    await pool.query('DELETE FROM application_drafts WHERE student_id = $1', [student]);
});

test('the deletion waits while a submit holds the lock in shared mode', async () => {
    const fileName = await putFile('waits-for-submit');
    const submit = await pool.connect();
    try {
        await submit.query('BEGIN');
        await submit.query('SELECT pg_advisory_xact_lock_shared($1)', [FILE_USE_LOCK_KEY]);
        let finished = false;
        const cleanup = run([fileName]).then((r) => { finished = true; return r; });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(finished, false, 'the clean-up waits for the submit');
        assert.equal(await exists(fileName), true);
        // The "submit" names the file and saves; after it, the clean-up finds the file in use
        await application({ courses: [{ course_name: 'Waited', file: fileName }] });
        await submit.query('COMMIT');
        const result = await cleanup;
        assert.equal(result.deleted, 0);
        assert.equal(await exists(fileName), true);
    } finally {
        await submit.query('ROLLBACK').catch(() => {});
        submit.release();
    }
});

test('old records are removed after the retention days; a limited run never removes any', async () => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN'); // rolled back: no real record is removed
        const now = new Date('2099-06-15T12:00:00Z');
        const at = (days) => new Date(now.getTime() - days * DAY);
        const insert = (n, deletedAt) => client.query(
            'INSERT INTO deleted_files (bucket, stored_name, uploader_id, size_bytes, uploaded_at, deleted_at) VALUES ($1, $2, NULL, 1, $3, $3)',
            [EVIDENCE_BUCKET, name(`record-${n}`), deletedAt]
        );
        await insert('old', at(366));
        await insert('recent', at(364));
        await client.query("INSERT INTO file_cleanup_runs (day, started_at) VALUES ('2098-06-01', $1), ('2099-06-01', $2)", [at(379), at(14)]);
        const before = (await client.query('SELECT count(*)::int AS n FROM deleted_files')).rows[0].n
            + (await client.query('SELECT count(*)::int AS n FROM file_cleanup_runs')).rows[0].n;
        const removed = await removeOldCleanupRecords(client, 365, now);
        assert.ok(removed >= 2, 'the old record and the old run');
        assert.deepEqual((await client.query('SELECT stored_name FROM deleted_files WHERE stored_name LIKE $1', [`%${tag}-record-%`])).rows.map((r) => r.stored_name), [name('record-recent')]);
        assert.deepEqual((await client.query("SELECT to_char(day, 'YYYY-MM-DD') AS day FROM file_cleanup_runs WHERE day >= '2098-01-01'")).rows.map((r) => r.day), ['2099-06-01']);
        assert.ok(before - removed >= 2);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
    const limited = await run([name('nothing-here')]);
    assert.equal(limited.recordsRemoved, 0);
});

// ---------- the daily job step (jobs/applicationJobs.js) ----------
// A fake clean-up stands in for the real one, so the step never looks at a real file. The days are in
// 2099 (never a real run's day) and removed at the end.
const STEP_DAYS = ['2099-03-01', '2099-03-02', '2099-03-03'];
const dayRow = async (day) => (await pool.query(
    "SELECT checked, kept, deleted, finished_at FROM file_cleanup_runs WHERE day = $1::date", [day]
)).rows[0];

test('the job step: once per Budapest day, the counts saved, skipped by limited runs and with a fake time', async () => {
    try {
        let calls = 0;
        const fake = async () => { calls += 1; return { checked: 7, kept: 5, deleted: 2 }; };
        // 23:30 UTC on 1 March 2099 is already 2 March in Budapest (UTC+1 in winter)
        const lateEvening = new Date('2099-03-01T23:30:00Z');
        assert.equal(await removeUnusedFiles({ now: lateEvening, only: null, cleanUpFiles: fake }), 2);
        assert.equal(calls, 1);
        const row = await dayRow('2099-03-02');
        assert.deepEqual({ checked: row.checked, kept: row.kept, deleted: row.deleted }, { checked: 7, kept: 5, deleted: 2 });
        assert.ok(row.finished_at instanceof Date);
        assert.equal(await dayRow('2099-03-01'), undefined, 'the Budapest day, not the UTC day');

        // Later the same Budapest day: nothing happens
        assert.equal(await removeUnusedFiles({ now: new Date('2099-03-02T20:00:00Z'), only: null, cleanUpFiles: fake }), 0);
        assert.equal(calls, 1);

        // A run limited to some applications (the tests) and a run with files: false (a fake time) never clean up
        assert.equal(await removeUnusedFiles({ now: new Date('2099-03-03T10:00:00Z'), only: [1], cleanUpFiles: fake }), 0);
        assert.equal(await removeUnusedFiles({ now: new Date('2099-03-03T10:00:00Z'), only: null, files: false, cleanUpFiles: fake }), 0);
        assert.equal(calls, 1);
        assert.equal(await dayRow('2099-03-03'), undefined, 'and leave no row for the day');
    } finally {
        await pool.query('DELETE FROM file_cleanup_runs WHERE day = ANY($1::date[])', [STEP_DAYS]);
    }
});

test('the job step: a failed clean-up leaves the day unfinished and is not retried that day', async () => {
    try {
        let calls = 0;
        const failing = async () => { calls += 1; throw new Error('storage down (test)'); };
        const now = new Date('2099-03-01T08:00:00Z');
        await assert.rejects(removeUnusedFiles({ now, only: null, cleanUpFiles: failing }), /storage down/);
        const row = await dayRow('2099-03-01');
        assert.ok(row, 'the day is recorded');
        assert.equal(row.finished_at, null);
        assert.equal(row.checked, null);
        assert.equal(await removeUnusedFiles({ now: new Date('2099-03-01T08:05:00Z'), only: null, cleanUpFiles: failing }), 0);
        assert.equal(calls, 1, 'tried again the next day, not every 5 minutes');
    } finally {
        await pool.query('DELETE FROM file_cleanup_runs WHERE day = ANY($1::date[])', [STEP_DAYS]);
    }
});

// ---------- npm run files:cleanup (scripts/fileCleanup.js): its refusals, which touch nothing ----------
test('npm run files:cleanup refuses unknown options and missing settings before connecting to anything', () => {
    const script = path.join(__dirname, '..', 'scripts', 'fileCleanup.js');
    const start = (scriptArgs, env) => spawnSync(process.execPath, [script, ...scriptArgs], {
        cwd: path.join(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000,
    });
    const unknownOption = start(['--dryrun'], {});
    assert.equal(unknownOption.status, 1);
    assert.match(unknownOption.stderr, /Unknown option\(s\): --dryrun/);
    const noSetting = start(['--dry-run'], { UNUSED_FILE_MIN_AGE_DAYS: '' });
    assert.equal(noSetting.status, 1);
    assert.match(noSetting.stderr, /UNUSED_FILE_MIN_AGE_DAYS is missing/);
    const badSetting = start(['--dry-run'], { UNUSED_FILE_MIN_AGE_DAYS: '30', DELETED_FILE_RECORD_RETENTION_DAYS: 'a year' });
    assert.equal(badSetting.status, 1);
    assert.match(badSetting.stderr, /DELETED_FILE_RECORD_RETENTION_DAYS must be a whole number/);
});
