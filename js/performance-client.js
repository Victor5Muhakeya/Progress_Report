(() => {
    "use strict";

    const apiMeta = document.querySelector("meta[name='eagles-api-base']");
    const configuredBase = apiMeta?.content.trim();
    let apiOrigin;
    let apiBaseError;

    if (configuredBase) {
        try {
            const parsed = new URL(configuredBase);
            if (!["http:", "https:"].includes(parsed.protocol) ||
                !parsed.hostname ||
                parsed.username ||
                parsed.password ||
                parsed.search ||
                parsed.hash ||
                !["", "/", "/api"].includes(parsed.pathname)) {
                throw new Error();
            }
            apiOrigin = `${parsed.origin}${parsed.pathname === "/api" ? "/api" : ""}`;
        } catch {
            apiBaseError = new Error("API configuration is invalid.");
        }
    } else if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname)) {
        const hostname = window.location.hostname === "::1" ? "[::1]" : window.location.hostname;
        apiOrigin = `http://${hostname}:3000`;
    } else {
        apiBaseError = new Error("API configuration is missing.");
    }

    function normalizePayload(body, filters) {
        const terms = Array.isArray(body.terms) ? body.terms : [];
        const classes = Array.isArray(body.classes) ? body.classes : [];
        const subjects = Array.isArray(body.subjects) ? body.subjects : [];
        const reports = Array.isArray(body.reports) ? body.reports : [];
        const results = Array.isArray(body.results)
            ? body.results
            : reports
                .filter(report => !filters.classId || report.classId === filters.classId)
                .flatMap(report => (Array.isArray(report?.subjects) ? report.subjects : [])
                    .filter(subject => subject?.mark !== null && subject?.mark !== undefined &&
                        (!filters.subjectId || subject.subjectId === filters.subjectId))
                    .map(subject => ({
                        studentId: report.studentId,
                        studentName: report.studentName,
                        admissionNumber: report.admissionNumber,
                        classId: report.classId,
                        className: report.className,
                        subjectId: subject.subjectId,
                        subjectName: subject.subjectName,
                        mark: subject.mark,
                        position: subject.position,
                        remark: subject.remark
                    })));
        const academicYears = Array.isArray(body.academicYears)
            ? body.academicYears
            : [...new Map(terms
                .filter(term => term.academicYearId)
                .map(term => [term.academicYearId, {
                    id: term.academicYearId,
                    label: term.academicYear,
                    isActive: term.isActiveYear
                }])).values()];
        return {
            ...body,
            terms,
            classes,
            subjects,
            academicYears,
            activeAcademicYearId: body.activeAcademicYearId ?? body.period?.academicYearId ?? null,
            activeTermId: body.activeTermId ?? body.period?.termId ?? null,
            results
        };
    }

    async function load(filters = {}) {
        if (apiBaseError) throw apiBaseError;
        const prefix = apiOrigin.endsWith("/api") ? apiOrigin : `${apiOrigin}/api`;
        const url = new URL(`${prefix}/admin/performance-analysis`);
        Object.entries(filters).forEach(([key, value]) => {
            if (value) url.searchParams.set(key, value);
        });
        const response = await fetch(url, {
            cache: "no-store",
            headers: { "Cache-Control": "no-cache" },
            credentials: "include"
        });
        const contentType = response.headers.get("content-type") || "";
        const body = contentType.includes("application/json") ? await response.json() : null;
        if (!response.ok) throw new Error(body?.error || "Performance data could not be loaded.");
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new Error("Performance data response was not a valid object.");
        }
        return normalizePayload(body, filters);
    }

    window.EaglesPerformance = Object.freeze({ load });
})();
