const express = require('express');
const router = express.Router();
const pool = require('../db');
const verifyToken = require('../middleware/verifyToken');
const requireRole = require('../middleware/requireRole');
const { requireIdParam, jsonField } = require('../utils/validate');
const sendError = require('../utils/sendError');
const inTransaction = require('../utils/transaction');
const { receiveImportFile, MAX_MB } = require('../utils/neptun/readFile');
const { readRosterFile, buildRosterPreview, applyRoster, addRosterEntry, lockRoster, currentSemesterId, IMPORT_MODES } = require('../utils/roster');
const { sendEmailChangedNotice, sendAccessDecision } = require('../utils/rosterEmails');

// The student roster on the admin side (user management Group 1), superadmin only:
//   POST /api/admin/roster/preview                   the import file (mode add | full): what it would change and who
//                                                    may have left (saves nothing)
//   POST /api/admin/roster/import                    the same file, saved (one transaction)
//   POST /api/admin/roster/students                  one student by hand (stamped with the current semester, if any)
//   DELETE /api/admin/roster/:id                     remove one programme row of a student
//   POST /api/admin/roster/:id/leave                 the student left that programme (left_at, left_by)
//   POST /api/admin/roster/:id/return                the student is back: current again
//   GET  /api/admin/access-requests?status=          the queue (open by default)
//   POST /api/admin/access-requests/:id/approve      adds the roster row; emails the person
//   POST /api/admin/access-requests/:id/reject       with a reason; emails the person
// The logic is in utils/roster.js; the emails go after the commit and never undo anything.

const adminOnly = [verifyToken, requireRole('superadmin')];

// The same limit as the admin's other reasons (the error text says it)
const MAX_REASON = 300;
const REQUEST_LIST_LIMIT = 200;
const REQUEST_STATUSES = ['open', 'approved', 'rejected'];

// A refusal from utils/roster.js ({ error: [status, code, message, field], ...extra }), with what
// the screen needs to show it
const sendRefusal = (res, result) => {
    const [status, code, message, field] = result.error;
    const body = { error: message, code };
    if (field) body.field = field;
    for (const key of ['undecided', 'owner', 'neptun_code', 'ids']) if (result[key] !== undefined) body[key] = result[key];
    // ALIAS_TAKEN names the file's programme code as `code`; the response's `code` is the error code
    if (result.owner) body.programmeCode = result.code;
    return res.status(status).json(body);
};
// Runs `work` in a transaction; a refusal it returns undoes everything that ran before it
const inRefusableTransaction = (work) => inTransaction(async (client) => {
    const outcome = await work(client);
    if (outcome && outcome.error) throw Object.assign(new Error('refused'), { refusal: outcome });
    return outcome;
}).catch((err) => { if (err.refusal) return err.refusal; throw err; });

// The admin's answers for the file's ambiguous / unknown programmes: { [code]: { id } | 'skip' }
const readAnswers = (req, res) => {
    const answers = jsonField(req.body.answers);
    if (answers === false) {
        sendError(res, 400, 'INVALID_ANSWER', 'answers must be a JSON object', { field: 'answers' });
        return null;
    }
    return answers || {};
};
// A file that can't be read: the code, the missing columns (MISSING_COLUMNS) and, for the size
// limit, the number for the message (in `errors`, like every field error)
const sendFileError = (res, file) => {
    const { code, message, columns } = file.fileError;
    const params = code === 'FILE_TOO_LARGE' ? { max: MAX_MB } : undefined;
    return res.status(400).json({
        error: message, code, field: 'file', ...(columns ? { columns } : {}),
        errors: [{ field: 'file', code, error: message, ...(params ? { params } : {}) }],
    });
};

// ---------------------------------------------------------------------------------------------
// The import
// ---------------------------------------------------------------------------------------------

