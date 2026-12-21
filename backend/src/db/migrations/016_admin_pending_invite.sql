-- Administrators created through POST /api/admins start in a pending-invite
-- state: no password hash yet, an emailed invite link pending acceptance.
-- password_set marks the transition; the password hash itself is still
-- required as soon as the flag is set, so no fully activated administrator
-- can exist without a usable Argon2id hash.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS password_set boolean;

UPDATE users
SET password_set = (password_hash IS NOT NULL AND btrim(password_hash) <> '')
WHERE password_set IS NULL;

ALTER TABLE users
    ALTER COLUMN password_set SET DEFAULT false,
    ALTER COLUMN password_set SET NOT NULL;

-- Replace the 003 constraint: an administrator is valid either fully
-- activated (password_set with a non-empty hash) or still pending the
-- invite (no hash at all). The constraint is never dropped entirely.
ALTER TABLE users
    DROP CONSTRAINT IF EXISTS users_admin_password_hash_ck;

-- Postgres has no ADD CONSTRAINT IF NOT EXISTS, so guard with a DO block to
-- keep this migration safe to re-run.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'users_admin_password_hash_ck'
          AND conrelid = 'users'::regclass
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT users_admin_password_hash_ck
                CHECK (
                    role <> 'admin'
                    OR (
                        password_set
                        AND password_hash IS NOT NULL
                        AND btrim(password_hash) <> ''
                    )
                    OR password_hash IS NULL AND NOT password_set
                );
    END IF;
END $$;
