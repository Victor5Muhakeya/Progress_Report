import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { hashOpaqueToken } from "../src/auth/session.js";
import { createApp } from "../src/app.js";

const adminToken = "subject-cleanup-admin-token";
const csrfToken = "subject-cleanup-csrf-token";
const adminUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const subjects = [
    { id: "11111111-1111-4111-8111-111111111111", name: "Life Skills", code: "LIFE", is_active: true },
    { id: "22222222-2222-4222-8222-222222222222", name: "Social Studies", code: "STUD", is_active: true },
    { id: "33333333-3333-4333-8333-333333333333", name: "Mathematics", code: "MATH", is_active: true }
];

function fixture() {
    return {
        subjects: structuredClone(subjects),
        marks: [
            { id: "mark-life", subject_id: subjects[0].id, student_id: "student-1", class_id: "class-1", academic_year_id: "year-1", term_id: "term-1" },
            { id: "mark-studies", subject_id: subjects[1].id, student_id: "student-2", class_id: "class-2", academic_year_id: "year-1", term_id: "term-2" },
            { id: "mark-math", subject_id: subjects[2].id, student_id: "student-3", class_id: "class-3", academic_year_id: "year-1", term_id: "term-1" }
        ],
        assignments: [
            { id: "assignment-life", subject_id: subjects[0].id, class_id: "class-1", academic_year_id: "year-1", term_id: "term-1", is_active: true },
            { id: "assignment-studies", subject_id: subjects[1].id, class_id: "class-2", academic_year_id: "year-1", term_id: "term-2", is_active: true },
            { id: "assignment-math", subject_id: subjects[2].id, class_id: "class-3", academic_year_id: "year-1", term_id: "term-1", is_active: true }
        ],
        legacyResults: [
            { id: "legacy-life", subject_id: subjects[0].id, student_id: "student-1", class_id: "class-1", academic_year_id: "year-1", term_id: "term-1" },
            { id: "legacy-studies", subject_id: subjects[1].id, student_id: "student-2", class_id: "class-2", academic_year_id: "year-1", term_id: "term-2" },
            { id: "legacy-math", subject_id: subjects[2].id, student_id: "student-3", class_id: "class-3", academic_year_id: "year-1", term_id: "term-1" }
        ],
        offerings: [
            { subject_id: subjects[0].id, form_number: 1 },
            { subject_id: subjects[1].id, form_number: 2 },
            { subject_id: subjects[2].id, form_number: 3 }
        ],
        summaries: [
            { id: "summary-life", student_id: "student-1", class_id: "class-1", academic_year_id: "year-1", term_id: "term-1" },
            { id: "summary-studies", student_id: "student-2", class_id: "class-2", academic_year_id: "year-1", term_id: "term-2" },
            { id: "summary-unrelated", student_id: "student-3", class_id: "class-3", academic_year_id: "year-1", term_id: "term-1" }
        ],
        students: ["student-1", "student-2", "student-3"],
        teachers: ["teacher-1", "teacher-2"],
        classes: ["class-1", "class-2", "class-3"],
        years: ["year-1"],
        terms: ["term-1", "term-2"],
        audit: []
    };
}

function hasSummaryImpact(data, summary, subjectId) {
    return data.marks.some(mark =>
        mark.subject_id === subjectId &&
        mark.student_id === summary.student_id &&
        mark.class_id === summary.class_id &&
        mark.academic_year_id === summary.academic_year_id &&
        mark.term_id === summary.term_id
    ) || data.legacyResults.some(result =>
        result.subject_id === subjectId &&
        result.student_id === summary.student_id &&
        result.class_id === summary.class_id &&
        result.academic_year_id === summary.academic_year_id &&
        result.term_id === summary.term_id
    ) || data.assignments.some(assignment =>
        assignment.subject_id === subjectId &&
        assignment.academic_year_id === summary.academic_year_id &&
        assignment.term_id === summary.term_id &&
        assignment.is_active &&
        (!assignment.class_id || assignment.class_id === summary.class_id)
    );
}

function countsFor(data, subjectId) {
    return {
        studentSubjectMarks: data.marks.filter(row => row.subject_id === subjectId).length,
        teacherSubjectResults: data.legacyResults.filter(row => row.subject_id === subjectId).length,
        teacherSubjectAssignments: data.assignments.filter(row => row.subject_id === subjectId).length,
        subjectFormOfferings: data.offerings.filter(row => row.subject_id === subjectId).length,
        studentTermReportSummaries: data.summaries.filter(row =>
            hasSummaryImpact(data, row, subjectId)).length
    };
}

