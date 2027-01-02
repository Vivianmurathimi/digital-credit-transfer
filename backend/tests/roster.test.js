/**
 * The student roster (user management Group 1, step 4):   npm test
 *
 * The real roster logic (utils/roster.js) on temporary data only: programmes ZQR…, two semesters in
 * 2093/2094, an allowed domain and test accounts (@…roster-test.invalid), and Neptun codes made for
 * this run. An import that is refused is rolled back exactly as the route will do it. Everything is
 * deleted afterwards; no real student, programme or roster row is read or changed.
 */
process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../db');
const inTransaction = require('../utils/transaction');
const {
    readRosterFile, buildRosterPreview, applyRoster, addRosterEntry, eligibleProgrammes, rosterProgrammesOf,
    studentStanding, chooseProgramme,
} = require('../utils/roster');
const { programmeBlockers } = require('../utils/neptun/catalogue');

const run = Date.now().toString(36).toUpperCase();
const lower = run.toLowerCase();
// Six characters: a letter, three from this run, a number
const neptun = (n, letter = 'R') => `${letter}${run.slice(-3)}${String(n).padStart(2, '0')}`;
const DOMAIN = `roster-${lower}.invalid`;
const OTHER_DOMAIN = `elsewhere-${lower}.invalid`;
const mail = (who, domain = DOMAIN) => `${who}@${domain}`;
const CODE = { A: `ZQR${run}A`.slice(0, 20), B: `ZQR${run}B`.slice(0, 20), H: `ZQR${run}H`.slice(0, 20), L: `ZQR${run}L`.slice(0, 20), M: `ZQR${run}M`.slice(0, 20) };
const UNKNOWN = { sameName: `ZQU${run}`.slice(0, 20), nothing: `ZQV${run}`.slice(0, 20) };
const NAME = { A: `Zqr Alpha ${run}`, B: `Zqr Beta ${run}`, H: `Zqr Hidden ${run}`, L: `Zqr Lima ${run}`, M: `Zqr Mike ${run}` };

const P = {}; // programme ids
let S1;
let S2;
const users = [];

const csv = (rows) => Buffer.from(['neptun_code;name;email;programme_code;programme_name', ...rows.map((r) => r.join(';'))].join('\n'), 'utf8');
// As the route will do it: one transaction, and a refusal undoes everything. mode: 'add' unless given
const importFile = (semesterId, buffer, answers, mode = 'add', leavers = [], actorId = null) => inTransaction(async (client) => {
    const outcome = await applyRoster(client, { mode, semesterId, leavers }, await readRosterFile(buffer), answers, { actorId });
    if (outcome.error) throw Object.assign(new Error('refused'), { refusal: outcome });
    return outcome;
}).catch((err) => { if (err.refusal) return err.refusal; throw err; });
const add = (semesterId, input) => inTransaction(async (client) => {
    const outcome = await addRosterEntry(client, semesterId, input);
    if (outcome.error) throw Object.assign(new Error('refused'), { refusal: outcome });
    return outcome;
}).catch((err) => { if (err.refusal) return err.refusal; throw err; });
const preview = async (semesterId, buffer, answers, mode = 'add') => buildRosterPreview(pool, { mode, semesterId }, await readRosterFile(buffer), answers);
const rowsOf = async (code) => (await pool.query(
    'SELECT id, neptun_code, name, email, programme_id, last_seen_semester_id, source, created_at FROM student_roster WHERE neptun_code = $1 ORDER BY programme_id', [code]
)).rows;
const account = async ({ neptunCode = null, email, role = 'student' }) => {
    const row = (await pool.query(
        `INSERT INTO users (name, email, password, role, is_verified, neptun_code) VALUES ('Roster Test Account', $1, 'not-a-password-hash', $2, true, $3)
         RETURNING id, name, email, is_verified, deactivated_at`,
        [email, role, neptunCode]
    )).rows[0];
    users.push(row.id);
    return row;
};

before(async () => {
    if (process.env.NODE_ENV === 'production') throw new Error('Not on a production database');
    for (const key of ['A', 'B', 'H', 'L', 'M']) {
        P[key] = (await pool.query(
            'INSERT INTO programmes (code, name_hu, name_en, name_de, status) VALUES ($1, $2, $2, $2, $3) RETURNING id',
            [CODE[key], NAME[key], key === 'H' ? 'hidden' : 'active']
        )).rows[0].id;
    }
    const semester = async (year) => (await pool.query(
        `INSERT INTO semesters (name, status, applications_open_at, applications_close_at, review_end_at, end_date)
         VALUES ($1, 'setup', $2::timestamptz, $2::timestamptz + interval '20 days', $2::timestamptz + interval '40 days', ($2::timestamptz + interval '60 days')::date) RETURNING id`,
        [`Roster test ${year} ${run}`, `${year}-03-01T10:00:00Z`]
    )).rows[0].id;
    S1 = await semester(2093);
    S2 = await semester(2094);
    await pool.query('INSERT INTO allowed_domains (domain) VALUES ($1)', [DOMAIN]);
});

