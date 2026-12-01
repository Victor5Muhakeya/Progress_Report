DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM teacher_profiles
        WHERE btrim(full_name) = ''
    ) THEN
        RAISE EXCEPTION
            'Migration 008 cannot backfill teacher names: blank teacher profile names exist. Review those records, then retry.';
    END IF;
END
$$;

ALTER TABLE teacher_profiles
    ADD COLUMN first_name text,
    ADD COLUMN last_name text,
    ADD COLUMN email text,
    ADD COLUMN status text;

UPDATE teacher_profiles AS profiles
SET first_name = split_part(btrim(profiles.full_name), ' ', 1),
    last_name = nullif(btrim(substr(btrim(profiles.full_name), length(split_part(btrim(profiles.full_name), ' ', 1)) + 1)), ''),
    email = users.email,
    status = CASE WHEN users.is_active THEN 'active' ELSE 'inactive' END
FROM users
WHERE users.id = profiles.user_id;

ALTER TABLE teacher_profiles
    ALTER COLUMN first_name SET NOT NULL,
    ALTER COLUMN email SET NOT NULL,
    ALTER COLUMN status SET NOT NULL,
    ALTER COLUMN status SET DEFAULT 'active',
    ADD CONSTRAINT teacher_profiles_status_ck
        CHECK (status IN ('active', 'inactive'));

CREATE UNIQUE INDEX teacher_profiles_email_lower_uq
    ON teacher_profiles (lower(btrim(email)));

ALTER TABLE teacher_subject_assignments
    ALTER COLUMN class_id DROP NOT NULL,
    ADD COLUMN term_id uuid,
    ADD CONSTRAINT teacher_subject_assignments_term_year_fk
        FOREIGN KEY (term_id, academic_year_id)
        REFERENCES terms (id, academic_year_id)
        ON DELETE RESTRICT;

CREATE UNIQUE INDEX teacher_subject_assignments_period_subject_uq
    ON teacher_subject_assignments (teacher_id, subject_id, academic_year_id, term_id)
    WHERE term_id IS NOT NULL;

CREATE INDEX teacher_subject_assignments_teacher_period_idx
    ON teacher_subject_assignments (teacher_id, academic_year_id, term_id)
    WHERE is_active;

CREATE TABLE teacher_auth_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    teacher_profile_id uuid NOT NULL
        REFERENCES teacher_profiles(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE
        CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    csrf_token_hash text NOT NULL
        CHECK (csrf_token_hash ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (expires_at > created_at),
    CHECK (last_used_at >= created_at)
);

CREATE INDEX teacher_auth_sessions_active_activity_idx
    ON teacher_auth_sessions (last_used_at, expires_at)
    WHERE revoked_at IS NULL;

CREATE TABLE teacher_subject_results (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    teacher_profile_id uuid NOT NULL
        REFERENCES teacher_profiles(id) ON DELETE RESTRICT,
    student_id uuid NOT NULL
        REFERENCES students(id) ON DELETE RESTRICT,
    subject_id uuid NOT NULL
        REFERENCES subjects(id) ON DELETE RESTRICT,
    academic_year_id uuid NOT NULL
        REFERENCES academic_years(id) ON DELETE RESTRICT,
    term_id uuid NOT NULL,
    mark numeric(5, 2) NOT NULL CHECK (mark >= 0 AND mark <= 100),
    position text,
    teacher_remark text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (term_id, academic_year_id)
        REFERENCES terms (id, academic_year_id)
        ON DELETE RESTRICT,
    UNIQUE (student_id, subject_id, academic_year_id, term_id)
);

CREATE INDEX teacher_subject_results_period_student_idx
    ON teacher_subject_results (academic_year_id, term_id, student_id);
