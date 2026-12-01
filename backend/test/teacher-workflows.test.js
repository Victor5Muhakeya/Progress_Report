import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { hashOpaqueToken } from "../src/auth/session.js";
import { createSupabaseAuthClient, SupabaseAuthError } from "../src/auth/supabase-auth.js";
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
    const subjectIds = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333"
    ];
    let assignedSubjectIds = [];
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
                status: "active"
            })
            });
            assert.equal(response.status, 201);
            const result = await response.json();
            assert.equal(result.message, "Teacher created and invite email sent.");
            assert.equal(result.emailSent, true);
            assert.equal(result.teacher.id, teacherId);

            const updatedSubjects = await nativeFetch(`${baseUrl}/api/admin/teachers/${teacherId}/subjects`, {
                method: "PUT",
                headers: {
                    Origin: "http://localhost:5501",
                    Cookie: `eagles_session=${rawAdminToken}`,
                    "X-CSRF-Token": csrfToken,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ subjectIds: subjectIds.slice(0, 2) })
            });
            assert.equal(updatedSubjects.status, 200);
            assert.deepEqual((await updatedSubjects.json()).subjects.map(subject => subject.id), subjectIds.slice(0, 2));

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
    assert.equal(providerRequests.length, 3);
    assert.equal(providerRequests[0].url, "https://school.example.test/auth/v1/invite?redirect_to=http%3A%2F%2Flocalhost%3A5501%2Flogin.html");
    assert.equal(providerRequests[0].options.headers.Authorization, "Bearer test-service-role");
    assert.deepEqual(JSON.parse(providerRequests[0].options.body), { email: "ruth@example.test" });
    assert.equal(providerRequests[1].url, providerRequests[0].url);
    assert.equal(providerRequests[2].url, "https://school.example.test/auth/v1/otp");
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

test("teacher result writes reject subjects outside the teacher's active-period assignment", async () => {
    const rawTeacherToken = "test-teacher-session-token";
    const csrfToken = "test-teacher-csrf-token";
    const assignedSubjectId = "11111111-1111-4111-8111-111111111111";
    const unassignedSubjectId = "22222222-2222-4222-8222-222222222222";
    const resultWrites = [];
    const nativeFetch = globalThis.fetch;
    const pool = {
        async query(sql) {
            const query = sql.replace(/\s+/g, " ").trim();
            if (query.includes("FROM teacher_auth_sessions AS sessions")) {
                return { rows: [{
                    id: "teacher-session-id",
                    teacher_profile_id: "teacher-profile-id",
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
            if (query.includes("UPDATE teacher_auth_sessions SET last_used_at")) {
                return { rows: [{ id: "teacher-session-id" }] };
            }
            throw new Error(`Unexpected teacher query: ${query}`);
        },
        async connect() {
            return {
                async query(sql, parameters = []) {
                    const query = sql.replace(/\s+/g, " ").trim();
                    if (query.startsWith("SELECT years.id AS academic_year_id")) {
                        return { rows: [{ academic_year_id: "year-id", term_id: "term-id" }] };
                    }
                    if (query.includes("SELECT enrollment.class_id")) {
                        return { rows: [{ class_id: "class-id" }] };
                    }
                    if (query.includes("FROM teacher_subject_assignments")) {
                        return {
                            rows: parameters[1].includes(assignedSubjectId)
                                ? [{ subject_id: assignedSubjectId }]
                                : []
                        };
                    }
                    if (query.includes("INSERT INTO teacher_subject_results")) {
                        resultWrites.push(parameters);
                        return { rows: [{
                            id: "result-id",
                            subjectId: parameters[2],
                            mark: parameters[5],
                            position: parameters[6],
                            remark: parameters[7]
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
            Cookie: `eagles_teacher_session=${rawTeacherToken}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json"
        };
        const allowed = await nativeFetch(`${baseUrl}/api/teacher/students/33333333-3333-4333-8333-333333333333/results`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ results: [{ subjectId: assignedSubjectId, mark: 78 }] })
        });
        assert.equal(allowed.status, 200);

        const denied = await nativeFetch(`${baseUrl}/api/teacher/students/33333333-3333-4333-8333-333333333333/results`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ results: [{ subjectId: unassignedSubjectId, mark: 78 }] })
        });
        assert.equal(denied.status, 403);
        assert.match((await denied.json()).error, /not assigned/);
    });

    assert.equal(resultWrites.length, 1);
    assert.equal(resultWrites[0][0], "teacher-profile-id");
    assert.equal(resultWrites[0][2], assignedSubjectId);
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

test("student guardian migration is additive and supports live student forms", async () => {
    const migration = await readFile(
        new URL("../src/db/migrations/009_student_guardian_details.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /ALTER TABLE students/);
    assert.match(migration, /ADD COLUMN guardian_name text/);
    assert.match(migration, /ADD COLUMN guardian_phone text/);
    assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE|DELETE)\s+(?:TABLE|FROM)\b/i);
});

test("teacher pages no longer use demonstration datasets or browser report storage", async () => {
    const [dashboard, report] = await Promise.all([
        readFile(new URL("../../js/teacher-dashboard.js", import.meta.url), "utf8"),
        readFile(new URL("../../js/report.js", import.meta.url), "utf8")
    ]);
    assert.doesNotMatch(dashboard, /DEMO_TEACHER_DATA|2025.?2026/);
    assert.doesNotMatch(report, /localStorage|DEMO|defaults\s*=/i);
});

test("admin and performance pages use live APIs without demo persistence", async () => {
    const [dashboard, analysis, html, analysisHtml] = await Promise.all([
        readFile(new URL("../../js/admin-dashboard.js", import.meta.url), "utf8"),
        readFile(new URL("../../js/analysis.js", import.meta.url), "utf8"),
        readFile(new URL("../../admin-dashboard.html", import.meta.url), "utf8"),
        readFile(new URL("../../analysis.html", import.meta.url), "utf8")
    ]);
    assert.match(dashboard, /window\.EaglesAuth\.(students|classes|adminClasses|subjects|dashboardStats)/);
    assert.match(analysis, /window\.EaglesPerformance\.load/);
    assert.match(dashboard, /type="checkbox" name="subjectIds"/);
    assert.match(dashboard, /selectedTeacherSubjectIds/);
    assert.doesNotMatch(dashboard, /name="subjectIds" multiple/);
    assert.match(html, /js\/performance-client\.js/);
    assert.match(analysisHtml, /name="eagles-api-base"/);
    assert.match(analysisHtml, /js\/performance-client\.js/);
    assert.doesNotMatch(dashboard, /AdminData|localStorage|DEMO|demo records/i);
    assert.doesNotMatch(analysis, /localStorage|sessionStorage|DEMO|sample data/i);
    assert.doesNotMatch(html, /admin-data\.js|DEMO RECORDS|Reset demo data/);
});