after(async () => {
    const programmes = Object.values(P);
    await pool.query('DELETE FROM student_roster WHERE programme_id = ANY($1)', [programmes]);
    if (users.length) await pool.query('DELETE FROM users WHERE id = ANY($1)', [users]);
    await pool.query('DELETE FROM programme_aliases WHERE programme_id = ANY($1)', [programmes]);
    await pool.query('DELETE FROM programmes WHERE id = ANY($1)', [programmes]);
    await pool.query('DELETE FROM semesters WHERE id = ANY($1)', [[S1, S2]]);
    await pool.query('DELETE FROM allowed_domains WHERE domain = $1', [DOMAIN]);
    await pool.end();
});

test('the file: normalised; bad rows and conflicts are refused with their row number, the rest is kept', async () => {
    const file = await readRosterFile(csv([
        [` ${neptun(1).toLowerCase()} `, '  Kiss   Anna ', ` ${mail('ANNA').toUpperCase()} `, CODE.A.toLowerCase(), NAME.A], // 2: kept, normalised
        ['AB1', 'Short Code', mail('short'), CODE.A, ''], // 3
        [neptun(2), 'No Email', '', CODE.A, ''], // 4
        [neptun(3), 'Bad Email', 'not-an-email', CODE.A, ''], // 5
        [neptun(4), 'Two Emails', mail('one'), CODE.A, ''], // 6
        [neptun(4), 'Two Emails', mail('two'), CODE.B, ''], // 7
        [neptun(5), 'Shared', mail('shared'), CODE.A, ''], // 8
        [neptun(6), 'Shared', mail('shared'), CODE.A, ''], // 9
        [neptun(1), 'Kiss Anna', mail('anna'), CODE.A, ''], // 10: the same student and programme again
        [neptun(7), 'Other Name', mail('seven'), CODE.A, 'Another name'], // 11
    ]));
    assert.equal(file.fileError, undefined);
    assert.deepEqual(file.entries.map((e) => [e.row, e.neptun_code, e.name, e.email, e.programme_code]), [
        [2, neptun(1), 'Kiss Anna', mail('anna'), CODE.A],
    ]);
    assert.deepEqual(file.errors.map((e) => [e.row, e.code]), [
        [3, 'INVALID_NEPTUN'], [4, 'MISSING_VALUE'], [5, 'INVALID_EMAIL'], [6, 'NEPTUN_CONFLICT'], [7, 'NEPTUN_CONFLICT'],
        [8, 'EMAIL_CONFLICT'], [9, 'EMAIL_CONFLICT'], [10, 'DUPLICATE_ROW'], [11, 'PROGRAMME_NAME_CONFLICT'],
    ]);
    const missing = await readRosterFile(Buffer.from('neptun;name;programme\nABC123;A;CIV', 'utf8'));
    assert.deepEqual([missing.fileError.code, missing.fileError.columns], ['MISSING_COLUMNS', ['email']]);
});

