-- 036: the student list carries over from semester to semester. Runs in one transaction.
--
-- Until now a student could apply for a programme only while their student_roster row was stamped
-- with the semester the application would go to (last_seen_semester_id), so every new semester
-- needed a new import before anyone could apply. From now on a row is simply current until the
-- student leaves the programme:
--
--   left_at   when the row stopped being current (NULL: current). Set when the admin ticks the
--             student as left after an import, or marks the row by hand (Students section).
--   left_by   the admin who marked it; NULL when done by this migration, or once that account is gone
--
-- A student may apply for a programme while its row is current (left_at IS NULL) and the programme
-- is active; the application period rules are unchanged. A row that left becomes current again when
-- the student comes back in an import, a manual add or an approved access request.
--
-- last_seen_semester_id stays, as information only: the last semester whose import (or manual add /
-- approved request) had the row.
--
-- Existing data: rows with no semester stamp could not be used to apply before, so they get
-- left_at = now() (left_by NULL). Every stamped row stays current. Nothing is deleted.

CREATE TEMP TABLE m036_counts ON COMMIT DROP AS
SELECT count(*) AS total,
       count(*) FILTER (WHERE last_seen_semester_id IS NULL) AS unstamped
FROM student_roster;

ALTER TABLE student_roster
    ADD COLUMN left_at TIMESTAMPTZ,
    ADD COLUMN left_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    -- who marked it only makes sense for a row that left
    ADD CONSTRAINT student_roster_left_by_needs_left_at CHECK (left_at IS NOT NULL OR left_by IS NULL);

UPDATE student_roster SET left_at = now() WHERE last_seen_semester_id IS NULL;

-- Who may apply: current rows of a programme
CREATE INDEX student_roster_current_idx ON student_roster (programme_id) WHERE left_at IS NULL;

COMMENT ON TABLE student_roster IS 'Students from Neptun, one row per student and programme. Registration needs the Neptun code and email of the same current row(s); applying needs a current row (left_at IS NULL) of an active programme. Never deleted by an import.';
COMMENT ON COLUMN student_roster.last_seen_semester_id IS 'Information only (since migration 036): the last semester whose import (or manual add / approved request) had this row. Applying does not depend on it.';
COMMENT ON COLUMN student_roster.left_at IS 'When the student left this programme (ticked after an import, or marked by the admin). NULL: current, the student may apply for it. Cleared when the student comes back.';
COMMENT ON COLUMN student_roster.left_by IS 'The admin who marked the row as left; NULL when migration 036 did it, or once that account is gone.';

DO $$
DECLARE
    c record;
    total_after integer; current_rows integer; left_rows integer;
BEGIN
    SELECT * INTO c FROM m036_counts;
    SELECT count(*), count(*) FILTER (WHERE left_at IS NULL), count(*) FILTER (WHERE left_at IS NOT NULL)
      INTO total_after, current_rows, left_rows FROM student_roster;
    IF total_after <> c.total THEN
        RAISE EXCEPTION 'Migration 036: % roster row(s) before, % after', c.total, total_after;
    END IF;
    IF left_rows <> c.unstamped OR current_rows <> c.total - c.unstamped THEN
        RAISE EXCEPTION 'Migration 036: % unstamped row(s) but % marked as left; % current', c.unstamped, left_rows, current_rows;
    END IF;
    RAISE NOTICE 'Migration 036: % roster row(s): % current, % marked as left (they had no semester stamp, so they could not apply before).',
        total_after, current_rows, left_rows;
END $$;
