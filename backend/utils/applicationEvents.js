const { getFileOwner } = require('./fileOwner');

// History of each application (migration 007). Events are only ever added: nothing here
// (or anywhere else) updates or deletes them, and the database refuses it too.

// fulfilled_courses_json is jsonb, but older rows may hold a JSON string
const parseList = (value) => {
    if (Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

// Who did something, as the student is told: never a personal name.
// Pass req.actor (the real actor): the superadmin is 'admin', also while acting as a student or
// reviewer (admin round Group 1).
const actorRoleOf = (actor) => (actor.role === 'superadmin' ? 'admin' : actor.role);

/**
 * Adds one step to an application's history. Pass the transaction's client, so the event is
 * saved together with the status change it describes (or not at all).
 * @param {{ query: Function }} db  pool or transaction client
 * @param {{ applicationId: number, kind: string, actorRole: string, actorId?: number|null, status: string,
 *           note?: string|null, reasonCode?: string|null, files?: string[] }} event
 */
const addEvent = (db, { applicationId, kind, actorRole, actorId = null, status, note = null, reasonCode = null, files = [] }) => db.query(
    `INSERT INTO application_events (application_id, kind, actor_role, actor_id, status, note, reason_code, files)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [applicationId, kind, actorRole, actorId, status, note, reasonCode, files]
);

// What a student may see of their applications. An explicit list (never SELECT *), so a new
// internal column (e.g. reviewed_by) can't reach the browser by accident.
// created_at is stored as UTC without a time zone, so it is read "AT TIME ZONE 'UTC'".
// decided_*: the latest step that set the status (request for information, decision,
// withdrawal or automatic rejection): who ("reviewer", "admin", "system", "student") and when.
// final_grade / decision_rationale (reviewer Group 6): the grade of an approval and the reason or note
// given with an approval or rejection (never a reviewer's name).
// semester_name / current_semester (Group 3): the application's semester, and whether that is the
// semester running now; My Status lists the others under "Previous semesters".
//
// The committee (round 2 Group 2), enforced HERE, not only on the screen. While an application
// awaits the committee the student gets "awaiting_committee" and nothing of the reviewer's
// decision: no outcome, grade, reason or note (reviewer_note holds the decision note too), and
// their "decided" step is left out of the history. After the committee: the FINAL status and grade,
// "decided by: committee" and its date; the reason is, when the decision stays (Keep, or Change the
// grade: fixes Part A), the reviewer's reason plus the committee's note, when the decision changes
// only the committee's note (decision_rationale / committee_note). Never the reviewer's own grade.
// Decisions from before the committee existed, and System decisions, are shown as before.
const COMMITTEE_FLOW = "a.committee_state IN ('awaiting', 'kept', 'changed')";
// The history steps a student may see (alias e; a = the application)
const STUDENT_VISIBLE_EVENT = `NOT (e.kind = 'decided' AND ${COMMITTEE_FLOW})`;
const STUDENT_APPLICATION_QUERY = `
    SELECT a.id, a.status, a.target_courses, a.target_course_code, a.fulfilled_courses_json,
           -- the programme it was for (user management Group 1: a student may have several)
           a.programme_id, p.code AS programme_code, p.name_hu AS programme_name_hu, p.name_en AS programme_name_en, p.name_de AS programme_name_de,
           CASE WHEN ${COMMITTEE_FLOW} THEN NULL ELSE a.reviewer_note END AS reviewer_note,
           a.info_deadline, a.created_at AT TIME ZONE 'UTC' AS submitted_at,
           CASE WHEN a.status = 'approved' THEN a.final_grade END AS final_grade,
           CASE WHEN a.status IN ('approved', 'rejected') AND (a.committee_state IS DISTINCT FROM 'changed' OR a.status = a.reviewer_decision) THEN a.decision_rationale END AS decision_rationale,
           CASE WHEN a.committee_state IN ('kept', 'changed') THEN a.committee_note END AS committee_note,
           r.resubmit_count, r.last_resubmitted_at,
           d.actor_role AS decided_by, d.created_at AS decided_at, d.reason_code AS decision_reason,
           sb.name AS semester_name, COALESCE(sb.status = 'active', false) AS current_semester,
           -- The chosen PTE course was hidden or removed later (admin round Group 4): "no longer offered"
           NOT EXISTS (SELECT 1 FROM courses oc WHERE oc.id = a.target_course_id AND oc.status = 'active') AS course_no_longer_offered
    FROM applications a
    JOIN programmes p ON p.id = a.programme_id
    LEFT JOIN semester_bounds sb ON sb.id = a.semester_id
    LEFT JOIN LATERAL (
        SELECT count(*)::int AS resubmit_count, max(e.created_at) AS last_resubmitted_at
        FROM application_events e WHERE e.application_id = a.id AND e.kind = 'replied'
    ) r ON true
    LEFT JOIN LATERAL (
        SELECT CASE WHEN e.kind IN ('committee_kept', 'committee_changed') THEN 'committee' ELSE e.actor_role END AS actor_role,
               e.created_at, e.reason_code
        FROM application_events e
        WHERE e.application_id = a.id AND e.kind IN ('info_requested', 'decided', 'withdrawn', 'auto_rejected', 'committee_kept', 'committee_changed')
          AND ${STUDENT_VISIBLE_EVENT}
        ORDER BY e.created_at DESC, e.id DESC LIMIT 1
    ) d ON true`;

// programmeIds: only those programmes' applications (a reviewer's view, utils/reviewers.js); null = all of them
const listStudentApplications = async (db, studentId, programmeIds = null) => (await db.query(
    `${STUDENT_APPLICATION_QUERY} WHERE a.student_id = $1 AND ($2::int[] IS NULL OR a.programme_id = ANY($2::int[]))
     ORDER BY a.created_at DESC, a.id DESC`, [studentId, programmeIds]
)).rows;

/**
 * One application with everything the student may see, or null when it isn't this student's
 * (another student's application and an id that doesn't exist give the same answer).
 * programmeIds: null unless it's in one of those programmes (a reviewer's view); null = any programme.
 */
const getStudentApplication = async (db, studentId, applicationId, programmeIds = null) => {
    const id = Number(applicationId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;

    const found = await db.query(
        `${STUDENT_APPLICATION_QUERY} WHERE a.id = $1 AND a.student_id = $2 AND ($3::int[] IS NULL OR a.programme_id = ANY($3::int[]))`,
        [id, studentId, programmeIds]
    );
    if (found.rows.length === 0) return null;
    const application = found.rows[0];

    const extra = (await db.query(
        'SELECT institutions, syllabus_reasons FROM applications WHERE id = $1', [id]
    )).rows[0];
    // The conversation in order. actor_id stays on the server. The reviewer's "decided" step of an
    // application in the committee flow is never sent; the committee's step shows as "committee".
    const events = (await db.query(
        `SELECT e.kind, CASE WHEN e.kind IN ('committee_kept', 'committee_changed') THEN 'committee' ELSE e.actor_role END AS actor_role,
                e.status, e.note, e.reason_code, e.files, e.backfilled, e.created_at
         FROM application_events e JOIN applications a ON a.id = e.application_id
         WHERE e.application_id = $1 AND ${STUDENT_VISIBLE_EVENT}
         ORDER BY e.created_at, e.id`, [id]
    )).rows;

    // The names the student gave their files, read from the files themselves
    const courses = parseList(application.fulfilled_courses_json);
    const institutions = Array.isArray(extra.institutions) ? extra.institutions : [];
    const files = new Set([
        ...courses.flatMap((c) => [c.file, c.syllabus_file]),
        ...institutions.map((i) => i.grading_file),
        ...events.flatMap((e) => e.files),
    ].filter((f) => typeof f === 'string' && f));
    const fileNames = {};
    for (const fileName of files) {
        const { exists, ownerId, originalName } = await getFileOwner(fileName);
        if (exists && ownerId === studentId && originalName) fileNames[fileName] = originalName;
    }

    return { ...application, institutions, syllabus_reasons: extra.syllabus_reasons, events, file_names: fileNames };
};

module.exports = { actorRoleOf, addEvent, listStudentApplications, getStudentApplication };
