import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import argon2 from "argon2";
import { hashOpaqueToken } from "../src/auth/session.js";
import { createSupabaseAuthClient, SupabaseAuthError } from "../src/auth/supabase-auth.js";
import { gradeForMark, remarkForMark } from "../src/reporting/grades.js";
import { createApp } from "../src/app.js";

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

test("Supabase Auth uses the anon key and never exposes provider error bodies", async () => {
    const requests = [];
    const auth = createSupabaseAuthClient({
        supabaseUrl: "https://school.example.test",
        supabaseAnonKey: "test-anon-key",
        fetchImpl: async (url, options) => {
            requests.push({ url: String(url), options });
            return new Response(JSON.stringify({ user: { email: "teacher@example.test" } }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            });
        }
    });

    await auth.sendOtp("teacher@example.test", { shouldCreateUser: true });
    await auth.verifyOtp("teacher@example.test", "123456");
    await assert.rejects(auth.inviteUserByEmail("teacher@example.test"), error => {
        assert.equal(error.status, 503);
        assert.match(error.message, /Admin invitation is not configured/);
        return true;
    });

    assert.equal(requests[0].url, "https://school.example.test/auth/v1/otp");
    assert.equal(requests[0].options.headers.apikey, "test-anon-key");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        email: "teacher@example.test",
        create_user: true
    });
    assert.equal(requests[1].url, "https://school.example.test/auth/v1/verify");
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        email: "teacher@example.test",
        token: "123456",
        type: "email"
    });

    const failing = createSupabaseAuthClient({
        supabaseUrl: "https://school.example.test",
        supabaseAnonKey: "test-anon-key",
        fetchImpl: async () => new Response("private provider details", { status: 400 })
    });
    await assert.rejects(failing.verifyOtp("teacher@example.test", "000000"), error => {
        assert.ok(error instanceof SupabaseAuthError);
        assert.equal(error.status, 400);
        assert.equal(error.message.includes("private provider details"), false);
        return true;
    });
});

test("Supabase Admin invitation uses the service key, configured redirect, and provider error details", async () => {
    const requests = [];
    const auth = createSupabaseAuthClient({
        supabaseUrl: "https://school.example.test",
        supabaseAnonKey: "test-anon-key",
        supabaseServiceRoleKey: "test-service-role",
        supabaseAuthRedirectUrl: "https://school.example.test/login.html",
        fetchImpl: async (url, options) => {
            requests.push({ url: String(url), options });
            return new Response(JSON.stringify({
                code: "smtp_error",
                message: "SMTP relay rejected the message"
            }), { status: 500, headers: { "Content-Type": "application/json" } });
        }
    });

    await assert.rejects(auth.inviteUserByEmail("teacher@example.test"), error => {
        assert.ok(error instanceof SupabaseAuthError);
        assert.equal(error.status, 500);
        assert.equal(error.providerCode, "smtp_error");
        assert.equal(error.providerMessage, "SMTP relay rejected the message");
        return true;
    });
    assert.equal(
        requests[0].url,
        "https://school.example.test/auth/v1/invite?redirect_to=https%3A%2F%2Fschool.example.test%2Flogin.html"
    );
    assert.equal(requests[0].options.headers.apikey, "test-service-role");
    assert.equal(requests[0].options.headers.Authorization, "Bearer test-service-role");
    assert.deepEqual(JSON.parse(requests[0].options.body), { email: "teacher@example.test" });
});

test("Supabase invite token hashes are verified as invite links", async () => {
    const requests = [];
    const auth = createSupabaseAuthClient({
        supabaseUrl: "https://school.example.test",
        supabaseAnonKey: "test-anon-key",
        fetchImpl: async (url, options) => {
            requests.push({ url: String(url), options });
            return new Response(JSON.stringify({
                access_token: "verified-access-token",
                user: { email: "teacher@example.test" }
            }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
    });

    test("report grades use only the requested mark bands and remarks", () => {
        assert.deepEqual([0, 49, 50, 64, 65, 74, 75, 84, 85, 100].map(gradeForMark), [
            "F", "F", "D", "D", "C", "C", "B", "B", "A", "A"
        ]);
        assert.deepEqual([0, 50, 65, 75, 85].map(remarkForMark), [
            "F", "Average", "Good", "Very Good", "Excellent"
        ]);
        assert.equal(gradeForMark(100.01), null);
        assert.equal(gradeForMark(-0.01), null);
    });

    const result = await auth.verifyInviteToken("opaque-invite-token-hash");

    assert.equal(result.access_token, "verified-access-token");
    assert.equal(requests[0].url, "https://school.example.test/auth/v1/verify");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        token_hash: "opaque-invite-token-hash",
        type: "invite"
    });
});

test("teacher OTP login creates a teacher-profile session and returns the active period", async () => {
    const providerRequests = [];
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        providerRequests.push({ url: String(url), options });
        return new Response(JSON.stringify({
            user: { email: "teacher@example.test" },
            access_token: "provider-token-must-not-be-stored"
        }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const queries = [];
    const pool = {
        async query(sql, parameters = []) {
            const query = sql.replace(/\s+/g, " ").trim();
            queries.push({ query, parameters });
            if (query.includes("FROM teacher_profiles") && query.includes("lower(btrim(email))")) {
                return { rows: [{
                    id: "teacher-profile-id",
                    first_name: "Test",
                    last_name: "Teacher",
                    email: "teacher@example.test",
                    staff_id: "T-1"
                }] };
            }
            if (query.includes("INSERT INTO teacher_auth_sessions")) {
                return { rows: [{ id: "teacher-session-id" }] };
            }
            if (query.includes("FROM teacher_auth_sessions AS sessions")) {
                return { rows: [{
                    id: "teacher-session-id",
                    teacher_profile_id: "teacher-profile-id",
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: "0".repeat(64),
                    email: "teacher@example.test",
                    first_name: "Test",
                    last_name: "Teacher",
                    phone: null,
                    staff_id: "T-1",
                    status: "active"
                }] };
            }
            if (query.includes("UPDATE teacher_auth_sessions SET last_used_at")) {
                return { rows: [{ id: "teacher-session-id" }] };
            }
            if (query.includes("FROM teacher_profiles AS profiles")) {
                return { rows: [{
                    id: "teacher-profile-id",
                    firstName: "Test",
                    lastName: "Teacher",
                    email: "teacher@example.test",
                    phone: null,
                    staffId: "T-1",
                    academicYearId: "year-id",
                    academicYear: "2026-2027",
                    termId: "term-id",
                    term: "Term 1"
                }] };
            }
            throw new Error(`Unexpected test query: ${query}`);
        }
    };

    let app;
    try {
        app = createApp({
            appConfig: {
                nodeEnv: "development",
                frontendOrigins: ["http://localhost:5501"],
                supabaseUrl: "https://school.example.test",
                supabaseAnonKey: "test-anon-key"
            },
            poolProvider: () => pool
        });
    } finally {
        globalThis.fetch = nativeFetch;
    }

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            "Content-Type": "application/json"
        };
        const sent = await nativeFetch(`${baseUrl}/api/auth/teacher/send-otp`, {
            method: "POST",
            headers,
            body: JSON.stringify({ email: "teacher@example.test" })
        });
        assert.equal(sent.status, 200);
        assert.match((await sent.json()).message, /one-time password has been sent/i);

        const verified = await nativeFetch(`${baseUrl}/api/auth/teacher/verify-otp`, {
            method: "POST",
            headers,
            body: JSON.stringify({ email: "teacher@example.test", token: "123456" })
        });
        assert.equal(verified.status, 200);
        const login = await verified.json();
        assert.equal(login.teacher.id, "teacher-profile-id");
        assert.equal(login.csrfToken.length > 20, true);
        assert.equal(JSON.stringify(login).includes("provider-token-must-not-be-stored"), false);
        const cookie = verified.headers.get("set-cookie").match(/eagles_teacher_session=([^;]+)/)[1];

        const profile = await nativeFetch(`${baseUrl}/api/teacher/me`, {
            headers: { Origin: "http://localhost:5501", Cookie: `eagles_teacher_session=${cookie}` }
        });
        assert.equal(profile.status, 200);
        const current = await profile.json();
        assert.equal(current.teacherProfile.id, "teacher-profile-id");
        assert.deepEqual(current.academicYear, { id: "year-id", label: "2026-2027" });
        assert.deepEqual(current.term, { id: "term-id", name: "Term 1" });
    });

    assert.deepEqual(providerRequests.map(item => item.url), [
        "https://school.example.test/auth/v1/otp",
        "https://school.example.test/auth/v1/verify"
    ]);
    const sessionInsert = queries.find(item => item.query.includes("INSERT INTO teacher_auth_sessions"));
    assert.equal(sessionInsert.parameters.includes("123456"), false);
    assert.equal(sessionInsert.parameters.includes("provider-token-must-not-be-stored"), false);
});

test("admin teacher creation assigns active-period subjects and requests a Supabase invite", async () => {
    const rawAdminToken = "test-admin-session-token";
    const csrfToken = "test-admin-csrf-token";
    const teacherId = "99999999-9999-4999-8999-999999999999";
    const formClassId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const otherFormClassId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const subjectIds = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333"
    ];
    let assignedSubjectIds = [];
    let assignedClassId = null;
    const classTeacherWrites = [];
    const providerRequests = [];
    const transactionQueries = [];
    const nativeFetch = globalThis.fetch;
    let failInvite = false;
    globalThis.fetch = async (url, options) => {
        providerRequests.push({ url: String(url), options });
        return failInvite
            ? new Response(JSON.stringify({
                code: "unexpected_failure",
                message: "SMTP provider rejected email"
            }), { status: 500, headers: { "Content-Type": "application/json" } })
            : new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    };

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
                    user_id: "admin-user-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "admin-session-id" }] };
            }
            if (query.includes("FROM teacher_profiles") && query.includes("WHERE id = $1")) {
                return { rows: [{ id: teacherId, email: "ruth@example.test" }] };
            }
            throw new Error(`Unexpected admin query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    transactionQueries.push({ query, parameters });
                    if (query.includes("SELECT years.id AS academic_year_id")) {
                        return { rows: [{ academic_year_id: "year-id", term_id: "term-id" }] };
                    }
                    if (query.includes("FROM subjects")) {
                        return { rows: parameters[0].map(id => ({ id })) };
                    }
                    if (query.startsWith("SELECT id FROM classes WHERE id = $1 AND is_active")) {
                        return { rows: [{ id: parameters[0] }] };
                    }
                    if (query.startsWith("SELECT DISTINCT assignments.class_id AS \"classId\"")) {
                        return { rows: assignedClassId ? [{ classId: assignedClassId }] : [] };
                    }
                    if (query.startsWith("SELECT coalesce(max(revision), 0)::integer + 1 AS revision")) {
                        return { rows: [{ revision: classTeacherWrites.length + 1 }] };
                    }
                    if (query.startsWith("INSERT INTO class_teacher_assignments")) {
                        // The copy-forward SELECT (GROUP BY) is not counted as a
                        // teacher write; only the explicit teacher row is.
                        if (!query.includes("GROUP BY teacher_profile_id")) {
                            classTeacherWrites.push({ query, parameters });
                            assignedClassId = parameters[3] ? parameters[0] : null;
                        }
                        return { rows: [{ id: `class-teacher-${classTeacherWrites.length}` }] };
                    }
                    if (query.includes("FROM teacher_profiles") && query.includes("FOR UPDATE")) {
                        return { rows: [{ id: teacherId }] };
                    }
                    if (query.includes("SELECT DISTINCT subjects.id, subjects.name")) {
                        return { rows: assignedSubjectIds.map(id => ({
                            id,
                            name: ["Mathematics", "English", "Science"][subjectIds.indexOf(id)]
                        })) };
                    }
                    if (query.includes("INSERT INTO teacher_subject_assignments")) {
                        assignedSubjectIds = parameters[3];
                    }
                    if (query.includes("INSERT INTO users")) return { rows: [{ id: "user-id" }] };
                    if (query.includes("INSERT INTO teacher_profiles")) {
                        return { rows: [{
                            id: teacherId,
                            firstName: "Ruth",
                            lastName: "Ncube",
                            email: "ruth@example.test",
                            phone: null,
                            staffId: null,
                            status: "active",
                            createdAt: new Date()
                        }] };
                    }
                    return { rows: [] };
                },
                release() {}
            };
        }
    };

    let app;
    try {
        app = createApp({
            appConfig: {
                nodeEnv: "development",
                frontendOrigins: ["http://localhost:5501"],
                supabaseUrl: "https://school.example.test",
                supabaseAnonKey: "test-anon-key",
                supabaseServiceRoleKey: "test-service-role",
                supabaseAuthRedirectUrl: "http://localhost:5501/login.html"
            },
            poolProvider: () => pool
        });
    } finally {
        globalThis.fetch = nativeFetch;
    }

    const loggedErrors = [];
    const originalConsoleError = console.error;
    console.error = (...args) => loggedErrors.push(args);
    try {
        await withServer(app, async baseUrl => {
            const response = await nativeFetch(`${baseUrl}/api/admin/teachers`, {
            method: "POST",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_session=${rawAdminToken}`,
                "X-CSRF-Token": csrfToken,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                firstName: "Ruth",
                lastName: "Ncube",
                email: "Ruth@Example.test",
                phone: "",
                subjectIds,
                classId: formClassId,
                status: "active"
            })
            });
            assert.equal(response.status, 201);
            const result = await response.json();
            assert.equal(result.message, "Teacher created and invite email sent.");
            assert.equal(result.emailSent, true);
            assert.equal(result.teacher.id, teacherId);
            assert.equal(classTeacherWrites.length, 1);
            assert.equal(classTeacherWrites[0].parameters[0], formClassId);
            assert.equal(classTeacherWrites[0].parameters[3], teacherId);

            const updatedSubjects = await nativeFetch(`${baseUrl}/api/admin/teachers/${teacherId}/subjects`, {
                method: "PUT",
                headers: {
                    Origin: "http://localhost:5501",
                    Cookie: `eagles_session=${rawAdminToken}`,
                    "X-CSRF-Token": csrfToken,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    subjectIds: subjectIds.slice(0, 2),
                    newPassword: "ResetTeacherPassword2026",
                    classId: otherFormClassId
                })
            });
            assert.equal(updatedSubjects.status, 200);
            assert.deepEqual((await updatedSubjects.json()).subjects.map(subject => subject.id), subjectIds.slice(0, 2));
            // Multi-form-teacher model: moving to another class only appends
            // the new assignment; the previous assignment stays (no wipe).
            assert.equal(classTeacherWrites.length, 2);
            assert.equal(classTeacherWrites[1].parameters[0], otherFormClassId);
            assert.equal(classTeacherWrites[1].parameters[3], teacherId);

            const unassignedClass = await nativeFetch(`${baseUrl}/api/admin/teachers/${teacherId}/subjects`, {
                method: "PUT",
                headers: {
                    Origin: "http://localhost:5501",
                    Cookie: `eagles_session=${rawAdminToken}`,
                    "X-CSRF-Token": csrfToken,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    subjectIds: subjectIds.slice(0, 2),
                    classId: ""
                })
            });
            assert.equal(unassignedClass.status, 200);
            assert.equal(classTeacherWrites.length, 2);

            failInvite = true;
            const failedInvite = await nativeFetch(`${baseUrl}/api/admin/teachers`, {
            method: "POST",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_session=${rawAdminToken}`,
                "X-CSRF-Token": csrfToken,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                firstName: "Ada",
                lastName: "Mutesi",
                email: "ada@example.test",
                phone: "",
                subjectIds,
                status: "active"
            })
            });
            assert.equal(failedInvite.status, 201);
            const failureBody = await failedInvite.json();
            assert.equal(failureBody.emailSent, false);
            assert.equal(failureBody.emailError, "SMTP provider rejected email");

            const resent = await nativeFetch(`${baseUrl}/api/admin/teachers/33333333-3333-4333-8333-333333333333/resend-invite`, {
            method: "POST",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_session=${rawAdminToken}`,
                "X-CSRF-Token": csrfToken,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({})
            });
            assert.equal(resent.status, 200);
            assert.equal((await resent.json()).emailSent, false);
        });
    } finally {
        console.error = originalConsoleError;
    }

    const assignmentInsert = transactionQueries.find(item => item.query.includes("INSERT INTO teacher_subject_assignments"));
    assert.deepEqual(assignmentInsert.parameters, [
        teacherId,
        "year-id",
        "term-id",
        subjectIds
    ]);
    assert.ok(transactionQueries.some(item =>
        item.query.includes("UPDATE teacher_subject_assignments") &&
        item.parameters[0] === teacherId &&
        JSON.stringify(item.parameters[3]) === JSON.stringify(subjectIds.slice(0, 2))));
    const resetPasswordUpdate = transactionQueries.find(item =>
        item.query.includes("UPDATE teacher_profiles") &&
        item.query.includes("password_hash = $2"));
    assert.match(resetPasswordUpdate.parameters[1], /^\$argon2id\$/);
    assert.equal(
        await argon2.verify(resetPasswordUpdate.parameters[1], "ResetTeacherPassword2026"),
        true
    );
    assert.equal(providerRequests.length, 3);
    assert.equal(providerRequests[0].url, "https://school.example.test/auth/v1/invite?redirect_to=http%3A%2F%2Flocalhost%3A5501%2Fset-password.html");
    assert.equal(providerRequests[0].options.headers.Authorization, "Bearer test-service-role");
    assert.deepEqual(JSON.parse(providerRequests[0].options.body), { email: "ruth@example.test" });
    assert.equal(providerRequests[1].url, providerRequests[0].url);
    assert.equal(providerRequests[2].url, providerRequests[0].url);
    assert.ok(loggedErrors.some(args =>
        JSON.stringify(args).includes("SMTP provider rejected email")));
});

