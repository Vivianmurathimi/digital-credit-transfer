const crypto = require('crypto');
const { readImportFile } = require('./neptun/readFile');
const { ROSTER_COLUMNS, mapHeader, readRow } = require('./neptun/columns');
const { loadProgrammes, classifyProgramme, normalizeCode, saveAlias, PROGRAMME_CODE } = require('./programmeMatch');
const { domainOf, isValidDomain } = require('./domains');
const { periodFor } = require('./applicationPeriod');

// The student roster (user management Group 1; migration 032): who may register, and for which
// programmes they may apply. Since migration 036 a row is current until the student leaves the
// programme (left_at); the semester stamp (last_seen_semester_id) is information only.
//
//   readRosterFile(buffer)                                 the file's rows, checked; nothing read from the database
//   buildRosterPreview(db, options, file, answers)         what an import would change, grouped by programme, and who
//                                                          may have left; saves nothing (options: { mode, semesterId })
//   applyRoster(client, options, file, answers, opts)      saves it (inside the caller's transaction)
//   addRosterEntry(client, semesterId, input, opts)        one student by hand (or an approved access request)
//   eligibleProgrammes(db, userId, semesterId)             the programmes a student may apply for (current rows)
//
// Rules:
//   - A row is a student AND a programme; it is matched by Neptun code + programme.
//   - Neptun code trimmed and upper case, email trimmed and lower case, the name's spaces tidied.
//   - Name and email belong to the person: one Neptun code has one name and one email everywhere.
//     A change updates all of that student's rows (also in programmes not in the file) and, when
//     they have an account, the account's name and login email (Neptun wins; is_verified stays).
//     The caller emails the new address after the commit (`notices`). Only the import does this:
//     the manual add and an approved request refuse an email that differs from the existing one.
//   - Each programme in the file goes through utils/programmeMatch.js (classifyProgramme). One
//     that is ambiguous or unknown stops the import until the admin maps it to an existing
//     programme (its code is saved as another code of it) or skips its rows. Never creates one.
//   - Every saved row is stamped with the current semester if there is one (last_seen_semester_id,
//     information only since migration 036).
//   - The import has a mode: 'add' (only adds and updates) or 'full' (the file is the whole list of
//     the programmes in it). The preview lists the current rows that may have ended (possibleLeavers):
//       missing          full only: a current row of a programme that is in the file, whose student
//                        is not in the file for that programme (a refused row counts as there)
//       other_programme  both modes: a student in the file with a current row in a programme that is
//                        not among their rows in the file
//     Programmes not in the file, and skipped ones, are not compared (notCompared). The admin ticks who
//     really left; the import marks only those rows (left_at, left_by), never anyone else.
//   - A row that left becomes current again when the student comes back in an import, a manual add
//     or an approved request ("returned"; left_at and left_by are cleared).
//   - Never deletes a roster row and never deactivates an account.
//   - A row is refused (shown as an error, the others still go in) when its email's domain is not
//     on the admin's list, the email belongs to another account (a student with another Neptun
//     code, or staff), or another Neptun code on the roster has it.

const NEPTUN_PATTERN = /^[A-Z0-9]{6}$/;
const MAX_NAME = 200;
const MAX_EMAIL = 255;
const MAX_PROGRAMME_NAME = 200;

const normalizeNeptun = (value) => (typeof value === 'string' ? value.trim().toUpperCase() : '');
const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const normalizePersonName = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

const refusal = (status, code, message, field, extra = {}) => ({ error: [status, code, message, field], ...extra });

/**
 * The person's own fields, as typed or as in the file (already normalised).
 * @returns {null | [code, field]}
 */
const checkPerson = ({ neptun_code: neptun, name, email }) => {
    if (!neptun) return ['MISSING_VALUE', 'neptun_code'];
    if (!NEPTUN_PATTERN.test(neptun)) return ['INVALID_NEPTUN', 'neptun_code'];
    if (!name) return ['MISSING_VALUE', 'name'];
    if (name.length > MAX_NAME) return ['NAME_TOO_LONG', 'name'];
    if (!email) return ['MISSING_VALUE', 'email'];
    if (email.length > MAX_EMAIL || /\s/.test(email) || !isValidDomain(domainOf(email))) return ['INVALID_EMAIL', 'email'];
    return null;
};

// Row numbers as short ranges: [3,4,5,9] -> "3–5, 9"
const rowRanges = (rows) => {
    const sorted = [...rows].filter((r) => r !== null && r !== undefined).sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < sorted.length; i += 1) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
        parts.push(i === j ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
        i = j;
    }
    return parts.join(', ');
};

// ---------------------------------------------------------------------------------------------
// 1. The file
// ---------------------------------------------------------------------------------------------

/**
 * Reads and checks the file. Row errors: { row, code, field, neptun_code? }; a bad row is skipped,
 * it never blocks the others.
 *   - one Neptun code with two names or emails in the file: every row of it is refused (NEPTUN_CONFLICT)
 *   - one email under two Neptun codes: every row of it is refused (EMAIL_CONFLICT)
 *   - the same Neptun code and programme code twice: the first row counts (DUPLICATE_ROW)
 *   - one programme code with two programme names: the first name counts (PROGRAMME_NAME_CONFLICT)
 * @returns {Promise<{ fileError?: object, hash, format, rowCount, programmes: Map, entries: Array, errors: Array }>}
 *   programmes: code -> { code, name } (only codes with a valid row); entries: { row, neptun_code, name, email, programme_code }
 */
