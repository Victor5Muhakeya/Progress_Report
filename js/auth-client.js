(() => {
    "use strict";

    const CSRF_STORAGE_KEY = "eagles-admin-csrf-v1";
    const TEACHER_CSRF_STORAGE_KEY = "eagles-teacher-csrf-v1";
    const apiBaseMeta = document.querySelector("meta[name='eagles-api-base']");
    const configuredBase = apiBaseMeta?.content.trim();
    let apiBase;
    let apiBaseError;

    if (configuredBase) {
        try {
            const parsedBase = new URL(configuredBase);
            if (!["http:", "https:"].includes(parsedBase.protocol) ||
                !parsedBase.hostname ||
                parsedBase.username ||
                parsedBase.password ||
                parsedBase.search ||
                parsedBase.hash ||
                !["", "/", "/api"].includes(parsedBase.pathname)) {
                throw new Error();
            }
            apiBase = `${parsedBase.origin}${parsedBase.pathname === "/api" ? "/api" : ""}`;
        } catch {
            apiBaseError = new Error("API configuration is invalid. Set the eagles-api-base meta tag to the backend HTTP/HTTPS origin.");
        }
    } else if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname)) {
        const apiHostname = window.location.hostname === "::1"
            ? "[::1]"
            : window.location.hostname;
        apiBase = `http://${apiHostname}:3000`;
    } else {
        apiBaseError = new Error("API configuration is missing. Set the eagles-api-base meta tag to the backend HTTP/HTTPS origin.");
    }

    function apiUrl(path) {
        if (apiBaseError) throw apiBaseError;
        const prefix = apiBase.endsWith("/api") ? apiBase : `${apiBase}/api`;
        return `${prefix}${path}`;
    }

    async function request(path, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set("Cache-Control", "no-cache");
        if (options.body) headers.set("Content-Type", "application/json");
        if (["POST", "PUT", "PATCH", "DELETE"].includes((options.method || "GET").toUpperCase())) {
            const csrfKey = path.startsWith("/auth/teacher/") || path.startsWith("/teacher/")
                ? TEACHER_CSRF_STORAGE_KEY
                : CSRF_STORAGE_KEY;
            const csrfToken = sessionStorage.getItem(csrfKey);
            if (csrfToken) headers.set("X-CSRF-Token", csrfToken);
        }

        const response = await fetch(apiUrl(path), {
            ...options,
            cache: "no-store",
            headers,
            credentials: "include"
        });
        const contentType = response.headers.get("content-type") || "";
        const body = contentType.includes("application/json")
            ? await response.json()
            : null;
        return { response, body };
    }

    window.EaglesAuth = Object.freeze({
        async login(email, password) {
            const { response, body } = await request("/auth/login", {
                method: "POST",
                body: JSON.stringify({ email, password })
            });
            if (!response.ok) {
                throw new Error(body?.error || "Login could not be completed.");
            }
            if (body?.csrfToken) {
                sessionStorage.setItem(CSRF_STORAGE_KEY, body.csrfToken);
            }
            return body;
        },
        async teacherLogin(email, password) {
            const { response, body } = await request("/auth/teacher-login", {
                method: "POST",
                body: JSON.stringify({ email, password })
            });
            if (!response.ok) throw new Error(body?.error || "Login could not be completed.");
            if (body?.csrfToken) sessionStorage.setItem(TEACHER_CSRF_STORAGE_KEY, body.csrfToken);
            return body;
        },
        async teacherSetup(accessToken) {
            const { response, body } = await request("/auth/teacher-setup", {
                headers: { Authorization: `Bearer ${accessToken}` }
            });
            console.info("Teacher setup verification response.", {
                status: response.status,
                ok: response.ok,
                responseFields: body && typeof body === "object" ? Object.keys(body) : []
            });
            if (!response.ok) throw new Error(body?.error || "Teacher setup could not be verified.");
            return body;
        },
        async teacherVerifyInvite(tokenHash) {
            const { response, body } = await request("/auth/teacher-verify-invite", {
                method: "POST",
                body: JSON.stringify({ tokenHash })
            });
            console.info("Teacher invite verification response.", {
                status: response.status,
                ok: response.ok,
                responseFields: body && typeof body === "object" ? Object.keys(body) : []
            });
            if (!response.ok) throw new Error(body?.error || "Teacher setup could not be verified.");
            return body;
        },
        async teacherSetPassword(accessToken, newPassword) {
            const { response, body } = await request("/auth/teacher-set-password", {
                method: "POST",
                headers: { Authorization: `Bearer ${accessToken}` },
                body: JSON.stringify({ newPassword })
            });
            if (!response.ok) throw new Error(body?.error || "Teacher password could not be saved.");
            // A newly created administrator uses the same endpoint as teachers,
            // but their session belongs to the admin CSRF scope.
            if (body?.csrfToken) {
                sessionStorage.setItem(
                    body?.user?.role === "admin" ? CSRF_STORAGE_KEY : TEACHER_CSRF_STORAGE_KEY,
                    body.csrfToken
                );
            }
            return body;
        },
        async me() {
            const { response, body } = await request("/auth/me");
            return { response, body };
        },
        async dashboardStats() {
            const { response, body } = await request("/admin/dashboard/stats");
            if (!response.ok) {
                throw new Error(body?.error || "Dashboard statistics could not be loaded.");
            }
            return body.stats;
        },
        async adminReports(filters = {}) {
            const query = new URLSearchParams();
            Object.entries(filters).forEach(([key, value]) => {
                if (value) query.set(key, value);
            });
            const queryString = query.toString();
            const suffix = queryString ? `?${queryString}` : "";
            const { response, body } = await request(`/admin/reports${suffix}`);
            if (!response.ok) throw new Error(body?.error || "Reports could not be loaded.");
            return body;
        },
        async assignClassTeacher(assignment) {
            const { response, body } = await request("/admin/class-teacher-assignments", {
                method: "PUT",
                body: JSON.stringify(assignment)
            });
            if (!response.ok) {
                throw new Error(body?.error || "Class teacher could not be assigned.");
            }
            return body.assignment;
        },
        async removeClassTeacher(assignment) {
            const { response, body } = await request("/admin/class-teacher-assignments", {
                method: "DELETE",
                body: JSON.stringify(assignment)
            });
            if (!response.ok) {
                throw new Error(body?.error || "Form teacher could not be removed.");
            }
            return body.removal;
        },
        async savePrincipalRemark(remark) {
            const { response, body } = await request(
                `/admin/reports/${encodeURIComponent(remark.studentId)}/${encodeURIComponent(remark.classId)}/principal-remarks`,
                {
                    method: "PUT",
                    body: JSON.stringify({
                        termId: remark.termId,
                        remark: remark.remark
                    })
                }
            );
            if (!response.ok) {
                throw new Error(body?.error || "Principal remark could not be saved.");
            }
            return body.remark;
        },
        async saveClassTeacherRemarkAsAdmin(remark) {
            const { response, body } = await request(
                `/admin/reports/${encodeURIComponent(remark.studentId)}/${encodeURIComponent(remark.classId)}/class-teacher-remarks`,
                {
                    method: "PUT",
                    body: JSON.stringify({
                        termId: remark.termId,
                        remark: remark.remark
                    })
                }
            );
            if (!response.ok) {
                throw new Error(body?.error ||
                    "Class teacher remark could not be saved.");
            }
            return body.remark;
        },
        async downloadAdminReports(payload) {
            const { response, body } = await request("/admin/reports/download", {
                method: "POST",
                body: JSON.stringify(payload)
            });
            if (!response.ok) {
                throw new Error(body?.error || "Reports could not be downloaded.");
            }
            return response;
        },
        async academicYears() {
            const { response, body } = await request("/admin/academic-years");
            if (!response.ok) {
                throw new Error(body?.error || "Academic years could not be loaded.");
            }
            return body.academicYears;
        },
        async teachers() {
            const { response, body } = await request("/admin/teachers");
            if (!response.ok) throw new Error(body?.error || "Teachers could not be loaded.");
            return body.teachers;
        },
        async admins() {
            const { response, body } = await request("/admin/admins");
            if (!response.ok) throw new Error(body?.error || "Administrators could not be loaded.");
            return body.admins;
        },
        async createAdmin(admin) {
            const { response, body } = await request("/admin/admins", {
                method: "POST",
                body: JSON.stringify(admin)
            });
            if (!response.ok) throw new Error(body?.error || "Administrator could not be created.");
            return body;
        },
        async resendAdminInvite(id) {
            const { response, body } = await request(`/admin/admins/${encodeURIComponent(id)}/resend-invite`, {
                method: "POST"
            });
            if (!response.ok) throw new Error(body?.error || "Invite email could not be sent.");
            return body;
        },
        async setAdminActive(id, isActive) {
            const { response, body } = await request(`/admin/admins/${encodeURIComponent(id)}/active`, {
                method: "PATCH",
                body: JSON.stringify({ isActive })
            });
            if (!response.ok) throw new Error(body?.error || "Administrator status could not be updated.");
            return body.admin;
        },
        async deleteTeacher(id) {
            const { response, body } = await request(`/admin/teachers/${encodeURIComponent(id)}`, {
                method: "DELETE"
            });
            if (!response.ok) throw new Error(body?.error || "Teacher could not be deleted.");
            return body;
        },
        async setTeacherActive(id, isActive) {
            const { response, body } = await request(`/admin/teachers/${encodeURIComponent(id)}/active`, {
                method: "PATCH",
                body: JSON.stringify({ isActive })
            });
            if (!response.ok) throw new Error(body?.error || "Teacher status could not be updated.");
            return body.teacher;
        },
        async students() {
            const { response, body } = await request("/admin/students");
            if (!response.ok) throw new Error(body?.error || "Students could not be loaded.");
            return body.students;
        },
        async deleteStudent(id) {
            const { response, body } = await request(`/admin/students/${encodeURIComponent(id)}`, {
                method: "DELETE"
            });
            if (!response.ok) throw new Error(body?.error || "Student could not be deleted.");
            return body;
        },
        async archiveStudent(id) {
            const { response, body } = await request(`/admin/students/${encodeURIComponent(id)}/archive`, {
                method: "POST",
                body: JSON.stringify({})
            });
            if (!response.ok) throw new Error(body?.error || "Student could not be archived.");
            return body.student;
        },
        async classes() {
            const { response, body } = await request("/admin/classes");
            if (!response.ok) throw new Error(body?.error || "Classes could not be loaded.");
            return body.classes;
        },
        async adminClasses() {
            const { response, body } = await request("/admin/classes?includeInactive=true");
            if (!response.ok) throw new Error(body?.error || "Classes could not be loaded.");
            return body.classes;
        },
        async createClass(classRecord) {
            const { response, body } = await request("/admin/classes", {
                method: "POST",
                body: JSON.stringify(classRecord)
            });
            if (!response.ok) throw new Error(body?.error || "Class could not be created.");
            return body.class;
        },
        async updateClass(id, classRecord) {
            const { response, body } = await request(`/admin/classes/${encodeURIComponent(id)}`, {
                method: "PUT",
                body: JSON.stringify(classRecord)
            });
            if (!response.ok) throw new Error(body?.error || "Class could not be updated.");
            return body.class;
        },
        async deleteClass(id) {
            const { response, body } = await request(`/admin/classes/${encodeURIComponent(id)}`, {
                method: "DELETE"
            });
            if (!response.ok) throw new Error(body?.error || "Class could not be archived.");
            return body.class;
        },
        async createStudent(student) {
            const { response, body } = await request("/admin/students", {
                method: "POST",
                body: JSON.stringify(student)
            });
            if (!response.ok) throw new Error(body?.error || "Student could not be created.");
            return body.student;
        },
        async updateStudent(id, student) {
            const { response, body } = await request(`/admin/students/${encodeURIComponent(id)}`, {
                method: "PUT",
                body: JSON.stringify(student)
            });
            if (!response.ok) throw new Error(body?.error || "Student could not be updated.");
            return body.student;
        },
        async subjects() {
            const { response, body } = await request("/admin/subjects");
            if (!response.ok) throw new Error(body?.error || "Subjects could not be loaded.");
            if (!Array.isArray(body?.subjects)) {
                console.error("Unexpected active subjects API response:", body);
                throw new Error("Subjects could not be loaded because the API response was invalid.");
            }
            if (body.subjects.length === 0) {
                console.info("Active subjects API response:", body);
            }
            return body.subjects;
        },
        async adminSubjects() {
            const { response, body } = await request("/admin/subjects?includeInactive=true");
            if (!response.ok) throw new Error(body?.error || "Subjects could not be loaded.");
            if (!Array.isArray(body?.subjects)) {
                console.error("Unexpected subject catalogue API response:", body);
                throw new Error("Subjects could not be loaded because the API response was invalid.");
            }
            return body.subjects;
        },
        async subjectDeletionImpact(id) {
            const { response, body } = await request(
                `/admin/subjects/${encodeURIComponent(id)}/deletion-impact`
            );
            if (!response.ok) throw new Error(body?.error || "Subject deletion details could not be loaded.");
            const countKeys = [
                "studentSubjectMarks",
                "teacherSubjectResults",
                "teacherSubjectAssignments",
                "subjectFormOfferings",
                "studentTermReportSummaries"
            ];
            if (body?.subject?.id !== id || !body.subject.name ||
                !countKeys.every(key => Number.isSafeInteger(body.counts?.[key]) &&
                    body.counts[key] >= 0)) {
                console.error("Unexpected subject deletion-impact API response:", body);
                throw new Error("Subject deletion details could not be loaded because the API response was invalid.");
            }
            return body;
        },
        async deleteSubject(id) {
            const { response, body } = await request(`/admin/subjects/${encodeURIComponent(id)}`, {
                method: "DELETE"
            });
            if (!response.ok) throw new Error(body?.error || "Subject could not be deleted.");
            if (body?.subject?.id !== id || !body.subject.name ||
                !body.deletedAt || !body.deletedCounts ||
                !Object.values(body.deletedCounts).every(count =>
                    Number.isSafeInteger(count) && count >= 0)) {
                console.error("Unexpected subject deletion API response:", body);
                throw new Error("Subject could not be deleted because the API response was invalid.");
            }
            return body;
        },
        async createSubject(subject) {
            const { response, body } = await request("/admin/subjects", {
                method: "POST",
                body: JSON.stringify(subject)
            });
            if (!response.ok) throw new Error(body?.error || "Subject could not be created.");
            return body.subject;
        },
        async createTeacher(teacher) {
            const { response, body } = await request("/admin/teachers", {
                method: "POST",
                body: JSON.stringify(teacher)
            });
            if (!response.ok) throw new Error(body?.error || "Teacher could not be created.");
            return body;
        },
        async updateTeacherSubjects(id, subjectIds, newPassword, classId) {
            const update = { subjectIds };
            if (classId !== undefined) update.classId = classId;
            if (newPassword) update.newPassword = newPassword;
            const { response, body } = await request(`/admin/teachers/${encodeURIComponent(id)}/subjects`, {
                method: "PUT",
                body: JSON.stringify(update)
            });
            if (!response.ok) {
                const validationDetails = Object.entries(body?.details || {}).flatMap(
                    ([target, details]) => [
                        ...Object.entries(details?.fieldErrors || {}).flatMap(
                            ([field, messages]) =>
                                (Array.isArray(messages) ? messages : [])
                                    .map(message => `${target}.${field}: ${message}`)
                        ),
                        ...(Array.isArray(details?.formErrors)
                            ? details.formErrors.map(message => `${target}: ${message}`)
                            : [])
                    ]
                );
                const message = validationDetails.length
                    ? `${body?.error || "Invalid request"}: ${validationDetails.join("; ")}`
                    : body?.error || "Teacher subjects could not be updated.";
                throw new Error(message);
            }
            return body.subjects;
        },
        async resendTeacherInvite(id) {
            const { response, body } = await request(`/admin/teachers/${encodeURIComponent(id)}/resend-invite`, {
                method: "POST",
                body: JSON.stringify({})
            });
            if (!response.ok) throw new Error(body?.error || "Teacher invite could not be resent.");
            return body;
        },
        async terms(academicYearId) {
            const query = academicYearId
                ? `?academicYearId=${encodeURIComponent(academicYearId)}`
                : "";
            const { response, body } = await request(`/admin/terms${query}`);
            if (!response.ok) {
                throw new Error(body?.error || "Terms could not be loaded.");
            }
            return body.terms;
        },
        async createAcademicYear(year) {
            const { response, body } = await request("/admin/academic-years", {
                method: "POST",
                body: JSON.stringify(year)
            });
            if (!response.ok) {
                throw new Error(body?.error || "Academic year could not be created.");
            }
            return body.academicYear;
        },
        async setAcademicYearActive(id, isActive) {
            const { response, body } = await request(`/admin/academic-years/${encodeURIComponent(id)}/active`, {
                method: "PATCH",
                body: JSON.stringify({ isActive })
            });
            if (!response.ok) {
                throw new Error(body?.error || "Academic year status could not be updated.");
            }
            return body.academicYear;
        },
        async createTerm(term) {
            const { response, body } = await request("/admin/terms", {
                method: "POST",
                body: JSON.stringify(term)
            });
            if (!response.ok) {
                throw new Error(body?.error || "Term could not be created.");
            }
            return body.term;
        },
        async setTermActive(id, isActive) {
            const { response, body } = await request(`/admin/terms/${encodeURIComponent(id)}/active`, {
                method: "PATCH",
                body: JSON.stringify({ isActive })
            });
            if (!response.ok) {
                throw new Error(body?.error || "Term status could not be updated.");
            }
            return body.term;
        },
        async logout() {
            const { response, body } = await request("/auth/logout", { method: "POST" });
            sessionStorage.removeItem(CSRF_STORAGE_KEY);
            if (!response.ok) throw new Error(body?.error || "Logout could not be completed.");
            return body;
        },
        async sendTeacherOtp(email) {
            const { response, body } = await request("/auth/teacher/send-otp", {
                method: "POST",
                body: JSON.stringify({ email })
            });
            if (!response.ok) throw new Error(body?.error || "One-time password could not be sent.");
            return body;
        },
        async verifyTeacherOtp(email, token) {
            const { response, body } = await request("/auth/teacher/verify-otp", {
                method: "POST",
                body: JSON.stringify({ email, token })
            });
            if (!response.ok) throw new Error(body?.error || "Teacher sign-in could not be completed.");
            if (body?.csrfToken) sessionStorage.setItem(TEACHER_CSRF_STORAGE_KEY, body.csrfToken);
            return body;
        },
        async teacherMe() {
            const { response, body } = await request("/teacher/me");
            return { response, body };
        },
        async teacherSubjects() {
            const { response, body } = await request("/teacher/my-subjects");
            if (!response.ok) throw new Error(body?.error || "Assigned subjects could not be loaded.");
            return body.subjects;
        },
        async teacherClasses() {
            const { response, body } = await request("/teacher/my-classes");
            if (!response.ok) throw new Error(body?.error || "Assigned classes could not be loaded.");
            return body.classes;
        },
        async teacherStudents() {
            const { response, body } = await request("/teacher/students");
            if (!response.ok) throw new Error(body?.error || "Students could not be loaded.");
            return body.students;
        },
        async teacherProgress() {
            const { response, body } = await request("/teacher/progress");
            if (!response.ok) throw new Error(body?.error || "Submission progress could not be loaded.");
            return body.progress;
        },
        async teacherResultEntry(filters = {}) {
            const query = new URLSearchParams();
            Object.entries(filters).forEach(([key, value]) => {
                if (value) query.set(key, value);
            });
            const queryString = query.toString();
            const suffix = queryString ? `?${queryString}` : "";
            const { response, body } = await request(`/teacher/result-entry${suffix}`);
            if (!response.ok) throw new Error(body?.error || "Result entry could not be loaded.");
            return body;
        },
        async teacherClassResults(filters = {}) {
            const query = new URLSearchParams();
            Object.entries(filters).forEach(([key, value]) => {
                if (value) query.set(key, value);
            });
            const queryString = query.toString();
            const suffix = queryString ? `?${queryString}` : "";
            const { response, body } = await request(`/teacher/result-entry${suffix}`);
            if (!response.ok) throw new Error(body?.error || "Class results could not be loaded.");
            return body;
        },
        async teacherReports(filters = {}) {
            const query = new URLSearchParams(filters);
            const { response, body } = await request(`/teacher/reports?${query}`);
            if (!response.ok) {
                throw new Error(body?.error || "Progress reports could not be loaded.");
            }
            return body.reports;
        },
        async saveTeacherClassResults(results) {
            const { response, body } = await request("/teacher/results", {
                method: "PUT",
                body: JSON.stringify(results)
            });
            if (!response.ok) throw new Error(body?.error || "Class results could not be saved.");
            return body.results;
        },
        async saveTeacherClassTeacherRemark(remark) {
            const { response, body } = await request(
                `/teacher/class-teacher-remarks/${encodeURIComponent(remark.studentId)}`,
                {
                    method: "PUT",
                    body: JSON.stringify({
                        classId: remark.classId,
                        termId: remark.termId,
                        remark: remark.remark
                    })
                }
            );
            if (!response.ok) {
                throw new Error(body?.error || "Class teacher remark could not be saved.");
            }
            return body.remark;
        },
        async teacherLogout() {
            const { response, body } = await request("/auth/teacher/logout", {
                method: "POST",
                body: JSON.stringify({})
            });
            sessionStorage.removeItem(TEACHER_CSRF_STORAGE_KEY);
            if (!response.ok) throw new Error(body?.error || "Teacher logout could not be completed.");
            return body;
        },
        clear() {
            sessionStorage.removeItem(CSRF_STORAGE_KEY);
        },
        clearTeacher() {
            sessionStorage.removeItem(TEACHER_CSRF_STORAGE_KEY);
        }
    });
})();