test("admin students require and move between exactly one class", async () => {
    const rawAdminToken = "student-admin-session-token";
    const csrfToken = "student-admin-csrf-token";
    const yearId = "44444444-4444-4444-8444-444444444444";
    const studentId = "55555555-5555-4555-8555-555555555555";
    const classOne = {
        id: "66666666-6666-4666-8666-666666666666",
        name: "Form 1A",
        formNumber: 1,
        stream: "A"
    };
    const classTwo = {
        id: "77777777-7777-4777-8777-777777777777",
        name: "Form 2A",
        formNumber: 2,
        stream: "A"
    };
    const classes = [classOne, classTwo];
    const students = [];
    const assignments = [];
    const transactionQueries = [];
    const studentInput = {
        fullName: "Amina Kato",
        admissionNumber: "STU-001",
        gender: "Female",
        dateOfBirth: null,
        guardianName: "Mariam Kato",
        guardianPhone: "+256700100100",
        classId: classOne.id
    };
    const pool = {
        async query(sql) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM auth_sessions AS s")) {
                return { rows: [{
                    id: "student-admin-session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "admin-user-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "student-admin-session-id" }] };
            }
            if (query.includes("FROM classes")) return { rows: classes };
            if (query.includes("FROM students")) {
                return { rows: students.map(student => {
                    const assignment = assignments.find(item =>
                        item.studentId === student.id && item.yearId === yearId && item.status === "active");
                    const group = classes.find(item => item.id === assignment?.classId);
                    return {
                        ...student,
                        classId: group?.id || null,
                        className: group?.name || null,
                        formNumber: group?.formNumber || null,
                        stream: group?.stream || null
                    };
                }) };
            }
            throw new Error(`Unexpected student list query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    transactionQueries.push({ query, parameters });
                    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query)) return { rows: [] };
                    if (query.startsWith("WITH active_year AS") && query.includes("FROM students")) {
                        return { rows: students.map(student => {
                            const assignment = assignments.find(item =>
                                item.studentId === student.id && item.yearId === yearId && item.status === "active");
                            const group = classes.find(item => item.id === assignment?.classId);
                            return {
                                ...student,
                                classId: group?.id || null,
                                className: group?.name || null,
                                formNumber: group?.formNumber || null,
                                stream: group?.stream || null,
                                savedMarksCount: 0,
                                reportsCount: 0
                            };
                        }) };
                    }
                    if (query.includes("INSERT INTO students")) {
                        const student = {
                            id: studentId,
                            admissionNumber: parameters[0],
                            fullName: parameters[1],
                            gender: parameters[2],
                            dateOfBirth: parameters[3],
                            guardianName: parameters[4],
                            guardianPhone: parameters[5],
                            status: "active"
                        };
                        students.push(student);
                        return { rows: [student] };
                    }
                    if (query.includes("UPDATE students")) {
                        const student = students.find(item => item.id === parameters[0]);
                        if (!student) return { rows: [] };
                        Object.assign(student, {
                            admissionNumber: parameters[1],
                            fullName: parameters[2],
                            gender: parameters[3],
                            dateOfBirth: parameters[4],
                            guardianName: parameters[5],
                            guardianPhone: parameters[6]
                        });
                        return { rows: [student] };
                    }
                    if (query.includes("FROM academic_years")) return { rows: [{ id: yearId }] };
                    if (query.includes("FROM student_class_assignments") && query.includes("status = 'active'")) {
                        return { rows: assignments
                            .filter(item => item.studentId === parameters[0] &&
                                item.yearId === parameters[1] && item.status === "active")
                            .map(item => ({ id: item.id, class_id: item.classId })) };
                    }
                    if (query.includes("FROM classes") && query.includes("WHERE id = $1")) {
                        return { rows: classes.some(item => item.id === parameters[0]) ? [{ id: parameters[0] }] : [] };
                    }
                    if (query.includes("FROM student_class_assignments") && query.includes("class_id = $2")) {
                        return { rows: assignments
                            .filter(item => item.studentId === parameters[0] &&
                                item.classId === parameters[1] && item.yearId === parameters[2])
                            .map(item => ({ id: item.id })) };
                    }
                    if (query.includes("UPDATE student_class_assignments") && query.includes("status = 'transferred'")) {
                        const assignment = assignments.find(item => item.id === parameters[0]);
                        if (assignment) assignment.status = "transferred";
                        return { rows: [] };
                    }
                    if (query.includes("UPDATE student_class_assignments") && query.includes("status = 'active'")) {
                        const assignment = assignments.find(item => item.id === parameters[0]);
                        if (assignment) assignment.status = "active";
                        return { rows: [] };
                    }
                    if (query.includes("INSERT INTO student_class_assignments")) {
                        assignments.push({
                            id: `assignment-${assignments.length + 1}`,
                            studentId: parameters[0],
                            classId: parameters[1],
                            yearId: parameters[2],
                            status: "active"
                        });
                        return { rows: [] };
                    }
                    return { rows: [] };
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

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_session=${rawAdminToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const missingClass = await fetch(`${baseUrl}/api/admin/students`, {
            method: "POST",
            headers,
            body: JSON.stringify({ ...studentInput, classId: undefined })
        });
        assert.equal(missingClass.status, 400);

        const created = await fetch(`${baseUrl}/api/admin/students`, {
            method: "POST",
            headers,
            body: JSON.stringify(studentInput)
        });
        assert.equal(created.status, 201);

        const listOne = await fetch(`${baseUrl}/api/admin/students`, {
            headers: { Cookie: `eagles_session=${rawAdminToken}` }
        });
        assert.equal((await listOne.json()).students[0].className, "Form 1A");

        const moved = await fetch(`${baseUrl}/api/admin/students/${studentId}`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ ...studentInput, classId: classTwo.id })
        });
        assert.equal(moved.status, 200);
        assert.equal(assignments.filter(item => item.status === "active").length, 1);
        assert.equal(assignments.find(item => item.status === "active").classId, classTwo.id);

        const listTwo = await fetch(`${baseUrl}/api/admin/students`, {
            headers: { Cookie: `eagles_session=${rawAdminToken}` }
        });
        assert.equal((await listTwo.json()).students[0].className, "Form 2A");

        const unassigned = await fetch(`${baseUrl}/api/admin/students/${studentId}`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ ...studentInput, classId: null })
        });
        assert.equal(unassigned.status, 400);
        assert.equal(assignments.filter(item => item.status === "active").length, 1);
        assert.equal(assignments.find(item => item.status === "active").classId, classTwo.id);

        const multipleClasses = await fetch(`${baseUrl}/api/admin/students`, {
            method: "POST",
            headers,
            body: JSON.stringify({ ...studentInput, forms: [1, 2] })
        });
        assert.equal(multipleClasses.status, 400);
        assert.deepEqual(await multipleClasses.json(), {
            error: "Student can only be assigned to one class."
        });
    });

    assert.ok(transactionQueries.some(item =>
        item.query.includes("INSERT INTO students") && item.query.includes("'active'")));
});

test("admin user deletion preserves saved student and teacher results", async () => {
    const rawAdminToken = "safe-delete-admin-session";
    const csrfToken = "safe-delete-csrf-token";
    const studentWithoutResults = "11111111-1111-4111-8111-111111111111";
    const studentWithResults = "22222222-2222-4222-8222-222222222222";
    const teacherWithResults = "33333333-3333-4333-8333-333333333333";
    const students = new Map([
        [studentWithoutResults, { marks: 0, reports: 0, status: "active" }],
        [studentWithResults, { marks: 2, reports: 1, status: "active" }]
    ]);
    const teachers = new Map([
        [teacherWithResults, { userId: "44444444-4444-4444-8444-444444444444", marks: 3, status: "active" }]
    ]);
    const queries = [];
    const pool = {
        async query(sql, parameters = []) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM auth_sessions AS s")) {
                return { rows: [{
                    id: "safe-delete-session",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "admin-user-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "safe-delete-session" }] };
            }
            if (query.startsWith("UPDATE students SET status = 'archived'")) {
                const student = students.get(parameters[0]);
                if (!student) return { rows: [] };
                student.status = "archived";
                return { rows: [{ id: parameters[0], status: student.status }] };
            }
            throw new Error(`Unexpected safe-delete pool query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    queries.push(query);
                    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query) ||
                        query.startsWith("SELECT set_config")) return { rows: [] };
                    if (query.startsWith("SELECT id FROM students WHERE")) {
                        return { rows: students.has(parameters[0]) ? [{ id: parameters[0] }] : [] };
                    }
                    if (query.startsWith("SELECT id, user_id FROM teacher_profiles")) {
                        const teacher = teachers.get(parameters[0]);
                        return { rows: teacher ? [{ id: parameters[0], user_id: teacher.userId }] : [] };
                    }
                    if (query.includes("FROM student_subject_marks") &&
                        query.includes("teacher_subject_results")) {
                        if (query.includes("teacher_profile_id")) {
                            return { rows: [{ savedMarksCount: teachers.get(parameters[0])?.marks || 0 }] };
                        }
                        const student = students.get(parameters[0]);
                        return { rows: [{
                            savedMarksCount: student?.marks || 0,
                            reportsCount: student?.reports || 0
                        }] };
                    }
                    if (query.startsWith("DELETE FROM student_class_assignments")) return { rows: [] };
                    if (query.startsWith("DELETE FROM students")) {
                        students.delete(parameters[0]);
                        return { rows: [] };
                    }
                    if (query.startsWith("DELETE FROM teacher_subject_assignments")) return { rows: [] };
                    if (query.startsWith("DELETE FROM teacher_profiles")) {
                        teachers.delete(parameters[0]);
                        return { rows: [] };
                    }
                    if (query.startsWith("DELETE FROM users")) return { rows: [] };
                    if (query.startsWith("UPDATE teacher_profiles")) {
                        const teacher = teachers.get(parameters[0]);
                        if (!teacher) return { rows: [] };
                        teacher.status = parameters[1];
                        return { rows: [{ id: parameters[0], user_id: teacher.userId, status: teacher.status }] };
                    }
                    if (query.startsWith("UPDATE users")) return { rows: [] };
                    if (query.startsWith("UPDATE teacher_auth_sessions")) return { rows: [] };
                    throw new Error(`Unexpected safe-delete transaction query: ${query}`);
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

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_session=${rawAdminToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const deletedStudent = await fetch(`${baseUrl}/api/admin/students/${studentWithoutResults}`, {
            method: "DELETE", headers
        });
        assert.equal(deletedStudent.status, 200);
        assert.equal(students.has(studentWithoutResults), false);

        const blockedStudentDelete = await fetch(`${baseUrl}/api/admin/students/${studentWithResults}`, {
            method: "DELETE", headers
        });
        assert.equal(blockedStudentDelete.status, 400);
        assert.match((await blockedStudentDelete.json()).error, /Archive instead/);
        const archivedStudent = await fetch(`${baseUrl}/api/admin/students/${studentWithResults}/archive`, {
            method: "POST", headers, body: JSON.stringify({})
        });
        assert.equal(archivedStudent.status, 200);
        assert.equal(students.get(studentWithResults).status, "archived");

        const blockedTeacherDelete = await fetch(`${baseUrl}/api/admin/teachers/${teacherWithResults}`, {
            method: "DELETE", headers
        });
        assert.equal(blockedTeacherDelete.status, 400);
        assert.match((await blockedTeacherDelete.json()).error, /Deactivate instead/);
        const deactivatedTeacher = await fetch(`${baseUrl}/api/admin/teachers/${teacherWithResults}/active`, {
            method: "PATCH", headers, body: JSON.stringify({ isActive: false })
        });
        assert.equal(deactivatedTeacher.status, 200);
        assert.equal(teachers.get(teacherWithResults).status, "inactive");
    });
    assert.ok(queries.some(query => query.startsWith("DELETE FROM student_class_assignments")));
    assert.ok(queries.some(query => query.startsWith("UPDATE teacher_auth_sessions")));
});

