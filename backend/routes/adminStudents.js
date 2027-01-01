const express = require('express');
const router = express.Router();
const pool = require('../db');
const verifyToken = require('../middleware/verifyToken');
const requireRole = require('../middleware/requireRole');
const { requireIdParam } = require('../utils/validate');
const sendError = require('../utils/sendError');
const { semesterEndedSql } = require('../utils/semesters');
const { OPEN_STATUSES } = require('../utils/reviewers');
const { normalizeDomain, isValidDomain } = require('../utils/domains');
const { currentSemesterId } = require('../utils/roster');

// Students and domains (admin round Group 3), superadmin only.
// - Allowed domains: students may register only with an address from a listed domain.
// - Students: search (accounts and students only on the roster), with their roster programmes.
//   Since user management Group 1 a student's programmes are their roster rows: the admin edits
//   them in routes/adminRoster.js (add by hand, remove a row, take it off this semester's list).
//   The old "fix a student's programme" action is gone; its history (student_programme_changes,
//   reason PROGRAMME_CHANGED on withdrawn applications) is kept and still listed.

// Every route: superadmin only
const adminOnly = [verifyToken, requireRole('superadmin')];

const MIN_SEARCH_LENGTH = 2;
const MAX_SEARCH_LENGTH = 100;
const SEARCH_LIMIT = 50;

// ---------------------------------------------------------------------------------------------
// Allowed domains
// ---------------------------------------------------------------------------------------------

