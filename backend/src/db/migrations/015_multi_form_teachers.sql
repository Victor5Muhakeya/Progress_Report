-- Migration 015 — Allow MULTIPLE form teachers per class.
-- ADDITIVE and BACKWARD-COMPATIBLE ONLY: no table, column, or row is dropped.
--
-- Under migration 014 the table is an append-only revision log with
-- UNIQUE (class_id, academic_year_id, term_id, revision), which limits every
-- revision snapshot to ONE teacher row. This migration:
--   1. drops ONLY that single-teacher-per-snapshot unique constraint
--      (no rows are removed) and replaces it with
--      UNIQUE (class_id, academic_year_id, term_id, teacher_profile_id,
--              revision), which still blocks exact duplicates but allows
--      several teachers to share one revision snapshot;
--   2. adds a membership index for "is this teacher assigned to this class".
--
-- Row-count guarantee: DROP CONSTRAINT touches no rows. Post-condition row
-- count equals the pre-condition count.

DO $$
DECLARE
    constraint_name text;
BEGIN
    SELECT con.conname INTO constraint_name
    FROM pg_constraint AS con
    JOIN pg_class AS rel ON rel.oid = con.conrelid
    JOIN pg_namespace AS nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = current_schema()
      AND rel.relname = 'class_teacher_assignments'
      AND con.contype = 'u'
      AND (
          SELECT string_agg(att.attname, ',' ORDER BY att.attnum)
          FROM unnest(con.conkey) AS key(attnum)
          JOIN pg_attribute AS att
            ON att.attrelid = con.conrelid AND att.attnum = key.attnum
      ) = 'class_id,academic_year_id,term_id,revision';

    IF constraint_name IS NOT NULL THEN
        EXECUTE format(
            'ALTER TABLE class_teacher_assignments DROP CONSTRAINT %I',
            constraint_name
        );
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'class_teacher_assignments_class_year_term_teacher_revision_uq'
    ) THEN
        ALTER TABLE class_teacher_assignments
            ADD CONSTRAINT class_teacher_assignments_class_year_term_teacher_revision_uq
            UNIQUE (class_id, academic_year_id, term_id, teacher_profile_id, revision);
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS class_teacher_assignments_membership_idx
    ON class_teacher_assignments
       (class_id, academic_year_id, term_id, teacher_profile_id);
