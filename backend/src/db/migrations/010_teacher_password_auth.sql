ALTER TABLE teacher_profiles
    ADD COLUMN IF NOT EXISTS password_hash text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'teacher_profiles_password_hash_format_ck'
    ) THEN
        ALTER TABLE teacher_profiles
            ADD CONSTRAINT teacher_profiles_password_hash_format_ck
                CHECK (
                    password_hash IS NULL
                    OR password_hash ~ '^\$argon2id\$v=19\$m=[0-9]+,t=[0-9]+,p=[0-9]+\$[^$]+\$[^$]+$'
                );
    END IF;
END
$$;
