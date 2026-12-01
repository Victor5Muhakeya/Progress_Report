-- Require the authentication foundation before enabling idle session activity.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM schema_migrations
        WHERE version = '003_auth_security.sql'
    ) THEN
        RAISE EXCEPTION
            'Migration 005 requires migration 003_auth_security.sql to be applied.';
    END IF;
END
$$;

-- Existing sessions receive their creation time as the initial idle activity.
-- The migration does not guess or extend absolute expiry.
ALTER TABLE auth_sessions
    ADD COLUMN last_used_at timestamptz;

UPDATE auth_sessions
SET last_used_at = created_at
WHERE last_used_at IS NULL;

ALTER TABLE auth_sessions
    ALTER COLUMN last_used_at SET NOT NULL,
    ADD CONSTRAINT auth_sessions_last_used_not_before_created_ck
        CHECK (last_used_at >= created_at);

CREATE INDEX auth_sessions_active_activity_idx
    ON auth_sessions (last_used_at, expires_at)
    WHERE revoked_at IS NULL;