test('two programmes: an ambiguous and an unknown one stop it; answered, the preview is grouped by programme', async () => {
    const rows = [
        [neptun(10), 'Alpha One', mail('a1'), CODE.A, NAME.A],
        [neptun(11), 'Alpha Two', mail('a2'), CODE.A, ''],
        [neptun(12), 'Beta One', mail('b1'), CODE.B, NAME.B],
        [neptun(13), 'Beta By Name', mail('b2'), UNKNOWN.sameName, NAME.B], // the same name as B, another code
        [neptun(14), 'Nobody Knows', mail('u1'), UNKNOWN.nothing, ''],
    ];
    const waiting = await preview(S1, csv(rows), {});
    assert.equal(waiting.ready, false, 'stops and asks');
    assert.deepEqual(waiting.programmes.map((g) => [g.code, g.kind, g.decision]), [
        [CODE.A, 'match', 'match'], [CODE.B, 'match', 'match'], [UNKNOWN.sameName, 'ambiguous', null], [UNKNOWN.nothing, 'unknown', null],
    ]);
    assert.deepEqual(waiting.programmes[2].candidates.map((c) => [c.id, c.reasons]), [[P.B, ['same_name']]]);
    assert.equal((await importFile(S1, csv(rows), {})).error[1], 'PROGRAMME_DECISION_NEEDED', 'nothing is saved while one is open');
    assert.deepEqual(await rowsOf(neptun(10)), []);

    const answers = { [UNKNOWN.sameName]: { id: P.B }, [UNKNOWN.nothing]: 'skip' };
    const ready = await preview(S1, csv(rows), answers);
    assert.equal(ready.ready, true);
    assert.equal('plan' in JSON.parse(JSON.stringify(ready)), false, 'the saving plan is never sent with the preview');
    assert.deepEqual(ready.groups.map((g) => [g.programme.code, g.newRows.map((r) => r.neptun_code)]), [
        [CODE.A, [neptun(10), neptun(11)]], [CODE.B, [neptun(12), neptun(13)]],
    ]);
    assert.deepEqual(ready.groups[1].fileCodes.map((c) => [c.code, c.decision, c.aliasToSave]), [[CODE.B, 'match', false], [UNKNOWN.sameName, 'mapped', true]]);
    assert.deepEqual(ready.skipped.map((g) => [g.code, g.rows]), [[UNKNOWN.nothing, 1]]);
    assert.deepEqual(ready.totals, { added: 4, updated: 0, returned: 0, seenAgain: 0, refused: 0, skipped: 1, accountsUpdated: 0, possibleLeavers: 0 });

    const done = await importFile(S1, csv(rows), answers);
    assert.deepEqual([done.summary.added, done.summary.aliasesSaved, done.summary.skipped], [4, 1, 1]);
    assert.deepEqual((await rowsOf(neptun(13))).map((r) => [r.programme_id, r.last_seen_semester_id, r.source]), [[P.B, S1, 'import']]);
    assert.deepEqual(await rowsOf(neptun(14)), [], 'the skipped rows are not saved');
    const alias = await pool.query('SELECT programme_id FROM programme_aliases WHERE alias_code = $1', [UNKNOWN.sameName]);
    assert.deepEqual(alias.rows.map((r) => r.programme_id), [P.B], 'the answer is remembered: the next import matches by itself');
});

test('the same file again changes nothing but last seen; a student missing from the file is never deleted', async () => {
    const rows = [
        [neptun(10), 'Alpha One', mail('a1'), CODE.A, NAME.A],
        [neptun(12), 'Beta One', mail('b1'), CODE.B, NAME.B],
        [neptun(13), 'Beta By Name', mail('b2'), UNKNOWN.sameName, NAME.B],
    ];
    const answers = { [UNKNOWN.nothing]: 'skip' }; // not in this file: ignored
    const again = await preview(S2, csv(rows), answers);
    assert.equal(again.ready, true, 'the saved code matches by itself now');
    assert.deepEqual(again.totals, { added: 0, updated: 0, returned: 0, seenAgain: 3, refused: 0, skipped: 0, accountsUpdated: 0, possibleLeavers: 0 });

    const codes = [neptun(10), neptun(11), neptun(12), neptun(13)];
    const snapshot = async () => (await Promise.all(codes.map(rowsOf))).flat();
    const before = await snapshot();
    const done = await importFile(S2, csv(rows), answers);
    assert.deepEqual([done.summary.added, done.summary.updated, done.summary.seenAgain], [0, 0, 3]);
    const after = await snapshot();
    const without = (list) => list.map(({ last_seen_semester_id: _, ...rest }) => rest);
    assert.deepEqual(without(after), without(before), 'nothing but the stamp changed');
    assert.deepEqual(after.map((r) => [r.neptun_code, r.last_seen_semester_id]), [
        [neptun(10), S2], [neptun(11), S1], [neptun(12), S2], [neptun(13), S2],
    ], 'every row in the file stamped with this semester; the one not in it kept, with its old stamp');
});

