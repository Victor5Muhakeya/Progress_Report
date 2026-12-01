import { Router } from "express";
import { z } from "zod";
import { getPool } from "../config/database.js";
import {
    createTeacherAuthenticationMiddleware,
    createTeacherCsrfMiddleware
} from "../middleware/teacher-authentication.js";
import { validateRequest } from "../middleware/request-validation.js";

const idParamsSchema = z.object({ id: z.uuid() }).strict();
const resultSchema = z.object({
    subjectId: z.uuid(),
    mark: z.number().min(0).max(100),
    position: z.string().trim().max(32).optional().default(""),
    remark: z.string().trim().max(1000).optional().default("")
}).strict();
const saveResultsSchema = z.object({
    results: z.array(resultSchema).min(1).max(100)
        .refine(rows => new Set(rows.map(row => row.subjectId)).size === rows.length, {
            message: "Each subject can appear only once."
        })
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

async function transaction(pool, operation) {
    const client = await pool.connect();
    let active = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        active = true;
        const result = await operation(client);
        await client.query("COMMIT");
        active = false;
        return result;
    } catch (error) {
        if (active) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;
                throw new AggregateError(
                    [error, rollbackError],
                    "Teacher results failed and the transaction could not be rolled back."
                );
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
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
                name: [profile.firstName, profile.lastName].filter(Boolean).join(" "),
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
            SELECT DISTINCT classes.id, classes.name,
                   classes.form_number AS "formNumber", classes.stream,
                   active_period.academic_year_id AS "academicYearId",
                   active_period.academic_year_label AS "academicYear",
                   active_period.term_id AS "termId",
                   count(DISTINCT enrollment.student_id)::integer AS "studentCount"
            FROM teacher_subject_assignments AS assignments
            JOIN active_period
              ON active_period.academic_year_id = assignments.academic_year_id
             AND active_period.term_id = assignments.term_id
            JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
            JOIN classes ON classes.id = assignments.class_id AND classes.is_active
            LEFT JOIN student_class_assignments AS enrollment
              ON enrollment.class_id = classes.id
             AND enrollment.academic_year_id = active_period.academic_year_id
             AND enrollment.status = 'active'
            WHERE assignments.teacher_id = $1
              AND assignments.is_active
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
              AND EXISTS (
                  SELECT 1
                  FROM teacher_subject_assignments AS assignments
                  JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
                  WHERE assignments.teacher_id = $1
                    AND assignments.academic_year_id = active_period.academic_year_id
                    AND assignments.term_id = active_period.term_id
                    AND assignments.is_active
                    AND (assignments.class_id IS NULL OR assignments.class_id = enrollment.class_id)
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

    router.get("/students/:id/report", authenticate,
        validateRequest({ params: idParamsSchema }),
        async (request, response) => {
            const studentId = request.validated.params.id;
            const pool = poolProvider();
            const { rows: studentRows } = await pool.query(`
                WITH active_period AS (${activePeriodQuery})
                SELECT students.id, students.full_name AS "fullName",
                       students.admission_number AS "admissionNumber",
                       classes.id AS "classId", classes.name AS "className",
                       active_period.academic_year_id AS "academicYearId",
                       active_period.academic_year_label AS "academicYear",
                       active_period.term_id AS "termId",
                       active_period.term_name AS term
                FROM students
                JOIN student_class_assignments AS enrollment
                  ON enrollment.student_id = students.id AND enrollment.status = 'active'
                JOIN classes ON classes.id = enrollment.class_id AND classes.is_active
                JOIN active_period ON active_period.academic_year_id = enrollment.academic_year_id
                WHERE students.id = $1 AND students.status = 'active'
                  AND EXISTS (
                      SELECT 1
                      FROM teacher_subject_assignments AS assignments
                      JOIN subjects ON subjects.id = assignments.subject_id AND subjects.is_active
                      WHERE assignments.teacher_id = $2
                        AND assignments.academic_year_id = active_period.academic_year_id
                        AND assignments.term_id = active_period.term_id
                        AND assignments.is_active
                        AND (assignments.class_id IS NULL OR assignments.class_id = enrollment.class_id)
                  )
                LIMIT 1
            `, [studentId, request.teacherAuth.teacherProfileId]);
            const student = studentRows[0];
            if (!student) return response.status(404).json({ error: "Student not found for the active academic year." });

            const { rows: subjects } = await pool.query(`
                WITH active_period AS (${activePeriodQuery}),
                results AS (
                    SELECT subject_id, mark, position, teacher_remark
                    FROM teacher_subject_results
                    WHERE student_id = $1
                      AND academic_year_id = (SELECT academic_year_id FROM active_period)
                      AND term_id = (SELECT term_id FROM active_period)
                    UNION ALL
                    SELECT marks.subject_id, marks.mark::numeric, NULL::text, marks.teacher_remark
                    FROM student_subject_marks AS marks
                    WHERE marks.student_id = $1
                      AND marks.academic_year_id = (SELECT academic_year_id FROM active_period)
                      AND marks.term_id = (SELECT term_id FROM active_period)
                      AND marks.status = 'submitted'
                      AND NOT EXISTS (
                          SELECT 1 FROM teacher_subject_results AS stored
                          WHERE stored.student_id = marks.student_id
                            AND stored.subject_id = marks.subject_id
                            AND stored.academic_year_id = marks.academic_year_id
                            AND stored.term_id = marks.term_id
                      )
                )
                SELECT subjects.id AS "subjectId", subjects.name AS "subjectName",
                       results.mark, results.position, results.teacher_remark AS remark,
                       EXISTS (
                           SELECT 1
                           FROM teacher_subject_assignments AS assignments
                           JOIN active_period
                             ON active_period.academic_year_id = assignments.academic_year_id
                            AND active_period.term_id = assignments.term_id
                           WHERE assignments.teacher_id = $2
                             AND assignments.subject_id = subjects.id
                             AND assignments.is_active
                             AND subjects.is_active
                             AND (
                                 assignments.class_id IS NULL
                                 OR assignments.class_id = $3
                             )
                       ) AS editable
                FROM subjects
                LEFT JOIN results ON results.subject_id = subjects.id
                ORDER BY subjects.name
            `, [studentId, request.teacherAuth.teacherProfileId, student.classId]);
            return response.json({ student, subjects });
        }
    );

    router.put("/students/:id/results", authenticate, requireCsrf,
        validateRequest({ params: idParamsSchema, body: saveResultsSchema }),
        async (request, response) => {
            const studentId = request.validated.params.id;
            const results = request.validated.body.results;
            try {
                const saved = await transaction(poolProvider(), async client => {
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
                        const error = new Error("There is no active academic year and term.");
                        error.status = 409;
                        throw error;
                    }

                    const { rows: studentRows } = await client.query(`
                        SELECT enrollment.class_id
                        FROM students
                        JOIN student_class_assignments AS enrollment
                          ON enrollment.student_id = students.id
                         AND enrollment.academic_year_id = $2
                         AND enrollment.status = 'active'
                        JOIN classes ON classes.id = enrollment.class_id AND classes.is_active
                        WHERE students.id = $1 AND students.status = 'active'
                        LIMIT 1
                    `, [studentId, period.academic_year_id]);
                    if (studentRows.length === 0) {
                        const error = new Error("Student is not enrolled in the active academic year.");
                        error.status = 404;
                        throw error;
                    }

                    const subjectIds = results.map(result => result.subjectId);
                    const { rows: assignments } = await client.query(`
                        SELECT assignments.subject_id
                        FROM teacher_subject_assignments AS assignments
                        JOIN subjects ON subjects.id = assignments.subject_id
                            AND subjects.is_active
                        WHERE assignments.teacher_id = $1
                          AND assignments.subject_id = ANY($2::uuid[])
                          AND assignments.academic_year_id = $3
                          AND assignments.term_id = $4
                          AND assignments.is_active
                          AND (assignments.class_id IS NULL OR assignments.class_id = $5)
                    `, [
                        request.teacherAuth.teacherProfileId,
                        subjectIds,
                        period.academic_year_id,
                        period.term_id,
                        studentRows[0].class_id
                    ]);
                    if (assignments.length !== subjectIds.length) {
                        const error = new Error("One or more subjects are not assigned to this teacher for the active term.");
                        error.status = 403;
                        throw error;
                    }

                    const savedResults = [];
                    for (const result of results) {
                        const { rows } = await client.query(`
                            INSERT INTO teacher_subject_results
                                (teacher_profile_id, student_id, subject_id,
                                 academic_year_id, term_id, mark, position, teacher_remark)
                            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                            ON CONFLICT (student_id, subject_id, academic_year_id, term_id)
                            DO UPDATE SET mark = EXCLUDED.mark,
                                          position = EXCLUDED.position,
                                          teacher_remark = EXCLUDED.teacher_remark,
                                          updated_at = now()
                            WHERE teacher_subject_results.teacher_profile_id = EXCLUDED.teacher_profile_id
                            RETURNING id, subject_id AS "subjectId", mark, position,
                                      teacher_remark AS remark
                        `, [
                            request.teacherAuth.teacherProfileId,
                            studentId,
                            result.subjectId,
                            period.academic_year_id,
                            period.term_id,
                            result.mark,
                            result.position,
                            result.remark
                        ]);
                        if (rows.length !== 1) {
                            const error = new Error("A result for this subject is owned by a different teacher.");
                            error.status = 409;
                            throw error;
                        }
                        savedResults.push(rows[0]);
                    }
                    return savedResults;
                });
                return response.json({ results: saved });
            } catch (error) {
                if ([403, 404, 409].includes(error.status)) {
                    return response.status(error.status).json({ error: error.message });
                }
                throw error;
            }
        }
    );

    return router;
}

export default createTeacherRouter();
