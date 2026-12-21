import { Router } from "express";
import { z } from "zod";
import { getPool } from "../config/database.js";
import {
    createTeacherAuthenticationMiddleware,
    createTeacherCsrfMiddleware
} from "../middleware/teacher-authentication.js";
import { validateRequest } from "../middleware/request-validation.js";
import { withRequestContext } from "../db/request-context.js";
import { gradeForMark, remarkForMark } from "../reporting/grades.js";
import { examinationResultForSubjects } from "../reporting/examination.js";
import { buildAdminReports } from "../reporting/reports.js";
import {
    appendStudentReportRemark,
    lockClassTeacherAssignment
} from "../reporting/report-remarks.js";
import { gradingCriteria } from "../reporting/grading-criteria.js";

const resultEntryQuerySchema = z.object({
    termId: z.uuid().optional(),
    classId: z.uuid().optional(),
    subjectId: z.uuid().optional(),
    includeExaminationResults: z.enum(["true", "false"]).optional()
}).strict();
const teacherReportsQuerySchema = z.object({
    termId: z.uuid(),
    classId: z.uuid()
}).strict();
const classResultRowSchema = z.object({
    studentId: z.uuid(),
    mark: z.number().min(0).max(100),
    remark: z.string().trim().max(1000).optional().default("")
}).strict();
const saveClassResultsSchema = z.object({
    termId: z.uuid(),
    classId: z.uuid(),
    subjectId: z.uuid(),
    rows: z.array(classResultRowSchema).min(1).max(1000)
        .refine(rows => new Set(rows.map(row => row.studentId)).size === rows.length, {
            message: "Each student can appear only once."
        })
}).strict();
const classTeacherRemarkSchema = z.object({
    classId: z.uuid(),
    termId: z.uuid(),
    remark: z.string().trim().max(2000)
}).strict();
const teacherReportRemarkParamsSchema = z.object({
    studentId: z.uuid()
}).strict();
const activePeriodQuery = `
    SELECT years.id AS academic_year_id,
           years.label AS academic_year_label,
           terms.id AS term_id,
           terms.name AS term_name
    FROM academic_years AS years
    JOIN terms ON terms.academic_year_id = years.id
    WHERE years.is_active AND terms.is_open
    LIMIT 1
`;

async function refreshClassTermSummaries(client, { classId, academicYearId, termId }) {
    await client.query(
        "SELECT set_config('app.user_role', 'admin', true)"
    );
    await client.query(`
        WITH enrolled AS (
            SELECT enrollment.student_id, enrollment.class_id
            FROM student_class_assignments AS enrollment
            JOIN students ON students.id = enrollment.student_id
            WHERE enrollment.class_id = $1
              AND enrollment.academic_year_id = $2
              AND enrollment.status = 'active'
              AND students.status = 'active'
        ),
        expected_subjects AS (
            SELECT DISTINCT enrolled.student_id, enrolled.class_id,
                   assignments.subject_id
            FROM enrolled
            JOIN teacher_subject_assignments AS assignments
              ON assignments.academic_year_id = $2
             AND assignments.term_id = $3
             AND assignments.is_active
             AND (assignments.class_id IS NULL OR assignments.class_id = enrolled.class_id)
            JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
        ),
        totals AS (
            SELECT enrolled.student_id, enrolled.class_id,
                   count(DISTINCT expected.subject_id)::integer AS expected_count,
                   count(DISTINCT expected.subject_id)
                       FILTER (WHERE marks.id IS NOT NULL)::integer AS marked_count,
                   max(marks.mark) FILTER (
                       WHERE lower(btrim(subjects.name)) = 'english'
                   ) AS english_mark,
                   count(DISTINCT expected.subject_id) FILTER (
                       WHERE lower(btrim(subjects.name)) <> 'english'
                         AND marks.mark >= 50
                   )::integer AS passing_other_count,
                   round(avg(marks.mark), 2) AS average_mark
            FROM enrolled
            LEFT JOIN expected_subjects AS expected
              ON expected.student_id = enrolled.student_id
             AND expected.class_id = enrolled.class_id
            LEFT JOIN subjects
              ON subjects.id = expected.subject_id
            LEFT JOIN student_subject_marks AS marks
              ON marks.student_id = expected.student_id
             AND marks.class_id = expected.class_id
             AND marks.subject_id = expected.subject_id
             AND marks.academic_year_id = $2
             AND marks.term_id = $3
             AND marks.status = 'submitted'
            GROUP BY enrolled.student_id, enrolled.class_id
        ),
        ranked AS (
            SELECT totals.*,
                   rank() OVER (
                       PARTITION BY class_id
                       ORDER BY average_mark DESC NULLS LAST
                   )::integer AS class_position
            FROM totals
        )
        INSERT INTO student_term_report_summaries
            (student_id, class_id, academic_year_id, term_id,
             expected_subject_count, marked_subject_count, average_mark,
             overall_grade, overall_position, status, is_complete, updated_at)
        SELECT student_id, class_id, $2, $3, expected_count, marked_count,
               average_mark,
               CASE
                   WHEN average_mark >= 85 THEN 'A'
                   WHEN average_mark >= 75 THEN 'B'
                   WHEN average_mark >= 65 THEN 'C'
                   WHEN average_mark >= 50 THEN 'D'
                   WHEN average_mark IS NOT NULL THEN 'F'
                   ELSE NULL
               END,
               CASE WHEN average_mark IS NULL THEN NULL ELSE class_position END,
               CASE
                   WHEN average_mark IS NULL THEN NULL
                   WHEN expected_count > 0
                    AND marked_count = expected_count
                    AND english_mark IS NOT NULL
                   THEN CASE
                       WHEN english_mark >= 50 AND passing_other_count >= 5 THEN 'PASS'
                       ELSE 'FAIL'
                   END
                   WHEN average_mark >= 50 THEN 'PASS'
                   ELSE 'FAIL'
               END,
               expected_count > 0 AND marked_count = expected_count,
               now()
        FROM ranked
        ON CONFLICT (student_id, class_id, academic_year_id, term_id)
        DO UPDATE SET expected_subject_count = EXCLUDED.expected_subject_count,
                      marked_subject_count = EXCLUDED.marked_subject_count,
                      average_mark = EXCLUDED.average_mark,
                      overall_grade = EXCLUDED.overall_grade,
                      overall_position = EXCLUDED.overall_position,
                      status = EXCLUDED.status,
                      is_complete = EXCLUDED.is_complete,
                      updated_at = now()
    `, [classId, academicYearId, termId]);
    await client.query(
        "SELECT set_config('app.user_role', 'teacher', true)"
    );
}