test('refused rows: a domain not on the list, another account\'s email, another Neptun code\'s email; the rest still goes in', async () => {
    const staff = await account({ email: mail(`staff-${lower}`), role: 'reviewer' });
    const rows = [
        [neptun(20), 'Wrong Domain', mail('wd', OTHER_DOMAIN), CODE.A, ''],
        [neptun(21), 'Staff Email', staff.email, CODE.A, ''],
        [neptun(22), 'Taken On Roster', mail('a1'), CODE.A, ''], // neptun(10)'s email
        [neptun(23), 'Fine', mail('fine'), CODE.A, ''],
    ];
    const checked = await preview(S1, csv(rows), {});
    assert.deepEqual(checked.groups[0].errors.map((e) => [e.neptun_code, e.code]), [
        [neptun(20), 'EMAIL_DOMAIN_NOT_ALLOWED'], [neptun(21), 'EMAIL_TAKEN_BY_ACCOUNT'], [neptun(22), 'EMAIL_ON_ROSTER_FOR_OTHER'],
    ]);
    const done = await importFile(S1, csv(rows), {});
    assert.deepEqual([done.summary.added, done.summary.refused], [1, 3]);
    for (const n of [20, 21, 22]) assert.deepEqual(await rowsOf(neptun(n)), [], `row ${n} not saved`);
    assert.equal((await rowsOf(neptun(23))).length, 1);

    // A code that is another programme's cannot be mapped to a different one
    const clash = [[neptun(24), 'Clash', mail('clash'), CODE.A, NAME.B]]; // A's code with B's name: ambiguous
    assert.equal((await preview(S1, csv(clash), {})).programmes[0].kind, 'ambiguous');
    assert.equal((await preview(S1, csv(clash), { [CODE.A]: { id: P.B } })).error[1], 'ALIAS_TAKEN');
    assert.equal((await preview(S1, csv(clash), { [CODE.A]: { id: P.A } })).ready, true, 'mapping it to its own programme is fine');
});

test('Neptun wins: a registered student\'s login email and name follow the file (still verified), on every row; blocked when the email is taken', async () => {
    const student = await account({ neptunCode: neptun(10), email: mail('a1') });
    assert.equal((await add(S1, { neptun_code: neptun(10), name: 'Alpha One', email: mail('a1'), programme_id: P.B })).outcome, 'added', 'a second programme by hand');
    const rows = [[neptun(10), 'Alpha Renamed', mail('a1-new'), CODE.A, '']];
    const checked = await preview(S2, csv(rows), {});
    assert.deepEqual(checked.accountChanges.map((c) => [c.userId, c.before.email, c.after.email, c.after.name, c.emailChanged]), [
        [student.id, mail('a1'), mail('a1-new'), 'Alpha Renamed', true],
    ]);
    assert.deepEqual(checked.groups[0].updatedRows.map((r) => [r.before.email, r.email]), [[mail('a1'), mail('a1-new')]]);
    assert.deepEqual(checked.otherRowsUpdated.map((r) => [r.programme_id, r.after.email]), [[P.B, mail('a1-new')]], 'the row in B follows');

    const done = await importFile(S2, csv(rows), {});
    assert.deepEqual(done.notices.map((n) => [n.userId, n.email, n.name]), [[student.id, mail('a1-new'), 'Alpha Renamed']], 'the new address gets the notice');
    const saved = (await pool.query('SELECT name, email, is_verified, deactivated_at FROM users WHERE id = $1', [student.id])).rows[0];
    assert.deepEqual(saved, { name: 'Alpha Renamed', email: mail('a1-new'), is_verified: true, deactivated_at: null });
    assert.deepEqual((await rowsOf(neptun(10))).map((r) => [r.programme_id, r.email, r.last_seen_semester_id]), [
        [P.A, mail('a1-new'), S2], [P.B, mail('a1-new'), S1],
    ], 'both rows have the new email; only the row in the file is stamped again');

    // The new email belongs to another account: refused, the account stays as it is
    const other = await account({ neptunCode: neptun(30), email: mail('someone-else') });
    const blocked = [[neptun(10), 'Alpha Renamed', other.email, CODE.A, '']];
    assert.deepEqual((await preview(S2, csv(blocked), {})).groups[0].errors.map((e) => e.code), ['EMAIL_TAKEN_BY_ACCOUNT']);
    await importFile(S2, csv(blocked), {});
    assert.equal((await pool.query('SELECT email FROM users WHERE id = $1', [student.id])).rows[0].email, mail('a1-new'));
});