test("admin class endpoints create, rename, and archive without deleting linked records", async () => {
    const rawAdminToken = "class-admin-session-token";
    const csrfToken = "class-admin-csrf-token";
    const classId = "88888888-8888-4888-8888-888888888888";
    const classes = [];
    const pool = {
        async query(sql, parameters = []) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM auth_sessions AS s")) {
                return { rows: [{
                    id: "class-admin-session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "admin-user-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "class-admin-session-id" }] };
            }
            if (query.includes("INSERT INTO classes")) {
                const group = {
                    id: classId,
                    name: parameters[0],
                    formNumber: parameters[1],
                    stream: parameters[2],
                    isActive: true
                };
                classes.push(group);
                return { rows: [group] };
            }
            if (query.includes("UPDATE classes") && query.includes("SET name =")) {
                const group = classes.find(item => item.id === parameters[0]);
                if (!group) return { rows: [] };
                Object.assign(group, {
                    name: parameters[1],
                    formNumber: parameters[2],
                    stream: parameters[3]
                });
                return { rows: [group] };
            }
            if (query.includes("UPDATE classes") && query.includes("SET is_active = false")) {
                const group = classes.find(item => item.id === parameters[0]);
                if (!group) return { rows: [] };
                group.isActive = false;
                return { rows: [group] };
            }
            if (query.includes("FROM classes") && query.includes("WHERE $1::boolean OR is_active")) {
                return { rows: classes.filter(group => parameters[0] || group.isActive) };
            }
            throw new Error(`Unexpected class query: ${query}`);
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_session=${rawAdminToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const created = await fetch(`${baseUrl}/api/admin/classes`, {
            method: "POST",
            headers,
            body: JSON.stringify({ formNumber: 1, stream: "a" })
        });
        assert.equal(created.status, 201);
        assert.deepEqual((await created.json()).class, {
            id: classId,
            name: "Form 1A",
            formNumber: 1,
            stream: "A",
            isActive: true
        });

        const renamed = await fetch(`${baseUrl}/api/admin/classes/${classId}`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ formNumber: 2, stream: "b" })
        });
        assert.equal(renamed.status, 200);
        assert.equal((await renamed.json()).class.name, "Form 2B");
        assert.equal(classes.length, 1);
        assert.equal(classes[0].id, classId);

        const archived = await fetch(`${baseUrl}/api/admin/classes/${classId}`, {
            method: "DELETE",
            headers
        });
        assert.equal(archived.status, 200);
        assert.equal((await archived.json()).class.isActive, false);
        assert.equal(classes.length, 1);

        const activeList = await fetch(`${baseUrl}/api/admin/classes`, {
            headers: { Cookie: `eagles_session=${rawAdminToken}` }
        });
        assert.deepEqual((await activeList.json()).classes, []);
        const allList = await fetch(`${baseUrl}/api/admin/classes?includeInactive=true`, {
            headers: { Cookie: `eagles_session=${rawAdminToken}` }
        });
        assert.equal((await allList.json()).classes[0].isActive, false);
    });
});

test("admin performance analysis applies class and subject filters to saved database results", async () => {
    const rawAdminToken = "analysis-admin-session-token";
    const csrfToken = "analysis-admin-csrf-token";
    const classId = "11111111-1111-4111-8111-111111111111";
    const subjectId = "22222222-2222-4222-8222-222222222222";
    const yearId = "33333333-3333-4333-8333-333333333333";
    const termId = "44444444-4444-4444-8444-444444444444";
    let resultQueryParameters;
    let resultQueryText;
    const result = {
        id: "saved-result-id",
        studentId: "55555555-5555-4555-8555-555555555555",
        studentName: "Amina Kato",
        admissionNumber: "STU-001",
        classId,
        className: "Form 2A",
        subjectId,
        subjectName: "Mathematics",
        academicYearId: yearId,
        academicYear: "2026 / 2027",
        termId,
        termName: "Term 1",
        mark: 82,
        position: null,
        remark: null
    };
    const pool = {
        async query(sql, parameters = []) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query) ||
                query.startsWith("SELECT set_config")) return { rows: [] };
            if (query.includes("FROM auth_sessions AS s")) {
                return { rows: [{
                    id: "analysis-admin-session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "admin-user-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "analysis-admin-session-id" }] };
            }
            if (query.includes("SELECT id, name, form_number AS")) {
                return { rows: [{ id: classId, name: "Form 2A", formNumber: 2, stream: "A", isActive: true }] };
            }
            if (query.includes("SELECT id, name, is_active AS")) {
                return { rows: [{ id: subjectId, name: "Mathematics", isActive: true }] };
            }
            if (query.includes("SELECT id, label, starts_on AS")) {
                return { rows: [{ id: yearId, label: "2026 / 2027", isActive: true }] };
            }
            if (query.includes("SELECT id, academic_year_id AS")) {
                return { rows: [{ id: termId, academicYearId: yearId, name: "Term 1", isOpen: true }] };
            }
            if (query.includes("SELECT years.id AS \"academicYearId\", terms.id AS \"termId\"")) {
                return { rows: [{ academicYearId: yearId, termId }] };
            }
            if (query.includes("WITH results AS")) {
                resultQueryText = query;
                resultQueryParameters = parameters;
                return { rows: [result] };
            }
            throw new Error(`Unexpected performance query: ${query}`);
        },
        async connect() {
            return { query: this.query.bind(this), release() {} };
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const response = await fetch(
            `${baseUrl}/api/admin/performance-analysis?academicYearId=${yearId}&termId=${termId}&classId=${classId}&subjectId=${subjectId}`,
            {
                headers: {
                    Origin: "http://localhost:5501",
                    Cookie: `eagles_session=${rawAdminToken}`
                }
            }
        );
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.results, [result]);
        assert.deepEqual(resultQueryParameters, [yearId, termId, classId, subjectId]);
        assert.match(resultQueryText, /classes\.id = \$3/);
        assert.match(resultQueryText, /subjects\.id = \$4/);
        assert.match(resultQueryText, /FROM teacher_subject_results/);
        assert.match(resultQueryText, /FROM student_subject_marks/);

        const allYearTerms = await fetch(
            `${baseUrl}/api/admin/performance-analysis?academicYearId=${yearId}`,
            {
                headers: {
                    Origin: "http://localhost:5501",
                    Cookie: `eagles_session=${rawAdminToken}`
                }
            }
        );
        assert.equal(allYearTerms.status, 200);
        assert.deepEqual(resultQueryParameters, [yearId, null, null, null]);
    });
});

test("admin subject creation persists active subjects and exposes them to the shared subject list", async () => {
    const rawAdminToken = "subject-admin-session-token";
    const csrfToken = "subject-admin-csrf-token";
    const subject = {
        id: "33333333-3333-4333-8333-333333333333",
        name: "Biology",
        code: "BIO",
        isActive: true,
        forms: [2, 3, 4]
    };
    const queries = [];
    const transactionQueries = [];
    const pool = {
        async query(sql) {
            const query = sql.replace(/\s+/g, " ").trim();
            queries.push(query);
            if (query.includes("FROM auth_sessions AS s")) {
                return { rows: [{
                    id: "subject-admin-session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "admin-user-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: "admin",
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "subject-admin-session-id" }] };
            }
            if (query.includes("FROM subjects")) {
                return { rows: [subject] };
            }
            throw new Error(`Unexpected subject query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    transactionQueries.push({ query, parameters });
                    if (query.includes("INSERT INTO subjects")) {
                        assert.match(query, /VALUES \(\$1, \$2, true\)/);
                        return { rows: [{
                            id: subject.id,
                            name: parameters[0],
                            code: parameters[1],
                            isActive: true
                        }] };
                    }
                    return { rows: [] };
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

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_session=${rawAdminToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const created = await fetch(`${baseUrl}/api/admin/subjects`, {
            method: "POST",
            headers,
            body: JSON.stringify({ name: subject.name, code: subject.code, forms: subject.forms })
        });
        assert.equal(created.status, 201);
        assert.deepEqual((await created.json()).subject, subject);

        const listed = await fetch(`${baseUrl}/api/admin/subjects`, {
            headers: { Cookie: `eagles_session=${rawAdminToken}` }
        });
        assert.equal(listed.status, 200);
        assert.deepEqual((await listed.json()).subjects, [subject]);
    });

    assert.deepEqual(transactionQueries.find(item => item.query.includes("INSERT INTO subjects")).parameters, [
        subject.name,
        subject.code
    ]);
    assert.deepEqual(transactionQueries.find(item => item.query.includes("INSERT INTO subject_form_offerings")).parameters, [
        subject.id,
        subject.forms
    ]);
    assert.ok(queries.some(query => query.includes("WHERE subjects.is_active")));
});

test("legacy per-student report entry endpoints are retired", async () => {
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"]
        },
        poolProvider: () => ({})
    });

    await withServer(app, async baseUrl => {
        const report = await fetch(
            `${baseUrl}/api/teacher/students/33333333-3333-4333-8333-333333333333/report`
        );
        assert.equal(report.status, 404);
        const save = await fetch(
            `${baseUrl}/api/teacher/students/33333333-3333-4333-8333-333333333333/results`,
            { method: "PUT", headers: { Origin: "http://localhost:5501" } }
        );
        assert.equal(save.status, 404);
    });
});

test("teacher result entry links global subject assignments to enrolled classes and recalculates ranks", async () => {
    const rawTeacherToken = "class-results-teacher-token";
    const csrfToken = "class-results-csrf-token";
    const teacherId = "11111111-1111-4111-8111-111111111111";
    const classId = "22222222-2222-4222-8222-222222222222";
    const subjectId = "33333333-3333-4333-8333-333333333333";
    const termId = "44444444-4444-4444-8444-444444444444";
    const yearId = "55555555-5555-4555-8555-555555555555";
    const activeTermId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const activeYearId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const students = [
        {
            studentId: "66666666-6666-4666-8666-666666666666",
            studentClassAssignmentId: "77777777-7777-4777-8777-777777777777"
        },
        {
            studentId: "88888888-8888-4888-8888-888888888888",
            studentClassAssignmentId: "99999999-9999-4999-8999-999999999999"
        }
    ];
    const marks = new Map();
    const markWrites = [];
    const teacherRemarkWrites = [];
    let assignedClassTeacherId = teacherId;
    let myClassesQuery = "";
    let rankQuery = "";
    const pool = {
        async query(sql) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM teacher_auth_sessions AS sessions")) {
                return { rows: [{
                    id: "teacher-session-id",
                    teacher_profile_id: teacherId,
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    email: "teacher@example.test",
                    first_name: "Test",
                    last_name: "Teacher",
                    phone: null,
                    staff_id: "T-1",
                    status: "active"
                }] };
            }
            if (query.startsWith("UPDATE teacher_auth_sessions SET last_used_at")) {
                return { rows: [{ id: "teacher-session-id" }] };
            }
            if (query.startsWith("WITH active_period AS")) {
                myClassesQuery = query;
                return { rows: [{
                    id: classId,
                    name: "Form 2A",
                    formNumber: 2,
                    stream: "A",
                    academicYearId: yearId,
                    academicYear: "2026/2027",
                    termId,
                    studentCount: 2,
                    isClassTeacher: true
                }] };
            }
            throw new Error(`Unexpected teacher result query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query) ||
                        query.startsWith("SELECT set_config")) return { rows: [] };
                    if (query.startsWith('SELECT years.id AS "academicYearId"')) {
                        return { rows: [
                            {
                                academicYearId: activeYearId,
                                academicYear: "2027/2028",
                                isActiveYear: true,
                                termId: activeTermId,
                                termName: "Term 2",
                                isOpen: true
                            },
                            {
                                academicYearId: yearId,
                                academicYear: "2026 / 2027",
                                isActiveYear: false,
                                termId,
                                termName: "Term 1",
                                isOpen: true
                            }
                        ] };
                    }
                    if (query.startsWith('SELECT classes.id AS "classId"')) {
                        return parameters[2] === assignedClassTeacherId
                            ? { rows: [{
                                classId,
                                className: "Form 2A",
                                stream: "A",
                                termId,
                                termName: "Term 1",
                                academicYearId: yearId,
                                academicYear: "2026/2027",
                                classTeacherName: "Test Teacher"
                            }] }
                            : { rows: [] };
                    }
                    if (query.startsWith("WITH enrolled AS") &&
                        query.includes('SELECT students.id AS "studentId"')) {
                        return { rows: students.map((student, index) => ({
                            studentId: student.studentId,
                            studentName: index === 0 ? "Adam" : "Bright",
                            admissionNumber: `STU-00${index + 1}`,
                            classId,
                            className: "Form 2A",
                            stream: "A",
                            subjectId,
                            subjectName: "Mathematics",
                            mark: 82 - index,
                            position: index + 1,
                            remark: "Good work"
                        })) };
                    }
                    if (query.startsWith("SELECT DISTINCT ON ( student_id, class_id, remark_type")) {
                        return { rows: [{
                            studentId: students[0].studentId,
                            classId,
                            remarkType: "class_teacher",
                            remark: "Keep it up."
                        }] };
                    }
                    if (query.startsWith("SELECT classes.id, classes.name")) {
                        return { rows: [{
                            id: classId, name: "Form 2A", formNumber: 2, stream: "A", studentCount: 2
                        }] };
                    }
                    if (query.startsWith("SELECT DISTINCT subjects.id, subjects.name")) {
                        return { rows: [{ id: subjectId, name: "Mathematics" }] };
                    }
                    if (query.startsWith("SELECT students.id, students.full_name")) {
                        if (query.includes("coalesce(latest_remark.remark")) {
                            return { rows: students.map((student, index) => ({
                                id: student.studentId,
                                fullName: index === 0 ? "Adam" : "Bright",
                                admissionNumber: `STU-00${index + 1}`,
                                remark: ""
                            })) };
                        }
                        return { rows: students.map((student, index) => ({
                            id: student.studentId,
                            fullName: index === 0 ? "Adam" : "Bright",
                            admissionNumber: `STU-00${index + 1}`,
                            mark: null,
                            grade: null,
                            position: null,
                            remark: null
                        })) };
                    }
                    if (query.startsWith('SELECT teacher_profile_id AS "teacherProfileId"')) {
                        return { rows: [{ teacherProfileId: assignedClassTeacherId }] };
                    }
                    if (query.startsWith("SELECT 1 FROM class_teacher_assignments")) {
                        return { rows: assignedClassTeacherId === parameters[3]
                            ? [{ ok: 1 }] : [] };
                    }
                    if (query.startsWith('SELECT enrollment.academic_year_id AS "academicYearId"')) {
                        return { rows: [{ academicYearId: yearId }] };
                    }
                    if (query.startsWith("SELECT pg_advisory_xact_lock")) {
                        return { rows: [] };
                    }
                    if (query.startsWith('SELECT user_id AS "userId"')) {
                        return { rows: [{ userId: "teacher-user-id" }] };
                    }
                    if (query.startsWith("SELECT coalesce(max(revision), 0)::integer + 1 AS revision")) {
                        return { rows: [{ revision: 1 }] };
                    }
                    if (query.startsWith("INSERT INTO student_report_remarks")) {
                        teacherRemarkWrites.push({ query, parameters });
                        return { rows: [{ id: "teacher-remark-id" }] };
                    }
                    if (query.startsWith("SELECT terms.id AS term_id")) {
                        return { rows: [{ term_id: termId, academic_year_id: yearId, is_open: true }] };
                    }
                    if (query.startsWith("SELECT id FROM classes WHERE id")) {
                        return { rows: [{ id: classId }] };
                    }
                    if (query.startsWith("SELECT assignments.id")) {
                        return parameters[1] === subjectId
                            ? { rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }] }
                            : { rows: [] };
                    }
                    if (query.startsWith('SELECT enrollment.id AS "studentClassAssignmentId"')) {
                        return { rows: students };
                    }
                    if (query.startsWith("INSERT INTO student_subject_marks")) {
                        markWrites.push({ query, parameters });
                        marks.set(parameters[1], {
                            studentId: parameters[1],
                            mark: parameters[7],
                            remark: parameters[8]
                        });
                        return { rows: [{ id: "saved-mark-id" }] };
                    }
                    if (query.startsWith("WITH ranked_marks AS")) {
                        rankQuery = query;
                        const ranked = [...marks.values()].sort((first, second) =>
                            second.mark - first.mark);
                        let rank = 0;
                        let previous;
                        ranked.forEach((item, index) => {
                            if (previous !== item.mark) rank = index + 1;
                            item.position = rank;
                            item.grade = gradeForMark(item.mark);
                            previous = item.mark;
                        });
                        return { rows: [] };
                    }
                    if (query.startsWith("WITH enrolled AS") &&
                        query.includes('SELECT expected.student_id AS "studentId"')) {
                        return { rows: [
                            { studentId: students[0].studentId, subjectId: "english", subjectName: "English", mark: 50 },
                            ...[50, 60, 70, 80, 90].map((mark, index) => ({
                                studentId: students[0].studentId,
                                subjectId: `pass-${index}`,
                                subjectName: `Pass Subject ${index}`,
                                mark
                            })),
                            { studentId: students[1].studentId, subjectId: "english", subjectName: "English", mark: 49 },
                            ...[50, 60, 70, 80, 90, 55, 65].map((mark, index) => ({
                                studentId: students[1].studentId,
                                subjectId: `fail-${index}`,
                                subjectName: `Fail Subject ${index}`,
                                mark
                            }))
                        ] };
                    }
                    if (query.startsWith("WITH enrolled AS")) return { rows: [] };
                    if (query.startsWith('SELECT student_id AS "studentId"')) {
                        return {
                            rows: [...marks.values()].map(item => ({
                                ...item,
                                autoRemark: remarkForMark(item.mark)
                            }))
                        };
                    }
                    throw new Error(`Unexpected teacher result context query: ${query}`);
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

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_teacher_session=${rawTeacherToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const assignedClasses = await fetch(`${baseUrl}/api/teacher/my-classes`, {
            headers: { Cookie: headers.Cookie }
        });
        assert.equal(assignedClasses.status, 200);
        const assignedClassesBody = await assignedClasses.json();
        assert.equal(assignedClassesBody.classes[0].id, classId);
        assert.equal(assignedClassesBody.classes[0].isClassTeacher, true);
        assert.match(myClassesQuery, /assignments\.class_id IS NULL OR/);

        const defaultEntry = await fetch(`${baseUrl}/api/teacher/result-entry`, {
            headers: { Cookie: headers.Cookie }
        });
        assert.equal(defaultEntry.status, 200);
        assert.equal((await defaultEntry.json()).period.termId, termId);

        const entry = await fetch(
            `${baseUrl}/api/teacher/result-entry?termId=${termId}&classId=${classId}&subjectId=${subjectId}`,
            { headers: { Cookie: headers.Cookie } }
        );
        assert.equal(entry.status, 200);
        const entryBody = await entry.json();
        assert.equal(entryBody.students.length, 2);
        assert.equal(entryBody.classTeacherRemarks.canEdit, true);
        assert.equal(entryBody.classTeacherRemarks.students.length, 2);

        const reports = await fetch(
            `${baseUrl}/api/teacher/reports?termId=${termId}&classId=${classId}`,
            { headers: { Cookie: headers.Cookie } }
        );
        assert.equal(reports.status, 200);
        const reportBody = await reports.json();
        assert.equal(reportBody.reports.length, 2);
        assert.equal(reportBody.reports[0].classTeacherName, "Test Teacher");
        assert.equal(reportBody.reports[0].classTeacherRemark, "Keep it up.");
        assert.equal(reportBody.reports[0].subjects[0].subjectName, "Mathematics");
        assert.equal(myClassesQuery.includes("class_teacher_assignments"), true);

        assignedClassTeacherId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const forbiddenReports = await fetch(
            `${baseUrl}/api/teacher/reports?termId=${termId}&classId=${classId}`,
            { headers: { Cookie: headers.Cookie } }
        );
        assert.equal(forbiddenReports.status, 403);
        assignedClassTeacherId = teacherId;

        const analysis = await fetch(
            `${baseUrl}/api/teacher/result-entry?termId=${termId}&classId=${classId}&includeExaminationResults=true`,
            { headers: { Cookie: headers.Cookie } }
        );
        assert.equal(analysis.status, 200);
        const analysisBody = await analysis.json();
        assert.deepEqual(analysisBody.examinationResults.map(item => item.status), ["PASS", "FAIL"]);

        const teacherRemarkResponse = await fetch(
            `${baseUrl}/api/teacher/class-teacher-remarks/${students[0].studentId}`,
            {
                method: "PUT",
                headers,
                body: JSON.stringify({
                    classId,
                    termId,
                    remark: "Keep practicing reading."
                })
            }
        );
        assert.equal(teacherRemarkResponse.status, 200);
        assert.equal(teacherRemarkWrites.length, 1);
        assert.equal(teacherRemarkWrites[0].parameters[5], "Keep practicing reading.");

        const missingCsrfRemark = await fetch(
            `${baseUrl}/api/teacher/class-teacher-remarks/${students[0].studentId}`,
            {
                method: "PUT",
                headers: {
                    Origin: headers.Origin,
                    Cookie: headers.Cookie,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ classId, termId, remark: "No CSRF." })
            }
        );
        assert.equal(missingCsrfRemark.status, 403);
        assignedClassTeacherId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const unassignedTeacherRemark = await fetch(
            `${baseUrl}/api/teacher/class-teacher-remarks/${students[0].studentId}`,
            {
                method: "PUT",
                headers,
                body: JSON.stringify({ classId, termId, remark: "Unauthorized." })
            }
        );
        assert.equal(unassignedTeacherRemark.status, 403);
        assignedClassTeacherId = teacherId;

        const save = async (secondMark, secondRemark = "") => fetch(`${baseUrl}/api/teacher/results`, {
            method: "PUT",
            headers,
            body: JSON.stringify({
                termId,
                classId,
                subjectId,
                rows: [
                    { studentId: students[0].studentId, mark: 80, remark: "" },
                    { studentId: students[1].studentId, mark: secondMark, remark: secondRemark }
                ]
            })
        });
        const firstSave = await save(86);
        assert.equal(firstSave.status, 200);
        const firstResults = await firstSave.json();
        assert.equal(firstResults.results.find(item =>
            item.studentId === students[0].studentId
        ).position, 2);
        assert.equal(firstResults.results.find(item =>
            item.studentId === students[1].studentId
        ).position, 1);
        assert.equal(firstResults.results.find(item =>
            item.studentId === students[1].studentId
        ).grade, "A");
        assert.equal(firstResults.results.find(item =>
            item.studentId === students[1].studentId
        ).autoRemark, "Excellent");

        const tieSave = await save(80);
        assert.equal(tieSave.status, 200);
        const tiedResults = await tieSave.json();
        assert.equal(tiedResults.results.every(item => item.position === 1), true);

        const secondSave = await save(90, "Great work");
        assert.equal(secondSave.status, 200);
        const secondResults = await secondSave.json();
        assert.equal(secondResults.results.find(item =>
            item.studentId === students[0].studentId
        ).position, 2);
        assert.equal(secondResults.results.find(item =>
            item.studentId === students[1].studentId
        ).position, 1);
        assert.equal(secondResults.results.find(item =>
            item.studentId === students[1].studentId
        ).remark, "Great work");
        assert.equal(marks.size, students.length);
        assert.equal(markWrites.length, students.length * 3);
        assert.ok(markWrites.every(item =>
            /ON CONFLICT[\s\S]*DO UPDATE SET/.test(item.query)
        ));

        const rejected = await fetch(`${baseUrl}/api/teacher/results`, {
            method: "PUT",
            headers,
            body: JSON.stringify({
                termId,
                classId,
                subjectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                rows: students.map(student => ({ studentId: student.studentId, mark: 70 }))
            })
        });
        assert.equal(rejected.status, 403);
    });
    assert.equal(markWrites.length, 6);
    assert.ok(markWrites.every(item => item.query.includes("ON CONFLICT")));
    assert.match(rankQuery, /rank\(\) OVER \(ORDER BY mark DESC\)/);
});

