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

    async function load(filters = {}) {
        if (apiBaseError) throw apiBaseError;
        const prefix = apiOrigin.endsWith("/api") ? apiOrigin : `${apiOrigin}/api`;
        const url = new URL(`${prefix}/admin/performance-analysis`);
        Object.entries(filters).forEach(([key, value]) => {
            if (value) url.searchParams.set(key, value);
        });
        const response = await fetch(url, { credentials: "include" });
        const contentType = response.headers.get("content-type") || "";
        const body = contentType.includes("application/json") ? await response.json() : null;
        if (!response.ok) throw new Error(body?.error || "Performance data could not be loaded.");
        return body;
    }

    window.EaglesPerformance = Object.freeze({ load });
})();
