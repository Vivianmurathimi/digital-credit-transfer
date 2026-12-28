const pool = require('../db');
const minioClient = require('../minio');
const { EVIDENCE_BUCKET } = require('../config/buckets');
const { unusedFileMinAgeDays, deletedFileRecordRetentionDays } = require('../config/fileCleanup');
const { filesInUse, uploaderIdOf, FILE_CHECK_BATCH_SIZE } = require('./fileOwner');
const { fileNamesInAllDrafts } = require('./drafts');

// The clean-up of unused evidence files (migration 035). A file is stored as soon as the student
// chooses it; when the form is never submitted, or its draft is deleted, the file stays in storage
// and nothing points to it. These are students' personal documents, so they are not kept without a
// reason. Run once a day by the background jobs (jobs/applicationJobs.js) and by
// `npm run files:cleanup` (a dry run first).
//
// A file is deleted only when ALL of this holds; anything unclear keeps it:
//   - it is in the evidence bucket (EVIDENCE_BUCKET; the term books' bucket is never listed);
//   - the storage gives a valid upload time and size, and the upload was at least
//     UNUSED_FILE_MIN_AGE_DAYS ago (a file chosen a moment ago, whose draft is not saved yet, stays);
//   - no submitted application names it, in any status, semester or programme (filesInUse, the
//     same five places as everywhere else), and no draft names it (fileNamesInAllDrafts);
//   - it is still so when checked again just before the deletion, under the lock below.
// A failing database check stops the run before anything is deleted.
//
// Deleting, per batch, in one transaction that holds FILE_USE_LOCK_KEY exclusively: the batch is
// checked again (applications and drafts), each file's details are read (not readable: kept), its
// record is written to deleted_files, then the file is deleted; if that delete fails, only that
// record is undone and the file stays. Submitting and replying take the same lock in shared mode
// around their file check and save (routes/applications.js), so an application can never be saved
// pointing to a file deleted in between: either the file is still there, or the submit is refused.
// Two clean-ups at the same moment wait for each other; the second finds the files gone (one record each).

// Shared with routes/applications.js. Any fixed number, used only for this lock (jobs: JOBS_LOCK_KEY).
const FILE_USE_LOCK_KEY = 2026_1228;

/**
 * Submit and reply (routes/applications.js): holds the lock in shared mode until the caller's
 * transaction ends. Many submits hold it at once; a clean-up deleting files waits for them, and they
 * wait for it. Call it before the file check, so the check and the save are covered together.
 */
const holdFileUseLock = (client) => client.query('SELECT pg_advisory_xact_lock_shared($1)', [FILE_USE_LOCK_KEY]);

const DAY_MS = 24 * 60 * 60 * 1000;

const isValidDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());
const isValidSize = (value) => Number.isSafeInteger(value) && value >= 0;
const isMissing = (err) => err && (err.code === 'NotFound' || err.code === 'NoSuchKey');

// Every object in the evidence bucket, listed once: name, size and upload time as the storage gives them
const listEvidenceFiles = (storage) => new Promise((resolve, reject) => {
    const objects = [];
    const stream = storage.listObjectsV2(EVIDENCE_BUCKET, '', true);
    stream.on('data', (o) => { if (o && o.name) objects.push({ name: o.name, size: o.size, lastModified: o.lastModified }); });
    stream.on('end', () => resolve(objects));
    stream.on('error', reject);
});

// The names of `files` that no application and no draft uses, read with `db`
const unusedNames = async (db, names) => {
    const inDrafts = await fileNamesInAllDrafts(db);
    const used = await filesInUse(db, names.filter((name) => !inDrafts.has(name)));
    return new Set(names.filter((name) => !inDrafts.has(name) && !used.has(name)));
};

/**
 * Deletes one batch: checked again under the exclusive lock, then each file recorded and deleted.
 * @returns {Promise<{ deleted: number, bytes: number }>}
 */
