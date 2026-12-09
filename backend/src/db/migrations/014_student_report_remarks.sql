CREATE TABLE class_teacher_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    class_id uuid NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
    academic_year_id uuid NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
    term_id uuid NOT NULL,
    teacher_profile_id uuid REFERENCES teacher_profiles(id) ON DELETE RESTRICT,
    revision integer NOT NULL CHECK (revision > 0),
    assigned_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (class_id, academic_year_id, term_id, revision),
    FOREIGN KEY (term_id, academic_year_id)
        REFERENCES terms(id, academic_year_id) ON DELETE RESTRICT
);

CREATE INDEX class_teacher_assignments_current_idx
    ON class_teacher_assignments
       (class_id, academic_year_id, term_id, revision DESC);

CREATE TABLE student_report_remarks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id uuid NOT NULL,
    class_id uuid NOT NULL,
    academic_year_id uuid NOT NULL,
    term_id uuid NOT NULL,
    remark_type text NOT NULL CHECK (remark_type IN ('class_teacher', 'principal')),
    remark text NOT NULL CHECK (length(remark) <= 2000),
    revision integer NOT NULL CHECK (revision > 0),
    updated_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        student_id, class_id, academic_year_id, term_id, remark_type, revision
    ),
    FOREIGN KEY (student_id, class_id, academic_year_id)
        REFERENCES student_class_assignments
            (student_id, class_id, academic_year_id) ON DELETE RESTRICT,
    FOREIGN KEY (term_id, academic_year_id)
        REFERENCES terms(id, academic_year_id) ON DELETE RESTRICT
);

CREATE INDEX student_report_remarks_latest_idx
    ON student_report_remarks
       (student_id, class_id, academic_year_id, term_id, remark_type, revision DESC);