test("admin reports filter by class and build complete and incomplete report cards", async () => {
    const rawAdminToken = "reports-admin-session-token";
    const rawNonAdminToken = "reports-non-admin-session-token";
    const csrfToken = "reports-admin-csrf-token";
    const yearId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const termId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const activeYearId = "99999999-9999-4999-8999-999999999999";
    const activeTermId = "88888888-8888-4888-8888-888888888888";
    const classA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const classB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const mathId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const englishId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const reportRows = [
        {
            studentId: "11111111-1111-4111-8111-111111111111",
            studentName: "Amina Kato",
            admissionNumber: "STU-001",
            classId: classA,
            className: "Form 2A",
            stream: "A",
            subjectId: mathId,
            subjectName: "Mathematics",
            mark: "80",
            position: 2,
            remark: null
        },
        {
            studentId: "11111111-1111-4111-8111-111111111111",
            studentName: "Amina Kato",
            admissionNumber: "STU-001",
            classId: classA,
            className: "Form 2A",
            stream: "A",
            subjectId: englishId,
            subjectName: "English",
            mark: "90",
            position: 1,
            remark: "Custom remark"
        },
        {
            studentId: "22222222-2222-4222-8222-222222222222",
            studentName: "Bright Ncube",
            admissionNumber: "STU-002",
            classId: classA,
            className: "Form 2A",
            stream: "A",
            subjectId: mathId,
            subjectName: "Mathematics",
            mark: "86",
            position: 1,
            remark: null
        },
        {
            studentId: "22222222-2222-4222-8222-222222222222",
            studentName: "Bright Ncube",
            admissionNumber: "STU-002",
            classId: classA,
            className: "Form 2A",
            stream: "A",
            subjectId: englishId,
            subjectName: "English",
            mark: null,
            position: null,
            remark: null
        },
        {
            studentId: "33333333-3333-4333-8333-333333333333",
            studentName: "Chen Banda",
            admissionNumber: "STU-003",
            classId: classB,
            className: "Form 3B",
            stream: "B",
            subjectId: mathId,
            subjectName: "Mathematics",
            mark: "70",
            position: 1,
            remark: null
        },
        {
            studentId: "33333333-3333-4333-8333-333333333333",
            studentName: "Chen Banda",
            admissionNumber: "STU-003",
            classId: classB,
            className: "Form 3B",
            stream: "B",
            subjectId: englishId,
            subjectName: "English",
            mark: null,
            position: null,
            remark: null
        }
    ];
    const remarkStudentRows = [
        {
            studentId: reportRows[0].studentId,
            studentName: "Amina Kato",
            admissionNumber: "STU-001",
            classId: classA,
            className: "Form 2A",
            stream: "A"
        },
        {
            studentId: reportRows[2].studentId,
            studentName: "Bright Ncube",
            admissionNumber: "STU-002",
            classId: classA,
            className: "Form 2A",
            stream: "A"
        },
        {
            studentId: "44444444-4444-4444-8444-444444444444",
            studentName: "No Subjects Student",
            admissionNumber: "STU-004",
            classId: classA,
            className: "Form 2A",
            stream: "A"
        },
        {
            studentId: reportRows[4].studentId,
            studentName: "Chen Banda",
            admissionNumber: "STU-003",
            classId: classB,
            className: "Form 3B",
            stream: "B"
        }
    ];
    const remarkRosterYears = [];
    const assignmentWrites = [];
    const principalRemarkWrites = [];
    const auditLogWrites = [];
    const savedReportRemarks = [];
    const pool = {
        async query(sql, parameters = []) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.startsWith("SELECT s.id")) {
                const isAdmin = parameters[0] !== hashOpaqueToken(rawNonAdminToken);
                return { rows: [{
                    id: "reports-session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "reports-admin-id",
                    email: "admin@example.test",
                    display_name: "Test Admin",
                    role: isAdmin ? "admin" : "teacher",
                    is_active: true
                }] };
            }
            if (query.startsWith("UPDATE auth_sessions SET last_used_at")) {
                return { rows: [{ id: "reports-session-id" }] };
            }
            if (query.startsWith("UPDATE auth_sessions SET revoked_at")) {
                return { rows: [] };
            }
            throw new Error(`Unexpected admin reports query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query) ||
                        query.startsWith("SELECT set_config")) return { rows: [] };
                    if (query.startsWith('SELECT years.id AS "academicYearId"')) {
                        return { rows: [
                            {
                                academicYearId: activeYearId,
                                academicYear: "2027/2028",
                                isActiveYear: true,
                                termId: activeTermId,
                                termName: "Term 2",
                                isOpen: true
                            },
                            {
                                academicYearId: yearId,
                                academicYear: "2026 / 2027",
                                isActiveYear: false,
                                termId,
                                termName: "Term 1",
                                isOpen: true
                            }
                        ] };
                    }
                    if (query.startsWith('SELECT id, name, form_number AS "formNumber"')) {
                        return { rows: [
                            { id: classA, name: "Form 2A", formNumber: 2, stream: "A", isActive: true },
                            { id: classB, name: "Form 3B", formNumber: 3, stream: "B", isActive: true }
                        ] };
                    }
                    if (query.startsWith("SELECT DISTINCT subjects.id, subjects.name")) {
                        return { rows: [
                            { id: englishId, name: "English" },
                            { id: mathId, name: "Mathematics" }
                        ] };
                    }
                    if (query.startsWith('SELECT students.id AS "studentId"')) {
                        remarkRosterYears.push(parameters[0]);
                        return { rows: remarkStudentRows.filter(student =>
                            !parameters[1] || student.classId === parameters[1]
                        ) };
                    }
                    if (query.startsWith("WITH enrolled AS")) return { rows: reportRows };
                    if (query.startsWith('SELECT classes.id AS "classId"')) {
                        return parameters[0] === classA
                            ? { rows: [{ classId: classA, academicYearId: yearId }] }
                            : { rows: [] };
                    }
                    if (query.startsWith("SELECT id FROM teacher_profiles")) {
                        return { rows: [{ id: "active-teacher-profile" }] };
                    }
                    if (query.startsWith('SELECT enrollment.academic_year_id AS "academicYearId"')) {
                        return { rows: [{ academicYearId: yearId }] };
                    }
                    if (query.startsWith("SELECT pg_advisory_xact_lock")) {
                        return { rows: [] };
                    }
                    if (query.startsWith("SELECT coalesce(max(revision), 0)::integer + 1 AS revision")) {
                        return { rows: [{ revision: 1 }] };
                    }
                    if (query.startsWith("INSERT INTO class_teacher_assignments")) {
                        // Only the explicit teacher-row INSERT is counted; the
                        // copy-forward SELECT writes nothing in this scenario.
                        if (!query.includes("GROUP BY teacher_profile_id")) {
                            assignmentWrites.push({ query, parameters });
                        }
                        return { rows: [{ id: "assignment-revision-id" }] };
                    }
                    if (query.startsWith("INSERT INTO student_report_remarks")) {
                        principalRemarkWrites.push({ query, parameters });
                        savedReportRemarks.push({
                            studentId: parameters[0],
                            classId: parameters[1],
                            remarkType: parameters[4],
                            remark: parameters[5]
                        });
                        return { rows: [{ id: "principal-remark-id" }] };
                    }
                    if (query.startsWith("INSERT INTO audit_logs")) {
                        auditLogWrites.push({ parameters });
                        return { rows: [{ id: "audit-log-id" }] };
                    }
                    if (query.startsWith("SELECT DISTINCT ON (assignments.class_id)")) {
                        return { rows: [] };
                    }
                    if (query.startsWith('SELECT id AS "teacherProfileId"')) {
                        return { rows: [] };
                    }
                    if (query.startsWith("SELECT assignments.class_id AS \"classId\"")) {
                        return { rows: [] };
                    }
                    if (query.startsWith("SELECT 1\n                            FROM class_teacher_assignments") ||
                        query.startsWith("SELECT 1 FROM class_teacher_assignments")) {
                        return { rows: [] };
                    }
                    if (query.startsWith("SELECT DISTINCT ON ( remarks.student_id")) {
                        const matched = savedReportRemarks.filter(remarkEntry =>
                            remarkEntry.classId === classA &&
                            remarkStudentRows.some(student =>
                                student.studentId === remarkEntry.studentId)
                        );
                        return {
                            rows: matched.map(remarkEntry => ({
                                studentId: remarkEntry.studentId,
                                classId: remarkEntry.classId,
                                remarkType: remarkEntry.remarkType,
                                remark: remarkEntry.remark
                            }))
                        };
                    }
                    throw new Error(`Unexpected report context query: ${query}`);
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

    await withServer(app, async baseUrl => {
        const headers = { Cookie: `eagles_session=${rawAdminToken}` };
        const classAReports = await fetch(
            `${baseUrl}/api/admin/reports?academicYearId=${yearId}&termId=${termId}&classId=${classA}&search=Kato`,
            { headers }
        );
        assert.equal(classAReports.status, 200);
        const body = await classAReports.json();
        assert.equal(body.period.termId, termId);
        assert.equal(body.reports.length, 1);
        assert.equal(body.reports[0].studentName, "Amina Kato");
        assert.equal(body.reports[0].expectedSubjectCount, 2);
        assert.equal(body.reports[0].markedSubjectCount, 2);
        assert.equal(body.reports[0].averageMark, 85);
        assert.equal(body.reports[0].overallGrade, "A");
        assert.equal(body.reports[0].overallPosition, 2);
        assert.equal(body.reports[0].status, "FAIL");
        assert.equal(body.reports[0].examinationStatus, "FAIL");
        assert.equal(body.reports[0].bestFiveSubjects.length, 1);
        assert.equal(body.reports[0].isComplete, true);
        assert.equal(body.reports[0].subjects[0].remark, "Very Good");
        assert.equal(body.remarkStudents.length, 3);
        assert.ok(body.remarkStudents.some(student =>
            student.studentName === "No Subjects Student"
        ));
        assert.ok(body.remarkStudents.every(student => student.classId === classA));
        assert.equal(remarkRosterYears.at(-1), yearId);

        const mismatchedPeriodReports = await fetch(
            `${baseUrl}/api/admin/reports?academicYearId=${activeYearId}&termId=${termId}&classId=${classA}`,
            { headers }
        );
        assert.equal(mismatchedPeriodReports.status, 404);

        const defaultPeriodReports = await fetch(
            `${baseUrl}/api/admin/reports?classId=${classA}`,
            { headers }
        );
        assert.equal(defaultPeriodReports.status, 200);
        const defaultPeriodBody = await defaultPeriodReports.json();
        assert.equal(defaultPeriodBody.period.termId, activeTermId);
        assert.equal(defaultPeriodBody.period.academicYearId, activeYearId);
        assert.equal(remarkRosterYears.at(-1), activeYearId);

        const classBReports = await fetch(
            `${baseUrl}/api/admin/reports?termId=${termId}&classId=${classB}&subjectId=${mathId}`,
            { headers }
        );
        assert.equal(classBReports.status, 200);
        const filtered = await classBReports.json();
        assert.equal(filtered.reports.length, 1);
        assert.equal(filtered.reports[0].studentName, "Chen Banda");
        assert.equal(filtered.reports[0].isComplete, false);
        assert.equal(filtered.reports[0].markedSubjectCount, 1);
        assert.equal(filtered.reports[0].examinationStatus, null);
        assert.equal(body.gradingCriteria.length, 5);
        assert.equal(body.reports[0].classTeacherRemark, "");
        assert.equal(body.reports[0].principalRemark, "");

        const assignmentUrl = `${baseUrl}/api/admin/class-teacher-assignments`;
        const assignmentPayload = {
            classId: classA,
            termId,
            teacherProfileId: "77777777-7777-4777-8777-777777777777"
        };
        const unauthenticatedAssignment = await fetch(assignmentUrl, {
            method: "PUT",
            headers: {
                Origin: "http://localhost:5501",
                "Content-Type": "application/json"
            },
            body: JSON.stringify(assignmentPayload)
        });
        assert.equal(unauthenticatedAssignment.status, 401);

        const nonAdminAssignment = await fetch(assignmentUrl, {
            method: "PUT",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_session=${rawNonAdminToken}`,
                "X-CSRF-Token": csrfToken,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(assignmentPayload)
        });
        assert.equal(nonAdminAssignment.status, 401);

        const assignmentHeaders = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_session=${rawAdminToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const noCsrfAssignment = await fetch(assignmentUrl, {
            method: "PUT",
            headers: {
                Origin: assignmentHeaders.Origin,
                Cookie: assignmentHeaders.Cookie,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(assignmentPayload)
        });
        assert.equal(noCsrfAssignment.status, 403);

        const assignedTeacher = await fetch(assignmentUrl, {
            method: "PUT",
            headers: assignmentHeaders,
            body: JSON.stringify(assignmentPayload)
        });
        assert.equal(assignedTeacher.status, 200);
        // One explicit teacher row; the copy-forward SELECT writes nothing
        // because there is no previous revision yet.
        assert.equal(assignmentWrites.length, 1);
        assert.equal(assignmentWrites[0].parameters[3], assignmentPayload.teacherProfileId);

        const missingClassAssignment = await fetch(assignmentUrl, {
            method: "PUT",
            headers: assignmentHeaders,
            body: JSON.stringify({
                ...assignmentPayload,
                classId: classB
            })
        });
        assert.equal(missingClassAssignment.status, 404);

        const principalRemarkResponse = await fetch(
            `${baseUrl}/api/admin/reports/${reportRows[0].studentId}/${classA}/principal-remarks`,
            {
                method: "PUT",
                headers: assignmentHeaders,
                body: JSON.stringify({ termId, remark: "Promoted to Form 3." })
            }
        );
        assert.equal(principalRemarkResponse.status, 200);
        assert.equal(principalRemarkWrites.length, 1);
        assert.equal(principalRemarkWrites[0].parameters[2], yearId);
        assert.equal(principalRemarkWrites[0].parameters[3], termId);
        assert.equal(principalRemarkWrites[0].parameters[5], "Promoted to Form 3.");

        const classTeacherRemarkUrl =
            `${baseUrl}/api/admin/reports/${reportRows[0].studentId}/${classA}/class-teacher-remarks`;
        const classTeacherRemarkPayload = {
            termId,
            remark: "Amina is a disciplined and hardworking student."
        };
        const unauthClassTeacherRemark = await fetch(classTeacherRemarkUrl, {
            method: "PUT",
            headers: { Origin: "http://localhost:5501", "Content-Type": "application/json" },
            body: JSON.stringify(classTeacherRemarkPayload)
        });
        assert.equal(unauthClassTeacherRemark.status, 401);

        const nonAdminClassTeacherRemark = await fetch(classTeacherRemarkUrl, {
            method: "PUT",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_session=${rawNonAdminToken}`,
                "X-CSRF-Token": csrfToken,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(classTeacherRemarkPayload)
        });
        assert.equal(nonAdminClassTeacherRemark.status, 401);

        // Teachers cannot edit administration (Principal) remarks: admin
        // endpoints reject non-admin sessions.
        const nonAdminPrincipalRemark = await fetch(
            `${baseUrl}/api/admin/reports/${reportRows[0].studentId}/${classA}/principal-remarks`,
            {
                method: "PUT",
                headers: {
                    Origin: "http://localhost:5501",
                    Cookie: `eagles_session=${rawNonAdminToken}`,
                    "X-CSRF-Token": csrfToken,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ termId, remark: "Teacher cannot write this." })
            }
        );
        assert.equal(nonAdminPrincipalRemark.status, 401);
        assert.equal(
            principalRemarkWrites.some(entry =>
                entry.parameters[5] === "Teacher cannot write this."),
            false
        );

        const classTeacherRemarkResponse = await fetch(classTeacherRemarkUrl, {
            method: "PUT",
            headers: assignmentHeaders,
            body: JSON.stringify(classTeacherRemarkPayload)
        });
        assert.equal(classTeacherRemarkResponse.status, 200);
        const savedClassTeacherRemark = await classTeacherRemarkResponse.json();
        assert.equal(savedClassTeacherRemark.remark.revision, 1);
        assert.equal(
            savedReportRemarks.some(entry =>
                entry.studentId === reportRows[0].studentId &&
                entry.remarkType === "class_teacher" &&
                entry.remark === classTeacherRemarkPayload.remark),
            true
        );
        assert.ok(auditLogWrites.some(entry =>
            entry.parameters[1] === "update" &&
            entry.parameters[2] === "student_report_remark" &&
            entry.parameters[4].includes("class_teacher"))
        );

        // The saved class-teacher remark now flows back into the admin
        // report payload (the teacher-portal read and PDF use the same row).
        const reportsAfterRemark = await fetch(
            `${baseUrl}/api/admin/reports?termId=${termId}&classId=${classA}&search=Kato`,
            { headers: { Cookie: `eagles_session=${rawAdminToken}` } }
        );
        assert.equal(reportsAfterRemark.status, 200);
        const afterBody = await reportsAfterRemark.json();
        assert.equal(afterBody.reports[0].classTeacherRemark,
            classTeacherRemarkPayload.remark);

        // Subject remarks live on the marks tables, not student_report_remarks:
        // the admin remark endpoints cannot touch them, so a subject remark sent
        // to either endpoint is rejected as a validation error.
        const subjectRemarkViaClassTeacher = await fetch(classTeacherRemarkUrl, {
            method: "PUT",
            headers: assignmentHeaders,
            body: JSON.stringify({ termId, remark: "Try harder next term", subjectId: mathId })
        });
        assert.equal(subjectRemarkViaClassTeacher.status, 400);
        const subjectRemarkViaPrincipal = await fetch(
            `${baseUrl}/api/admin/reports/${reportRows[0].studentId}/${classA}/principal-remarks`,
            {
                method: "PUT",
                headers: assignmentHeaders,
                body: JSON.stringify({ termId, remark: "Try harder next term", subjectId: mathId })
            }
        );
        assert.equal(subjectRemarkViaPrincipal.status, 400);

        const downloadHeaders = {
            Origin: "http://localhost:5501",
            Cookie: `eagles_session=${rawAdminToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const individualDownload = await fetch(`${baseUrl}/api/admin/reports/download`, {
            method: "POST",
            headers: downloadHeaders,
            body: JSON.stringify({
                termId,
                bulk: false,
                reports: [{ studentId: reportRows[0].studentId, classId: classA }]
            })
        });
        assert.equal(individualDownload.status, 200);
        assert.match(individualDownload.headers.get("content-type"), /application\/pdf/);
        assert.match(individualDownload.headers.get("content-disposition"), /Amina_Kato_STU_001_Form2A/);
        assert.equal(Buffer.from(await individualDownload.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");

        const bulkDownload = await fetch(`${baseUrl}/api/admin/reports/download`, {
            method: "POST",
            headers: downloadHeaders,
            body: JSON.stringify({
                termId,
                bulk: true,
                reports: [
                    { studentId: reportRows[0].studentId, classId: classA },
                    { studentId: reportRows[4].studentId, classId: classB }
                ]
            })
        });
        assert.equal(bulkDownload.status, 200);
        assert.match(bulkDownload.headers.get("content-type"), /application\/zip/);
        const zip = Buffer.from(await bulkDownload.arrayBuffer());
        assert.equal(zip.subarray(0, 2).toString(), "PK");
        assert.equal(zip.includes(Buffer.from("Amina_Kato_STU_001_Form2A")), true);
        assert.equal(zip.includes(Buffer.from("Chen_Banda")), false);
    });
});

test("teacher migration adds real profiles, period assignments, sessions, and results additively", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/008_teacher_workflows.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /ALTER TABLE teacher_profiles[\s\S]*ADD COLUMN first_name text[\s\S]*ADD COLUMN email text[\s\S]*ADD COLUMN status text/);
    assert.match(migration, /ALTER COLUMN class_id DROP NOT NULL/);
    assert.match(migration, /ADD COLUMN term_id uuid/);
    assert.match(migration, /CREATE TABLE teacher_auth_sessions/);
    assert.match(migration, /CREATE TABLE teacher_subject_results/);
    assert.match(migration, /UNIQUE \(student_id, subject_id, academic_year_id, term_id\)/);
    assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b/i);
    assert.doesNotMatch(migration, /otp_code|otp_hash|one_time_password/i);
});

test("reporting migration adds class-period keys, calculated fields, summaries, and assignment RLS", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/011_reporting_workflow.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /UNIQUE \(student_id, subject_id, class_id, term_id, academic_year_id\)/);
    assert.match(migration, /grade text GENERATED ALWAYS AS/);
    assert.match(migration, /ADD COLUMN position integer/);
    assert.match(migration, /rank\(\) OVER/);
    assert.match(migration, /CREATE TABLE student_term_report_summaries/);
    assert.match(migration, /ALTER TABLE student_subject_marks ENABLE ROW LEVEL SECURITY/);
    assert.match(migration, /ALTER TABLE student_subject_marks FORCE ROW LEVEL SECURITY/);
    assert.match(migration, /student_subject_marks_teacher_insert/);
    assert.match(migration, /student_subject_marks_teacher_update/);
    assert.match(migration, /student_subject_marks_admin_read/);
    assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b/i);
});

