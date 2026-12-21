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

// Appends a new assignment snapshot revision for a class. A class may hold
// MANY form teachers at once: the copy-forward SELECT carries every teacher on
// the newest existing revision into the new snapshot, and the incoming teacher
// (when present) is written with the same revision. Old rows are never
// modified or deleted. Returns the new revision number.
export async function appendClassTeacherAssignment(client, {
    classId,
    academicYearId,
    termId,
    teacherProfileId,
    assignedByUserId,
    copyCurrent = true,
    excludeTeacherProfileId = null
}) {
    await lockClassTeacherAssignment(client, { classId, academicYearId, termId });
    const { rows } = await client.query(`
        SELECT coalesce(max(revision), 0)::integer + 1 AS revision
        FROM class_teacher_assignments
        WHERE class_id = $1 AND academic_year_id = $2 AND term_id = $3
    `, [classId, academicYearId, termId]);
    const revision = rows[0].revision;
    if (copyCurrent) {
        // Copy-forward: every currently assigned teacher (except the excluded
        // one) is carried into the new snapshot revision. Old rows stay.
        await client.query(`
            INSERT INTO class_teacher_assignments
                (class_id, academic_year_id, term_id, teacher_profile_id,
                 revision, assigned_by_user_id)
            SELECT $1, $2, $3, teacher_profile_id, $4, $5
            FROM class_teacher_assignments
            WHERE class_id = $1
              AND academic_year_id = $2
              AND term_id = $3
              AND revision = $4 - 1
              AND teacher_profile_id IS NOT NULL
              AND ($6::uuid IS NULL OR teacher_profile_id <> $6)
              AND ($7::uuid IS NULL OR teacher_profile_id <> $7)
            GROUP BY teacher_profile_id
        `, [classId, academicYearId, termId, revision, assignedByUserId,
            teacherProfileId ?? null, excludeTeacherProfileId ?? null]);
    }
    if (teacherProfileId !== undefined && teacherProfileId !== null) {
        await client.query(`
            INSERT INTO class_teacher_assignments
                (class_id, academic_year_id, term_id, teacher_profile_id,
                 revision, assigned_by_user_id)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT DO NOTHING
        `, [
            classId,
            academicYearId,
            termId,
            teacherProfileId,
            revision,
            assignedByUserId
        ]);
    }
    return revision;
}

// Removes ONE form teacher from a class by appending a snapshot revision that
// copies every other currently assigned teacher. All other teachers remain
// form teachers of the class; the removed teacher's earlier history is kept.
export async function removeClassTeacherAssignment(client, {
    classId,
    academicYearId,
    termId,
    teacherProfileId,
    assignedByUserId
}) {
    return appendClassTeacherAssignment(client, {
        classId,
        academicYearId,
        termId,
        teacherProfileId: null,
        assignedByUserId,
        copyCurrent: true,
        excludeTeacherProfileId: teacherProfileId
    });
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
