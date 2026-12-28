-- 035: the clean-up of unused evidence files. Runs in one transaction.
--
-- A file is stored in the evidence bucket as soon as the student chooses it. Once a day the background
-- jobs delete files that no submitted application and no draft names and that were uploaded at least
-- UNUSED_FILE_MIN_AGE_DAYS ago (utils/fileCleanup.js). The file itself is gone afterwards; these two
-- tables explain what happened. Both are emptied of rows older than DELETED_FILE_RECORD_RETENTION_DAYS.
--
-- deleted_files: one row per deleted file, written in the same step as the deletion.
--   bucket        the evidence bucket the file was in (MINIO_BUCKET)
--   stored_name   the generated name it was stored under (never the name the student chose)
--   uploader_id   the uploader's user id from the file's metadata; NULL for old files without one.
--                 No foreign key: the record of a deletion stays when the account is removed later.
--   size_bytes    its size
--   uploaded_at   when it was stored, as the storage reported it
--   deleted_at    when it was deleted
-- One row per file (bucket, stored_name): two runs at the same moment can never record it twice.
--
-- file_cleanup_runs: one row per Budapest day on which the clean-up ran. The first job run of the day
-- inserts it; a later run that finds it does nothing, so the clean-up runs at most once a day.
--   checked / kept / deleted   set when the run finishes; empty while it runs, or if it failed

CREATE TABLE deleted_files (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    bucket TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    uploader_id INTEGER,
    size_bytes BIGINT NOT NULL,
    uploaded_at TIMESTAMPTZ NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT deleted_files_once UNIQUE (bucket, stored_name),
    CONSTRAINT deleted_files_name_given CHECK (bucket <> '' AND stored_name <> ''),
    CONSTRAINT deleted_files_uploader_valid CHECK (uploader_id IS NULL OR uploader_id > 0),
    CONSTRAINT deleted_files_size_valid CHECK (size_bytes >= 0)
);

-- The removal of old records
CREATE INDEX deleted_files_deleted_at ON deleted_files (deleted_at);

CREATE TABLE file_cleanup_runs (
    day DATE PRIMARY KEY,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    checked INTEGER,
    kept INTEGER,
    deleted INTEGER,
    CONSTRAINT file_cleanup_runs_counts_valid CHECK (
        (finished_at IS NULL AND checked IS NULL AND kept IS NULL AND deleted IS NULL)
        OR (finished_at IS NOT NULL AND checked >= 0 AND kept >= 0 AND deleted >= 0 AND kept + deleted = checked)
    ),
    CONSTRAINT file_cleanup_runs_end_after_start CHECK (finished_at IS NULL OR finished_at >= started_at)
);

COMMENT ON TABLE deleted_files IS 'One row per evidence file the clean-up deleted (migration 035, utils/fileCleanup.js); removed after DELETED_FILE_RECORD_RETENTION_DAYS.';
COMMENT ON COLUMN deleted_files.stored_name IS 'The generated storage name; the name the student chose is not kept.';
COMMENT ON COLUMN deleted_files.uploader_id IS 'The uploader''s user id from the file''s metadata; NULL for old files without one. No foreign key, so the record outlives the account.';
COMMENT ON COLUMN deleted_files.uploaded_at IS 'When the file was stored, as the storage reported it.';
COMMENT ON TABLE file_cleanup_runs IS 'One row per Budapest day the clean-up ran (at most once a day); the counts are set when the run finishes.';

DO $$
DECLARE
    rows_now integer; checks integer;
BEGIN
    SELECT (SELECT count(*) FROM deleted_files) + (SELECT count(*) FROM file_cleanup_runs) INTO rows_now;
    SELECT count(*) INTO checks FROM pg_constraint
    WHERE (conrelid = 'deleted_files'::regclass
           AND conname IN ('deleted_files_once', 'deleted_files_name_given', 'deleted_files_uploader_valid', 'deleted_files_size_valid'))
       OR (conrelid = 'file_cleanup_runs'::regclass
           AND conname IN ('file_cleanup_runs_counts_valid', 'file_cleanup_runs_end_after_start'));
    IF rows_now <> 0 OR checks <> 6 THEN
        RAISE EXCEPTION 'Migration 035: % rows (expected 0), % of 6 checks', rows_now, checks;
    END IF;
END $$;
