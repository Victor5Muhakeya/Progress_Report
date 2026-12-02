(() => {
    "use strict";

    const views = {
        overview: "Overview",
        profile: "My Profile",
        classes: "My Classes",
        subjects: "My Subjects",
        students: "My Students",
        results: "My Results",
        logout: "Logout"
    };
    const sidebar = document.getElementById("sidebar");
    const navigation = document.getElementById("navigation");
    const menuButton = document.getElementById("menuButton");
    const sidebarScrim = document.getElementById("sidebarScrim");
    const content = document.getElementById("content");
    const viewCrumb = document.getElementById("viewCrumb");
    const viewAnnouncement = document.getElementById("viewAnnouncement");
    const data = { teacher: null, academicYear: null, term: null, classes: [], subjects: [], students: [] };
    const resultEntry = {
        terms: [],
        period: null,
        classes: [],
        classId: "",
        subjects: [],
        subjectId: "",
        students: [],
        loading: false,
        saving: false,
        error: ""
    };
    let activeView = "overview";
    let resultEntryRequest = 0;

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, character => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]);
    }

    function heading(title, description) {
        return `<div class="page-heading"><div><p class="eyebrow">Teacher workspace</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div></div>`;
    }

    function stat(label, number, note) {
        return `<article class="stat-card"><span class="stat-label">${escapeHtml(label)}</span><strong class="stat-number">${escapeHtml(number)}</strong><span class="stat-hint">${escapeHtml(note)}</span></article>`;
    }

    function classList() {
        if (!data.classes.length) return `<div class="empty-state">No classes are assigned for the active year and term.</div>`;
        return `<div class="class-list">${data.classes.map(item => `
            <div class="class-item">
                <div><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml([item.formNumber ? `Form ${item.formNumber}` : "", item.stream].filter(Boolean).join(" · ") || "Class")}</small></div>
                <span class="class-count">${escapeHtml(item.studentCount)} learners</span>
            </div>`).join("")}</div>`;
    }

    function subjectList() {
        if (!data.subjects.length) {
            return `<tr><td class="empty-state" colspan="4">No subjects are assigned for the active year and term.</td></tr>`;
        }
        const grouped = new Map();
        data.subjects.forEach(subject => {
            if (!grouped.has(subject.id)) grouped.set(subject.id, { name: subject.name, classes: new Set() });
            grouped.get(subject.id).classes.add(subject.className || "All enrolled classes");
        });
        return [...grouped.values()].map(subject => `
            <tr><td class="primary-cell">${escapeHtml(subject.name)}</td>
                <td>${escapeHtml([...subject.classes].join(", "))}</td>
                <td>${escapeHtml(data.academicYear?.label || "Not set")}</td>
                <td>${escapeHtml(data.term?.name || "Not set")}</td></tr>`).join("");
    }

    function renderOverview() {
        const uniqueSubjects = new Set(data.subjects.map(subject => subject.id)).size;
        return `
            <section class="welcome-panel" aria-labelledby="welcomeTitle">
                <div><p class="eyebrow">Your teaching workspace</p><h1 id="welcomeTitle">Welcome, ${escapeHtml(data.teacher.name)}</h1><p>${escapeHtml(data.teacher.email)} · ${escapeHtml(data.academicYear?.label || "no active academic year")} · ${escapeHtml(data.term?.name || "no active term")}.</p></div>
                <div class="welcome-staff">Staff ID <strong>${escapeHtml(data.teacher.staffId || "—")}</strong></div>
            </section>
            <section class="stats-grid" aria-label="Teaching overview">
                ${stat("Assigned classes", data.classes.length, "For the active year and term")}
                ${stat("Assigned subjects", uniqueSubjects, "Subjects assigned to you")}
                ${stat("My students", data.students.length, "In your assigned classes")}
            </section>
            <div class="dashboard-grid">
                <section class="panel"><div class="panel-heading"><div><h2>Your classes</h2><p>Assigned classes and current enrollment</p></div></div>${classList()}</section>
                <section class="panel"><div class="panel-heading"><div><h2>Your subjects</h2><p>Active assignments for the current year and term</p></div></div>
                    <div class="table-scroll"><table><thead><tr><th>Subject</th><th>Classes</th></tr></thead><tbody>${data.subjects.length
                        ? [...new Map(data.subjects.map(subject => [subject.id, subject])).values()].map(subject => `<tr><td class="primary-cell">${escapeHtml(subject.name)}</td><td>${escapeHtml([...new Set(data.subjects.filter(item => item.id === subject.id).map(item => item.className || "All enrolled classes"))].join(", "))}</td></tr>`).join("")
                        : '<tr><td class="empty-state" colspan="2">No subjects are assigned for the active year and term.</td></tr>'}</tbody></table></div>
                </section>
            </div>`;
    }

    function renderProfile() {
        return `${heading("My Profile", "Your teacher profile from the school database.")}
            <section class="panel" aria-label="Teacher profile"><div class="detail-list">
                <div class="detail-item"><span>Teacher name</span><strong>${escapeHtml(data.teacher.name || "—")}</strong></div>
                <div class="detail-item"><span>Staff ID</span><strong>${escapeHtml(data.teacher.staffId || "—")}</strong></div>
                <div class="detail-item"><span>Email</span><strong>${escapeHtml(data.teacher.email)}</strong></div>
                <div class="detail-item"><span>Phone number</span><strong>${escapeHtml(data.teacher.phone || "—")}</strong></div>
            </div></section>`;
    }

    function renderClasses() {
        return `${heading("My Classes", "Classes assigned to you for the active academic year and term.")}
            <section class="panel" aria-label="Assigned classes">${classList()}</section>`;
    }

    function renderStudents() {
        const rows = data.students.map(student => `<tr>
            <td class="primary-cell">${escapeHtml(student.fullName)}</td>
            <td>${escapeHtml(student.admissionNumber)}</td>
            <td>${escapeHtml(student.className)}</td>
        </tr>`).join("");
        return `${heading("My Students", `${data.students.length} students in your assigned classes.`)}
            <div class="table-card"><div class="table-scroll"><table>
                <caption class="sr-only">Students in your assigned classes</caption>
                <thead><tr><th>Student</th><th>Admission number</th><th>Class</th></tr></thead>
                <tbody>${rows || '<tr><td class="empty-state" colspan="3">No students are enrolled in your assigned classes.</td></tr>'}</tbody>
            </table></div></div>`;
    }

    function renderSubjects() {
        const rows = subjectList();
        return `${heading("My Subjects", "Only your active-period subject assignments are listed.")}
            <div class="table-card"><div class="table-scroll"><table>
                <caption class="sr-only">Your assigned subjects and classes</caption>
                <thead><tr><th>Subject</th><th>Assigned classes</th><th>Academic year</th><th>Term</th></tr></thead>
                <tbody>${rows}</tbody>
            </table></div></div>`;
    }

    function renderResults() {
        const terms = resultEntry.terms.map(term => `
            <option value="${escapeHtml(term.termId)}"
                ${resultEntry.period?.termId === term.termId ? "selected" : ""}>
                ${escapeHtml(`${term.termName} / ${term.academicYear}`)}${term.isOpen ? "" : " · Closed"}
            </option>`).join("");
        const classes = resultEntry.classes.map(item => `
            <option value="${escapeHtml(item.id)}" ${resultEntry.classId === item.id ? "selected" : ""}>
                ${escapeHtml(`${item.name}${item.stream ? ` · ${item.stream}` : ""}`)}
            </option>`).join("");
        const subjects = resultEntry.subjects.map(item => `
            <option value="${escapeHtml(item.id)}" ${resultEntry.subjectId === item.id ? "selected" : ""}>
                ${escapeHtml(item.name)}
            </option>`).join("");
        const rows = resultEntry.students.map(student => {
            const mark = student.mark === null || student.mark === undefined ? "" : student.mark;
            const autoRemark = mark === "" ? "" : student.autoRemark;
            const customRemark = student.remark || "";
            const remark = customRemark || autoRemark;
            return `<tr data-result-row data-student-id="${escapeHtml(student.id)}">
                <td class="primary-cell">${escapeHtml(student.fullName)}</td>
                <td>${escapeHtml(student.admissionNumber)}</td>
                <td><input class="form-control result-mark" data-result-mark type="number" min="0" max="100" step="any"
                    value="${escapeHtml(mark)}" aria-label="Mark for ${escapeHtml(student.fullName)}" required></td>
                <td><strong data-result-grade>${mark === "" ? "—" : escapeHtml(gradeFor(mark))}</strong></td>
                <td><strong data-result-position>${escapeHtml(student.position || "—")}</strong></td>
                <td><input class="form-control result-remark" data-result-remark
                    data-auto-remark="${escapeHtml(autoRemark)}"
                    data-auto-filled="${customRemark ? "false" : "true"}"
                    value="${escapeHtml(remark)}" maxlength="1000"
                    aria-label="Teacher's remark for ${escapeHtml(student.fullName)}"
                    placeholder="${escapeHtml(autoRemark || "Optional")}" ></td>
            </tr>`;
        }).join("");
        const canSave = resultEntry.period?.isOpen &&
            resultEntry.classId && resultEntry.subjectId && resultEntry.students.length > 0;
        return `${heading("My Results", "Enter marks for every student in a class and subject assigned to you.")}
            <section class="panel results-entry-panel">
                <div class="results-entry-filters">
                    <label>Term
                        <select class="form-control" data-result-term aria-label="Term">
                            <option value="">Select a term</option>${terms}
                        </select>
                    </label>
                    <label>Class
                        <select class="form-control" data-result-class aria-label="Class"
                            ${resultEntry.period ? "" : "disabled"}>
                            <option value="">Select a class</option>${classes}
                        </select>
                    </label>
                    <label>Subject
                        <select class="form-control" data-result-subject aria-label="Subject"
                            ${resultEntry.classId ? "" : "disabled"}>
                            <option value="">Select a subject</option>${subjects}
                        </select>
                    </label>
                </div>
                ${resultEntry.error ? `<p class="form-error" role="alert">${escapeHtml(resultEntry.error)}</p>` : ""}
                ${resultEntry.loading ? `<p class="form-help">Loading assigned classes and results…</p>` : ""}
                ${resultEntry.period && !resultEntry.period.isOpen
                    ? `<p class="form-help">This term is closed. Marks can only be saved to an open term.</p>` : ""}
                ${resultEntry.subjectId ? `<div class="table-scroll">
                    <table class="results-entry-table">
                        <thead><tr><th>Student</th><th>Admission no.</th><th>Mark</th><th>Grade</th><th>Position</th><th>Teacher's remark</th></tr></thead>
                        <tbody>${rows || `<tr><td class="empty-state" colspan="6">No active students are enrolled in this class.</td></tr>`}</tbody>
                    </table>
                </div>
                <div class="results-entry-actions">
                    <span class="form-help">Grades and positions are calculated automatically. The suggested remark follows the grading scale; you can replace it with a custom remark.</span>
                    <button class="button button-primary" type="button" data-save-class-results
                        ${canSave && !resultEntry.saving ? "" : "disabled"}>
                        ${resultEntry.saving ? "Saving…" : "Save class results"}
                    </button>
                </div>` : `<p class="form-help">Choose a term, class, and one of your assigned subjects to load the class list.</p>`}
            </section>`;
    }

    async function loadResultEntry(filters = {}) {
        const requestId = ++resultEntryRequest;
        resultEntry.loading = true;
        resultEntry.error = "";
        resultEntry.classId = filters.classId || "";
        resultEntry.subjectId = filters.subjectId || "";
        if (activeView === "results") content.innerHTML = renderResults();
        try {
            const payload = await window.EaglesAuth.teacherResultEntry(filters);
            if (requestId !== resultEntryRequest) return;
            resultEntry.terms = payload.terms || [];
            resultEntry.period = payload.period;
            resultEntry.classes = payload.classes || [];
            resultEntry.subjects = payload.subjects || [];
            resultEntry.students = payload.students || [];
        } catch (error) {
            if (requestId !== resultEntryRequest) return;
            resultEntry.error = error.message || "Results could not be loaded.";
        } finally {
            if (requestId === resultEntryRequest) {
                resultEntry.loading = false;
                if (activeView === "results") content.innerHTML = renderResults();
                updateResultPreviews();
            }
        }
    }

    function updateResultPreviews() {
        const rows = [...content.querySelectorAll("[data-result-row]")];
        const marked = rows.map(row => {
            const markInput = row.querySelector("[data-result-mark]");
            const value = markInput.value.trim();
            const mark = value === "" ? null : Number(value);
            return {
                row,
                mark: Number.isFinite(mark) && mark >= 0 && mark <= 100 ? mark : null
            };
        });
        const sortedMarks = marked
            .filter(item => item.mark !== null)
            .map(item => item.mark)
            .sort((first, second) => second - first);
        marked.forEach(({ row, mark }) => {
            const gradeElement = row.querySelector("[data-result-grade]");
            const positionElement = row.querySelector("[data-result-position]");
            const remarkInput = row.querySelector("[data-result-remark]");
            const autoRemark = mark === null ? "" : remarkForMark(mark);
            gradeElement.textContent = mark === null ? "—" : gradeFor(mark);
            positionElement.textContent = mark === null
                ? "—"
                : String(sortedMarks.indexOf(mark) + 1);
            if (remarkInput.dataset.autoFilled === "true" || !remarkInput.value.trim()) {
                remarkInput.value = autoRemark;
                remarkInput.dataset.autoFilled = "true";
            }
            remarkInput.dataset.autoRemark = autoRemark;
            remarkInput.placeholder = autoRemark || "Optional";
        });
    }

    function gradeFor(mark) {
        const score = Number(mark);
        if (!Number.isFinite(score) || score < 0 || score > 100) return "—";
        if (score >= 85) return "A";
        if (score >= 75) return "B";
        if (score >= 65) return "C";
        if (score >= 50) return "D";
        return "F";
    }

    function remarkForMark(mark) {
        return ({
            A: "Excellent",
            B: "Very Good",
            C: "Good",
            D: "Average",
            F: "F"
        })[gradeFor(mark)] || "";
    }

    async function saveClassResults() {
        const rows = [...content.querySelectorAll("[data-result-row]")];
        const results = rows.map(row => {
            const markValue = row.querySelector("[data-result-mark]").value.trim();
            const remarkInput = row.querySelector("[data-result-remark]");
            return {
                studentId: row.dataset.studentId,
                mark: markValue === "" ? NaN : Number(markValue),
                remark: remarkInput.dataset.autoFilled === "true"
                    ? ""
                    : remarkInput.value.trim()
            };
        });
        if (!results.length || results.some(result =>
            !Number.isFinite(result.mark) || result.mark < 0 || result.mark > 100
        )) {
            resultEntry.error = "Enter a numeric mark from 0 to 100 for every student.";
            content.innerHTML = renderResults();
            updateResultPreviews();
            return;
        }
        resultEntry.saving = true;
        resultEntry.error = "";
        content.innerHTML = renderResults();
        try {
            await window.EaglesAuth.saveTeacherClassResults({
                termId: resultEntry.period.termId,
                classId: resultEntry.classId,
                subjectId: resultEntry.subjectId,
                rows: results
            });
            await loadResultEntry({
                termId: resultEntry.period.termId,
                classId: resultEntry.classId,
                subjectId: resultEntry.subjectId
            });
            resultEntry.error = "";
        } catch (error) {
            resultEntry.error = error.message || "Class results could not be saved.";
        } finally {
            resultEntry.saving = false;
            if (activeView === "results") content.innerHTML = renderResults();
            updateResultPreviews();
        }
    }

    function renderLogout() {
        return `${heading("Logout", "End your teacher session on this device.")}
            <section class="panel"><p>Sign out of the teacher workspace?</p><button class="button button-primary" type="button" id="confirmTeacherLogout">Logout</button><p class="form-error" id="logoutError" role="alert"></p></section>`;
    }

    const renderers = {
        overview: renderOverview,
        profile: renderProfile,
        classes: renderClasses,
        subjects: renderSubjects,
        students: renderStudents,
        results: renderResults,
        logout: renderLogout
    };

    function setMenuOpen(open) {
        sidebar.classList.toggle("open", open);
        menuButton.setAttribute("aria-expanded", String(open));
        menuButton.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
        sidebarScrim.hidden = !open;
    }

    function showView(view) {
        if (!data.teacher || !Object.prototype.hasOwnProperty.call(renderers, view)) return;
        activeView = view;
        content.innerHTML = renderers[view]();
        viewCrumb.textContent = views[view];
        viewAnnouncement.textContent = `${views[view]} section`;
        sidebar.querySelectorAll("[data-view]").forEach(button => {
            const active = button.dataset.view === view;
            button.classList.toggle("active", active);
            if (active) button.setAttribute("aria-current", "page");
            else button.removeAttribute("aria-current");
        });
        setMenuOpen(false);
        if (view === "results" && !resultEntry.terms.length) loadResultEntry();
    }

    function showLoadError(error) {
        content.innerHTML = `${heading("Teacher workspace unavailable", "Your live teacher records could not be loaded.")}
            <section class="panel"><p>${escapeHtml(error.message || "The teacher workspace could not be loaded.")}</p><button class="button button-primary" id="retryTeacherLoad" type="button">Retry</button></section>`;
    }

    async function initialize() {
        try {
            const { response, body } = await window.EaglesAuth.teacherMe();
            if (response.status === 401 || response.status === 403) {
                window.EaglesAuth.clearTeacher();
                window.location.replace("login.html");
                return;
            }
            if (!response.ok) throw new Error(body?.error || "Teacher session could not be verified.");
            data.teacher = body.teacherProfile;
            data.academicYear = body.academicYear;
            data.term = body.term;
            const [classes, subjects, students] = await Promise.all([
                window.EaglesAuth.teacherClasses(),
                window.EaglesAuth.teacherSubjects(),
                window.EaglesAuth.teacherStudents()
            ]);
            data.classes = classes;
            data.subjects = subjects;
            data.students = students;
            const periodYear = data.academicYear?.label || "Not set";
            const periodTerm = data.term?.name || "Not set";
            document.getElementById("academicYear").textContent = periodYear;
            document.getElementById("currentTerm").textContent = periodTerm;
            document.getElementById("teacherName").textContent = data.teacher.name;
            document.getElementById("teacherEmail").textContent = data.teacher.email;
            document.getElementById("teacherStaffId").textContent = data.teacher.staffId || "Teacher";
            document.getElementById("teacherInitials").textContent = data.teacher.name
                .split(/\s+/).map(part => part[0]).slice(0, 2).join("").toUpperCase();
            showView(activeView);
        } catch (error) {
            showLoadError(error);
        }
    }

    navigation.addEventListener("click", event => {
        const button = event.target.closest("[data-view]");
        if (button && navigation.contains(button)) showView(button.dataset.view);
    });
    menuButton.addEventListener("click", () => setMenuOpen(menuButton.getAttribute("aria-expanded") !== "true"));
    sidebarScrim.addEventListener("click", () => setMenuOpen(false));
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") setMenuOpen(false);
    });
    content.addEventListener("change", event => {
        const target = event.target;
        if (target.matches("[data-result-term]") && target.value) {
            loadResultEntry({ termId: target.value });
        } else if (target.matches("[data-result-class]") && target.value) {
            loadResultEntry({
                termId: resultEntry.period?.termId,
                classId: target.value
            });
        } else if (target.matches("[data-result-subject]") && target.value) {
            loadResultEntry({
                termId: resultEntry.period?.termId,
                classId: resultEntry.classId,
                subjectId: target.value
            });
        }
    });
    content.addEventListener("input", event => {
        if (event.target.matches("[data-result-mark]")) {
            updateResultPreviews();
        } else if (event.target.matches("[data-result-remark]")) {
            event.target.dataset.autoFilled = "false";
        }
    });
    content.addEventListener("click", async event => {
        if (event.target.closest("[data-save-class-results]")) {
            await saveClassResults();
            return;
        }
        if (event.target.closest("#retryTeacherLoad")) {
            initialize();
            return;
        }
        if (event.target.closest("#confirmTeacherLogout")) {
            const button = event.target.closest("#confirmTeacherLogout");
            button.disabled = true;
            try {
                await window.EaglesAuth.teacherLogout();
                window.location.replace("login.html");
            } catch (error) {
                document.getElementById("logoutError").textContent = error.message;
                button.disabled = false;
            }
        }
    });

    const requestedView = window.location.hash.slice(1);
    if (Object.prototype.hasOwnProperty.call(renderers, requestedView)) activeView = requestedView;
    initialize();
})();
