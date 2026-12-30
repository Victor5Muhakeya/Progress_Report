(() => {
    document.body.inert = true;
    let overviewStats = null;
    let overviewStatsError = null;
    if (window.EaglesAuth) {
        window.EaglesAuth.me().then(({ response, body }) => {
            if (!response.ok || body?.user?.role !== "admin") {
                window.EaglesAuth.clear();
                window.location.replace("login.html");
                return;
            }
            const user = body.user;
            document.getElementById("adminName").textContent = user.name || user.email;
            document.getElementById("adminEmail").textContent = user.email;
            document.body.inert = false;
            window.EaglesAuth.dashboardStats().then(stats => {
                overviewStats = stats;
                if (activeView === "overview") render();
            }).catch(error => {
                overviewStatsError = error;
                if (activeView === "overview") render();
            });
        }).catch(() => {
            window.EaglesAuth.clear();
            window.location.replace("login.html");
        });
    }

    function renderTeacherClassOptions(selectedClassId = "") {
        return teacherClasses.filter(item => item.isActive).map(item => `
            <option value="${esc(item.id)}" ${selectedClassId === item.id ? "selected" : ""}>
                Form ${esc(item.formNumber)}${item.stream ? ` · ${esc(item.stream)}` : ""}
            </option>`).join("");
    }

    const content = document.getElementById("content");
    const dialog = document.getElementById("recordDialog");
    const form = document.getElementById("recordForm");
    const formFields = document.getElementById("formFields");
    const formError = document.getElementById("formError");
    const toast = document.getElementById("toast");
    const deleteDialog = document.getElementById("deleteDialog");
    const COLORS = ["#43815d", "#7ba66c", "#d5b44f", "#d78a4d", "#b95248"];
    let activeView = "overview";
    let academicYears = [];
    let academicTerms = [];
    let academicCalendarLoaded = false;
    let academicCalendarLoading = false;
    let academicCalendarError = null;
    let realTeachers = [];
    let teacherSubjects = [];
    let teacherClasses = [];
    let teacherRecordsLoaded = false;
    let teacherRecordsLoading = false;
    let teacherRecordsError = null;
    let studentRecords = [];
    let studentClasses = [];
    let studentRecordsLoaded = false;
    let studentRecordsLoading = false;
    let studentRecordsError = null;
    let teacherStatusFilter = "active";
    let studentStatusFilter = "active";
    let classRecords = [];
    let classRecordsLoaded = false;
    let classRecordsLoading = false;
    let classRecordsError = null;
    let studentClassFilter = "";
    let reportData = null;
    let reportFilters = { academicYearId: "", termId: "", classId: "", subjectId: "", search: "" };
    let remarksData = null;
    let remarksClasses = [];
    let remarksMetadataLoaded = false;
    let remarksMetadataLoading = false;
    let remarksMetadataError = null;
    let remarksAcademicYearId = "";
    let remarksClassId = "";
    let remarksTermId = "";
    let remarksLoading = false;
    let remarksError = null;
    let remarksRequest = 0;
    let remarksEditingKey = "";
    let remarksSavingKey = "";
    let remarksEditingClassTeacherKey = "";
    let remarksSavingClassTeacherKey = "";
    let reportSelectedKey = "";
    let reportSelectedKeys = new Set();
    let printPreviewReports = null;
    let printPreviewShowGradeSummary = false;
    let performanceReportLookup = new Map();
    let reportLoading = false;
    let reportDownloadLoading = false;
    let reportDownloadCount = 0;
    let reportError = null;
    let reportRequest = 0;
    let classTeacherAssignmentSaving = false;
    let principalRemarkSaving = false;
    let adminRecords = [];
    let adminRecordsLoaded = false;
    let adminRecordsLoading = false;
    let adminRecordsError = null;
    let toastTimer;
    let editing = null;

    const views = {
        overview: { title: "Dashboard overview", description: "A live snapshot of school statistics and saved results." },
        teachers: { title: "Teachers management", description: "Create staff profiles, assign subjects for the active term, and send Supabase email invitations." },
        admins: { title: "Administrators management", description: "Create additional administrators with the same dashboard access and manage their active status." },
        students: { title: "Students management", description: "Manage learner profiles and their single current class assignment." },
        classes: { title: "Classes management", description: "Manage classes saved in the school database." },
        subjects: { title: "Subjects management", description: "Maintain the subject catalogue and the forms in which subjects are offered." },
        years: { title: "Academic years & terms", description: "Manage academic years and reporting terms stored in the school database." },
        assignments: { title: "Teacher assignments", description: "Assign active teachers to a class, subject, and academic year." },
        marks: { title: "Remarks", description: "Select an academic year, reporting term, and class to review students and manage the Principal's remarks." },
        performance: { title: "Performance analysis", description: "Explore saved results by class, subject, and reporting period." },
        completion: { title: "Reports", description: "Review complete and incomplete student reports for every class and teacher." },
        audit: { title: "Audit logs", description: "Review recorded administrative activity." },
        settings: { title: "System settings", description: "View school configuration." }
    };

    const esc = value => String(value ?? "").replace(/[&<>"']/g, character => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[character]);
    const gradeFor = mark => mark >= 85 ? "A" : mark >= 75 ? "B" : mark >= 65 ? "C" : mark >= 50 ? "D" : "F";

    function showToast(message) {
        toast.textContent = message;
        toast.classList.add("visible");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.classList.remove("visible"), 2600);
    }

    function openDeleteConfirmation(type, record) {
        const isTeacher = type === "teacher";
        const name = isTeacher
            ? [record.firstName, record.lastName].filter(Boolean).join(" ")
            : record.fullName;
        const savedMarksCount = Number(record.savedMarksCount || 0);
        const reportsCount = Number(record.reportsCount || 0);
        const hasDependencies = savedMarksCount > 0 || reportsCount > 0;
        document.getElementById("deleteDialogTitle").textContent =
            `Delete ${name}? This cannot be undone.`;
        document.getElementById("deleteDialogMessage").textContent = hasDependencies
            ? isTeacher
                ? "This teacher has entered marks or remarks. Deactivate instead?"
                : "This student has saved results. Archive instead?"
            : "No saved results or reports reference this record.";
        const counts = document.getElementById("deleteDialogCounts");
        counts.replaceChildren();
        const entries = isTeacher
            ? [
                ["Saved marks and remarks", savedMarksCount],
                ["Assigned classes", Number(record.assignedClassesCount || 0)]
            ]
            : [
                ["Saved marks and results", savedMarksCount],
                ["Report summaries", reportsCount]
            ];
        entries.forEach(([label, count]) => {
            const item = document.createElement("li");
            item.textContent = `${label}: ${count}`;
            counts.appendChild(item);
        });
        const confirmButton = document.getElementById("confirmDeleteAction");
        confirmButton.dataset.deleteType = type;
        confirmButton.dataset.deleteId = record.id;
        confirmButton.dataset.deleteAction = hasDependencies
            ? isTeacher ? "deactivate" : "archive"
            : "delete";
        confirmButton.textContent = hasDependencies
            ? isTeacher ? "Deactivate instead" : "Archive instead"
            : "Delete permanently";
        confirmButton.classList.toggle("button-danger", !hasDependencies);
        confirmButton.classList.toggle("button-primary", hasDependencies);
        deleteDialog.showModal();
    }

    function openSubjectDeleteConfirmation(subject, counts) {
        document.getElementById("deleteDialogTitle").textContent =
            `Permanently delete ${subject.name}?`;
        document.getElementById("deleteDialogMessage").textContent =
            "This cannot be undone. Associated marks, teacher assignments, subject results, curriculum offerings, and affected cached report summaries will also be permanently deleted.";
        const entries = [
            ["Saved student marks", counts.studentSubjectMarks],
            ["Legacy teacher results", counts.teacherSubjectResults],
            ["Teacher-subject assignments", counts.teacherSubjectAssignments],
            ["Curriculum form offerings", counts.subjectFormOfferings],
            ["Affected cached report summaries", counts.studentTermReportSummaries]
        ];
        const list = document.getElementById("deleteDialogCounts");
        list.replaceChildren();
        entries.forEach(([label, count]) => {
            const item = document.createElement("li");
            item.textContent = `${label}: ${Number(count || 0)}`;
            list.appendChild(item);
        });
        const confirmButton = document.getElementById("confirmDeleteAction");
        confirmButton.dataset.deleteType = "subject";
        confirmButton.dataset.deleteId = subject.id;
        confirmButton.dataset.deleteAction = "delete";
        confirmButton.textContent = "Delete permanently";
        confirmButton.classList.add("button-danger");
        confirmButton.classList.remove("button-primary");
        deleteDialog.showModal();
    }

    async function performDeleteAction(button) {
        const { deleteType: type, deleteId: id, deleteAction: action } = button.dataset;
        const originalLabel = button.textContent;
        button.disabled = true;
        if (type === "subject") button.textContent = "Deleting…";
        try {
            if (type === "subject") {
                const result = await window.EaglesAuth.deleteSubject(id);
                subjectRecordsLoaded = false;
                subjectRecordsError = null;
                let subjectRefreshError = null;
                let statsRefreshError = null;
                try {
                    await loadSubjects();
                } catch (error) {
                    subjectRecordsError = error;
                    subjectRefreshError = error;
                }
                try {
                    await refreshDashboardStats();
                } catch (error) {
                    statsRefreshError = error;
                }
                if (activeView === "subjects") renderSubjects();
                if (deleteDialog.open) deleteDialog.close();
                const name = result.subject?.name || "Subject";
                if (subjectRefreshError) {
                    showToast(`${name} was permanently deleted, but the subject list could not be refreshed: ${subjectRefreshError.message}`);
                } else if (statsRefreshError) {
                    showToast(`${name} was permanently deleted, but dashboard statistics could not be refreshed: ${statsRefreshError.message}`);
                } else {
                    showToast(`${name} was permanently deleted.`);
                }
            } else if (type === "teacher") {
                if (action === "deactivate") await window.EaglesAuth.setTeacherActive(id, false);
                else await window.EaglesAuth.deleteTeacher(id);
                teacherRecordsLoaded = false;
                await loadTeacherRecords();
                if (teacherRecordsError) {
                    showToast(`Teacher ${action === "deactivate" ? "deactivated" : "deleted"}, but the list could not be refreshed: ${teacherRecordsError.message}`);
                } else {
                    showToast(action === "deactivate" ? "Teacher deactivated" : "Teacher deleted");
                }
                if (activeView === "teachers") renderTeachers();
            } else {
                if (action === "archive") await window.EaglesAuth.archiveStudent(id);
                else await window.EaglesAuth.deleteStudent(id);
                studentRecordsLoaded = false;
                studentRecordsError = null;
                await loadStudentRecords();
                if (activeView === "students") renderStudents();
                if (deleteDialog.open) deleteDialog.close();
                try {
                    await refreshDashboardStats();
                    showToast(action === "archive" ? "Student archived; saved results were preserved" : "Student deleted");
                } catch (error) {
                    showToast(`Student ${action === "archive" ? "archived" : "deleted"}, but dashboard statistics could not be refreshed: ${error.message}`);
                }
            }
            if (deleteDialog.open) deleteDialog.close();
        } catch (error) {
            showToast(error.message || "The record could not be removed.");
            button.disabled = false;
            if (type === "teacher") {
                teacherRecordsLoaded = false;
                loadTeacherRecords();
            } else if (type === "student") {
                studentRecordsLoaded = false;
                studentRecordsError = null;
                renderStudents();
            }
        } finally {
            button.disabled = false;
            if (type === "subject") button.textContent = originalLabel;
        }
    }

    function heading(view, action = "") {
        const info = views[view];
        return `<div class="page-heading"><div><p class="eyebrow">Eagles Rising High School</p><h1>${esc(info.title)}</h1><p>${esc(info.description)}</p></div>${action}</div>`;
    }

    function statCard(label, value, note, icon) {
        return `<article class="stat-card"><div class="stat-top"><span>${esc(label)}</span><span class="stat-icon" aria-hidden="true">${icon}</span></div><strong class="stat-number">${esc(value)}</strong><div class="stat-sub">${esc(note)}</div></article>`;
    }

    function panel(title, note, body, extraClass = "") {
        return `<section class="panel ${extraClass}"><div class="panel-heading"><div><h2>${esc(title)}</h2>${note ? `<p>${esc(note)}</p>` : ""}</div></div>${body}</section>`;
    }

    function average(values) {
        return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    }

    function svgBars(items, options = {}) {
        if (!items.length) return `<div class="empty-state"><strong>No results to chart</strong>No saved results match the current filters.</div>`;
        const width = 620;
        const height = 220;
        const left = 35;
        const bottom = 43;
        const top = 14;
        const plotHeight = height - top - bottom;
        const step = (width - left - 12) / items.length;
        const lines = [0, 25, 50, 75, 100].map(value => {
            const y = top + plotHeight * (1 - value / 100);
            return `<line x1="${left}" y1="${y}" x2="${width - 8}" y2="${y}" stroke="#e8ede7"/><text x="${left - 7}" y="${y + 3}" text-anchor="end">${value}%</text>`;
        }).join("");
        const bars = items.map((item, index) => {
            const value = Math.max(0, Math.min(100, item.value || 0));
            const barWidth = Math.min(44, step * .55);
            const barHeight = plotHeight * value / 100;
            const x = left + index * step + (step - barWidth) / 2;
            const y = top + plotHeight - barHeight;
            const label = item.label.length > 13 ? `${item.label.slice(0, 12)}…` : item.label;
            return `<g><title>${esc(item.label)}: ${value.toFixed(1)}%</title><rect x="${x}" y="${y}" width="${barWidth}" height="${barHeight}" rx="3" fill="${COLORS[index % COLORS.length]}"/><text x="${x + barWidth / 2}" y="${Math.max(top + 10, y - 5)}" text-anchor="middle">${Math.round(value)}%</text><text x="${x + barWidth / 2}" y="${height - 13}" text-anchor="middle">${esc(label)}</text></g>`;
        }).join("");
        return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(options.label || "Bar chart")}">${lines}${bars}</svg>`;
    }

    function donutChart(counts) {
        const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
        if (!total) return `<div class="empty-state"><strong>No marks recorded</strong>Grade distribution will appear here.</div>`;
        let angle = -Math.PI / 2;
        const radius = 72;
        const paths = Object.entries(counts).map(([grade, count], index) => {
            if (!count) return "";
            const next = angle + count / total * Math.PI * 2;
            const startX = 105 + radius * Math.cos(angle);
            const startY = 100 + radius * Math.sin(angle);
            const endX = 105 + radius * Math.cos(next);
            const endY = 100 + radius * Math.sin(next);
            const largeArc = next - angle > Math.PI ? 1 : 0;
            const middleX = 105 + radius * Math.cos(angle + Math.PI);
            const middleY = 100 + radius * Math.sin(angle + Math.PI);
            const arc = count === total
                ? `M ${startX} ${startY} A ${radius} ${radius} 0 0 1 ${middleX} ${middleY} A ${radius} ${radius} 0 0 1 ${startX} ${startY}`
                : `M ${startX} ${startY} A ${radius} ${radius} 0 ${largeArc} 1 ${endX} ${endY}`;
            const path = `<path d="${arc}" fill="none" stroke="${COLORS[index]}" stroke-width="22"><title>${grade}: ${count}</title></path>`;
            angle = next;
            return path;
        }).join("");
        const legend = Object.entries(counts).map(([grade, count], index) =>
            `<span class="legend-item"><i class="legend-swatch" style="background:${COLORS[index]}"></i>${grade} · ${count}</span>`).join("");
        return `<svg class="chart" style="max-width:250px;min-height:180px;margin:auto" viewBox="0 0 210 200" role="img" aria-label="Grade distribution donut chart">${paths}<text x="105" y="98" text-anchor="middle" style="font-size:22px;font-weight:700;fill:#19332f">${total}</text><text x="105" y="116" text-anchor="middle">results</text></svg><div class="chart-legend">${legend}</div>`;
    }

    function renderOverview() {
        const stats = overviewStats;
        const unavailableNote = overviewStatsError
            ? "Live statistics could not be loaded"
            : "Loading live statistics…";
        const statsNote = overviewStats ? "From the school database" : unavailableNote;
        content.innerHTML = `${heading("overview")}
            ${overviewStatsError ? `<p class="form-error" role="alert">${esc(overviewStatsError.message)}</p>` : ""}
            <section class="stats-grid" aria-label="School statistics">
                ${statCard("Total students", stats?.totalStudents ?? "—", statsNote, "♧")}
                ${statCard("Active teachers", stats?.activeTeachers ?? "—", statsNote, "♙")}
                ${statCard("Active classes", stats?.activeClasses ?? "—", statsNote, "▤")}
                ${statCard("Active subjects", stats?.activeSubjects ?? "—", statsNote, "▧")}
                ${statCard("Active year", stats?.academicYear || "No active year", statsNote, "◷")}
                ${statCard("Active term", stats?.reportingTerm || "No active term", stats?.reportingTerm ? "Open for mark entry" : statsNote, "◷")}
                ${statCard("Total mark rows", stats?.totalMarkRows ?? "—", statsNote, "✎")}
                ${statCard("Completed reports", stats?.reportsComplete ?? "—", "All assigned class subjects have marks", "✓")}
                ${statCard("Incomplete reports", stats?.reportsPending ?? "—", "At least one assigned subject is missing", "…")}
            </section>
            <section class="panel">
                <div class="panel-heading"><div><h2>Performance analysis</h2><p>Charts and results are based on saved student reports.</p></div><a class="button button-outline" href="analysis.html">Open analysis</a></div>
                <p>Review saved marks and completed or incomplete student reports.</p>
            </section>`;
    }

    function statusPill(value, active = value) {
        const text = typeof value === "boolean" ? (value ? "Active" : "Inactive") : value;
        const css = typeof active === "boolean" ? (active ? "active" : "inactive") : String(active).toLowerCase();
        return `<span class="status-pill ${esc(css)}">${esc(text)}</span>`;
    }

    function renderTable(rows, columns, emptyTitle = "No records found") {
        if (!rows.length) return `<div class="empty-state"><strong>${esc(emptyTitle)}</strong>Try changing the search or filters, or add a new record.</div>`;
        return `<div class="table-scroll"><table><thead><tr>${columns.map(column => `<th>${column.label}</th>`).join("")}</tr></thead><tbody>${rows.map(row =>
            `<tr>${columns.map(column => `<td>${column.render(row)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    }

    const formCatalog = {
        student: {
            title: "Student",
            fields: [
                { key: "fullName", label: "Full name", required: true },
                { key: "admissionNumber", label: "Admission number", required: true },
                { key: "gender", label: "Gender", type: "select", options: [["Female", "Female"], ["Male", "Male"], ["Other", "Other"]], required: true },
                { key: "dateOfBirth", label: "Date of birth", type: "date" },
                { key: "guardianName", label: "Guardian name" },
                { key: "guardianPhone", label: "Guardian phone" },
                { key: "classId", label: "Assign Class", type: "dynamic", source: "studentClasses", required: true }
            ]
        },
        class: {
            title: "Class",
            fields: [
                { key: "formNumber", label: "Form", type: "select", options: [[1, "Form 1"], [2, "Form 2"], [3, "Form 3"], [4, "Form 4"]], required: true },
                { key: "stream", label: "Stream (e.g. A)" },
            ]
        },
        subject: {
            title: "Subject",
            fields: [
                { key: "name", label: "Subject name", required: true },
                { key: "code", label: "Subject code", required: true },
                { key: "forms", label: "Applicable forms", type: "multiselect", options: [[1, "Form 1"], [2, "Form 2"], [3, "Form 3"], [4, "Form 4"]], required: true }
            ]
        }
    };

    function optionsFor(field, selectedValues = []) {
        if (field.source !== "studentClasses") return [];
        const activeClasses = studentClasses.map(item => [item.id, item.name]);
        const selectedInactiveClasses = classRecords
            .filter(item => !item.isActive && selectedValues.includes(item.id))
            .map(item => [item.id, `${item.name} · Archived`]);
        return [...activeClasses, ...selectedInactiveClasses];
    }

    function openForm(type, record = null) {
        editing = { type, id: record?.id || null };
        const config = formCatalog[type];
        const values = record || {};
        document.getElementById("dialogEyebrow").textContent = config.title;
        document.getElementById("dialogTitle").textContent = `${record ? "Edit" : "Add"} ${config.title.toLocaleLowerCase()}`;
        document.getElementById("saveRecordButton").textContent = record ? "Save changes" : "Save record";
        document.getElementById("saveRecordButton").disabled =
            type === "student" && studentClasses.length === 0;
        formError.textContent = "";
        formFields.innerHTML = `<div class="form-grid">${config.fields.map(field => {
            const value = values[field.key] ?? "";
            const required = field.required ? "required" : "";
            const wide = field.type === "textarea" ? "wide" : "";
            if (field.type === "select" || field.type === "dynamic" || field.type === "multiselect") {
                const selectedValues = Array.isArray(value) ? value.map(String) : [String(value)];
                const options = field.options || optionsFor(field, selectedValues);
                const placeholderOption = field.source === "studentClasses"
                    ? `<option value="" disabled ${selectedValues.includes("") ? "selected" : ""}>${studentClasses.length ? "Choose a class" : "Create a class first"}</option>`
                    : "";
                return `<div class="form-field ${wide}"><label for="field-${field.key}">${esc(field.label)}${field.required ? " *" : ""}</label><select class="form-control" id="field-${field.key}" name="${esc(field.key)}" ${field.type === "multiselect" ? "multiple size=4" : ""} ${required}>${placeholderOption}${options.map(([optionValue, label]) =>
                    `<option value="${esc(optionValue)}" ${selectedValues.includes(String(optionValue)) ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>${field.help ? `<span class="form-help">${esc(field.help)}</span>` : ""}</div>`;
            }
            if (field.type === "textarea") return `<div class="form-field wide"><label for="field-${field.key}">${esc(field.label)}</label><textarea class="form-control" id="field-${field.key}" name="${esc(field.key)}" rows="3" placeholder="${esc(field.placeholder || "")}">${esc(value)}</textarea></div>`;
            return `<div class="form-field"><label for="field-${field.key}">${esc(field.label)}${field.required ? " *" : ""}</label><input class="form-control" id="field-${field.key}" name="${esc(field.key)}" type="${esc(field.type || "text")}" value="${esc(value)}" ${field.min !== undefined ? `min="${field.min}"` : ""} ${field.max !== undefined ? `max="${field.max}"` : ""} ${field.step !== undefined ? `step="${field.step}"` : ""} placeholder="${esc(field.placeholder || "")}" ${required}>${field.help ? `<span class="form-help">${esc(field.help)}</span>` : ""}</div>`;
        }).join("")}</div>`;
        dialog.showModal();
        formFields.querySelector("input,select,textarea")?.focus();
    }

    function formValues() {
        const values = {};
        for (const field of formCatalog[editing.type].fields) {
            const element = form.elements.namedItem(field.key);
            if (element instanceof HTMLSelectElement && element.multiple) {
                values[field.key] = [...element.selectedOptions].map(option =>
                    field.key === "forms" ? Number(option.value) : option.value);
            } else if (element instanceof HTMLInputElement && element.type === "number") {
                values[field.key] = element.value === "" ? "" : Number(element.value);
            } else if (element && (element.value === "true" || element.value === "false")) {
                values[field.key] = element.value === "true";
            } else {
                values[field.key] = element?.value.trim() ?? "";
            }
        }
        return values;
    }

    function validateForm(type, values, editingId) {
        const fields = formCatalog[type]?.fields || [];
        const required = fields.filter(field => field.required);
        for (const field of required) {
            if (values[field.key] === "" || values[field.key] === undefined || (Array.isArray(values[field.key]) && !values[field.key].length)) {
                return `${field.label} is required.`;
            }
        }
        if (type === "class") {
            values.stream = values.stream.toUpperCase();
            if (classRecords.some(item =>
                item.id !== editingId &&
                Number(item.formNumber) === Number(values.formNumber) &&
                item.stream.toLowerCase() === values.stream.toLowerCase())) {
                return "A class with this form and stream already exists.";
            }
            values.formNumber = Number(values.formNumber);
        }
        return "";
    }

    async function handleFormSubmit(event) {
        event.preventDefault();
        if (event.submitter?.value !== "save") {
            dialog.close();
            return;
        }
        if (editing?.type === "calendar-year" || editing?.type === "calendar-term") {
            saveCalendarForm();
            return;
        }
        if (editing?.type === "teacher-subjects") {
            const subjectIds = selectedTeacherSubjectIds(form);
            if (!subjectIds.length) {
                formError.textContent = "Select at least one subject";
                return;
            }
            const resetPassword = form.elements.namedItem("resetPassword")?.value || "";
            if (resetPassword && (resetPassword.length < 8 || resetPassword.length > 128)) {
                formError.textContent = "Password must be between 8 and 128 characters.";
                return;
            }
            const saveButton = document.getElementById("saveRecordButton");
            saveButton.disabled = true;
            try {
                const classSelect = form.elements.namedItem("classId");
                const classId = classSelect?.selectedOptions[0]?.disabled
                    ? undefined
                    : classSelect?.value || null;
                await window.EaglesAuth.updateTeacherSubjects(
                    editing.id, subjectIds, resetPassword, classId
                );
                teacherRecordsLoaded = false;
                teacherRecordsError = null;
                dialog.close();
                showToast(resetPassword ? "Teacher updated and password reset." : "Teacher subjects updated.");
                if (activeView === "teachers") renderTeachers();
            } catch (error) {
                formError.textContent = error.message || "Teacher subjects could not be updated.";
            } finally {
                saveButton.disabled = false;
            }
            return;
        }
        const values = formValues();
        const error = validateForm(editing.type, values, editing.id);
        if (error) {
            formError.textContent = error;
            return;
        }
        if (editing.type === "class") {
            const saveButton = document.getElementById("saveRecordButton");
            const wasEditing = Boolean(editing.id);
            saveButton.disabled = true;
            let saved = false;
            try {
                const classRecord = {
                    formNumber: Number(values.formNumber),
                    stream: values.stream
                };
                if (wasEditing) await window.EaglesAuth.updateClass(editing.id, classRecord);
                else await window.EaglesAuth.createClass(classRecord);
                saved = true;
                classRecordsLoaded = false;
                studentRecordsLoaded = false;
                const refreshResults = await Promise.allSettled([
                    loadStudentRecords(), refreshDashboardStats()
                ]);
                dialog.close();
                const refreshFailure = refreshResults.find(result => result.status === "rejected");
                if (refreshFailure) {
                    classRecordsError = refreshFailure.reason;
                    studentRecordsError = refreshFailure.reason;
                    showToast(`Class ${wasEditing ? "updated" : "saved"}, but refreshed data could not be loaded: ${refreshFailure.reason.message}`);
                } else {
                    showToast(wasEditing ? "Class updated" : "Class added");
                }
                if (activeView === "classes") renderClasses();
                if (activeView === "students") renderStudents();
            } catch (saveError) {
                if (saved) {
                    dialog.close();
                    showToast(`Class saved, but refreshed data could not be loaded: ${saveError.message}`);
                    classRecordsError = saveError;
                    classRecordsLoaded = false;
                    if (activeView === "classes") renderClasses();
                } else {
                    formError.textContent = saveError.message || "Class could not be saved.";
                }
            } finally {
                saveButton.disabled = false;
            }
            return;
        }
        if (editing.type === "subject") {
            const saveButton = document.getElementById("saveRecordButton");
            saveButton.disabled = true;
            try {
                await window.EaglesAuth.createSubject({
                    name: values.name,
                    code: values.code,
                    forms: values.forms
                });
                subjectRecordsLoaded = false;
                teacherRecordsLoaded = false;
                const refreshResults = await Promise.allSettled([loadSubjects(), refreshDashboardStats()]);
                dialog.close();
                const refreshFailure = refreshResults.find(result => result.status === "rejected");
                if (refreshFailure) {
                    showToast(`Subject saved, but refreshed data could not be loaded: ${refreshFailure.reason.message}`);
                    subjectRecordsError = refreshFailure.reason;
                    subjectRecordsLoaded = false;
                } else {
                    showToast("Subject added");
                }
                if (activeView === "subjects") renderSubjects();
            } catch (saveError) {
                formError.textContent = saveError.message || "Subject could not be saved.";
            } finally {
                saveButton.disabled = false;
            }
            return;
        }
        if (editing.type === "student") {
            const saveButton = document.getElementById("saveRecordButton");
            const wasEditing = Boolean(editing.id);
            const student = {
                fullName: values.fullName,
                admissionNumber: values.admissionNumber,
                gender: values.gender,
                dateOfBirth: values.dateOfBirth || null,
                guardianName: values.guardianName,
                guardianPhone: values.guardianPhone,
                classId: values.classId
            };
            saveButton.disabled = true;
            try {
                if (wasEditing) await window.EaglesAuth.updateStudent(editing.id, student);
                else await window.EaglesAuth.createStudent(student);
                studentRecordsLoaded = false;
                const refreshResults = await Promise.allSettled([loadStudentRecords(), refreshDashboardStats()]);
                dialog.close();
                const refreshFailure = refreshResults.find(result => result.status === "rejected");
                if (refreshFailure) {
                    showToast(`Student saved, but refreshed data could not be loaded: ${refreshFailure.reason.message}`);
                    studentRecordsError = refreshFailure.reason;
                    studentRecordsLoaded = false;
                } else {
                    showToast(wasEditing ? "Student updated" : "Student added");
                }
                if (activeView === "students") renderStudents();
            } catch (saveError) {
                formError.textContent = saveError.message || "Student could not be saved.";
            } finally {
                saveButton.disabled = false;
            }
            return;
        }
        formError.textContent = "This record type is not connected to a database API.";
    }

    function renderTeachers() {
        if (!teacherRecordsLoaded && !teacherRecordsError) {
            content.innerHTML = `${heading("teachers")}<section class="panel"><p>Loading teachers, subjects and classes…</p></section>`;
            loadTeacherRecords();
            return;
        }
        if (teacherRecordsError) {
            content.innerHTML = `${heading("teachers")}<section class="panel"><h2>Teacher records unavailable</h2><p>${esc(teacherRecordsError.message)}</p><button class="button button-primary" type="button" data-teacher-retry>Retry</button></section>`;
            return;
        }

        const subjectHelp = teacherSubjects.length
            ? "Select at least one active subject."
            : "No active subjects. Create a subject first in Subjects.";
        const visibleTeachers = realTeachers.filter(teacher =>
            teacherStatusFilter === "all" ||
            (teacherStatusFilter === "active"
                ? teacher.status === "active"
                : teacher.status !== "active")
        );
        const rows = visibleTeachers.map(teacher => {
            const name = [teacher.firstName, teacher.lastName].filter(Boolean).join(" ");
            const subjects = (teacher.subjects || []).map(subject => subject.name).join(", ");
            return `<tr>
                <td><span class="primary-cell">${esc(name)}</span></td>
                <td>${esc(teacher.email)}<span class="secondary-cell">${esc(teacher.phone || "No phone recorded")}</span></td>
                <td>${esc(subjects || "No active-term subjects")}<span class="secondary-cell">${Number(teacher.savedMarksCount || 0)} saved marks · ${Number(teacher.assignedClassesCount || 0)} classes</span><span class="secondary-cell">${teacher.classId ? `Form ${esc(teacher.formNumber)}${teacher.classStream ? ` · ${esc(teacher.classStream)}` : ""} form teacher` : "No form-teacher class assigned"}</span></td>
                <td><span class="status-pill ${teacher.status === "active" ? "active" : "inactive"}">${esc(teacher.status)}</span></td>
                <td><button class="text-action" type="button" data-edit-teacher-subjects="${esc(teacher.id)}">Edit teacher</button><button class="delete-action" type="button" data-delete-teacher="${esc(teacher.id)}" aria-label="Delete ${esc(name)}" title="Delete teacher">🗑</button><button class="text-action" type="button" data-resend-teacher-invite="${esc(teacher.id)}">Resend Invite</button>${teacher.status !== "active" ? `<button class="text-action" type="button" data-activate-teacher="${esc(teacher.id)}">Activate</button>` : ""}</td>
            </tr>`;
        }).join("");
        content.innerHTML = `${heading("teachers")}
            <section class="panel" aria-labelledby="createTeacherHeading">
                <div class="panel-heading"><div><h2 id="createTeacherHeading">Add teacher</h2><p>Creates a staff profile, assigns subjects for the active year and term, and sends a sign-in link.</p></div></div>
                <form id="teacherCreateForm" novalidate>
                    <div class="form-grid">
                        <div class="form-field"><label for="teacherFirstName">First name</label><input class="form-control" id="teacherFirstName" name="firstName" required maxlength="100"></div>
                        <div class="form-field"><label for="teacherLastName">Last name</label><input class="form-control" id="teacherLastName" name="lastName" required maxlength="100"></div>
                        <div class="form-field"><label for="teacherEmail">Email</label><input class="form-control" id="teacherEmail" name="email" type="email" required maxlength="320"></div>
                        <div class="form-field"><label for="teacherPhone">Phone</label><input class="form-control" id="teacherPhone" name="phone" type="tel" maxlength="64"></div>
                        <div class="form-field"><label for="teacherClassId">Form / class teacher</label><select class="form-control" id="teacherClassId" name="classId"><option value="">No form-teacher assignment</option>${renderTeacherClassOptions()}</select><small class="form-help">Assigns this teacher to the selected class for the active year and term.</small></div>
                        <fieldset class="form-field wide subject-field">
                            <legend>Subjects *</legend>
                            <div class="subject-checkbox-list" role="group" aria-label="Active subjects">
                                ${renderSubjectCheckboxes(teacherSubjects, new Set(), new Set(), "create-teacher-subject")}
                            </div>
                            <small class="form-help">${esc(subjectHelp)}</small>
                        </fieldset>
                        <div class="form-field"><label for="teacherStatus">Status</label><select class="form-control" id="teacherStatus" name="status"><option value="active">Active</option><option value="inactive">Inactive</option></select></div>
                    </div>
                    <p class="form-error" id="teacherFormError" role="alert"></p>
                    <button class="button button-primary" type="submit" ${teacherSubjects.length ? "" : "disabled"}>Create teacher &amp; send invite</button>
                </form>
            </section>
            <section class="section-heading"><h2>Teacher records</h2><span class="section-note">${visibleTeachers.length} teachers</span></section>
            <div class="toolbar"><select class="filter-select" data-teacher-status-filter aria-label="Filter teachers by status"><option value="active" ${teacherStatusFilter === "active" ? "selected" : ""}>Active</option><option value="archived" ${teacherStatusFilter === "archived" ? "selected" : ""}>Archived</option><option value="all" ${teacherStatusFilter === "all" ? "selected" : ""}>All</option></select></div>
            <div class="table-card"><div class="table-scroll"><table>
                <thead><tr><th>Teacher</th><th>Email &amp; phone</th><th>Active-term subjects</th><th>Status</th><th></th></tr></thead>
                <tbody>${rows || `<tr><td class="empty-state" colspan="5">${visibleTeachers.length ? "No teacher records yet." : "No teachers match this status filter."}</td></tr>`}</tbody>
            </table></div></div>`;
    }

    function renderAdmins() {
        if (!adminRecordsLoaded && !adminRecordsError) {
            content.innerHTML = `${heading("admins")}<section class="panel"><p>Loading administrators…</p></section>`;
            loadAdminRecords();
            return;
        }
        if (adminRecordsError) {
            content.innerHTML = `${heading("admins")}<section class="panel"><h2>Administrators unavailable</h2><p>${esc(adminRecordsError.message)}</p><button class="button button-primary" type="button" data-admin-retry>Retry</button></section>`;
            return;
        }
        const rows = adminRecords.map(admin => `<tr>
            <td><span class="primary-cell">${esc(admin.displayName || "Administrator")}</span></td>
            <td>${esc(admin.email)}</td>
            <td><span class="status-pill ${admin.isActive ? "active" : "inactive"}">${admin.isActive ? "active" : "inactive"}</span></td>
            <td>${admin.passwordSet
                ? `<span class="status-pill active">password set</span>`
                : `<span class="status-pill inactive">invite pending</span>`}</td>
            <td>
                ${admin.passwordSet ? "" : `<button class="text-action" type="button" data-admin-resend-invite="${esc(admin.id)}" data-admin-email="${esc(admin.email)}">Resend invite</button>`}
                ${admin.isActive
                    ? `<button class="text-action" type="button" data-admin-deactivate="${esc(admin.id)}">Deactivate</button>`
                    : `<button class="text-action" type="button" data-admin-activate="${esc(admin.id)}">Activate</button>`}
            </td>
        </tr>`).join("");
        content.innerHTML = `${heading("admins")}
            <section class="panel" aria-labelledby="createAdminHeading">
                <div class="panel-heading"><div><h2 id="createAdminHeading">Add administrator</h2><p>Creates an administrator account with the same dashboard access and sends a sign-in link by email.</p></div></div>
                <form id="adminCreateForm" novalidate>
                    <div class="form-grid">
                        <div class="form-field"><label for="adminFirstName">First name</label><input class="form-control" id="adminFirstName" name="firstName" required maxlength="100"></div>
                        <div class="form-field"><label for="adminLastName">Last name</label><input class="form-control" id="adminLastName" name="lastName" required maxlength="100"></div>
                        <div class="form-field"><label for="adminEmail">Email</label><input class="form-control" id="adminEmail" name="email" type="email" required maxlength="320"></div>
                        <div class="form-field"><label for="adminPhone">Phone</label><input class="form-control" id="adminPhone" name="phone" type="tel" maxlength="64"></div>
                    </div>
                    <p class="form-error" id="adminFormError" role="alert"></p>
                    <button class="button button-primary" type="submit">Create administrator &amp; send invite</button>
                </form>
            </section>
            <section class="section-heading"><h2>Administrators</h2><span class="section-note">${adminRecords.length} accounts</span></section>
            <div class="table-card"><div class="table-scroll"><table>
                <thead><tr><th>Administrator</th><th>Email</th><th>Status</th><th>Password</th><th></th></tr></thead>
                <tbody>${rows || '<tr><td class="empty-state" colspan="5">No administrator accounts yet.</td></tr>'}</tbody>
            </table></div></div>`;
    }

    async function loadAdminRecords() {
        if (adminRecordsLoading) return;
        adminRecordsLoading = true;
        adminRecordsError = null;
        try {
            adminRecords = await window.EaglesAuth.admins();
            adminRecordsLoaded = true;
        } catch (error) {
            adminRecordsError = error;
        } finally {
            adminRecordsLoading = false;
            if (activeView === "admins") renderAdmins();
        }
    }

    async function createAdminFromForm(event) {
        event.preventDefault();
        const form = event.target;
        const errorElement = document.getElementById("adminFormError");
        const submitButton = form.querySelector("button[type='submit']");
        const values = {
            firstName: form.elements.namedItem("firstName").value.trim(),
            lastName: form.elements.namedItem("lastName").value.trim(),
            email: form.elements.namedItem("email").value.trim(),
            phone: form.elements.namedItem("phone").value.trim()
        };
        if (!values.firstName || !values.lastName || !values.email) {
            errorElement.textContent = "First name, last name and email are required.";
            return;
        }
        errorElement.textContent = "";
        submitButton.disabled = true;
        try {
            const result = await window.EaglesAuth.createAdmin(values);
            adminRecordsLoaded = false;
            form.reset();
            await loadAdminRecords();
            if (result.emailSent === false) {
                showToast(`Admin created but invite email failed - Resend invite. ${result.emailError || ""}`);
            } else {
                showToast(result.message || "Administrator created.");
            }
        } catch (error) {
            errorElement.textContent = error.message || "Administrator could not be created.";
        } finally {
            submitButton.disabled = false;
        }
    }

    function openTeacherSubjectEditor(teacher) {
        editing = { type: "teacher-subjects", id: teacher.id };
        document.getElementById("dialogEyebrow").textContent = "Edit teacher";
        document.getElementById("dialogTitle").textContent = `Edit ${[teacher.firstName, teacher.lastName].filter(Boolean).join(" ")}`;
        document.getElementById("saveRecordButton").textContent = "Save changes";
        formError.textContent = "";
        const selectedIds = new Set((teacher.subjects || []).map(subject => subject.id));
        const available = [...teacherSubjects];
        (teacher.subjects || []).forEach(subject => {
            if (!available.some(item => item.id === subject.id)) available.push(subject);
        });
        document.getElementById("saveRecordButton").disabled = available.length === 0;
        const activeIds = new Set(teacherSubjects.map(subject => subject.id));
        const inactiveIds = new Set(available.filter(subject => !activeIds.has(subject.id)).map(subject => subject.id));
        const selectedClassOption = teacher.classId && !teacherClasses.some(item =>
            item.id === teacher.classId && item.isActive
        ) ? `<option value="${esc(teacher.classId)}" selected disabled>${esc(teacher.className || "Unavailable class")} (inactive)</option>` : "";
        formFields.innerHTML = `<div class="form-grid"><div class="form-field">
            <label for="editTeacherClassId">Form / class teacher</label>
            <select class="form-control" id="editTeacherClassId" name="classId">
                <option value="">No form-teacher assignment</option>${selectedClassOption}${renderTeacherClassOptions(teacher.classId)}
            </select>
            <span class="form-help">The teacher can view reports and save class-teacher remarks for this class in the active period.</span>
        </div><fieldset class="form-field wide subject-field">
            <legend>Subjects taught *</legend>
            <div class="subject-checkbox-list" role="group" aria-label="Teacher subjects">
                ${renderSubjectCheckboxes(available, selectedIds, inactiveIds, "edit-teacher-subject")}
            </div>
            <span class="form-help">Current assignments are preselected.</span>
        </fieldset><div class="form-field wide">
            <label for="teacher-reset-password">Reset password (optional)</label>
            <input class="form-control" id="teacher-reset-password" name="resetPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128">
            <span class="form-help">Leave blank to keep the current password.</span>
        </div></div>`;
        dialog.showModal();
    }

    function renderSubjectCheckboxes(subjects, selectedIds, inactiveIds, idPrefix) {
        return subjects.map(subject => {
            const id = `${idPrefix}-${subject.id}`;
            const inactive = inactiveIds.has(subject.id) ? " · Inactive" : "";
            return `<label class="subject-option" for="${esc(id)}">
                <input id="${esc(id)}" type="checkbox" name="subjectIds" value="${esc(subject.id)}" ${selectedIds.has(subject.id) ? "checked" : ""}>
                <span>${esc(subject.name)}${subject.code ? ` · ${esc(subject.code)}` : ""}${inactive}</span>
            </label>`;
        }).join("");
    }

    function selectedTeacherSubjectIds(formElement) {
        return [...formElement.querySelectorAll('input[name="subjectIds"]:checked')]
            .map(input => input.value);
    }

    function loadTeacherRecords() {
        if (teacherRecordsLoading) return;
        teacherRecordsLoading = true;
        teacherRecordsError = null;
        return Promise.all([
            window.EaglesAuth.teachers(),
            window.EaglesAuth.subjects(),
            window.EaglesAuth.adminClasses()
        ])
            .then(([teachers, subjects, classes]) => {
                realTeachers = teachers;
                teacherSubjects = subjects;
                teacherClasses = classes;
                teacherRecordsLoaded = true;
            })
            .catch(error => {
                teacherRecordsError = error;
            })
            .finally(() => {
                teacherRecordsLoading = false;
                if (activeView === "teachers") renderTeachers();
            });
    }

    async function createTeacherFromForm(event) {
        event.preventDefault();
        const formElement = event.target?.id === "teacherCreateForm"
            ? event.target
            : document.getElementById("teacherCreateForm");
        if (!formElement) {
            console.error("Teacher creation form could not be found.");
            return;
        }
        const errorElement = document.getElementById("teacherFormError");
        const submitButton = formElement.querySelector("[type='submit']");
        errorElement.textContent = "";
        const subjectIds = selectedTeacherSubjectIds(formElement);
        if (!subjectIds.length) {
            errorElement.textContent = "Select at least one subject";
            return;
        }
        if (typeof formElement.reportValidity === "function") {
            if (!formElement.reportValidity()) return;
        } else if (typeof formElement.checkValidity === "function") {
            if (!formElement.checkValidity()) return;
        } else {
            console.error("Teacher creation form does not support validity checks.");
            return;
        }
        const formData = new FormData(formElement);
        submitButton.disabled = true;
        try {
            const result = await window.EaglesAuth.createTeacher({
                firstName: formData.get("firstName"),
                lastName: formData.get("lastName"),
                email: formData.get("email"),
                phone: formData.get("phone"),
                classId: formData.get("classId") || null,
                subjectIds,
                status: formData.get("status")
            });
            if (result.emailSent === false) {
                const message = `Teacher created, but sign-in link could not be sent: ${result.emailError || "Unknown Supabase Auth error."}`;
                errorElement.textContent = message;
                showToast(message);
            } else {
                showToast(result.message || "Invite email sent.");
            }
            await refreshDashboardStats();
            teacherRecordsLoaded = false;
            teacherRecordsError = null;
            renderTeachers();
        } catch (error) {
            errorElement.textContent = error.message || "Teacher could not be created.";
            showToast(error.message || "Teacher could not be created.");
            teacherRecordsLoaded = false;
            loadTeacherRecords();
        } finally {
            submitButton.disabled = false;
        }
    }

    async function loadStudentRecords() {
        const [students, classes, allClasses] = await Promise.all([
            window.EaglesAuth.students(),
            window.EaglesAuth.classes(),
            window.EaglesAuth.adminClasses()
        ]);
        studentRecords = students;
        studentClasses = classes;
        classRecords = allClasses;
        studentRecordsLoaded = true;
        classRecordsLoaded = true;
        studentRecordsError = null;
        classRecordsError = null;
    }

    function renderStudents() {
        if (!studentRecordsLoaded && !studentRecordsError) {
            content.innerHTML = `${heading("students")}<section class="panel"><p>Loading students…</p></section>`;
            if (!studentRecordsLoading) {
                studentRecordsLoading = true;
                loadStudentRecords().catch(error => {
                    studentRecordsError = error;
                }).finally(() => {
                    studentRecordsLoading = false;
                    if (activeView === "students") renderStudents();
                });
            }
            return;
        }
        if (studentRecordsError) {
            content.innerHTML = `${heading("students")}<section class="panel"><h2>Student records unavailable</h2><p>${esc(studentRecordsError.message)}</p><button class="button button-primary" type="button" data-student-retry>Retry</button></section>`;
            return;
        }
        const statusStudents = studentRecords.filter(student =>
            studentStatusFilter === "all" ||
            (studentStatusFilter === "active"
                ? student.status === "active"
                : student.status === "archived")
        );
        const visibleStudents = statusStudents.filter(student =>
            !studentClassFilter || student.classId === studentClassFilter);
        const classOptions = classRecords.map(group =>
            `<option value="${esc(group.id)}" ${studentClassFilter === group.id ? "selected" : ""}>${esc(group.name)}${group.isActive ? "" : " · Archived"}</option>`
        ).join("");
        const rows = visibleStudents.map(student => `<tr>
            <td><span class="primary-cell">${esc(student.fullName)}</span><span class="secondary-cell">${esc(student.admissionNumber)}</span></td>
            <td>${esc(student.className || "Unassigned")}</td>
            <td>${esc(student.guardianName || "—")}<span class="secondary-cell">${esc(student.guardianPhone || "")}</span></td>
            <td><span class="status-pill ${student.status === "active" ? "active" : "inactive"}">${esc(student.status)}</span></td>
            <td><button class="text-action" type="button" data-student-edit="${esc(student.id)}">Edit</button><button class="delete-action" type="button" data-delete-student="${esc(student.id)}" aria-label="Delete ${esc(student.fullName)}" title="Delete student">🗑</button></td>
        </tr>`).join("");
        content.innerHTML = `${heading("students")}
            <section class="panel">
                <div class="panel-heading"><div><h2>Student records</h2><p>Assign each student to one class for the active academic year.</p></div><button class="button button-primary" type="button" data-student-add ${studentClasses.length ? "" : "disabled"}>Add student</button></div>
                ${studentClasses.length ? "" : '<p class="form-help">Create a class first in Classes before adding students.</p>'}
                <div class="toolbar"><div class="toolbar-start"><select class="filter-select" data-student-status-filter aria-label="Filter students by status"><option value="active" ${studentStatusFilter === "active" ? "selected" : ""}>Active</option><option value="archived" ${studentStatusFilter === "archived" ? "selected" : ""}>Archived</option><option value="all" ${studentStatusFilter === "all" ? "selected" : ""}>All</option></select><select class="filter-select" id="studentClassFilter" aria-label="Filter students by class"><option value="">All classes</option>${classOptions}</select></div></div>
                <div class="table-card"><div class="table-scroll"><table>
                    <thead><tr><th>Student</th><th>Class</th><th>Guardian</th><th>Status</th><th></th></tr></thead>
                    <tbody>${rows || `<tr><td class="empty-state" colspan="5">${visibleStudents.length ? "No student records yet." : "No students match these filters."}</td></tr>`}</tbody>
                </table></div></div>
            </section>`;
        document.getElementById("studentClassFilter").addEventListener("change", event => {
            studentClassFilter = event.currentTarget.value;
            renderStudents();
        });
    }

    function renderClasses() {
        if (!classRecordsLoaded && !classRecordsError) {
            content.innerHTML = `${heading("classes")}<section class="panel"><p>Loading classes…</p></section>`;
            if (!classRecordsLoading) {
                classRecordsLoading = true;
                loadStudentRecords().catch(error => {
                    classRecordsError = error;
                }).finally(() => {
                    classRecordsLoading = false;
                    if (activeView === "classes") renderClasses();
                });
            }
            return;
        }
        if (classRecordsError) {
            content.innerHTML = `${heading("classes")}<section class="panel"><h2>Class records unavailable</h2><p>${esc(classRecordsError.message)}</p><button class="button button-primary" type="button" data-class-retry>Retry</button></section>`;
            return;
        }
        const rows = classRecords.map(group => `<tr>
            <td><span class="primary-cell">${esc(group.name)}</span><span class="secondary-cell">Form ${esc(group.formNumber)}${group.stream ? ` · ${esc(group.stream)}` : ""}</span></td>
            <td>${studentRecords.filter(student => student.classId === group.id).length}</td>
            <td><span class="status-pill ${group.isActive ? "active" : "inactive"}">${group.isActive ? "Active" : "Archived"}</span></td>
            <td><button class="text-action" type="button" data-class-edit="${esc(group.id)}">Edit</button>${group.isActive ? ` <button class="text-action danger" type="button" data-class-archive="${esc(group.id)}">Archive</button>` : ""}</td>
        </tr>`).join("");
        content.innerHTML = `${heading("classes")}
            <section class="panel">
                <div class="panel-heading"><div><h2>Classes</h2><p>Classes are stored in the school database. Archiving preserves student and teacher history.</p></div><button class="button button-primary" type="button" data-class-add>Add class</button></div>
                <div class="table-card"><div class="table-scroll"><table>
                    <thead><tr><th>Class</th><th>Students</th><th>Status</th><th></th></tr></thead>
                    <tbody>${rows || `<tr><td class="empty-state" colspan="4">No classes yet. Add a class to get started.</td></tr>`}</tbody>
                </table></div></div>
            </section>`;
    }

    let subjectRecords = [];
    let subjectRecordsLoaded = false;
    let subjectRecordsLoading = false;
    let subjectRecordsError = null;

    async function loadSubjects() {
        subjectRecords = await window.EaglesAuth.adminSubjects();
        subjectRecordsLoaded = true;
        subjectRecordsError = null;
    }

    function renderSubjects() {
        if (!subjectRecordsLoaded && !subjectRecordsError) {
            content.innerHTML = `${heading("subjects")}<section class="panel"><p>Loading subjects…</p></section>`;
            if (!subjectRecordsLoading) {
                subjectRecordsLoading = true;
                loadSubjects().catch(error => {
                    subjectRecordsError = error;
                }).finally(() => {
                    subjectRecordsLoading = false;
                    if (activeView === "subjects") renderSubjects();
                });
            }
            return;
        }
        if (subjectRecordsError) {
            content.innerHTML = `${heading("subjects")}<section class="panel"><h2>Subject records unavailable</h2><p>${esc(subjectRecordsError.message)}</p><button class="button button-primary" type="button" data-subject-retry>Retry</button></section>`;
            return;
        }
        const rows = subjectRecords.map(subject => `<tr>
            <td><span class="primary-cell">${esc(subject.name)}</span></td>
            <td>${esc(subject.code || "—")}</td>
            <td>${esc((subject.forms || []).map(number => `F${number}`).join(", ") || "—")}</td>
            <td><span class="status-pill ${subject.isActive ? "active" : "inactive"}">${subject.isActive ? "Active" : "Inactive"}</span></td>
            <td><button class="button button-danger subject-delete-button" type="button" data-subject-delete="${esc(subject.id)}">Delete</button></td>
        </tr>`).join("");
        content.innerHTML = `${heading("subjects")}
            <section class="panel">
                <div class="panel-heading"><div><h2>Subject catalogue</h2><p>Active subjects are available for teacher assignments.</p></div><button class="button button-primary" type="button" data-subject-add>Add subject</button></div>
                <div class="table-card"><div class="table-scroll"><table>
                    <thead><tr><th>Subject</th><th>Code</th><th>Forms</th><th>Status</th><th>Actions</th></tr></thead>
                    <tbody>${rows || `<tr><td class="empty-state" colspan="5">No subjects yet. Add a subject to get started.</td></tr>`}</tbody>
                </table></div></div>
            </section>`;
    }

    async function fetchAcademicCalendar() {
        const [years, terms] = await Promise.all([
            window.EaglesAuth.academicYears(),
            window.EaglesAuth.terms()
        ]);
        academicYears = years;
        academicTerms = terms;
        academicCalendarLoaded = true;
        academicCalendarError = null;
    }

    function loadAcademicCalendar() {
        if (academicCalendarLoading) return;
        academicCalendarLoading = true;
        academicCalendarError = null;
        content.innerHTML = `${heading("years")}<section class="panel"><p>Loading academic years and terms…</p></section>`;
        fetchAcademicCalendar().catch(error => {
            academicCalendarError = error;
            academicCalendarLoaded = false;
        }).finally(() => {
            academicCalendarLoading = false;
            if (activeView === "years") renderYears();
        });
    }

    function renderYears() {
        if (!academicCalendarLoaded) {
            if (academicCalendarError) {
                content.innerHTML = `${heading("years")}<section class="panel"><h2>Academic calendar unavailable</h2><p>${esc(academicCalendarError.message)}</p><button class="button button-primary" type="button" data-calendar-retry>Retry</button></section>`;
                return;
            }
            loadAcademicCalendar();
            return;
        }

        const actions = `<div class="row-actions"><button class="button button-primary" type="button" data-calendar-add="year">＋ Add year</button><button class="button button-outline" type="button" data-calendar-add="term" ${academicYears.length ? "" : "disabled"}>＋ Add term</button></div>`;
        const years = academicYears.map(year => {
            const terms = academicTerms.filter(term => term.academicYearId === year.id);
            return {
                ...year,
                termsCount: terms.length,
                termsLabel: terms.map(term => `${term.name} (${term.isActive ? "Active" : "Inactive"})`).join(", ")
            };
        });
        content.innerHTML = `${heading("years", actions)}<div class="section-note">Academic years and terms are stored in the school database. Newly created records are inactive until explicitly activated.</div><div class="section-heading"><h2>Academic years</h2></div><div class="table-card" id="yearsTable"></div>
            <div class="section-heading"><div><h2>Terms and reporting windows</h2><span class="section-note">Each academic year can have one active reporting term.</span></div></div><div class="table-card" id="termsTable"></div>`;
        document.getElementById("yearsTable").innerHTML = renderTable(years, [
            { label: "Academic year", render: row => `<span class="primary-cell">${esc(row.label)}</span><span class="secondary-cell">${esc(row.startsOn || "Dates not set")} – ${esc(row.endsOn || "Dates not set")}</span>` },
            { label: "Terms", render: row => `${row.termsCount}<span class="secondary-cell">${esc(row.termsLabel || "No terms")}</span>` },
            { label: "Status", render: row => statusPill(row.isActive) },
            { label: "", render: row => row.isActive ? "" : `<button class="text-action" type="button" data-calendar-action="activate-year" data-id="${esc(row.id)}">Set active</button>` }
        ], "No academic years configured");
        document.getElementById("termsTable").innerHTML = renderTable(academicTerms.map(term => ({
            ...term,
            yearLabel: academicYears.find(year => year.id === term.academicYearId)?.label || "Unknown academic year"
        })), [
            { label: "Term", render: row => `<span class="primary-cell">${esc(row.name)}</span><span class="secondary-cell">${esc(row.yearLabel)}</span>` },
            { label: "Dates", render: row => `${esc(row.startsOn || "Not set")} – ${esc(row.endsOn || "Not set")}` },
            { label: "Status", render: row => statusPill(row.isActive ? "Active" : "Inactive", row.isActive ? "open" : "closed") },
            { label: "", render: row => `<button class="text-action" type="button" data-calendar-action="${row.isActive ? "close-term" : "activate-term"}" data-id="${esc(row.id)}">${row.isActive ? "Close" : "Set active"}</button>` }
        ], "No terms configured");
    }

    function openCalendarForm(type) {
        const isYear = type === "year";
        editing = { type: `calendar-${type}` };
        document.getElementById("dialogEyebrow").textContent = "Academic calendar";
        document.getElementById("dialogTitle").textContent = `Add ${isYear ? "academic year" : "reporting term"}`;
        document.getElementById("saveRecordButton").textContent = "Save record";
        document.getElementById("saveRecordButton").hidden = false;
        formError.textContent = "";
        const dateFields = `<div class="form-field"><label for="calendar-starts-on">Start date</label><input class="form-control" id="calendar-starts-on" name="startsOn" type="date"></div><div class="form-field"><label for="calendar-ends-on">End date</label><input class="form-control" id="calendar-ends-on" name="endsOn" type="date"></div>`;
        if (isYear) {
            formFields.innerHTML = `<div class="form-grid"><div class="form-field wide"><label for="calendar-label">Academic year label *</label><input class="form-control" id="calendar-label" name="label" required maxlength="64" placeholder="e.g. 2027 / 2028"></div>${dateFields}</div>`;
        } else {
            formFields.innerHTML = `<div class="form-grid"><div class="form-field wide"><label for="calendar-year-id">Academic year *</label><select class="form-control" id="calendar-year-id" name="academicYearId" required>${academicYears.map(year => `<option value="${esc(year.id)}">${esc(year.label)}</option>`).join("")}</select></div><div class="form-field wide"><label for="calendar-term-name">Term name *</label><input class="form-control" id="calendar-term-name" name="name" required maxlength="64" placeholder="e.g. Term 1"></div>${dateFields}</div>`;
        }
        dialog.showModal();
        formFields.querySelector("input,select")?.focus();
    }

    async function saveCalendarForm() {
        const startsOn = form.elements.namedItem("startsOn").value || null;
        const endsOn = form.elements.namedItem("endsOn").value || null;
        if (startsOn && endsOn && endsOn < startsOn) {
            formError.textContent = "The end date must be on or after the start date.";
            return;
        }
        let saved = false;
        try {
            if (editing.type === "calendar-year") {
                const label = form.elements.namedItem("label").value.trim();
                if (!label) {
                    formError.textContent = "Academic year label is required.";
                    return;
                }
                await window.EaglesAuth.createAcademicYear({ label, startsOn, endsOn });
                saved = true;
            } else {
                const name = form.elements.namedItem("name").value.trim();
                if (!name) {
                    formError.textContent = "Term name is required.";
                    return;
                }
                await window.EaglesAuth.createTerm({
                    academicYearId: form.elements.namedItem("academicYearId").value,
                    name,
                    startsOn,
                    endsOn
                });
                saved = true;
            }
            await fetchAcademicCalendar();
            await refreshDashboardStats();
            dialog.close();
            showToast("Academic calendar record added");
            render();
        } catch (error) {
            if (saved) {
                dialog.close();
                academicCalendarError = error;
                academicCalendarLoaded = false;
                showToast(`Record saved, but the calendar could not be refreshed: ${error.message}`);
                render();
            } else {
                formError.textContent = error.message;
            }
        }
    }

    async function refreshDashboardStats() {
        try {
            overviewStats = await window.EaglesAuth.dashboardStats();
            overviewStatsError = null;
        } catch (error) {
            overviewStatsError = error;
        }
        if (activeView === "overview") renderOverview();
    }

    async function handleCalendarAction(action) {
        const { calendarAction, id } = action.dataset;
        try {
            if (calendarAction === "activate-year") await window.EaglesAuth.setAcademicYearActive(id, true);
            if (calendarAction === "activate-term") await window.EaglesAuth.setTermActive(id, true);
            if (calendarAction === "close-term") await window.EaglesAuth.setTermActive(id, false);
        } catch (error) {
            showToast(error.message);
            return;
        }
        try {
            await fetchAcademicCalendar();
            await refreshDashboardStats();
            showToast("Academic calendar updated");
            render();
        } catch (error) {
            academicCalendarError = error;
            academicCalendarLoaded = false;
            showToast(`Calendar updated, but could not be refreshed: ${error.message}`);
            if (activeView === "years") renderYears();
        }
    }

    function renderAssignments() {
        content.innerHTML = `${heading("assignments")}
            <section class="panel"><h2>Class-specific assignments unavailable</h2>
                <p>Teacher subject selections are stored in the database and can be managed from Teachers. Class-specific assignment management is not connected to a live API.</p>
            </section>`;
    }

    function renderMarks() {
        renderRemarks();
    }

    function renderRemarks() {
        const yearOptions = academicYears.map(year => `
            <option value="${esc(year.id)}" ${remarksAcademicYearId === year.id ? "selected" : ""}>
                ${esc(year.label)}
            </option>`).join("");
        const terms = academicTerms.filter(term =>
            term.academicYearId === remarksAcademicYearId
        );
        const termOptions = terms.map(term => `
            <option value="${esc(term.id)}" ${remarksTermId === term.id ? "selected" : ""}>
                ${esc(term.name)}
            </option>`).join("");
        const classOptions = remarksClasses.map(group => `
            <option value="${esc(group.id)}" ${remarksClassId === group.id ? "selected" : ""}>
                ${esc(group.name)}
            </option>`).join("");
        const students = remarksData?.remarkStudents?.filter(student =>
            student.classId === remarksClassId
        ) || [];
        const rows = students.map(student => {
            const key = `${student.studentId}:${student.classId}`;
            const editingRemark = remarksEditingKey === key;
            const savingRemark = remarksSavingKey === key;
            const report = student.report;
            const reportCard = report ? `
                <div class="table-scroll principal-remark-report">
                    <table>
                        <caption class="sr-only">Subject results for ${esc(student.studentName)}</caption>
                        <thead><tr><th>Learning area</th><th>Position</th><th>Mark</th><th>Grade</th><th>Remark</th></tr></thead>
                        <tbody>${report.subjects.map(subject => `
                            <tr><td>${esc(subject.subjectName)}</td>
                                <td>${esc(subject.position ?? "—")}</td>
                                <td>${subject.mark === null ? "—" : `${esc(subject.mark)}%`}</td>
                                <td>${esc(subject.grade || "—")}</td>
                                <td>${esc(subject.remark || "—")}</td></tr>`).join("")}</tbody>
                    </table>
                </div>
                <div class="teacher-progress-report-summary">
                    <span><strong>Average</strong>${report.averageMark === null ? "—" : `${esc(report.averageMark)}%`}</span>
                    <span><strong>Overall grade</strong>${esc(report.overallGrade || "—")}</span>
                    <span><strong>Class position</strong>${esc(report.overallPosition ?? "—")}</span>
                    <span><strong>Result</strong>${esc(report.examinationStatus || "INCOMPLETE")}</span>
                </div>
                <section class="teacher-progress-remark">
                    <h3>Class Teacher's Remarks</h3>
                    ${remarksEditingClassTeacherKey === key ? `
                        <label class="sr-only" for="classTeacherRemark-${esc(student.studentId)}">
                            Class teacher's remark for ${esc(student.studentName)}
                        </label>
                        <textarea class="form-control" id="classTeacherRemark-${esc(student.studentId)}"
                            data-class-teacher-remark maxlength="2000"
                            ${remarksSavingClassTeacherKey === key ? "disabled" : ""}>${esc(student.classTeacherRemark || "")}</textarea>
                        <span data-class-teacher-remark-status role="status"></span>
                        <button class="button button-primary" type="button"
                            data-save-class-teacher-remark="${esc(key)}"
                            ${remarksSavingClassTeacherKey === key ? "disabled" : ""}>
                            ${remarksSavingClassTeacherKey === key ? "Saving…" : "Save remark"}
                        </button>
                        <button class="button button-outline" type="button"
                            data-cancel-class-teacher-remark="${esc(key)}"
                            ${remarksSavingClassTeacherKey === key ? "disabled" : ""}>Cancel</button>
                    ` : `<p>${esc(student.classTeacherRemark || "No class teacher's remark recorded.")}${report.classTeacherName
                        ? ` <small>— ${esc(report.classTeacherName)}</small>` : ""}</p>
                        <button class="button button-outline" type="button"
                            data-edit-class-teacher-remark="${esc(key)}">
                            ${student.classTeacherRemark ? "Edit class teacher remark" : "Add class teacher remark"}
                        </button>`}
                </section>`
                : `<p class="principal-remark-empty">No submitted subject marks for this student in the selected term yet.</p>`;
            return `<article class="principal-remark-student" data-principal-remark-student="${esc(key)}">
                <div class="principal-remark-student-details">
                    <strong>${esc(student.studentName)}</strong>
                    <span>${esc(student.admissionNumber)}</span>
                    ${reportCard}
                    ${student.principalRemark
                        ? `<p>${esc(student.principalRemark)}</p>`
                        : `<p class="principal-remark-empty">No Principal's remark saved.</p>`}
                </div>
                <div class="principal-remark-student-actions">
                    ${editingRemark ? `
                        <label class="sr-only" for="principalRemark-${esc(student.studentId)}">
                            Principal's remark for ${esc(student.studentName)}
                        </label>
                        <textarea class="form-control" id="principalRemark-${esc(student.studentId)}"
                            data-principal-remark maxlength="2000"
                            ${savingRemark ? "disabled" : ""}>${esc(student.principalRemark || "")}</textarea>
                        <span data-principal-remark-status role="status"></span>
                        <button class="button button-primary" type="button"
                            data-save-principal-remark="${esc(key)}"
                            ${savingRemark ? "disabled" : ""}>
                            ${savingRemark ? "Saving…" : "Save remark"}
                        </button>
                        <button class="button button-outline" type="button"
                            data-cancel-principal-remark="${esc(key)}"
                            ${savingRemark ? "disabled" : ""}>Cancel</button>
                    ` : `<button class="button button-primary" type="button"
                            data-edit-principal-remark="${esc(key)}">
                            ${student.principalRemark ? "Edit remark" : "Add remark"}
                        </button>`}
                </div>
            </article>`;
        }).join("");
        content.innerHTML = `${heading("marks")}
            <section class="panel principal-remarks-filter">
                <label for="principalRemarksYear">Academic year
                    <select class="filter-select" id="principalRemarksYear"
                        data-principal-remarks-year
                        ${!remarksMetadataLoaded || remarksMetadataLoading ? "disabled" : ""}>
                        <option value="">Select an academic year</option>${yearOptions}
                    </select>
                </label>
                <label for="principalRemarksTerm">Reporting term
                    <select class="filter-select" id="principalRemarksTerm"
                        data-principal-remarks-term
                        ${!remarksMetadataLoaded || !remarksAcademicYearId ? "disabled" : ""}>
                        <option value="">Select a term</option>${termOptions}
                    </select>
                </label>
                <label for="principalRemarksClass">Class / Form
                    <select class="filter-select" id="principalRemarksClass"
                        data-principal-remarks-class
                        ${!remarksMetadataLoaded ? "disabled" : ""}>
                        <option value="">Select a class</option>${classOptions}
                    </select>
                </label>
            </section>
            ${remarksMetadataLoading ? `<section class="panel"><p>Loading academic years, terms, and classes…</p></section>` : ""}
            ${remarksMetadataError
                ? `<section class="panel"><p class="form-error" role="alert">${esc(remarksMetadataError.message || "Academic years, terms, and classes could not be loaded.")}</p><button class="button button-outline" type="button" data-principal-remarks-retry>Retry</button></section>`
                : ""}
            ${remarksError
                ? `<section class="panel"><p class="form-error" role="alert">${esc(remarksError.message || "Students could not be loaded.")}</p><button class="button button-outline" type="button" data-principal-remarks-retry>Retry</button></section>`
                : ""}
            ${remarksLoading ? `<section class="panel"><p>Loading students…</p></section>` : ""}
            ${remarksAcademicYearId && remarksTermId && remarksClassId &&
                !remarksLoading && !remarksError && !remarksMetadataLoading &&
                !remarksMetadataError
                ? `<section class="panel principal-remarks-list">
                    <div class="panel-heading"><div><h2>Students</h2><p>${students.length} students in this class.</p></div></div>
                    ${rows || `<p class="empty-state">No students are enrolled in this class for the selected reporting period.</p>`}
                </section>`
                : ""}
            ${remarksMetadataLoaded && !remarksMetadataError &&
                (!remarksAcademicYearId || !remarksTermId || !remarksClassId) &&
                !remarksLoading
                ? `<section class="panel"><p>Select an academic year, reporting term, and class to list its students and manage Principal's remarks.</p></section>`
                : ""}`;
        if (!remarksMetadataLoaded && !remarksMetadataLoading &&
            !remarksMetadataError) loadRemarksMetadata();
    }

    async function loadRemarksMetadata() {
        remarksMetadataLoading = true;
        remarksMetadataError = null;
        if (activeView === "marks") renderRemarks();
        try {
            const [, classes] = await Promise.all([
                fetchAcademicCalendar(),
                window.EaglesAuth.adminClasses()
            ]);
            remarksClasses = classes;
            remarksMetadataLoaded = true;
            if (remarksAcademicYearId &&
                !academicYears.some(year => year.id === remarksAcademicYearId)) {
                remarksAcademicYearId = "";
                remarksTermId = "";
                remarksClassId = "";
            }
        } catch (error) {
            remarksMetadataError = error;
        } finally {
            remarksMetadataLoading = false;
            if (activeView === "marks") renderRemarks();
        }
    }

    function resetRemarksRoster() {
        remarksRequest += 1;
        remarksLoading = false;
        remarksError = null;
        remarksData = null;
        remarksEditingKey = "";
        remarksEditingClassTeacherKey = "";
        if (remarksAcademicYearId && remarksTermId && remarksClassId) {
            loadAdminRemarks();
        } else {
            renderRemarks();
        }
    }

    async function loadAdminRemarks() {
        if (!remarksAcademicYearId || !remarksTermId || !remarksClassId) return;
        const current = ++remarksRequest;
        remarksLoading = true;
        remarksError = null;
        remarksData = null;
        if (activeView === "marks") renderRemarks();
        try {
            const payload = await window.EaglesAuth.adminReports({
                academicYearId: remarksAcademicYearId,
                termId: remarksTermId,
                classId: remarksClassId
            });
            if (current !== remarksRequest) return;
            remarksData = payload;
        } catch (error) {
            if (current !== remarksRequest) return;
            remarksError = error;
        } finally {
            if (current === remarksRequest) {
                remarksLoading = false;
                if (activeView === "marks") renderRemarks();
            }
        }
    }

    function renderPerformance() {
        content.innerHTML = `${heading("performance")}
            <div class="toolbar">
                <div class="toolbar-start"><select class="filter-select" id="perfYear" aria-label="Academic year"></select><select class="filter-select" id="perfTerm" aria-label="Reporting term"></select></div>
                <div class="toolbar-end"><select class="filter-select" id="perfClass" aria-label="Class"></select><select class="filter-select" id="perfSubject" aria-label="Subject"></select></div>
            </div>
            <div id="performanceOutput"><p>Loading saved results…</p></div>`;
        const yearSelect = document.getElementById("perfYear");
        const termSelect = document.getElementById("perfTerm");
        const classSelect = document.getElementById("perfClass");
        const subjectSelect = document.getElementById("perfSubject");
        const output = document.getElementById("performanceOutput");
        let metadata;
        let requestSequence = 0;

        const noResultsMessage = () => {
            const selectedClass = classSelect.value
                ? classSelect.selectedOptions[0]?.textContent
                : "";
            const selectedSubject = subjectSelect.value
                ? subjectSelect.selectedOptions[0]?.textContent
                : "";
            const scope = [selectedClass, selectedSubject].filter(Boolean).join(" - ") ||
                "the selected filters";
            const term = termSelect.value
                ? termSelect.selectedOptions[0]?.textContent
                : "selected term";
            return `No results for ${scope}, ${term} yet.`;
        };
        const selectOptions = (select, allLabel, items, valueFor, labelFor, preferred = "") => {
            const previous = preferred || select.value;
            select.replaceChildren(new Option(allLabel, ""));
            items.forEach(item => select.add(new Option(labelFor(item), valueFor(item))));
            if ([...select.options].some(option => option.value === previous)) select.value = previous;
        };
        const updateTerms = () => {
            const current = metadata.terms.filter(term =>
                !yearSelect.value || term.academicYearId === yearSelect.value);
            selectOptions(termSelect, "All terms", current, term => term.id, term => term.name,
                metadata.activeTermId);
        };
        const draw = resultRows => {
            const results = Array.isArray(resultRows) ? resultRows : [];
            if (!results.length) {
                output.innerHTML = `<section class="panel"><p>${esc(noResultsMessage())}</p></section>`;
                return;
            }
            const scores = results.map(row => Number(row.mark));
            const grades = Object.fromEntries(["A", "B", "C", "D", "F"].map(grade => [
                grade, scores.filter(score => gradeFor(score) === grade).length
            ]));
            const averages = (key, labelKey) => {
                const groups = new Map();
                results.forEach(row => {
                    const group = groups.get(row[key]) || { label: row[labelKey], scores: [] };
                    group.scores.push(Number(row.mark));
                    groups.set(row[key], group);
                });
                return [...groups.values()].map(group => ({
                    label: group.label,
                    value: average(group.scores) || 0
                }));
            };
            const classAverages = averages("classId", "className");
            const subjectAverages = averages("subjectId", "subjectName");
            const examReports = [...performanceReportLookup.values()];
            const passCount = examReports.filter(report =>
                report.examinationStatus === "PASS"
            ).length;
            const failCount = examReports.filter(report =>
                report.examinationStatus === "FAIL"
            ).length;
            const pendingCount = examReports.length - passCount - failCount;
            const learnerGroups = new Map();
            results.forEach(row => {
                const learner = learnerGroups.get(row.studentId) || {
                    studentId: row.studentId,
                    name: row.studentName,
                    admissionNumber: row.admissionNumber,
                    className: row.className,
                    classId: row.classId,
                    marks: []
                };
                learner.marks.push(Number(row.mark));
                learnerGroups.set(row.studentId, learner);
            });
            const tableRows = [...learnerGroups.values()]
                .sort((first, second) => {
                    const averageDifference = average(second.marks) - average(first.marks);
                    if (averageDifference) return averageDifference;
                    const firstPosition = performanceReportLookup.get(`${first.studentId}:${first.classId}`)?.overallPosition ?? Infinity;
                    const secondPosition = performanceReportLookup.get(`${second.studentId}:${second.classId}`)?.overallPosition ?? Infinity;
                    return firstPosition - secondPosition ||
                        first.name.localeCompare(second.name, undefined, { sensitivity: "base" });
                })
                .map(learner => {
                    const mean = average(learner.marks);
                    const report = performanceReportLookup.get(`${learner.studentId}:${learner.classId}`);
                    return `<tr>
                        <td>${esc(report?.overallPosition ?? "-")}</td>
                        <td>${esc(learner.name)}</td>
                        <td>${esc(learner.admissionNumber)}</td>
                        <td>${esc(learner.className)}</td>
                        <td>${learner.marks.length}</td>
                        <td>${mean.toFixed(1)}%</td>
                        <td>${gradeFor(mean)}</td>
                        <td>${esc(report?.examinationStatus || "INCOMPLETE")}</td>
                        <td><button class="button button-outline button-small" type="button"
                            data-performance-report="${esc(`${learner.studentId}:${learner.classId}`)}">View Report</button></td>
                    </tr>`;
                }).join("");
            output.innerHTML = `
                <section class="stats-grid">
                    ${statCard("Overall average", `${average(scores).toFixed(1)}%`, `${results.length} saved subject results`, "∑")}
                    ${statCard("Learners represented", learnerGroups.size, "With at least one saved result", "♧")}
                    ${statCard("Classes represented", classAverages.length, "In the current filters", "▤")}
                    ${statCard("Subjects represented", subjectAverages.length, "In the current filters", "▧")}
                    ${statCard("Exam passes", passCount, "Completed reports", "✓")}
                    ${statCard("Exam fails", failCount, "Completed reports", "×")}
                    ${statCard("Pending outcomes", pendingCount, "Incomplete reports or missing English", "…")}
                </section>
                <div class="dashboard-grid">
                    ${panel("Average by class", "Saved results matching these filters", svgBars(classAverages, { label: "Average by class" }))}
                    ${panel("Grade distribution", `${results.length} saved subject results`, donutChart(grades))}
                </div>
                <div class="dashboard-grid">
                    ${panel("Average by subject", "Saved results matching these filters", svgBars(subjectAverages, { label: "Average by subject" }))}
                </div>
                <section class="panel"><div class="panel-heading"><div><h2>Learner results</h2><p>Only saved results matching the selected class, subject, and period are shown.</p></div></div>
                    <div class="table-card"><div class="table-scroll"><table><thead><tr><th>Position</th><th>Learner</th><th>Admission no.</th><th>Class</th><th>Results</th><th>Average</th><th>Grade</th><th>Exam result</th><th>Report</th></tr></thead><tbody>${tableRows}</tbody></table></div></div>
                </section>`;
        };
        const reportTermId = () => {
            if (termSelect.value) return termSelect.value;
            const availableTerms = metadata.terms.filter(term =>
                !yearSelect.value || term.academicYearId === yearSelect.value
            );
            return availableTerms.find(term => term.id === metadata.activeTermId)?.id ||
                availableTerms[0]?.id || "";
        };
        const refresh = async initialPayload => {
            const current = ++requestSequence;
            output.innerHTML = "<p>Loading saved results…</p>";
            const termId = reportTermId();
            const classId = classSelect.value;
            const subjectId = subjectSelect.value;
            let data = null;
            try {
                const [payload, reportPayload] = await Promise.all([
                    initialPayload ? Promise.resolve(initialPayload) : window.EaglesPerformance.load({
                        academicYearId: yearSelect.value,
                        termId: termSelect.value,
                        classId,
                        subjectId
                    }),
                    termId ? window.EaglesAuth.adminReports({
                        termId,
                        classId,
                        subjectId
                    }) : Promise.resolve({ reports: [] })
                ]);
                if (current !== requestSequence) return;
                data = {
                    performanceKeys: payload && typeof payload === "object" ? Object.keys(payload) : [],
                    resultsIsArray: Array.isArray(payload?.results),
                    resultCount: Array.isArray(payload?.results) ? payload.results.length : null,
                    reportKeys: reportPayload && typeof reportPayload === "object" ? Object.keys(reportPayload) : [],
                    reportsIsArray: Array.isArray(reportPayload?.reports),
                    reportCount: Array.isArray(reportPayload?.reports) ? reportPayload.reports.length : null
                };
                const reports = Array.isArray(reportPayload?.reports) ? reportPayload.reports : [];
                performanceReportLookup = new Map(reports.map(report =>
                    [`${report.studentId}:${report.classId}`, report]
                ));
                draw(payload?.results);
            } catch (error) {
                if (current !== requestSequence) return;
                console.error("PERF FILTER ERROR:", error?.stack, { termId, classId, subjectId }, data);
                output.innerHTML = `<section class="panel"><p class="form-error" role="alert">${esc(error.message || "Performance data could not be loaded.")}</p></section>`;
            }
        };
        window.EaglesPerformance.load().then(payload => {
            metadata = payload;
            selectOptions(yearSelect, "All academic years", metadata.academicYears,
                year => year.id, year => year.label, metadata.activeAcademicYearId);
            selectOptions(classSelect, "All Classes", metadata.classes,
                group => group.id, group => `${group.name}${group.isActive ? "" : " · Archived"}`);
            selectOptions(subjectSelect, "All Subjects", metadata.subjects,
                subject => subject.id, subject => `${subject.name}${subject.isActive ? "" : " · Inactive"}`);
            updateTerms();
            yearSelect.addEventListener("change", () => {
                updateTerms();
                refresh();
            });
            [termSelect, classSelect, subjectSelect].forEach(select =>
                select.addEventListener("change", refresh));
            refresh(payload);
        }).catch(error => {
            output.innerHTML = `<section class="panel"><p class="form-error" role="alert">${esc(error.message || "Performance data could not be loaded.")}</p></section>`;
        });
    }

    function renderCompletion() {
        if (printPreviewReports) {
            renderAdminPrintPreview();
            return;
        }
        const reports = reportData?.reports || [];
        const selected = reports.find(report =>
            `${report.studentId}:${report.classId}` === reportSelectedKey
        );
        const terms = reportData?.terms || [];
        const years = [...new Map(terms.map(term =>
            [term.academicYearId, term.academicYear]
        )).entries()];
        const termOptions = terms
            .filter(term => !reportFilters.academicYearId ||
                term.academicYearId === reportFilters.academicYearId)
            .map(term => `
            <option value="${esc(term.termId)}" ${reportFilters.termId === term.termId ? "selected" : ""}>
                ${esc(term.termName)}${term.isOpen ? "" : " · Closed"}
            </option>`).join("");
        const yearOptions = years.map(([id, label]) => `
            <option value="${esc(id)}" ${reportFilters.academicYearId === id ? "selected" : ""}>
                ${esc(label)}
            </option>`).join("");
        const classOptions = (reportData?.classes || []).map(group => `
            <option value="${esc(group.id)}" ${reportFilters.classId === group.id ? "selected" : ""}>
                ${esc(`${group.name}${group.stream ? ` · ${group.stream}` : ""}`)}
            </option>`).join("");
        const subjectOptions = (reportData?.subjects || []).map(subject => `
            <option value="${esc(subject.id)}" ${reportFilters.subjectId === subject.id ? "selected" : ""}>
                ${esc(subject.name)}
            </option>`).join("");
        // A class can have several form teachers at the same time.
        const currentClassTeachers = (reportData?.classTeacherAssignments || [])
            .filter(assignment => assignment.classId === selected?.classId);
        const assignedTeacherIds = new Set(currentClassTeachers.map(assignment =>
            assignment.teacherProfileId));
        const classTeacherOptions = (reportData?.classTeachers || [])
            .filter(teacher => !assignedTeacherIds.has(teacher.teacherProfileId))
            .map(teacher => `
                <option value="${esc(teacher.teacherProfileId)}">${esc(teacher.teacherName)}</option>`
            ).join("");
        const unavailableClassTeacherOption = "";
        const classTeacherRows = currentClassTeachers.length
            ? currentClassTeachers.map(assignment => `
                <li class="form-teacher-row">
                    <span>${esc(assignment.teacherName || "Unassigned")}</span>
                    <button class="button button-outline button-small" type="button"
                        data-remove-form-teacher="${esc(assignment.teacherProfileId)}"
                        ${classTeacherAssignmentSaving || reportLoading ? "disabled" : ""}>Remove</button>
                </li>`).join("")
            : '<li class="form-teacher-row empty">No form teacher assigned yet.</li>';
        const reportRows = reports.map(report => `
            <tr>
                <td><input type="checkbox" aria-label="Select ${esc(report.studentName)} for printing"
                    data-report-select="${esc(`${report.studentId}:${report.classId}`)}"
                    ${reportLoading ? "disabled" : ""}
                    ${reportSelectedKeys.has(`${report.studentId}:${report.classId}`) ? "checked" : ""}></td>
                <td><button class="report-student-link" type="button"
                    data-report-key="${esc(`${report.studentId}:${report.classId}`)}">${esc(report.studentName)}</button>
                    <span class="secondary-cell">${esc(report.admissionNumber)}</span></td>
                <td>${esc(report.className)}${report.stream ? ` · ${esc(report.stream)}` : ""}</td>
                <td>${report.markedSubjectCount} / ${report.expectedSubjectCount}</td>
                <td>${report.averageMark === null ? "—" : `${report.averageMark.toFixed(2)}%`}</td>
                <td>${esc(report.overallGrade || "—")}</td>
                <td>${esc(report.overallPosition ?? "—")}</td>
                <td>${esc(report.examinationStatus || "INCOMPLETE")}</td>
                <td>${statusPill(report.isComplete ? "Complete" : "Incomplete",
            report.isComplete ? "complete" : "in-progress")}</td>
                <td><button class="button button-outline button-small" type="button"
                    data-report-print-key="${esc(`${report.studentId}:${report.classId}`)}"
                    ${reportLoading ? "disabled" : ""}>Print</button></td>
                <td><button class="button button-outline button-small" type="button"
                    data-report-download-key="${esc(`${report.studentId}:${report.classId}`)}"
                    ${reportLoading || reportDownloadLoading ? "disabled" : ""}>Download</button></td>
            </tr>`).join("");
        const reportCard = selected ? `
            <section class="admin-report-preview">
                <div class="admin-report-actions no-print">
                    <span class="status-pill ${selected.isComplete ? "complete" : "in-progress"}">
                        ${selected.isComplete ? "Complete report" : "INCOMPLETE report"}
                    </span>
                    <button class="button button-outline" type="button"
                        data-report-print-key="${esc(`${selected.studentId}:${selected.classId}`)}"
                        ${reportLoading ? "disabled" : ""}>
                        Print
                    </button>
                    <button class="button button-primary" type="button"
                        data-report-download-key="${esc(`${selected.studentId}:${selected.classId}`)}"
                        ${reportLoading || reportDownloadLoading ? "disabled" : ""}>
                        Download PDF
                    </button>
                </div>
                ${renderAdminReportCard(selected)}
                <section class="admin-report-management no-print" aria-label="Report remarks and class teacher">
                    <div class="admin-report-management-assignment">
                        <p><strong>Form teachers for ${esc(selected.className)},
                            ${esc(selected.academicYear)} · ${esc(selected.termName)}</strong></p>
                        <ul class="form-teacher-list" data-form-teacher-list>${classTeacherRows}</ul>
                        <label for="reportClassTeacher">Add a form teacher
                            <select class="filter-select" id="reportClassTeacher" data-class-teacher-select
                                ${classTeacherAssignmentSaving ? "disabled" : ""}>
                                <option value="">Choose a teacher</option>${unavailableClassTeacherOption}${classTeacherOptions}
                            </select>
                        </label>
                        <button class="button button-outline" type="button" data-save-class-teacher-assignment
                            ${classTeacherAssignmentSaving || reportLoading ? "disabled" : ""}>
                            ${classTeacherAssignmentSaving ? "Saving…" : "Add form teacher"}
                        </button>
                    </div>
                    <label class="admin-report-principal-editor">
                        Principal's remarks for ${esc(selected.studentName)}
                        <textarea class="form-control" data-principal-remark maxlength="2000"
                            ${principalRemarkSaving ? "disabled" : ""}>${esc(selected.principalRemark || "")}</textarea>
                    </label>
                    <button class="button button-primary" type="button" data-save-principal-remark
                        ${principalRemarkSaving || reportLoading ? "disabled" : ""}>
                        ${principalRemarkSaving ? "Saving…" : "Save Principal remark"}
                    </button>
                </section>
            </section>` : `<section class="panel report-empty">Select a student to open their report card.</section>`;
        content.innerHTML = `${heading("completion")}
            <section class="panel report-filters">
                <label>Academic Year<select class="filter-select" data-report-filter="academicYearId">
                    <option value="">Select year</option>${yearOptions}</select></label>
                <label>Term<select class="filter-select" data-report-filter="termId">
                    <option value="">Select term</option>${termOptions}</select></label>
                <label>Class / Form<select class="filter-select" data-report-filter="classId">
                    <option value="">All Classes</option>${classOptions}</select></label>
                <label>Subject<select class="filter-select" data-report-filter="subjectId">
                    <option value="">All Subjects</option>${subjectOptions}</select></label>
                <label>Student search<input class="search-input" type="search" data-report-search
                    value="${esc(reportFilters.search)}" placeholder="Student name or admission no."></label>
            </section>
            ${reportError ? `<section class="panel"><p class="form-error" role="alert">${esc(reportError.message || "Reports could not be loaded.")}</p><button class="button button-outline" type="button" data-reports-retry>Retry</button></section>` : ""}
            ${reportLoading && reportData ? `<p class="section-note">Refreshing reports…</p>` : ""}
            ${!reportData ? `<section class="panel"><p>${reportLoading ? "Loading reports…" : "No report data available."}</p></section>` : ""}
            <section class="panel report-print-actions">
                <p data-print-selection-count>${reports.filter(report =>
                    reportSelectedKeys.has(`${report.studentId}:${report.classId}`)
                ).length} reports selected for printing</p>
                ${reportDownloadLoading ? `<p class="report-download-progress" role="status" aria-live="polite">Generating ${reportDownloadCount} report PDF${reportDownloadCount === 1 ? "" : "s"}…</p>` : ""}
                <div>
                    <button class="button button-outline" type="button" data-print-all
                        ${!reportFilters.classId || !reports.length || reportLoading ? "disabled" : ""}>
                        Print All in Class
                    </button>
                    <button class="button button-primary" type="button" data-print-selected
                        ${!reports.some(report => reportSelectedKeys.has(`${report.studentId}:${report.classId}`)) || reportLoading ? "disabled" : ""}>
                        Print Selected
                    </button>
                    <button class="button button-outline" type="button" data-download-all
                        ${!reportFilters.classId || !reports.some(report => report.isComplete) || reportLoading || reportDownloadLoading ? "disabled" : ""}>
                        Download All Complete
                    </button>
                    <button class="button button-primary" type="button" data-download-selected
                        ${!reports.some(report => report.isComplete && reportSelectedKeys.has(`${report.studentId}:${report.classId}`)) || reportLoading || reportDownloadLoading ? "disabled" : ""}>
                        Download Selected Complete
                    </button>
                </div>
            </section>
            <section class="panel report-list-panel">
                <div class="panel-heading"><div><h2>Student reports</h2><p>${reports.length} reports in the current filters. Incomplete reports remain visible.</p></div></div>
                ${reports.length ? `<div class="table-scroll"><table class="admin-reports-list">
                    <thead><tr><th><span class="visually-hidden">Select</span></th><th>Student</th><th>Class / Stream</th><th>Subjects Filled</th><th>Average</th><th>Overall Grade</th><th>Overall Position</th><th>Exam Result</th><th>Report Status</th><th>Print</th><th>Download</th></tr></thead>
                    <tbody>${reportRows}</tbody>
                </table></div>` : `<div class="empty-state"><strong>No student reports</strong>No students match this term and filter selection.</div>`}
            </section>
            ${reportCard}`;
        if (!reportData && !reportLoading && !reportError) loadAdminReports();
    }

    async function loadAdminReports(filters = reportFilters) {
        const current = ++reportRequest;
        reportLoading = true;
        reportError = null;
        if (activeView === "completion") renderCompletion();
        try {
            const payload = await window.EaglesAuth.adminReports({
                termId: filters.termId,
                classId: filters.classId,
                subjectId: filters.subjectId,
                search: filters.search
            });
            if (current !== reportRequest) return;
            reportData = payload;
            if (!reportFilters.termId && payload.period) {
                reportFilters.termId = payload.period.termId;
            }
            if (!reportFilters.academicYearId && payload.period) {
                reportFilters.academicYearId = payload.period.academicYearId;
            }
            if (!payload.reports.some(report =>
                `${report.studentId}:${report.classId}` === reportSelectedKey
            )) reportSelectedKey = "";
        } catch (error) {
            if (current !== reportRequest) return;
            reportError = error;
        } finally {
            if (current === reportRequest) {
                reportLoading = false;
                if (activeView === "completion") renderCompletion();
            }
        }
    }

    function renderAdminReportCard(report, { showGradeSummary = false } = {}) {
        const issuedDate = new Date().toLocaleDateString(undefined, {
            day: "numeric", month: "short", year: "numeric"
        });
        const criteria = report.gradingCriteria || reportData?.gradingCriteria || [];
        const isMarked = subject =>
            subject.mark !== null && subject.mark !== undefined && subject.mark !== "";
        const markedSubjects = report.subjects.filter(isMarked);
        const missingSubjects = report.subjects.filter(subject => !isMarked(subject));
        const incomplete = !report.isComplete;
        const gradeCounts = { A: 0, B: 0, C: 0, D: 0, F: 0 };
        markedSubjects.forEach(subject => {
            const grade = subject.grade || gradeFor(Number(subject.mark));
            if (Object.prototype.hasOwnProperty.call(gradeCounts, grade)) {
                gradeCounts[grade] += 1;
            }
        });
        const gradeSummary = showGradeSummary ? `
            <p class="admin-report-grade-summary">
                Grade Count: A: ${gradeCounts.A} | B: ${gradeCounts.B} | C: ${gradeCounts.C} |
                D: ${gradeCounts.D} | F: ${gradeCounts.F} |
                Filled: ${markedSubjects.length} of ${report.expectedSubjectCount} subjects
            </p>` : "";
        const subjectRows = report.subjects.map(subject => {
            const missing = !isMarked(subject);
            return `<tr>
                <td>${esc(subject.subjectName)}</td>
                <td>${missing ? "-" : esc(subject.position ?? "-")}</td>
                <td>${missing ? "-" : `${esc(subject.mark)}%`}</td>
                <td>${missing ? "-" : esc(subject.grade || "-")}</td>
                <td>${missing ? "-" : esc(subject.remark || "-")}</td>
            </tr>`;
        }).join("");
        const missingNames = missingSubjects.map(subject => esc(subject.subjectName)).join(", ");
        const criteriaRows = criteria.map(item => `
            <tr><td class="admin-report-criteria-grade">${esc(item.grade)}<small>${esc(item.range)}</small></td>
                <td class="admin-report-criteria-comment"><strong>${esc(item.comment)}</strong>
                    <span>${esc(item.description)}</span></td></tr>`).join("");
        const gradingScaleRows = criteria.map(item => `
            <tr><td>${esc(item.grade)}</td><td>${esc(item.range)}</td>
                <td>${esc(item.grade === "F" ? "F" : item.comment)}</td></tr>`).join("");
        return `<div class="admin-report-document">
            <article class="admin-report-card${incomplete ? " is-incomplete" : ""}">
            ${incomplete ? `<div class="admin-report-watermark" aria-hidden="true">INCOMPLETE - DRAFT</div>
                <p class="admin-report-incomplete-banner">INCOMPLETE REPORT - ${report.markedSubjectCount} of ${report.expectedSubjectCount} subjects filled - Missing: ${missingNames || "-"}</p>` : ""}
            <header class="admin-report-heading">
                <img src="asserts/images/images.jpg" alt="" class="admin-report-logo">
                <div><h2>Eagles Rising High School</h2><p>Soaring Towards Excellence</p></div>
            </header>
            <h3 class="admin-report-title">STUDENT PROGRESS REPORT · ${esc(report.termName)}</h3>
            ${gradeSummary}
            <h3 class="admin-report-info-title">STUDENT INFORMATION</h3>
            <div class="admin-report-details report-info-grid">
                <div class="admin-report-info-column">
                    <div><strong>Student name</strong><span>${esc(report.studentName)}</span></div>
                    <div><strong>Admission no.</strong><span>${esc(report.admissionNumber)}</span></div>
                </div>
                <div class="admin-report-info-column">
                    <div><strong>Class / stream</strong><span>${esc(report.className)}${report.stream ? ` · ${esc(report.stream)}` : ""}</span></div>
                    <div><strong>Academic year</strong><span>${esc(report.academicYear)}</span></div>
                </div>
                <div class="admin-report-info-column">
                    <div><strong>Class position</strong><span>${esc(report.overallPosition ?? "-")}</span></div>
                    <div><strong>Date issued</strong><span>${esc(issuedDate)}</span></div>
                </div>
            </div>
            <h3 class="admin-report-section-title">Academic performance</h3>
            <table class="admin-report-table admin-report-subjects">
                <thead><tr><th>Learning Area</th><th>Position in Class</th><th>Mark</th><th>Grade</th><th>Teacher's Remark</th></tr></thead>
                <tbody>${subjectRows}</tbody>
            </table>
            <h3 class="admin-report-section-title">Overall performance</h3>
            <div class="admin-report-summary report-summary-row">
                <div><strong>Average Mark</strong><span>${report.averageMark === null ? "-" : `${report.averageMark.toFixed(2)}%`}</span>
                    ${incomplete ? `<small>Based on ${report.markedSubjectCount} of ${report.expectedSubjectCount} subjects - Not Final</small>` : ""}
                </div>
                <div><strong>Overall Grade</strong><span>${esc(report.overallGrade || "-")}</span></div>
                <div><strong>Overall Position</strong><span>${esc(report.overallPosition ?? "-")}</span></div>
                <div><strong>Examination Result</strong><span>${esc(report.examinationStatus || "INCOMPLETE")}</span></div>
            </div>
            <div class="admin-report-footer-grid">
                <div class="admin-report-stamp"><strong>OFFICIAL STAMP</strong></div>
                <section class="admin-report-grading-scale" aria-label="Grading scale">
                    <h3>GRADING SCALE</h3>
                    <table class="admin-report-table">
                        <thead><tr><th>Grade</th><th>Mark</th><th>Remark</th></tr></thead>
                        <tbody>${gradingScaleRows}</tbody>
                    </table>
                </section>
            </div>
            </article>
            <article class="admin-report-second-page">
                <header class="admin-report-heading">
                    <img src="asserts/images/images.jpg" alt="" class="admin-report-logo">
                    <div><h2>Eagles Rising High School</h2><p>Soaring Towards Excellence</p></div>
                </header>
                <h3 class="admin-report-title">GRADING CRITERIA</h3>
                <p class="admin-report-page-identification">
                    <span><strong>Student</strong> ${esc(report.studentName)}</span>
                    <span><strong>Class</strong> ${esc(report.className)}${report.stream ? ` · ${esc(report.stream)}` : ""}</span>
                    <span><strong>Academic year</strong> ${esc(report.academicYear)}</span>
                    <span><strong>Term</strong> ${esc(report.termName)}</span>
                    <span><strong>Print date</strong> ${esc(issuedDate)}</span>
                </p>
                <table class="admin-report-table admin-report-criteria-table">
                    <thead><tr><th>GRADE</th><th>COMMENT</th></tr></thead>
                    <tbody>${criteriaRows}</tbody>
                </table>
                <section class="admin-report-remarks-box">
                    <h3>Class Teacher's Remarks</h3>
                    <p>${esc(report.classTeacherRemark || "No remark recorded.")}</p>
                </section>
                <section class="admin-report-remarks-box">
                    <h3>Principal's Remarks</h3>
                    <p>${esc(report.principalRemark || "No remark recorded.")}</p>
                </section>
            </article>
        </div>`;
    }

    function renderAdminPrintPreview() {
        let preview = document.getElementById("adminPrintPreview");
        if (!preview) {
            preview = document.createElement("section");
            preview.id = "adminPrintPreview";
            preview.className = "admin-print-preview";
            preview.setAttribute("aria-label", "Print preview");
            document.body.appendChild(preview);
        }
        preview.innerHTML = `
            <div class="admin-print-preview-controls">
                <strong>${printPreviewReports.length} reports ready - Click Print / Save as PDF</strong>
                <div>
                    <button class="button button-primary" type="button" data-print-confirm>Print</button>
                    <button class="button button-outline" type="button" data-print-back>Back</button>
                </div>
            </div>
            <div class="admin-print-area">${printPreviewReports.map(report =>
                renderAdminReportCard(report, { showGradeSummary: printPreviewShowGradeSummary })
            ).join("")}</div>`;
        document.body.classList.add("admin-print-preview-open");
        preview.querySelector("[data-print-confirm]").addEventListener("click", () => {
            window.addEventListener("afterprint", closeAdminPrintPreview, { once: true });
            window.print();
        });
        preview.querySelector("[data-print-back]").addEventListener("click", () => {
            closeAdminPrintPreview();
        });
    }

    function closeAdminPrintPreview() {
        window.removeEventListener("afterprint", closeAdminPrintPreview);
        printPreviewReports = null;
        document.body.classList.remove("admin-print-preview-open");
        document.getElementById("adminPrintPreview")?.remove();
        printPreviewShowGradeSummary = false;
    }

    function openReportPrintPreview(reports, { showGradeSummary = false } = {}) {
        if (!reports.length) return;
        printPreviewReports = reports;
        printPreviewShowGradeSummary = showGradeSummary;
        renderAdminPrintPreview();
    }

    async function downloadReports(reports, bulk) {
        const eligible = bulk ? reports.filter(report => report.isComplete) : reports;
        const uniqueReports = [...new Map(eligible.map(report => [
            `${report.studentId}:${report.classId}`,
            report
        ])).values()];
        if (!uniqueReports.length) {
            showToast("No complete reports are eligible for download.");
            return;
        }
        reportDownloadCount = uniqueReports.length;
        reportDownloadLoading = true;
        if (activeView === "completion") renderCompletion();
        try {
            const response = await window.EaglesAuth.downloadAdminReports({
                termId: uniqueReports[0].termId,
                bulk,
                reports: uniqueReports.map(report => ({
                    studentId: report.studentId,
                    classId: report.classId
                }))
            });
            let blob;
            if (bulk && response.body?.getReader) {
                const reader = response.body.getReader();
                const chunks = [];
                let receivedBytes = 0;
                let complete = false;
                while (!complete) {
                    const chunk = await reader.read();
                    complete = chunk.done;
                    if (!complete) {
                        chunks.push(chunk.value);
                        receivedBytes += chunk.value.byteLength;
                        const progress = content.querySelector(".report-download-progress");
                        if (progress) {
                            progress.textContent =
                                `Generating ${reportDownloadCount} report PDFs · ${Math.ceil(receivedBytes / 1024)} KB received…`;
                        }
                    }
                }
                blob = new Blob(chunks, {
                    type: response.headers.get("content-type") || "application/zip"
                });
            } else {
                blob = await response.blob();
            }
            const disposition = response.headers.get("content-disposition") || "";
            const filenameMatch = disposition.match(/filename="([^"]+)"/i);
            const filename = filenameMatch?.[1] ||
                (bulk ? "Student_Progress_Reports.zip" : "Student_Report.pdf");
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = filename;
            link.hidden = true;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showToast(bulk
                ? `${uniqueReports.length} complete reports downloaded in a ZIP file.`
                : "Student report PDF downloaded.");
        } catch (error) {
            showToast(error.message || "Reports could not be downloaded.");
        } finally {
            reportDownloadLoading = false;
            reportDownloadCount = 0;
            if (activeView === "completion") renderCompletion();
        }
    }

    function renderAudit() {
        content.innerHTML = `${heading("audit")}
            <section class="panel"><h2>No audit data available</h2><p>Audit events are not currently exposed by a database API.</p></section>`;
    }

    function renderSettings() {
        content.innerHTML = `${heading("settings")}
            <section class="panel"><h2>School settings are not available</h2><p>Settings are not stored in a database-backed configuration service, so this page does not save browser-only values.</p></section>`;
    }

    function render() {
        document.querySelectorAll(".nav-link").forEach(button => {
            const active = button.dataset.view === activeView;
            button.classList.toggle("active", active);
            if (active) button.setAttribute("aria-current", "page");
            else button.removeAttribute("aria-current");
        });
        document.getElementById("viewCrumb").textContent = views[activeView].title;
        switch (activeView) {
            case "overview": renderOverview(); break;
            case "teachers": renderTeachers(); break;
            case "admins": renderAdmins(); break;
            case "students": renderStudents(); break;
            case "classes": renderClasses(); break;
            case "subjects": renderSubjects(); break;
            case "years": renderYears(); break;
            case "assignments": renderAssignments(); break;
            case "marks": renderMarks(); break;
            case "performance": renderPerformance(); break;
            case "completion": renderCompletion(); break;
            case "audit": renderAudit(); break;
            case "settings": renderSettings(); break;
            default: activeView = "overview"; renderOverview();
        }
    }

    document.getElementById("navigation").addEventListener("click", event => {
        const button = event.target.closest("[data-view]");
        if (!button) return;
        activeView = button.dataset.view;
        document.getElementById("sidebar").classList.remove("open");
        document.getElementById("menuButton").setAttribute("aria-expanded", "false");
        render();
        content.focus({ preventScroll: true });
    });

    content.addEventListener("change", event => {
        if (event.target.matches("[data-principal-remarks-year]")) {
            remarksAcademicYearId = event.target.value;
            remarksTermId = "";
            resetRemarksRoster();
            return;
        }
        if (event.target.matches("[data-principal-remarks-term]")) {
            remarksTermId = event.target.value;
            resetRemarksRoster();
            return;
        }
        if (event.target.matches("[data-principal-remarks-class]")) {
            remarksClassId = event.target.value;
            resetRemarksRoster();
            return;
        }
        if (event.target.matches("[data-teacher-status-filter]")) {
            teacherStatusFilter = event.target.value;
            renderTeachers();
            return;
        }
        if (event.target.matches("[data-student-status-filter]")) {
            studentStatusFilter = event.target.value;
            renderStudents();
            return;
        }
        const selectedKey = event.target.dataset.reportSelect;
        if (selectedKey) {
            if (event.target.checked) reportSelectedKeys.add(selectedKey);
            else reportSelectedKeys.delete(selectedKey);
            const visibleReports = reportData?.reports || [];
            const selectedCount = visibleReports.filter(report =>
                reportSelectedKeys.has(`${report.studentId}:${report.classId}`)
            ).length;
            content.querySelector("[data-print-selection-count]").textContent =
                `${selectedCount} reports selected for printing`;
            content.querySelector("[data-print-selected]").disabled = selectedCount === 0;
            return;
        }
        const filter = event.target.dataset.reportFilter;
        if (filter) {
            reportFilters[filter] = event.target.value;
            if (filter === "academicYearId") {
                const yearTerms = (reportData?.terms || []).filter(term =>
                    term.academicYearId === reportFilters.academicYearId
                );
                reportFilters.termId = yearTerms[0]?.termId || "";
                reportFilters.classId = "";
                reportFilters.subjectId = "";
            } else if (filter === "termId") {
                const selectedTerm = (reportData?.terms || []).find(term =>
                    term.termId === reportFilters.termId
                );
                if (selectedTerm) reportFilters.academicYearId = selectedTerm.academicYearId;
                reportFilters.classId = "";
                reportFilters.subjectId = "";
            } else if (filter === "classId") {
                reportFilters.subjectId = "";
            }
            reportSelectedKeys.clear();
            loadAdminReports();
        } else if (event.target.matches("[data-report-search]")) {
            reportFilters.search = event.target.value.trim();
            reportSelectedKeys.clear();
            loadAdminReports();
        }
    });

    content.addEventListener("click", async event => {
        const editPrincipalRemark = event.target.closest("[data-edit-principal-remark]");
        if (editPrincipalRemark) {
            remarksEditingKey = editPrincipalRemark.dataset.editPrincipalRemark;
            renderRemarks();
            return;
        }
        const cancelPrincipalRemark = event.target.closest("[data-cancel-principal-remark]");
        if (cancelPrincipalRemark) {
            remarksEditingKey = "";
            renderRemarks();
            return;
        }
        const editClassTeacherRemark =
            event.target.closest("[data-edit-class-teacher-remark]");
        if (editClassTeacherRemark) {
            remarksEditingClassTeacherKey =
                editClassTeacherRemark.dataset.editClassTeacherRemark;
            renderRemarks();
            return;
        }
        const cancelClassTeacherRemark =
            event.target.closest("[data-cancel-class-teacher-remark]");
        if (cancelClassTeacherRemark) {
            remarksEditingClassTeacherKey = "";
            renderRemarks();
            return;
        }
        const remarksRetry = event.target.closest("[data-principal-remarks-retry]");
        if (remarksRetry) {
            if (remarksMetadataError) await loadRemarksMetadata();
            else await loadAdminRemarks();
            return;
        }
        const saveRemarkButton = event.target.closest("[data-save-principal-remark]");
        if (saveRemarkButton && activeView === "marks") {
            const key = saveRemarkButton.dataset.savePrincipalRemark;
            const student = remarksData?.remarkStudents?.find(item =>
                `${item.studentId}:${item.classId}` === key
            );
            const row = saveRemarkButton.closest("[data-principal-remark-student]");
            const textarea = row?.querySelector("[data-principal-remark]");
            const status = row?.querySelector("[data-principal-remark-status]");
            if (!student || !textarea || !status || remarksSavingKey) return;
            const remark = textarea.value.trim();
            remarksSavingKey = key;
            textarea.disabled = true;
            saveRemarkButton.disabled = true;
            saveRemarkButton.textContent = "Saving…";
            status.textContent = "";
            status.className = "";
            try {
                await window.EaglesAuth.savePrincipalRemark({
                    studentId: student.studentId,
                    classId: student.classId,
                    termId: remarksTermId,
                    remark
                });
                student.principalRemark = remark;
                remarksSavingKey = "";
                remarksEditingKey = "";
                showToast("Principal remark saved.");
                renderRemarks();
            } catch (error) {
                remarksSavingKey = "";
                status.textContent = error.message || "Principal remark could not be saved.";
                status.className = "form-error";
                textarea.disabled = false;
                saveRemarkButton.disabled = false;
                saveRemarkButton.textContent = "Save remark";
            }
            return;
        }
        const saveClassTeacherRemarkButton =
            event.target.closest("[data-save-class-teacher-remark]");
        if (saveClassTeacherRemarkButton && activeView === "marks") {
            const key = saveClassTeacherRemarkButton.dataset.saveClassTeacherRemark;
            const student = remarksData?.remarkStudents?.find(item =>
                `${item.studentId}:${item.classId}` === key
            );
            const row = saveClassTeacherRemarkButton.closest("[data-principal-remark-student]");
            const textarea = row?.querySelector("[data-class-teacher-remark]");
            const status = row?.querySelector("[data-class-teacher-remark-status]");
            if (!student || !textarea || !status || remarksSavingClassTeacherKey) return;
            const remark = textarea.value.trim();
            remarksSavingClassTeacherKey = key;
            textarea.disabled = true;
            saveClassTeacherRemarkButton.disabled = true;
            saveClassTeacherRemarkButton.textContent = "Saving…";
            status.textContent = "";
            status.className = "";
            try {
                await window.EaglesAuth.saveClassTeacherRemarkAsAdmin({
                    studentId: student.studentId,
                    classId: student.classId,
                    termId: remarksTermId,
                    remark
                });
                student.classTeacherRemark = remark;
                remarksSavingClassTeacherKey = "";
                remarksEditingClassTeacherKey = "";
                showToast("Class teacher remark saved.");
                renderRemarks();
            } catch (error) {
                remarksSavingClassTeacherKey = "";
                status.textContent = error.message ||
                    "Class teacher remark could not be saved.";
                status.className = "form-error";
                textarea.disabled = false;
                saveClassTeacherRemarkButton.disabled = false;
                saveClassTeacherRemarkButton.textContent = "Save remark";
            }
            return;
        }
        const saveClassTeacherButton =
            event.target.closest("[data-save-class-teacher-assignment]");
        if (saveClassTeacherButton) {
            const report = (reportData?.reports || []).find(item =>
                `${item.studentId}:${item.classId}` === reportSelectedKey
            );
            const teacherSelect = content.querySelector("[data-class-teacher-select]");
            if (!report || !teacherSelect) return;
            if (!teacherSelect.value) {
                showToast("Choose a teacher to add as form teacher.");
                return;
            }
            const alreadyAssigned = (reportData?.classTeacherAssignments || [])
                .some(assignment => assignment.classId === report.classId &&
                    assignment.teacherProfileId === teacherSelect.value);
            if (alreadyAssigned) {
                showToast("That teacher is already a form teacher for this class.");
                return;
            }
            classTeacherAssignmentSaving = true;
            renderCompletion();
            try {
                await window.EaglesAuth.assignClassTeacher({
                    classId: report.classId,
                    termId: report.termId,
                    teacherProfileId: teacherSelect.value || null
                });
                classTeacherAssignmentSaving = false;
                await loadAdminReports();
                showToast("Class teacher assignment saved.");
            } catch (error) {
                classTeacherAssignmentSaving = false;
                renderCompletion();
                showToast(error.message || "Class teacher assignment could not be saved.");
            }
            return;
        }
        const removeFormTeacher = event.target.closest("[data-remove-form-teacher]");
        if (removeFormTeacher) {
            const report = (reportData?.reports || []).find(item =>
                `${item.studentId}:${item.classId}` === reportSelectedKey
            );
            if (!report) return;
            const teacherProfileId = removeFormTeacher.dataset.removeFormTeacher;
            if (!window.confirm(
                "Remove this teacher as a form teacher for this class? Other form teachers are not affected."
            )) return;
            classTeacherAssignmentSaving = true;
            renderCompletion();
            try {
                await window.EaglesAuth.removeClassTeacher({
                    classId: report.classId,
                    termId: report.termId,
                    teacherProfileId
                });
                classTeacherAssignmentSaving = false;
                await loadAdminReports();
                showToast("Form teacher removed from the class.");
            } catch (error) {
                classTeacherAssignmentSaving = false;
                renderCompletion();
                showToast(error.message || "Form teacher could not be removed.");
            }
            return;
        }
        if (event.target.closest("[data-save-principal-remark]")) {
            const report = (reportData?.reports || []).find(item =>
                `${item.studentId}:${item.classId}` === reportSelectedKey
            );
            const textarea = content.querySelector("[data-principal-remark]");
            if (!report || !textarea) return;
            const remark = textarea.value.trim();
            principalRemarkSaving = true;
            renderCompletion();
            try {
                await window.EaglesAuth.savePrincipalRemark({
                    studentId: report.studentId,
                    classId: report.classId,
                    termId: report.termId,
                    remark
                });
                principalRemarkSaving = false;
                await loadAdminReports();
                showToast("Principal remark saved.");
            } catch (error) {
                principalRemarkSaving = false;
                renderCompletion();
                showToast(error.message || "Principal remark could not be saved.");
            }
            return;
        }
        const performanceReportButton = event.target.closest("[data-performance-report]");
        if (performanceReportButton) {
            const report = performanceReportLookup.get(performanceReportButton.dataset.performanceReport);
            if (!report) {
                showToast("A full report is unavailable for this learner in the selected period.");
                return;
            }
            openReportPrintPreview([report], { showGradeSummary: true });
            return;
        }
        if (event.target.closest("[data-print-all]")) {
            openReportPrintPreview(reportData?.reports || []);
            return;
        }
        if (event.target.closest("[data-print-selected]")) {
            openReportPrintPreview((reportData?.reports || []).filter(report =>
                reportSelectedKeys.has(`${report.studentId}:${report.classId}`)
            ));
            return;
        }
        if (event.target.closest("[data-download-all]")) {
            downloadReports(reportData?.reports || [], true);
            return;
        }
        if (event.target.closest("[data-download-selected]")) {
            downloadReports((reportData?.reports || []).filter(report =>
                reportSelectedKeys.has(`${report.studentId}:${report.classId}`)
            ), true);
            return;
        }
        const downloadOne = event.target.closest("[data-report-download-key]");
        if (downloadOne) {
            const report = (reportData?.reports || []).find(item =>
                `${item.studentId}:${item.classId}` === downloadOne.dataset.reportDownloadKey
            );
            if (report) downloadReports([report], false);
            return;
        }
        const printOne = event.target.closest("[data-report-print-key]");
        if (printOne) {
            const report = (reportData?.reports || []).find(item =>
                `${item.studentId}:${item.classId}` === printOne.dataset.reportPrintKey
            );
            if (report) openReportPrintPreview([report]);
            return;
        }
        const reportSelection = event.target.closest("[data-report-key]");
        if (reportSelection) {
            reportSelectedKey = reportSelection.dataset.reportKey;
            renderCompletion();
            return;
        }
        if (event.target.closest("[data-reports-retry]")) {
            reportData = null;
            reportError = null;
            loadAdminReports();
            return;
        }
        const addStudent = event.target.closest("[data-student-add]");
        if (addStudent) {
            openForm("student");
            return;
        }
        const deleteStudent = event.target.closest("[data-delete-student]");
        if (deleteStudent) {
            const student = studentRecords.find(record => record.id === deleteStudent.dataset.deleteStudent);
            if (student) openDeleteConfirmation("student", student);
            return;
        }
        const editStudent = event.target.closest("[data-student-edit]");
        if (editStudent) {
            const student = studentRecords.find(record => record.id === editStudent.dataset.studentEdit);
            if (student) openForm("student", student);
            return;
        }
        const retryStudents = event.target.closest("[data-student-retry]");
        if (retryStudents) {
            studentRecordsError = null;
            studentRecordsLoaded = false;
            renderStudents();
            return;
        }
        const retryClasses = event.target.closest("[data-class-retry]");
        if (retryClasses) {
            classRecordsError = null;
            classRecordsLoaded = false;
            renderClasses();
            return;
        }
        if (event.target.closest("[data-class-add]")) {
            openForm("class");
            return;
        }
        const editTeacherSubjects = event.target.closest("[data-edit-teacher-subjects]");
        if (editTeacherSubjects) {
            const teacher = realTeachers.find(record => record.id === editTeacherSubjects.dataset.editTeacherSubjects);
            if (teacher) openTeacherSubjectEditor(teacher);
            return;
        }
        const deleteTeacher = event.target.closest("[data-delete-teacher]");
        if (deleteTeacher) {
            const teacher = realTeachers.find(record => record.id === deleteTeacher.dataset.deleteTeacher);
            if (teacher) openDeleteConfirmation("teacher", teacher);
            return;
        }
        const activateTeacher = event.target.closest("[data-activate-teacher]");
        if (activateTeacher) {
            activateTeacher.disabled = true;
            window.EaglesAuth.setTeacherActive(activateTeacher.dataset.activateTeacher, true)
                .then(async () => {
                    teacherRecordsLoaded = false;
                    await loadTeacherRecords();
                    showToast(teacherRecordsError
                        ? `Teacher activated, but the list could not be refreshed: ${teacherRecordsError.message}`
                        : "Teacher activated");
                    if (activeView === "teachers") renderTeachers();
                })
                .catch(error => showToast(error.message || "Teacher could not be activated."))
                .finally(() => { activateTeacher.disabled = false; });
            return;
        }
        const editClass = event.target.closest("[data-class-edit]");
        if (editClass) {
            const group = classRecords.find(record => record.id === editClass.dataset.classEdit);
            if (group) openForm("class", group);
            return;
        }
        const archiveClass = event.target.closest("[data-class-archive]");
        if (archiveClass) {
            const group = classRecords.find(record => record.id === archiveClass.dataset.classArchive);
            if (!group || !window.confirm(`Archive ${group.name}? Existing student and teacher records will be preserved.`)) return;
            archiveClass.disabled = true;
            window.EaglesAuth.deleteClass(group.id).then(async () => {
                classRecordsLoaded = false;
                studentRecordsLoaded = false;
                const refreshResults = await Promise.allSettled([
                    loadStudentRecords(), refreshDashboardStats()
                ]);
                const refreshFailure = refreshResults.find(result => result.status === "rejected");
                if (refreshFailure) {
                    classRecordsError = refreshFailure.reason;
                    studentRecordsError = refreshFailure.reason;
                    showToast(`Class archived, but refreshed data could not be loaded: ${refreshFailure.reason.message}`);
                } else {
                    showToast("Class archived; existing records were preserved");
                }
                if (activeView === "classes") renderClasses();
                if (activeView === "students") renderStudents();
            }).catch(error => {
                showToast(error.message || "Class could not be archived.");
                archiveClass.disabled = false;
            });
            return;
        }
        const addSubject = event.target.closest("[data-subject-add]");
        if (addSubject) {
            openForm("subject");
            return;
        }
        const deleteSubject = event.target.closest("[data-subject-delete]");
        if (deleteSubject) {
            const subject = subjectRecords.find(record =>
                record.id === deleteSubject.dataset.subjectDelete);
            if (!subject) return;
            const originalLabel = deleteSubject.textContent;
            deleteSubject.disabled = true;
            deleteSubject.textContent = "Checking…";
            window.EaglesAuth.subjectDeletionImpact(subject.id)
                .then(impact => openSubjectDeleteConfirmation(subject, impact.counts))
                .catch(error => showToast(error.message || "Subject deletion details could not be loaded."))
                .finally(() => {
                    deleteSubject.disabled = false;
                    deleteSubject.textContent = originalLabel;
                });
            return;
        }
        const retrySubjects = event.target.closest("[data-subject-retry]");
        if (retrySubjects) {
            subjectRecordsError = null;
            subjectRecordsLoaded = false;
            renderSubjects();
            return;
        }
        const retryTeachers = event.target.closest("[data-teacher-retry]");
        if (retryTeachers) {
            teacherRecordsError = null;
            teacherRecordsLoaded = false;
            loadTeacherRecords();
            return;
        }
        const retryAdmins = event.target.closest("[data-admin-retry]");
        if (retryAdmins) {
            adminRecordsError = null;
            adminRecordsLoaded = false;
            loadAdminRecords();
            return;
        }
        const resendAdminInvite = event.target.closest("[data-admin-resend-invite]");
        if (resendAdminInvite) {
            resendAdminInvite.disabled = true;
            window.EaglesAuth.resendAdminInvite(resendAdminInvite.dataset.adminResendInvite)
                .then(result => showToast(result.message || "Invite email sent."))
                .catch(error => showToast(error.message || "Invite email could not be sent."))
                .finally(() => { resendAdminInvite.disabled = false; });
            return;
        }
        const deactivateAdmin = event.target.closest("[data-admin-deactivate]");
        if (deactivateAdmin) {
            deactivateAdmin.disabled = true;
            window.EaglesAuth.setAdminActive(deactivateAdmin.dataset.adminDeactivate, false)
                .then(async () => {
                    adminRecordsLoaded = false;
                    await loadAdminRecords();
                    showToast("Administrator deactivated.");
                })
                .catch(error => showToast(error.message || "Administrator could not be deactivated."))
                .finally(() => { deactivateAdmin.disabled = false; });
            return;
        }
        const activateAdmin = event.target.closest("[data-admin-activate]");
        if (activateAdmin) {
            activateAdmin.disabled = true;
            window.EaglesAuth.setAdminActive(activateAdmin.dataset.adminActivate, true)
                .then(async () => {
                    adminRecordsLoaded = false;
                    await loadAdminRecords();
                    showToast("Administrator activated.");
                })
                .catch(error => showToast(error.message || "Administrator could not be activated."))
                .finally(() => { activateAdmin.disabled = false; });
            return;
        }
        const resendInvite = event.target.closest("[data-resend-teacher-invite]");
        if (resendInvite) {
            resendInvite.disabled = true;
            window.EaglesAuth.resendTeacherInvite(resendInvite.dataset.resendTeacherInvite)
                .then(result => {
                    if (result.emailSent === false) {
                        showToast(`Sign-in link could not be sent: ${result.emailError || "Unknown Supabase Auth error."}`);
                    } else {
                        showToast(result.message || "Invite email sent.");
                    }
                })
                .catch(error => showToast(error.message || "Invite could not be resent."))
                .finally(() => { resendInvite.disabled = false; });
            return;
        }
        const retryCalendar = event.target.closest("[data-calendar-retry]");
        if (retryCalendar) {
            loadAcademicCalendar();
            return;
        }
        const calendarAdd = event.target.closest("[data-calendar-add]");
        if (calendarAdd) {
            openCalendarForm(calendarAdd.dataset.calendarAdd);
            return;
        }
        const calendarAction = event.target.closest("[data-calendar-action]");
        if (calendarAction) {
            handleCalendarAction(calendarAction);
            return;
        }
    });

    content.addEventListener("submit", event => {
        if (event.target.id === "teacherCreateForm") createTeacherFromForm(event);
        if (event.target.id === "adminCreateForm") createAdminFromForm(event);
    });

    form.addEventListener("submit", handleFormSubmit);
    deleteDialog.querySelectorAll("[data-delete-cancel]").forEach(button => {
        button.addEventListener("click", () => deleteDialog.close());
    });
    document.getElementById("confirmDeleteAction").addEventListener("click", event => {
        performDeleteAction(event.currentTarget);
    });
    dialog.addEventListener("close", () => {
        document.getElementById("saveRecordButton").hidden = false;
        editing = null;
    });

    document.getElementById("logoutButton").addEventListener("click", async () => {
        if (!window.EaglesAuth) return;
        try {
            await window.EaglesAuth.logout();
        } catch {
            window.EaglesAuth.clear();
        }
        window.location.replace("login.html");
    });

    document.getElementById("menuButton").addEventListener("click", event => {
        const sidebar = document.getElementById("sidebar");
        const open = sidebar.classList.toggle("open");
        event.currentTarget.setAttribute("aria-expanded", String(open));
    });

    const requestedView = window.location.hash.slice(1);
    if (Object.prototype.hasOwnProperty.call(views, requestedView)) activeView = requestedView;
    render();
})();
