-- 032: the student roster from Neptun and requests for access (user management, Group 1).
-- Runs in one transaction.
--
--   student_roster    one row per student and programme, from the Neptun import, the admin's manual
--                     add, or an approved access request. Registration needs the Neptun code AND the
--                     email of the same row(s); name and programme(s) come from here. A student may
--                     apply for a programme only when its row is stamped with the semester the
--                     application would go to (last_seen_semester_id). Rows are never deleted by an
--                     import; the admin can remove one by hand (Students section).
--   access_requests   someone not on the roster asks to be added (works while logged out). At most
--                     one open request per email and one per Neptun code; a rejection has a reason.
--
-- Existing data:
--   - every student account gets a roster row from its own Neptun code, name, email and programme,
--     stamped with the current semester (the one utils/applicationPeriod.js talks about), so they
--     can keep applying. No semester at all: the rows are unstamped (NOTICE says so).
--   - users.programme_id becomes optional for students: registration stops writing it and, after
--     this group, nothing reads it (to be dropped later, docs/PLANNED.md). The Neptun code stays
--     required for students.
--   - every draft gets data.programme_id = its student's users.programme_id (the programme the
--     draft's courses belong to), unless it has one already.
-- Nothing is dropped.

CREATE TEMP TABLE m032_counts ON COMMIT DROP AS
SELECT (SELECT count(*) FROM users) AS users,
       (SELECT count(*) FROM users WHERE role = 'student') AS students,
       (SELECT count(*) FROM application_drafts) AS drafts,
       (SELECT count(*) FROM application_drafts d JOIN users u ON u.id = d.student_id
         WHERE NOT (d.data ? 'programme_id') AND u.programme_id IS NOT NULL) AS drafts_to_fill;

-- 1. The roster ---------------------------------------------------------------------------------