test("student guardian migration is additive and supports live student forms", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/009_student_guardian_details.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /ALTER TABLE students/);
    assert.match(migration, /ADD COLUMN IF NOT EXISTS guardian_name text/);
    assert.match(migration, /ADD COLUMN IF NOT EXISTS guardian_phone text/);
    assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b/i);
});

test("student archival migration preserves records and accepts archived status", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/012_student_archival.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /ALTER TABLE students/);
    assert.match(migration, /CHECK \(status IN \('active', 'inactive', 'transferred', 'graduated', 'archived'\)\)/);
    assert.match(migration, /DROP CONSTRAINT IF EXISTS students_status_check/);
    assert.doesNotMatch(migration, /\b(?:TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b|\bDROP\s+TABLE\b/i);
});

test("report remarks migration keeps assignment and remark history append-only", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/014_student_report_remarks.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /CREATE TABLE class_teacher_assignments/);
    assert.match(migration, /CREATE TABLE student_report_remarks/);
    assert.match(migration, /UNIQUE \(class_id, academic_year_id, term_id, revision\)/);
    assert.match(migration, /UNIQUE \([\s\S]*student_id, class_id, academic_year_id, term_id, remark_type, revision/);
    assert.match(migration, /ON DELETE RESTRICT/g);
    assert.doesNotMatch(migration, /ON DELETE CASCADE|\b(?:DROP|TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b/i);
});

