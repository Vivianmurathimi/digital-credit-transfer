-- 034: login sessions on the server (server-side sessions). Runs in one transaction.
--
-- One row per login. The session token (a 30-minute JWT, renewed while the user is active, at most
-- 8 hours after login) carries the row's id as `sid`; every request checks that the row exists, is
-- not ended and belongs to the user (middleware/verifyToken.js). So the server can end a session:
-- logout, a password reset and a deactivation end it at once, not when the token runs out.
--
--   id          random and unguessable (gen_random_uuid, built into PostgreSQL 13+)
--   user_id     whose login it is; an acting admin's session stays the admin's own
--   started_at  the login; the 8-hour limit counts from here
--   ended_at    when the server ended it, with end_reason:
--                 logout          the user logged out (the Log out button, or just before an idle logout)
--                 password_reset  the password was reset, or set again when an invite brought the account back
--                 deactivated     the reviewer was removed or the admin deactivated
--               A session that simply ran out (8 hours, or idle) keeps ended_at empty.
--
-- Old rows (ended, or past the 8-hour limit) are deleted by the background jobs
-- LOGIN_SESSION_RETENTION_DAYS later (utils/loginSessions.js). Deleting a user deletes their rows.
-- Existing tokens have no sid, so after this migration everyone logs in once more.

CREATE TABLE login_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at TIMESTAMPTZ,
    end_reason TEXT,
    CONSTRAINT login_sessions_end_reason_known CHECK (end_reason IN ('logout', 'password_reset', 'deactivated')),
    CONSTRAINT login_sessions_ended_with_reason CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
    CONSTRAINT login_sessions_end_after_start CHECK (ended_at IS NULL OR ended_at >= started_at)
);

-- "End all sessions of this user" looks at the open ones only
CREATE INDEX login_sessions_open_by_user ON login_sessions (user_id) WHERE ended_at IS NULL;
-- The clean-up of old rows
CREATE INDEX login_sessions_started_at ON login_sessions (started_at);
CREATE INDEX login_sessions_ended_at ON login_sessions (ended_at) WHERE ended_at IS NOT NULL;

COMMENT ON TABLE login_sessions IS 'One row per login (migration 034); the session token carries its id as sid, checked on every request.';
COMMENT ON COLUMN login_sessions.started_at IS 'The login; the 8-hour session limit (MAX_SESSION_SECONDS, config/jwt.js) counts from here.';
COMMENT ON COLUMN login_sessions.ended_at IS 'When the server ended the session (logout, password reset, deactivation); NULL while open or when it simply ran out.';
COMMENT ON COLUMN login_sessions.end_reason IS 'logout, password_reset or deactivated; set together with ended_at.';

DO $$
DECLARE
    rows_now integer; checks integer;
BEGIN
    SELECT count(*) INTO rows_now FROM login_sessions;
    SELECT count(*) INTO checks FROM pg_constraint
    WHERE conrelid = 'login_sessions'::regclass
      AND conname IN ('login_sessions_end_reason_known', 'login_sessions_ended_with_reason', 'login_sessions_end_after_start');
    IF rows_now <> 0 OR checks <> 3 THEN
        RAISE EXCEPTION 'Migration 034: % rows (expected 0), % of 3 checks', rows_now, checks;
    END IF;
END $$;