export function createTeacherRouter({
    poolProvider = getPool,
    appConfig = { nodeEnv: "development" }
} = {}) {
    const router = Router();
    const authenticate = createTeacherAuthenticationMiddleware({
        poolProvider,
        nodeEnv: appConfig.nodeEnv
    });
    const requireCsrf = createTeacherCsrfMiddleware();

    router.get("/me", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            SELECT profiles.id, profiles.first_name AS "firstName",
                   profiles.last_name AS "lastName", profiles.email,
                   profiles.full_name AS "displayName",
                   profiles.phone, profiles.staff_id AS "staffId",
                   years.id AS "academicYearId", years.label AS "academicYear",
                   terms.id AS "termId", terms.name AS "term"
            FROM teacher_profiles AS profiles
            LEFT JOIN academic_years AS years ON years.is_active
            LEFT JOIN terms
                ON terms.academic_year_id = years.id AND terms.is_open
            WHERE profiles.id = $1 AND profiles.status = 'active'
            LIMIT 1
        `, [request.teacherAuth.teacherProfileId]);
        const profile = rows[0];
        if (!profile) return response.status(404).json({ error: "Teacher profile not found." });
        return response.json({
            teacherProfile: {
                id: profile.id,
                firstName: profile.firstName,
                lastName: profile.lastName,
                name: profile.displayName ||
                    [profile.firstName, profile.lastName].filter(Boolean).join(" "),
                email: profile.email,
                phone: profile.phone,
                staffId: profile.staffId
            },
            academicYear: profile.academicYearId
                ? { id: profile.academicYearId, label: profile.academicYear }
                : null,
            term: profile.termId
                ? { id: profile.termId, name: profile.term }
                : null
        });
    });

    router.get("/result-entry", authenticate,
        validateRequest({ query: resultEntryQuerySchema }),
        async (request, response) => {
            const pool = poolProvider();
            const filters = request.validated.query;
            const result = await withRequestContext(pool, {
                role: "teacher",
                teacherProfileId: request.teacherAuth.teacherProfileId
            }, async client => {
                const { rows: terms } = await client.query(`
                    SELECT years.id AS "academicYearId", years.label AS "academicYear",
                           years.is_active AS "isActiveYear", terms.id AS "termId",
                           terms.name AS "termName", terms.is_open AS "isOpen"
                    FROM terms
                    JOIN academic_years AS years ON years.id = terms.academic_year_id
                    ORDER BY years.starts_on DESC NULLS LAST, years.label DESC,
                             terms.starts_on, terms.name
                `);
                const defaultPeriod = terms.find(item =>
                    item.academicYear.replace(/\s+/g, "") === "2026/2027" &&
                    item.termName.trim().toLowerCase() === "term 1"
                );
                const period = filters.termId
                    ? terms.find(item => item.termId === filters.termId)
                    : defaultPeriod ||
                        terms.find(item => item.isActiveYear && item.isOpen) ||
                        terms[0];
                if (filters.termId && !period) {
                    return { error: "Reporting term not found.", status: 404 };
                }
                const selectedPeriod = period ? {
                    academicYearId: period.academicYearId,
                    academicYear: period.academicYear,
                    termId: period.termId,
                    termName: period.termName,
                    isOpen: period.isOpen
                } : null;
                let classes = [];
                let subjects = [];
                let students = [];
                let examinationResults = [];
                let classTeacherRemarks = null;

                if (selectedPeriod) {
                    const { rows: classRows } = await client.query(`
                        SELECT classes.id, classes.name,
                               classes.form_number AS "formNumber", classes.stream,
                               count(DISTINCT enrollment.student_id)::integer AS "studentCount"
                        FROM classes
                        JOIN student_class_assignments AS enrollment
                          ON enrollment.class_id = classes.id
                         AND enrollment.academic_year_id = $2
                         AND enrollment.status = 'active'
                        JOIN students ON students.id = enrollment.student_id
                                     AND students.status = 'active'
                        WHERE classes.is_active
                          AND (
                              EXISTS (
                                  SELECT 1
                                  FROM teacher_subject_assignments AS assignments
                                  JOIN subjects ON subjects.id = assignments.subject_id
                                               AND subjects.is_active
                                  WHERE assignments.teacher_id = $1
                                    AND assignments.academic_year_id = $2
                                    AND assignments.term_id = $3
                                    AND assignments.is_active
                                    AND (assignments.class_id IS NULL OR
                                         assignments.class_id = classes.id)
                              )
                              OR EXISTS (
                                  SELECT 1
                                  FROM class_teacher_assignments AS assigned
                                  WHERE assigned.class_id = classes.id
                                    AND assigned.academic_year_id = $2
                                    AND assigned.term_id = $3
                                    AND assigned.teacher_profile_id = $1
                                    AND assigned.revision = (
                                        SELECT max(latest.revision)
                                        FROM class_teacher_assignments AS latest
                                        WHERE latest.class_id = classes.id
                                          AND latest.academic_year_id = $2
                                          AND latest.term_id = $3
                                    )
                              )
                          )
                        GROUP BY classes.id
                        ORDER BY classes.form_number, classes.stream, classes.name
                    `, [
                        request.teacherAuth.teacherProfileId,
                        selectedPeriod.academicYearId,
                        selectedPeriod.termId
                    ]);
                    classes = classRows;
                    if (filters.classId) {
                        const selectedClass = classes.find(item => item.id === filters.classId);
                        if (!selectedClass) {
                            return { error: "Class is not assigned to this teacher.", status: 403 };
                        }
                        const { rows: subjectRows } = await client.query(`
                            SELECT DISTINCT subjects.id, subjects.name
                            FROM teacher_subject_assignments AS assignments
                            JOIN subjects ON subjects.id = assignments.subject_id
                                         AND subjects.is_active
                            WHERE assignments.teacher_id = $1
                              AND assignments.academic_year_id = $2
                              AND assignments.term_id = $3
                              AND assignments.is_active
                              AND (assignments.class_id IS NULL OR
                                   assignments.class_id = $4)
                            ORDER BY subjects.name
                        `, [
                            request.teacherAuth.teacherProfileId,
                            selectedPeriod.academicYearId,
                            selectedPeriod.termId,
                            filters.classId
                        ]);
                        subjects = subjectRows;
                        if (filters.subjectId &&
                            !subjects.some(item => item.id === filters.subjectId)) {
                            return { error: "Subject is not assigned to this teacher for the selected class.", status: 403 };
                        }
                        if (filters.subjectId) {
                            const { rows: studentRows } = await client.query(`
                                SELECT students.id, students.full_name AS "fullName",
                                       students.admission_number AS "admissionNumber",
                                       marks.mark, marks.grade, marks.position,
                                       marks.teacher_remark AS remark
                                FROM student_class_assignments AS enrollment
                                JOIN students ON students.id = enrollment.student_id
                                             AND students.status = 'active'
                                LEFT JOIN student_subject_marks AS marks
                                  ON marks.student_id = enrollment.student_id
                                 AND marks.class_id = enrollment.class_id
                                 AND marks.subject_id = $3
                                 AND marks.academic_year_id = enrollment.academic_year_id
                                 AND marks.term_id = $4
                                 AND marks.status = 'submitted'
                                WHERE enrollment.class_id = $1
                                  AND enrollment.academic_year_id = $2
                                  AND enrollment.status = 'active'
                                ORDER BY students.full_name, students.admission_number
                            `, [
                                filters.classId,
                                selectedPeriod.academicYearId,
                                filters.subjectId,
                                selectedPeriod.termId
                            ]);
                            students = studentRows.map(student => ({
                                ...student,
                                autoRemark: student.mark === null
                                    ? ""
                                    : remarkForMark(Number(student.mark))
                            }));
                        }
                        // Any assigned form teacher of the class may edit the
                        // class-teacher remarks.
                        const { rows: classTeacherRows } = await client.query(`
                            SELECT 1
                            FROM class_teacher_assignments
                            WHERE class_id = $1
                              AND academic_year_id = $2
                              AND term_id = $3
                              AND teacher_profile_id = $4
                              AND revision = (
                                  SELECT max(latest.revision)
                                  FROM class_teacher_assignments AS latest
                                  WHERE latest.class_id = class_teacher_assignments.class_id
                                    AND latest.academic_year_id = class_teacher_assignments.academic_year_id
                                    AND latest.term_id = class_teacher_assignments.term_id
                              )
                            LIMIT 1
                        `, [
                            filters.classId,
                            selectedPeriod.academicYearId,
                            selectedPeriod.termId,
                            request.teacherAuth.teacherProfileId
                        ]);
                        if (classTeacherRows[0]) {
                            const { rows: remarkStudents } = await client.query(`
                                SELECT students.id, students.full_name AS "fullName",
                                       students.admission_number AS "admissionNumber",
                                       coalesce(latest_remark.remark, '') AS remark
                                FROM student_class_assignments AS enrollment
                                JOIN students ON students.id = enrollment.student_id
                                LEFT JOIN LATERAL (
                                    SELECT remarks.remark
                                    FROM student_report_remarks AS remarks
                                    WHERE remarks.student_id = enrollment.student_id
                                      AND remarks.class_id = enrollment.class_id
                                      AND remarks.academic_year_id =
                                          enrollment.academic_year_id
                                      AND remarks.term_id = $3
                                      AND remarks.remark_type = 'class_teacher'
                                    ORDER BY remarks.revision DESC
                                    LIMIT 1
                                ) AS latest_remark ON true
                                WHERE enrollment.class_id = $1
                                  AND enrollment.academic_year_id = $2
                                  AND enrollment.status IN
                                      ('active', 'transferred', 'completed')
                                ORDER BY students.full_name, students.admission_number
                            `, [
                                filters.classId,
                                selectedPeriod.academicYearId,
                                selectedPeriod.termId
                            ]);
                            classTeacherRemarks = {
                                canEdit: true,
                                students: remarkStudents
                            };
                        } else {
                            classTeacherRemarks = { canEdit: false, students: [] };
                        }
                        if (filters.includeExaminationResults === "true") {
                            await client.query(
                                "SELECT set_config('app.user_role', 'admin', true)"
                            );
                            const { rows: examinationRows } = await client.query(`
                                WITH enrolled AS (
                                    SELECT enrollment.student_id, enrollment.class_id
                                    FROM student_class_assignments AS enrollment
                                    JOIN students ON students.id = enrollment.student_id
                                    WHERE enrollment.class_id = $1
                                      AND enrollment.academic_year_id = $2
                                      AND enrollment.status = 'active'
                                      AND students.status = 'active'
                                ),
                                expected_subjects AS (
                                    SELECT DISTINCT enrolled.student_id, enrolled.class_id,
                                           assignments.subject_id
                                    FROM enrolled
                                    JOIN teacher_subject_assignments AS assignments
                                      ON assignments.academic_year_id = $2
                                     AND assignments.term_id = $3
                                     AND assignments.is_active
                                     AND (assignments.class_id IS NULL OR
                                          assignments.class_id = enrolled.class_id)
                                    JOIN subjects ON subjects.id = assignments.subject_id
                                                 AND subjects.is_active
                                )
                                SELECT expected.student_id AS "studentId",
                                       subjects.id AS "subjectId",
                                       subjects.name AS "subjectName",
                                       marks.mark
                                FROM expected_subjects AS expected
                                JOIN subjects ON subjects.id = expected.subject_id
                                LEFT JOIN student_subject_marks AS marks
                                  ON marks.student_id = expected.student_id
                                 AND marks.class_id = expected.class_id
                                 AND marks.subject_id = expected.subject_id
                                 AND marks.academic_year_id = $2
                                 AND marks.term_id = $3
                                 AND marks.status = 'submitted'
                                ORDER BY expected.student_id, subjects.name, subjects.id
                            `, [
                                filters.classId,
                                selectedPeriod.academicYearId,
                                selectedPeriod.termId
                            ]);
                            await client.query(
                                "SELECT set_config('app.user_role', 'teacher', true)"
                            );
                            const byStudent = new Map();
                            examinationRows.forEach(row => {
                                const subjectsForStudent = byStudent.get(row.studentId) || [];
                                subjectsForStudent.push({
                                    subjectId: row.subjectId,
                                    subjectName: row.subjectName,
                                    mark: row.mark === null ? null : Number(row.mark)
                                });
                                byStudent.set(row.studentId, subjectsForStudent);
                            });
                            examinationResults = [...byStudent.entries()].map(([studentId, subjectsForStudent]) => ({
                                studentId,
                                ...examinationResultForSubjects(subjectsForStudent)
                            }));
                        }
                    }
                }
                return {
                    terms,
                    period: selectedPeriod,
                    classes,
                    subjects,
                    students,
                    examinationResults,
                    classTeacherRemarks,
                    gradingCriteria
                };
            });
            if (result.error) return response.status(result.status).json({ error: result.error });
            return response.json(result);
        }
    );

    router.get("/reports", authenticate,
        validateRequest({ query: teacherReportsQuerySchema }),
        async (request, response) => {
            const { classId, termId } = request.validated.query;
            const result = await withRequestContext(poolProvider(), {
                role: "teacher",
                teacherProfileId: request.teacherAuth.teacherProfileId
            }, async client => {
                // Any currently assigned form teacher for the class may view
                // its reports, not only the single newest row.
                const { rows: assignmentRows } = await client.query(`
                    SELECT classes.id AS "classId",
                           classes.name AS "className",
                           classes.stream,
                           terms.id AS "termId",
                           terms.name AS "termName",
                           terms.academic_year_id AS "academicYearId",
                           years.label AS "academicYear",
                           (
                               SELECT string_agg(profiles.full_name, ', ')
                               FROM class_teacher_assignments AS teachers
                               LEFT JOIN teacher_profiles AS profiles
                                 ON profiles.id = teachers.teacher_profile_id
                               WHERE teachers.class_id = classes.id
                                 AND teachers.academic_year_id = terms.academic_year_id
                                 AND teachers.term_id = terms.id
                                 AND teachers.teacher_profile_id IS NOT NULL
                                 AND teachers.revision = (
                                     SELECT max(latest.revision)
                                     FROM class_teacher_assignments AS latest
                                     WHERE latest.class_id = classes.id
                                       AND latest.academic_year_id = terms.academic_year_id
                                       AND latest.term_id = terms.id
                                 )
                           ) AS "classTeacherName"
                    FROM classes
                    JOIN terms ON terms.id = $2
                    JOIN academic_years AS years
                      ON years.id = terms.academic_year_id
                    WHERE classes.id = $1
                      AND EXISTS (
                          SELECT 1
                          FROM class_teacher_assignments AS assignments
                          WHERE assignments.class_id = classes.id
                            AND assignments.academic_year_id = terms.academic_year_id
                            AND assignments.term_id = terms.id
                            AND assignments.teacher_profile_id = $3
                            AND assignments.revision = (
                                SELECT max(latest.revision)
                                FROM class_teacher_assignments AS latest
                                WHERE latest.class_id = classes.id
                                  AND latest.academic_year_id = terms.academic_year_id
                                  AND latest.term_id = terms.id
                            )
                      )
                `, [classId, termId, request.teacherAuth.teacherProfileId]);
                const assignment = assignmentRows[0];
                if (!assignment) {
                    return { error: "Only the assigned class teacher may view these reports.", status: 403 };
                }

                await client.query(
                    "SELECT set_config('app.user_role', 'admin', true)"
                );
                try {
                    const { rows: reportRows } = await client.query(`
                        WITH enrolled AS (
                            SELECT DISTINCT enrollment.student_id, enrollment.class_id
                            FROM student_class_assignments AS enrollment
                            JOIN students ON students.id = enrollment.student_id
                            WHERE enrollment.class_id = $3
                              AND enrollment.academic_year_id = $1
                              AND enrollment.status IN
                                  ('active', 'transferred', 'completed')
                        ),
                        expected_subjects AS (
                            SELECT DISTINCT enrolled.student_id, enrolled.class_id,
                                   assignments.subject_id
                            FROM enrolled
                            JOIN teacher_subject_assignments AS assignments
                              ON assignments.academic_year_id = $1
                             AND assignments.term_id = $2
                             AND assignments.is_active
                             AND (assignments.class_id IS NULL OR
                                  assignments.class_id = enrolled.class_id)
                        ),
                        result_rows AS (
                            SELECT marks.student_id, marks.class_id, marks.subject_id,
                                   marks.mark::numeric AS mark,
                                   marks.teacher_remark AS remark
                            FROM student_subject_marks AS marks
                            WHERE marks.academic_year_id = $1
                              AND marks.term_id = $2
                              AND marks.status = 'submitted'
                            UNION ALL
                            SELECT saved.student_id, enrollment.class_id,
                                   saved.subject_id, saved.mark::numeric,
                                   saved.teacher_remark AS remark
                            FROM teacher_subject_results AS saved
                            JOIN student_class_assignments AS enrollment
                              ON enrollment.student_id = saved.student_id
                             AND enrollment.academic_year_id = saved.academic_year_id
                             AND enrollment.status IN
                                 ('active', 'transferred', 'completed')
                            WHERE saved.academic_year_id = $1
                              AND saved.term_id = $2
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM student_subject_marks AS stored
                                  WHERE stored.student_id = saved.student_id
                                    AND stored.class_id = enrollment.class_id
                                    AND stored.subject_id = saved.subject_id
                                    AND stored.academic_year_id = saved.academic_year_id
                                    AND stored.term_id = saved.term_id
                              )
                        ),
                        ranked_results AS (
                            SELECT result_rows.*,
                                   rank() OVER (
                                       PARTITION BY class_id, subject_id
                                       ORDER BY mark DESC
                                   )::integer AS position
                            FROM result_rows
                        )
                        SELECT students.id AS "studentId",
                               students.full_name AS "studentName",
                               students.admission_number AS "admissionNumber",
                               classes.id AS "classId",
                               classes.name AS "className",
                               classes.stream,
                               subjects.id AS "subjectId",
                               subjects.name AS "subjectName",
                               ranked_results.mark, ranked_results.position,
                               ranked_results.remark
                        FROM expected_subjects AS expected
                        JOIN students ON students.id = expected.student_id
                        JOIN classes ON classes.id = expected.class_id
                        JOIN subjects ON subjects.id = expected.subject_id
                        LEFT JOIN ranked_results
                          ON ranked_results.student_id = expected.student_id
                         AND ranked_results.class_id = expected.class_id
                         AND ranked_results.subject_id = expected.subject_id
                        ORDER BY students.full_name, subjects.name
                    `, [
                        assignment.academicYearId,
                        termId,
                        classId
                    ]);
                    const reports = buildAdminReports(reportRows, assignment);
                    if (reports.length) {
                        const { rows: remarks } = await client.query(`
                            SELECT DISTINCT ON (
                                       student_id, class_id, remark_type
                                   )
                                   student_id AS "studentId",
                                   class_id AS "classId",
                                   remark_type AS "remarkType",
                                   remark
                            FROM student_report_remarks
                            WHERE class_id = $1
                              AND academic_year_id = $2
                              AND term_id = $3
                            ORDER BY student_id, class_id, remark_type, revision DESC
                        `, [classId, assignment.academicYearId, termId]);
                        const remarksByKey = new Map(remarks.map(item => [
                            `${item.studentId}:${item.classId}:${item.remarkType}`,
                            item.remark
                        ]));
                        reports.forEach(report => {
                            report.classTeacherRemark = remarksByKey.get(
                                `${report.studentId}:${report.classId}:class_teacher`
                            ) || "";
                            report.principalRemark = remarksByKey.get(
                                `${report.studentId}:${report.classId}:principal`
                            ) || "";
                            report.classTeacherName = assignment.classTeacherName;
                            report.gradingCriteria = gradingCriteria;
                        });
                    }
                    return { reports };
                } finally {
                    await client.query(
                        "SELECT set_config('app.user_role', 'teacher', true)"
                    );
                }
            });
            if (result.error) {
                return response.status(result.status).json({ error: result.error });
            }
            return response.json(result);
        }
    );

    router.put("/class-teacher-remarks/:studentId",
        authenticate, requireCsrf,
        validateRequest({
            params: teacherReportRemarkParamsSchema,
            body: classTeacherRemarkSchema
        }),
        async (request, response) => {
            const { studentId } = request.validated.params;
            const { classId, termId, remark } = request.validated.body;
            try {
                const saved = await withRequestContext(poolProvider(), {
                    role: "teacher",
                    teacherProfileId: request.teacherAuth.teacherProfileId
                }, async client => {
                    const { rows: enrollmentRows } = await client.query(`
                        SELECT enrollment.academic_year_id AS "academicYearId"
                        FROM student_class_assignments AS enrollment
                        JOIN terms
                          ON terms.id = $3
                         AND terms.academic_year_id = enrollment.academic_year_id
                        WHERE enrollment.student_id = $1
                          AND enrollment.class_id = $2
                          AND enrollment.status IN
                              ('active', 'transferred', 'completed')
                        LIMIT 1
                    `, [studentId, classId, termId]);
                    const enrollment = enrollmentRows[0];
                    if (!enrollment) {
                        const error = new Error(
                            "Student report not found for the selected class and term."
                        );
                        error.status = 404;
                        throw error;
                    }
                    await lockClassTeacherAssignment(client, {
                        classId,
                        academicYearId: enrollment.academicYearId,
                        termId
                    });
                    // Any of the class's form teachers may save remarks.
                    const { rows: assignmentRows } = await client.query(`
                        SELECT 1
                        FROM class_teacher_assignments
                        WHERE class_id = $1
                          AND academic_year_id = $2
                          AND term_id = $3
                          AND teacher_profile_id = $4
                          AND revision = (
                              SELECT max(latest.revision)
                              FROM class_teacher_assignments AS latest
                              WHERE latest.class_id = class_teacher_assignments.class_id
                                AND latest.academic_year_id = class_teacher_assignments.academic_year_id
                                AND latest.term_id = class_teacher_assignments.term_id
                          )
                        LIMIT 1
                    `, [classId, enrollment.academicYearId, termId,
                        request.teacherAuth.teacherProfileId]);
                    if (!assignmentRows[0]) {
                        const error = new Error(
                            "Only the assigned class teacher may update these remarks."
                        );
                        error.status = 403;
                        throw error;
                    }
                    const { rows: profileRows } = await client.query(`
                        SELECT user_id AS "userId"
                        FROM teacher_profiles
                        WHERE id = $1 AND status = 'active'
                    `, [request.teacherAuth.teacherProfileId]);
                    if (!profileRows[0]) {
                        const error = new Error("Active teacher profile not found.");
                        error.status = 403;
                        throw error;
                    }
                    const revision = await appendStudentReportRemark(client, {
                        studentId,
                        classId,
                        academicYearId: enrollment.academicYearId,
                        termId,
                        remarkType: "class_teacher",
                        remark,
                        updatedByUserId: profileRows[0].userId
                    });
                    return { studentId, classId, termId, remark, revision };
                });
                return response.json({ remark: saved });
            } catch (error) {
                if ([403, 404].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.put("/results", authenticate, requireCsrf,
        validateRequest({ body: saveClassResultsSchema }),
        async (request, response) => {
            const { termId, classId, subjectId, rows } = request.validated.body;
            const teacherProfileId = request.teacherAuth.teacherProfileId;
            try {
                const saved = await withRequestContext(poolProvider(), {
                    role: "teacher",
                    teacherProfileId
                }, async client => {
                    const { rows: periodRows } = await client.query(`
                        SELECT terms.id AS term_id,
                               terms.academic_year_id,
                               terms.is_open
                        FROM terms
                        WHERE terms.id = $1
                        FOR SHARE
                    `, [termId]);
                    const period = periodRows[0];
                    if (!period) {
                        const error = new Error("Reporting term not found.");
                        error.status = 404;
                        throw error;
                    }
                    if (!period.is_open) {
                        const error = new Error("This reporting term is closed for mark entry.");
                        error.status = 409;
                        throw error;
                    }
                    const { rows: classRows } = await client.query(`
                        SELECT id FROM classes WHERE id = $1 AND is_active FOR SHARE
                    `, [classId]);
                    if (!classRows[0]) {
                        const error = new Error("Class not found.");
                        error.status = 404;
                        throw error;
                    }
                    const { rows: assignmentRows } = await client.query(`
                        SELECT assignments.id
                        FROM teacher_subject_assignments AS assignments
                        JOIN subjects ON subjects.id = assignments.subject_id
                                     AND subjects.is_active
                        WHERE assignments.teacher_id = $1
                          AND assignments.subject_id = $2
                          AND assignments.academic_year_id = $3
                          AND assignments.term_id = $4
                          AND assignments.is_active
                          AND (assignments.class_id IS NULL OR
                               assignments.class_id = $5)
                        ORDER BY assignments.class_id NULLS LAST
                        LIMIT 1
                        FOR SHARE OF assignments
                    `, [teacherProfileId, subjectId, period.academic_year_id, termId, classId]);
                    if (!assignmentRows[0]) {
                        const error = new Error("Subject is not assigned to this teacher for the selected class and term.");
                        error.status = 403;
                        throw error;
                    }
                    const { rows: enrolledRows } = await client.query(`
                        SELECT enrollment.id AS "studentClassAssignmentId",
                               enrollment.student_id AS "studentId"
                        FROM student_class_assignments AS enrollment
                        JOIN students ON students.id = enrollment.student_id
                                     AND students.status = 'active'
                        WHERE enrollment.class_id = $1
                          AND enrollment.academic_year_id = $2
                          AND enrollment.status = 'active'
                        ORDER BY enrollment.student_id
                        FOR SHARE OF enrollment
                    `, [classId, period.academic_year_id]);
                    const expectedStudentIds = new Set(enrolledRows.map(item => item.studentId));
                    const submittedStudentIds = new Set(rows.map(item => item.studentId));
                    if (expectedStudentIds.size !== submittedStudentIds.size ||
                        [...expectedStudentIds].some(id => !submittedStudentIds.has(id))) {
                        const error = new Error("Enter a mark for every active student in the selected class.");
                        error.status = 422;
                        throw error;
                    }
                    const enrollmentByStudent = new Map(
                        enrolledRows.map(item => [item.studentId, item.studentClassAssignmentId])
                    );
                    for (const row of rows) {
                        const { rows: savedMark } = await client.query(`
                            INSERT INTO student_subject_marks
                                (student_class_assignment_id, student_id, class_id,
                                 teacher_subject_assignment_id, subject_id, term_id,
                                 academic_year_id, mark, teacher_remark, status,
                                 updated_by_user_id)
                            VALUES (
                                $1, $2, $3, $4, $5, $6, $7, $8, $9, 'submitted',
                                (SELECT user_id FROM teacher_profiles WHERE id = $10)
                            )
                            ON CONFLICT
                                (student_id, subject_id, class_id, term_id, academic_year_id)
                            DO UPDATE SET
                                teacher_subject_assignment_id =
                                    EXCLUDED.teacher_subject_assignment_id,
                                student_class_assignment_id =
                                    EXCLUDED.student_class_assignment_id,
                                mark = EXCLUDED.mark,
                                teacher_remark = EXCLUDED.teacher_remark,
                                status = 'submitted',
                                updated_by_user_id = EXCLUDED.updated_by_user_id,
                                updated_at = now()
                            WHERE student_subject_marks.teacher_subject_assignment_id =
                                  EXCLUDED.teacher_subject_assignment_id
                            RETURNING id
                        `, [
                            enrollmentByStudent.get(row.studentId),
                            row.studentId,
                            classId,
                            assignmentRows[0].id,
                            subjectId,
                            termId,
                            period.academic_year_id,
                            row.mark,
                            row.remark || null,
                            teacherProfileId
                        ]);
                        if (!savedMark[0]) {
                            const error = new Error(
                                "A saved mark for this student belongs to a different teacher assignment."
                            );
                            error.status = 409;
                            throw error;
                        }
                    }
                    await client.query(`
                        WITH ranked_marks AS (
                            SELECT id,
                                   rank() OVER (ORDER BY mark DESC)::integer AS class_position
                            FROM student_subject_marks
                            WHERE class_id = $1
                              AND subject_id = $2
                              AND term_id = $3
                              AND academic_year_id = $4
                              AND status = 'submitted'
                        )
                        UPDATE student_subject_marks AS marks
                        SET position = ranked_marks.class_position,
                            updated_at = now()
                        FROM ranked_marks
                        WHERE marks.id = ranked_marks.id
                    `, [classId, subjectId, termId, period.academic_year_id]);
                    await refreshClassTermSummaries(client, {
                        classId,
                        academicYearId: period.academic_year_id,
                        termId
                    });
                    const { rows: savedRows } = await client.query(`
                        SELECT student_id AS "studentId", mark, grade, position,
                               teacher_remark AS remark
                        FROM student_subject_marks
                        WHERE class_id = $1
                          AND subject_id = $2
                          AND term_id = $3
                          AND academic_year_id = $4
                          AND status = 'submitted'
                        ORDER BY position, student_id
                    `, [classId, subjectId, termId, period.academic_year_id]);
                    return savedRows.map(item => ({
                        ...item,
                        autoRemark: remarkForMark(Number(item.mark)),
                        grade: item.grade || gradeForMark(Number(item.mark))
                    }));
                });
                return response.json({ results: saved });
            } catch (error) {
                if ([403, 404, 409, 422].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.get("/my-subjects", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            WITH active_period AS (${activePeriodQuery})
            SELECT subjects.id, subjects.name,
                   classes.id AS "classId", classes.name AS "className",
                   active_period.academic_year_id AS "academicYearId",
                   active_period.academic_year_label AS "academicYear",
                   active_period.term_id AS "termId",
                   active_period.term_name AS term
            FROM teacher_subject_assignments AS assignments
            JOIN active_period
              ON active_period.academic_year_id = assignments.academic_year_id
             AND active_period.term_id = assignments.term_id
            JOIN subjects ON subjects.id = assignments.subject_id
            LEFT JOIN classes ON classes.id = assignments.class_id
            WHERE assignments.teacher_id = $1
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR classes.is_active)
              AND subjects.is_active
            ORDER BY subjects.name, classes.name
        `, [request.teacherAuth.teacherProfileId]);
        return response.json({ subjects: rows });
    });

    router.get("/my-classes", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            WITH active_period AS (${activePeriodQuery})
            SELECT classes.id, classes.name,
                   classes.form_number AS "formNumber", classes.stream,
                   active_period.academic_year_id AS "academicYearId",
                   active_period.academic_year_label AS "academicYear",
                   active_period.term_id AS "termId",
                   count(DISTINCT enrollment.student_id)::integer AS "studentCount",
                   EXISTS (
                       SELECT 1
                       FROM class_teacher_assignments AS assigned
                       WHERE assigned.class_id = classes.id
                         AND assigned.academic_year_id = active_period.academic_year_id
                         AND assigned.term_id = active_period.term_id
                         AND assigned.teacher_profile_id = $1
                         AND assigned.revision = (
                             SELECT max(latest.revision)
                             FROM class_teacher_assignments AS latest
                             WHERE latest.class_id = classes.id
                               AND latest.academic_year_id = active_period.academic_year_id
                               AND latest.term_id = active_period.term_id
                         )
                   ) AS "isClassTeacher"
            FROM classes
            JOIN active_period
              ON true
            JOIN student_class_assignments AS enrollment
              ON enrollment.class_id = classes.id
             AND enrollment.academic_year_id = active_period.academic_year_id
             AND enrollment.status = 'active'
            JOIN students ON students.id = enrollment.student_id
                         AND students.status = 'active'
            WHERE classes.is_active
              AND (
                  EXISTS (
                      SELECT 1
                      FROM teacher_subject_assignments AS assignments
                      JOIN subjects ON subjects.id = assignments.subject_id
                                   AND subjects.is_active
                      WHERE assignments.teacher_id = $1
                        AND assignments.academic_year_id = active_period.academic_year_id
                        AND assignments.term_id = active_period.term_id
                        AND assignments.is_active
                        AND (assignments.class_id IS NULL OR
                             assignments.class_id = classes.id)
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM class_teacher_assignments AS assigned
                      WHERE assigned.class_id = classes.id
                        AND assigned.academic_year_id = active_period.academic_year_id
                        AND assigned.term_id = active_period.term_id
                        AND assigned.teacher_profile_id = $1
                        AND assigned.revision = (
                            SELECT max(latest.revision)
                            FROM class_teacher_assignments AS latest
                            WHERE latest.class_id = classes.id
                              AND latest.academic_year_id = active_period.academic_year_id
                              AND latest.term_id = active_period.term_id
                        )
                  )
              )
            GROUP BY classes.id, active_period.academic_year_id,
                     active_period.academic_year_label, active_period.term_id
            ORDER BY classes.form_number, classes.stream
        `, [request.teacherAuth.teacherProfileId]);
        return response.json({ classes: rows });
    });

    router.get("/students", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            WITH active_period AS (${activePeriodQuery})
            SELECT DISTINCT students.id, students.full_name AS "fullName",
                   students.admission_number AS "admissionNumber",
                   classes.id AS "classId", classes.name AS "className",
                   active_period.academic_year_id AS "academicYearId"
            FROM students
            JOIN student_class_assignments AS enrollment
              ON enrollment.student_id = students.id AND enrollment.status = 'active'
            JOIN classes ON classes.id = enrollment.class_id AND classes.is_active
            JOIN active_period ON active_period.academic_year_id = enrollment.academic_year_id
            WHERE students.status = 'active'
              AND (
                  EXISTS (
                      SELECT 1
                      FROM teacher_subject_assignments AS assignments
                      JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
                      WHERE assignments.teacher_id = $1
                        AND assignments.academic_year_id = active_period.academic_year_id
                        AND assignments.term_id = active_period.term_id
                        AND assignments.is_active
                        AND (assignments.class_id IS NULL OR assignments.class_id = enrollment.class_id)
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM class_teacher_assignments AS assigned
                      WHERE assigned.class_id = enrollment.class_id
                        AND assigned.academic_year_id = active_period.academic_year_id
                        AND assigned.term_id = active_period.term_id
                        AND assigned.teacher_profile_id = $1
                        AND assigned.revision = (
                            SELECT max(latest.revision)
                            FROM class_teacher_assignments AS latest
                            WHERE latest.class_id = enrollment.class_id
                              AND latest.academic_year_id = active_period.academic_year_id
                              AND latest.term_id = active_period.term_id
                        )
                  )
              )
            ORDER BY students.full_name, students.admission_number
        `, [request.teacherAuth.teacherProfileId]);
        return response.json({ students: rows });
    });

    router.get("/progress", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            WITH active_period AS (${activePeriodQuery}),
            eligible AS (
                SELECT DISTINCT enrollment.student_id, assignments.subject_id
                FROM teacher_subject_assignments AS assignments
                JOIN active_period
                  ON active_period.academic_year_id = assignments.academic_year_id
                 AND active_period.term_id = assignments.term_id
                JOIN student_class_assignments AS enrollment
                  ON enrollment.academic_year_id = active_period.academic_year_id
                 AND enrollment.status = 'active'
                 AND (assignments.class_id IS NULL OR assignments.class_id = enrollment.class_id)
                JOIN students ON students.id = enrollment.student_id AND students.status = 'active'
                JOIN classes ON classes.id = enrollment.class_id AND classes.is_active
                JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
                WHERE assignments.teacher_id = $1 AND assignments.is_active
            )
            SELECT count(*)::integer AS expected,
                   count(*) FILTER (WHERE EXISTS (
                       SELECT 1
                       FROM teacher_subject_results AS results
                       WHERE results.student_id = eligible.student_id
                         AND results.subject_id = eligible.subject_id
                         AND results.teacher_profile_id = $1
                         AND results.academic_year_id = (SELECT academic_year_id FROM active_period)
                         AND results.term_id = (SELECT term_id FROM active_period)
                   ))::integer AS entered
            FROM eligible
        `, [request.teacherAuth.teacherProfileId]);
        const expected = rows[0]?.expected ?? 0;
        const entered = rows[0]?.entered ?? 0;
        return response.json({ progress: { expected, entered, pending: expected - entered } });
    });

    return router;
}

export default createTeacherRouter();
