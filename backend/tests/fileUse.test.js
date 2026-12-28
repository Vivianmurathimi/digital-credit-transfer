// Which files are in use (utils/fileOwner.js, utils/drafts.js), for one file and for many:   npm test
// The five places an application names a file are written once (namesFileSql) and shared by
// isFileInUse and the batch check filesInUse, which the clean-up of unused files uses; the drafts'
// file names are read in one query. Everything runs inside one transaction that is rolled back, so
// the temporary programme, students, applications and drafts are never seen by anyone else and
// nothing is left behind. No file is stored or deleted: only names are compared.
process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const pool = require('../db');
const { FIXTURE_COURSE_NAME } = require('./fixtureCourses');
const { isFileInUse, isFileInProgramme, filesInUse, FILE_CHECK_BATCH_SIZE } = require('../utils/fileOwner');
const { fileNamesInAllDrafts } = require('../utils/drafts');

const tag = crypto.randomBytes(4).toString('hex');
const file = (what) => `file-use-test-${tag}-${what}.pdf`; // never a real stored name (those are UUIDs)
let client;
let programmeId;
let student;
let otherStudent;
let next = 0;

// A submitted application of the test student, naming files where `fields` says
const application = async ({ status = 'pending', institutions = [], courses = [], supplemental = null } = {}) => {
    next += 1;
    const code = `FU${tag}${next}`.toUpperCase();
    const { rows } = await client.query(
        `WITH course AS (INSERT INTO courses (programme_id, semester_id, course_code, course_name, credits, status)
                         VALUES ($2, NULL, $4, $7, 3, 'hidden') RETURNING id)
         INSERT INTO applications (student_id, programme_id, institutions, fulfilled_courses_json, target_courses, target_course_code,
                                   status, supplemental_files, target_course_id)
         VALUES ($1, $2, $3, $5, $6, $4, $8, $9, (SELECT id FROM course)) RETURNING id`,
        [student, programmeId, JSON.stringify(institutions), code, JSON.stringify(courses),
            JSON.stringify([{ course_code: code, course_name: 'File use test', credits: 3 }]), FIXTURE_COURSE_NAME, status, supplemental]
    );
    return rows[0].id;
};

before(async () => {
    if (process.env.NODE_ENV === 'production') throw new Error('Not on a production database');
    client = await pool.connect();
    await client.query('BEGIN');
    programmeId = (await client.query(
        "INSERT INTO programmes (code, name_hu, name_en, name_de, status) VALUES ($1, 'Fu', 'Fu', 'Fu', 'hidden') RETURNING id", [`FU${tag}`.toUpperCase()]
    )).rows[0].id;
    const newStudent = async (n) => (await client.query(
        `INSERT INTO users (name, email, password, role, is_verified, neptun_code, programme_id)
         VALUES ('File Use Test', $1, 'not-a-password-hash', 'student', true, $2, $3) RETURNING id`,
        [`file-use-${tag}-${n}@file-use-test.invalid`, `F${tag.slice(0, 4)}${n}`.toUpperCase(), programmeId]
    )).rows[0].id;
    student = await newStudent(1);
    otherStudent = await newStudent(2);

    // 1. a fulfilled course's transcript, 2. its syllabus
    await application({ courses: [{ course_name: 'Statics', file: file('transcript'), syllabus_file: null }, { course_name: 'Dynamics', file: file('transcript-2'), syllabus_file: file('syllabus') }] });
    // 3. an institution's grading system, in an application that is no longer open (any status counts)
    await application({ status: 'withdrawn', institutions: [{ name: 'TU Berlin', country: 'DE', grading_file: file('grading') }] });
    // 4. the old comma-separated list of reply files, with spaces and a trailing comma
    await application({ supplemental: `${file('supplemental-a')}, ${file('supplemental-b')},` });
    // 5. files added with a reply (the history)
    const replied = await application();
    await client.query(
        "INSERT INTO application_events (application_id, kind, actor_role, status, files) VALUES ($1, 'replied', 'student', 'pending', $2)",
        [replied, [file('reply')]]
    );
    // Odd stored values never break the check: not lists, and non-text file values
    await application({ institutions: { not: 'a list' }, courses: [{ file: 12345 }, null, 'text'] });

    // Drafts: each place FILE_PLACES lists, a non-text value, and a draft that is not an object
    await client.query('INSERT INTO application_drafts (student_id, version, data) VALUES ($1, 1, $2)', [student, JSON.stringify({
        institutions: [{ grading_file: file('draft-grading') }, { grading_file: 42 }],
        rows: [{ file: file('draft-transcript'), syllabus_file: file('draft-syllabus') }, { file: '' }],
    })]);
    await client.query('INSERT INTO application_drafts (student_id, version, data) VALUES ($1, 1, $2)', [otherStudent, JSON.stringify(['not', 'an', 'object'])]);
});