const readRosterFile = async (buffer) => {
    let parsed;
    try {
        parsed = await readImportFile(buffer);
    } catch (err) {
        if (err.code) return { fileError: { code: err.code, message: err.message } };
        throw err;
    }
    const { index, missing } = mapHeader(parsed.header, ROSTER_COLUMNS);
    if (missing.length > 0) {
        return { fileError: { code: 'MISSING_COLUMNS', message: `Missing columns: ${missing.join(', ')}`, columns: missing } };
    }

    const errors = [];
    // programme_code: the row's code when it is a valid one (a refused row protects its student from
    // being listed as missing in that programme; without a readable code, in every programme)
    const fail = (row, code, field, neptun, programme) => errors.push({
        row, code, field, ...(neptun ? { neptun_code: neptun } : {}), ...(programme && PROGRAMME_CODE.test(programme) ? { programme_code: programme } : {}),
    });
    const programmeNames = new Map(); // code -> name ('' when the file gives none)
    const seen = new Set();
    let entries = [];
    for (const { rowNumber, cells } of parsed.rows) {
        const r = readRow(cells, index, ROSTER_COLUMNS);
        const entry = {
            row: rowNumber,
            neptun_code: normalizeNeptun(r.neptun_code),
            name: normalizePersonName(r.name),
            email: normalizeEmail(r.email),
            programme_code: normalizeCode(r.programme_code),
        };
        const programmeName = r.programme_name.trim();
        const problem = checkPerson(entry);
        const code = entry.programme_code;
        if (problem) { fail(rowNumber, problem[0], problem[1], entry.neptun_code, code); continue; }
        if (!code) { fail(rowNumber, 'MISSING_VALUE', 'programme_code', entry.neptun_code); continue; }
        if (!PROGRAMME_CODE.test(code)) { fail(rowNumber, 'INVALID_PROGRAMME_CODE', 'programme_code', entry.neptun_code); continue; }
        if (programmeName.length > MAX_PROGRAMME_NAME) { fail(rowNumber, 'NAME_TOO_LONG', 'programme_name', entry.neptun_code, code); continue; }
        const knownName = programmeNames.get(code);
        if (knownName && programmeName && knownName !== programmeName) { fail(rowNumber, 'PROGRAMME_NAME_CONFLICT', 'programme_name', entry.neptun_code, code); continue; }
        const key = `${entry.neptun_code}|${code}`;
        if (seen.has(key)) { fail(rowNumber, 'DUPLICATE_ROW', 'neptun_code', entry.neptun_code, code); continue; }
        seen.add(key);
        if (!knownName) programmeNames.set(entry.programme_code, programmeName);
        entries.push(entry);
    }

    // One person, one name and one email; one email, one person
    const byNeptun = new Map();
    const byEmail = new Map();
    for (const e of entries) {
        byNeptun.set(e.neptun_code, [...(byNeptun.get(e.neptun_code) || []), e]);
        byEmail.set(e.email, [...(byEmail.get(e.email) || []), e]);
    }
    const refused = new Set();
    for (const rows of byNeptun.values()) {
        if (new Set(rows.map((e) => `${e.name}|${e.email}`)).size > 1) {
            for (const e of rows) { refused.add(e); fail(e.row, 'NEPTUN_CONFLICT', 'neptun_code', e.neptun_code, e.programme_code); }
        }
    }
    for (const rows of byEmail.values()) {
        if (new Set(rows.map((e) => e.neptun_code)).size > 1) {
            for (const e of rows) if (!refused.has(e)) { refused.add(e); fail(e.row, 'EMAIL_CONFLICT', 'email', e.neptun_code, e.programme_code); }
        }
    }
    entries = entries.filter((e) => !refused.has(e));

    const programmes = new Map();
    for (const e of entries) if (!programmes.has(e.programme_code)) programmes.set(e.programme_code, { code: e.programme_code, name: programmeNames.get(e.programme_code) || '' });
    errors.sort((a, b) => a.row - b.row);
    return {
        hash: crypto.createHash('sha256').update(buffer).digest('hex'),
        format: parsed.format, rowCount: parsed.rows.length, programmes, entries, errors,
    };
};

// ---------------------------------------------------------------------------------------------
// 2. The file's programmes
// ---------------------------------------------------------------------------------------------

const programmeOf = (p) => ({ id: p.id, code: p.code, name_hu: p.name_hu, name_en: p.name_en, name_de: p.name_de, status: p.status });

/**
 * Each programme of the file: matched, or answered by the admin, or still open.
 * @param {Record<code, { id: number } | 'skip'>} answers
 * @returns {{ error?: Array, groups?: Array }}
 *   group: { code, name, kind, candidates?, decision: 'match' | 'mapped' | 'skip' | null, programme?, saveAlias? }
 */
