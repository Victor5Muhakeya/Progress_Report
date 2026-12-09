(() => {
    "use strict";

    const grades = ["A", "B", "C", "D", "F"];
    const colors = ["#43815d", "#7ba66c", "#d5b44f", "#d78a4d", "#b95248"];
    const yearSelect = document.getElementById("yearSelect");
    const termSelect = document.getElementById("termSelect");
    const classSelect = document.getElementById("classSelect");
    const subjectSelect = document.getElementById("subjectSelect");
    const gradeGrid = document.getElementById("gradeGrid");
    const learnerRows = document.getElementById("learnerRows");
    const notice = document.getElementById("analysisNotice");
    const printButton = document.getElementById("printAnalysisButton");
    let options = null;
    let requestId = 0;

    function gradeFor(mark) {
        const score = Number(mark);
        if (score >= 85) return "A";
        if (score >= 75) return "B";
        if (score >= 65) return "C";
        if (score >= 50) return "D";
        return "F";
    }

    function average(values) {
        return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    }

    function createSvgElement(tag, attributes = {}) {
        const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
        Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, value));
        return element;
    }

    function renderBarChart(subjectAverages) {
        const svg = document.getElementById("subjectChart");
        svg.replaceChildren();
        const width = 700;
        const height = 260;
        const margin = { top: 16, right: 12, bottom: 62, left: 38 };
        const plotHeight = height - margin.top - margin.bottom;
        [0, 25, 50, 75, 100].forEach(value => {
            const y = margin.top + plotHeight * (1 - value / 100);
            svg.appendChild(createSvgElement("line", {
                x1: margin.left, y1: y, x2: width - margin.right, y2: y,
                stroke: "#e5ebe4", "stroke-width": 1
            }));
            const label = createSvgElement("text", {
                x: margin.left - 8, y: y + 4, "text-anchor": "end"
            });
            label.textContent = `${value}%`;
            svg.appendChild(label);
        });
        const step = (width - margin.left - margin.right) / subjectAverages.length;
        subjectAverages.forEach((subject, index) => {
            const barWidth = Math.min(42, step * .56);
            const barHeight = plotHeight * subject.average / 100;
            const x = margin.left + step * index + (step - barWidth) / 2;
            const y = margin.top + plotHeight - barHeight;
            const bar = createSvgElement("rect", {
                x, y, width: barWidth, height: barHeight, rx: 4, fill: "#43815d"
            });
            const title = createSvgElement("title");
            title.textContent = `${subject.name}: ${subject.average.toFixed(1)}% from ${subject.count} result${subject.count === 1 ? "" : "s"}`;
            bar.appendChild(title);
            svg.appendChild(bar);
            const value = createSvgElement("text", {
                x: x + barWidth / 2, y: y - 6, "text-anchor": "middle"
            });
            value.textContent = `${subject.average.toFixed(0)}%`;
            svg.appendChild(value);
            const label = createSvgElement("text", {
                x: x + barWidth / 2, y: height - margin.bottom + 18, "text-anchor": "middle"
            });
            label.textContent = subject.name.length > 13 ? `${subject.name.slice(0, 12)}…` : subject.name;
            const fullName = createSvgElement("title");
            fullName.textContent = subject.name;
            label.appendChild(fullName);
            svg.appendChild(label);
        });
    }

    function renderDonut(counts, total) {
        const svg = document.getElementById("gradeChart");
        const legend = document.getElementById("gradeLegend");
        svg.replaceChildren();
        legend.replaceChildren();
        let angle = -Math.PI / 2;
        grades.forEach((grade, index) => {
            const count = counts[grade];
            if (count) {
                const nextAngle = angle + (count / total) * Math.PI * 2;
                const startX = 110 + 82 * Math.cos(angle);
                const startY = 110 + 82 * Math.sin(angle);
                if (count === total) {
                    const middleX = 110 + 82 * Math.cos(angle + Math.PI);
                    const middleY = 110 + 82 * Math.sin(angle + Math.PI);
                    svg.appendChild(createSvgElement("path", {
                        d: `M ${startX} ${startY} A 82 82 0 0 1 ${middleX} ${middleY} A 82 82 0 0 1 ${startX} ${startY}`,
                        fill: "none", stroke: colors[index], "stroke-width": 24
                    }));
                } else {
                    const endX = 110 + 82 * Math.cos(nextAngle);
                    const endY = 110 + 82 * Math.sin(nextAngle);
                    const largeArc = nextAngle - angle > Math.PI ? 1 : 0;
                    svg.appendChild(createSvgElement("path", {
                        d: `M ${startX} ${startY} A 82 82 0 ${largeArc} 1 ${endX} ${endY}`,
                        fill: "none", stroke: colors[index], "stroke-width": 24
                    }));
                }
                angle = nextAngle;
            }
            const item = document.createElement("div");
            item.className = "legend-item";
            const swatch = document.createElement("span");
            swatch.className = "legend-swatch";
            swatch.style.backgroundColor = colors[index];
            const label = document.createElement("span");
            label.textContent = `${grade}: ${count} (${Math.round(count / total * 100)}%)`;
            item.append(swatch, label);
            legend.appendChild(item);
        });
        const totalLabel = createSvgElement("text", { x: 110, y: 108, class: "donut-total" });
        totalLabel.textContent = String(total);
        svg.appendChild(totalLabel);
        const caption = createSvgElement("text", { x: 110, y: 127, class: "donut-caption" });
        caption.textContent = "subject results";
        svg.appendChild(caption);
    }

    function setSelect(select, allLabel, items, valueFor, labelFor, selectedValue = "") {
        const previous = selectedValue || select.value;
        select.replaceChildren(new Option(allLabel, ""));
        items.forEach(item => select.add(new Option(labelFor(item), valueFor(item))));
        if ([...select.options].some(option => option.value === previous)) select.value = previous;
    }

    function selectedLabel(select, allLabel) {
        return select.value ? select.selectedOptions[0].textContent : allLabel;
    }

    function printAnalysis() {
        document.getElementById("printClass").textContent = selectedLabel(classSelect, "All classes");
        document.getElementById("printYear").textContent = selectedLabel(yearSelect, "All academic years");
        document.getElementById("printTerm").textContent = selectedLabel(termSelect, "All terms");
        document.getElementById("printSubject").textContent = selectedLabel(subjectSelect, "All subjects");
        document.getElementById("printDate").textContent =
            new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(new Date());
        window.print();
    }

    function updateTermOptions() {
        if (!options) return;
        const terms = options.terms.filter(term => !yearSelect.value || term.academicYearId === yearSelect.value);
        setSelect(termSelect, "All terms", terms, term => term.id, term => term.name,
            options.activeTermId);
    }

    function populateOptions(data) {
        options = data;
        setSelect(yearSelect, "All academic years", data.academicYears,
            year => year.id, year => year.label, data.activeAcademicYearId);
        setSelect(classSelect, "All Classes", data.classes,
            group => group.id, group => `${group.name}${group.isActive ? "" : " · Archived"}`);
        setSelect(subjectSelect, "All Subjects", data.subjects,
            subject => subject.id, subject => `${subject.name}${subject.isActive ? "" : " · Inactive"}`);
        updateTermOptions();
    }

    function clearResults(message) {
        document.getElementById("learnerCount").textContent = "0";
        document.getElementById("classAverage").textContent = "-";
        document.getElementById("subjectCount").textContent = "0";
        document.getElementById("examinationPassCount").textContent = "—";
        document.getElementById("examinationFailCount").textContent = "—";
        document.getElementById("examinationPendingCount").textContent = "—";
        gradeGrid.replaceChildren();
        [document.getElementById("subjectChartWrap"), document.getElementById("gradeChartWrap")]
            .forEach(container => {
                const emptyState = document.createElement("div");
                emptyState.className = "empty-chart";
                emptyState.textContent = message;
                container.replaceChildren(emptyState);
            });
        const row = document.createElement("tr");
        const cell = document.createElement("td");
        cell.className = "empty-chart";
        cell.colSpan = 6;
        cell.textContent = message;
        row.appendChild(cell);
        learnerRows.replaceChildren(row);
        document.getElementById("classSubtitle").textContent = message;
    }

    function noResultsMessage() {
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
    }

    function renderExaminationStats(reportRows) {
        const reports = Array.isArray(reportRows) ? reportRows : [];
        const passes = reports.filter(report => report.examinationStatus === "PASS").length;
        const fails = reports.filter(report => report.examinationStatus === "FAIL").length;
        document.getElementById("examinationPassCount").textContent = String(passes);
        document.getElementById("examinationFailCount").textContent = String(fails);
        document.getElementById("examinationPendingCount").textContent =
            String(Math.max(0, reports.length - passes - fails));
    }

    function renderResults(resultRows, reportRows) {
        const results = Array.isArray(resultRows) ? resultRows : [];
        const reportsByStudent = new Map((Array.isArray(reportRows) ? reportRows : [])
            .map(report => [`${report.studentId}:${report.classId}`, report]));
        if (!results.length) {
            clearResults(noResultsMessage());
            return;
        }
        const scores = results.map(result => Number(result.mark));
        const gradeCounts = Object.fromEntries(grades.map(grade => [
            grade, scores.filter(score => gradeFor(score) === grade).length
        ]));
        const subjects = new Map();
        const learners = new Map();
        results.forEach(result => {
            const subject = subjects.get(result.subjectId) || {
                name: result.subjectName, total: 0, count: 0
            };
            subject.total += Number(result.mark);
            subject.count++;
            subjects.set(result.subjectId, subject);

            const learner = learners.get(result.studentId) || {
                studentId: result.studentId,
                name: result.studentName,
                admissionNumber: result.admissionNumber,
                classId: result.classId,
                results: []
            };
            learner.results.push(Number(result.mark));
            learners.set(result.studentId, learner);
        });
        const subjectAverages = [...subjects.values()]
            .map(subject => ({ ...subject, average: subject.total / subject.count }))
            .sort((first, second) => first.name.localeCompare(second.name));
        document.getElementById("learnerCount").textContent = String(learners.size);
        document.getElementById("classAverage").textContent = `${average(scores).toFixed(1)}%`;
        document.getElementById("subjectCount").textContent = String(subjectAverages.length);
        document.getElementById("classSubtitle").textContent =
            `${results.length} saved subject results match the selected filters.`;
        gradeGrid.replaceChildren();
        grades.forEach((grade, index) => {
            const card = document.createElement("div");
            card.className = "grade-card";
            card.dataset.grade = grade;
            const label = document.createElement("span");
            label.className = "grade-name";
            label.textContent = grade;
            const count = document.createElement("strong");
            count.className = "grade-count";
            count.textContent = String(gradeCounts[grade]);
            card.append(label, count);
            gradeGrid.appendChild(card);
        });
        document.getElementById("subjectChartWrap").innerHTML =
            '<svg class="chart" id="subjectChart" viewBox="0 0 700 260" role="img" aria-label="Bar chart of average marks by subject"></svg>';
        renderBarChart(subjectAverages);
        document.getElementById("gradeChartWrap").innerHTML =
            '<svg class="chart donut-chart" id="gradeChart" viewBox="0 0 220 220" role="img" aria-label="Donut chart showing grade distribution"></svg><div class="legend" id="gradeLegend"></div>';
        renderDonut(gradeCounts, scores.length);
        learnerRows.replaceChildren();
        [...learners.values()]
            .map(learner => ({ ...learner, average: average(learner.results) }))
            .sort((first, second) => second.average - first.average || first.name.localeCompare(second.name))
            .forEach(learner => {
                const row = document.createElement("tr");
                const report = reportsByStudent.get(`${learner.studentId}:${learner.classId}`);
                [
                    learner.name,
                    learner.admissionNumber,
                    String(learner.results.length),
                    `${learner.average.toFixed(1)}%`,
                    gradeFor(learner.average),
                    report?.examinationStatus || "INCOMPLETE"
                ].forEach(value => {
                    const cell = document.createElement("td");
                    cell.textContent = value;
                    row.appendChild(cell);
                });
                learnerRows.appendChild(row);
            });
    }

    async function refresh() {
        const currentRequestId = ++requestId;
        notice.hidden = true;
        const filters = {
            academicYearId: yearSelect.value,
            termId: termSelect.value,
            classId: classSelect.value,
            subjectId: subjectSelect.value
        };
        let data = null;
        try {
            data = await window.EaglesPerformance.load({
                academicYearId: filters.academicYearId,
                termId: filters.termId
            });
            if (currentRequestId !== requestId) return;
            if (!options) populateOptions(data);
            const termId = termSelect.value || data.activeTermId;
            const reportPayload = termId
                ? await window.EaglesAuth.adminReports({
                    termId,
                    classId: filters.classId
                })
                : { reports: [] };
            if (currentRequestId !== requestId) return;
            const results = Array.isArray(data?.results) ? data.results : [];
            renderResults(results.filter(result =>
                (!filters.classId || result.classId === filters.classId) &&
                (!filters.subjectId || result.subjectId === filters.subjectId)
            ), reportPayload.reports);
            renderExaminationStats(reportPayload.reports);
        } catch (error) {
            if (currentRequestId !== requestId) return;
            console.error("PERF FILTER ERROR:", error?.stack, {
                termId: filters.termId,
                classId: filters.classId,
                subjectId: filters.subjectId
            }, data && {
                keys: Object.keys(data),
                resultsIsArray: Array.isArray(data.results),
                resultCount: Array.isArray(data.results) ? data.results.length : null
            });
            notice.textContent = error.message || "Performance data could not be loaded.";
            notice.hidden = false;
            clearResults("Performance data is unavailable.");
        }
    }

    async function initialize() {
        try {
            const { response, body } = await window.EaglesAuth.me();
            if (response.status === 401 || response.status === 403 || body?.user?.role !== "admin") {
                window.EaglesAuth.clear();
                window.location.replace("login.html");
                return;
            }
            if (!response.ok) throw new Error(body?.error || "Administrator session could not be verified.");
            yearSelect.addEventListener("change", () => {
                updateTermOptions();
                refresh();
            });
            [termSelect, classSelect, subjectSelect].forEach(select =>
                select.addEventListener("change", refresh));
            printButton.addEventListener("click", printAnalysis);
            await refresh();
        } catch (error) {
            notice.textContent = error.message || "Performance analysis could not be loaded.";
            notice.hidden = false;
            clearResults("Performance data is unavailable.");
        }
    }

    clearResults("Loading saved results…");
    initialize();
})();
