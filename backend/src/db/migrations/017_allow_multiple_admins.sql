-- Remove the legacy single-admin design. Migration 002 created a partial
-- UNIQUE INDEX on users(role) WHERE role = 'admin', which limited the
-- installation to AT MOST ONE administrator row. The system now supports
-- multiple administrators created through POST /api/admins (pending invite),
-- so this index must go.
--
-- This is a partial UNIQUE INDEX (verified in pg_indexes: "CREATE UNIQUE
-- INDEX users_at_most_one_admin_uq ON users USING btree (role) WHERE
-- (role = 'admin')"), so it is dropped as an INDEX, not a table constraint.
-- Idempotent: safe to re-run, and safe if the index is already absent.
DROP INDEX IF EXISTS users_at_most_one_admin_uq;

-- Email uniqueness is still enforced and stays case-insensitive: the partial
-- UNIQUE INDEX from 001 already covers lower(email). Re-assert it defensively
-- (no-op if present) so two admin accounts can never share one email.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_indexes
        WHERE schemaname = ANY (current_schemas(false))
          AND tablename = 'users'
          AND indexdef ILIKE 'CREATE UNIQUE INDEX users_email_lower_uq%ON users%lower(email)%'
    ) THEN
        CREATE UNIQUE INDEX users_email_lower_uq
            ON users (lower(email));
    END IF;
END
$$;
