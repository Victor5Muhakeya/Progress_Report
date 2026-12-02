ALTER TABLE teacher_subject_assignments
    ADD CONSTRAINT teacher_subject_assignments_id_subject_year_uq
        UNIQUE (id, subject_id, academic_year_id);

DO $$
DECLARE
    constraint_name text;
BEGIN
    FOR constraint_name IN
        SELECT constraints.conname
        FROM pg_constraint AS constraints
        WHERE constraints.conrelid = 'student_subject_marks'::regclass
          AND constraints.contype = 'f'
          AND position(
              'FOREIGN KEY (teacher_subject_assignment_id, class_id, subject_id, academic_year_id)'
              IN pg_get_constraintdef(constraints.oid)
          ) = 1
    LOOP
        EXECUTE format(
            'ALTER TABLE student_subject_marks DROP CONSTRAINT %I',
            constraint_name
        );
    END LOOP;

    FOR constraint_name IN
        SELECT constraints.conname
        FROM pg_constraint AS constraints
        WHERE constraints.conrelid = 'student_subject_marks'::regclass
          AND constraints.contype = 'u'
          AND pg_get_constraintdef(constraints.oid) =
              'UNIQUE (student_id, subject_id, term_id, academic_year_id)'
    LOOP
        EXECUTE format(
            'ALTER TABLE student_subject_marks DROP CONSTRAINT %I',
            constraint_name
        );
    END LOOP;
END
$$;

ALTER TABLE student_subject_marks
    ADD CONSTRAINT student_subject_marks_teacher_assignment_period_fk
        FOREIGN KEY (teacher_subject_assignment_id, subject_id, academic_year_id)
        REFERENCES teacher_subject_assignments (id, subject_id, academic_year_id)
        ON DELETE RESTRICT,
    ADD CONSTRAINT student_subject_marks_student_subject_class_period_uq
        UNIQUE (student_id, subject_id, class_id, term_id, academic_year_id),
    ADD COLUMN position integer
        CHECK (position IS NULL OR position > 0),
    ADD COLUMN grade text GENERATED ALWAYS AS (
        CASE
            WHEN mark >= 85 THEN 'A'
            WHEN mark >= 75 THEN 'B'
            WHEN mark >= 65 THEN 'C'
            WHEN mark >= 50 THEN 'D'
            ELSE 'F'
        END
    ) STORED;

CREATE INDEX student_subject_marks_rank_idx
    ON student_subject_marks (class_id, subject_id, term_id, academic_year_id, mark DESC);

INSERT INTO student_subject_marks
    (student_class_assignment_id, student_id, class_id,
     teacher_subject_assignment_id, subject_id, term_id, academic_year_id,
     mark, teacher_remark, status, updated_by_user_id)
SELECT enrollment.id, saved.student_id, enrollment.class_id,
       assignments.id, saved.subject_id, saved.term_id, saved.academic_year_id,
       saved.mark, saved.teacher_remark, 'submitted', profiles.user_id
FROM teacher_subject_results AS saved
JOIN teacher_profiles AS profiles ON profiles.id = saved.teacher_profile_id
JOIN student_class_assignments AS enrollment
  ON enrollment.student_id = saved.student_id
 AND enrollment.academic_year_id = saved.academic_year_id
 AND enrollment.status = 'active'
JOIN teacher_subject_assignments AS assignments
  ON assignments.teacher_id = saved.teacher_profile_id
 AND assignments.subject_id = saved.subject_id
 AND assignments.academic_year_id = saved.academic_year_id
 AND assignments.term_id = saved.term_id
 AND assignments.is_active
 AND (assignments.class_id IS NULL OR assignments.class_id = enrollment.class_id)
WHERE NOT EXISTS (
    SELECT 1
    FROM student_subject_marks AS existing
    WHERE existing.student_id = saved.student_id
      AND existing.class_id = enrollment.class_id
      AND existing.subject_id = saved.subject_id
      AND existing.term_id = saved.term_id
      AND existing.academic_year_id = saved.academic_year_id
)
ON CONFLICT (student_id, subject_id, class_id, term_id, academic_year_id)
DO NOTHING;