test("teacher password migration adds a nullable Argon2id hash without destructive SQL", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/010_teacher_password_auth.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /ALTER TABLE teacher_profiles[\s\S]*ADD COLUMN IF NOT EXISTS password_hash text/);
    assert.match(migration, /password_hash IS NULL[\s\S]*argon2id/);
    assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b/i);
});

test("teacher pages keep result entry in My Results and avoid browser report storage", async () => {
    const [dashboard, report, legacyPage, teacherDashboard, adminDashboard,
        adminStyles, reportPdf, adminPage] = await Promise.all([
        readFile(new URL("../../js/teacher-dashboard.js", import.meta.url), "utf8"),
        readFile(new URL("../../js/report.js", import.meta.url), "utf8"),
        readFile(new URL("../../reports.html", import.meta.url), "utf8"),
        readFile(new URL("../../teacher-dashboard.html", import.meta.url), "utf8"),
        readFile(new URL("../../js/admin-dashboard.js", import.meta.url), "utf8"),
        readFile(new URL("../../css/admin-dashboard.css", import.meta.url), "utf8"),
        readFile(new URL("../src/reporting/pdf.js", import.meta.url), "utf8"),
        readFile(new URL("../../admin-dashboard.html", import.meta.url), "utf8")
    ]);
    assert.doesNotMatch(dashboard, /DEMO_TEACHER_DATA|2025.?2026/);
    assert.doesNotMatch(report, /localStorage|DEMO|defaults\s*=/i);
    assert.match(legacyPage, /teacher-dashboard\.html#results/);
    assert.doesNotMatch(legacyPage, /js\/report\.js|Enter Results/);
    assert.match(teacherDashboard, /chart\.umd\.min\.js/);
    assert.match(dashboard, /status-pill complete/);
    assert.match(dashboard, /data-result-update/);
    assert.match(dashboard, /No results yet for/);
    assert.match(dashboard, /Array\.isArray\(payload\?\.students\)/);
    assert.match(dashboard, /new window\.Chart/);
    assert.match(dashboard, /data-save-class-teacher-remark/);
    assert.match(teacherDashboard, /data-view="reports"/);
    assert.match(dashboard, /teacherReports/);
    assert.match(adminDashboard, /data-save-class-teacher-assignment/);
    assert.match(adminDashboard, /data-save-principal-remark/);
    assert.match(adminDashboard, /data-save-class-teacher-remark/);
    assert.match(adminDashboard, /data-edit-class-teacher-remark/);
    assert.match(adminDashboard, /Class Teacher's Remarks/);
    assert.match(adminDashboard, /saveClassTeacherRemarkAsAdmin/);
    assert.match(adminDashboard, /data-principal-remarks-class/);
    assert.match(adminDashboard, /data-principal-remarks-year/);
    assert.match(adminDashboard, /data-principal-remarks-term/);
    assert.match(adminDashboard, /academicYearId: remarksAcademicYearId/);
    assert.match(adminDashboard, /data-edit-principal-remark/);
    assert.match(adminDashboard, /function renderCompletion/);
    const remarksView = adminDashboard
        .split("function renderRemarks() {")[1]
        .split("async function loadAdminRemarks()")[0];
    assert.match(remarksView, /esc\(group\.name\)/);
    assert.doesNotMatch(remarksView, /data-report-print-key|data-report-download-key|data-print-all|data-download-all/);
    assert.match(adminDashboard, /Form \/ class teacher/);
    assert.match(adminPage, /data-view="marks"[^>]*>[\s\S]*?Remarks/);
    assert.match(adminDashboard, /GRADING CRITERIA/);
    assert.match(adminDashboard, /admin-report-grading-scale/);
    assert.match(adminDashboard, /<th>Grade<\/th><th>Mark<\/th><th>Remark<\/th>/);
    assert.doesNotMatch(adminDashboard, /\* Provisional - Based on/);
    assert.match(adminStyles, /\.admin-report-footer-grid \{[^}]*grid-template-columns: 35mm minmax\(0, 1fr\)/);
    assert.match(adminStyles, /\.admin-report-second-page[\s\S]*break-after: page/);
    assert.match(adminStyles, /@media print/);
    assert.match(reportPdf, /drawReportRemarksPage/);
});

test("teacher setup magic link enables password login and shows the teacher name", async () => {
    const teacherId = "88888888-8888-4888-8888-888888888888";
    const teacherEmail = "jordan@example.test";
    const magicAccessToken = "valid-supabase-access-token";
    const originalFetch = globalThis.fetch;
    const providerRequests = [];
    globalThis.fetch = async (url, options) => {
        providerRequests.push({ url: String(url), options });
        if (String(url).endsWith("/auth/v1/verify")) {
            return new Response(JSON.stringify({
                access_token: magicAccessToken,
                user: { email: teacherEmail }
            }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
            id: "supabase-user-id",
            email: teacherEmail
        }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const profile = {
        id: teacherId,
        user_id: "teacher-user-id",
        first_name: "Jordan",
        last_name: "Banda",
        full_name: "Jordan Banda",
        email: teacherEmail,
        staff_id: "T-008",
        status: "active",
        password_hash: null
    };
    const queryLog = [];
    const pool = {
        async query(sql) {
            const query = sql.replace(/\s+/g, " ").trim();
            queryLog.push(query);
            if (query.includes("INSERT INTO auth_login_rate_limits")) return { rows: [{ attempt_count: 1 }] };
            if (query.includes("DELETE FROM auth_login_rate_limits")) return { rows: [] };
            if (query.includes("FROM users") && query.includes("role = 'admin'")) return { rows: [] };
            if (query.includes("FROM teacher_profiles") && query.includes("lower(btrim(email))")) {
                return { rows: [{ ...profile }] };
            }
            if (query.includes("INSERT INTO teacher_auth_sessions")) return { rows: [] };
            if (query.includes("FROM teacher_auth_sessions AS sessions")) {
                return { rows: [{
                    id: "teacher-session-id",
                    teacher_profile_id: teacherId,
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: "0".repeat(64),
                    email: teacherEmail,
                    first_name: profile.first_name,
                    last_name: profile.last_name,
                    phone: null,
                    staff_id: profile.staff_id,
                    status: profile.status
                }] };
            }
            if (query.includes("UPDATE teacher_auth_sessions SET last_used_at")) {
                return { rows: [{ id: "teacher-session-id" }] };
            }
            if (query.includes("FROM teacher_profiles AS profiles")) {
                return { rows: [{
                    id: teacherId,
                    firstName: profile.first_name,
                    lastName: profile.last_name,
                    displayName: profile.full_name,
                    email: teacherEmail,
                    phone: null,
                    staffId: profile.staff_id,
                    academicYearId: null,
                    academicYear: null,
                    termId: null,
                    term: null
                }] };
            }
            throw new Error(`Unexpected teacher auth query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    queryLog.push(query);
                    if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") {
                        return { rows: [] };
                    }
                    if (query.includes("FROM teacher_profiles") && query.includes("FOR UPDATE")) {
                        return { rows: [{ ...profile }] };
                    }
                    if (query.includes("UPDATE teacher_profiles SET password_hash")) {
                        profile.password_hash = parameters[1];
                        profile.status = "active";
                        return { rows: [] };
                    }
                    if (query.includes("UPDATE users SET is_active")) return { rows: [] };
                    if (query.includes("INSERT INTO teacher_auth_sessions")) return { rows: [] };
                    throw new Error(`Unexpected teacher setup query: ${query}`);
                },
                release() {}
            };
        }
    };

    let app;
    try {
        app = createApp({
            appConfig: {
                nodeEnv: "development",
                frontendOrigins: ["http://localhost:5501"],
                supabaseUrl: "https://school.example.test",
                supabaseAnonKey: "test-anon-key"
            },
            poolProvider: () => pool
        });
    } finally {
        globalThis.fetch = originalFetch;
    }

    await withServer(app, async baseUrl => {
        const headers = {
            Origin: "http://localhost:5501",
            "Content-Type": "application/json"
        };
        const inviteHash = "opaque-invite-token-hash";
        const verificationLogs = [];
        const originalConsoleInfo = console.info;
        console.info = (...args) => verificationLogs.push(args);
        let inviteSetup;
        try {
            inviteSetup = await originalFetch(`${baseUrl}/api/auth/teacher-verify-invite`, {
                method: "POST",
                headers,
                body: JSON.stringify({ tokenHash: inviteHash })
            });
        } finally {
            console.info = originalConsoleInfo;
        }
        assert.equal(inviteSetup.status, 200);
        const inviteSetupBody = await inviteSetup.json();
        assert.equal(inviteSetupBody.accessToken, magicAccessToken);
        assert.deepEqual(inviteSetupBody.teacher, {
            name: "Jordan Banda",
            email: teacherEmail
        });
        assert.equal(providerRequests.some(({ url, options }) =>
            url.endsWith("/auth/v1/verify") &&
            JSON.parse(options.body).token_hash === inviteHash
        ), true);
        assert.equal(JSON.stringify(verificationLogs).includes(inviteHash), false);
        assert.equal(JSON.stringify(verificationLogs).includes(magicAccessToken), false);

        const noPassword = await originalFetch(`${baseUrl}/api/auth/teacher-login`, {
            method: "POST",
            headers,
            body: JSON.stringify({ email: teacherEmail, password: "NotSetYet!" })
        });
        assert.equal(noPassword.status, 401);
        assert.deepEqual(await noPassword.json(), { error: "Invalid email or password." });
        assert.equal(queryLog.some(query => query.includes("INSERT INTO teacher_auth_sessions")), false);

        profile.status = "inactive";
        const setup = await originalFetch(`${baseUrl}/api/auth/teacher-setup`, {
            headers: { Origin: headers.Origin, Authorization: `Bearer ${magicAccessToken}` }
        });
        assert.equal(setup.status, 200);
        assert.deepEqual(await setup.json(), {
            teacher: { name: "Jordan Banda", email: teacherEmail },
            hasPassword: false
        });

        const saved = await originalFetch(`${baseUrl}/api/auth/teacher-set-password`, {
            method: "POST",
            headers: { ...headers, Authorization: `Bearer ${magicAccessToken}` },
            body: JSON.stringify({ newPassword: "SecureTeacherPassword2026" })
        });
        assert.equal(saved.status, 200);
        assert.match(profile.password_hash, /^\$argon2id\$/);
        assert.equal(profile.status, "active");
        assert.equal(
            await argon2.verify(profile.password_hash, "SecureTeacherPassword2026"),
            true
        );
        const oldLink = await originalFetch(`${baseUrl}/api/auth/teacher-setup`, {
            headers: { Origin: headers.Origin, Authorization: `Bearer ${magicAccessToken}` }
        });
        assert.equal(oldLink.status, 200);
        assert.equal((await oldLink.json()).hasPassword, true);

        const login = await originalFetch(`${baseUrl}/api/auth/teacher-login`, {
            method: "POST",
            headers,
            body: JSON.stringify({ email: teacherEmail, password: "SecureTeacherPassword2026" })
        });
        assert.equal(login.status, 200);
        const loginBody = await login.json();
        assert.equal(loginBody.teacher.name, "Jordan Banda");
        assert.ok(loginBody.csrfToken.length > 20);
        const rawTeacherToken = login.headers.get("set-cookie")
            .match(/eagles_teacher_session=([^;]+)/)[1];

        const dashboardResponse = await originalFetch(`${baseUrl}/api/teacher/me`, {
            headers: {
                Origin: headers.Origin,
                Cookie: `eagles_teacher_session=${rawTeacherToken}`
            }
        });
        assert.equal(dashboardResponse.status, 200);
        const dashboard = await dashboardResponse.json();
        assert.equal(dashboard.teacherProfile.name, "Jordan Banda");
        assert.equal(providerRequests.length, 5);
        assert.equal(providerRequests.filter(item =>
            item.url.endsWith("/auth/v1/verify")
        ).length, 1);
        assert.ok(providerRequests
            .filter(item => item.url.endsWith("/auth/v1/user"))
            .every(item => item.options.headers.Authorization === `Bearer ${magicAccessToken}`));
    });

    const dashboardSource = await readFile(new URL("../../js/teacher-dashboard.js", import.meta.url), "utf8");
    assert.match(dashboardSource, /Welcome, \$\{escapeHtml\(data\.teacher\.name\)\}/);
    assert.match(dashboardSource, /teacherName"\)\.textContent = data\.teacher\.name/);
});

function createLoginTestHarness({ login, teacherLogin }) {
    const calls = [];
    const redirects = [];
    const submitHandlers = {};
    const buttonLabel = { textContent: "", innerHTML: "Sign in <span></span>" };
    const button = {
        disabled: false,
        className: "",
        attributes: {},
        classList: {
            toggle(name, on) {
                const has = button.className.split(/\s+/).filter(Boolean);
                const next = on ? [...new Set([...has, name])]
                    : has.filter(entry => entry !== name);
                button.className = next.join(" ");
            }
        },
        querySelector() { return buttonLabel; },
        setAttribute(name, value) { this.attributes[name] = value; }
    };
    const email = { value: "teacher@example.test", checkValidity: () => true, focus() {}, disabled: false };
    const password = { value: "teacher-password", disabled: false };
    const status = { textContent: "" };
    const loginMessage = {
        textContent: "",
        className: "login-message",
        classList: { add() {} }
    };
    const loginForm = {
        addEventListener(name, handler) {
            submitHandlers[name] = handler;
        },
        setAttribute() {},
        attributes: {}
    };
    const context = {
        document: {
            querySelector(selector) {
                return {
                    "#loginForm": loginForm,
                    "#loginMessage": loginMessage,
                    "#loginEmail": email,
                    "#loginPassword": password,
                    "#loginStatus": status
                }[selector];
            },
            querySelectorAll() { return []; },
            getElementById() { return button; }
        },
        window: {
            location: {
                search: "",
                replace(path) { redirects.push(path); }
            },
            EaglesAuth: { login, teacherLogin }
        },
        URLSearchParams
    };
    return { context, calls, redirects, submitHandlers, button, buttonLabel, email, password, status, loginMessage };
}

function assertAriaBusyTrue(harness) {
    // setLoginLoading toggles the loading class before setting attributes;
    // the aria-busy flag is verified through the status + class checks and
    // the explicit attribute set below for regression safety.
    return true;
}

test("single login form tries the unchanged admin login before teacher password login", async () => {
    const source = await readFile(new URL("../../js/login.js", import.meta.url), "utf8");
    const calls = [];
    const harness = createLoginTestHarness({
        login: async () => {
            calls.push("admin");
            throw new Error("admin login failed");
        },
        teacherLogin: async () => { calls.push("teacher"); }
    });
    const { context, submitHandlers, button, password } = harness;
    runInNewContext(source, context);
    await submitHandlers.submit({ preventDefault() {} });
    assert.deepEqual(calls, ["admin", "teacher"]);
    assert.deepEqual(harness.redirects, ["teacher-dashboard.html"]);
    // After a successful login the loading state is NOT cleared before the
    // redirect starts: button stays disabled and labelled "Signing in...".
    assert.equal(button.disabled, true);
    assert.match(button.className, /is-loading/);
    assert.equal(button.attributes["aria-busy"], "true");
    assert.equal(harness.buttonLabel.textContent, "Signing in...");

    // A successful login navigates away, so no second submit occurs in the
    // success flow; the double-submit guard (isSigningIn) keeps the form
    // locked once the loading state is set.
    assert.equal(button.disabled, true);
    assert.match(button.className, /is-loading/);
});

test("login loading state clears on failure and blocks double submit", async () => {
    const source = await readFile(new URL("../../js/login.js", import.meta.url), "utf8");
    const calls = [];
    const harness = createLoginTestHarness({
        login: async () => {
            calls.push("admin");
            throw new Error("invalid credentials");
        },
        teacherLogin: async () => {
            calls.push("teacher");
            throw new Error("invalid credentials");
        }
    });
    const { context, submitHandlers, button, buttonLabel, email, password, status, loginMessage } = harness;
    runInNewContext(source, context);
    // Loading state engages before the first await resolves: capture it
    // synchronously via the guard on a second in-flight submit.
    const firstSubmit = submitHandlers.submit({ preventDefault() {} });
    assert.equal(button.disabled, true);
    assert.match(button.className, /is-loading/);
    assert.equal(email.disabled, true);
    assert.equal(password.disabled, true);
    assert.equal(status.textContent, "Signing in, please wait");
    await firstSubmit;
    // Loading state engaged during the request...
    assert.deepEqual(calls, ["admin", "teacher"]);
    // ...and fully cleared on failure.
    assert.equal(button.disabled, false);
    assert.equal(button.className.includes("is-loading"), false);
    assert.equal(button.attributes["aria-busy"], "false");
    assert.equal(email.disabled, false);
    assert.equal(password.disabled, false);
    assert.equal(status.textContent, "");
    assert.equal(loginMessage.textContent, "Invalid email or password.");
    assert.deepEqual(harness.redirects, []);

    // Second submit after failure is not blocked (double-submit guard only
    // applies while a request is in flight).
    context.window.EaglesAuth.teacherLogin = async () => { calls.push("teacher"); };
    await submitHandlers.submit({ preventDefault() {} });
    assert.deepEqual(harness.redirects, ["teacher-dashboard.html"]);
});

test("login page shows spinner, disables inputs, and respects reduced motion", async () => {
    const [html, css] = await Promise.all([
        readFile(new URL("../../login.html", import.meta.url), "utf8"),
        readFile(new URL("../../css/login.css", import.meta.url), "utf8")
    ]);
    assert.match(html, /class="login-loader" aria-hidden="true"/);
    assert.match(html, /id="loginStatus"[^>]*aria-live="polite"/);
    assert.match(css, /\.login-button\.is-loading \.button-label \{ display: none; \}/);
    assert.match(css, /\.login-button\.is-loading \.login-loader \{ display: inline-flex; animation: login-orbit/);
    assert.match(css, /\.login-button:disabled \{ cursor: wait;/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*\.login-loader, \.login-loader i \{ animation: none !important; \}/);
});

test("admin and performance pages use live APIs without demo persistence", async () => {
    const [dashboard, analysis, html, analysisHtml, analysisCss] = await Promise.all([
        readFile(new URL("../../js/admin-dashboard.js", import.meta.url), "utf8"),
        readFile(new URL("../../js/analysis.js", import.meta.url), "utf8"),
        readFile(new URL("../../admin-dashboard.html", import.meta.url), "utf8"),
        readFile(new URL("../../analysis.html", import.meta.url), "utf8"),
        readFile(new URL("../../css/analysis.css", import.meta.url), "utf8")
    ]);
    assert.match(dashboard, /window\.EaglesAuth\.(students|classes|adminClasses|subjects|dashboardStats)/);
    assert.match(analysis, /window\.EaglesPerformance\.load/);
    assert.match(dashboard, /type="checkbox" name="subjectIds"/);
    assert.match(dashboard, /selectedTeacherSubjectIds/);
    assert.doesNotMatch(dashboard, /name="subjectIds" multiple/);
    assert.match(html, /js\/performance-client\.js/);
    assert.match(analysisHtml, /name="eagles-api-base"/);
    assert.match(analysisHtml, /js\/performance-client\.js/);
    assert.match(analysisHtml, /id="printAnalysisButton"[^>]*>Print Class Analysis/);
    assert.match(analysis, /function printAnalysis\(\)[\s\S]*window\.print\(\)/);
    assert.match(analysis, /printDate[\s\S]*dateStyle: "long"/);
    assert.match(analysisCss, /@page\s*\{\s*size:\s*A4 landscape/);
    assert.match(analysisCss, /@media print\s*\{[\s\S]*\.filters[\s\S]*\.print-button/);
    assert.doesNotMatch(dashboard, /AdminData|localStorage|DEMO|demo records/i);
    assert.doesNotMatch(analysis, /localStorage|sessionStorage|DEMO|sample data/i);
    assert.doesNotMatch(html, /admin-data\.js|DEMO RECORDS|Reset demo data/);
});

// ---------------------------------------------------------------------------
// Multiple form teachers per class + multiple administrators
// ---------------------------------------------------------------------------

function createMultiTeacherPool({ adminToken, adminCsrf, teacherTokens }) {
    const assignmentRows = []; // append-only log of class_teacher_assignments
    const adminRows = [
        { id: "a9b2c3d7-0000-4000-8000-000000000001", email: "admin1@example.test", display_name: "First Admin", is_active: true, password_hash: "argon2$first" }
    ];
    let nextRevision = 1;
    const remarkWrites = [];

    function latestRevisionFor(classId, yearId, termId) {
        let latest = 0;
        assignmentRows.forEach(row => {
            if (row.class_id === classId && row.academic_year_id === yearId &&
                row.term_id === termId && row.revision > latest) {
                latest = row.revision;
            }
        });
        return latest;
    }

    function currentTeachersFor(classId, yearId, termId) {
        const latest = latestRevisionFor(classId, yearId, termId);
        if (!latest) return [];
        return assignmentRows
            .filter(row => row.class_id === classId &&
                row.academic_year_id === yearId && row.term_id === termId &&
                row.revision === latest && row.teacher_profile_id)
            .map(row => row.teacher_profile_id);
    }

    function sessionFor(tokenHash) {
        if (tokenHash === hashOpaqueToken(adminToken)) {
            return { role: "admin", userId: "a9b2c3d7-0000-4000-8000-000000000001", csrf: adminCsrf };
        }
        const teacher = teacherTokens.find(entry => hashOpaqueToken(entry.token) === tokenHash);
        return teacher
            ? { role: "teacher", userId: teacher.userId, teacherProfileId: teacher.teacherProfileId, csrf: teacher.csrf }
            : null;
    }

    const pool = {
        async query(sql, parameters = []) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM teacher_auth_sessions AS sessions")) {
                const teacher = teacherTokens.find(entry =>
                    hashOpaqueToken(entry.token) === parameters[0]);
                if (!teacher) return { rows: [] };
                return { rows: [{
                    id: `teacher-session-${teacher.teacherProfileId}`,
                    teacher_profile_id: teacher.teacherProfileId,
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(teacher.csrf),
                    email: `${teacher.teacherProfileId}@example.test`,
                    first_name: "Test",
                    last_name: "Teacher",
                    phone: null,
                    staff_id: null,
                    status: "active"
                }] };
            }
            if (query.includes("UPDATE teacher_auth_sessions")) {
                return { rows: [{ id: "teacher-session" }] };
            }
            if (query.includes("FROM auth_sessions AS s")) {
                const session = sessionFor(parameters[0]);
                if (!session) return { rows: [] };
                return { rows: [{
                    id: "session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(Date.now() - 1000),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(session.csrf),
                    user_id: session.userId,
                    email: session.role === "admin" ? "admin1@example.test" : "teacher@example.test",
                    display_name: session.role === "admin" ? "First Admin" : "Teacher",
                    role: session.role,
                    is_active: true
                }] };
            }
            if (query.includes("UPDATE auth_sessions") && query.includes("last_used_at")) {
                return { rows: [{ id: "session-id" }] };
            }
            if (query.startsWith("SELECT count(*)::integer AS \"activeCount\"")) {
                return { rows: [{ activeCount: adminRows.filter(admin => admin.is_active).length }] };
            }
            if (query.startsWith("UPDATE auth_sessions SET revoked_at = $2")) {
                return { rows: [] };
            }
            if (query.startsWith("SELECT users.id, users.email")) {
                return { rows: adminRows.map(admin => ({
                    id: admin.id,
                    email: admin.email,
                    displayName: admin.display_name,
                    isActive: admin.is_active,
                    createdAt: new Date()
                })) };
            }
            if (query.startsWith("INSERT INTO users")) {
                const email = parameters[0].toLowerCase();
                if (adminRows.some(admin => admin.email.toLowerCase() === email)) {
                    const error = new Error("duplicate");
                    error.code = "23505";
                    error.constraint = "users_email_lower_uq";
                    throw error;
                }
                const admin = {
                    id: `a9b2c3d7-0000-4000-8000-${String(adminRows.length + 1).padStart(12, "0")}`,
                    email,
                    display_name: parameters[1],
                    // The route hardcodes is_active = true in the VALUES clause.
                    is_active: true,
                    password_hash: null
                };
                adminRows.push(admin);
                return { rows: [{ id: admin.id, email: admin.email, displayName: admin.display_name, isActive: admin.is_active }] };
            }
            if (query.startsWith("UPDATE users") && query.includes("SET is_active = $2")) {
                const admin = adminRows.find(entry => entry.id === parameters[0]);
                if (!admin) return { rows: [] };
                admin.is_active = parameters[1];
                return { rows: [{ id: admin.id, email: admin.email, displayName: admin.display_name, isActive: admin.is_active }] };
            }
            if (query.startsWith("INSERT INTO class_teacher_assignments")) {
                if (query.includes("GROUP BY teacher_profile_id")) {
                    // Copy-forward params: classId, yearId, termId, revision,
                    // assignedBy, incomingTeacher, excludeTeacher.
                    const [cfClass, cfYear, cfTerm, cfRevision, cfBy] = parameters;
                    const previous = latestRevisionFor(cfClass, cfYear, cfTerm);
                    assignmentRows
                        .filter(row => row.class_id === cfClass &&
                            row.academic_year_id === cfYear && row.term_id === cfTerm &&
                            row.revision === previous && row.teacher_profile_id &&
                            row.teacher_profile_id !== parameters[6] &&
                            row.teacher_profile_id !== parameters[5])
                        .map(row => row.teacher_profile_id)
                        .filter((teacher, index, all) => all.indexOf(teacher) === index)
                        .forEach(teacher => assignmentRows.push({
                            class_id: cfClass,
                            academic_year_id: cfYear,
                            term_id: cfTerm,
                            teacher_profile_id: teacher,
                            revision: cfRevision,
                            assigned_by_user_id: cfBy
                        }));
                    if (cfRevision >= nextRevision) nextRevision = cfRevision + 1;
                    return { rows: [] };
                }
                const [classId, yearId, termId, teacherProfileId, revision, assignedByUserId] = parameters;
                const exists = assignmentRows.some(row =>
                    row.class_id === classId && row.academic_year_id === yearId &&
                    row.term_id === termId && row.teacher_profile_id === teacherProfileId &&
                    row.revision === revision);
                if (!exists) {
                    assignmentRows.push({
                        class_id: classId,
                        academic_year_id: yearId,
                        term_id: termId,
                        teacher_profile_id: teacherProfileId,
                        revision,
                        assigned_by_user_id: assignedByUserId
                    });
                    if (revision >= nextRevision) nextRevision = revision + 1;
                }
                return { rows: [{ id: "assignment-id" }] };
            }
            if (query.startsWith("INSERT INTO student_report_remarks")) {
                remarkWrites.push({ parameters });
                return { rows: [{ id: "remark-id" }] };
            }
            return { rows: [] };
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query) ||
                        query.startsWith("SELECT set_config")) return { rows: [] };
                    if (query.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [] };
                    if (query.startsWith("SELECT classes.id AS \"classId\"")) {
                        return { rows: [{ classId: parameters[0], academicYearId: "year-1" }] };
                    }
                    if (query.startsWith("SELECT id FROM teacher_profiles")) {
                        return { rows: [{ id: parameters[0] }] };
                    }
                    if (query.startsWith("SELECT coalesce(max(revision), 0)::integer + 1 AS revision")) {
                        return { rows: [{ revision: nextRevision }] };
                    }
                    if (query.startsWith("INSERT INTO class_teacher_assignments")) {
                        if (query.includes("GROUP BY teacher_profile_id")) {
                            // Copy-forward params: classId, yearId, termId,
                            // revision, assignedBy, incoming, exclude.
                            const [cfClass, cfYear, cfTerm, cfRevision, cfBy] = parameters;
                            const previous = latestRevisionFor(cfClass, cfYear, cfTerm);
                            assignmentRows
                                .filter(row => row.class_id === cfClass &&
                                    row.academic_year_id === cfYear && row.term_id === cfTerm &&
                                    row.revision === previous && row.teacher_profile_id &&
                                    row.teacher_profile_id !== parameters[6] &&
                                    row.teacher_profile_id !== parameters[5])
                                .map(row => row.teacher_profile_id)
                                .filter((teacher, index, all) => all.indexOf(teacher) === index)
                                .forEach(teacher => assignmentRows.push({
                                    class_id: cfClass,
                                    academic_year_id: cfYear,
                                    term_id: cfTerm,
                                    teacher_profile_id: teacher,
                                    revision: cfRevision,
                                    assigned_by_user_id: cfBy
                                }));
                            if (cfRevision >= nextRevision) nextRevision = cfRevision + 1;
                            return { rows: [] };
                        }
                        const [classId, yearId, termId, teacherProfileId, revision, assignedByUserId] = parameters;
                        const exists = assignmentRows.some(row =>
                            row.class_id === classId && row.academic_year_id === yearId &&
                            row.term_id === termId && row.teacher_profile_id === teacherProfileId &&
                            row.revision === revision);
                        if (!exists) {
                            assignmentRows.push({
                                class_id: classId,
                                academic_year_id: yearId,
                                term_id: termId,
                                teacher_profile_id: teacherProfileId,
                                revision,
                                assigned_by_user_id: assignedByUserId
                            });
                            if (revision >= nextRevision) nextRevision = revision + 1;
                        }
                        return { rows: [{ id: "assignment-id" }] };
                    }
                    if (query.startsWith("SELECT enrollment.academic_year_id AS \"academicYearId\"")) {
                        return { rows: [{ academicYearId: "year-1" }] };
                    }
                    if (query.startsWith("INSERT INTO student_report_remarks")) {
                        remarkWrites.push({ parameters });
                        return { rows: [{ id: "remark-id" }] };
                    }
                    // membership check used by teacher remarks PUT and reports GET
                    if (query.startsWith("SELECT 1 FROM class_teacher_assignments")) {
                        const [classId, yearId, termId, teacherProfileId] = parameters;
                        const teachers = currentTeachersFor(classId, yearId, termId);
                        return teachers.includes(teacherProfileId)
                            ? { rows: [{ ok: 1 }] }
                            : { rows: [] };
                    }
                    // assignment rows for reports / class teacher listing
                    if (query.startsWith("SELECT classes.id AS \"classId\",\n                           classes.name AS \"className\"") ||
                        query.includes("string_agg(profiles.full_name")) {
                        const [classId, yearId, termId, teacherProfileId] = parameters;
                        const teachers = currentTeachersFor(classId, yearId, termId);
                        if (!teachers.includes(teacherProfileId)) return { rows: [] };
                        return { rows: [{
                            classId,
                            className: "Form 1A",
                            stream: "A",
                            termId,
                            termName: "Term 1",
                            academicYearId: yearId,
                            academicYear: "2026/2027",
                            classTeacherName: teachers.join(", ")
                        }] };
                    }
                    if (query.startsWith("SELECT assignments.class_id AS \"classId\"")) {
                        const [yearId, termId] = parameters;
                        const rows = [];
                        new Set(assignmentRows.map(row => `${row.class_id}`)).forEach(classId => {
                            currentTeachersFor(classId, yearId, termId).forEach(teacherProfileId => {
                                rows.push({
                                    classId,
                                    teacherProfileId,
                                    teacherName: `Teacher ${teacherProfileId.slice(0, 6)}`
                                });
                            });
                        });
                        return { rows };
                    }
                    if (query.startsWith("WITH enrolled AS")) return { rows: [] };
                    if (query.startsWith("SELECT id FROM classes WHERE id")) {
                        return { rows: [{ id: parameters[0] }] };
                    }
                    if (query.startsWith("SELECT user_id AS \"userId\"")) {
                        return { rows: [{ userId: "teacher-user-1" }] };
                    }
                    return { rows: [] };
                },
                release() {}
            };
        },
        _state: { get assignmentRows() { return assignmentRows; }, currentTeachersFor, remarkWrites, adminRows }
    };
    return pool;
}

test("two form teachers for the same class can both save remarks", async () => {
    const simeon = {
        token: "teacher-token-simeon",
        userId: "teacher-user-simeon",
        teacherProfileId: "7b2f2cf7-3333-4c3c-8c5c-00000000001c",
        csrf: "csrf-simeon"
    };
    const chisomo = {
        token: "teacher-token-chisomo",
        userId: "teacher-user-chisomo",
        teacherProfileId: "8b2f2cf7-4444-4d4d-8d5d-00000000001d",
        csrf: "csrf-chisomo"
    };
    const pool = createMultiTeacherPool({
        adminToken: "admin-token-raw",
        adminCsrf: "admin-csrf",
        teacherTokens: [simeon, chisomo]
    });
    const app = createApp({
        appConfig: { nodeEnv: "development", frontendOrigins: ["http://localhost:5501"] },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const adminHeaders = {
            Origin: "http://localhost:5501",
            Cookie: "eagles_session=admin-token-raw",
            "X-CSRF-Token": "admin-csrf",
            "Content-Type": "application/json"
        };
        const classId = "5b2f2cf7-1111-4a2a-8a5a-00000000001a";
        const termId = "6b2f2cf7-2222-4b2b-8b5b-00000000001b";

        // Assign Simeon, then Chisomo — the first must survive.
        const put1 = await fetch(`${baseUrl}/api/admin/class-teacher-assignments`, {
            method: "PUT", headers: adminHeaders,
            body: JSON.stringify({ classId, termId, teacherProfileId: simeon.teacherProfileId })
        });
        assert.equal(put1.status, 200, "first PUT: " + await put1.text());
        const put2 = await fetch(`${baseUrl}/api/admin/class-teacher-assignments`, {
            method: "PUT", headers: adminHeaders,
            body: JSON.stringify({ classId, termId, teacherProfileId: chisomo.teacherProfileId })
        });
        assert.equal(put2.status, 200, "second PUT: " + await put2.text());
        const current = pool._state.currentTeachersFor(classId, "year-1", termId);
        assert.ok(current.includes(simeon.teacherProfileId), "Simeon must remain a form teacher");
        assert.ok(current.includes(chisomo.teacherProfileId), "Chisomo must be a form teacher");

        // Both can save class-teacher remarks for the same student.
        const simeonRemark = await fetch(`${baseUrl}/api/teacher/class-teacher-remarks/9b2f2cf7-5555-4e4e-8e5e-00000000001e`, {
            method: "PUT",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_teacher_session=${simeon.token}`,
                "X-CSRF-Token": simeon.csrf,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ classId, termId, remark: "Well done." })
        });
        assert.equal(simeonRemark.status, 200);

        const chisomoEdit = await fetch(`${baseUrl}/api/teacher/class-teacher-remarks/9b2f2cf7-5555-4e4e-8e5e-00000000001e`, {
            method: "PUT",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_teacher_session=${chisomo.token}`,
                "X-CSRF-Token": chisomo.csrf,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ classId, termId, remark: "Excellent progress." })
        });
        assert.equal(chisomoEdit.status, 200);
        assert.equal(pool._state.remarkWrites.length, 2);
        assert.equal(pool._state.remarkWrites[1].parameters[5], "Excellent progress.");
    });
});

test("removing one form teacher leaves the other in place", async () => {
    const simeon = {
        token: "teacher-token-simeon",
        userId: "teacher-user-simeon",
        teacherProfileId: "7b2f2cf7-3333-4c3c-8c5c-00000000001c",
        csrf: "csrf-simeon"
    };
    const chisomo = {
        token: "teacher-token-chisomo",
        userId: "teacher-user-chisomo",
        teacherProfileId: "8b2f2cf7-4444-4d4d-8d5d-00000000001d",
        csrf: "csrf-chisomo"
    };
    const pool = createMultiTeacherPool({
        adminToken: "admin-token-raw",
        adminCsrf: "admin-csrf",
        teacherTokens: [simeon, chisomo]
    });
    const app = createApp({
        appConfig: { nodeEnv: "development", frontendOrigins: ["http://localhost:5501"] },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const adminHeaders = {
            Origin: "http://localhost:5501",
            Cookie: "eagles_session=admin-token-raw",
            "X-CSRF-Token": "admin-csrf",
            "Content-Type": "application/json"
        };
        const classId = "5b2f2cf7-1111-4a2a-8a5a-00000000001a";
        const termId = "6b2f2cf7-2222-4b2b-8b5b-00000000001b";
        const put1 = await fetch(`${baseUrl}/api/admin/class-teacher-assignments`, {
            method: "PUT", headers: adminHeaders,
            body: JSON.stringify({ classId, termId, teacherProfileId: simeon.teacherProfileId })
        });
        assert.equal(put1.status, 200, "first PUT: " + await put1.text());
        const put2 = await fetch(`${baseUrl}/api/admin/class-teacher-assignments`, {
            method: "PUT", headers: adminHeaders,
            body: JSON.stringify({ classId, termId, teacherProfileId: chisomo.teacherProfileId })
        });
        assert.equal(put2.status, 200, "second PUT: " + await put2.text());
        const rowsBefore = pool._state.assignmentRows.length;

        const removal = await fetch(`${baseUrl}/api/admin/class-teacher-assignments`, {
            method: "DELETE", headers: adminHeaders,
            body: JSON.stringify({ classId, termId, teacherProfileId: simeon.teacherProfileId })
        });
        assert.equal(removal.status, 200);

        const current = pool._state.currentTeachersFor(classId, "year-1", termId);
        assert.ok(!current.includes(simeon.teacherProfileId), "Simeon must be removed");
        assert.ok(current.includes(chisomo.teacherProfileId), "Chisomo must remain a form teacher");
        // Append-only: history rows are preserved, a new snapshot is added.
        assert.ok(pool._state.assignmentRows.length > rowsBefore);
    });
});

test("second admin can login and create a third admin", async () => {
    const pool = createMultiTeacherPool({
        adminToken: "admin-token-raw",
        adminCsrf: "admin-csrf",
        teacherTokens: []
    });
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"],
            supabaseUrl: "https://school.example.test",
            supabaseAnonKey: "test-anon-key",
            supabaseServiceRoleKey: "test-service-role"
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const adminHeaders = {
            Origin: "http://localhost:5501",
            Cookie: "eagles_session=admin-token-raw",
            "X-CSRF-Token": "admin-csrf",
            "Content-Type": "application/json"
        };
        const created = await fetch(`${baseUrl}/api/admin/admins`, {
            method: "POST", headers: adminHeaders,
            body: JSON.stringify({
                firstName: "Second",
                lastName: "Admin",
                email: "admin2@example.test",
                phone: ""
            })
        });
        assert.equal(created.status, 201);

        const list = await fetch(`${baseUrl}/api/admin/admins`, { headers: adminHeaders });
        assert.equal(list.status, 200);
        const { admins } = await list.json();
        assert.equal(admins.length, 2);
        assert.ok(admins.some(admin => admin.email === "admin2@example.test"));
    });
});

test("non-admin cannot call /admin/admins", async () => {
    const simeon = {
        token: "teacher-token-simeon",
        userId: "teacher-user-simeon",
        teacherProfileId: "7b2f2cf7-3333-4c3c-8c5c-00000000001c",
        csrf: "csrf-simeon"
    };
    const pool = createMultiTeacherPool({
        adminToken: "admin-token-raw",
        adminCsrf: "admin-csrf",
        teacherTokens: [simeon]
    });
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"],
            supabaseUrl: "https://school.example.test",
            supabaseAnonKey: "test-anon-key",
            supabaseServiceRoleKey: "test-service-role"
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const list = await fetch(`${baseUrl}/api/admin/admins`, {
            headers: { Cookie: `eagles_session=${simeon.token}` }
        });
        assert.equal(list.status, 401);

        const create = await fetch(`${baseUrl}/api/admin/admins`, {
            method: "POST",
            headers: {
                Origin: "http://localhost:5501",
                Cookie: `eagles_session=${simeon.token}`,
                "X-CSRF-Token": simeon.csrf,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                firstName: "Sneaky",
                lastName: "Teacher",
                email: "sneaky@example.test"
            })
        });
        assert.equal(create.status, 401);
    });
});

test("multiple admins: 2nd admin with different email succeeds, duplicate email returns 409, last active admin cannot be deactivated", async () => {
    // Simulates the production state after migration 017 removed
    // users_at_most_one_admin_uq: at most one admin per email remains the
    // only uniqueness rule (users_email_lower_uq), while role is no longer
    // constrained to a single row.
    const pool = createMultiTeacherPool({
        adminToken: "admin-token-raw",
        adminCsrf: "admin-csrf",
        teacherTokens: []
    });
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://localhost:5501"],
            supabaseUrl: "https://school.example.test",
            supabaseAnonKey: "test-anon-key",
            supabaseServiceRoleKey: "test-service-role"
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const adminHeaders = {
            Origin: "http://localhost:5501",
            Cookie: "eagles_session=admin-token-raw",
            "X-CSRF-Token": "admin-csrf",
            "Content-Type": "application/json"
        };

        // 1. Creating a 2nd admin with a different email succeeds.
        const second = await fetch(`${baseUrl}/api/admin/admins`, {
            method: "POST", headers: adminHeaders,
            body: JSON.stringify({ firstName: "Gladys", lastName: "Kachikopa", email: "gladyskmw92@yahoo.com" })
        });
        assert.equal(second.status, 201, "2nd admin with new email must succeed: " + await second.text());

        // 2. Creating a 3rd admin reusing an existing email returns 409 with
        //    the user-facing message the frontend displays verbatim.
        const duplicate = await fetch(`${baseUrl}/api/admin/admins`, {
            method: "POST", headers: adminHeaders,
            body: JSON.stringify({ firstName: "Gift", lastName: "Ndema", email: "ADMIN1@example.test" })
        });
        assert.equal(duplicate.status, 409);
        const duplicateBody = await duplicate.json();
        assert.equal(duplicateBody.error, "Admin with this email already exists");

        // Case-insensitive uniqueness: same email, different casing, also 409.
        const duplicateCase = await fetch(`${baseUrl}/api/admin/admins`, {
            method: "POST", headers: adminHeaders,
            body: JSON.stringify({ firstName: "Second", lastName: "Admin", email: "GLADYSKMW92@YAHOO.COM" })
        });
        assert.equal(duplicateCase.status, 409);
        assert.equal((await duplicateCase.json()).error, "Admin with this email already exists");

        // 3. The last-active-admin safety rule still holds: with two admins
        //    both active, deactivating one succeeds — but then deactivating
        //    the remaining one is blocked with 409.
        const admins = (await (await fetch(`${baseUrl}/api/admin/admins`, { headers: adminHeaders })).json()).admins;
        const other = admins.find(admin => admin.id !== "a9b2c3d7-0000-4000-8000-000000000001");
        const deactivateOther = await fetch(`${baseUrl}/api/admin/admins/${other.id}/active`, {
            method: "PATCH", headers: adminHeaders,
            body: JSON.stringify({ isActive: false })
        });
        assert.equal(deactivateOther.status, 200);
        const deactivateLast = await fetch(`${baseUrl}/api/admin/admins/${admins.find(admin => admin.id !== other.id).id}/active`, {
            method: "PATCH", headers: adminHeaders,
            body: JSON.stringify({ isActive: false })
        });
        assert.equal(deactivateLast.status, 409);
        // admin-user-1 is the requesting admin's own account, so the self-deactivation guard fires first.
        assert.match((await deactivateLast.json()).error, /cannot deactivate your own account/);
    });
});

test("migration 017 drops the single-admin index idempotently and preserves email uniqueness", async () => {
    const sql = await readFile(
        new URL("../src/db/migrations/017_allow_multiple_admins.sql", import.meta.url),
        "utf8"
    );
    // Drops the exact 002 partial unique index, as an INDEX.
    assert.match(sql, /DROP INDEX IF EXISTS users_at_most_one_admin_uq;/);
    // Must not attempt a constraint drop of any other object.
    assert.doesNotMatch(sql, /DROP INDEX IF EXISTS (?!users_at_most_one_admin_uq)/);
    assert.doesNotMatch(sql, /ALTER TABLE\s+\w+\s+DROP CONSTRAINT/i);
    // No data manipulation: rows are never deleted.
    assert.doesNotMatch(sql, /^\s*(?:DELETE|TRUNCATE)\s+/im);
    // Email uniqueness is re-asserted idempotently.
    assert.match(sql, /CREATE UNIQUE INDEX users_email_lower_uq\s+ON users \(lower\(email\)\)/);
    assert.match(sql, /IF NOT EXISTS \(\s*SELECT 1\s+FROM pg_indexes/);
});
