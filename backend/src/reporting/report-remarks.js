async function lockRevision(client, namespace, scope) {
    await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [namespace, scope]
    );
}

export async function lockClassTeacherAssignment(client, {
    classId,
    academicYearId,
    termId
}) {
    await lockRevision(
        client,
        "eagles-class-teacher",
        `${classId}:${academicYearId}:${termId}`
    );
}

export async function appendClassTeacherAssignment(client, {
    classId,
    academicYearId,
    termId,
    teacherProfileId,
    assignedByUserId
}) {
    await lockClassTeacherAssignment(client, { classId, academicYearId, termId });
    const { rows } = await client.query(`
        SELECT coalesce(max(revision), 0)::integer + 1 AS revision
        FROM class_teacher_assignments
        WHERE class_id = $1 AND academic_year_id = $2 AND term_id = $3
    `, [classId, academicYearId, termId]);
    const revision = rows[0].revision;
    await client.query(`
        INSERT INTO class_teacher_assignments
            (class_id, academic_year_id, term_id, teacher_profile_id,
             revision, assigned_by_user_id)
        VALUES ($1, $2, $3, $4, $5, $6)
    `, [
        classId,
        academicYearId,
        termId,
        teacherProfileId,
        revision,
        assignedByUserId
    ]);
    return revision;
}

export async function appendStudentReportRemark(client, {
    studentId,
    classId,
    academicYearId,
    termId,
    remarkType,
    remark,
    updatedByUserId
}) {
    const scope = [
        studentId,
        classId,
        academicYearId,
        termId,
        remarkType
    ].join(":");
    await lockRevision(client, "eagles-student-report-remark", scope);
    const { rows } = await client.query(`
        SELECT coalesce(max(revision), 0)::integer + 1 AS revision
        FROM student_report_remarks
        WHERE student_id = $1 AND class_id = $2 AND academic_year_id = $3
          AND term_id = $4 AND remark_type = $5
    `, [studentId, classId, academicYearId, termId, remarkType]);
    const revision = rows[0].revision;
    await client.query(`
        INSERT INTO student_report_remarks
            (student_id, class_id, academic_year_id, term_id, remark_type,
             remark, revision, updated_by_user_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
        studentId,
        classId,
        academicYearId,
        termId,
        remarkType,
        remark,
        revision,
        updatedByUserId
    ]);
    return revision;
}