CREATE TABLE student_roster (
    id SERIAL PRIMARY KEY,
    neptun_code VARCHAR(6) NOT NULL CONSTRAINT student_roster_neptun_format CHECK (neptun_code ~ '^[A-Z0-9]{6}$'),
    name VARCHAR(255) NOT NULL CONSTRAINT student_roster_name_present CHECK (btrim(name) <> ''),
    email VARCHAR(255) NOT NULL CONSTRAINT student_roster_email_normalised CHECK (email = lower(btrim(email)) AND email LIKE '%_@_%'),
    programme_id INTEGER NOT NULL REFERENCES programmes(id) ON DELETE RESTRICT,
    last_seen_semester_id INTEGER REFERENCES semesters(id) ON DELETE RESTRICT,
    source VARCHAR(20) NOT NULL CONSTRAINT student_roster_source CHECK (source IN ('import', 'manual', 'request', 'migration')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT student_roster_neptun_programme_key UNIQUE (neptun_code, programme_id)
);
CREATE INDEX student_roster_email_idx ON student_roster (email);
CREATE INDEX student_roster_programme_idx ON student_roster (programme_id);

COMMENT ON TABLE student_roster IS 'Students from Neptun, one row per student and programme. Registration needs the Neptun code and email of the same row(s); applying needs the programme''s row stamped with the application''s semester. Never deleted by an import.';
COMMENT ON COLUMN student_roster.last_seen_semester_id IS 'The last semester whose import (or manual add / approved request) had this row. Applying for the programme needs it to be the semester the application goes to.';
COMMENT ON COLUMN student_roster.source IS 'Where the row first came from: import, manual (admin), request (approved access request) or migration (an account that existed before the roster).';

-- 2. Requests for access ------------------------------------------------------------------------

CREATE TABLE access_requests (
    id SERIAL PRIMARY KEY,
    neptun_code VARCHAR(6) NOT NULL CONSTRAINT access_requests_neptun_format CHECK (neptun_code ~ '^[A-Z0-9]{6}$'),
    name VARCHAR(255) NOT NULL CONSTRAINT access_requests_name_present CHECK (btrim(name) <> ''),
    email VARCHAR(255) NOT NULL CONSTRAINT access_requests_email_normalised CHECK (email = lower(btrim(email)) AND email LIKE '%_@_%'),
    programme_id INTEGER NOT NULL REFERENCES programmes(id) ON DELETE RESTRICT,
    message TEXT,
    language VARCHAR(2) NOT NULL DEFAULT 'hu',
    status VARCHAR(10) NOT NULL DEFAULT 'open' CONSTRAINT access_requests_status CHECK (status IN ('open', 'approved', 'rejected')),
    reject_reason TEXT,
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT access_requests_decided CHECK ((status = 'open') = (decided_at IS NULL)),
    CONSTRAINT access_requests_reject_reason CHECK (status <> 'rejected' OR (reject_reason IS NOT NULL AND btrim(reject_reason) <> ''))
);
-- One open request per email and per Neptun code; a new one is allowed once it is decided
CREATE UNIQUE INDEX access_requests_open_email_key ON access_requests (email) WHERE status = 'open';
CREATE UNIQUE INDEX access_requests_open_neptun_key ON access_requests (neptun_code) WHERE status = 'open';
CREATE INDEX access_requests_status_idx ON access_requests (status, created_at);

COMMENT ON TABLE access_requests IS 'Requests to be added to the roster, sent while logged out. Approve adds the roster row for the current semester; reject needs a reason. Both email the person.';

-- 3. users.programme_id becomes optional for students ---------------------------------------------

ALTER TABLE users DROP CONSTRAINT users_students_have_profile;
ALTER TABLE users ADD CONSTRAINT users_students_have_profile CHECK (role <> 'student' OR neptun_code IS NOT NULL);
COMMENT ON COLUMN users.programme_id IS 'Not used since migration 032: a student''s programmes are their student_roster rows. Kept for existing data; to be dropped (docs/PLANNED.md).';

-- 4. Existing students join the roster, stamped with the current semester ------------------------
-- The current semester, as utils/applicationPeriod.js chooses it: the active one open now, else the
-- active one opening next, else the active one whose period ended most recently, else the next one
-- still in setup.

CREATE TEMP TABLE m032_current ON COMMIT DROP AS
SELECT id FROM semester_bounds
WHERE status = 'active' OR (status = 'setup' AND opens_at > now())
ORDER BY
    (status = 'active' AND opens_at <= now() AND closes_at > now()) DESC,
    (status = 'active' AND opens_at > now()) DESC,
    (status = 'active') DESC,
    CASE WHEN status = 'active' AND opens_at > now() THEN opens_at END ASC NULLS LAST,
    CASE WHEN status = 'active' THEN closes_at END DESC NULLS LAST,
    opens_at ASC
LIMIT 1;

INSERT INTO student_roster (neptun_code, name, email, programme_id, last_seen_semester_id, source)
SELECT u.neptun_code, u.name, lower(btrim(u.email)), u.programme_id, (SELECT id FROM m032_current), 'migration'
FROM users u
WHERE u.role = 'student' AND u.neptun_code IS NOT NULL AND u.programme_id IS NOT NULL;

-- 5. Drafts name their programme ------------------------------------------------------------------

UPDATE application_drafts d
SET data = d.data || jsonb_build_object('programme_id', u.programme_id)
FROM users u
WHERE u.id = d.student_id AND NOT (d.data ? 'programme_id') AND u.programme_id IS NOT NULL;

-- 6. Checks ---------------------------------------------------------------------------------------

DO $$
DECLARE
    c record;
    users_after integer; roster integer; stamped integer; filled integer; drafts_after integer; semester integer;
BEGIN
    SELECT * INTO c FROM m032_counts;
    SELECT id INTO semester FROM m032_current;
    SELECT count(*) INTO users_after FROM users;
    SELECT count(*), count(last_seen_semester_id) INTO roster, stamped FROM student_roster;
    SELECT count(*) INTO drafts_after FROM application_drafts;
    SELECT count(*) INTO filled FROM application_drafts WHERE data ? 'programme_id';

    IF users_after <> c.users THEN
        RAISE EXCEPTION 'Migration 032: % users before, % after', c.users, users_after;
    END IF;
    -- Every student had a Neptun code and a programme (the old users_students_have_profile rule)
    IF roster <> c.students THEN
        RAISE EXCEPTION 'Migration 032: % student(s) but % roster row(s)', c.students, roster;
    END IF;
    IF drafts_after <> c.drafts OR filled < c.drafts_to_fill THEN
        RAISE EXCEPTION 'Migration 032: drafts % before, % after; % to fill, % with a programme', c.drafts, drafts_after, c.drafts_to_fill, filled;
    END IF;
    IF semester IS NULL THEN
        RAISE NOTICE 'Migration 032: no semester yet, so the % roster row(s) are not stamped: those students can apply once an import or the admin stamps them.', roster;
    ELSIF stamped <> roster THEN
        RAISE EXCEPTION 'Migration 032: % roster row(s), % stamped', roster, stamped;
    END IF;
    RAISE NOTICE 'Migration 032: % student(s) copied to the roster (stamped with semester %), % draft(s) given their programme; users.programme_id is now optional.',
        roster, COALESCE(semester::text, 'none'), c.drafts_to_fill;
END $$;
