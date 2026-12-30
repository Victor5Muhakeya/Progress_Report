import { Router } from "express";
import { finished } from "node:stream/promises";
import { z } from "zod";
import argon2 from "argon2";
import yazl from "yazl";
import { getPool } from "../config/database.js";
import { createAuthenticationMiddleware, createCsrfMiddleware } from "../middleware/authentication.js";
import { validateRequest } from "../middleware/request-validation.js";
import { createSupabaseAuthClient } from "../auth/supabase-auth.js";
import { withRequestContext } from "../db/request-context.js";
import { buildAdminReports } from "../reporting/reports.js";
import { gradingCriteria } from "../reporting/grading-criteria.js";
import {
    appendClassTeacherAssignment,
    appendStudentReportRemark,
    removeClassTeacherAssignment
} from "../reporting/report-remarks.js";
import { selectReportsForDownload } from "../reporting/downloads.js";
import {
    appendReportPdfsToArchive,
    createStudentReportPdfBuffer,
    safeReportFilename
} from "../reporting/pdf.js";

const dateSchema = z.iso.date().nullable().optional();

function periodSchema(fields) {
    return z.object(fields).strict().superRefine((period, context) => {
        if (period.startsOn && period.endsOn && period.endsOn < period.startsOn) {
            context.addIssue({
                code: "custom",
                path: ["endsOn"],
                message: "End date must be on or after the start date."
            });
        }
    });
}

const createYearSchema = periodSchema({
    label: z.string().trim().min(1).max(64),
    startsOn: dateSchema,
    endsOn: dateSchema
});
const createTermSchema = periodSchema({
    academicYearId: z.uuid(),
    name: z.string().trim().min(1).max(64),
    startsOn: dateSchema,
    endsOn: dateSchema
});
const createSubjectSchema = z.object({
    name: z.string().trim().min(1).max(100),
    code: z.string().trim().min(1).max(32),
    forms: z.array(z.number().int().min(1).max(4)).min(1).max(4)
        .refine(forms => new Set(forms).size === forms.length, {
            message: "Each form can be selected only once."
        })
}).strict();
const studentClassSchema = z.uuid();
const studentSchema = z.object({
    admissionNumber: z.string().trim().min(1).max(64),
    fullName: z.string().trim().min(1).max(200),
    gender: z.string().trim().min(1).max(32),
    dateOfBirth: z.iso.date().nullable().optional().default(null),
    guardianName: z.string().trim().max(120).optional().default(""),
    guardianPhone: z.string().trim().max(64).optional().default(""),
    classId: studentClassSchema
}).strict();
const activeSchema = z.object({ isActive: z.boolean() }).strict();
const listTermsQuerySchema = z.object({
    academicYearId: z.uuid().optional()
}).strict();
const classesQuerySchema = z.object({
    includeInactive: z.enum(["true", "false"]).optional()
}).strict();
const classSchema = z.object({
    formNumber: z.number().int().min(1).max(4),
    stream: z.string().trim().max(20).transform(value => value.toUpperCase()).optional().default("")
}).strict();
const performanceQuerySchema = z.object({
    academicYearId: z.uuid().optional(),
    termId: z.uuid().optional(),
    classId: z.uuid().optional(),
    subjectId: z.uuid().optional()
}).strict();
const reportsQuerySchema = z.object({
    academicYearId: z.uuid().optional(),
    termId: z.uuid().optional(),
    classId: z.uuid().optional(),
    subjectId: z.uuid().optional(),
    search: z.string().trim().max(100).optional()
}).strict();
const reportDownloadSchema = z.object({
    termId: z.uuid(),
    bulk: z.boolean().default(false),
    reports: z.array(z.object({
        studentId: z.uuid(),
        classId: z.uuid()
    }).strict()).min(1).max(1000)
        .refine(reports => new Set(reports.map(report =>
            `${report.studentId}:${report.classId}`
        )).size === reports.length, {
            message: "Each student report can be selected only once."
        })
}).strict();
const classTeacherAssignmentSchema = z.object({
    classId: z.uuid(),
    termId: z.uuid(),
    teacherProfileId: z.uuid().nullable()
}).strict();
const principalRemarkSchema = z.object({
    termId: z.uuid(),
    remark: z.string().trim().max(2000)
}).strict();
const reportRemarkParamsSchema = z.object({
    studentId: z.uuid(),
    classId: z.uuid()
}).strict();
const periodIdParamsSchema = z.object({ id: z.uuid() }).strict();
const teacherIdParamsSchema = z.object({ id: z.uuid() }).strict();
const studentIdParamsSchema = z.object({ id: z.uuid() }).strict();
const classIdParamsSchema = z.object({ id: z.uuid() }).strict();
const subjectIdParamsSchema = z.object({ id: z.uuid() }).strict();
const teacherSubjectsSchema = z.object({
    subjectIds: z.array(z.uuid()).min(1).max(100)
        .refine(ids => new Set(ids).size === ids.length, {
            message: "Each subject can be selected only once."
        }),
    newPassword: z.string().min(8).max(128).optional(),
    classId: z.preprocess(
        value => value === "" ? null : value,
        z.uuid().nullable().optional()
    )
}).strict();
const createAdminSchema = z.object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(320),
    phone: z.string().trim().max(64).optional().default("")
}).strict();
const adminIdParamsSchema = z.object({ id: z.uuid() }).strict();
const createTeacherSchema = z.object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(320),
    phone: z.string().trim().max(64).optional().default(""),
    subjectIds: z.array(z.uuid()).min(1).max(100)
        .refine(ids => new Set(ids).size === ids.length, {
            message: "Each subject can be selected only once."
        }),
    classId: z.uuid().nullable().optional(),
    status: z.enum(["active", "inactive"]).default("active")
}).strict();
const uniquePeriodIndexes = new Set([
    "academic_years_label_normalized_uq",
    "academic_years_label_key",
    "terms_academic_year_name_normalized_uq",
    "terms_academic_year_id_name_key"
]);

function subjectSummaryImpactPredicate(subjectIdExpression) {
    return `
        EXISTS (
            SELECT 1
            FROM student_subject_marks AS marks
            WHERE marks.subject_id = ${subjectIdExpression}
              AND marks.student_id = summaries.student_id
              AND marks.class_id = summaries.class_id
              AND marks.academic_year_id = summaries.academic_year_id
              AND marks.term_id = summaries.term_id
        )
        OR EXISTS (
            SELECT 1
            FROM teacher_subject_results AS saved
            JOIN student_class_assignments AS enrollment
              ON enrollment.student_id = saved.student_id
             AND enrollment.class_id = summaries.class_id
             AND enrollment.academic_year_id = summaries.academic_year_id
            WHERE saved.subject_id = ${subjectIdExpression}
              AND saved.student_id = summaries.student_id
              AND saved.academic_year_id = summaries.academic_year_id
              AND saved.term_id = summaries.term_id
        )
        OR EXISTS (
            SELECT 1
            FROM teacher_subject_assignments AS assignments
            WHERE assignments.subject_id = ${subjectIdExpression}
              AND assignments.academic_year_id = summaries.academic_year_id
              AND assignments.term_id = summaries.term_id
              AND assignments.is_active
              AND (assignments.class_id IS NULL OR
                   assignments.class_id = summaries.class_id)
        )
    `;
}

const subjectDeletionImpactQuery = `
    SELECT subjects.id, subjects.name, subjects.code,
           subjects.is_active AS "isActive",
           (SELECT count(*)::integer FROM student_subject_marks AS marks
            WHERE marks.subject_id = subjects.id) AS "studentSubjectMarks",
           (SELECT count(*)::integer FROM teacher_subject_results AS saved
            WHERE saved.subject_id = subjects.id) AS "teacherSubjectResults",
           (SELECT count(*)::integer FROM teacher_subject_assignments AS assignments
            WHERE assignments.subject_id = subjects.id) AS "teacherSubjectAssignments",
           (SELECT count(*)::integer FROM subject_form_offerings AS offerings
            WHERE offerings.subject_id = subjects.id) AS "subjectFormOfferings",
           (SELECT count(*)::integer
            FROM student_term_report_summaries AS summaries
            WHERE ${subjectSummaryImpactPredicate("subjects.id")}
           ) AS "studentTermReportSummaries"
    FROM subjects
    WHERE subjects.id = $1
`;

function respondWithPeriodConflict(error, response) {
    if (error?.code === "23505" && uniquePeriodIndexes.has(error.constraint)) {
        response.status(409).json({ error: "A record with that name already exists." });
        return true;
    }
    if (error?.code === "23503") {
        response.status(404).json({ error: "The selected academic year does not exist." });
        return true;
    }
    return false;
}

async function withTransaction(pool, update, rollbackFailureMessage) {
    const client = await pool.connect();
    let transactionStarted = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        transactionStarted = true;
        const result = await update(client);
        await client.query("COMMIT");
        transactionStarted = false;
        return result;
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;
                throw new AggregateError(
                    [error, rollbackError],
                    rollbackFailureMessage
                );
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}

function updateActivePeriod(pool, update) {
    return withTransaction(pool, update, "Academic-period update failed and could not be rolled back.");
}

