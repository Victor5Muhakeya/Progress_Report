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

    const content = document.getElementById("content");
    const dialog = document.getElementById("recordDialog");
    const form = document.getElementById("recordForm");
    const formFields = document.getElementById("formFields");
    const formError = document.getElementById("formError");
    const toast = document.getElementById("toast");
    const COLORS = ["#43815d", "#7ba66c", "#d5b44f", "#d78a4d", "#b95248"];
    let activeView = "overview";
    let academicYears = [];
    let academicTerms = [];
    let academicCalendarLoaded = false;
    let academicCalendarLoading = false;
    let academicCalendarError = null;
    let realTeachers = [];
    let teacherSubjects = [];
    let teacherRecordsLoaded = false;
    let teacherRecordsLoading = false;
    let teacherRecordsError = null;
    let studentRecords = [];
    let studentClasses = [];
    let studentRecordsLoaded = false;
    let studentRecordsLoading = false;
    let studentRecordsError = null;
    let classRecords = [];
    let classRecordsLoaded = false;
    let classRecordsLoading = false;
    let classRecordsError = null;
    let studentClassFilter = "";
    let toastTimer;
    let editing = null;

    const views = {
        overview: { title: "Dashboard overview", description: "A live snapshot of school statistics and saved results." },
        teachers: { title: "Teachers management", description: "Create staff profiles, assign subjects for the active term, and send Supabase email invitations." },
        students: { title: "Students management", description: "Manage learner profiles and their single current class assignment." },
        classes: { title: "Classes management", description: "Manage classes saved in the school database." },
        subjects: { title: "Subjects management", description: "Maintain the subject catalogue and the forms in which subjects are offered." },
        years: { title: "Academic years & terms", description: "Manage academic years and reporting terms stored in the school database." },
        assignments: { title: "Teacher assignments", description: "Assign active teachers to a class, subject, and academic year." },
        marks: { title: "Marks & results", description: "Review and maintain school-wide marks. Grades use the school's A–F grading scale." },
        performance: { title: "Performance analysis", description: "Explore saved results by class, subject, and reporting period." },
        completion: { title: "Reports & completion", description: "Track mark-entry completion against active teacher assignments and enrolled students." },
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
        // TODO: Reports Pending - implement after teacher report submission.
        content.innerHTML = `${heading("overview")}
            ${overviewStatsError ? `<p class="form-error" role="alert">${esc(overviewStatsError.message)}</p>` : ""}
            <section class="stats-grid" aria-label="School statistics">
                ${statCard("Total students", stats?.totalStudents ?? "—", statsNote, "♧")}
                ${statCard("Active teachers", stats?.activeTeachers ?? "—", statsNote, "♙")}
                ${statCard("Active classes", stats?.activeClasses ?? "—", statsNote, "▤")}
                ${statCard("Active subjects", stats?.activeSubjects ?? "—", statsNote, "▧")}
                ${statCard("Active year", stats?.academicYear || "No active year", statsNote, "◷")}
                ${statCard("Active term", stats?.reportingTerm || "No active term", stats?.reportingTerm ? "Open for mark entry" : statsNote, "◷")}
                ${statCard("Reports complete", stats?.reportsComplete ?? "—", statsNote, "✓")}
                ${statCard("Reports pending · Coming soon", "0", "Reporting will be available after teacher submissions.", "…")}
            </section>
            <section class="panel">
                <div class="panel-heading"><div><h2>Performance analysis</h2><p>Charts and results are based on saved student reports.</p></div><a class="button button-outline" href="analysis.html">Open analysis</a></div>
                <p>No data yet. Add classes, students and reports to see analysis.</p>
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
            const saveButton = document.getElementById("saveRecordButton");
            saveButton.disabled = true;
            try {
                await window.EaglesAuth.updateTeacherSubjects(editing.id, subjectIds);
                teacherRecordsLoaded = false;
                teacherRecordsError = null;
                dialog.close();
                showToast("Teacher subjects updated");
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
            content.innerHTML = `${heading("teachers")}<section class="panel"><p>Loading teachers and subjects…</p></section>`;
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
        const rows = realTeachers.map(teacher => {
            const name = [teacher.firstName, teacher.lastName].filter(Boolean).join(" ");
            const subjects = (teacher.subjects || []).map(subject => subject.name).join(", ");
            return `<tr>
                <td><span class="primary-cell">${esc(name)}</span></td>
                <td>${esc(teacher.email)}<span class="secondary-cell">${esc(teacher.phone || "No phone recorded")}</span></td>
                <td>${esc(subjects || "No active-term subjects")}</td>
                <td><span class="status-pill ${teacher.status === "active" ? "active" : "inactive"}">${esc(teacher.status)}</span></td>
                <td><button class="text-action" type="button" data-edit-teacher-subjects="${esc(teacher.id)}">Edit subjects</button><button class="text-action" type="button" data-resend-teacher-invite="${esc(teacher.id)}">Resend Invite</button></td>
            </tr>`;
        }).join("");
        content.innerHTML = `${heading("teachers")}
            <section class="panel" aria-labelledby="createTeacherHeading">
                <div class="panel-heading"><div><h2 id="createTeacherHeading">Add teacher</h2><p>Creates a staff profile, assigns subjects for the active year and term, and sends an email OTP invite.</p></div></div>
                <form id="teacherCreateForm" novalidate>
                    <div class="form-grid">
                        <div class="form-field"><label for="teacherFirstName">First name</label><input class="form-control" id="teacherFirstName" name="firstName" required maxlength="100"></div>
                        <div class="form-field"><label for="teacherLastName">Last name</label><input class="form-control" id="teacherLastName" name="lastName" required maxlength="100"></div>
                        <div class="form-field"><label for="teacherEmail">Email</label><input class="form-control" id="teacherEmail" name="email" type="email" required maxlength="320"></div>
                        <div class="form-field"><label for="teacherPhone">Phone</label><input class="form-control" id="teacherPhone" name="phone" type="tel" maxlength="64"></div>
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
            <section class="section-heading"><h2>Teacher records</h2><span class="section-note">${realTeachers.length} teachers</span></section>
            <div class="table-card"><div class="table-scroll"><table>
                <thead><tr><th>Teacher</th><th>Email &amp; phone</th><th>Active-term subjects</th><th>Status</th><th></th></tr></thead>
                <tbody>${rows || `<tr><td class="empty-state" colspan="5">No teacher records yet.</td></tr>`}</tbody>
            </table></div></div>`;
    }

    function openTeacherSubjectEditor(teacher) {
        editing = { type: "teacher-subjects", id: teacher.id };
        document.getElementById("dialogEyebrow").textContent = "Teacher subjects";
        document.getElementById("dialogTitle").textContent = `Edit subjects for ${[teacher.firstName, teacher.lastName].filter(Boolean).join(" ")}`;
        document.getElementById("saveRecordButton").textContent = "Save subjects";
        formError.textContent = "";
        const selectedIds = new Set((teacher.subjects || []).map(subject => subject.id));
        const available = [...teacherSubjects];
        (teacher.subjects || []).forEach(subject => {
            if (!available.some(item => item.id === subject.id)) available.push(subject);
        });
        document.getElementById("saveRecordButton").disabled = available.length === 0;
        const activeIds = new Set(teacherSubjects.map(subject => subject.id));
        const inactiveIds = new Set(available.filter(subject => !activeIds.has(subject.id)).map(subject => subject.id));
        formFields.innerHTML = `<div class="form-grid"><fieldset class="form-field wide subject-field">
            <legend>Subjects taught *</legend>
            <div class="subject-checkbox-list" role="group" aria-label="Teacher subjects">
                ${renderSubjectCheckboxes(available, selectedIds, inactiveIds, "edit-teacher-subject")}
            </div>
            <span class="form-help">Current assignments are preselected.</span>
        </fieldset></div>`;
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
        Promise.all([window.EaglesAuth.teachers(), window.EaglesAuth.subjects()])
            .then(([teachers, subjects]) => {
                realTeachers = teachers;
                teacherSubjects = subjects;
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
                subjectIds,
                status: formData.get("status")
            });
            if (result.emailSent === false) {
                const message = `Teacher created, but OTP email could not be sent: ${result.emailError || "Unknown Supabase Auth error."}`;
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
        const visibleStudents = studentRecords.filter(student =>
            !studentClassFilter || student.classId === studentClassFilter);
        const classOptions = classRecords.map(group =>
            `<option value="${esc(group.id)}" ${studentClassFilter === group.id ? "selected" : ""}>${esc(group.name)}${group.isActive ? "" : " · Archived"}</option>`
        ).join("");
        const rows = visibleStudents.map(student => `<tr>
            <td><span class="primary-cell">${esc(student.fullName)}</span><span class="secondary-cell">${esc(student.admissionNumber)}</span></td>
            <td>${esc(student.className || "Unassigned")}</td>
            <td>${esc(student.guardianName || "—")}<span class="secondary-cell">${esc(student.guardianPhone || "")}</span></td>
            <td><span class="status-pill ${student.status === "active" ? "active" : "inactive"}">${esc(student.status)}</span></td>
            <td><button class="text-action" type="button" data-student-edit="${esc(student.id)}">Edit</button></td>
        </tr>`).join("");
        content.innerHTML = `${heading("students")}
            <section class="panel">
                <div class="panel-heading"><div><h2>Student records</h2><p>Assign each student to one class for the active academic year.</p></div><button class="button button-primary" type="button" data-student-add ${studentClasses.length ? "" : "disabled"}>Add student</button></div>
                ${studentClasses.length ? "" : '<p class="form-help">Create a class first in Classes before adding students.</p>'}
                <div class="toolbar"><select class="filter-select" id="studentClassFilter" aria-label="Filter students by class"><option value="">All classes</option>${classOptions}</select></div>
                <div class="table-card"><div class="table-scroll"><table>
                    <thead><tr><th>Student</th><th>Class</th><th>Guardian</th><th>Status</th><th></th></tr></thead>
                    <tbody>${rows || `<tr><td class="empty-state" colspan="5">${studentClassFilter ? "No students in this class." : "No student records yet."}</td></tr>`}</tbody>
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
        subjectRecords = await window.EaglesAuth.subjects();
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
            <td><span class="status-pill active">Active</span></td>
        </tr>`).join("");
        content.innerHTML = `${heading("subjects")}
            <section class="panel">
                <div class="panel-heading"><div><h2>Subject catalogue</h2><p>Active subjects are available for teacher assignments.</p></div><button class="button button-primary" type="button" data-subject-add>Add subject</button></div>
                <div class="table-card"><div class="table-scroll"><table>
                    <thead><tr><th>Subject</th><th>Code</th><th>Forms</th><th>Status</th></tr></thead>
                    <tbody>${rows || `<tr><td class="empty-state" colspan="4">No active subjects yet.</td></tr>`}</tbody>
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
        content.innerHTML = `${heading("marks")}
            <section class="panel"><h2>Saved results</h2>
                <p>Review saved marks and grades in Performance Analysis, where class, subject, and period filters use database records.</p>
                <a class="button button-outline" href="analysis.html">Open performance analysis</a>
            </section>`;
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
        const draw = results => {
            if (!results.length) {
                output.innerHTML = `<section class="panel"><p>No data yet. Add classes, students and reports to see analysis.</p></section>`;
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
            const learnerGroups = new Map();
            results.forEach(row => {
                const learner = learnerGroups.get(row.studentId) || {
                    name: row.studentName,
                    admissionNumber: row.admissionNumber,
                    className: row.className,
                    marks: []
                };
                learner.marks.push(Number(row.mark));
                learnerGroups.set(row.studentId, learner);
            });
            const tableRows = [...learnerGroups.values()]
                .sort((first, second) => first.name.localeCompare(second.name))
                .map(learner => {
                    const mean = average(learner.marks);
                    return `<tr><td>${esc(learner.name)}</td><td>${esc(learner.admissionNumber)}</td><td>${esc(learner.className)}</td><td>${learner.marks.length}</td><td>${mean.toFixed(1)}%</td><td>${gradeFor(mean)}</td></tr>`;
                }).join("");
            output.innerHTML = `
                <section class="stats-grid">
                    ${statCard("Overall average", `${average(scores).toFixed(1)}%`, `${results.length} saved subject results`, "∑")}
                    ${statCard("Learners represented", learnerGroups.size, "With at least one saved result", "♧")}
                    ${statCard("Classes represented", classAverages.length, "In the current filters", "▤")}
                    ${statCard("Subjects represented", subjectAverages.length, "In the current filters", "▧")}
                </section>
                <div class="dashboard-grid">
                    ${panel("Average by class", "Saved results matching these filters", svgBars(classAverages, { label: "Average by class" }))}
                    ${panel("Grade distribution", `${results.length} saved subject results`, donutChart(grades))}
                </div>
                <div class="dashboard-grid">
                    ${panel("Average by subject", "Saved results matching these filters", svgBars(subjectAverages, { label: "Average by subject" }))}
                </div>
                <section class="panel"><div class="panel-heading"><div><h2>Learner results</h2><p>Only saved results matching the selected class, subject, and period are shown.</p></div></div>
                    <div class="table-card"><div class="table-scroll"><table><thead><tr><th>Learner</th><th>Admission no.</th><th>Class</th><th>Results</th><th>Average</th><th>Grade</th></tr></thead><tbody>${tableRows}</tbody></table></div></div>
                </section>`;
        };
        const refresh = async () => {
            const current = ++requestSequence;
            output.innerHTML = "<p>Loading saved results…</p>";
            try {
                const payload = await window.EaglesPerformance.load({
                    academicYearId: yearSelect.value,
                    termId: termSelect.value,
                    classId: classSelect.value,
                    subjectId: subjectSelect.value
                });
                if (current !== requestSequence) return;
                draw(payload.results);
            } catch (error) {
                if (current !== requestSequence) return;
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
            draw(payload.results);
        }).catch(error => {
            output.innerHTML = `<section class="panel"><p class="form-error" role="alert">${esc(error.message || "Performance data could not be loaded.")}</p></section>`;
        });
    }

    function renderCompletion() {
        // TODO: Reports Pending - implement after teacher report submission.
        content.innerHTML = `${heading("completion")}
            <section class="panel"><h2>Reports pending · Coming soon</h2><p>Report completion will be available after teacher report submission is implemented.</p></section>`;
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

    content.addEventListener("click", event => {
        const addStudent = event.target.closest("[data-student-add]");
        if (addStudent) {
            openForm("student");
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
        const resendInvite = event.target.closest("[data-resend-teacher-invite]");
        if (resendInvite) {
            resendInvite.disabled = true;
            window.EaglesAuth.resendTeacherInvite(resendInvite.dataset.resendTeacherInvite)
                .then(result => {
                    if (result.emailSent === false) {
                        showToast(`OTP email could not be sent: ${result.emailError || "Unknown Supabase Auth error."}`);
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
    });

    form.addEventListener("submit", handleFormSubmit);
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

    render();
})();
