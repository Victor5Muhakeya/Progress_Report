(() => {
    "use strict";

    const fields = [...document.querySelectorAll("[data-field]")];
    const editor = document.getElementById("subjectEditor");
    const saveState = document.getElementById("saveState");
    const reportError = document.getElementById("reportError");
    const studentSelect = document.getElementById("studentName");
    const saveButton = document.getElementById("saveResults");
    const state = {
        schoolName: "Eagles Rising High School",
        reportType: "Mid-term results",
        issueDate: new Date().toISOString().slice(0, 10),
        classPosition: "",
        teacherComment: "",
        teacherName: "",
        headComment: ""
    };
    let teacher = null;
    let students = [];
    let selectedStudent = null;
    let reportSubjects = [];
    let activeYear = null;
    let activeTerm = null;
    let loadingReport = false;

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, character => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]);
    }

    function gradeFor(mark) {
        const score = Number(mark);
        if (mark === "" || mark === null || mark === undefined || !Number.isFinite(score)) return "-";
        if (score >= 85) return "A";
        if (score >= 75) return "B";
        if (score >= 65) return "C";
        if (score >= 50) return "D";
        return "F";
    }

    function formatDate(value) {
        if (!value) return "-";
        const date = new Date(`${value}T00:00:00`);
        return Number.isNaN(date.getTime())
            ? value
            : date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
    }

    function markedSubjects(subjects) {
        return subjects.filter(subject =>
            subject.mark !== "" && subject.mark !== null && subject.mark !== undefined &&
            Number.isFinite(Number(subject.mark))
        );
    }

    function averageForSubjects(subjects) {
        const marked = markedSubjects(subjects);
        return marked.length
            ? marked.reduce((total, subject) => total + Number(subject.mark), 0) / marked.length
            : null;
    }

    function examinationForSubjects(subjects) {
        const english = subjects.find(subject =>
            String(subject.subjectName || "").trim().toLowerCase() === "english"
        );
        const englishMark = english && Number.isFinite(Number(english.mark))
            ? Number(english.mark)
            : null;
        const complete = subjects.length > 0 && subjects.every(subject =>
            subject.mark !== "" && subject.mark !== null && subject.mark !== undefined &&
            Number.isFinite(Number(subject.mark))
        );
        const passingOtherCount = subjects.filter(subject =>
            String(subject.subjectName || "").trim().toLowerCase() !== "english" &&
            subject.mark !== "" && subject.mark !== null && subject.mark !== undefined &&
            Number.isFinite(Number(subject.mark)) && Number(subject.mark) >= 50
        ).length;
        return !complete || englishMark === null
            ? "INCOMPLETE"
            : englishMark >= 50 && passingOtherCount >= 5
                ? "PASS"
                : "FAIL";
    }

    function renderEditor() {
        const editable = reportSubjects.filter(subject => subject.editable);
        editor.innerHTML = "";
        if (!editable.length) {
            editor.innerHTML = `<p class="editor-help">No subjects are assigned to you for the active year and term.</p>`;
        }
        editable.forEach((subject, index) => {
            const row = document.createElement("div");
            row.className = "subject-edit-row";
            row.innerHTML = `
                <span class="primary-cell">${escapeHtml(subject.subjectName)}</span>
                <input aria-label="${escapeHtml(subject.subjectName)} mark" data-subject="mark" data-id="${escapeHtml(subject.subjectId)}" type="number" min="0" max="100" step="1" value="${escapeHtml(subject.mark ?? "")}" placeholder="0-100">
                <input aria-label="${escapeHtml(subject.subjectName)} position" data-subject="position" data-id="${escapeHtml(subject.subjectId)}" value="${escapeHtml(subject.position ?? "")}" placeholder="e.g. 3">
                <input aria-label="${escapeHtml(subject.subjectName)} remark" data-subject="remark" data-id="${escapeHtml(subject.subjectId)}" value="${escapeHtml(subject.remark ?? "")}" placeholder="Optional">
                <span aria-hidden="true">${index + 1}</span>`;
            editor.appendChild(row);
        });
        document.getElementById("subjectCount").textContent =
            `${editable.length} assigned ${editable.length === 1 ? "subject" : "subjects"}`;
        saveButton.disabled = !selectedStudent || editable.length === 0;
    }

    function renderPreview() {
        const setText = (id, value, fallback = "-") => {
            document.getElementById(id).textContent = value || fallback;
        };
        const termLabel = activeTerm?.name || "Term not set";
        const yearLabel = activeYear?.label || "Academic year not set";
        setText("previewSchool", state.schoolName);
        setText("previewPeriod", `${state.reportType || "School progress report"} / ${termLabel} / ${yearLabel}`);
        setText("previewName", selectedStudent?.fullName, "Learner name");
        setText("previewId", selectedStudent?.admissionNumber);
        setText("previewClass", selectedStudent?.className);
        setText("previewYear", yearLabel);
        setText("previewPosition", state.classPosition);
        setText("previewDate", formatDate(state.issueDate));
        setText("previewOverallPosition", state.classPosition);
        setText("previewTeacherComment", state.teacherComment);
        setText("previewHeadComment", state.headComment);
        setText("previewTeacherName", state.teacherName ? `Class teacher: ${state.teacherName}` : "Class teacher");
        setText("previewIssueDate", state.issueDate ? `Issued ${formatDate(state.issueDate)}` : "");

        const average = averageForSubjects(reportSubjects);
        setText("previewAverage", average === null ? "" : `${average.toFixed(1)}%`);
        setText("previewOverallGrade", average === null ? "" : gradeFor(average));
        const examinationStatus = examinationForSubjects(reportSubjects);
        document.getElementById("status").value = examinationStatus;
        setText("previewStatus", examinationStatus);

        const tbody = document.getElementById("previewSubjects");
        if (!reportSubjects.length) {
            tbody.innerHTML = '<tr><td class="empty-row" colspan="5">No subject records are available for this learner.</td></tr>';
            return;
        }
        tbody.innerHTML = reportSubjects.map(subject => {
            const grade = gradeFor(subject.mark);
            const autoRemark = grade === "A" ? "Excellent" : grade === "B" ? "Very good" :
                grade === "C" ? "Good" : grade === "D" ? "Average" : grade === "F" ? "Fail" : "-";
            const mark = subject.mark === null || subject.mark === undefined || subject.mark === ""
                ? "-"
                : `${escapeHtml(subject.mark)}%`;
            return `<tr>
                <td>${escapeHtml(subject.subjectName || "-")}</td>
                <td>${escapeHtml(subject.position || "-")}</td>
                <td>${mark}</td>
                <td><span class="grade-pill">${grade}</span></td>
                <td>${escapeHtml(subject.remark || autoRemark)}</td>
            </tr>`;
        }).join("");
    }

    function setStudentFields(student) {
        selectedStudent = student || null;
        document.getElementById("studentId").value = student?.admissionNumber || "";
        document.getElementById("className").value = student?.className || "";
        state.classPosition = "";
        document.getElementById("classPosition").value = "";
        reportSubjects = [];
        renderEditor();
        renderPreview();
    }

    async function loadStudentReport(studentId) {
        if (!studentId) {
            setStudentFields(null);
            saveState.textContent = "Choose a learner to load results.";
            return;
        }
        const student = students.find(item => item.id === studentId);
        if (!student) {
            setStudentFields(null);
            reportError.textContent = "Choose a learner from the current student list.";
            return;
        }
        loadingReport = true;
        saveButton.disabled = true;
        reportError.textContent = "";
        saveState.textContent = "Loading report…";
        setStudentFields(student);
        try {
            const report = await window.EaglesAuth.teacherReport(student.id);
            selectedStudent = report.student;
            reportSubjects = report.subjects;
            renderEditor();
            renderPreview();
            saveState.textContent = "Live results loaded";
        } catch (error) {
            reportError.textContent = error.message || "Learner report could not be loaded.";
            saveState.textContent = "Report unavailable";
        } finally {
            loadingReport = false;
            saveButton.disabled = !selectedStudent || !reportSubjects.some(subject => subject.editable);
        }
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
            teacher = body.teacherProfile;
            activeYear = body.academicYear;
            activeTerm = body.term;
            state.teacherName = teacher.name || "";
            document.getElementById("term").value = activeTerm?.name || "Not set";
            document.getElementById("academicYear").value = activeYear?.label || "Not set";
            fields.forEach(field => {
                field.value = state[field.dataset.field] ?? "";
            });
            students = await window.EaglesAuth.teacherStudents();
            studentSelect.innerHTML = `<option value="">Select a learner</option>` +
                students.map(student => `<option value="${escapeHtml(student.id)}">${escapeHtml(student.fullName)} · ${escapeHtml(student.admissionNumber)}</option>`).join("");
            if (!activeYear || !activeTerm) {
                reportError.textContent = "An active academic year and term must be set by an administrator before results can be entered.";
            }
            saveState.textContent = `${students.length} current learners available`;
            renderEditor();
            renderPreview();
        } catch (error) {
            reportError.textContent = error.message || "Teacher workspace could not be loaded.";
            saveState.textContent = "Workspace unavailable";
            studentSelect.innerHTML = `<option value="">Learner list unavailable</option>`;
            saveButton.disabled = true;
        }
    }

    fields.forEach(field => {
        field.addEventListener("input", () => {
            state[field.dataset.field] = field.value;
            renderPreview();
        });
        if (field.tagName === "SELECT") {
            field.addEventListener("change", () => {
                state[field.dataset.field] = field.value;
                renderPreview();
            });
        }
    });
    studentSelect.addEventListener("change", () => loadStudentReport(studentSelect.value));
    editor.addEventListener("input", event => {
        const input = event.target.closest("[data-subject]");
        if (!input) return;
        const subject = reportSubjects.find(item => item.subjectId === input.dataset.id);
        if (!subject?.editable) return;
        subject[input.dataset.subject] = input.value;
        renderPreview();
    });

    saveButton.addEventListener("click", async () => {
        if (!selectedStudent || loadingReport) return;
        const results = reportSubjects
            .filter(subject => subject.editable && subject.mark !== "" && subject.mark !== null && subject.mark !== undefined)
            .map(subject => ({
                subjectId: subject.subjectId,
                mark: Number(subject.mark),
                position: subject.position || "",
                remark: subject.remark || ""
            }));
        if (!results.length) {
            reportError.textContent = "Enter a mark for at least one assigned subject before saving.";
            return;
        }
        if (results.some(result => !Number.isFinite(result.mark) || result.mark < 0 || result.mark > 100)) {
            reportError.textContent = "Marks must be numbers from 0 to 100.";
            return;
        }
        saveButton.disabled = true;
        reportError.textContent = "";
        saveState.textContent = "Saving results…";
        try {
            await window.EaglesAuth.saveTeacherResults(selectedStudent.id, results);
            await loadStudentReport(selectedStudent.id);
            saveState.textContent = "Results saved";
        } catch (error) {
            reportError.textContent = error.message || "Results could not be saved.";
            saveState.textContent = "Save failed";
        } finally {
            saveButton.disabled = !selectedStudent || !reportSubjects.some(subject => subject.editable);
        }
    });

    document.getElementById("printButton").addEventListener("click", () => window.print());

    const reportSidebar = document.getElementById("reportSidebar");
    const menuButton = document.getElementById("menuButton");
    const sidebarScrim = document.getElementById("sidebarScrim");
    function setMenuOpen(open) {
        reportSidebar.classList.toggle("open", open);
        menuButton.setAttribute("aria-expanded", String(open));
        menuButton.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
        sidebarScrim.hidden = !open;
    }
    menuButton.addEventListener("click", () => setMenuOpen(menuButton.getAttribute("aria-expanded") !== "true"));
    sidebarScrim.addEventListener("click", () => setMenuOpen(false));
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") setMenuOpen(false);
    });

    initialize();
})();
