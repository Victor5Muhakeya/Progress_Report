ALTER TABLE students
    ADD COLUMN IF NOT EXISTS guardian_name text,
    ADD COLUMN IF NOT EXISTS guardian_phone text;