function createHarness({ failAt = "" } = {}) {
    const database = fixture();
    const calls = [];
    let subjectSequence = 0;
    const pool = {
        async query(sql) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM auth_sessions AS s")) {
                return { rows: [{
                    id: "admin-session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: adminUserId,
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "admin-session-id" }] };
            }
            if (query.startsWith("SELECT subjects.id, subjects.name, subjects.code")) {
                const includeInactive = query.includes("OR $1::boolean");
                return { rows: database.subjects.filter(subject => includeInactive || subject.is_active)
                    .map(subject => ({ ...subject, forms: database.offerings
                        .filter(offering => offering.subject_id === subject.id)
                        .map(offering => offering.form_number) })) };
            }
            throw new Error(`Unexpected pool query: ${query}`);
        },
        async connect() {
            let working = null;
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    calls.push({ query, parameters });
                    if (query === "BEGIN") {
                        working = structuredClone(database);
                        return { rows: [] };
                    }
                    if (query === "COMMIT") {
                        for (const key of Object.keys(database)) delete database[key];
                        Object.assign(database, working);
                        working = null;
                        return { rows: [] };
                    }
                    if (query === "ROLLBACK") {
                        working = null;
                        return { rows: [] };
                    }
                    if (query.startsWith("SELECT set_config")) return { rows: [] };
                    if (query.startsWith("SELECT id, name, code FROM subjects")) {
                        return { rows: working.subjects
                            .filter(subject => subject.id === parameters[0])
                            .map(({ id, name, code }) => ({ id, name, code })) };
                    }
                    if (query.startsWith("SELECT subjects.id, subjects.name, subjects.code")) {
                        const subject = working.subjects.find(row => row.id === parameters[0]);
                        const counts = subject ? countsFor(working, subject.id) : null;
                        return { rows: subject ? [{
                            id: subject.id,
                            name: subject.name,
                            code: subject.code,
                            isActive: subject.is_active,
                            studentSubjectMarks: counts.studentSubjectMarks,
                            teacherSubjectResults: counts.teacherSubjectResults,
                            teacherSubjectAssignments: counts.teacherSubjectAssignments,
                            subjectFormOfferings: counts.subjectFormOfferings,
                            studentTermReportSummaries: counts.studentTermReportSummaries
                        }] : [] };
                    }
                    if (failAt && query.startsWith(failAt)) {
                        throw Object.assign(new Error("Simulated foreign-key dependency"), {
                            code: "23503",
                            table: "teacher_subject_assignments",
                            constraint: "unexpected_subject_reference"
                        });
                    }
                    if (query.startsWith("DELETE FROM student_term_report_summaries")) {
                        const removed = working.summaries.filter(row =>
                            hasSummaryImpact(working, row, parameters[0]));
                        working.summaries = working.summaries.filter(row => !removed.includes(row));
                        return { rows: [], rowCount: removed.length };
                    }
                    if (query.startsWith("DELETE FROM student_subject_marks")) {
                        const before = working.marks.length;
                        working.marks = working.marks.filter(row => row.subject_id !== parameters[0]);
                        return { rows: [], rowCount: before - working.marks.length };
                    }
                    if (query.startsWith("DELETE FROM teacher_subject_results")) {
                        const before = working.legacyResults.length;
                        working.legacyResults = working.legacyResults.filter(row =>
                            row.subject_id !== parameters[0]);
                        return { rows: [], rowCount: before - working.legacyResults.length };
                    }
                    if (query.startsWith("DELETE FROM teacher_subject_assignments")) {
                        const before = working.assignments.length;
                        working.assignments = working.assignments.filter(row =>
                            row.subject_id !== parameters[0]);
                        return { rows: [], rowCount: before - working.assignments.length };
                    }
                    if (query.startsWith("DELETE FROM subject_form_offerings")) {
                        const before = working.offerings.length;
                        working.offerings = working.offerings.filter(row =>
                            row.subject_id !== parameters[0]);
                        return { rows: [], rowCount: before - working.offerings.length };
                    }
                    if (query.startsWith("DELETE FROM subjects")) {
                        const removed = working.subjects.filter(row => row.id === parameters[0]);
                        working.subjects = working.subjects.filter(row => row.id !== parameters[0]);
                        return { rows: removed.map(row => ({ id: row.id })), rowCount: removed.length };
                    }
                    if (query.startsWith("INSERT INTO audit_logs")) {
                        const audit = {
                            actorUserId: parameters[0],
                            entityId: parameters[1],
                            details: JSON.parse(parameters[2]),
                            createdAt: new Date("2026-12-09T08:00:00.000Z")
                        };
                        working.audit.push(audit);
                        return { rows: [{ deletedAt: audit.createdAt }] };
                    }
                    if (query.startsWith("INSERT INTO subjects")) {
                        const subject = {
                            id: `subject-created-${++subjectSequence}`,
                            name: parameters[0],
                            code: parameters[1],
                            is_active: true
                        };
                        working.subjects.push(subject);
                        return { rows: [{
                            id: subject.id,
                            name: subject.name,
                            code: subject.code,
                            isActive: true
                        }] };
                    }
                    if (query.startsWith("INSERT INTO subject_form_offerings")) {
                        parameters[1].forEach(form => working.offerings.push({
                            subject_id: parameters[0],
                            form_number: form
                        }));
                        return { rows: [] };
                    }
                    throw new Error(`Unexpected transaction query: ${query}`);
                },
                release() {}
            };
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"]
        },
        poolProvider: () => pool
    });
    return { app, database, calls };
}

