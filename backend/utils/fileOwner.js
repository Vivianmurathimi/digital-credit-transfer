const minioClient = require('../minio');
const { decodeFromMetadata } = require('./fileRules');

const { EVIDENCE_BUCKET } = require('../config/buckets');

/**
 * Who uploaded an evidence file (the uploads route tags every file with the uploader's id).
 * @returns {Promise<{ exists: boolean, ownerId: number | null, contentType?: string, originalName?: string | null }>}
 */
// The uploader's user id from a file's metadata (statObject's metaData); null when it has none.
// MinIO returns user metadata without the x-amz-meta- prefix; accept both forms.
const uploaderIdOf = (metaData = {}) => {
    const raw = metaData['uploader-id'] ?? metaData['x-amz-meta-uploader-id'];
    const id = raw ? parseInt(raw, 10) : null;
    return Number.isNaN(id) ? null : id;
};

const getFileOwner = async (fileName) => {
    try {
        const stat = await minioClient.statObject(EVIDENCE_BUCKET, fileName);
        // The name the student chose (files from before Group 5 have none)
        const originalName = decodeFromMetadata(stat.metaData['original-name'] ?? stat.metaData['x-amz-meta-original-name']);
        return { exists: true, ownerId: uploaderIdOf(stat.metaData), contentType: stat.metaData['content-type'], originalName };
    } catch (err) {
        if (err.code === 'NotFound' || err.code === 'NoSuchKey') return { exists: false, ownerId: null };
        throw err;
    }
};

/**
 * Checks that every file name belongs to this user. Used on submit and resubmit,
 * so a student can never attach another student's evidence.
 * @returns {Promise<string[]>} the file names that are missing or owned by someone else (empty = all fine)
 */
const findFilesNotOwnedBy = async (fileNames, userId) => {
    const notOwned = [];
    for (const fileName of fileNames) {
        const { exists, ownerId } = await getFileOwner(fileName);
        if (!exists || ownerId !== userId) notOwned.push(fileName);
    }
    return notOwned;
};

/**
 * Whether an application of these programmes refers to the file (a reviewer may open only the files of
 * the programmes they can see now, utils/reviewers.js). Every place an application can name a file:
 *   1. fulfilled_courses_json[*].file           the transcript of each fulfilled course
 *   2. fulfilled_courses_json[*].syllabus_file  its syllabus
 *   3. institutions[*].grading_file             each institution's grading system
 *   4. supplemental_files                       the old comma-separated list of reply files
 *   5. application_events.files                 files the student added with a reply
 * @param {{ query: Function }} db
 * @returns {Promise<boolean>}
 */
const isFileInProgramme = async (db, fileName, programmeIds) => findApplicationWithFile(db, fileName, programmeIds || []);

/**
 * The committee's rule (round 2 Group 2 Part D), next to the reviewer's: a committee member may
 * open a file only when an application THEY CAN SEE names it (their current committee programmes,
 * decided by a reviewer or admin: awaiting the committee or handled by it), in the same five places.
 * Files of pending, needs-info, withdrawn or System-decided applications, other programmes and
 * drafts stay refused.
 */
const isFileInCommitteeScope = async (db, fileName, committeeProgrammeIds) =>
    findApplicationWithFile(db, fileName, committeeProgrammeIds || [], { committeeOnly: true });

/**
 * Whether any submitted application (any status, any semester, any programme) uses the file
 * (reviewer group L3). Such a file can't be deleted, so past semesters keep their evidence.
 * Files that are only in a draft are not counted.
 */
const isFileInUse = (db, fileName) => findApplicationWithFile(db, fileName, null);

/**
 * The five places an application names a file (see isFileInProgramme), written once: the condition
 * "application `a` names the file `nameSql`". `nameSql` is a fixed SQL expression from this file
 * (a parameter like $1, or a column), never user input. Used for one file (findApplicationWithFile)
 * and for many at once (filesInUse, the clean-up of unused files), so the two can never disagree.
 */
const namesFileSql = (nameSql) => `(
               EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.fulfilled_courses_json) = 'array' THEN a.fulfilled_courses_json ELSE '[]'::jsonb END) c
                       WHERE c->>'file' = ${nameSql} OR c->>'syllabus_file' = ${nameSql})
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.institutions) = 'array' THEN a.institutions ELSE '[]'::jsonb END) i
                       WHERE i->>'grading_file' = ${nameSql})
            OR ${nameSql} = ANY (string_to_array(replace(COALESCE(a.supplemental_files, ''), ' ', ''), ','))
            OR EXISTS (SELECT 1 FROM application_events e WHERE e.application_id = a.id AND ${nameSql} = ANY (e.files))
         )`;

// programmeIds null: every programme; [] none. committeeOnly: only applications the committee sees
const findApplicationWithFile = async (db, fileName, programmeIds, { committeeOnly = false } = {}) => {
    const { rows } = await db.query(
        `SELECT 1 FROM applications a
         WHERE ($2::int[] IS NULL OR a.programme_id = ANY($2::int[]))
           AND (NOT $3::boolean OR a.committee_state IN ('awaiting', 'kept', 'changed')) AND ${namesFileSql('$1')}
         LIMIT 1`,
        [fileName, programmeIds, committeeOnly]
    );
    return rows.length > 0;
};

// How many names one query checks (filesInUse). Only keeps each query a sensible size; not a setting.
const FILE_CHECK_BATCH_SIZE = 500;

/**
 * Which of these files any submitted application uses (any status, semester or programme), the same
 * rule as isFileInUse, for many files: one query per FILE_CHECK_BATCH_SIZE names. A failing query
 * throws, so a caller never mistakes "could not check" for "not in use".
 * @param {{ query: Function }} db
 * @param {string[]} fileNames
 * @returns {Promise<Set<string>>} the names that are in use
 */
const filesInUse = async (db, fileNames) => {
    const names = [...new Set(fileNames)];
    const used = new Set();
    for (let i = 0; i < names.length; i += FILE_CHECK_BATCH_SIZE) {
        const { rows } = await db.query(
            `SELECT n.name FROM unnest($1::text[]) AS n(name)
             WHERE EXISTS (SELECT 1 FROM applications a WHERE ${namesFileSql('n.name')})`,
            [names.slice(i, i + FILE_CHECK_BATCH_SIZE)]
        );
        for (const row of rows) used.add(row.name);
    }
    return used;
};

// "a.png,b.png," -> ['a.png', 'b.png']
const splitFileList = (value) =>
    String(value || '').split(',').map((name) => name.trim()).filter(Boolean);

module.exports = {
    getFileOwner, uploaderIdOf, findFilesNotOwnedBy, isFileInProgramme, isFileInCommitteeScope, isFileInUse, filesInUse, FILE_CHECK_BATCH_SIZE, splitFileList,
};
