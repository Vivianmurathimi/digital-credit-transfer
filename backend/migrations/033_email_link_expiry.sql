-- 033: the verification and password-reset links expire, and only a hash of their token is stored
-- (login security). Runs in one transaction.
--
--   users.verification_expires   when the verification link stops working (VERIFY_LINK_HOURS, default 24)
--   users.verification_token     from now on the SHA-256 hash (hex) of the token in the email
--   users.reset_password_token   the same; the reset link works RESET_LINK_MINUTES (default 30)
--
-- Like the staff invites (staff_invites.token_hash), a copy of the database never holds a working
-- link: every lookup hashes the token from the link first (utils/tokens.js).
-- Existing data:
--   * open verification links are hashed in place and get 24 hours from now, so a link that was
--     already emailed keeps working (once 033 has run, the .env setting applies to new links)
--   * open reset links are cleared: they were valid for one hour at most, and "Forgot password"
--     sends a new one

CREATE TEMP TABLE m033_counts ON COMMIT DROP AS
SELECT count(*) AS users,
       count(*) FILTER (WHERE verification_token IS NOT NULL) AS verify_links
FROM users;

ALTER TABLE users ADD COLUMN verification_expires TIMESTAMPTZ;

UPDATE users
SET verification_token = encode(sha256(convert_to(verification_token, 'UTF8')), 'hex'),
    verification_expires = now() + interval '24 hours'
WHERE verification_token IS NOT NULL;

UPDATE users
SET reset_password_token = NULL, reset_password_expires = NULL
WHERE reset_password_token IS NOT NULL OR reset_password_expires IS NOT NULL;

COMMENT ON COLUMN users.verification_token IS 'SHA-256 hash (hex) of the token in the verification email (migration 033); NULL once verified.';
COMMENT ON COLUMN users.verification_expires IS 'The verification link stops working at this time (VERIFY_LINK_HOURS after it was sent; migration 033). A new link: POST /api/resend-verification.';
COMMENT ON COLUMN users.reset_password_token IS 'SHA-256 hash (hex) of the token in the password-reset email (migration 033); valid until reset_password_expires (ms since 1970).';

DO $$
DECLARE
    before_users integer; before_links integer; after_users integer; hashed integer; untimed integer; resets integer;
BEGIN
    SELECT users, verify_links INTO before_users, before_links FROM m033_counts;
    SELECT count(*),
           count(*) FILTER (WHERE verification_token ~ '^[0-9a-f]{64}$' AND verification_expires IS NOT NULL),
           count(*) FILTER (WHERE verification_token IS NOT NULL AND verification_expires IS NULL),
           count(*) FILTER (WHERE reset_password_token IS NOT NULL)
    INTO after_users, hashed, untimed, resets FROM users;
    IF after_users <> before_users OR hashed <> before_links OR untimed <> 0 OR resets <> 0 THEN
        RAISE EXCEPTION 'Migration 033: % users before, % after; % verification links before, % hashed, % without expiry; % reset links left',
            before_users, after_users, before_links, hashed, untimed, resets;
    END IF;
END $$;