async function withServer(app, run) {
    const server = createServer(app);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    try {
        await run(`http://127.0.0.1:${address.port}`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

const adminHeaders = {
    Origin: "http://localhost:5501",
    Cookie: `eagles_session=${adminToken}`,
    "X-CSRF-Token": csrfToken,
    "Content-Type": "application/json"
};

test("subject deletion removes only scoped dependencies, audits it, and permits Social Life creation", async () => {
    const harness = createHarness();
    await withServer(harness.app, async baseUrl => {
        for (const subject of subjects.slice(0, 2)) {
            const preview = await fetch(
                `${baseUrl}/api/admin/subjects/${subject.id}/deletion-impact`,
                { headers: { Cookie: adminHeaders.Cookie } }
            );
            assert.equal(preview.status, 200);
            const impact = await preview.json();
            assert.equal(impact.subject.name, subject.name);
            assert.deepEqual(impact.counts, {
                studentSubjectMarks: 1,
                teacherSubjectResults: 1,
                teacherSubjectAssignments: 1,
                subjectFormOfferings: 1,
                studentTermReportSummaries: 1
            });

            const deleted = await fetch(`${baseUrl}/api/admin/subjects/${subject.id}`, {
                method: "DELETE",
                headers: adminHeaders
            });
            assert.equal(deleted.status, 200);
            const result = await deleted.json();
            assert.equal(result.subject.id, subject.id);
            assert.equal(result.subject.name, subject.name);
            assert.ok(result.deletedAt);
            assert.deepEqual(result.deletedCounts, {
                studentSubjectMarks: 1,
                teacherSubjectResults: 1,
                teacherSubjectAssignments: 1,
                subjectFormOfferings: 1,
                studentTermReportSummaries: 1
            });
        }

        assert.deepEqual(harness.database.subjects.map(row => row.id), [subjects[2].id]);
        assert.deepEqual(harness.database.marks.map(row => row.id), ["mark-math"]);
        assert.deepEqual(harness.database.legacyResults.map(row => row.id), ["legacy-math"]);
        assert.deepEqual(harness.database.assignments.map(row => row.id), ["assignment-math"]);
        assert.deepEqual(harness.database.offerings.map(row => row.subject_id), [subjects[2].id]);
        assert.equal(harness.database.summaries.length, 1);
        assert.equal(harness.database.summaries[0].id, "summary-unrelated");
        assert.deepEqual(harness.database.students, ["student-1", "student-2", "student-3"]);
        assert.deepEqual(harness.database.teachers, ["teacher-1", "teacher-2"]);
        assert.deepEqual(harness.database.classes, ["class-1", "class-2", "class-3"]);
        assert.deepEqual(harness.database.years, ["year-1"]);
        assert.deepEqual(harness.database.terms, ["term-1", "term-2"]);
        assert.equal(harness.database.audit.length, 2);
        harness.database.audit.forEach((entry, index) => {
            assert.equal(entry.actorUserId, adminUserId);
            assert.equal(entry.entityId, subjects[index].id);
            assert.deepEqual(entry.details.subject, {
                id: subjects[index].id,
                name: subjects[index].name,
                code: subjects[index].code
            });
            assert.deepEqual(entry.details.deletedCounts, {
                studentSubjectMarks: 1,
                teacherSubjectResults: 1,
                teacherSubjectAssignments: 1,
                subjectFormOfferings: 1,
                studentTermReportSummaries: 1
            });
            assert.ok(entry.createdAt instanceof Date);
        });

        const created = await fetch(`${baseUrl}/api/admin/subjects`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ name: "Social Life", code: "SOC", forms: [1, 2, 3, 4] })
        });
        assert.equal(created.status, 201);
        assert.equal((await created.json()).subject.name, "Social Life");
        assert.ok(harness.database.subjects.some(row => row.name === "Social Life"));
    });

    const deleteQueries = harness.calls.filter(call => call.query.startsWith("DELETE FROM"));
    assert.ok(deleteQueries.every(call => call.parameters.length === 1));
    assert.ok(harness.calls.some(call =>
        call.query.startsWith("SELECT set_config('app.subject_delete_id'") &&
        call.parameters[0] === subjects[0].id));
});

