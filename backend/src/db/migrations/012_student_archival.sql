-- Idempotent: replace the students status CHECK constraint only when its
-- definition differs. No rows are modified.
DO $$
DECLARE
    current_definition text;
BEGIN
    SELECT pg_get_constraintdef(constraints.oid)
    INTO current_definition
    FROM pg_constraint AS constraints
    WHERE constraints.conrelid = 'students'::regclass
      AND constraints.contype = 'c'
      AND constraints.conname = 'students_status_check';

    IF current_definition IS NULL OR current_definition <>
       'CHECK ((status)::text = ANY ((ARRAY[''active''::character varying, ''inactive''::character varying, ''transferred''::character varying, ''graduated''::character varying, ''archived''::character varying])::text[]))' THEN
        ALTER TABLE students
            DROP CONSTRAINT IF EXISTS students_status_check,
            ADD CONSTRAINT students_status_check
                CHECK (status IN ('active', 'inactive', 'transferred', 'graduated', 'archived'));
    END IF;
END
$$;