after(async () => {
    if (client) {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
    }
    await pool.end();
});

const SUBMITTED = ['transcript', 'transcript-2', 'syllabus', 'grading', 'supplemental-a', 'supplemental-b', 'reply'].map(file);
const ONLY_IN_DRAFTS = ['draft-grading', 'draft-transcript', 'draft-syllabus'].map(file);

test('each of the five places of a submitted application counts, for one file and for many', async () => {
    for (const name of SUBMITTED) assert.equal(await isFileInUse(client, name), true, name);
    const used = await filesInUse(client, [...SUBMITTED, file('unused'), ...ONLY_IN_DRAFTS]);
    assert.deepEqual([...used].sort(), [...SUBMITTED].sort());
});

test('a file no application names is not in use; a name is matched whole, not as part of another', async () => {
    // Stored names are generated (UUID.ext, routes/uploads.js), never empty or a bare number, so those
    // are not asked about here
    const near = [file('unused'), file('transcript').slice(1), `${file('transcript')}x`, file('supplemental')];
    for (const name of near) assert.equal(await isFileInUse(client, name), false, name);
    assert.equal((await filesInUse(client, near)).size, 0);
});

test('a file only in a draft is not in use by an application (drafts are checked separately)', async () => {
    for (const name of ONLY_IN_DRAFTS) assert.equal(await isFileInUse(client, name), false, name);
});

test('the programme rules still use the same places', async () => {
    assert.equal(await isFileInProgramme(client, file('grading'), [programmeId]), true);
    assert.equal(await isFileInProgramme(client, file('reply'), [programmeId]), true);
    assert.equal(await isFileInProgramme(client, file('grading'), [-1]), false);
    assert.equal(await isFileInProgramme(client, file('grading'), []), false);
});

test('many names: one query per batch, duplicates checked once, used files found in every batch', async () => {
    const names = [];
    for (let i = 0; i < FILE_CHECK_BATCH_SIZE * 2 + 3; i += 1) names.push(file(`many-${i}`));
    names[0] = file('transcript');                       // first batch
    names[FILE_CHECK_BATCH_SIZE + 1] = file('grading');  // second batch
    names[names.length - 1] = file('reply');             // third batch
    names.push(file('transcript'), file('many-7'));      // duplicates
    let queries = 0;
    const counting = { query: (...args) => { queries += 1; return client.query(...args); } };
    const used = await filesInUse(counting, names);
    assert.deepEqual([...used].sort(), [file('grading'), file('reply'), file('transcript')].sort());
    assert.equal(queries, 3);
    assert.equal((await filesInUse(counting, [])).size, 0);
    assert.equal(queries, 3, 'no names, no query');
});

test('a database error is thrown, never read as "not in use"', async () => {
    const broken = { query: async () => { throw new Error('connection lost (test)'); } };
    await assert.rejects(filesInUse(broken, [file('unused')]), /connection lost/);
    await assert.rejects(fileNamesInAllDrafts(broken), /connection lost/);
});

test('the drafts: every file name in any draft, from each place, read in one query', async () => {
    let queries = 0;
    const counting = { query: (...args) => { queries += 1; return client.query(...args); } };
    const names = await fileNamesInAllDrafts(counting);
    assert.equal(queries, 1);
    for (const name of ONLY_IN_DRAFTS) assert.ok(names.has(name), name);
    assert.ok(!names.has(42) && !names.has('42') && !names.has(''), 'only non-empty text values');
    for (const name of SUBMITTED) assert.ok(!names.has(name), `${name} is in no draft`);
});
