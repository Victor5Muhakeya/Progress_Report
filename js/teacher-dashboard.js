(() => {
    "use strict";

    const views = {
        overview: "Overview",
        profile: "My Profile",
        classes: "My Classes",
        subjects: "My Subjects",
        progress: "Submission Progress",
        logout: "Logout"
    };
    const sidebar = document.getElementById("sidebar");
    const navigation = document.getElementById("navigation");
    const menuButton = document.getElementById("menuButton");
    const sidebarScrim = document.getElementById("sidebarScrim");
    const content = document.getElementById("content");
    const viewCrumb = document.getElementById("viewCrumb");
    const viewAnnouncement = document.getElementById("viewAnnouncement");
    const data = { teacher: null, academicYear: null, term: null, classes: [], subjects: [], progress: null };
    let activeView = "overview";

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
        const learnerCount = data.classes.reduce((total, item) => total + Number(item.studentCount || 0), 0);
        const progress = data.progress || { expected: 0, entered: 0, pending: 0 };
        const percent = progress.expected ? Math.round(progress.entered / progress.expected * 100) : 0;
        return `
            <section class="welcome-panel" aria-labelledby="welcomeTitle">
                <div><p class="eyebrow">Your teaching workspace</p><h1 id="welcomeTitle">Welcome, ${escapeHtml(data.teacher.name || data.teacher.email)}</h1><p>Live assignments for ${escapeHtml(data.academicYear?.label || "no active academic year")} · ${escapeHtml(data.term?.name || "no active term")}.</p></div>
                <div class="welcome-staff">Staff ID <strong>${escapeHtml(data.teacher.staffId || "—")}</strong></div>
            </section>
            <section class="stats-grid" aria-label="Teaching overview">
                ${stat("Assigned classes", data.classes.length, "For the active year and term")}
                ${stat("Assigned subjects", uniqueSubjects, "Subjects assigned to you")}
                ${stat("Learners in your classes", learnerCount, "Active year enrollments")}
                ${stat("Results entered", progress.entered, "For your assigned subjects")}
                ${stat("Results pending", progress.pending, "Still to be entered")}
            </section>
            <div class="dashboard-grid">
                <section class="panel"><div class="panel-heading"><div><h2>Your classes</h2><p>Assigned classes and current enrollment</p></div></div>${classList()}</section>
                <section class="panel"><div class="panel-heading"><div><h2>Your results progress</h2><p>${progress.entered} of ${progress.expected} results entered</p></div></div>
                    <div class="progress-track" role="progressbar" aria-label="Your results entered" aria-valuemin="0" aria-valuemax="${progress.expected}" aria-valuenow="${progress.entered}"><span style="width: ${percent}%"></span></div>
                    <p class="progress-value">${percent}% complete · ${progress.pending} pending</p>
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

    function renderSubjects() {
        const rows = subjectList();
        return `${heading("My Subjects", "Only your active-period subject assignments are listed.")}
            <div class="table-card"><div class="table-scroll"><table>
                <caption class="sr-only">Your assigned subjects and classes</caption>
                <thead><tr><th>Subject</th><th>Assigned classes</th><th>Academic year</th><th>Term</th></tr></thead>
                <tbody>${rows}</tbody>
            </table></div></div>`;
    }

    function renderProgress() {
        const progress = data.progress || { expected: 0, entered: 0, pending: 0 };
        const percent = progress.expected ? Math.round(progress.entered / progress.expected * 100) : 0;
        return `${heading("Submission Progress", "Result-entry progress for your assigned subjects and current enrollments.")}
            <section class="panel">
                <div class="section-heading"><h2>${escapeHtml(data.academicYear?.label || "No active year")} · ${escapeHtml(data.term?.name || "No active term")}</h2></div>
                <div class="progress-track" role="progressbar" aria-label="Results entered" aria-valuemin="0" aria-valuemax="${progress.expected}" aria-valuenow="${progress.entered}"><span style="width: ${percent}%"></span></div>
                <p class="progress-value">${progress.entered} of ${progress.expected} results entered (${percent}%)</p>
                <div class="detail-list"><div class="detail-item"><span>Entered</span><strong>${progress.entered} results</strong></div><div class="detail-item"><span>Pending</span><strong>${progress.pending} results</strong></div></div>
            </section>`;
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
        progress: renderProgress,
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
            const [classes, subjects, progress] = await Promise.all([
                window.EaglesAuth.teacherClasses(),
                window.EaglesAuth.teacherSubjects(),
                window.EaglesAuth.teacherProgress()
            ]);
            data.classes = classes;
            data.subjects = subjects;
            data.progress = progress;
            const periodYear = data.academicYear?.label || "Not set";
            const periodTerm = data.term?.name || "Not set";
            document.getElementById("academicYear").textContent = periodYear;
            document.getElementById("currentTerm").textContent = periodTerm;
            document.getElementById("teacherName").textContent = data.teacher.name || data.teacher.email;
            document.getElementById("teacherStaffId").textContent = data.teacher.staffId || "Teacher";
            document.getElementById("teacherInitials").textContent = (data.teacher.name || data.teacher.email)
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
    content.addEventListener("click", async event => {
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