const resolveRosterProgrammes = (programmes, file, answers = {}) => {
    const groups = [];
    for (const written of file.programmes.values()) {
        const found = classifyProgramme(programmes, { code: written.code, name_hu: written.name || undefined });
        const base = { code: written.code, name: written.name, kind: found.kind };
        if (found.kind === 'match') { groups.push({ ...base, decision: 'match', programme: programmeOf(found.programme) }); continue; }
        const candidates = found.candidates.map((c) => ({ ...programmeOf(c), reasons: c.reasons }));
        const answer = answers?.[written.code];
        if (answer === undefined || answer === null) { groups.push({ ...base, candidates, decision: null }); continue; }
        if (answer === 'skip') { groups.push({ ...base, candidates, decision: 'skip' }); continue; }
        const id = Number(answer?.id);
        if (!answer || typeof answer !== 'object' || !Number.isInteger(id) || id <= 0) {
            return refusal(400, 'INVALID_ANSWER', `The answer for ${written.code} must be a programme or "skip"`, 'answers');
        }
        const target = programmes.find((p) => p.id === id);
        if (!target) return refusal(404, 'PROGRAMME_NOT_FOUND', 'Programme not found', 'answers');
        // The code may only become another code of the chosen programme if no other programme has it
        const owner = programmes.find((p) => p.code.toUpperCase() === written.code || p.aliases.includes(written.code));
        if (owner && owner.id !== target.id) {
            return refusal(409, 'ALIAS_TAKEN', `${written.code} is already the code of ${owner.code}, so it cannot mean ${target.code}`, 'answers', { code: written.code, owner: owner.code });
        }
        groups.push({ ...base, candidates, decision: 'mapped', programme: programmeOf(target), saveAlias: !owner });
    }
    return { groups };
};

// ---------------------------------------------------------------------------------------------
// 3. What the rows would change (shared by the import, the manual add and approved requests)
// ---------------------------------------------------------------------------------------------

/**
 * @param {Array<{ row, neptun_code, name, email, programme_id }>} entries  normalised and checked by checkPerson
 * @returns {Promise<object>} { saves, newRows, updatedRows, returnedRows, unchanged, otherRowsUpdated, accountChanges, people, errors }
 *   returnedRows: rows the student had left (left_at set) that become current again (with `before`
 *   when the name or email changes too); counted only there, not as updated or unchanged
 *   errors: { row, neptun_code, programme_id, code, field }
 */
const planRoster = async (db, entries) => {
    const errors = [];
    const unique = [];
    const seen = new Set();
    for (const e of entries) {
        const key = `${e.neptun_code}|${e.programme_id}`;
        // Two codes of the file that mean the same programme, with the same student in both
        if (seen.has(key)) { errors.push({ row: e.row, neptun_code: e.neptun_code, programme_id: e.programme_id, code: 'DUPLICATE_ROW', field: 'neptun_code' }); continue; }
        seen.add(key);
        unique.push(e);
    }
    const people = new Map();
    for (const e of unique) {
        if (!people.has(e.neptun_code)) people.set(e.neptun_code, { neptun_code: e.neptun_code, name: e.name, email: e.email, entries: [] });
        people.get(e.neptun_code).entries.push(e);
    }
    const neptuns = [...people.keys()];
    const emails = [...new Set(unique.map((e) => e.email))];

    const [rosterRows, accounts, emailOwners, emailOnRoster, domains] = await Promise.all([
        db.query('SELECT id, neptun_code, name, email, programme_id, last_seen_semester_id, left_at FROM student_roster WHERE neptun_code = ANY($1)', [neptuns]),
        db.query("SELECT id, neptun_code, name, email, preferred_language FROM users WHERE role = 'student' AND neptun_code = ANY($1)", [neptuns]),
        db.query('SELECT id, email, role, neptun_code FROM users WHERE email = ANY($1)', [emails]),
        db.query('SELECT DISTINCT neptun_code, email FROM student_roster WHERE email = ANY($1)', [emails]),
        db.query('SELECT domain FROM allowed_domains'),
    ]).then((results) => results.map((r) => r.rows));
    const allowed = new Set(domains.map((d) => d.domain));

    const saves = [];
    const newRows = [];
    const updatedRows = [];
    const returnedRows = [];
    const unchanged = [];
    const otherRowsUpdated = [];
    const accountChanges = [];
    for (const person of people.values()) {
        const { neptun_code: neptun, name, email } = person;
        const owner = emailOwners.find((u) => u.email === email);
        let problem = null;
        if (!allowed.has(domainOf(email))) problem = 'EMAIL_DOMAIN_NOT_ALLOWED';
        else if (owner && !(owner.role === 'student' && owner.neptun_code === neptun)) problem = 'EMAIL_TAKEN_BY_ACCOUNT';
        // Another Neptun code on the roster has this email (and isn't changing it in these rows)
        else if (emailOnRoster.some((r) => r.email === email && r.neptun_code !== neptun && !people.has(r.neptun_code))) problem = 'EMAIL_ON_ROSTER_FOR_OTHER';
        if (problem) {
            for (const e of person.entries) errors.push({ row: e.row, neptun_code: neptun, programme_id: e.programme_id, code: problem, field: 'email' });
            continue;
        }
        const after = { name, email };
        const account = accounts.find((a) => a.neptun_code === neptun);
        if (account && (account.name !== name || account.email !== email)) {
            accountChanges.push({
                userId: account.id, neptun_code: neptun, language: account.preferred_language,
                before: { name: account.name, email: account.email }, after, emailChanged: account.email !== email,
            });
        }
        const theirRows = rosterRows.filter((r) => r.neptun_code === neptun);
        for (const e of person.entries) {
            saves.push(e);
            const existing = theirRows.find((r) => r.programme_id === e.programme_id);
            const item = { row: e.row, neptun_code: neptun, programme_id: e.programme_id, name, email };
            const changed = existing && (existing.name !== name || existing.email !== email);
            if (!existing) newRows.push(item);
            else if (existing.left_at) returnedRows.push({ ...item, left_at: existing.left_at, ...(changed ? { before: { name: existing.name, email: existing.email } } : {}) });
            else if (changed) updatedRows.push({ ...item, before: { name: existing.name, email: existing.email } });
            else unchanged.push(item);
        }
        // Their rows in other programmes follow the person's name and email
        for (const r of theirRows) {
            if (person.entries.some((e) => e.programme_id === r.programme_id)) continue;
            if (r.name !== name || r.email !== email) otherRowsUpdated.push({ neptun_code: neptun, programme_id: r.programme_id, before: { name: r.name, email: r.email }, after });
        }
    }
    return { saves, newRows, updatedRows, returnedRows, unchanged, otherRowsUpdated, accountChanges, people, errors };
};