const deleteBatch = async (db, storage, batch) => {
    const client = await db.connect();
    let deleted = 0;
    let bytes = 0;
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [FILE_USE_LOCK_KEY]);
        const stillUnused = await unusedNames(client, batch.map((f) => f.name));
        for (const listed of batch) {
            if (!stillUnused.has(listed.name)) continue;
            let stat;
            try {
                stat = await storage.statObject(EVIDENCE_BUCKET, listed.name);
            } catch (err) {
                // Already gone (another run deleted it), or its details can't be read: nothing to do, or kept
                if (!isMissing(err)) console.error(`❌ Unused files: could not read ${listed.name}, kept:`, err.message);
                continue;
            }
            const uploadedAt = isValidDate(stat.lastModified) ? stat.lastModified : listed.lastModified;
            if (!isValidDate(uploadedAt) || !isValidSize(stat.size)) continue;
            await client.query('SAVEPOINT one_file');
            const recorded = await client.query(
                `INSERT INTO deleted_files (bucket, stored_name, uploader_id, size_bytes, uploaded_at)
                 VALUES ($1, $2, $3, $4, $5) ON CONFLICT ON CONSTRAINT deleted_files_once DO NOTHING RETURNING id`,
                [EVIDENCE_BUCKET, listed.name, uploaderIdOf(stat.metaData), stat.size, uploadedAt]
            );
            if (recorded.rowCount === 0) { // recorded before: never a second record
                await client.query('RELEASE SAVEPOINT one_file');
                continue;
            }
            try {
                await storage.removeObject(EVIDENCE_BUCKET, listed.name);
                await client.query('RELEASE SAVEPOINT one_file');
                deleted += 1;
                bytes += stat.size;
            } catch (err) {
                await client.query('ROLLBACK TO SAVEPOINT one_file');
                console.error(`❌ Unused files: could not delete ${listed.name}, kept:`, err.message);
            }
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
    return { deleted, bytes };
};

/**
 * Removes the records (deleted_files, file_cleanup_runs) older than `days` before `now`.
 * @returns {Promise<number>} how many rows were removed
 */
const removeOldCleanupRecords = async (db, days, now = null) => {
    const files = await db.query(
        'DELETE FROM deleted_files WHERE deleted_at < COALESCE($2::timestamptz, now()) - make_interval(days => $1)',
        [days, now]
    );
    const runs = await db.query(
        `DELETE FROM file_cleanup_runs
         WHERE day < ((COALESCE($2::timestamptz, now()) AT TIME ZONE 'Europe/Budapest')::date - $1::int)`,
        [days, now]
    );
    return files.rowCount + runs.rowCount;
};

/**
 * One clean-up of the evidence bucket.
 * @param {object} options
 * @param {Date} [options.now]          the time to measure the age against (a later time in the tests)
 * @param {boolean} [options.dryRun]    only report what would be deleted
 * @param {string[]|null} [options.onlyFiles]  tests only: look at these names and nothing else (and
 *                                      leave the old records alone), so a test never touches real files
 * @param {object} [options.db]         the database (pool); [options.storage] the MinIO client
 * @returns {Promise<{ checked, kept, deleted, bytes, oldest, dryRun, recordsRemoved }>} checked = kept +
 *   deleted; in a dry run `deleted` is what would be deleted, `bytes` their size, `oldest` the oldest
 *   upload among them (null when none)
 */
const cleanUpUnusedFiles = async ({
    now = new Date(), dryRun = false, onlyFiles = null, db = pool, storage = minioClient,
    minAgeDays = unusedFileMinAgeDays(), recordRetentionDays = deletedFileRecordRetentionDays(),
} = {}) => {
    const only = onlyFiles === null ? null : new Set(onlyFiles);
    const listed = (await listEvidenceFiles(storage)).filter((f) => only === null || only.has(f.name));

    // Old enough, with a size and upload time that can be read: everything else is kept
    const cutoff = now.getTime() - minAgeDays * DAY_MS;
    const oldEnough = listed.filter((f) => isValidDate(f.lastModified) && isValidSize(f.size) && f.lastModified.getTime() <= cutoff);

    // Checked against all drafts and applications before anything is deleted; a failure stops the run here
    const unused = await unusedNames(db, oldEnough.map((f) => f.name));
    const candidates = oldEnough.filter((f) => unused.has(f.name));

    let deleted = 0;
    let bytes = 0;
    if (dryRun) {
        deleted = candidates.length;
        bytes = candidates.reduce((sum, f) => sum + f.size, 0);
    } else {
        for (let i = 0; i < candidates.length; i += FILE_CHECK_BATCH_SIZE) {
            const done = await deleteBatch(db, storage, candidates.slice(i, i + FILE_CHECK_BATCH_SIZE));
            deleted += done.deleted;
            bytes += done.bytes;
        }
    }
    const oldest = candidates.reduce((min, f) => (min === null || f.lastModified < min ? f.lastModified : min), null);
    const recordsRemoved = dryRun || only !== null ? 0 : await removeOldCleanupRecords(db, recordRetentionDays, now);
    return { checked: listed.length, kept: listed.length - deleted, deleted, bytes, oldest, dryRun, recordsRemoved };
};

module.exports = { cleanUpUnusedFiles, removeOldCleanupRecords, listEvidenceFiles, holdFileUseLock, FILE_USE_LOCK_KEY };