// The import's mode (required): 'add' only adds and updates; 'full' also lists the students of the
// file's programmes who are not in it (utils/roster.js, possibleLeavers)
const readMode = (req, res) => {
    const { mode } = req.body;
    if (IMPORT_MODES.includes(mode)) return mode;
    sendError(res, 400, 'INVALID_MODE', 'Choose how to import: add or full', { field: 'mode' });
    return null;
};
// The rows the admin ticked as left in the preview (optional): a JSON array of roster row ids
const readLeavers = (req, res) => {
    const text = req.body.leavers;
    if (text === undefined || text === '') return [];
    let value;
    try { value = JSON.parse(text); } catch { value = null; }
    if (!Array.isArray(value) || !value.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647)) {
        sendError(res, 400, 'INVALID_LEAVERS', 'leavers must be a JSON array of row ids', { field: 'leavers' });
        return null;
    }
    return [...new Set(value)];
};
// The semester the rows are stamped with (information only since migration 036): the current one, or none
const currentSemester = async (db) => {
    const id = await currentSemesterId(db);
    return id ? (await db.query('SELECT id, name, status FROM semesters WHERE id = $1', [id])).rows[0] || null : null;
};

// POST /api/admin/roster/preview (multipart: file, mode, answers?)
router.post('/admin/roster/preview', ...adminOnly, receiveImportFile, async (req, res) => {
    const mode = readMode(req, res);
    if (!mode) return undefined;
    const answers = readAnswers(req, res);
    if (!answers) return undefined;
    try {
        const semester = await currentSemester(pool);
        const file = await readRosterFile(req.file.buffer);
        if (file.fileError) return sendFileError(res, file);
        const preview = await buildRosterPreview(pool, { mode, semesterId: semester ? semester.id : null }, file, answers);
        if (preview.error) return sendRefusal(res, preview);
        return res.json({ success: true, currentSemester: semester, preview });
    } catch (err) {
        console.error('❌ Roster preview error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not read the file');
    }
});

// POST /api/admin/roster/import (multipart: file, mode, hash, answers?, leavers?)
// The same file again: its hash must match the preview the admin confirmed. leavers: the rows of the
// preview's possibleLeavers the admin ticked; if one is no longer on the list, nothing is saved (409).
router.post('/admin/roster/import', ...adminOnly, receiveImportFile, async (req, res) => {
    const mode = readMode(req, res);
    if (!mode) return undefined;
    const answers = readAnswers(req, res);
    if (!answers) return undefined;
    const leavers = readLeavers(req, res);
    if (!leavers) return undefined;
    try {
        const file = await readRosterFile(req.file.buffer);
        if (file.fileError) return sendFileError(res, file);
        if (req.body.hash !== file.hash) return sendError(res, 409, 'PREVIEW_MISMATCH', 'This is not the file that was previewed: preview it again', { field: 'file' });
        const result = await inRefusableTransaction(async (client) => {
            const semester = await currentSemester(client);
            return applyRoster(client, { mode, semesterId: semester ? semester.id : null, leavers }, file, answers, { actorId: req.actor.id });
        });
        if (result.error) return sendRefusal(res, result);
        res.json({ success: true, summary: result.summary });
        // Neptun wins: the new login addresses get a short notice (after the commit)
        for (const notice of result.notices) sendEmailChangedNotice(notice);
        return undefined;
    } catch (err) {
        console.error('❌ Roster import error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not import the file');
    }
});

// ---------------------------------------------------------------------------------------------
// One student by hand; editing a student's rows (the Students section)
// ---------------------------------------------------------------------------------------------

// POST /api/admin/roster/students { neptun_code, name, email, programme_id }
router.post('/admin/roster/students', ...adminOnly, async (req, res) => {
    try {
        const result = await inRefusableTransaction(async (client) => {
            // Migration 036: a current row is enough to apply, so no semester is needed (the stamp is information only)
            const semesterId = await currentSemesterId(client);
            const added = await addRosterEntry(client, semesterId, req.body || {}, { source: 'manual' });
            return added.error ? added : { ...added, semesterId };
        });
        if (result.error) return sendRefusal(res, result);
        return res.status(result.outcome === 'added' ? 201 : 200).json({
            success: true, outcome: result.outcome, semesterId: result.semesterId,
            student: { neptun_code: result.entry.neptun_code, name: result.entry.name, email: result.entry.email, programme_id: result.entry.programme_id },
        });
    } catch (err) {
        console.error('❌ Roster add error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not add the student');
    }
});