/**
 * Saves a plan (inside the caller's transaction; the caller rolls back on an error).
 * @returns {Promise<{ error?: Array, summary?: object, notices?: Array }>}
 *   notices: the accounts whose login email changed: { userId, email, name, language } (email the new address after the commit)
 */
const applyPlan = async (client, plan, semesterId, source) => {
    for (const e of plan.saves) {
        await client.query(
            `INSERT INTO student_roster (neptun_code, name, email, programme_id, last_seen_semester_id, source)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT ON CONSTRAINT student_roster_neptun_programme_key
             DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email, updated_at = now(),
                 -- a student who left and is back: current again
                 left_at = NULL, left_by = NULL,
                 -- information only: without a current semester the last one stays
                 last_seen_semester_id = COALESCE(EXCLUDED.last_seen_semester_id, student_roster.last_seen_semester_id)`,
            [e.neptun_code, e.name, e.email, e.programme_id, semesterId, source]
        );
    }
    // The person's other rows (programmes not in these rows): the same name and email
    let otherRowsUpdated = 0;
    for (const person of plan.people.values()) {
        if (!plan.saves.some((e) => e.neptun_code === person.neptun_code)) continue;
        otherRowsUpdated += (await client.query(
            'UPDATE student_roster SET name = $2, email = $3, updated_at = now() WHERE neptun_code = $1 AND (name <> $2 OR email <> $3)',
            [person.neptun_code, person.name, person.email]
        )).rowCount;
    }
    // Neptun wins: the account's name and login email; is_verified is left as it is
    const notices = [];
    for (const change of plan.accountChanges) {
        try {
            await client.query('SAVEPOINT roster_account');
            await client.query(
                "UPDATE users SET name = $2, email = $3 WHERE id = $1 AND role = 'student' AND neptun_code = $4",
                [change.userId, change.after.name, change.after.email, change.neptun_code]
            );
            await client.query('RELEASE SAVEPOINT roster_account');
        } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT roster_account');
            // Taken by another account a moment ago (after the preview): nothing is saved
            if (err.code === '23505' && err.constraint === 'users_email_key') {
                return refusal(409, 'EMAIL_TAKEN_BY_ACCOUNT', `${change.after.email} belongs to another account: preview the file again`, 'email', { neptun_code: change.neptun_code });
            }
            throw err;
        }
        if (change.emailChanged) notices.push({ userId: change.userId, email: change.after.email, name: change.after.name, language: change.language });
    }
    return {
        summary: {
            added: plan.newRows.length, updated: plan.updatedRows.length, returned: plan.returnedRows.length, seenAgain: plan.unchanged.length,
            otherRowsUpdated, accountsUpdated: plan.accountChanges.length, emailsChanged: notices.length, refused: plan.errors.length,
        },
        notices,
    };
};

// ---------------------------------------------------------------------------------------------
// 3b. Who may have left (the preview lists them; the admin ticks who really left)
// ---------------------------------------------------------------------------------------------

const IMPORT_MODES = ['add', 'full'];
// Applications still being decided, counted per roster row in the list of possible leavers
const OPEN_APPLICATION_STATUSES = ['pending', 'needs_info', 'awaiting_committee'];