async function assignStudentClass(client, studentId, classId, academicYearId) {
    const { rows: currentRows } = await client.query(`
        SELECT id, class_id
        FROM student_class_assignments
        WHERE student_id = $1 AND academic_year_id = $2 AND status = 'active'
        FOR UPDATE
    `, [studentId, academicYearId]);
    const current = currentRows[0];
    if (!classId) {
        if (current) {
            await client.query(`
                UPDATE student_class_assignments
                SET status = 'transferred', ended_on = CURRENT_DATE
                WHERE id = $1
            `, [current.id]);
        }
        return;
    }

    if (current?.class_id === classId) return;
    const { rows: classRows } = await client.query(
        "SELECT id FROM classes WHERE id = $1 AND is_active FOR SHARE",
        [classId]
    );
    if (!classRows[0]) {
        const error = new Error("Choose an active class.");
        error.status = 422;
        throw error;
    }
    if (current) {
        await client.query(`
            UPDATE student_class_assignments
            SET status = 'transferred', ended_on = CURRENT_DATE
            WHERE id = $1
        `, [current.id]);
    }

    const { rows: previousRows } = await client.query(`
        SELECT id
        FROM student_class_assignments
        WHERE student_id = $1 AND class_id = $2 AND academic_year_id = $3
        FOR UPDATE
    `, [studentId, classId, academicYearId]);
    if (previousRows[0]) {
        await client.query(`
            UPDATE student_class_assignments
            SET status = 'active', started_on = CURRENT_DATE, ended_on = NULL
            WHERE id = $1
        `, [previousRows[0].id]);
    } else {
        await client.query(`
            INSERT INTO student_class_assignments (student_id, class_id, academic_year_id)
            VALUES ($1, $2, $3)
        `, [studentId, classId, academicYearId]);
    }
}

async function applyStudentClass(client, studentId, classId) {
    const { rows: yearRows } = await client.query(`
        SELECT id
        FROM academic_years
        WHERE is_active
        LIMIT 1
        FOR SHARE
    `);
    const academicYear = yearRows[0];
    if (classId && !academicYear) {
        const error = new Error("Set an active academic year before assigning a class.");
        error.status = 409;
        throw error;
    }
    if (academicYear) {
        await assignStudentClass(client, studentId, classId, academicYear.id);
    }
}

function rejectMultipleStudentClasses(request, response, next) {
    const classValues = [request.body?.classId, request.body?.classIds, request.body?.forms];
    if (classValues.some(value => Array.isArray(value) && value.length > 1)) {
        return response.status(400).json({ error: "Student can only be assigned to one class." });
    }
    return next();
}

const dashboardStatsQuery = `
    WITH active_year AS (
        SELECT id, label
        FROM academic_years
        WHERE is_active
        LIMIT 1
    ),
    active_term AS (
        SELECT terms.id, terms.name
        FROM terms
        JOIN active_year ON active_year.id = terms.academic_year_id
        WHERE terms.is_open
        LIMIT 1
    ),
    expected_subjects AS (
        SELECT DISTINCT enrollments.student_id, enrollments.class_id,
               assignments.subject_id
        FROM student_class_assignments AS enrollments
        JOIN students ON students.id = enrollments.student_id
                     AND students.status = 'active'
        JOIN classes ON classes.id = enrollments.class_id
        JOIN active_year ON active_year.id = enrollments.academic_year_id
        JOIN teacher_subject_assignments AS assignments
          ON assignments.academic_year_id = enrollments.academic_year_id
         AND assignments.term_id = (SELECT id FROM active_term)
         AND assignments.is_active
         AND (assignments.class_id IS NULL OR
              assignments.class_id = enrollments.class_id)
        JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
        WHERE enrollments.status = 'active'
    ),
    report_progress AS (
        SELECT expected.student_id, expected.class_id,
               count(DISTINCT expected.subject_id)::integer AS expected_count,
               count(DISTINCT marks.subject_id)
                   FILTER (WHERE marks.id IS NOT NULL)::integer AS marked_count
        FROM expected_subjects AS expected
        LEFT JOIN active_year ON true
        LEFT JOIN active_term ON true
        LEFT JOIN student_subject_marks AS marks
          ON marks.student_id = expected.student_id
         AND marks.class_id = expected.class_id
         AND marks.subject_id = expected.subject_id
         AND marks.academic_year_id = active_year.id
         AND marks.term_id = active_term.id
         AND marks.status = 'submitted'
        GROUP BY expected.student_id, expected.class_id
    )
    SELECT
        (SELECT count(*)::integer FROM students WHERE status = 'active') AS total_students,
        (SELECT count(*)::integer
         FROM teacher_profiles
         WHERE teacher_profiles.status = 'active') AS active_teachers,
        (SELECT count(*)::integer FROM classes WHERE is_active) AS active_classes,
        (SELECT count(*)::integer FROM subjects WHERE is_active) AS active_subjects,
        (SELECT label FROM active_year) AS academic_year,
        (SELECT name FROM active_term) AS reporting_term,
        (SELECT count(*)::integer
         FROM student_subject_marks AS marks
         JOIN active_year ON active_year.id = marks.academic_year_id
         JOIN active_term ON active_term.id = marks.term_id
         WHERE marks.status = 'submitted') AS total_mark_rows,
        (SELECT count(*)::integer
         FROM report_progress
         WHERE expected_count > 0 AND marked_count = expected_count)::integer AS reports_complete,
        (SELECT count(*)::integer
         FROM report_progress
         WHERE expected_count > marked_count)::integer AS reports_pending
`;

export { buildAdminReports };

async function fetchAdminReportData(client, filters) {
    const [termsResult, classesResult] = await Promise.all([
        client.query(`
            SELECT years.id AS "academicYearId", years.label AS "academicYear",
                   years.is_active AS "isActiveYear", terms.id AS "termId",
                   terms.name AS "termName", terms.is_open AS "isOpen"
            FROM terms
            JOIN academic_years AS years ON years.id = terms.academic_year_id
            ORDER BY years.starts_on DESC NULLS LAST, years.label DESC,
                     terms.starts_on, terms.name
        `),
        client.query(`
            SELECT id, name, form_number AS "formNumber", stream,
                   is_active AS "isActive"
            FROM classes
            ORDER BY form_number, stream, name
        `)
    ]);
    const terms = termsResult.rows;
    const defaultPeriod = terms.find(item => item.isActiveYear && item.isOpen) ||
        terms.find(item => item.isActiveYear) ||
        terms.find(item => item.isOpen);
    const yearTerms = filters.academicYearId
        ? terms.filter(item => item.academicYearId === filters.academicYearId)
        : terms;
    const period = filters.termId
        ? yearTerms.find(item => item.termId === filters.termId)
        : filters.academicYearId
            ? yearTerms.find(item => item.isOpen) || yearTerms[0]
            : defaultPeriod ||
                terms.find(item => item.isActiveYear && item.isOpen) ||
                terms[0];
    if (filters.termId && !period) {
        return { error: "Reporting term not found.", status: 404 };
    }
    if (!period) {
        return {
            terms,
            classes: classesResult.rows,
            subjects: [],
            classTeachers: [],
            classTeacherAssignments: [],
            gradingCriteria,
            period: null,
            reports: [],
            remarkStudents: []
        };
    }

    const [subjectResult, reportResult, enrolledResult] = await Promise.all([
        client.query(`
            SELECT DISTINCT subjects.id, subjects.name
            FROM teacher_subject_assignments AS assignments
            JOIN subjects ON subjects.id = assignments.subject_id
            WHERE assignments.academic_year_id = $1
              AND assignments.term_id = $2
              AND assignments.is_active
            ORDER BY subjects.name
        `, [period.academicYearId, period.termId]),
        client.query(`
            WITH enrolled AS (
                SELECT DISTINCT enrollment.student_id, enrollment.class_id
                FROM student_class_assignments AS enrollment
                JOIN students ON students.id = enrollment.student_id
                JOIN classes ON classes.id = enrollment.class_id
                WHERE enrollment.academic_year_id = $1
                  AND enrollment.status IN ('active', 'transferred', 'completed')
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
                       marks.mark::numeric AS mark, marks.teacher_remark AS remark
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
                 AND enrollment.status IN ('active', 'transferred', 'completed')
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
                   classes.id AS "classId", classes.name AS "className",
                   classes.stream,
                   subjects.id AS "subjectId", subjects.name AS "subjectName",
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
            ORDER BY classes.form_number, classes.stream,
                     students.full_name, subjects.name
        `, [period.academicYearId, period.termId]),
        client.query(`
            SELECT students.id AS "studentId",
                   students.full_name AS "studentName",
                   students.admission_number AS "admissionNumber",
                   classes.id AS "classId",
                   classes.name AS "className",
                   classes.stream
            FROM student_class_assignments AS enrollment
            JOIN students ON students.id = enrollment.student_id
            JOIN classes ON classes.id = enrollment.class_id
            WHERE enrollment.academic_year_id = $1
              AND enrollment.status IN ('active', 'transferred', 'completed')
              AND ($2::uuid IS NULL OR enrollment.class_id = $2)
            ORDER BY classes.form_number, classes.stream,
                     students.full_name, students.admission_number
        `, [period.academicYearId, filters.classId || null])
    ]);
    const selectedPeriod = {
        academicYearId: period.academicYearId,
        academicYear: period.academicYear,
        termId: period.termId,
        termName: period.termName,
        isOpen: period.isOpen
    };
    const reports = buildAdminReports(reportResult.rows, selectedPeriod)
        .filter(report =>
            (!filters.classId || report.classId === filters.classId) &&
            (!filters.subjectId || report.subjects.some(subject =>
                subject.subjectId === filters.subjectId)) &&
            (!filters.search ||
                report.studentName.toLowerCase().includes(filters.search.toLowerCase()) ||
                report.admissionNumber.toLowerCase().includes(filters.search.toLowerCase()))
        );
    const remarkStudents = enrolledResult.rows;
    const [classTeacherRows, classTeacherCandidates, remarkRows] = await Promise.all([
        client.query(`
            SELECT assignments.class_id AS "classId",
                   assignments.teacher_profile_id AS "teacherProfileId",
                   profiles.full_name AS "teacherName"
            FROM class_teacher_assignments AS assignments
            LEFT JOIN teacher_profiles AS profiles
              ON profiles.id = assignments.teacher_profile_id
            WHERE assignments.academic_year_id = $1
              AND assignments.term_id = $2
              AND assignments.teacher_profile_id IS NOT NULL
              AND assignments.revision = (
                  SELECT max(latest.revision)
                  FROM class_teacher_assignments AS latest
                  WHERE latest.class_id = assignments.class_id
                    AND latest.academic_year_id = assignments.academic_year_id
                    AND latest.term_id = assignments.term_id
              )
            ORDER BY profiles.full_name, assignments.teacher_profile_id
        `, [period.academicYearId, period.termId]),
        client.query(`
            SELECT id AS "teacherProfileId", full_name AS "teacherName"
            FROM teacher_profiles
            WHERE status = 'active'
            ORDER BY full_name, id
        `),
        remarkStudents.length
            ? client.query(`
                SELECT DISTINCT ON (
                           remarks.student_id, remarks.class_id, remarks.remark_type
                       )
                       remarks.student_id AS "studentId",
                       remarks.class_id AS "classId",
                       remarks.remark_type AS "remarkType",
                       remarks.remark
                FROM student_report_remarks AS remarks
                WHERE remarks.academic_year_id = $1
                  AND remarks.term_id = $2
                  AND EXISTS (
                      SELECT 1
                      FROM unnest($3::uuid[], $4::uuid[])
                               AS requested(student_id, class_id)
                      WHERE requested.student_id = remarks.student_id
                        AND requested.class_id = remarks.class_id
                  )
                ORDER BY remarks.student_id, remarks.class_id,
                         remarks.remark_type, remarks.revision DESC
            `, [
                period.academicYearId,
                period.termId,
                remarkStudents.map(student => student.studentId),
                remarkStudents.map(student => student.classId)
            ])
            : Promise.resolve({ rows: [] })
    ]);
    // A class can have several form teachers: group every current assignment.
    const classTeacherByClass = new Map();
    classTeacherRows.rows.forEach(row => {
        const list = classTeacherByClass.get(row.classId) || [];
        list.push(row);
        classTeacherByClass.set(row.classId, list);
    });
    const reportRemarkByKey = new Map(
        remarkRows.rows.map(row => [
            `${row.studentId}:${row.classId}:${row.remarkType}`,
            row.remark
        ])
    );
    reports.forEach(report => {
        const classTeachers = classTeacherByClass.get(report.classId) || [];
        report.gradingCriteria = gradingCriteria;
        report.classTeacherId = classTeachers[0]?.teacherProfileId || null;
        report.classTeacherName = classTeachers
            .map(teacher => teacher.teacherName)
            .filter(Boolean)
            .join(", ");
        report.classTeacherRemark = reportRemarkByKey.get(
            `${report.studentId}:${report.classId}:class_teacher`
        ) || "";
        report.principalRemark = reportRemarkByKey.get(
            `${report.studentId}:${report.classId}:principal`
        ) || "";
    });
    const reportsByStudentClass = new Map(
        reports.map(report => [
            `${report.studentId}:${report.classId}`,
            report
        ])
    );
    remarkStudents.forEach(student => {
        student.principalRemark = reportRemarkByKey.get(
            `${student.studentId}:${student.classId}:principal`
        ) || "";
        student.classTeacherRemark = reportRemarkByKey.get(
            `${student.studentId}:${student.classId}:class_teacher`
        ) || "";
        const report = reportsByStudentClass.get(
            `${student.studentId}:${student.classId}`
        );
        if (report) {
            student.report = {
                subjects: report.subjects,
                averageMark: report.averageMark,
                overallGrade: report.overallGrade,
                overallPosition: report.overallPosition,
                examinationStatus: report.examinationStatus,
                isComplete: report.isComplete,
                markedSubjectCount: report.markedSubjectCount,
                expectedSubjectCount: report.expectedSubjectCount,
                classTeacherName: (classTeacherByClass.get(report.classId) || [])
                    .map(teacher => teacher.teacherName)
                    .filter(Boolean)
                    .join(", "),
                gradingCriteria
            };
        }
    });
    return {
        terms,
        classes: classesResult.rows,
        subjects: subjectResult.rows,
        classTeachers: classTeacherCandidates.rows,
        classTeacherAssignments: classTeacherRows.rows,
        gradingCriteria,
        period: selectedPeriod,
        reports,
        remarkStudents
    };
}

