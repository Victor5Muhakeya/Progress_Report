ALTER TABLE users
    ADD COLUMN IF NOT EXISTS display_name text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'users_display_name_nonblank_ck'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT users_display_name_nonblank_ck
                CHECK (display_name IS NULL OR btrim(display_name) <> '');
    END IF;
END
$$;

DO $$
DECLARE
    matching_admin_count integer;
BEGIN
    SELECT count(*)::integer
    INTO matching_admin_count
    FROM users
    WHERE lower(email) = 'gndema94@gmail.com'
      AND role = 'admin';

    IF matching_admin_count <> 1 THEN
        RAISE EXCEPTION
            'Migration 006 requires exactly one administrator matching gndema94@gmail.com; found %.',
            matching_admin_count;
    END IF;
END
$$;

UPDATE users
SET display_name = 'Gift Ndema'
WHERE lower(email) = 'gndema94@gmail.com'
  AND role = 'admin';