/**
 * The current rows that may have ended with this file (see the rules at the top). Each row once;
 * missing wins over other_programme. Worked out from the database as it is now: the import itself
 * only adds rows to the file's programmes, so it never changes this list.
 * @param {Array} used     the file's programme groups that are matched or mapped (not skipped)
 * @param {Array} skipped  the skipped groups
 * @returns {Promise<{ possibleLeavers: Array, notCompared: object | null }>}
 *   item: { id, neptun_code, name, programme, reason: 'missing' | 'other_programme', openApplications }
 */
const findPossibleLeavers = async (db, mode, file, used, skipped) => {
    const programmeFor = new Map(used.map((g) => [g.code, g.programme.id]));
    const skippedCodes = new Set(skipped.map((g) => g.code));
    const compared = [...new Set(used.map((g) => g.programme.id))];

    // Who the file has, per programme: its rows, also the refused ones
    const present = new Set();                // `${neptun}|${programmeId}`
    const protectedEverywhere = new Set();    // a refused row whose programme can't be read
    const rowsInSkipped = new Set();          // students with a row in a skipped programme
    const inFile = new Set();                 // students with a valid row of a compared programme
    for (const e of file.entries) {
        if (programmeFor.has(e.programme_code)) {
            present.add(`${e.neptun_code}|${programmeFor.get(e.programme_code)}`);
            inFile.add(e.neptun_code);
        } else if (skippedCodes.has(e.programme_code)) rowsInSkipped.add(e.neptun_code);
    }
    for (const err of file.errors) {
        if (!err.neptun_code) continue;
        if (err.programme_code && programmeFor.has(err.programme_code)) present.add(`${err.neptun_code}|${programmeFor.get(err.programme_code)}`);
        else if (err.programme_code && skippedCodes.has(err.programme_code)) rowsInSkipped.add(err.neptun_code);
        else protectedEverywhere.add(err.neptun_code);
    }

    const { rows } = await db.query(
        `SELECT r.id, r.neptun_code, r.name, r.programme_id,
                p.id AS p_id, p.code, p.name_hu, p.name_en, p.name_de, p.status,
                (SELECT count(*)::int FROM applications a JOIN users u ON u.id = a.student_id
                 WHERE u.neptun_code = r.neptun_code AND u.role = 'student' AND a.programme_id = r.programme_id AND a.status = ANY($4)) AS open_applications
         FROM student_roster r JOIN programmes p ON p.id = r.programme_id
         WHERE r.left_at IS NULL AND (($1 AND r.programme_id = ANY($2)) OR r.neptun_code = ANY($3))
         ORDER BY p.code, r.name, r.neptun_code`,
        [mode === 'full', compared, [...inFile], OPEN_APPLICATION_STATUSES]
    );
    const possibleLeavers = [];
    for (const r of rows) {
        const there = present.has(`${r.neptun_code}|${r.programme_id}`) || protectedEverywhere.has(r.neptun_code);
        if (there) continue;
        let reason = null;
        if (mode === 'full' && compared.includes(r.programme_id)) reason = 'missing';
        // Their row in a skipped programme might be this one: not listed
        else if (inFile.has(r.neptun_code) && !rowsInSkipped.has(r.neptun_code)) reason = 'other_programme';
        if (!reason) continue;
        possibleLeavers.push({
            id: r.id, neptun_code: r.neptun_code, name: r.name,
            programme: { id: r.p_id, code: r.code, name_hu: r.name_hu, name_en: r.name_en, name_de: r.name_de, status: r.status },
            reason, openApplications: r.open_applications,
        });
    }

    // Full mode compares only the file's programmes: the others with current rows, and the skipped ones, are named
    let notCompared = null;
    if (mode === 'full') {
        const others = (await db.query(
            `SELECT p.id, p.code, p.name_hu, p.name_en, p.name_de, p.status, count(*)::int AS current_rows
             FROM student_roster r JOIN programmes p ON p.id = r.programme_id
             WHERE r.left_at IS NULL AND NOT (r.programme_id = ANY($1))
             GROUP BY p.id ORDER BY p.code`,
            [compared]
        )).rows;
        notCompared = {
            programmes: others.map(({ current_rows: currentRows, ...p }) => ({ ...p, currentRows })),
            skipped: skipped.map((g) => ({ code: g.code, name: g.name })),
        };
    }
    return { possibleLeavers, notCompared };
};

// One import, manual add or approval at a time (a second one waits for this one)
const lockRoster = (client) => client.query("SELECT pg_advisory_xact_lock(hashtext('student_roster'))");

// ---------------------------------------------------------------------------------------------
// 4. The import: preview, then apply
// ---------------------------------------------------------------------------------------------

/**
 * What importing this file would change. Saves nothing.
 * @param {{ mode: 'add' | 'full', semesterId: number | null }} options  semesterId: the current semester
 *   the rows are stamped with (information only), or null
 * @param {Record<code, { id } | 'skip'>} answers  the admin's answers for ambiguous / unknown programmes
 * @returns {Promise<object>}  { ready: false, programmes } while a programme is unanswered, else the
 *   preview grouped by programme: { ready: true, groups, skipped, possibleLeavers, notCompared,
 *   accountChanges, otherRowsUpdated, errors, totals }
 */