async function saveTeacherClassAssignment(client, {
    teacherProfileId,
    classId,
    period,
    assignedByUserId
}) {
    if (classId) {
        const { rows } = await client.query(`
            SELECT id
            FROM classes
            WHERE id = $1 AND is_active
        `, [classId]);
        if (!rows[0]) {
            const error = new Error("Choose an active class for the form teacher.");
            error.status = 404;
            throw error;
        }
    }

    // Multiple teachers may hold the same class, and one teacher may hold
    // several classes: only move this teacher when the class actually changes.
    const { rows: currentAssignments } = await client.query(`
        SELECT DISTINCT assignments.class_id AS "classId"
        FROM class_teacher_assignments AS assignments
        WHERE assignments.academic_year_id = $1
          AND assignments.term_id = $2
          AND assignments.teacher_profile_id = $3
          AND assignments.teacher_profile_id IS NOT NULL
          AND assignments.revision = (
              SELECT max(latest.revision)
              FROM class_teacher_assignments AS latest
              WHERE latest.class_id = assignments.class_id
                AND latest.academic_year_id = assignments.academic_year_id
                AND latest.term_id = assignments.term_id
          )
    `, [period.academicYearId, period.termId, teacherProfileId]);

    if (classId && !currentAssignments.some(item => item.classId === classId)) {
        await appendClassTeacherAssignment(client, {
            classId,
            academicYearId: period.academicYearId,
            termId: period.termId,
            teacherProfileId,
            assignedByUserId
        });
    }
}

