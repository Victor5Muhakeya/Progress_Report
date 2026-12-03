ALTER TABLE students
    DROP CONSTRAINT students_status_check,
    ADD CONSTRAINT students_status_check
        CHECK (status IN ('active', 'inactive', 'transferred', 'graduated', 'archived'));