const buildRosterPreview = async (db, { mode, semesterId = null }, file, answers = {}) => {
    if (!IMPORT_MODES.includes(mode)) return refusal(400, 'INVALID_MODE', 'Choose how to import: add or full', 'mode');
    const programmes = await loadProgrammes(db);
    const resolved = resolveRosterProgrammes(programmes, file, answers);
    if (resolved.error) return resolved;
    const rowsOf = (code) => file.entries.filter((e) => e.programme_code === code).map((e) => e.row);
    const describe = (g) => ({
        code: g.code, name: g.name, kind: g.kind, decision: g.decision, programme: g.programme || null,
        candidates: g.candidates || [], rows: rowsOf(g.code).length, rowRanges: rowRanges(rowsOf(g.code)),
    });
    const base = { hash: file.hash, format: file.format, rows: file.rowCount, mode, semesterId };
    if (resolved.groups.some((g) => !g.decision)) {
        return { ...base, ready: false, programmes: resolved.groups.map(describe), errors: file.errors };
    }

    const used = resolved.groups.filter((g) => g.decision !== 'skip');
    const programmeFor = new Map(used.map((g) => [g.code, g.programme]));
    const entries = file.entries.filter((e) => programmeFor.has(e.programme_code))
        .map((e) => ({ ...e, programme_id: programmeFor.get(e.programme_code).id }));
    const plan = await planRoster(db, entries);

    // Grouped by programme (two codes of the file may mean the same programme)
    const groups = [];
    for (const g of used) {
        let group = groups.find((x) => x.programme.id === g.programme.id);
        if (!group) {
            group = { programme: g.programme, fileCodes: [], newRows: [], updatedRows: [], returnedRows: [], unchanged: 0, errors: [] };
            groups.push(group);
        }
        group.fileCodes.push({ code: g.code, name: g.name, decision: g.decision, aliasToSave: !!g.saveAlias });
    }
    const groupOf = (programmeId) => groups.find((x) => x.programme.id === programmeId);
    for (const r of plan.newRows) groupOf(r.programme_id).newRows.push(r);
    for (const r of plan.updatedRows) groupOf(r.programme_id).updatedRows.push(r);
    for (const r of plan.returnedRows) groupOf(r.programme_id).returnedRows.push(r);
    for (const r of plan.unchanged) groupOf(r.programme_id).unchanged += 1;
    for (const e of plan.errors) groupOf(e.programme_id).errors.push(e);
    const byId = new Map(programmes.map((p) => [p.id, programmeOf(p)]));
    const skippedGroups = resolved.groups.filter((g) => g.decision === 'skip');
    const skipped = skippedGroups.map(describe);
    const { possibleLeavers, notCompared } = await findPossibleLeavers(db, mode, file, used, skippedGroups);

    const preview = {
        ...base, ready: true, groups, skipped, possibleLeavers, notCompared,
        accountChanges: plan.accountChanges,
        otherRowsUpdated: plan.otherRowsUpdated.map((r) => ({ ...r, programme: byId.get(r.programme_id) || null })),
        errors: file.errors,
        aliasesToSave: used.filter((g) => g.saveAlias).map((g) => ({ code: g.code, programme_id: g.programme.id })),
        totals: {
            added: plan.newRows.length, updated: plan.updatedRows.length, returned: plan.returnedRows.length, seenAgain: plan.unchanged.length,
            refused: plan.errors.length + file.errors.length, skipped: skipped.reduce((n, g) => n + g.rows, 0),
            accountsUpdated: plan.accountChanges.length, possibleLeavers: possibleLeavers.length,
        },
    };
    // What applyRoster saves; not enumerable, so it is never sent to the browser with the preview
    Object.defineProperty(preview, 'plan', { value: plan, enumerable: false });
    return preview;
};

/**
 * Saves the import (call inside a transaction; the caller rolls back on an error). Everything is
 * worked out again first, under the roster lock, so what is saved is what the current database and
 * the file say.
 * @param {{ mode, semesterId, leavers?: number[] }} options  leavers: the roster row ids the admin ticked
 *   in the preview's possibleLeavers. Each must still be on the list worked out now, or nothing is
 *   saved (409 PREVIEW_CHANGED); only these rows are marked as left.
 * @param {{ actorId?: number }} opts  who imports (recorded on the programme codes it saves, and as left_by)
 * @returns {Promise<{ error?: Array, summary?: object, notices?: Array }>}
 */