export function createAdminRouter({
    poolProvider = getPool,
    appConfig = { nodeEnv: "development" }
} = {}) {
    const router = Router();
    const authenticate = createAuthenticationMiddleware({
        poolProvider,
        nodeEnv: appConfig.nodeEnv
    });
    const requireCsrf = createCsrfMiddleware();
    const redirectOrigin = appConfig.supabaseAuthRedirectUrl || appConfig.frontendOrigins?.[0];
    const teacherSetupRedirectUrl = redirectOrigin
        ? new URL("/set-password.html", redirectOrigin).toString()
        : undefined;
    const supabaseAuth = createSupabaseAuthClient({
        supabaseUrl: appConfig.supabaseUrl,
        supabaseAnonKey: appConfig.supabaseAnonKey,
        supabaseServiceRoleKey: appConfig.supabaseServiceRoleKey,
        supabaseAuthRedirectUrl: teacherSetupRedirectUrl
    });

    async function sendTeacherEmail(email, operation) {
        try {
            await supabaseAuth.inviteUserByEmail(email);
            return { emailSent: true, emailError: null };
        } catch (error) {
            const reason = error.providerMessage || error.message || "Unknown Supabase Auth error.";
            console.error("Supabase teacher email delivery failed.", {
                operation,
                status: error.status ?? null,
                code: error.providerCode ?? null,
                message: reason
            });
            return { emailSent: false, emailError: reason };
        }
    }

    router.get("/dashboard/stats", authenticate, async (request, response) => {
        const { rows } = await withRequestContext(
            poolProvider(),
            { role: "admin" },
            client => client.query(dashboardStatsQuery)
        );
        const row = rows[0];
        return response.json({
            stats: {
                totalStudents: row.total_students,
                activeTeachers: row.active_teachers,
                activeClasses: row.active_classes,
                activeSubjects: row.active_subjects,
                academicYear: row.academic_year,
                reportingTerm: row.reporting_term,
                totalMarkRows: row.total_mark_rows,
                reportsComplete: row.reports_complete,
                reportsPending: row.reports_pending
            }
        });
    });

    router.get("/subjects", authenticate,
        validateRequest({ query: classesQuerySchema }),
        async (request, response) => {
            const includeInactive = request.validated.query.includeInactive === "true";
            const { rows } = await poolProvider().query(`
                SELECT subjects.id, subjects.name, subjects.code,
                       coalesce(
                           json_agg(offerings.form_number ORDER BY offerings.form_number)
                               FILTER (WHERE offerings.form_number IS NOT NULL),
                           '[]'::json
                       ) AS forms,
                       subjects.is_active AS "isActive"
                FROM subjects
                LEFT JOIN subject_form_offerings AS offerings
                    ON offerings.subject_id = subjects.id
                WHERE subjects.is_active OR $1::boolean
                GROUP BY subjects.id
                ORDER BY subjects.name
            `, [includeInactive]);
            return response.json({ subjects: rows });
        }
    );

    router.get("/subjects/:id/deletion-impact", authenticate,
        validateRequest({ params: subjectIdParamsSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { rows } = await withRequestContext(
                poolProvider(),
                { role: "admin" },
                client => client.query(subjectDeletionImpactQuery, [id])
            );
            const subject = rows[0];
            if (!subject) return response.status(404).json({ error: "Subject not found." });
            const {
                id: subjectId, name, code, isActive,
                ...counts
            } = subject;
            return response.json({
                subject: { id: subjectId, name, code, isActive },
                counts
            });
        }
    );

    router.delete("/subjects/:id", authenticate, requireCsrf,
        validateRequest({ params: subjectIdParamsSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            try {
                const deleted = await withRequestContext(
                    poolProvider(),
                    { role: "admin" },
                    async client => {
                        const { rows: subjectRows } = await client.query(`
                            SELECT id, name, code
                            FROM subjects
                            WHERE id = $1
                            FOR UPDATE
                        `, [id]);
                        const subject = subjectRows[0];
                        if (!subject) return undefined;

                        await client.query(
                            "SELECT set_config('app.subject_delete_id', $1, true)",
                            [id]
                        );
                        const { rowCount: studentTermReportSummaries } = await client.query(`
                            DELETE FROM student_term_report_summaries AS summaries
                            WHERE ${subjectSummaryImpactPredicate("$1")}
                        `, [id]);
                        const { rowCount: studentSubjectMarks } = await client.query(`
                            DELETE FROM student_subject_marks
                            WHERE subject_id = $1
                        `, [id]);
                        const { rowCount: teacherSubjectResults } = await client.query(`
                            DELETE FROM teacher_subject_results
                            WHERE subject_id = $1
                        `, [id]);
                        const { rowCount: teacherSubjectAssignments } = await client.query(`
                            DELETE FROM teacher_subject_assignments
                            WHERE subject_id = $1
                        `, [id]);
                        const { rowCount: subjectFormOfferings } = await client.query(`
                            DELETE FROM subject_form_offerings
                            WHERE subject_id = $1
                        `, [id]);
                        const { rows: deletedSubjects } = await client.query(`
                            DELETE FROM subjects
                            WHERE id = $1
                            RETURNING id
                        `, [id]);
                        if (!deletedSubjects[0]) {
                            const error = new Error("Subject could not be deleted.");
                            error.status = 409;
                            throw error;
                        }

                        const deletedCounts = {
                            studentSubjectMarks,
                            teacherSubjectResults,
                            teacherSubjectAssignments,
                            subjectFormOfferings,
                            studentTermReportSummaries
                        };
                        const { rows: auditRows } = await client.query(`
                            INSERT INTO audit_logs
                                (actor_user_id, action, entity_type, entity_id, details, created_at)
                            VALUES ($1, 'permanent_delete', 'subject', $2, $3::jsonb, now())
                            RETURNING created_at AS "deletedAt"
                        `, [
                            request.auth.userId,
                            id,
                            JSON.stringify({
                                subject: { id, name: subject.name, code: subject.code },
                                deletedCounts
                            })
                        ]);
                        if (!auditRows[0]) {
                            throw new Error("Subject deletion audit record was not created.");
                        }
                        return {
                            subject: { id, name: subject.name, code: subject.code },
                            deletedAt: auditRows[0].deletedAt,
                            deletedCounts
                        };
                    }
                );
                if (!deleted) return response.status(404).json({ error: "Subject not found." });
                return response.json(deleted);
            } catch (error) {
                if (error?.code === "23503") {
                    return response.status(409).json({
                        error: `Deletion was rolled back because a foreign-key dependency in ${error.table || "an unmanaged table"} blocked removal${error.constraint ? ` (${error.constraint})` : ""}. No data was deleted.`
                    });
                }
                throw error;
            }
        }
    );

    router.post("/subjects", authenticate, requireCsrf,
        validateRequest({ body: createSubjectSchema }),
        async (request, response) => {
            const { name, code, forms } = request.validated.body;
            const pool = poolProvider();
            const client = await pool.connect();
            let transactionStarted = false;
            let releaseError;
            try {
                await client.query("BEGIN");
                transactionStarted = true;
                const { rows } = await client.query(`
                    INSERT INTO subjects (name, code, is_active)
                    VALUES ($1, $2, true)
                    RETURNING id, name, code, is_active AS "isActive"
                `, [name, code]);
                const subject = rows[0];
                await client.query(`
                    INSERT INTO subject_form_offerings (subject_id, form_number)
                    SELECT $1, selected.form_number
                    FROM unnest($2::smallint[]) AS selected(form_number)
                `, [subject.id, forms]);
                await client.query("COMMIT");
                transactionStarted = false;
                return response.status(201).json({
                    subject: { ...subject, forms }
                });
            } catch (error) {
                if (transactionStarted) {
                    try {
                        await client.query("ROLLBACK");
                    } catch (rollbackError) {
                        releaseError = rollbackError;
                        throw new AggregateError(
                            [error, rollbackError],
                            "Subject creation failed and could not be rolled back."
                        );
                    }
                }
                if (error?.code === "23505" &&
                    ["subjects_name_key", "subjects_code_uq"].includes(error.constraint)) {
                    return response.status(409).json({
                        error: error.constraint === "subjects_code_uq"
                            ? "A subject already uses this code."
                            : "A subject with this name already exists."
                    });
                }
                throw error;
            } finally {
                client.release(releaseError);
            }
        }
    );

    router.get("/teachers", authenticate, async (request, response) => {
        const { rows } = await withRequestContext(poolProvider(), {
            role: "admin"
        }, client => client.query(`
            WITH active_period AS (
                SELECT years.id AS academic_year_id, terms.id AS term_id
                FROM academic_years AS years
                JOIN terms ON terms.academic_year_id = years.id
                WHERE years.is_active AND terms.is_open
                LIMIT 1
            )
            SELECT profiles.id, profiles.first_name AS "firstName",
                   profiles.last_name AS "lastName",
                   profiles.first_name || ' ' || coalesce(profiles.last_name, '') AS "fullName",
                   profiles.email, profiles.phone, profiles.staff_id AS "staffId",
                   profiles.status, profiles.created_at AS "createdAt",
                   coalesce(assigned.subjects, '[]'::json) AS subjects,
                   class_teacher.class_id AS "classId",
                   class_teacher.class_name AS "className",
                   class_teacher.form_number AS "formNumber",
                   class_teacher.stream AS "classStream",
                   (SELECT count(*)::integer
                    FROM (
                        SELECT marks.student_id, marks.subject_id,
                               marks.term_id, marks.academic_year_id
                        FROM student_subject_marks AS marks
                        JOIN teacher_subject_assignments AS assignments
                          ON assignments.id = marks.teacher_subject_assignment_id
                        WHERE assignments.teacher_id = profiles.id
                        UNION
                        SELECT results.student_id, results.subject_id,
                               results.term_id, results.academic_year_id
                        FROM teacher_subject_results AS results
                        WHERE results.teacher_profile_id = profiles.id
                    ) AS saved) AS "savedMarksCount",
                   (SELECT count(DISTINCT class_id)::integer
                    FROM teacher_subject_assignments AS assignments
                    WHERE assignments.teacher_id = profiles.id
                      AND assignments.class_id IS NOT NULL) AS "assignedClassesCount"
            FROM teacher_profiles AS profiles
            LEFT JOIN LATERAL (
                SELECT json_agg(
                    json_build_object('id', assigned.id, 'name', assigned.name)
                    ORDER BY assigned.name
                ) AS subjects
                FROM (
                    SELECT DISTINCT subjects.id, subjects.name
                    FROM teacher_subject_assignments AS assignments
                    JOIN subjects ON subjects.id = assignments.subject_id
                    JOIN active_period
                      ON active_period.academic_year_id = assignments.academic_year_id
                     AND active_period.term_id = assignments.term_id
                    WHERE assignments.teacher_id = profiles.id
                      AND assignments.is_active
                ) AS assigned
            ) AS assigned ON true
            LEFT JOIN LATERAL (
                SELECT assignments.class_id, classes.name AS class_name,
                       classes.form_number, classes.stream
                FROM class_teacher_assignments AS assignments
                JOIN active_period
                  ON active_period.academic_year_id = assignments.academic_year_id
                 AND active_period.term_id = assignments.term_id
                JOIN classes ON classes.id = assignments.class_id
                WHERE assignments.teacher_profile_id = profiles.id
                  AND assignments.revision = (
                      SELECT max(latest.revision)
                      FROM class_teacher_assignments AS latest
                      WHERE latest.class_id = assignments.class_id
                        AND latest.academic_year_id = assignments.academic_year_id
                        AND latest.term_id = assignments.term_id
                  )
                ORDER BY assignments.created_at DESC, assignments.revision DESC
                LIMIT 1
            ) AS class_teacher ON true
            ORDER BY profiles.created_at DESC, profiles.last_name, profiles.first_name
        `));
        return response.json({ teachers: rows });
    });

    router.post("/teachers", authenticate, requireCsrf,
        validateRequest({ body: createTeacherSchema }),
        async (request, response) => {
            const input = request.validated.body;
            const email = input.email.toLowerCase();
            const fullName = `${input.firstName} ${input.lastName}`;
            let teacher;
            try {
                teacher = await updateActivePeriod(poolProvider(), async client => {
                    const { rows: periodRows } = await client.query(`
                        SELECT years.id AS academic_year_id, terms.id AS term_id
                        FROM academic_years AS years
                        JOIN terms ON terms.academic_year_id = years.id
                        WHERE years.is_active AND terms.is_open
                        LIMIT 1
                        FOR SHARE OF years, terms
                    `);
                    const period = periodRows[0];
                    if (!period) {
                        const error = new Error("Set an active academic year and term before adding teachers.");
                        error.status = 409;
                        throw error;
                    }

                    const { rows: subjectRows } = await client.query(`
                        SELECT id
                        FROM subjects
                        WHERE id = ANY($1::uuid[]) AND is_active
                    `, [input.subjectIds]);
                    if (subjectRows.length !== input.subjectIds.length) {
                        const error = new Error("Choose active subjects from the school catalogue.");
                        error.status = 422;
                        throw error;
                    }

                    const { rows: userRows } = await client.query(`
                        INSERT INTO users (email, role, is_active, display_name)
                        VALUES ($1, 'teacher', $2, $3)
                        RETURNING id
                    `, [email, input.status === "active", fullName]);
                    const { rows: profileRows } = await client.query(`
                        INSERT INTO teacher_profiles
                            (user_id, full_name, first_name, last_name, email, phone, status)
                        VALUES ($1, $2, $3, $4, $5, $6, $7)
                        RETURNING id, first_name AS "firstName", last_name AS "lastName",
                                  email, phone, staff_id AS "staffId", status,
                                  created_at AS "createdAt"
                    `, [
                        userRows[0].id,
                        fullName,
                        input.firstName,
                        input.lastName,
                        email,
                        input.phone || null,
                        input.status
                    ]);
                    await client.query(`
                        INSERT INTO teacher_subject_assignments
                            (teacher_id, class_id, subject_id, academic_year_id, term_id)
                        SELECT $1, NULL, selected.subject_id, $2, $3
                        FROM unnest($4::uuid[]) AS selected(subject_id)
                    `, [
                        profileRows[0].id,
                        period.academic_year_id,
                        period.term_id,
                        input.subjectIds
                    ]);
                    if (input.classId) {
                        await saveTeacherClassAssignment(client, {
                            teacherProfileId: profileRows[0].id,
                            classId: input.classId,
                            period: {
                                academicYearId: period.academic_year_id,
                                termId: period.term_id
                            },
                            assignedByUserId: request.auth.userId
                        });
                    }
                    return profileRows[0];
                });
            } catch (error) {
                if ([404, 409, 422].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                if (error?.code === "23505" &&
                    ["users_email_lower_uq", "teacher_profiles_email_lower_uq"].includes(error.constraint)) {
                    return response.status(409).json({ error: "A teacher already uses this email address." });
                }
                throw error;
            }

            const emailDelivery = await sendTeacherEmail(email, "invite");
            return response.status(201).json({
                message: emailDelivery.emailSent ? "Teacher created and invite email sent." : "Teacher created.",
                teacher,
                ...emailDelivery
            });
        }
    );

    router.put("/teachers/:id/subjects", authenticate, requireCsrf,
        validateRequest({ params: teacherIdParamsSchema, body: teacherSubjectsSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { subjectIds } = request.validated.body;
            const passwordHash = request.validated.body.newPassword
                ? await argon2.hash(request.validated.body.newPassword, {
                    type: argon2.argon2id,
                    memoryCost: 65536,
                    timeCost: 3,
                    parallelism: 1
                })
                : null;
            try {
                const subjects = await updateActivePeriod(poolProvider(), async client => {
                    const { rows: periodRows } = await client.query(`
                        SELECT years.id AS academic_year_id, terms.id AS term_id
                        FROM academic_years AS years
                        JOIN terms ON terms.academic_year_id = years.id
                        WHERE years.is_active AND terms.is_open
                        LIMIT 1
                        FOR SHARE OF years, terms
                    `);
                    const period = periodRows[0];
                    if (!period) {
                        const error = new Error("Set an active academic year and term before editing teacher subjects.");
                        error.status = 409;
                        throw error;
                    }

                    const { rows: teacherRows } = await client.query(
                        "SELECT id FROM teacher_profiles WHERE id = $1 FOR UPDATE",
                        [id]
                    );
                    if (!teacherRows[0]) {
                        const error = new Error("Teacher not found.");
                        error.status = 404;
                        throw error;
                    }
                    const { rows: subjectRows } = await client.query(`
                        SELECT subjects.id
                        FROM subjects
                        WHERE subjects.id = ANY($1::uuid[])
                          AND (
                              subjects.is_active
                              OR EXISTS (
                                  SELECT 1
                                  FROM teacher_subject_assignments AS assignments
                                  WHERE assignments.teacher_id = $2
                                    AND assignments.academic_year_id = $3
                                    AND assignments.term_id = $4
                                    AND assignments.subject_id = subjects.id
                                    AND assignments.is_active
                              )
                          )
                    `, [subjectIds, id, period.academic_year_id, period.term_id]);
                    if (subjectRows.length !== subjectIds.length) {
                        const error = new Error("Choose active subjects from the school catalogue.");
                        error.status = 422;
                        throw error;
                    }

                    await client.query(`
                        UPDATE teacher_subject_assignments
                        SET is_active = false
                        WHERE teacher_id = $1
                          AND academic_year_id = $2
                          AND term_id = $3
                          AND is_active
                          AND NOT (subject_id = ANY($4::uuid[]))
                    `, [id, period.academic_year_id, period.term_id, subjectIds]);
                    await client.query(`
                        INSERT INTO teacher_subject_assignments
                            (teacher_id, class_id, subject_id, academic_year_id, term_id)
                        SELECT $1, NULL, selected.subject_id, $2, $3
                        FROM unnest($4::uuid[]) AS selected(subject_id)
                        ON CONFLICT (teacher_id, subject_id, academic_year_id, term_id)
                            WHERE term_id IS NOT NULL
                        DO UPDATE SET is_active = true
                    `, [id, period.academic_year_id, period.term_id, subjectIds]);
                    if (passwordHash) {
                        await client.query(`
                            UPDATE teacher_profiles
                            SET password_hash = $2, status = 'active'
                            WHERE id = $1
                        `, [id, passwordHash]);
                        await client.query(`
                            UPDATE users
                            SET is_active = true
                            WHERE id = (
                                SELECT user_id FROM teacher_profiles WHERE id = $1
                            ) AND role = 'teacher'
                        `, [id]);
                    }
                    if (Object.prototype.hasOwnProperty.call(
                        request.validated.body,
                        "classId"
                    )) {
                        await saveTeacherClassAssignment(client, {
                            teacherProfileId: id,
                            classId: request.validated.body.classId,
                            period: {
                                academicYearId: period.academic_year_id,
                                termId: period.term_id
                            },
                            assignedByUserId: request.auth.userId
                        });
                    }
                    const { rows } = await client.query(`
                        SELECT DISTINCT subjects.id, subjects.name
                        FROM teacher_subject_assignments AS assignments
                        JOIN subjects ON subjects.id = assignments.subject_id
                        WHERE assignments.teacher_id = $1
                          AND assignments.academic_year_id = $2
                          AND assignments.term_id = $3
                          AND assignments.is_active
                        ORDER BY subjects.name
                    `, [id, period.academic_year_id, period.term_id]);
                    return rows;
                });
                return response.json({ subjects });
            } catch (error) {
                if ([404, 409, 422].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.delete("/teachers/:id", authenticate, requireCsrf,
        validateRequest({ params: teacherIdParamsSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const result = await withRequestContext(poolProvider(), {
                role: "admin"
            }, async client => {
                const { rows: teacherRows } = await client.query(`
                    SELECT id, user_id
                    FROM teacher_profiles
                    WHERE id = $1
                    FOR UPDATE
                `, [id]);
                if (!teacherRows[0]) return { status: 404, error: "Teacher not found." };
                const { rows: dependencyRows } = await client.query(`
                    SELECT count(*)::integer AS "savedMarksCount"
                    FROM (
                        SELECT marks.student_id, marks.subject_id,
                               marks.term_id, marks.academic_year_id
                        FROM student_subject_marks AS marks
                        JOIN teacher_subject_assignments AS assignments
                          ON assignments.id = marks.teacher_subject_assignment_id
                        WHERE assignments.teacher_id = $1
                        UNION
                        SELECT results.student_id, results.subject_id,
                               results.term_id, results.academic_year_id
                        FROM teacher_subject_results AS results
                        WHERE results.teacher_profile_id = $1
                    ) AS saved
                `, [id]);
                const savedMarksCount = dependencyRows[0].savedMarksCount;
                if (savedMarksCount > 0) {
                    return {
                        status: 400,
                        error: "This teacher has saved marks or remarks. Deactivate instead.",
                        savedMarksCount
                    };
                }
                await client.query(
                    "DELETE FROM teacher_subject_assignments WHERE teacher_id = $1",
                    [id]
                );
                await client.query("DELETE FROM teacher_profiles WHERE id = $1", [id]);
                await client.query(
                    "DELETE FROM users WHERE id = $1 AND role = 'teacher'",
                    [teacherRows[0].user_id]
                );
                return { deleted: true };
            });
            if (result.status) {
                return response.status(result.status).json({
                    error: result.error,
                    ...(result.savedMarksCount === undefined
                        ? {}
                        : { savedMarksCount: result.savedMarksCount })
                });
            }
            return response.json({ deleted: true });
        }
    );

    router.patch("/teachers/:id/active", authenticate, requireCsrf,
        validateRequest({ params: teacherIdParamsSchema, body: activeSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { isActive } = request.validated.body;
            const result = await withTransaction(poolProvider(), async client => {
                const { rows } = await client.query(`
                    UPDATE teacher_profiles
                    SET status = $2, updated_at = now()
                    WHERE id = $1
                    RETURNING id, user_id, status
                `, [id, isActive ? "active" : "inactive"]);
                if (!rows[0]) return undefined;
                await client.query(
                    "UPDATE users SET is_active = $2, updated_at = now() WHERE id = $1",
                    [rows[0].user_id, isActive]
                );
                if (!isActive) {
                    await client.query(`
                        UPDATE teacher_auth_sessions
                        SET revoked_at = now()
                        WHERE teacher_profile_id = $1 AND revoked_at IS NULL
                    `, [id]);
                }
                return { id: rows[0].id, status: rows[0].status };
            }, "Teacher status update failed and could not be rolled back.");
            if (!result) return response.status(404).json({ error: "Teacher not found." });
            return response.json({ teacher: result });
        }
    );

    router.post("/teachers/:id/resend-invite", authenticate, requireCsrf,
        validateRequest({ params: teacherIdParamsSchema }),
        async (request, response) => {
            const { rows } = await poolProvider().query(`
                SELECT id, email
                FROM teacher_profiles
                WHERE id = $1
                LIMIT 1
            `, [request.validated.params.id]);
            const teacher = rows[0];
            if (!teacher) return response.status(404).json({ error: "Teacher not found." });
            const emailDelivery = await sendTeacherEmail(teacher.email, "resend");
            return response.json({
                message: emailDelivery.emailSent ? "Invite email sent." : "Invite email could not be sent.",
                ...emailDelivery
            });
        }
    );

    // ---- Administrator management (multiple admins) ----

    router.get("/admins", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            SELECT users.id, users.email, users.display_name AS "displayName",
                   users.is_active AS "isActive", users.password_set AS "passwordSet",
                   users.created_at AS "createdAt"
            FROM users
            WHERE users.role = 'admin'
            ORDER BY users.created_at, users.email
        `);
        return response.json({ admins: rows });
    });

    router.post("/admins", authenticate, requireCsrf,
        validateRequest({ body: createAdminSchema }),
        async (request, response) => {
            const input = request.validated.body;
            const email = input.email.toLowerCase();
            const fullName = `${input.firstName} ${input.lastName}`;
            let admin;
            try {
                const { rows } = await poolProvider().query(`
                    INSERT INTO users (email, role, is_active, display_name, password_set)
                    VALUES ($1, 'admin', true, $2, false)
                    RETURNING id, email, display_name AS "displayName",
                              is_active AS "isActive", password_set AS "passwordSet",
                              created_at AS "createdAt"
                `, [email, fullName]);
                admin = rows[0];
            } catch (error) {
                if (error?.code === "23505" &&
                    ["users_email_lower_uq", "users_email_key"].includes(error.constraint)) {
                    return response.status(409).json({ error: "Admin with this email already exists" });
                }
                throw error;
            }
            const emailDelivery = await sendTeacherEmail(email, "invite");
            return response.status(201).json({
                message: emailDelivery.emailSent
                    ? `Invite sent to ${email} - they must click the link to create their password.`
                    : "Admin created but invite email failed - Resend invite",
                admin,
                ...emailDelivery
            });
        }
    );

    router.post("/admins/:id/resend-invite", authenticate, requireCsrf,
        validateRequest({ params: adminIdParamsSchema }),
        async (request, response) => {
            const { rows } = await poolProvider().query(`
                SELECT id, email
                FROM users
                WHERE id = $1 AND role = 'admin'
                LIMIT 1
            `, [request.validated.params.id]);
            const admin = rows[0];
            if (!admin) return response.status(404).json({ error: "Administrator not found." });
            const emailDelivery = await sendTeacherEmail(admin.email, "resend");
            return response.json({
                message: emailDelivery.emailSent
                    ? `Invite sent to ${admin.email} - they must click the link to create their password.`
                    : "Admin created but invite email failed - Resend invite",
                ...emailDelivery
            });
        }
    );

    router.patch("/admins/:id/active", authenticate, requireCsrf,
        validateRequest({ params: adminIdParamsSchema, body: activeSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { isActive } = request.validated.body;
            if (id === request.auth.userId) {
                return response.status(409).json({ error: "You cannot deactivate your own account." });
            }
            if (!isActive) {
                const { rows: activeRows } = await poolProvider().query(`
                    SELECT count(*)::integer AS "activeCount"
                    FROM users
                    WHERE role = 'admin' AND is_active
                `);
                if (Number(activeRows[0]?.activeCount || 0) <= 1) {
                    return response.status(409).json({
                        error: "At least one active administrator must remain."
                    });
                }
            }
            const { rows } = await poolProvider().query(`
                UPDATE users
                SET is_active = $2
                WHERE id = $1 AND role = 'admin'
                RETURNING id, email, display_name AS "displayName",
                          is_active AS "isActive"
            `, [id, isActive]);
            if (!rows[0]) return response.status(404).json({ error: "Administrator not found." });
            if (!isActive) {
                await poolProvider().query(`
                    UPDATE auth_sessions
                    SET revoked_at = $2
                    WHERE user_id = $1 AND revoked_at IS NULL
                `, [id, new Date()]);
            }
            return response.json({ admin: rows[0] });
        }
    );

    router.get("/students", authenticate, async (request, response) => {
        const { rows } = await withRequestContext(poolProvider(), {
            role: "admin"
        }, client => client.query(`
            WITH active_year AS (
                SELECT id
                FROM academic_years
                WHERE is_active
                LIMIT 1
            )
            SELECT students.id,
                   students.admission_number AS "admissionNumber",
                   students.full_name AS "fullName",
                   students.gender,
                   students.date_of_birth AS "dateOfBirth",
                   students.guardian_name AS "guardianName",
                   students.guardian_phone AS "guardianPhone",
                   students.status,
                   (SELECT count(*)::integer
                    FROM (
                        SELECT marks.subject_id, marks.term_id, marks.academic_year_id
                        FROM student_subject_marks AS marks
                        WHERE marks.student_id = students.id
                        UNION
                        SELECT results.subject_id, results.term_id, results.academic_year_id
                        FROM teacher_subject_results AS results
                        WHERE results.student_id = students.id
                    ) AS saved) AS "savedMarksCount",
                   (SELECT count(*)::integer
                    FROM student_term_report_summaries AS reports
                    WHERE reports.student_id = students.id) AS "reportsCount",
                   classes.id AS "classId",
                   classes.name AS "className",
                   classes.form_number AS "formNumber",
                   classes.stream
            FROM students
            LEFT JOIN active_year ON true
            LEFT JOIN student_class_assignments AS assignments
                ON assignments.student_id = students.id
               AND assignments.academic_year_id = active_year.id
               AND assignments.status = 'active'
            LEFT JOIN classes ON classes.id = assignments.class_id
            ORDER BY students.created_at DESC, students.full_name, students.id
        `));
        return response.json({ students: rows });
    });

    router.get("/classes", authenticate, validateRequest({ query: classesQuerySchema }), async (request, response) => {
        const includeInactive = request.validated.query.includeInactive === "true";
        const { rows } = await poolProvider().query(`
            SELECT id, name, form_number AS "formNumber", stream,
                   is_active AS "isActive"
            FROM classes
            WHERE $1::boolean OR is_active
            ORDER BY form_number, stream, name, id
        `, [includeInactive]);
        return response.json({ classes: rows });
    });

    router.post("/classes", authenticate, requireCsrf,
        validateRequest({ body: classSchema }),
        async (request, response) => {
            const { formNumber, stream } = request.validated.body;
            const name = `Form ${formNumber}${stream}`;
            try {
                const { rows } = await poolProvider().query(`
                    INSERT INTO classes (name, form_number, stream, is_active)
                    VALUES ($1, $2, $3, true)
                    RETURNING id, name, form_number AS "formNumber", stream,
                              is_active AS "isActive"
                `, [name, formNumber, stream]);
                return response.status(201).json({ class: rows[0] });
            } catch (error) {
                if (error?.code === "23505" && error.constraint === "classes_form_number_stream_key") {
                    return response.status(409).json({ error: "A class with this form and stream already exists." });
                }
                throw error;
            }
        }
    );

    router.put("/classes/:id", authenticate, requireCsrf,
        validateRequest({ params: classIdParamsSchema, body: classSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { formNumber, stream } = request.validated.body;
            const name = `Form ${formNumber}${stream}`;
            try {
                const { rows } = await poolProvider().query(`
                    UPDATE classes
                    SET name = $2, form_number = $3, stream = $4
                    WHERE id = $1
                    RETURNING id, name, form_number AS "formNumber", stream,
                              is_active AS "isActive"
                `, [id, name, formNumber, stream]);
                if (!rows[0]) return response.status(404).json({ error: "Class not found." });
                return response.json({ class: rows[0] });
            } catch (error) {
                if (error?.code === "23505" && error.constraint === "classes_form_number_stream_key") {
                    return response.status(409).json({ error: "A class with this form and stream already exists." });
                }
                throw error;
            }
        }
    );

    router.delete("/classes/:id", authenticate, requireCsrf,
        validateRequest({ params: classIdParamsSchema }),
        async (request, response) => {
            const { rows } = await poolProvider().query(`
                UPDATE classes
                SET is_active = false
                WHERE id = $1
                RETURNING id, name, form_number AS "formNumber", stream,
                          is_active AS "isActive"
            `, [request.validated.params.id]);
            if (!rows[0]) return response.status(404).json({ error: "Class not found." });
            return response.json({ class: rows[0] });
        }
    );

    router.get("/reports", authenticate,
        validateRequest({ query: reportsQuerySchema }),
        async (request, response) => {
            const result = await withRequestContext(poolProvider(), { role: "admin" },
                client => fetchAdminReportData(client, request.validated.query));
            if (result.error) return response.status(result.status).json({ error: result.error });
            return response.json(result);
        }
    );

    router.put("/class-teacher-assignments", authenticate, requireCsrf,
        validateRequest({ body: classTeacherAssignmentSchema }),
        async (request, response) => {
            const { classId, termId, teacherProfileId } = request.validated.body;
            try {
                const assignment = await withRequestContext(
                    poolProvider(),
                    { role: "admin" },
                    async client => {
                        const { rows: periodRows } = await client.query(`
                            SELECT classes.id AS "classId",
                                   terms.academic_year_id AS "academicYearId"
                            FROM classes
                            JOIN terms ON terms.id = $2
                            WHERE classes.id = $1
                        `, [classId, termId]);
                        const period = periodRows[0];
                        if (!period) {
                            const error = new Error("Class or reporting term not found.");
                            error.status = 404;
                            throw error;
                        }
                        if (teacherProfileId) {
                            const { rows: teacherRows } = await client.query(`
                                SELECT id
                                FROM teacher_profiles
                                WHERE id = $1 AND status = 'active'
                            `, [teacherProfileId]);
                            if (!teacherRows[0]) {
                                const error = new Error("Active teacher not found.");
                                error.status = 404;
                                throw error;
                            }
                        }
                        // Adding a form teacher must never remove existing
                        // ones: copy-forward keeps all current teachers in the
                        // new snapshot revision.
                        const revision = await appendClassTeacherAssignment(client, {
                            classId,
                            academicYearId: period.academicYearId,
                            termId,
                            teacherProfileId,
                            assignedByUserId: request.auth.userId,
                            copyCurrent: true
                        });
                        return {
                            classId,
                            academicYearId: period.academicYearId,
                            termId,
                            teacherProfileId,
                            revision
                        };
                    }
                );
                return response.json({ assignment });
            } catch (error) {
                if (error.status === 404) {
                    return response.status(error.status).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.delete("/class-teacher-assignments", authenticate, requireCsrf,
        validateRequest({ body: classTeacherAssignmentSchema }),
        async (request, response) => {
            const { classId, termId, teacherProfileId } = request.validated.body;
            if (!teacherProfileId) {
                return response.status(422).json({
                    error: "Choose the form teacher to remove."
                });
            }
            try {
                const removal = await withRequestContext(
                    poolProvider(),
                    { role: "admin" },
                    async client => {
                        const { rows: periodRows } = await client.query(`
                            SELECT classes.id AS "classId",
                                   terms.academic_year_id AS "academicYearId"
                            FROM classes
                            JOIN terms ON terms.id = $2
                            WHERE classes.id = $1
                        `, [classId, termId]);
                        const period = periodRows[0];
                        if (!period) {
                            const error = new Error("Class or reporting term not found.");
                            error.status = 404;
                            throw error;
                        }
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
                        `, [classId, period.academicYearId, termId, teacherProfileId]);
                        if (!assignmentRows[0]) {
                            const error = new Error("That teacher is not a form teacher for this class in the selected term.");
                            error.status = 404;
                            throw error;
                        }
                        const revision = await removeClassTeacherAssignment(client, {
                            classId,
                            academicYearId: period.academicYearId,
                            termId,
                            teacherProfileId,
                            assignedByUserId: request.auth.userId
                        });
                        return { classId, termId, teacherProfileId, revision };
                    }
                );
                return response.json({ removal });
            } catch (error) {
                if ([404, 422].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.put("/reports/:studentId/:classId/principal-remarks",
        authenticate, requireCsrf,
        validateRequest({
            params: reportRemarkParamsSchema,
            body: principalRemarkSchema
        }),
        async (request, response) => {
            const { studentId, classId } = request.validated.params;
            const { termId, remark } = request.validated.body;
            try {
                const saved = await withRequestContext(
                    poolProvider(),
                    { role: "admin" },
                    async client => {
                        const { rows } = await client.query(`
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
                        if (!rows[0]) {
                            const error = new Error(
                                "Student report not found for the selected class and term."
                            );
                            error.status = 404;
                            throw error;
                        }
                        const revision = await appendStudentReportRemark(client, {
                            studentId,
                            classId,
                            academicYearId: rows[0].academicYearId,
                            termId,
                            remarkType: "principal",
                            remark,
                            updatedByUserId: request.auth.userId
                        });
                        return { studentId, classId, termId, remark, revision };
                    }
                );
                return response.json({ remark: saved });
            } catch (error) {
                if (error.status === 404) {
                    return response.status(404).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.put("/reports/:studentId/:classId/class-teacher-remarks",
        authenticate, requireCsrf,
        validateRequest({
            params: reportRemarkParamsSchema,
            body: principalRemarkSchema
        }),
        async (request, response) => {
            const { studentId, classId } = request.validated.params;
            const { termId, remark } = request.validated.body;
            try {
                const saved = await withRequestContext(
                    poolProvider(),
                    { role: "admin" },
                    async client => {
                        const { rows } = await client.query(`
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
                        if (!rows[0]) {
                            const error = new Error(
                                "Student report not found for the selected class and term."
                            );
                            error.status = 404;
                            throw error;
                        }
                        const revision = await appendStudentReportRemark(client, {
                            studentId,
                            classId,
                            academicYearId: rows[0].academicYearId,
                            termId,
                            remarkType: "class_teacher",
                            remark,
                            updatedByUserId: request.auth.userId
                        });
                        await client.query(`
                            INSERT INTO audit_logs
                                (actor_user_id, action, entity_type, entity_id, details)
                            VALUES ($1, $2, $3, $4, $5)
                        `, [
                            request.auth.userId,
                            "update",
                            "student_report_remark",
                            studentId,
                            JSON.stringify({
                                remarkType: "class_teacher",
                                classId,
                                termId,
                                revision
                            })
                        ]);
                        return { studentId, classId, termId, remark, revision };
                    }
                );
                return response.json({ remark: saved });
            } catch (error) {
                if (error.status === 404) {
                    return response.status(404).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    router.post("/reports/download", authenticate, requireCsrf,
        validateRequest({ body: reportDownloadSchema }),
        async (request, response, next) => {
            try {
                const { termId, bulk, reports: requestedReports } = request.validated.body;
                const result = await withRequestContext(poolProvider(), { role: "admin" },
                    client => fetchAdminReportData(client, { termId }));
                if (result.error) return response.status(result.status).json({ error: result.error });

                let eligibleReports;
                try {
                    eligibleReports = selectReportsForDownload(
                        result.reports,
                        requestedReports,
                        bulk
                    );
                } catch (error) {
                    if ([400, 404, 422].includes(error.status)) {
                        return response.status(error.status).json({ error: error.message });
                    }
                    throw error;
                }
                if (!bulk) {
                    const report = eligibleReports[0];
                    const pdf = await createStudentReportPdfBuffer(report);
                    response.type("application/pdf");
                    response.attachment(safeReportFilename(report));
                    return response.send(pdf);
                }

                const archive = new yazl.ZipFile();
                const archiveOutputError = new Promise((resolve, reject) =>
                    archive.outputStream.once("error", reject)
                );
                response.type("application/zip");
                response.attachment(
                    `Student_Progress_Reports_${result.period.termName}_${result.period.academicYear}`
                        .replace(/[^A-Za-z0-9._-]+/g, "_") + ".zip"
                );
                archive.outputStream.pipe(response);
                await Promise.race([
                    (async () => {
                        await appendReportPdfsToArchive(archive, eligibleReports);
                        archive.end();
                        await finished(archive.outputStream);
                    })(),
                    archiveOutputError
                ]);
                return undefined;
            } catch (error) {
                if (response.headersSent) {
                    response.destroy(error);
                    return undefined;
                }
                return next(error);
            }
        }
    );

    router.get("/performance-analysis", authenticate,
        validateRequest({ query: performanceQuerySchema }),
        async (request, response) => {
            const pool = poolProvider();
            const filters = request.validated.query;
            const [classResult, subjectResult, yearResult, termResult, periodResult] = await Promise.all([
                pool.query(`
                    SELECT id, name, form_number AS "formNumber", stream,
                           is_active AS "isActive"
                    FROM classes
                    ORDER BY form_number, stream, name, id
                `),
                pool.query(`
                    SELECT id, name, is_active AS "isActive"
                    FROM subjects
                    ORDER BY name
                `),
                pool.query(`
                    SELECT id, label, starts_on AS "startsOn", ends_on AS "endsOn",
                           is_active AS "isActive"
                    FROM academic_years
                    ORDER BY starts_on DESC NULLS LAST, label DESC
                `),
                pool.query(`
                    SELECT id, academic_year_id AS "academicYearId", name,
                           starts_on AS "startsOn", ends_on AS "endsOn", is_open AS "isOpen"
                    FROM terms
                    ORDER BY starts_on, name
                `),
                pool.query(`
                    SELECT years.id AS "academicYearId", terms.id AS "termId"
                    FROM academic_years AS years
                    LEFT JOIN terms ON terms.academic_year_id = years.id AND terms.is_open
                    WHERE years.is_active
                    LIMIT 1
                `)
            ]);
            const activePeriod = periodResult.rows[0] || {};
            const academicYearId = filters.academicYearId ?? activePeriod.academicYearId ?? null;
            const termId = filters.termId ??
                (filters.academicYearId ? null : activePeriod.termId ?? null);
            const { rows } = await withRequestContext(pool, { role: "admin" }, client => client.query(`
                WITH results AS (
                    SELECT marks.id, marks.student_id, marks.subject_id, marks.class_id,
                           marks.academic_year_id, marks.term_id, marks.mark::numeric,
                           marks.position::text AS position, marks.teacher_remark
                    FROM student_subject_marks AS marks
                    WHERE marks.status = 'submitted'
                    UNION ALL
                    SELECT saved.id, saved.student_id, saved.subject_id, NULL::uuid AS class_id,
                           saved.academic_year_id, saved.term_id, saved.mark,
                           saved.position, saved.teacher_remark
                    FROM teacher_subject_results AS saved
                    WHERE NOT EXISTS (
                          SELECT 1
                          FROM student_subject_marks AS marks
                          WHERE marks.student_id = saved.student_id
                            AND marks.subject_id = saved.subject_id
                            AND marks.academic_year_id = saved.academic_year_id
                            AND marks.term_id = saved.term_id
                            AND marks.status = 'submitted'
                      )
                )
                SELECT results.id, students.id AS "studentId",
                       students.full_name AS "studentName",
                       students.admission_number AS "admissionNumber",
                       classes.id AS "classId", classes.name AS "className",
                       subjects.id AS "subjectId", subjects.name AS "subjectName",
                       results.academic_year_id AS "academicYearId",
                       years.label AS "academicYear",
                       results.term_id AS "termId", terms.name AS "termName",
                       results.mark, results.position, results.teacher_remark AS remark
                FROM results
                JOIN students ON students.id = results.student_id AND students.status = 'active'
                LEFT JOIN LATERAL (
                    SELECT assignments.class_id
                    FROM student_class_assignments AS assignments
                    WHERE assignments.student_id = results.student_id
                      AND assignments.academic_year_id = results.academic_year_id
                      AND assignments.status = 'active'
                    LIMIT 1
                ) AS enrollment ON true
                JOIN classes ON classes.id = coalesce(results.class_id, enrollment.class_id)
                JOIN subjects ON subjects.id = results.subject_id
                JOIN academic_years AS years ON years.id = results.academic_year_id
                JOIN terms ON terms.id = results.term_id
                WHERE ($1::uuid IS NULL OR results.academic_year_id = $1)
                  AND ($2::uuid IS NULL OR results.term_id = $2)
                  AND ($3::uuid IS NULL OR classes.id = $3)
                  AND ($4::uuid IS NULL OR subjects.id = $4)
                ORDER BY classes.form_number, classes.stream, students.full_name, subjects.name
            `, [academicYearId, termId, filters.classId ?? null, filters.subjectId ?? null]));
            return response.json({
                classes: classResult.rows,
                subjects: subjectResult.rows,
                academicYears: yearResult.rows,
                terms: termResult.rows,
                activeAcademicYearId: activePeriod.academicYearId ?? null,
                activeTermId: activePeriod.termId ?? null,
                results: rows
            });
        }
    );

    router.post("/students", authenticate, requireCsrf, rejectMultipleStudentClasses,
        validateRequest({ body: studentSchema }),
        async (request, response) => {
            const input = request.validated.body;
            try {
                const student = await withTransaction(
                    poolProvider(),
                    async client => {
                        const { rows } = await client.query(`
                            INSERT INTO students
                                (admission_number, full_name, gender, date_of_birth,
                                 guardian_name, guardian_phone, status)
                            VALUES ($1, $2, $3, $4, $5, $6, 'active')
                            RETURNING id, admission_number AS "admissionNumber",
                                      full_name AS "fullName", gender,
                                      date_of_birth AS "dateOfBirth",
                                      guardian_name AS "guardianName",
                                      guardian_phone AS "guardianPhone",
                                      status
                        `, [
                            input.admissionNumber,
                            input.fullName,
                            input.gender,
                            input.dateOfBirth,
                            input.guardianName || null,
                            input.guardianPhone || null
                        ]);
                        await applyStudentClass(client, rows[0].id, input.classId);
                        return rows[0];
                    },
                    "Student creation failed and could not be rolled back."
                );
                return response.status(201).json({ student });
            } catch (error) {
                if ([409, 422].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                if (error?.code === "23505" && error.constraint === "students_admission_number_key") {
                    return response.status(409).json({ error: "A student already uses this admission number." });
                }
                throw error;
            }
        }
    );

    router.put("/students/:id", authenticate, requireCsrf, rejectMultipleStudentClasses,
        validateRequest({ params: studentIdParamsSchema, body: studentSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const input = request.validated.body;
            try {
                const student = await withTransaction(
                    poolProvider(),
                    async client => {
                        const { rows } = await client.query(`
                            UPDATE students
                            SET admission_number = $2,
                                full_name = $3,
                                gender = $4,
                                date_of_birth = $5,
                                guardian_name = $6,
                                guardian_phone = $7,
                                updated_at = now()
                            WHERE id = $1
                            RETURNING id, admission_number AS "admissionNumber",
                                      full_name AS "fullName", gender,
                                      date_of_birth AS "dateOfBirth",
                                      guardian_name AS "guardianName",
                                      guardian_phone AS "guardianPhone",
                                      status
                        `, [
                            id,
                            input.admissionNumber,
                            input.fullName,
                            input.gender,
                            input.dateOfBirth,
                            input.guardianName || null,
                            input.guardianPhone || null
                        ]);
                        if (!rows[0]) return undefined;
                        await applyStudentClass(client, id, input.classId);
                        return rows[0];
                    },
                    "Student update failed and could not be rolled back."
                );
                if (!student) return response.status(404).json({ error: "Student not found." });
                return response.json({ student });
            } catch (error) {
                if ([409, 422].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                if (error?.code === "23505" && error.constraint === "students_admission_number_key") {
                    return response.status(409).json({ error: "A student already uses this admission number." });
                }
                throw error;
            }
        }
    );

    router.delete("/students/:id", authenticate, requireCsrf,
        validateRequest({ params: studentIdParamsSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const result = await withRequestContext(poolProvider(), {
                role: "admin"
            }, async client => {
                const { rows: studentRows } = await client.query(
                    "SELECT id FROM students WHERE id = $1 FOR UPDATE",
                    [id]
                );
                if (!studentRows[0]) return { status: 404, error: "Student not found." };
                const { rows: dependencyRows } = await client.query(`
                    SELECT
                        (SELECT count(*)::integer
                         FROM (
                             SELECT marks.subject_id, marks.term_id, marks.academic_year_id
                             FROM student_subject_marks AS marks
                             WHERE marks.student_id = $1
                             UNION
                             SELECT results.subject_id, results.term_id, results.academic_year_id
                             FROM teacher_subject_results AS results
                             WHERE results.student_id = $1
                         ) AS saved) AS "savedMarksCount",
                        (SELECT count(*)::integer
                         FROM student_term_report_summaries AS reports
                         WHERE reports.student_id = $1) AS "reportsCount"
                `, [id]);
                const dependencies = dependencyRows[0];
                if (dependencies.savedMarksCount > 0 || dependencies.reportsCount > 0) {
                    return {
                        status: 400,
                        error: "This student has saved results or reports. Archive instead.",
                        ...dependencies
                    };
                }
                await client.query(
                    "DELETE FROM student_class_assignments WHERE student_id = $1",
                    [id]
                );
                await client.query("DELETE FROM students WHERE id = $1", [id]);
                return { deleted: true };
            });
            if (result.status) {
                return response.status(result.status).json({
                    error: result.error,
                    ...(result.savedMarksCount === undefined
                        ? {}
                        : {
                            savedMarksCount: result.savedMarksCount,
                            reportsCount: result.reportsCount
                        })
                });
            }
            return response.json({ deleted: true });
        }
    );

    router.post("/students/:id/archive", authenticate, requireCsrf,
        validateRequest({ params: studentIdParamsSchema }),
        async (request, response) => {
            const { rows } = await poolProvider().query(`
                UPDATE students
                SET status = 'archived', updated_at = now()
                WHERE id = $1
                RETURNING id, status
            `, [request.validated.params.id]);
            if (!rows[0]) return response.status(404).json({ error: "Student not found." });
            return response.json({ student: rows[0] });
        }
    );

    router.get("/academic-years", authenticate, async (request, response) => {
        const { rows } = await poolProvider().query(`
            SELECT id, label, starts_on AS "startsOn", ends_on AS "endsOn",
                   is_active AS "isActive", created_at AS "createdAt"
            FROM academic_years
            ORDER BY starts_on NULLS LAST, label, id
        `);
        return response.json({ academicYears: rows });
    });

    router.post("/academic-years", authenticate, requireCsrf,
        validateRequest({ body: createYearSchema }),
        async (request, response) => {
            const { label, startsOn, endsOn } = request.validated.body;
            try {
                const { rows } = await poolProvider().query(`
                    INSERT INTO academic_years (label, starts_on, ends_on, is_active)
                    VALUES ($1, $2, $3, false)
                    RETURNING id, label, starts_on AS "startsOn", ends_on AS "endsOn",
                              is_active AS "isActive", created_at AS "createdAt"
                `, [label, startsOn ?? null, endsOn ?? null]);
                return response.status(201).json({ academicYear: rows[0] });
            } catch (error) {
                if (respondWithPeriodConflict(error, response)) return;
                throw error;
            }
        }
    );

    router.patch("/academic-years/:id/active", authenticate, requireCsrf,
        validateRequest({ params: periodIdParamsSchema, body: activeSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { isActive } = request.validated.body;
            try {
                const year = await updateActivePeriod(poolProvider(), async client => {
                    const { rows: targetRows } = await client.query(
                        "SELECT id FROM academic_years WHERE id = $1 FOR UPDATE",
                        [id]
                    );
                    if (!targetRows[0]) return undefined;
                    if (isActive) {
                        await client.query(
                            "UPDATE academic_years SET is_active = false WHERE is_active AND id <> $1",
                            [id]
                        );
                    }
                    const { rows } = await client.query(`
                        UPDATE academic_years
                        SET is_active = $2
                        WHERE id = $1
                        RETURNING id, label, starts_on AS "startsOn", ends_on AS "endsOn",
                                  is_active AS "isActive", created_at AS "createdAt"
                    `, [id, isActive]);
                    return rows[0];
                });
                if (!year) return response.status(404).json({ error: "Academic year not found." });
                return response.json({ academicYear: year });
            } catch (error) {
                if (respondWithPeriodConflict(error, response)) return;
                throw error;
            }
        }
    );

    router.get("/terms", authenticate,
        validateRequest({ query: listTermsQuerySchema }),
        async (request, response) => {
            const yearId = request.validated.query.academicYearId;
            const { rows } = await poolProvider().query(`
                SELECT id, academic_year_id AS "academicYearId", name,
                       starts_on AS "startsOn", ends_on AS "endsOn",
                       is_open AS "isActive", created_at AS "createdAt"
                FROM terms
                WHERE ($1::uuid IS NULL OR academic_year_id = $1)
                ORDER BY academic_year_id, starts_on NULLS LAST, name, id
            `, [yearId ?? null]);
            return response.json({ terms: rows });
        }
    );

    router.post("/terms", authenticate, requireCsrf,
        validateRequest({ body: createTermSchema }),
        async (request, response) => {
            const { academicYearId, name, startsOn, endsOn } = request.validated.body;
            try {
                const { rows } = await poolProvider().query(`
                    INSERT INTO terms (academic_year_id, name, starts_on, ends_on, is_open)
                    VALUES ($1, $2, $3, $4, false)
                    RETURNING id, academic_year_id AS "academicYearId", name,
                              starts_on AS "startsOn", ends_on AS "endsOn",
                              is_open AS "isActive", created_at AS "createdAt"
                `, [academicYearId, name, startsOn ?? null, endsOn ?? null]);
                return response.status(201).json({ term: rows[0] });
            } catch (error) {
                if (respondWithPeriodConflict(error, response)) return;
                throw error;
            }
        }
    );

    router.patch("/terms/:id/active", authenticate, requireCsrf,
        validateRequest({ params: periodIdParamsSchema, body: activeSchema }),
        async (request, response) => {
            const { id } = request.validated.params;
            const { isActive } = request.validated.body;
            try {
                const term = await updateActivePeriod(poolProvider(), async client => {
                    const { rows: targetRows } = await client.query(
                        "SELECT academic_year_id FROM terms WHERE id = $1",
                        [id]
                    );
                    const target = targetRows[0];
                    if (!target) return undefined;
                    if (isActive) {
                        await client.query(
                            "UPDATE terms SET is_open = false WHERE academic_year_id = $1 AND is_open AND id <> $2",
                            [target.academic_year_id, id]
                        );
                    }
                    const { rows } = await client.query(`
                        UPDATE terms
                        SET is_open = $2
                        WHERE id = $1
                        RETURNING id, academic_year_id AS "academicYearId", name,
                                  starts_on AS "startsOn", ends_on AS "endsOn",
                                  is_open AS "isActive", created_at AS "createdAt"
                    `, [id, isActive]);
                    return rows[0];
                });
                if (!term) return response.status(404).json({ error: "Term not found." });
                return response.json({ term });
            } catch (error) {
                if (respondWithPeriodConflict(error, response)) return;
                throw error;
            }
        }
    );

    return router;
}

export default createAdminRouter();