test("subject deletion rejects unauthorized, invalid, missing, and CSRF-unprotected requests", async () => {
    const harness = createHarness();
    await withServer(harness.app, async baseUrl => {
        const unauthenticated = await fetch(`${baseUrl}/api/admin/subjects/${subjects[0].id}`, {
            method: "DELETE",
            headers: { Origin: adminHeaders.Origin, "X-CSRF-Token": csrfToken }
        });
        assert.equal(unauthenticated.status, 401);

        const invalid = await fetch(`${baseUrl}/api/admin/subjects/not-a-uuid`, {
            method: "DELETE",
            headers: adminHeaders
        });
        assert.equal(invalid.status, 400);

        const noCsrf = await fetch(`${baseUrl}/api/admin/subjects/${subjects[0].id}`, {
            method: "DELETE",
            headers: { Origin: adminHeaders.Origin, Cookie: adminHeaders.Cookie }
        });
        assert.equal(noCsrf.status, 403);

        const missing = await fetch(
            `${baseUrl}/api/admin/subjects/99999999-9999-4999-8999-999999999999`,
            { method: "DELETE", headers: adminHeaders }
        );
        assert.equal(missing.status, 404);
    });
    assert.equal(harness.database.audit.length, 0);
    assert.equal(harness.database.subjects.length, 3);
});

test("subject deletion rolls back all dependent changes when an unmanaged FK blocks deletion", async () => {
    const harness = createHarness({ failAt: "DELETE FROM teacher_subject_assignments" });
    await withServer(harness.app, async baseUrl => {
        const response = await fetch(`${baseUrl}/api/admin/subjects/${subjects[0].id}`, {
            method: "DELETE",
            headers: adminHeaders
        });
        assert.equal(response.status, 409);
        assert.match((await response.json()).error, /teacher_subject_assignments/);
    });
    assert.deepEqual(harness.database.subjects.map(row => row.id), subjects.map(row => row.id));
    assert.deepEqual(harness.database.marks.map(row => row.id), ["mark-life", "mark-studies", "mark-math"]);
    assert.deepEqual(harness.database.summaries.map(row => row.id), [
        "summary-life", "summary-studies", "summary-unrelated"
    ]);
    assert.equal(harness.database.audit.length, 0);
    assert.ok(harness.calls.some(call => call.query === "ROLLBACK"));
});

test("learner results stay on screen but are excluded from printed class analysis", async () => {
    const [analysis, css] = await Promise.all([
        readFile(new URL("../../analysis.html", import.meta.url), "utf8"),
        readFile(new URL("../../css/analysis.css", import.meta.url), "utf8")
    ]);
    assert.match(analysis, /<section[^>]*id="learnerResultsSection"[^>]*>[\s\S]*id="learnerRows"/);
    const printStylesStart = css.indexOf("@media print");
    assert.notEqual(printStylesStart, -1);
    assert.doesNotMatch(css.slice(0, printStylesStart), /#learnerResultsSection/);
    assert.match(css.slice(printStylesStart), /#learnerResultsSection\s*\{\s*display:\s*none\s*!important;\s*\}/);
    assert.match(analysis, /id="subjectChart"/);
    assert.match(analysis, /id="gradeChart"/);
    assert.doesNotMatch(css.slice(printStylesStart), /#(?:subjectChart|gradeChart)\s*\{\s*display:\s*none/);
});

test("subject management confirms with dependency counts and reports deletion state", async () => {
    const [html, frontend, client, css, migration] = await Promise.all([
        readFile(new URL("../../admin-dashboard.html", import.meta.url), "utf8"),
        readFile(new URL("../../js/admin-dashboard.js", import.meta.url), "utf8"),
        readFile(new URL("../../js/auth-client.js", import.meta.url), "utf8"),
        readFile(new URL("../../css/admin-dashboard.css", import.meta.url), "utf8"),
        readFile(new URL("../src/db/migrations/013_subject_deletion.sql", import.meta.url), "utf8")
    ]);
    assert.match(html, /id="deleteDialog"/);
    assert.match(frontend, /data-subject-delete/);
    assert.match(frontend, /Permanently delete \$\{subject\.name\}/);
    assert.match(frontend, /Affected cached report summaries/);
    assert.match(frontend, /deleteSubject\.disabled = true/);
    assert.match(frontend, /textContent = "Checking…"/);
    assert.match(frontend, /textContent = "Deleting…"/);
    assert.match(frontend, /subjectRecordsLoaded = false;[\s\S]*await loadSubjects\(\)/);
    assert.match(frontend, /was permanently deleted/);
    assert.match(client, /Subject could not be deleted/);
    assert.match(client, /async subjectDeletionImpact/);
    assert.match(client, /async deleteSubject/);
    assert.match(css, /\.subject-delete-button/);
    assert.match(migration, /FOR DELETE/);
    assert.match(migration, /current_setting\('app\.subject_delete_id', true\)/);
    assert.doesNotMatch(migration, /ON DELETE CASCADE/i);
});