const applyRoster = async (client, { mode, semesterId = null, leavers = [] }, file, answers = {}, { actorId = null } = {}) => {
    await lockRoster(client);
    const preview = await buildRosterPreview(client, { mode, semesterId }, file, answers);
    if (preview.error) return preview;
    if (!preview.ready) {
        const undecided = preview.programmes.filter((g) => !g.decision).map((g) => g.code);
        return refusal(409, 'PROGRAMME_DECISION_NEEDED', `Answer for ${undecided.join(', ')} first: an existing programme or skip`, 'answers', { undecided });
    }
    const onList = new Set(preview.possibleLeavers.map((x) => x.id));
    const notOnList = leavers.filter((id) => !onList.has(id));
    if (notOnList.length > 0) {
        return refusal(409, 'PREVIEW_CHANGED', 'The list of students who may have left has changed: preview the file again', 'leavers', { ids: notOnList });
    }
    let aliasesSaved = 0;
    for (const a of preview.aliasesToSave) {
        const saved = await saveAlias(client, a.programme_id, a.code, actorId);
        if (saved.error) return saved;
        aliasesSaved += saved.added;
    }
    const outcome = await applyPlan(client, preview.plan, semesterId, 'import');
    if (outcome.error) return outcome;
    // Only the ticked rows (all still current: they are on the list just worked out, under the lock)
    const left = leavers.length === 0 ? 0 : (await client.query(
        'UPDATE student_roster SET left_at = now(), left_by = $2, updated_at = now() WHERE id = ANY($1) AND left_at IS NULL',
        [leavers, actorId]
    )).rowCount;
    return {
        summary: { ...outcome.summary, refused: preview.totals.refused, skipped: preview.totals.skipped, aliasesSaved, left },
        notices: outcome.notices,
    };
};

// ---------------------------------------------------------------------------------------------
// 5. One student by hand (the admin's form; an approved access request)
// ---------------------------------------------------------------------------------------------

const ENTRY_REFUSALS = {
    EMAIL_DOMAIN_NOT_ALLOWED: [400, 'This email address is not from an allowed domain'],
    EMAIL_TAKEN_BY_ACCOUNT: [409, 'This email address belongs to another account'],
    EMAIL_ON_ROSTER_FOR_OTHER: [409, 'Another Neptun code on the student list has this email address'],
};

/**
 * Checks the typed fields only (no database): the normalised entry, or a refusal.
 * @param {{ neptun_code, name, email, programme_id }} input
 */
const checkRosterEntry = (input) => {
    const entry = {
        row: null,
        neptun_code: normalizeNeptun(input?.neptun_code),
        name: normalizePersonName(input?.name),
        email: normalizeEmail(input?.email),
        programme_id: Number(input?.programme_id),
    };
    const problem = checkPerson(entry);
    if (problem) return refusal(400, problem[0], `Check the field ${problem[1]}`, problem[1]);
    if (!Number.isInteger(entry.programme_id) || entry.programme_id <= 0) return refusal(400, 'INVALID_PROGRAMME', 'Choose a programme', 'programme_id');
    return { entry };
};

/**
 * Adds one student to the roster for a programme, stamped with the semester (or stamps the row
 * that is there), with the import's checks. Inside a transaction. Unlike the import, it never
 * changes an existing student's email: an email that differs from their account's or their roster
 * rows' is refused (EMAIL_DIFFERS_FROM_EXISTING).
 * @param {{ source?: 'manual' | 'request' }} options
 * @returns {Promise<{ error?: Array, outcome?: 'added' | 'returned' | 'updated' | 'seen_again', summary?, notices? }>}
 *   returned: the student had left this programme and is current again
 */
const addRosterEntry = async (client, semesterId, input, { source = 'manual' } = {}) => {
    const checked = checkRosterEntry(input);
    if (checked.error) return checked;
    const { entry } = checked;
    const programme = (await client.query('SELECT id FROM programmes WHERE id = $1', [entry.programme_id])).rows[0];
    if (!programme) return refusal(404, 'PROGRAMME_NOT_FOUND', 'Programme not found', 'programme_id');
    await lockRoster(client);
    // By hand (or by an approved request) an existing student's email never changes: only the
    // import does that (Neptun wins). A dedicated, logged email change comes later (docs/PLANNED.md).
    const known = (await client.query(
        `SELECT email FROM users WHERE role = 'student' AND neptun_code = $1
         UNION SELECT email FROM student_roster WHERE neptun_code = $1`,
        [entry.neptun_code]
    )).rows;
    if (known.some((k) => k.email !== entry.email)) {
        return refusal(409, 'EMAIL_DIFFERS_FROM_EXISTING', 'This student already has a different email. Email changes are done separately.', 'email');
    }
    const plan = await planRoster(client, [entry]);
    if (plan.errors.length > 0) {
        const { code } = plan.errors[0];
        const [status, message] = ENTRY_REFUSALS[code] || [400, 'This student cannot be added'];
        return refusal(status, code, message, 'email');
    }
    const outcome = await applyPlan(client, plan, semesterId, source);
    if (outcome.error) return outcome;
    const kind = plan.newRows.length ? 'added' : plan.returnedRows.length ? 'returned' : (plan.updatedRows.length ? 'updated' : 'seen_again');
    return { outcome: kind, summary: outcome.summary, notices: outcome.notices, entry };
};

// ---------------------------------------------------------------------------------------------
// 6. Who may apply for what
// ---------------------------------------------------------------------------------------------

/**
 * The current semester for the roster (the manual add and approved requests are stamped with it):
 * the one the application period rule talks about (utils/applicationPeriod.js). null: none.
 */
const currentSemesterId = async (db) => (await periodFor(db)).semester?.id ?? null;