// GET /api/admin/domains: the list (empty = no student can register; the dashboard warns)
router.get('/admin/domains', ...adminOnly, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT d.id, d.domain, d.created_at, u.name AS added_by_name
             FROM allowed_domains d LEFT JOIN users u ON u.id = d.added_by ORDER BY d.domain`
        );
        res.json({ success: true, domains: rows });
    } catch (err) {
        console.error('❌ Domain list error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not list the domains');
    }
});

// POST /api/admin/domains { domain }: e.g. "students.example" or "@students.example"
router.post('/admin/domains', ...adminOnly, async (req, res) => {
    const domain = normalizeDomain(req.body?.domain);
    if (!isValidDomain(domain)) {
        return sendError(res, 400, 'INVALID_DOMAIN', 'Enter a domain such as name.example (letters, digits, hyphens and dots)', { field: 'domain' });
    }
    try {
        const { rows } = await pool.query(
            `INSERT INTO allowed_domains (domain, added_by) VALUES ($1, $2)
             ON CONFLICT (domain) DO NOTHING RETURNING id, domain, created_at`,
            [domain, req.actor.id]
        );
        if (rows.length === 0) return sendError(res, 409, 'DOMAIN_EXISTS', 'This domain is already on the list', { field: 'domain' });
        res.status(201).json({ success: true, domain: rows[0] });
    } catch (err) {
        console.error('❌ Add domain error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not add the domain');
    }
});

// DELETE /api/admin/domains/:id: blocks new sign-ups only; existing accounts keep working
router.delete('/admin/domains/:id', ...adminOnly, requireIdParam('id'), async (req, res) => {
    try {
        const { rowCount } = await pool.query('DELETE FROM allowed_domains WHERE id = $1', [req.ids.id]);
        if (rowCount === 0) return sendError(res, 404, 'DOMAIN_NOT_FOUND', 'Domain not found');
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Remove domain error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not remove the domain');
    }
});

// ---------------------------------------------------------------------------------------------
// Students
// ---------------------------------------------------------------------------------------------

// GET /api/admin/students?q=: by name, email or Neptun code (at least 2 characters), at most 50.
// Students with an account AND students only on the roster (not registered yet), one entry per
// Neptun code, each with their roster programmes (user management Group 1): whether each row is
// current (left_at IS NULL, migration 036; the student may apply for it), when and by whom it was
// marked as left, and which semester's list it was last on (information only). currentSemester: the
// semester the application period rule talks about.
router.get('/admin/students', ...adminOnly, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < MIN_SEARCH_LENGTH || q.length > MAX_SEARCH_LENGTH) {
        return sendError(res, 400, 'INVALID_SEARCH', `Search with ${MIN_SEARCH_LENGTH} to ${MAX_SEARCH_LENGTH} characters`, { field: 'q' });
    }
    // LIKE wildcards in the search are taken literally
    const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    try {
        const semesterId = await currentSemesterId(pool);
        const current = semesterId ? (await pool.query('SELECT id, name FROM semesters WHERE id = $1', [semesterId])).rows[0] : null;
        const { rows: people } = await pool.query(
            `WITH found AS (
                 SELECT u.neptun_code FROM users u
                 WHERE u.role = 'student' AND (u.name ILIKE $1 OR u.email ILIKE $1 OR u.neptun_code ILIKE $1)
                 UNION
                 SELECT r.neptun_code FROM student_roster r WHERE r.name ILIKE $1 OR r.email ILIKE $1 OR r.neptun_code ILIKE $1
             ), on_roster AS (
                 SELECT DISTINCT ON (r.neptun_code) r.neptun_code, r.name, r.email
                 FROM student_roster r JOIN found f ON f.neptun_code = r.neptun_code
                 ORDER BY r.neptun_code, r.updated_at DESC
             )
             SELECT f.neptun_code, u.id AS user_id, u.is_verified,
                    COALESCE(u.name, o.name) AS name, COALESCE(u.email, o.email) AS email,
                    CASE WHEN u.id IS NULL THEN 0 ELSE (SELECT count(*)::int FROM applications a
                         WHERE a.student_id = u.id AND a.status = ANY($2) AND NOT ${semesterEndedSql('a')}) END AS open_count,
                    EXISTS (SELECT 1 FROM application_drafts dr WHERE dr.student_id = u.id) AS has_draft
             FROM found f
             LEFT JOIN users u ON u.neptun_code = f.neptun_code AND u.role = 'student'
             LEFT JOIN on_roster o ON o.neptun_code = f.neptun_code
             ORDER BY 4, f.neptun_code LIMIT ${SEARCH_LIMIT}`,
            [pattern, OPEN_STATUSES]
        );
        const { rows: programmes } = await pool.query(
            `SELECT r.id AS roster_id, r.neptun_code, r.last_seen_semester_id, s.name AS last_seen_semester_name, r.source,
                    r.left_at, lb.name AS left_by_name,
                    p.id, p.code, p.name_hu, p.name_en, p.name_de, p.status,
                    (SELECT count(*)::int FROM applications a JOIN users u ON u.id = a.student_id
                     WHERE u.neptun_code = r.neptun_code AND u.role = 'student' AND a.programme_id = r.programme_id AND a.status = ANY($2)) AS open_count
             FROM student_roster r
             JOIN programmes p ON p.id = r.programme_id
             LEFT JOIN semesters s ON s.id = r.last_seen_semester_id
             LEFT JOIN users lb ON lb.id = r.left_by
             WHERE r.neptun_code = ANY($1)
             ORDER BY p.code`,
            [people.map((p) => p.neptun_code), OPEN_STATUSES]
        );
        res.json({
            success: true,
            currentSemester: current || null,
            students: people.map((person) => ({
                ...person,
                registered: person.user_id !== null,
                programmes: programmes.filter((p) => p.neptun_code === person.neptun_code).map(({ neptun_code: _, ...p }) => ({
                    ...p, current: p.left_at === null,
                })),
            })),
        });
    } catch (err) {
        console.error('❌ Student search error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not search the students');
    }
});

// GET /api/admin/students/:id/programme-changes: that student's changes, newest first
router.get('/admin/students/:id/programme-changes', ...adminOnly, requireIdParam('id'), async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT c.id, c.changed_at, c.withdrawn_count, c.draft_removed, u.name AS changed_by_name,
                    op.code AS old_code, op.name_en AS old_name_en, op.name_hu AS old_name_hu, op.name_de AS old_name_de,
                    np.code AS new_code, np.name_en AS new_name_en, np.name_hu AS new_name_hu, np.name_de AS new_name_de
             FROM student_programme_changes c
             LEFT JOIN users u ON u.id = c.changed_by
             LEFT JOIN programmes op ON op.id = c.old_programme_id
             JOIN programmes np ON np.id = c.new_programme_id
             WHERE c.student_id = $1 ORDER BY c.changed_at DESC, c.id DESC`,
            [req.ids.id]
        );
        res.json({
            success: true,
            changes: rows.map((c) => ({
                id: c.id, changed_at: c.changed_at, withdrawn_count: c.withdrawn_count, draft_removed: c.draft_removed, changed_by_name: c.changed_by_name,
                old_programme: c.old_code ? { code: c.old_code, name_en: c.old_name_en, name_hu: c.old_name_hu, name_de: c.old_name_de } : null,
                new_programme: { code: c.new_code, name_en: c.new_name_en, name_hu: c.new_name_hu, name_de: c.new_name_de },
            })),
        });
    } catch (err) {
        console.error('❌ Programme change list error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Could not list the programme changes');
    }
});

module.exports = router;