test('by hand: the same checks, stamped with the semester; again it is only seen again; an existing email never changes', async () => {
    const input = { neptun_code: ` ${neptun(40).toLowerCase()} `, name: ' Walk  In ', email: mail('WALKIN').toUpperCase(), programme_id: P.A };
    const first = await add(S1, input);
    assert.equal(first.outcome, 'added');
    assert.deepEqual((await rowsOf(neptun(40))).map((r) => [r.name, r.email, r.last_seen_semester_id, r.source]), [['Walk In', mail('walkin'), S1, 'manual']]);
    assert.equal((await add(S1, input)).outcome, 'seen_again');
    assert.equal((await add(S1, { ...input, neptun_code: 'AB1' })).error[1], 'INVALID_NEPTUN');
    assert.equal((await add(S1, { ...input, email: 'nope' })).error[1], 'INVALID_EMAIL');
    assert.equal((await add(S1, { ...input, neptun_code: neptun(41), email: mail('x', OTHER_DOMAIN) })).error[1], 'EMAIL_DOMAIN_NOT_ALLOWED');
    assert.equal((await add(S1, { ...input, neptun_code: neptun(41), email: mail('b1') })).error[1], 'EMAIL_ON_ROSTER_FOR_OTHER');
    assert.equal((await add(S1, { ...input, programme_id: 0 })).error[1], 'INVALID_PROGRAMME');
    assert.equal((await add(S1, { ...input, programme_id: 2147483647 })).error[1], 'PROGRAMME_NOT_FOUND');

    // An existing student's email never changes by hand (only the import does that)
    const otherEmail = await add(S1, { ...input, email: mail('walkin-new'), programme_id: P.B });
    assert.deepEqual(otherEmail.error.slice(0, 2), [409, 'EMAIL_DIFFERS_FROM_EXISTING'], 'differs from their roster rows');
    assert.deepEqual((await rowsOf(neptun(40))).map((r) => [r.programme_id, r.email]), [[P.A, mail('walkin')]], 'nothing saved');
    const registered = await account({ neptunCode: neptun(42), email: mail('registered') }); // an account, no roster row yet
    const differs = await add(S1, { neptun_code: neptun(42), name: 'Registered', email: mail('registered-other'), programme_id: P.A });
    assert.equal(differs.error[1], 'EMAIL_DIFFERS_FROM_EXISTING', 'differs from their account');
    assert.equal((await pool.query('SELECT email FROM users WHERE id = $1', [registered.id])).rows[0].email, mail('registered'), 'the account is unchanged');
    assert.equal((await add(S1, { neptun_code: neptun(42), name: 'Registered', email: mail('registered'), programme_id: P.A })).outcome, 'added', 'the same email is fine');
});

test('who may apply: current rows (whatever semester stamped them), active programmes only; a programme with roster rows cannot be deleted', async () => {
    const student = await account({ neptunCode: neptun(12), email: mail('b1') }); // B stamped S2 (previous tests)
    await add(S1, { neptun_code: neptun(12), name: 'Beta One', email: mail('b1'), programme_id: P.A });
    await add(S2, { neptun_code: neptun(12), name: 'Beta One', email: mail('b1'), programme_id: P.H }); // hidden
    // Migration 036: the stamp is information only; A (stamped S1) and B (stamped S2) are both current
    const both = [P.A, P.B].sort((a, b) => a - b);
    assert.deepEqual((await eligibleProgrammes(pool, student.id, S2)).map((p) => p.id).sort((a, b) => a - b), both, 'A and B, not the hidden one');
    assert.deepEqual((await eligibleProgrammes(pool, student.id, S1)).map((p) => p.id).sort((a, b) => a - b), both, 'the same in the other semester');
    assert.deepEqual(await eligibleProgrammes(pool, student.id, null), [], 'no semester: nothing to apply for');
    const all = await rosterProgrammesOf(pool, student.id);
    assert.deepEqual(all.map((p) => [p.id, p.last_seen_semester_id]).sort((a, b) => a[0] - b[0]), [[P.A, S1], [P.B, S2], [P.H, S2]].sort((a, b) => a[0] - b[0]));
    assert.ok((await programmeBlockers(pool, P.A, S1)).includes('HAS_PEOPLE'), 'students on its roster');
});

// ---------------------------------------------------------------------------------------------
// Migration 036: the import's mode and the students who may have left (programmes L and M only)
// ---------------------------------------------------------------------------------------------