// DELETE /api/admin/roster/:id: one programme row of a student. Their applications stay as they
// are; they can no longer start one for that programme. Their account is never touched.
router.delete('/admin/roster/:id', ...adminOnly, requireIdParam('id'), async (req, res) => {
    try {
        const removed = await inTransaction(async (client) => {
            await lockRoster(client);
            return (await client.query('DELETE FROM student_roster WHERE id = $1 RETURNING id', [req.ids.id])).rowCount;
        });
        if (removed === 0) return sendError(res, 404, 'ROSTER_ROW_NOT_FOUND', 'This row is not on the student list');
        return res.json({ success: true });
    } catch (err) {
        console.error('❌ Roster remove error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not remove the row');
    }
});

// POST /api/admin/roster/:id/leave and /return: the student left that programme, or is back. Only the
// row changes (left_at and left_by; /return clears both): applications, drafts and accounts never do.
// A row that left no longer lets the student register or start an application for that programme.
const setLeft = (left) => async (req, res) => {
    try {
        const result = await inTransaction(async (client) => {
            await lockRoster(client);
            const row = (await client.query('SELECT id, left_at FROM student_roster WHERE id = $1 FOR UPDATE', [req.ids.id])).rows[0];
            if (!row) return { error: [404, 'ROSTER_ROW_NOT_FOUND', 'This row is not on the student list'] };
            if (left && row.left_at) return { error: [409, 'ALREADY_LEFT', 'This student has already left this programme'] };
            if (!left && !row.left_at) return { error: [409, 'NOT_LEFT', 'This student is current in this programme'] };
            const saved = (await client.query(
                left
                    ? 'UPDATE student_roster SET left_at = now(), left_by = $2, updated_at = now() WHERE id = $1 RETURNING left_at'
                    : 'UPDATE student_roster SET left_at = NULL, left_by = NULL, updated_at = now() WHERE id = $1 RETURNING left_at',
                left ? [row.id, req.actor.id] : [row.id]
            )).rows[0];
            return { left_at: saved.left_at };
        });
        if (result.error) return sendError(res, result.error[0], result.error[1], result.error[2]);
        return res.json({ success: true, left_at: result.left_at });
    } catch (err) {
        console.error(`❌ Roster ${left ? 'leave' : 'return'} error:`, err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not change the row');
    }
};
router.post('/admin/roster/:id/leave', ...adminOnly, requireIdParam('id'), setLeft(true));
router.post('/admin/roster/:id/return', ...adminOnly, requireIdParam('id'), setLeft(false));

// ---------------------------------------------------------------------------------------------
// Requests for access
// ---------------------------------------------------------------------------------------------

// GET /api/admin/access-requests?status=open|approved|rejected (default open: oldest first; the
// decided ones newest first). Each says whether the Neptun code or the email is known already.
router.get('/admin/access-requests', ...adminOnly, async (req, res) => {
    const status = req.query.status === undefined ? 'open' : req.query.status;
    if (!REQUEST_STATUSES.includes(status)) {
        return sendError(res, 400, 'INVALID_STATUS', `status must be one of ${REQUEST_STATUSES.join(', ')}`, { field: 'status' });
    }
    try {
        const { rows } = await pool.query(
            `SELECT r.id, r.neptun_code, r.name, r.email, r.message, r.language, r.status, r.reject_reason, r.created_at, r.decided_at,
                    d.name AS decided_by_name,
                    p.id AS programme_id, p.code AS programme_code, p.name_hu, p.name_en, p.name_de, p.status AS programme_status,
                    EXISTS (SELECT 1 FROM student_roster sr WHERE sr.neptun_code = r.neptun_code) AS neptun_on_roster,
                    EXISTS (SELECT 1 FROM student_roster sr WHERE sr.neptun_code = r.neptun_code AND sr.programme_id = r.programme_id) AS already_on_programme,
                    EXISTS (SELECT 1 FROM users u WHERE u.neptun_code = r.neptun_code OR u.email = r.email) AS account_exists
             FROM access_requests r
             JOIN programmes p ON p.id = r.programme_id
             LEFT JOIN users d ON d.id = r.decided_by
             WHERE r.status = $1
             ORDER BY CASE WHEN $1 = 'open' THEN r.created_at END ASC, r.decided_at DESC, r.id DESC
             LIMIT ${REQUEST_LIST_LIMIT}`,
            [status]
        );
        res.json({
            success: true,
            requests: rows.map(({ programme_id: id, programme_code: code, name_hu, name_en, name_de, programme_status, ...r }) => ({
                ...r, programme: { id, code, name_hu, name_en, name_de, status: programme_status },
            })),
        });
    } catch (err) {
        console.error('❌ Access request list error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not list the requests');
    }
});

// POST /api/admin/access-requests/:id/approve: the roster row (current; stamped with the current
// semester, if any), with the manual add's checks (an existing student's email is never changed).
// Refused: the request stays open.
router.post('/admin/access-requests/:id/approve', ...adminOnly, requireIdParam('id'), async (req, res) => {
    try {
        const result = await inRefusableTransaction(async (client) => {
            const request = (await client.query('SELECT * FROM access_requests WHERE id = $1 FOR UPDATE', [req.ids.id])).rows[0];
            if (!request) return { error: [404, 'REQUEST_NOT_FOUND', 'Request not found'] };
            if (request.status !== 'open') return { error: [409, 'REQUEST_ALREADY_DECIDED', 'This request has already been decided'] };
            const semesterId = await currentSemesterId(client);
            const added = await addRosterEntry(client, semesterId, request, { source: 'request' });
            if (added.error) return added;
            await client.query("UPDATE access_requests SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1", [request.id, req.actor.id]);
            return { request, outcome: added.outcome };
        });
        if (result.error) return sendRefusal(res, result);
        res.json({ success: true, outcome: result.outcome });
        sendAccessDecision(result.request, 'approved');
        return undefined;
    } catch (err) {
        console.error('❌ Access request approve error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not approve the request');
    }
});

// POST /api/admin/access-requests/:id/reject { reason }: the reason is required and emailed
router.post('/admin/access-requests/:id/reject', ...adminOnly, requireIdParam('id'), async (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) return sendError(res, 400, 'REASON_REQUIRED', 'Give a reason for the rejection', { field: 'reason' });
    if (reason.length > MAX_REASON) {
        return sendError(res, 400, 'REASON_TOO_LONG', `The reason can be at most ${MAX_REASON} characters`, { field: 'reason' });
    }
    try {
        const result = await inRefusableTransaction(async (client) => {
            const request = (await client.query('SELECT * FROM access_requests WHERE id = $1 FOR UPDATE', [req.ids.id])).rows[0];
            if (!request) return { error: [404, 'REQUEST_NOT_FOUND', 'Request not found'] };
            if (request.status !== 'open') return { error: [409, 'REQUEST_ALREADY_DECIDED', 'This request has already been decided'] };
            await client.query(
                "UPDATE access_requests SET status = 'rejected', reject_reason = $2, decided_by = $3, decided_at = now() WHERE id = $1",
                [request.id, reason, req.actor.id]
            );
            return { request };
        });
        if (result.error) return sendRefusal(res, result);
        res.json({ success: true });
        sendAccessDecision(result.request, 'rejected', { reason });
        return undefined;
    } catch (err) {
        console.error('❌ Access request reject error:', err.message);
        return sendError(res, 500, 'SERVER_ERROR', 'Could not reject the request');
    }
});

module.exports = router;
