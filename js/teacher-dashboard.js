(() => {
    "use strict";

    const views = {
        overview: "Overview",
        profile: "My Profile",
        classes: "My Classes",
        subjects: "My Subjects",
        students: "My Students",
        reports: "My Class Reports",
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
    const teacherToast = document.getElementById("teacherToast");
    const chartLibraryReady = new Promise(resolve => {
        if (typeof window.Chart === "function") {
            resolve(true);
            return;
        }
        const chartScript = document.querySelector("[data-chartjs]");
        if (!chartScript) {
            resolve(false);
            return;
        }
        let settled = false;
        const finish = loaded => {
            if (settled) return;
            settled = true;
            resolve(loaded);
        };
        chartScript.addEventListener("load", () => finish(true), { once: true });
        chartScript.addEventListener("error", () => finish(false), { once: true });
        setTimeout(() => finish(typeof window.Chart === "function"), 5000);
    });
    const data = { teacher: null, academicYear: null, term: null, classes: [], subjects: [], students: [], terms: [] };
    const resultEntry = {
        terms: [],
        period: null,
        classes: [],
        classId: "",
        subjects: [],
        subjectId: "",
        students: [],
        classTeacherRemarks: null,
        editingStudentIds: new Set(),
        savingRemarkStudentIds: new Set(),
        loading: false,
        saving: false,
        error: ""
    };
    const classAnalysis = {
        termId: "",
        classId: "",
        subjectId: "",
        terms: [],
        classes: [],
        subjects: [],
        subjectSelectionInitialized: false,
        rowsBySubject: new Map(),
        examinationResults: [],
        loading: false,
        error: "",
        requestId: 0,
        charts: []
    };
    const reportView = {
        classId: "",
        reports: [],
        loading: false,
        error: "",
        loadedFor: ""
    };
    let activeView = "overview";
    let resultEntryRequest = 0;
    let teacherToastTimer;

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, character => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]);
    }

    function heading(title, description) {
        return `<div class="page-heading"><div><p class="eyebrow">Teacher workspace</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div></div>`;
    }

    function showTeacherToast(message) {
        teacherToast.textContent = message;
        teacherToast.classList.add("visible");
        clearTimeout(teacherToastTimer);
        teacherToastTimer = setTimeout(() => teacherToast.classList.remove("visible"), 2600);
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
            </div>
            ${renderClassAnalysis()}`;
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

    function renderTeacherReports() {
        const assignedClasses = data.classes.filter(item => item.isClassTeacher);
        if (!assignedClasses.length) {
            return `${heading("My Class Reports", "View every student's progress report for the class you are assigned to and save class-teacher remarks.")}
                <section class="panel"><p>No class-teacher assignment is available for you in the active term. Ask the administrator to assign you as a form teacher to see progress reports here.</p></section>`;
        }
        const classId = reportView.classId || assignedClasses[0]?.id || "";
        const classOptions = assignedClasses.map(item => `
            <option value="${escapeHtml(item.id)}" ${classId === item.id ? "selected" : ""}>
                ${escapeHtml(`${item.name}${item.stream ? ` · ${item.stream}` : ""}`)}
            </option>`).join("");
        const reports = reportView.reports.map(report => `
            <article class="panel teacher-progress-report">
                <header class="teacher-progress-report-heading">
                    <div><h2>${escapeHtml(report.studentName)}</h2>
                        <p>${escapeHtml(report.admissionNumber)} · ${escapeHtml(report.className)}${report.stream ? ` · ${escapeHtml(report.stream)}` : ""}</p></div>
                    <span class="status-pill ${report.isComplete ? "complete" : "in-progress"}">
                        ${report.isComplete ? "Complete" : `Incomplete · ${report.markedSubjectCount}/${report.expectedSubjectCount}`}
                    </span>
                </header>
                <p class="teacher-progress-report-period">${escapeHtml(report.termName)} · ${escapeHtml(report.academicYear)}</p>
                <div class="table-scroll"><table>
                    <thead><tr><th>Learning area</th><th>Position</th><th>Mark</th><th>Grade</th><th>Remark</th></tr></thead>
                    <tbody>${report.subjects.map(subject => `
                        <tr><td>${escapeHtml(subject.subjectName)}</td>
                            <td>${escapeHtml(subject.position ?? "—")}</td>
                            <td>${subject.mark === null ? "—" : `${escapeHtml(subject.mark)}%`}</td>
                            <td>${escapeHtml(subject.grade || "—")}</td>
                            <td>${escapeHtml(subject.remark || "—")}</td></tr>`).join("")}</tbody>
                </table></div>
                <div class="teacher-progress-report-summary">
                    <span><strong>Average</strong>${report.averageMark === null ? "—" : `${report.averageMark.toFixed(2)}%`}</span>
                    <span><strong>Overall grade</strong>${escapeHtml(report.overallGrade || "—")}</span>
                    <span><strong>Class position</strong>${escapeHtml(report.overallPosition ?? "—")}</span>
                    <span><strong>Result</strong>${escapeHtml(report.examinationStatus || "INCOMPLETE")}</span>
                </div>
                <section class="teacher-progress-remark">
                    <h3>Class Teacher's Remarks</h3>
                    <div data-class-teacher-remark-row="${escapeHtml(report.studentId)}">
                        <label class="sr-only" for="reportClassTeacherRemark-${escapeHtml(report.studentId)}">
                            Class teacher remark for ${escapeHtml(report.studentName)}
                        </label>
                        <textarea class="form-control" id="reportClassTeacherRemark-${escapeHtml(report.studentId)}"
                            data-class-teacher-remark maxlength="2000"
                            ${resultEntry.savingRemarkStudentIds.has(report.studentId) ? "disabled" : ""}>${escapeHtml(report.classTeacherRemark || "")}</textarea>
                        <div class="class-teacher-remark-actions">
                            <span data-class-teacher-remark-status role="status"></span>
                            <button class="button button-primary" type="button"
                                data-save-class-teacher-remark="${escapeHtml(report.studentId)}"
                                ${resultEntry.savingRemarkStudentIds.has(report.studentId) ? "disabled" : ""}>Save remark</button>
                        </div>
                    </div>
                </section>
                <section class="teacher-progress-remark">
                    <h3>Principal's Remarks</h3>
                    <p>${escapeHtml(report.principalRemark || "No remark recorded.")}</p>
                </section>
            </article>`).join("");
        return `${heading("My Class Reports", "View every student's progress report for the class you are assigned to and save class-teacher remarks.")}
            <section class="panel teacher-report-filters">
                <label>Assigned class
                    <select class="form-control" data-teacher-report-class>${classOptions}</select>
                </label>
                <span>${escapeHtml(data.term?.name || "Active term")} · ${escapeHtml(data.academicYear?.label || "Active year")}</span>
            </section>
            ${reportView.error ? `<section class="panel"><p class="form-error" role="alert">${escapeHtml(reportView.error)}</p><button class="button button-outline" type="button" data-teacher-reports-retry>Retry</button></section>` : ""}
            ${reportView.loading ? `<section class="panel"><p>Loading class reports…</p></section>` : ""}
            ${!reportView.loading && !reportView.error && reportView.reports.length === 0
                ? `<section class="panel"><p>No progress report subjects are available for this class and term.</p></section>` : ""}
            <div class="teacher-progress-reports">${reports}</div>`;
    }

    async function loadTeacherReports(classId = reportView.classId) {
        const selectedClass = data.classes.find(item =>
            item.id === classId && item.isClassTeacher
        );
        if (!selectedClass || !data.term?.id) {
            reportView.error = "No class-teacher assignment is available for the active term.";
            reportView.reports = [];
            reportView.loading = false;
            if (activeView === "reports") content.innerHTML = renderTeacherReports();
            return;
        }
        reportView.classId = selectedClass.id;
        reportView.loading = true;
        reportView.error = "";
        if (activeView === "reports") content.innerHTML = renderTeacherReports();
        try {
            reportView.reports = await window.EaglesAuth.teacherReports({
                classId: selectedClass.id,
                termId: data.term.id
            });
            reportView.loadedFor = `${data.term.id}:${selectedClass.id}`;
        } catch (error) {
            reportView.error = error.message || "Progress reports could not be loaded.";
        } finally {
            reportView.loading = false;
            if (activeView === "reports") content.innerHTML = renderTeacherReports();
        }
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
            const saved = mark !== "";
            const editing = resultEntry.editingStudentIds.has(student.id);
            const autoRemark = mark === "" ? "" : student.autoRemark;
            const customRemark = student.remark || "";
            const remark = customRemark || autoRemark;
            return `<tr data-result-row data-student-id="${escapeHtml(student.id)}">
                <td class="primary-cell">${escapeHtml(student.fullName)}</td>
                <td>${escapeHtml(student.admissionNumber)}</td>
                <td><input class="form-control result-mark" data-result-mark type="number" min="0" max="100" step="any"
                    value="${escapeHtml(mark)}" aria-label="Mark for ${escapeHtml(student.fullName)}"
                    ${resultEntry.saving || (saved && !editing) ? "disabled" : ""} required></td>
                <td><strong data-result-grade>${mark === "" ? "—" : escapeHtml(gradeFor(mark))}</strong></td>
                <td><strong data-result-position>${escapeHtml(student.position || "—")}</strong></td>
                <td><input class="form-control result-remark" data-result-remark
                    data-auto-remark="${escapeHtml(autoRemark)}"
                    data-auto-filled="${customRemark ? "false" : "true"}"
                    value="${escapeHtml(remark)}" maxlength="1000"
                    aria-label="Teacher's remark for ${escapeHtml(student.fullName)}"
                    placeholder="${escapeHtml(autoRemark || "Optional")}"
                    ${resultEntry.saving || (saved && !editing) ? "disabled" : ""}></td>
                <td>${saved ? '<span class="status-pill complete">Saved</span>' : '<span class="status-pill pending">Not saved</span>'}</td>
                <td>${saved
                    ? editing
                        ? `<div class="result-row-actions"><button class="button button-primary" type="button" data-result-update="${escapeHtml(student.id)}" ${resultEntry.saving ? "disabled" : ""}>Update</button><button class="button button-outline" type="button" data-result-cancel="${escapeHtml(student.id)}" ${resultEntry.saving ? "disabled" : ""}>Cancel</button></div>`
                        : `<button class="text-action" type="button" data-result-edit="${escapeHtml(student.id)}" ${resultEntry.saving || !resultEntry.period?.isOpen ? "disabled" : ""}>Edit</button>`
                    : "—"}</td>
            </tr>`;
        }).join("");
        const hasUnsaved = resultEntry.students.some(student =>
            student.mark === null || student.mark === undefined
        );
        const canSave = hasUnsaved && resultEntry.period?.isOpen &&
            resultEntry.classId && resultEntry.subjectId && resultEntry.students.length > 0;
        const classTeacherRemarkPanel = resultEntry.classTeacherRemarks?.canEdit
            ? `<section class="panel class-teacher-remarks" aria-labelledby="classTeacherRemarksTitle">
                <div class="panel-heading"><div><h2 id="classTeacherRemarksTitle">Class teacher remarks</h2>
                    <p>These comments appear on each student's progress report.</p></div></div>
                <div class="class-teacher-remark-list">
                    ${resultEntry.classTeacherRemarks.students.map(student => `
                        <article class="class-teacher-remark-row"
                            data-class-teacher-remark-row="${escapeHtml(student.id)}">
                            <div><strong>${escapeHtml(student.fullName)}</strong>
                                <span>${escapeHtml(student.admissionNumber)}</span></div>
                            <label class="sr-only" for="classTeacherRemark-${escapeHtml(student.id)}">
                                Class teacher remark for ${escapeHtml(student.fullName)}
                            </label>
                            <textarea class="form-control" id="classTeacherRemark-${escapeHtml(student.id)}"
                                data-class-teacher-remark maxlength="2000"
                                ${resultEntry.savingRemarkStudentIds.has(student.id) ? "disabled" : ""}>${escapeHtml(student.remark)}</textarea>
                            <div class="class-teacher-remark-actions">
                                <span data-class-teacher-remark-status role="status"></span>
                                <button class="button button-primary" type="button"
                                    data-save-class-teacher-remark="${escapeHtml(student.id)}"
                                    ${resultEntry.savingRemarkStudentIds.has(student.id) ? "disabled" : ""}>
                                    ${resultEntry.savingRemarkStudentIds.has(student.id) ? "Saving…" : "Save remark"}
                                </button>
                            </div>
                        </article>`).join("") || `<p class="form-help">No students are enrolled in this class for the selected year and term.</p>`}
                </div>
            </section>`
            : "";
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
                        <thead><tr><th>Student</th><th>Admission no.</th><th>Mark</th><th>Grade</th><th>Position</th><th>Teacher's remark</th><th>Status</th><th></th></tr></thead>
                        <tbody>${rows || `<tr><td class="empty-state" colspan="8">No active students are enrolled in this class.</td></tr>`}</tbody>
                    </table>
                </div>
                ${hasUnsaved ? `<div class="results-entry-actions">
                    <span class="form-help">Grades and positions are calculated automatically. The suggested remark follows the grading scale; you can replace it with a custom remark.</span>
                    <button class="button button-primary" type="button" data-save-class-results
                        ${canSave && !resultEntry.saving ? "" : "disabled"}>
                        ${resultEntry.saving ? "Saving…" : "Save class results"}
                    </button>
                </div>` : ""}` : `<p class="form-help">Choose a term, class, and one of your assigned subjects to load the class list.</p>`}
            </section>
            ${classTeacherRemarkPanel}`;
    }

    async function loadResultEntry(filters = {}) {
        const requestId = ++resultEntryRequest;
        resultEntry.loading = true;
        resultEntry.error = "";
        resultEntry.classId = filters.classId || "";
        resultEntry.subjectId = filters.subjectId || "";
        resultEntry.classTeacherRemarks = null;
        if (activeView === "results") content.innerHTML = renderResults();
        try {
            const payload = await window.EaglesAuth.teacherResultEntry(filters);
            if (requestId !== resultEntryRequest) return;
            resultEntry.terms = Array.isArray(payload?.terms) ? payload.terms : [];
            resultEntry.period = payload.period;
            resultEntry.classes = Array.isArray(payload?.classes) ? payload.classes : [];
            resultEntry.subjects = Array.isArray(payload?.subjects) ? payload.subjects : [];
            resultEntry.students = Array.isArray(payload?.students) ? payload.students : [];
            resultEntry.classTeacherRemarks = payload.classTeacherRemarks || null;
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

    async function saveClassResults({ studentId } = {}) {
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
            const selectedClass = resultEntry.classes.find(item => item.id === resultEntry.classId);
            const selectedSubject = resultEntry.subjects.find(item => item.id === resultEntry.subjectId);
            const successMessage = studentId
                ? "Result updated"
                : `Results saved for ${selectedClass?.name || "the selected class"} - ${selectedSubject?.name || "the selected subject"}, ${resultEntry.period.termName}`;
            resultEntry.editingStudentIds.clear();
            await loadResultEntry({
                termId: resultEntry.period.termId,
                classId: resultEntry.classId,
                subjectId: resultEntry.subjectId
            });
            resultEntry.error = "";
            showTeacherToast(successMessage);
        } catch (error) {
            resultEntry.error = error.message || "Class results could not be saved.";
        } finally {
            resultEntry.saving = false;
            if (activeView === "results") content.innerHTML = renderResults();
            updateResultPreviews();
        }
    }

    async function saveClassTeacherRemark(button) {
        const studentId = button.dataset.saveClassTeacherRemark;
        const row = button.closest("[data-class-teacher-remark-row]");
        const textarea = row?.querySelector("[data-class-teacher-remark]");
        const status = row?.querySelector("[data-class-teacher-remark-status]");
        if (!studentId || !textarea || !status ||
            resultEntry.savingRemarkStudentIds.has(studentId)) return;

        resultEntry.savingRemarkStudentIds.add(studentId);
        textarea.disabled = true;
        button.disabled = true;
        button.textContent = "Saving…";
        status.textContent = "";
        status.className = "";
        const remark = textarea.value.trim();
        const isReportView = activeView === "reports";
        const classId = isReportView ? reportView.classId : resultEntry.classId;
        const termId = isReportView ? data.term?.id : resultEntry.period?.termId;
        try {
            await window.EaglesAuth.saveTeacherClassTeacherRemark({
                studentId,
                classId,
                termId,
                remark
            });
            const student = isReportView
                ? reportView.reports.find(item => item.studentId === studentId)
                : resultEntry.classTeacherRemarks?.students.find(item =>
                    item.id === studentId
                );
            if (student) student.remark = remark;
            if (isReportView && student) student.classTeacherRemark = remark;
            status.textContent = "Saved";
            status.className = "form-success";
            showTeacherToast("Class teacher remark saved.");
        } catch (error) {
            status.textContent = error.message || "Remark could not be saved.";
            status.className = "form-error";
        } finally {
            resultEntry.savingRemarkStudentIds.delete(studentId);
            textarea.disabled = false;
            button.disabled = false;
            button.textContent = "Save remark";
        }
    }

    function renderClassAnalysis() {
        const terms = classAnalysis.terms.map(term => `
            <option value="${escapeHtml(term.termId)}" ${classAnalysis.termId === term.termId ? "selected" : ""}>
                ${escapeHtml(`${term.termName} / ${term.academicYear}`)}
            </option>`).join("");
        const classes = classAnalysis.classes.map(item => `
            <option value="${escapeHtml(item.id)}" ${classAnalysis.classId === item.id ? "selected" : ""}>
                ${escapeHtml(`${item.name}${item.stream ? ` · ${item.stream}` : ""}`)}
            </option>`).join("");
        const subjects = classAnalysis.subjects.map(item => `
            <option value="${escapeHtml(item.id)}" ${classAnalysis.subjectId === item.id ? "selected" : ""}>
                ${escapeHtml(item.name)}
            </option>`).join("");
        const { totalStudents, studentsWithResults, averageMark, passRate, passes, fails, pendingOutcomes, hasResults } =
            classAnalysisMetrics();
        const selectedClass = classAnalysis.classes.find(item => item.id === classAnalysis.classId);
        const selectedSubject = classAnalysis.subjects.find(item => item.id === classAnalysis.subjectId);
        const selectedTerm = classAnalysis.terms.find(item => item.termId === classAnalysis.termId);
        const emptyScope = [
            selectedClass?.name || "the selected class",
            selectedSubject?.name
        ].filter(Boolean).join(" - ");
        const emptyTerm = selectedTerm?.termName || "selected term";
        const chartContent = classAnalysis.loading
            ? `<p class="form-help">Loading saved class results…</p>`
            : classAnalysis.error
                ? `<p class="form-error" role="alert">${escapeHtml(classAnalysis.error)}</p>`
                : !hasResults
                    ? `<p class="class-analysis-empty" role="status">No results yet for ${escapeHtml(emptyScope)}, ${escapeHtml(emptyTerm)}</p>`
                    : `<div class="analysis-chart-grid">
                        <article class="analysis-chart-card"><h3>${classAnalysis.subjectId ? "Average mark per student" : "Average mark per subject"}</h3><div class="analysis-canvas-wrap"><canvas id="analysisAverageChart" aria-label="Average mark chart"></canvas></div></article>
                        <article class="analysis-chart-card"><h3>Pass vs Fail</h3><div class="analysis-canvas-wrap"><canvas id="analysisPassChart" aria-label="Pass and fail chart"></canvas></div></article>
                        <article class="analysis-chart-card"><h3>Grade distribution</h3><div class="analysis-canvas-wrap"><canvas id="analysisGradeChart" aria-label="Grade distribution chart"></canvas></div></article>
                        <article class="analysis-chart-card"><h3>${classAnalysis.subjectId ? "Top and bottom students in subject" : "Top and bottom students by average"}</h3><div class="analysis-canvas-wrap"><canvas id="analysisRankingChart" aria-label="Top and bottom student chart"></canvas></div></article>
                    </div>`;
        return `<section class="panel class-analysis-panel" id="classAnalysisSection" aria-labelledby="classAnalysisTitle">
            <div class="panel-heading"><div><h2 id="classAnalysisTitle">Class Analysis</h2><p>Explore saved results for your assigned classes and subjects.</p></div></div>
            <div class="analysis-filters">
                <label>Term<select class="form-control" data-analysis-filter="termId"><option value="">Select a term</option>${terms}</select></label>
                <label>Class<select class="form-control" data-analysis-filter="classId"><option value="">Select a class</option>${classes}</select></label>
                <label>Subject<select class="form-control" data-analysis-filter="subjectId"><option value="">All subjects</option>${subjects}</select></label>
            </div>
            <div class="analysis-stats-grid">
                ${analysisStat("Total students", totalStudents)}
                ${analysisStat("Students with results", studentsWithResults)}
                ${analysisStat("Class average", averageMark === null ? "—" : `${averageMark.toFixed(1)}%`)}
                ${analysisStat("Examination passes", passes)}
                ${analysisStat("Examination fails", fails)}
                ${analysisStat("Pending outcomes", pendingOutcomes)}
                ${analysisStat("Examination pass rate", passRate === null ? "—" : `${passRate.toFixed(1)}%`)}
            </div>
            ${chartContent}
        </section>`;
    }

    function analysisStat(label, value) {
        return `<article class="analysis-stat-card"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></article>`;
    }

    function classAnalysisResults() {
        const entries = classAnalysis.subjectId
            ? [[classAnalysis.subjectId, classAnalysis.rowsBySubject.get(classAnalysis.subjectId) || []]]
            : [...classAnalysis.rowsBySubject.entries()];
        return entries.flatMap(([subjectId, students]) =>
            (Array.isArray(students) ? students : [])
                .filter(student => student.mark !== null && student.mark !== undefined &&
                    Number.isFinite(Number(student.mark)))
                .map(student => ({
                    studentId: student.id,
                    studentName: student.fullName,
                    subjectId,
                    mark: Number(student.mark),
                    grade: gradeFor(student.mark)
                }))
        );
    }

    function classAnalysisMetrics() {
        const allStudents = [...classAnalysis.rowsBySubject.values()]
            .flatMap(students => Array.isArray(students) ? students : []);
        const totalStudents = Number(
            classAnalysis.classes.find(item => item.id === classAnalysis.classId)?.studentCount ||
            allStudents.length
        );
        const results = classAnalysisResults();
        const averages = studentAverages(results);
        const markedStudents = averages.filter(item => item.average !== null);
        const passes = classAnalysis.examinationResults.filter(item =>
            item.status === "PASS"
        ).length;
        const fails = classAnalysis.examinationResults.filter(item =>
            item.status === "FAIL"
        ).length;
        return {
            totalStudents,
            studentsWithResults: markedStudents.length,
            averageMark: markedStudents.length
                ? markedStudents.reduce((sum, item) => sum + item.average, 0) / markedStudents.length
                : null,
            passRate: passes + fails
                ? passes * 100 / (passes + fails)
                : null,
            passes,
            fails,
            pendingOutcomes: Math.max(0, totalStudents - passes - fails),
            hasResults: results.length > 0
        };
    }

    function studentAverages(results) {
        const marksByStudent = new Map();
        results.forEach(result => {
            if (!marksByStudent.has(result.studentId)) {
                marksByStudent.set(result.studentId, {
                    id: result.studentId,
                    name: result.studentName,
                    marks: []
                });
            }
            marksByStudent.get(result.studentId).marks.push(result.mark);
        });
        return [...marksByStudent.values()].map(item => ({
            id: item.id,
            name: item.name,
            average: item.marks.length
                ? item.marks.reduce((sum, mark) => sum + mark, 0) / item.marks.length
                : null
        }));
    }

    function destroyClassAnalysisCharts() {
        classAnalysis.charts.forEach(chart => chart.destroy());
        classAnalysis.charts = [];
    }

    function replaceClassAnalysisSection() {
        const section = content.querySelector("#classAnalysisSection");
        if (!section) return;
        destroyClassAnalysisCharts();
        const replacement = document.createElement("template");
        replacement.innerHTML = renderClassAnalysis();
        section.replaceWith(replacement.content.firstElementChild);
        if (!classAnalysis.loading && !classAnalysis.error && classAnalysisMetrics().hasResults) {
            drawClassAnalysisCharts();
        }
    }

    function drawClassAnalysisCharts() {
        if (typeof window.Chart !== "function") {
            classAnalysis.error = "Charts could not be loaded. Check your connection and refresh.";
            replaceClassAnalysisSection();
            return;
        }
        const results = classAnalysisResults();
        const averages = studentAverages(results)
            .filter(item => item.average !== null)
            .sort((first, second) => second.average - first.average);
        const averageLabels = classAnalysis.subjectId
            ? (classAnalysis.rowsBySubject.get(classAnalysis.subjectId) || [])
                .filter(item => item.mark !== null && item.mark !== undefined)
                .map(item => item.fullName)
            : [...classAnalysis.rowsBySubject.keys()].map(subjectId =>
                classAnalysis.subjects.find(subject => subject.id === subjectId)?.name || "Subject"
            );
        const averageValues = classAnalysis.subjectId
            ? (classAnalysis.rowsBySubject.get(classAnalysis.subjectId) || [])
                .filter(item => item.mark !== null && item.mark !== undefined)
                .map(item => Number(item.mark))
            : [...classAnalysis.rowsBySubject.entries()].map(([, students]) => {
                const marks = (Array.isArray(students) ? students : [])
                    .filter(item => item.mark !== null && item.mark !== undefined)
                    .map(item => Number(item.mark));
                return marks.length ? marks.reduce((sum, mark) => sum + mark, 0) / marks.length : 0;
            });
        const { passes: passItems, fails: failItems } = classAnalysisMetrics();
        const gradeCounts = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0 };
        results.forEach(item => {
            gradeCounts[item.grade] = (gradeCounts[item.grade] || 0) + 1;
        });
        const topStudents = averages.slice(0, 5);
        const topStudentIds = new Set(topStudents.map(item => item.id));
        const ranking = classAnalysis.subjectId
            ? topStudents
            : [
                ...topStudents,
                ...averages.slice(-5).reverse().filter(item => !topStudentIds.has(item.id))
            ];
        const palette = ["#245c4b", "#4f8e6e", "#81a975", "#d5b44f", "#d78a4d", "#b95248"];
        const commonScales = {
            y: { beginAtZero: true, max: 100, grid: { color: "#edf0eb" }, ticks: { color: "#62736a" } },
            x: { grid: { display: false }, ticks: { color: "#62736a" } }
        };
        classAnalysis.charts = [
            new window.Chart(document.getElementById("analysisAverageChart"), {
                type: "bar",
                data: { labels: averageLabels, datasets: [{ label: "Average mark", data: averageValues, backgroundColor: palette[0], borderRadius: 4 }] },
                options: { responsive: true, maintainAspectRatio: false, scales: commonScales, plugins: { legend: { display: false } } }
            }),
            new window.Chart(document.getElementById("analysisPassChart"), {
                type: "doughnut",
                data: { labels: ["Pass", "Fail"], datasets: [{ data: [passItems, failItems], backgroundColor: [palette[0], "#d78a4d"], borderColor: "#fffefa", borderWidth: 3 }] },
                options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "bottom", labels: { color: "#62736a", usePointStyle: true, padding: 18 } } } }
            }),
            new window.Chart(document.getElementById("analysisGradeChart"), {
                type: "bar",
                data: { labels: Object.keys(gradeCounts), datasets: [{ label: "Students", data: Object.values(gradeCounts), backgroundColor: palette, borderRadius: 4 }] },
                options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, ticks: { precision: 0, color: "#62736a" }, grid: { color: "#edf0eb" } }, x: commonScales.x }, plugins: { legend: { display: false } } }
            }),
            new window.Chart(document.getElementById("analysisRankingChart"), {
                type: "bar",
                data: { labels: ranking.map(item => item.name), datasets: [{ label: "Average mark", data: ranking.map(item => item.average), backgroundColor: ranking.map((item, index) => !classAnalysis.subjectId && index >= 5 ? "#d78a4d" : palette[0]), borderRadius: 4 }] },
                options: { indexAxis: "y", responsive: true, maintainAspectRatio: false, scales: { x: { beginAtZero: true, max: 100, grid: { color: "#edf0eb" }, ticks: { color: "#62736a" } }, y: { grid: { display: false }, ticks: { color: "#62736a" } } }, plugins: { legend: { display: false } } }
            })
        ];
    }

    async function loadClassAnalysis() {
        const requestId = ++classAnalysis.requestId;
        classAnalysis.loading = true;
        classAnalysis.error = "";
        replaceClassAnalysisSection();
        try {
            const firstPayload = await window.EaglesAuth.teacherClassResults(
                classAnalysis.termId ? { termId: classAnalysis.termId } : {}
            );
            if (requestId !== classAnalysis.requestId) return;
            classAnalysis.terms = Array.isArray(firstPayload?.terms) ? firstPayload.terms : [];
            if (!classAnalysis.termId || !classAnalysis.terms.some(term => term.termId === classAnalysis.termId)) {
                classAnalysis.termId = data.term?.id &&
                    classAnalysis.terms.some(term => term.termId === data.term.id)
                    ? data.term.id
                    : classAnalysis.terms[0]?.termId || "";
            }
            const availableClasses = Array.isArray(firstPayload?.classes) ? firstPayload.classes : [];
            classAnalysis.classId = availableClasses.some(item => item.id === classAnalysis.classId)
                ? classAnalysis.classId
                : availableClasses[0]?.id || "";
            classAnalysis.classes = availableClasses;
            if (!classAnalysis.termId || !classAnalysis.classId) {
                classAnalysis.subjects = [];
                classAnalysis.subjectId = "";
                classAnalysis.rowsBySubject = new Map();
                classAnalysis.examinationResults = [];
                return;
            }
            const classPayload = await window.EaglesAuth.teacherClassResults({
                termId: classAnalysis.termId,
                classId: classAnalysis.classId,
                includeExaminationResults: "true"
            });
            if (requestId !== classAnalysis.requestId) return;
            classAnalysis.subjects = Array.isArray(classPayload?.subjects) ? classPayload.subjects : [];
            classAnalysis.classes = Array.isArray(classPayload?.classes) ? classPayload.classes : availableClasses;
            classAnalysis.examinationResults = Array.isArray(classPayload?.examinationResults)
                ? classPayload.examinationResults
                : [];
            const selectedSubjectIsAvailable = classAnalysis.subjects.some(item =>
                item.id === classAnalysis.subjectId
            );
            if (!classAnalysis.subjectSelectionInitialized || (classAnalysis.subjectId && !selectedSubjectIsAvailable)) {
                classAnalysis.subjectId = classAnalysis.subjects[0]?.id || "";
            }
            classAnalysis.subjectSelectionInitialized = true;
            const subjectsToLoad = classAnalysis.subjectId
                ? classAnalysis.subjects.filter(subject => subject.id === classAnalysis.subjectId)
                : classAnalysis.subjects;
            const entries = await Promise.all(subjectsToLoad.map(async subject => {
                const payload = await window.EaglesAuth.teacherClassResults({
                    termId: classAnalysis.termId,
                    classId: classAnalysis.classId,
                    subjectId: subject.id
                });
                return [subject.id, Array.isArray(payload?.students) ? payload.students : []];
            }));
            if (requestId !== classAnalysis.requestId) return;
            classAnalysis.rowsBySubject = new Map(entries);
            if (classAnalysisMetrics().hasResults) {
                await chartLibraryReady;
                if (requestId !== classAnalysis.requestId) return;
            }
        } catch (error) {
            if (requestId !== classAnalysis.requestId) return;
            classAnalysis.error = error.message || "Class analysis could not be loaded.";
        } finally {
            if (requestId === classAnalysis.requestId) {
                classAnalysis.loading = false;
                replaceClassAnalysisSection();
            }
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
        reports: renderTeacherReports,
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
        if (view === "reports") {
            const defaultClass = data.classes.find(item => item.isClassTeacher)?.id || "";
            const requestKey = `${data.term?.id || ""}:${reportView.classId || defaultClass}`;
            if (reportView.loadedFor !== requestKey && !reportView.loading) {
                loadTeacherReports(reportView.classId || defaultClass);
            }
        }
        if (view === "overview") {
            loadClassAnalysis();
        } else {
            destroyClassAnalysisCharts();
        }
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
            classAnalysis.termId = data.term?.id || "";
            const [classes, subjects, students] = await Promise.all([
                window.EaglesAuth.teacherClasses(),
                window.EaglesAuth.teacherSubjects(),
                window.EaglesAuth.teacherStudents()
            ]);
            data.classes = Array.isArray(classes) ? classes : [];
            data.subjects = Array.isArray(subjects) ? subjects : [];
            data.students = Array.isArray(students) ? students : [];
            navigation.querySelector('[data-view="reports"]').hidden = false;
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
        if (target.matches("[data-teacher-report-class]")) {
            reportView.reports = [];
            reportView.loadedFor = "";
            loadTeacherReports(target.value);
            return;
        }
        if (target.matches("[data-analysis-filter]")) {
            classAnalysis[target.dataset.analysisFilter] = target.value;
            classAnalysis.subjectSelectionInitialized =
                target.dataset.analysisFilter === "subjectId";
            classAnalysis.rowsBySubject = new Map();
            classAnalysis.examinationResults = [];
            loadClassAnalysis();
            return;
        }
        if (target.matches("[data-result-term]") && target.value) {
            resultEntry.editingStudentIds.clear();
            loadResultEntry({ termId: target.value });
        } else if (target.matches("[data-result-class]") && target.value) {
            resultEntry.editingStudentIds.clear();
            loadResultEntry({
                termId: resultEntry.period?.termId,
                classId: target.value
            });
        } else if (target.matches("[data-result-subject]") && target.value) {
            resultEntry.editingStudentIds.clear();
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
        const saveClassTeacherRemarkButton =
            event.target.closest("[data-save-class-teacher-remark]");
        if (saveClassTeacherRemarkButton) {
            await saveClassTeacherRemark(saveClassTeacherRemarkButton);
            return;
        }
        if (event.target.closest("[data-teacher-reports-retry]")) {
            reportView.loadedFor = "";
            await loadTeacherReports();
            return;
        }
        const editResult = event.target.closest("[data-result-edit]");
        if (editResult) {
            resultEntry.editingStudentIds.add(editResult.dataset.resultEdit);
            content.innerHTML = renderResults();
            return;
        }
        const cancelResultEdit = event.target.closest("[data-result-cancel]");
        if (cancelResultEdit) {
            resultEntry.editingStudentIds.delete(cancelResultEdit.dataset.resultCancel);
            content.innerHTML = renderResults();
            updateResultPreviews();
            return;
        }
        const updateResult = event.target.closest("[data-result-update]");
        if (updateResult) {
            await saveClassResults({ studentId: updateResult.dataset.resultUpdate });
            return;
        }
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
