CREATE POLICY student_subject_marks_admin_subject_delete
    ON student_subject_marks
    FOR DELETE
    USING (
        current_setting('app.user_role', true) = 'admin'
        AND subject_id::text = current_setting('app.subject_delete_id', true)
    );