test('possible leavers: full lists the missing of the file\'s programmes, add lists none; a refused row is not missing; a programme not in the file is not compared', async () => {
    const who = { l1: neptun(60), l2: neptun(61), l3: neptun(62), l4: neptun(63), m1: neptun(64), l5: neptun(65) };
    for (const [key, code] of Object.entries(who)) {
        const programme = key.startsWith('m') ? P.M : P.L;
        assert.equal((await add(S1, { neptun_code: code, name: `Leaver ${key}`, email: mail(`leaver-${key}`), programme_id: programme })).outcome, 'added');
    }
    assert.equal((await add(S1, { neptun_code: who.l4, name: 'Leaver l4', email: mail('leaver-l4'), programme_id: P.M })).outcome, 'added', 'l4 is in L and M');
    const rowId = async (code, programme) => (await pool.query('SELECT id FROM student_roster WHERE neptun_code = $1 AND programme_id = $2', [code, programme])).rows[0].id;

    // The file has programme L only: l1 and l4 are there, l3's row is refused (bad email), l5's row has no
    // programme code (refused; it can't be read, so l5 is protected everywhere), l2 is not in it
    const file = csv([
        [who.l1, 'Leaver l1', mail('leaver-l1'), CODE.L, NAME.L],
        [who.l3, 'Leaver l3', 'not-an-email', CODE.L, NAME.L],
        [who.l4, 'Leaver l4', mail('leaver-l4'), CODE.L, NAME.L],
        [who.l5, 'Leaver l5', mail('leaver-l5'), '', ''],
    ]);
    const full = await preview(S1, file, {}, 'full');
    assert.equal(full.ready, true);
    const listed = (p) => p.possibleLeavers.map((x) => [x.neptun_code, x.programme.id, x.reason]);
    assert.deepEqual(listed(full), [[who.l2, P.L, 'missing'], [who.l4, P.M, 'other_programme']],
        'l2 missing from L; l4 also has a current row in M; not l1 (in the file), l3 (refused row), l5 (unreadable row) or m1 (M not in the file)');
    assert.equal(new Set(full.possibleLeavers.map((x) => x.id)).size, full.possibleLeavers.length, 'each row once');
    assert.deepEqual(full.possibleLeavers.map((x) => x.id), [await rowId(who.l2, P.L), await rowId(who.l4, P.M)]);
    assert.ok(full.possibleLeavers.every((x) => x.openApplications === 0 && x.name && x.programme.code), 'id, name, programme and open applications');
    assert.equal(full.totals.possibleLeavers, 2);
    assert.ok(full.notCompared.programmes.some((p) => p.id === P.M && p.currentRows === 2), 'M is named as not compared, with its current rows');
    assert.ok(!full.notCompared.programmes.some((p) => p.id === P.L), 'L is compared');
    assert.deepEqual(full.notCompared.skipped, []);

    const added = await preview(S1, file, {}, 'add');
    assert.deepEqual(listed(added), [[who.l4, P.M, 'other_programme']], 'add: nobody is missing, the other programme is still listed');
    assert.equal(added.notCompared, null);

    // Nothing is marked by a preview, and the mode is required
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM student_roster WHERE programme_id = ANY($1) AND left_at IS NOT NULL', [[P.L, P.M]])).rows[0].n, 0);
    assert.equal((await buildRosterPreview(pool, { mode: 'everything', semesterId: S1 }, await readRosterFile(file), {})).error[1], 'INVALID_MODE');
});

test('the import stamps rows with the current semester if there is one; without one, the last stamp stays', async () => {
    const code = neptun(66);
    const file = csv([[code, 'Stamp Test', mail('stamp-test'), CODE.L, NAME.L]]);
    await importFile(S2, file);
    assert.deepEqual((await rowsOf(code)).map((r) => r.last_seen_semester_id), [S2]);
    await importFile(null, file);
    assert.deepEqual((await rowsOf(code)).map((r) => r.last_seen_semester_id), [S2], 'no semester: not overwritten with nothing');
    await importFile(null, csv([[neptun(67), 'Stamp None', mail('stamp-none'), CODE.L, NAME.L]]));
    assert.deepEqual((await rowsOf(neptun(67))).map((r) => r.last_seen_semester_id), [null], 'a new row without a semester: no stamp');
});