WITH ranked_marks AS (
    SELECT id,
           rank() OVER (
               PARTITION BY class_id, subject_id, term_id, academic_year_id
               ORDER BY mark DESC
           )::integer AS class_position
    FROM student_subject_marks
    WHERE status = 'submitted'
)
UPDATE student_subject_marks AS marks
SET position = ranked_marks.class_position
FROM ranked_marks
WHERE marks.id = ranked_marks.id;

CREATE TABLE student_term_report_summaries (
    student_id uuid NOT NULL,
    class_id uuid NOT NULL,
    academic_year_id uuid NOT NULL,
    term_id uuid NOT NULL,
    expected_subject_count integer NOT NULL CHECK (expected_subject_count >= 0),
    marked_subject_count integer NOT NULL CHECK (marked_subject_count >= 0),
    average_mark numeric(5, 2),
    overall_grade text CHECK (overall_grade IS NULL OR overall_grade IN ('A', 'B', 'C', 'D', 'F')),
    overall_position integer CHECK (overall_position IS NULL OR overall_position > 0),
    status text CHECK (status IS NULL OR status IN ('PASS', 'FAIL')),
    is_complete boolean NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (student_id, class_id, academic_year_id, term_id),
    FOREIGN KEY (student_id, class_id, academic_year_id)
        REFERENCES student_class_assignments (student_id, class_id, academic_year_id)
        ON DELETE RESTRICT,
    FOREIGN KEY (term_id, academic_year_id)
        REFERENCES terms (id, academic_year_id)
        ON DELETE RESTRICT,
    CHECK (marked_subject_count <= expected_subject_count),
    CHECK (
        (average_mark IS NULL AND overall_grade IS NULL AND status IS NULL)
        OR (average_mark IS NOT NULL AND overall_grade IS NOT NULL AND status IS NOT NULL)
    )
);

ALTER TABLE student_subject_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_subject_marks FORCE ROW LEVEL SECURITY;

CREATE POLICY student_subject_marks_admin_read
    ON student_subject_marks
    FOR SELECT
    USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY student_subject_marks_teacher_read
    ON student_subject_marks
    FOR SELECT
    USING (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.id = teacher_subject_assignment_id
              AND assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.is_active
        )
    );

CREATE POLICY student_subject_marks_teacher_insert
    ON student_subject_marks
    FOR INSERT
    WITH CHECK (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.id = teacher_subject_assignment_id
              AND assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = student_subject_marks.class_id)
              AND assignments.term_id = student_subject_marks.term_id
        )
    );

CREATE POLICY student_subject_marks_teacher_update
    ON student_subject_marks
    FOR UPDATE
    USING (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.id = teacher_subject_assignment_id
              AND assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = student_subject_marks.class_id)
              AND assignments.term_id = student_subject_marks.term_id
        )
    )
    WITH CHECK (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.id = teacher_subject_assignment_id
              AND assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = student_subject_marks.class_id)
              AND assignments.term_id = student_subject_marks.term_id
        )
    );

ALTER TABLE student_term_report_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_term_report_summaries FORCE ROW LEVEL SECURITY;

CREATE POLICY student_term_report_summaries_admin_read
    ON student_term_report_summaries
    FOR SELECT
    USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY student_term_report_summaries_admin_write
    ON student_term_report_summaries
    FOR ALL
    USING (current_setting('app.user_role', true) = 'admin')
    WITH CHECK (current_setting('app.user_role', true) = 'admin');

CREATE POLICY student_term_report_summaries_teacher_insert
    ON student_term_report_summaries
    FOR INSERT
    WITH CHECK (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.academic_year_id =
                  student_term_report_summaries.academic_year_id
              AND assignments.term_id = student_term_report_summaries.term_id
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = student_term_report_summaries.class_id)
        )
    );

CREATE POLICY student_term_report_summaries_teacher_update
    ON student_term_report_summaries
    FOR UPDATE
    USING (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.academic_year_id =
                  student_term_report_summaries.academic_year_id
              AND assignments.term_id = student_term_report_summaries.term_id
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = student_term_report_summaries.class_id)
        )
    )
    WITH CHECK (
        current_setting('app.user_role', true) = 'teacher'
        AND EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.teacher_id::text =
                  current_setting('app.teacher_profile_id', true)
              AND assignments.academic_year_id =
                  student_term_report_summaries.academic_year_id
              AND assignments.term_id = student_term_report_summaries.term_id
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = student_term_report_summaries.class_id)
        )
    );
