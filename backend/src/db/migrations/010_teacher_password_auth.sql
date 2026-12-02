ALTER TABLE teacher_profiles
    ADD COLUMN password_hash text,
    ADD CONSTRAINT teacher_profiles_password_hash_format_ck
        CHECK (
            password_hash IS NULL
            OR password_hash ~ '^\$argon2id\$v=19\$m=[0-9]+,t=[0-9]+,p=[0-9]+\$[^$]+\$[^$]+$'
        );
