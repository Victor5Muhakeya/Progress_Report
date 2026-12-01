ALTER TABLE users
    ADD COLUMN display_name text,
    ADD CONSTRAINT users_display_name_nonblank_ck
        CHECK (display_name IS NULL OR btrim(display_name) <> '');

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