test('leavers: full marks only the ticked rows (with who and when); an id not on the list, or a list that changed, saves nothing (409)', async () => {
    const admin = await account({ email: mail('roster-admin'), role: 'superadmin' });
    const who = { n1: neptun(70), n2: neptun(71), n3: neptun(72), n4: neptun(73) };
    // Programme M: m1 and l4 from the test above, and these four
    for (const [key, code] of Object.entries(who)) {
        await add(S1, { neptun_code: code, name: `Marked ${key}`, email: mail(`marked-${key}`), programme_id: P.M });
    }
    const rowOf = async (code) => (await pool.query('SELECT id, left_at, left_by FROM student_roster WHERE neptun_code = $1 AND programme_id = $2', [code, P.M])).rows[0];
    const leftInM = async () => (await pool.query('SELECT neptun_code FROM student_roster WHERE programme_id = $1 AND left_at IS NOT NULL ORDER BY neptun_code', [P.M])).rows.map((r) => r.neptun_code);
    // The file: M with n1 only, and a new student n5
    const file = csv([[who.n1, 'Marked n1', mail('marked-n1'), CODE.M, NAME.M], [neptun(74), 'Marked n5', mail('marked-n5'), CODE.M, NAME.M]]);
    const shown = await preview(S1, file, {}, 'full');
    const missingCodes = shown.possibleLeavers.filter((x) => x.programme.id === P.M && x.reason === 'missing').map((x) => x.neptun_code).sort();
    assert.deepEqual(missingCodes, [neptun(63), neptun(64), who.n2, who.n3, who.n4].sort(), 'l4, m1, n2, n3 and n4 are missing from M');
    const n2 = await rowOf(who.n2);
    const n3 = await rowOf(who.n3);
    const n1 = await rowOf(who.n1);

    // An id that is not on the list (n1 is in the file): nothing is saved, not even the new student
    const notListed = await importFile(S1, file, {}, 'full', [n2.id, n1.id], admin.id);
    assert.deepEqual(notListed.error.slice(0, 2), [409, 'PREVIEW_CHANGED']);
    assert.deepEqual(notListed.ids, [n1.id]);
    assert.deepEqual(await leftInM(), [], 'nobody marked');
    assert.deepEqual(await rowsOf(neptun(74)), [], 'the new student was not saved either');
    // add mode lists nobody as missing, so ticking a missing row is refused too
    assert.equal((await importFile(S1, file, {}, 'add', [n2.id], admin.id)).error[1], 'PREVIEW_CHANGED');

    // The list changed after the preview (n3 was marked in the meantime): 409, nothing saved
    await pool.query('UPDATE student_roster SET left_at = now() WHERE id = $1', [n3.id]);
    const changed = await importFile(S1, file, {}, 'full', [n2.id, n3.id], admin.id);
    assert.deepEqual([changed.error[1], changed.ids], ['PREVIEW_CHANGED', [n3.id]]);
    assert.deepEqual(await leftInM(), [who.n3], 'only the one marked in the meantime');
    await pool.query('UPDATE student_roster SET left_at = NULL WHERE id = $1', [n3.id]);

    // Ticked: only n2. The others who were missing (l4, m1, n3, n4) stay current
    const done = await importFile(S1, file, {}, 'full', [n2.id], admin.id);
    assert.equal(done.error, undefined);
    assert.equal(done.summary.left, 1);
    assert.equal(done.summary.added, 1, 'the new student n5');
    assert.deepEqual(await leftInM(), [who.n2]);
    const marked = await rowOf(who.n2);
    assert.ok(marked.left_at instanceof Date);
    assert.equal(marked.left_by, admin.id);

    // An import without leavers marks nobody, in either mode
    const again = await importFile(S1, file, {}, 'full', [], admin.id);
    assert.equal(again.summary.left, 0);
    assert.deepEqual(await leftInM(), [who.n2]);
});

test('returned: a student who left is current again after an import, a manual add or an approved request', async () => {
    const admin = await account({ email: mail('roster-admin-2'), role: 'superadmin' });
    const who = { r1: neptun(80), r2: neptun(81), r3: neptun(82) };
    for (const [key, code] of Object.entries(who)) {
        await add(S1, { neptun_code: code, name: `Returning ${key}`, email: mail(`returning-${key}`), programme_id: P.L });
    }
    const markLeft = (code) => pool.query('UPDATE student_roster SET left_at = now(), left_by = $2 WHERE neptun_code = $1 AND programme_id = $3', [code, admin.id, P.L]);
    const state = async (code) => (await pool.query('SELECT left_at, left_by FROM student_roster WHERE neptun_code = $1 AND programme_id = $2', [code, P.L])).rows[0];
    for (const code of Object.values(who)) await markLeft(code);

    // The import: r1 back (with a new name), counted as returned, not as updated
    const file = csv([[who.r1, 'Returning r1 Again', mail('returning-r1'), CODE.L, NAME.L]]);
    const shown = await preview(S2, file, {});
    const group = shown.groups.find((g) => g.programme.id === P.L);
    assert.deepEqual(group.returnedRows.map((r) => [r.neptun_code, r.before?.name]), [[who.r1, 'Returning r1']]);
    assert.deepEqual([shown.totals.returned, shown.totals.updated, shown.totals.seenAgain], [1, 0, 0]);
    const done = await importFile(S2, file, {});
    assert.deepEqual([done.summary.returned, done.summary.updated, done.summary.seenAgain], [1, 0, 0]);
    assert.deepEqual(await state(who.r1), { left_at: null, left_by: null });
    assert.deepEqual((await rowsOf(who.r1)).map((r) => [r.name, r.last_seen_semester_id]), [['Returning r1 Again', S2]]);

    // By hand, and by an approved request (the same function, source 'request')
    assert.equal((await add(S2, { neptun_code: who.r2, name: 'Returning r2', email: mail('returning-r2'), programme_id: P.L })).outcome, 'returned');
    assert.deepEqual(await state(who.r2), { left_at: null, left_by: null });
    const viaRequest = await inTransaction((client) => addRosterEntry(client, S2, { neptun_code: who.r3, name: 'Returning r3', email: mail('returning-r3'), programme_id: P.L }, { source: 'request' }));
    assert.equal(viaRequest.outcome, 'returned');
    assert.deepEqual(await state(who.r3), { left_at: null, left_by: null });
    assert.equal((await add(S2, { neptun_code: who.r3, name: 'Returning r3', email: mail('returning-r3'), programme_id: P.L })).outcome, 'seen_again', 'once current, only seen again');

    // Back means eligible again
    const student = await account({ neptunCode: who.r1, email: mail('returning-r1') });
    assert.deepEqual((await eligibleProgrammes(pool, student.id, S2)).map((p) => p.id), [P.L]);
});