/**
 * The programmes a student may apply for: their current roster rows (left_at IS NULL, migration 036),
 * active programmes only (a hidden one takes no new applications). semesterId is the semester a new
 * application would go to: none, nothing to apply for (the page explains there is no semester).
 * @returns {Promise<Array<{ id, code, name_hu, name_en, name_de }>>}
 */
const eligibleProgrammes = async (db, userId, semesterId) => {
    if (!semesterId) return [];
    return (await db.query(
        `SELECT p.id, p.code, p.name_hu, p.name_en, p.name_de
         FROM users u
         JOIN student_roster r ON r.neptun_code = u.neptun_code
         JOIN programmes p ON p.id = r.programme_id AND p.status = 'active'
         WHERE u.id = $1 AND u.role = 'student' AND r.left_at IS NULL
         ORDER BY p.code`,
        [userId]
    )).rows;
};

/**
 * Where a student stands for new applications (semesterId: the semester a new application would go
 * to; none, nothing to apply for: the callers show the period's own "no semester" state instead):
 *   eligible          a current row of at least one active programme: `programmes` are the ones to choose from
 *   not_on_roster     no current roster row (never on the list, or left every programme)
 *   programme_hidden  current rows, but every such programme is hidden (takes no new applications)
 * @returns {Promise<{ state: 'eligible' | 'not_on_roster' | 'programme_hidden', programmes: Array }>}
 */
const studentStanding = async (db, userId, semesterId) => {
    if (!semesterId) return { state: 'not_on_roster', programmes: [] };
    const rows = (await db.query(
        `SELECT p.id, p.code, p.name_hu, p.name_en, p.name_de, p.status
         FROM users u
         JOIN student_roster r ON r.neptun_code = u.neptun_code
         JOIN programmes p ON p.id = r.programme_id
         WHERE u.id = $1 AND u.role = 'student' AND r.left_at IS NULL
         ORDER BY p.code`,
        [userId]
    )).rows;
    const programmes = rows.filter((p) => p.status === 'active').map(({ status: _, ...p }) => p);
    if (rows.length === 0) return { state: 'not_on_roster', programmes };
    return { state: programmes.length ? 'eligible' : 'programme_hidden', programmes };
};

// The refusals when a student can't start an application (403, with a reason the page explains)
const STANDING_REFUSALS = {
    not_on_roster: [403, 'NOT_ON_ROSTER', 'You are not on the student list, so you cannot start a new application'],
    programme_hidden: [403, 'PROGRAMME_HIDDEN', 'Your programme takes no new applications at the moment'],
};

/**
 * The programme a new application (or draft) is for: the student's choice, which must be one of
 * their eligible programmes for that semester. Nothing chosen: their only eligible programme, or,
 * with several, `required` decides: refused (submit) or null (a draft may not have chosen yet).
 * @returns {Promise<{ error?: Array, programme?: object | null, programmes?: Array }>}
 */
const chooseProgramme = async (db, userId, semesterId, requested, { required = true } = {}) => {
    const standing = await studentStanding(db, userId, semesterId);
    if (standing.state !== 'eligible') return { error: STANDING_REFUSALS[standing.state] };
    if (requested === undefined || requested === null || requested === '') {
        if (standing.programmes.length === 1) return { programme: standing.programmes[0], programmes: standing.programmes };
        if (!required) return { programme: null, programmes: standing.programmes };
        return { error: [400, 'PROGRAMME_REQUIRED', 'Choose the programme you apply for', 'programme_id'] };
    }
    const id = Number(requested);
    const programme = Number.isInteger(id) ? standing.programmes.find((p) => p.id === id) : undefined;
    if (!programme) return { error: [403, 'NOT_ELIGIBLE_FOR_PROGRAMME', 'You cannot apply for this programme', 'programme_id'] };
    return { programme, programmes: standing.programmes };
};

/**
 * Every roster programme of a student (also ones they left), for their profile and the admin:
 * { id, code, names, status, roster_id, left_at, last_seen_semester_id, last_seen_semester_name }.
 */
const rosterProgrammesOf = async (db, userId) => (await db.query(
    `SELECT p.id, p.code, p.name_hu, p.name_en, p.name_de, p.status, r.id AS roster_id, r.left_at,
            r.last_seen_semester_id, s.name AS last_seen_semester_name
     FROM users u
     JOIN student_roster r ON r.neptun_code = u.neptun_code
     JOIN programmes p ON p.id = r.programme_id
     LEFT JOIN semesters s ON s.id = r.last_seen_semester_id
     WHERE u.id = $1 AND u.role = 'student'
     ORDER BY p.code`,
    [userId]
)).rows;

module.exports = {
    NEPTUN_PATTERN, normalizeNeptun, normalizeEmail, normalizePersonName, checkPerson, rowRanges,
    readRosterFile, resolveRosterProgrammes, planRoster, buildRosterPreview, applyRoster, findPossibleLeavers,
    IMPORT_MODES, OPEN_APPLICATION_STATUSES,
    checkRosterEntry, addRosterEntry, lockRoster, currentSemesterId, eligibleProgrammes, rosterProgrammesOf,
    studentStanding, chooseProgramme, STANDING_REFUSALS,
};