test('add: an import in mode add marks nobody as left, whoever is missing from the file', async () => {
    const who = { a1: neptun(90), a2: neptun(91) };
    for (const [key, code] of Object.entries(who)) {
        await add(S1, { neptun_code: code, name: `Adding ${key}`, email: mail(`adding-${key}`), programme_id: P.L });
    }
    const done = await importFile(S2, csv([[who.a1, 'Adding a1', mail('adding-a1'), CODE.L, NAME.L]]), {}, 'add');
    assert.equal(done.error, undefined);
    assert.equal(done.summary.left, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM student_roster WHERE programme_id = $1 AND left_at IS NOT NULL AND neptun_code = ANY($2)',
        [P.L, Object.values(who)])).rows[0].n, 0, 'a2 is missing from the file but stays current');
});

test('a student who left: not on the list to apply or save a draft, the rows still shown; with two programmes, leaving one keeps the other', async () => {
    const code = neptun(95);
    await add(S1, { neptun_code: code, name: 'Two Programmes', email: mail('two-programmes'), programme_id: P.L });
    await add(S1, { neptun_code: code, name: 'Two Programmes', email: mail('two-programmes'), programme_id: P.M });
    const student = await account({ neptunCode: code, email: mail('two-programmes') });
    const sorted = (list) => list.map((p) => p.id).sort((a, b) => a - b);

    // Both current, in a later semester too (the stamp is S1): choose one
    assert.deepEqual(sorted((await studentStanding(pool, student.id, S2)).programmes), sorted([{ id: P.L }, { id: P.M }]));
    assert.equal((await chooseProgramme(pool, student.id, S2, undefined)).error[1], 'PROGRAMME_REQUIRED');
    assert.equal((await chooseProgramme(pool, student.id, S2, P.M)).programme.id, P.M);

    // Left L: only M is offered, L is refused; chosen or not, M is the one
    const leave = (programme) => pool.query('UPDATE student_roster SET left_at = now() WHERE neptun_code = $1 AND programme_id = $2', [code, programme]);
    await leave(P.L);
    assert.deepEqual((await eligibleProgrammes(pool, student.id, S2)).map((p) => p.id), [P.M]);
    assert.equal((await chooseProgramme(pool, student.id, S2, P.L)).error[1], 'NOT_ELIGIBLE_FOR_PROGRAMME');
    assert.equal((await chooseProgramme(pool, student.id, S2, undefined)).programme.id, P.M);

    // Left both: not on the list, for a submit and for a draft
    await leave(P.M);
    const standing = await studentStanding(pool, student.id, S2);
    assert.deepEqual([standing.state, standing.programmes], ['not_on_roster', []]);
    assert.equal((await chooseProgramme(pool, student.id, S2, P.M)).error[1], 'NOT_ON_ROSTER');
    assert.equal((await chooseProgramme(pool, student.id, S2, undefined, { required: false })).error[1], 'NOT_ON_ROSTER', 'a draft is refused too');
    // Their rows are still there, marked as left (the profile and the admin see them)
    const rows = await rosterProgrammesOf(pool, student.id);
    assert.deepEqual(sorted(rows), sorted([{ id: P.L }, { id: P.M }]));
    assert.ok(rows.every((r) => r.left_at instanceof Date));
});
