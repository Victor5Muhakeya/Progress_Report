import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import argon2 from "argon2";
import {
    ABSOLUTE_TIMEOUT_MS,
    IDLE_TIMEOUT_MS,
    constantTimeHexEqual,
    getCookieOptions,
    hashOpaqueToken,
    normalizeEmail,
    parseCookies
} from "../src/auth/session.js";
import { createApp } from "../src/app.js";

async function withServer(app, run) {
    const server = createServer(app);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    try {
        await run(`http://127.0.0.1:${address.port}`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

test("opaque tokens are hashed with SHA-256 and cookies are never plaintext", () => {
    const raw = "opaque-session-token";
    assert.equal(hashOpaqueToken(raw), createHash("sha256").update(raw).digest("hex"));
    assert.equal(hashOpaqueToken(raw).includes(raw), false);
});

test("email normalization and cookie parsing are deterministic", () => {
    assert.equal(normalizeEmail("  Admin@Example.COM "), "admin@example.com");
    assert.throws(() => normalizeEmail("not-an-email"), /Invalid email/);
    assert.deepEqual(parseCookies("eagles_session=abc%2F123; theme=dark"), {
        eagles_session: "abc/123",
        theme: "dark"
    });
});

test("constant-time hex comparison rejects mismatches", () => {
    assert.equal(constantTimeHexEqual("aa", "aa"), true);
    assert.equal(constantTimeHexEqual("aa", "ab"), false);
    assert.equal(constantTimeHexEqual("aa", "aaa"), false);
});

test("cookie policy uses HttpOnly, production Secure/SameSite=None and development Lax", () => {
    const production = getCookieOptions({ nodeEnv: "production" });
    assert.equal(production.httpOnly, true);
    assert.equal(production.secure, true);
    assert.equal(production.sameSite, "none");
    assert.equal(production.path, "/");
    assert.equal(production.maxAge, ABSOLUTE_TIMEOUT_MS);

    const development = getCookieOptions({ nodeEnv: "development" });
    assert.equal(development.httpOnly, true);
    assert.equal(development.secure, false);
    assert.equal(development.sameSite, "lax");
});

test("idle and absolute timeout constants are enforced as 30 minutes and 8 hours", () => {
    assert.equal(IDLE_TIMEOUT_MS, 30 * 60 * 1000);
    assert.equal(ABSOLUTE_TIMEOUT_MS, 8 * 60 * 60 * 1000);
});

test("additive migration adds only session activity state and no destructive SQL", async () => {
    const sql = await readFile(
        new URL("../src/db/migrations/005_auth_session_activity.sql", import.meta.url),
        "utf8"
    );
    assert.match(sql, /ADD COLUMN last_used_at timestamptz/);
    assert.match(sql, /ALTER COLUMN last_used_at SET NOT NULL/);
    assert.match(sql, /last_used_at >= created_at/);
    assert.doesNotMatch(sql, /^\s*(DROP|TRUNCATE|DELETE|INSERT)\b/im);
});

test("administrator display-name migration backfills only the requested admin account", async () => {
    const sql = await readFile(
        new URL("../src/db/migrations/006_admin_display_name.sql", import.meta.url),
        "utf8"
    );
    assert.match(sql, /ADD COLUMN IF NOT EXISTS display_name text/);
    assert.match(sql, /SET display_name = 'Gift Ndema'/);
    assert.match(sql, /lower\(email\) = 'gndema94@gmail\.com'/);
    assert.match(sql, /role = 'admin'/);
    assert.match(sql, /requires exactly one administrator matching/);
});

test("valid administrator login creates hashed session data and generic credentials failure is generic", async () => {
    const passwordHash = await argon2.hash("correct horse battery");
    const now = new Date();
    const queries = [];
    let sessionInsertParameters;
    const pool = {
        async query(sql, parameters) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            queries.push(normalized);
            if (normalized.includes("INSERT INTO auth_login_rate_limits")) {
                return { rows: [{ attempt_count: 1 }] };
            }
            if (normalized.includes("DELETE FROM auth_login_rate_limits")) {
                return { rows: [] };
            }
            if (normalized.includes("FROM users")) {
                return {
                    rows: [{
                        id: "admin-id",
                        email: "admin@example.test",
                        display_name: "Gift Ndema",
                        role: "admin",
                        is_active: true,
                        password_hash: passwordHash
                    }]
                };
            }
            if (normalized.includes("INSERT INTO auth_sessions")) {
                sessionInsertParameters = parameters;
                return { rows: [{ id: "session-id" }] };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const valid = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: "http://127.0.0.1:5501"
            },
            body: JSON.stringify({
                email: "admin@example.test",
                password: "correct horse battery"
            })
        });
        assert.equal(valid.status, 200);
        const cookie = valid.headers.get("set-cookie");
        assert.match(cookie, /eagles_session=/);
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /Path=\//i);
        assert.match(cookie, /SameSite=Lax/i);
        assert.match(cookie, /Max-Age=28800/i);
        assert.doesNotMatch(cookie, /\bSecure\b/i);
        const validBody = await valid.json();
        assert.equal(validBody.user.role, "admin");
        assert.equal(validBody.user.email, "admin@example.test");
        assert.equal(validBody.user.name, "Gift Ndema");
        assert.ok(queries.some(query => query.includes("SELECT id, email, display_name, role")));
        assert.equal(typeof validBody.csrfToken, "string");
        assert.equal(validBody.password_hash, undefined);
        assert.equal(validBody.sessionToken, undefined);

        const sessionInsert = queries.find(query => query.includes("INSERT INTO auth_sessions"));
        assert.equal(sessionInsert.includes("token_hash"), true);
        assert.equal(sessionInsert.includes("csrf_token_hash"), true);
        const rawSessionToken = cookie.match(/eagles_session=([^;]+)/)[1];
        assert.equal(sessionInsertParameters[1], hashOpaqueToken(rawSessionToken));
        assert.equal(sessionInsertParameters[4], hashOpaqueToken(validBody.csrfToken));
    });
});

test("invalid administrator credentials and unknown users return the same generic response", async () => {
    const passwordHash = await argon2.hash("correct horse battery");
    let accountState = "active";
    const pool = {
        async query(sql) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (normalized.includes("INSERT INTO auth_login_rate_limits")) {
                return { rows: [{ attempt_count: 1 }] };
            }
            if (normalized.includes("FROM users")) {
                return accountState === "unknown" ? { rows: [] } : {
                    rows: [{
                        id: "admin-id",
                        email: "admin@example.test",
                        role: "admin",
                        is_active: accountState === "active",
                        password_hash: passwordHash
                    }]
                };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const wrong = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: "http://127.0.0.1:5501"
            },
            body: JSON.stringify({
                email: "admin@example.test",
                password: "wrong password"
            })
        });
        assert.equal(wrong.status, 401);
        assert.deepEqual(await wrong.json(), { error: "Invalid email or password." });

        accountState = "unknown";
        const missing = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: "http://127.0.0.1:5501"
            },
            body: JSON.stringify({
                email: "missing@example.test",
                password: "wrong password"
            })
        });
        assert.equal(missing.status, 401);
        assert.deepEqual(await missing.json(), { error: "Invalid email or password." });

        accountState = "inactive";
        const inactive = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: "http://127.0.0.1:5501"
            },
            body: JSON.stringify({
                email: "admin@example.test",
                password: "correct horse battery"
            })
        });
        assert.equal(inactive.status, 401);
        assert.deepEqual(await inactive.json(), { error: "Invalid email or password." });
    });
});

test("database login failures log only the operation stage and safe SQLSTATE", async () => {
    const sensitiveDetails = "password-hash session-token database-url";
    const pool = {
        async query() {
            const error = new Error(sensitiveDetails);
            error.code = "42P01";
            throw error;
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });
    const logged = [];
    const originalConsoleError = console.error;
    console.error = message => logged.push(String(message));

    try {
        await withServer(app, async baseUrl => {
            const response = await fetch(`${baseUrl}/api/auth/login`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Origin: "http://127.0.0.1:5501"
                },
                body: JSON.stringify({
                    email: "admin@example.test",
                    password: sensitiveDetails
                })
            });
            assert.equal(response.status, 500);
            assert.deepEqual(await response.json(), {
                error: "Login could not be completed."
            });
        });
    } finally {
        console.error = originalConsoleError;
    }

    assert.deepEqual(logged, [
        "Administrator login failed during login rate limiting (database error 42P01)."
    ]);
    assert.doesNotMatch(logged.join(" "), /password-hash|session-token|database-url/i);
});

test("origin rejection and unauthenticated protected endpoint checks fail closed", async () => {
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => ({ async query() { return { rows: [] }; } })
    });

    await withServer(app, async baseUrl => {
        const preflight = await fetch(`${baseUrl}/api/auth/me`, {
            method: "OPTIONS",
            headers: {
                Origin: "http://127.0.0.1:5501",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "cache-control"
            }
        });
        assert.equal(preflight.status, 204);
        assert.match(preflight.headers.get("access-control-allow-headers"), /cache-control/i);

        const wrongOrigin = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: "https://evil.example"
            },
            body: JSON.stringify({ email: "admin@example.test", password: "password" })
        });
        assert.equal(wrongOrigin.status, 403);

        const unauthenticated = await fetch(`${baseUrl}/api/auth/me`);
        assert.equal(unauthenticated.status, 401);
        assert.equal(unauthenticated.headers.get("cache-control"), "no-store");
    });
});

test("authenticated session retrieval advances activity atomically and returns administrator details", async () => {
    const rawSession = "active-session-token";
    const activityQueries = [];
    const pool = {
        async query(sql) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (normalized.startsWith("SELECT s.id")) {
                return {
                    rows: [{
                        id: "session-id",
                        created_at: new Date(),
                        expires_at: new Date(Date.now() + ABSOLUTE_TIMEOUT_MS),
                        last_used_at: new Date(),
                        revoked_at: null,
                        csrf_token_hash: "0".repeat(64),
                        user_id: "admin-id",
                        email: "admin@example.test",
                        display_name: "Gift Ndema",
                        role: "admin",
                        is_active: true
                    }]
                };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET last_used_at")) {
                activityQueries.push(normalized);
                return { rows: [{ id: "session-id" }] };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const response = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { Cookie: `eagles_session=${rawSession}` }
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            user: {
                id: "admin-id",
                email: "admin@example.test",
                name: "Gift Ndema",
                role: "admin"
            }
        });
        assert.equal(activityQueries.length, 1);
        assert.match(activityQueries[0], /GREATEST\(last_used_at, \$2\)/);
        assert.match(activityQueries[0], /revoked_at IS NULL/);
        assert.match(activityQueries[0], /expires_at > \$2/);
        assert.match(activityQueries[0], /last_used_at > \$2 -/);
    });
});

test("authenticated dashboard statistics are returned from the school database", async () => {
    const rawSession = "dashboard-session-token";
    let statsQuery = "";
    const pool = {
        async query(sql) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized) ||
                normalized.startsWith("SELECT set_config")) {
                return { rows: [] };
            }
            if (normalized.startsWith("SELECT s.id")) {
                return {
                    rows: [{
                        id: "session-id",
                        created_at: new Date(),
                        expires_at: new Date(Date.now() + ABSOLUTE_TIMEOUT_MS),
                        last_used_at: new Date(),
                        revoked_at: null,
                        csrf_token_hash: "0".repeat(64),
                        user_id: "admin-id",
                        email: "admin@example.test",
                        display_name: "Gift Ndema",
                        role: "admin",
                        is_active: true
                    }]
                };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET last_used_at")) {
                return { rows: [{ id: "session-id" }] };
            }
            if (normalized.startsWith("WITH active_year AS")) {
                statsQuery = normalized;
                return {
                    rows: [{
                        total_students: 12,
                        active_teachers: 3,
                        active_classes: 4,
                        active_subjects: 5,
                        academic_year: "2026 / 2027",
                        reporting_term: "Term 3",
                        total_mark_rows: 31,
                        reports_complete: 6,
                        reports_pending: 2
                    }]
                };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        },
        async connect() {
            return { query: this.query.bind(this), release() {} };
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const unauthenticated = await fetch(`${baseUrl}/api/admin/dashboard/stats`);
        assert.equal(unauthenticated.status, 401);

        const response = await fetch(`${baseUrl}/api/admin/dashboard/stats`, {
            headers: { Cookie: `eagles_session=${rawSession}` }
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            stats: {
                totalStudents: 12,
                activeTeachers: 3,
                activeClasses: 4,
                activeSubjects: 5,
                academicYear: "2026 / 2027",
                reportingTerm: "Term 3",
                totalMarkRows: 31,
                reportsComplete: 6,
                reportsPending: 2
            }
        });
        assert.match(statsQuery, /expected_subjects AS/);
        assert.match(statsQuery, /LEFT JOIN student_subject_marks AS marks/);
        assert.match(statsQuery, /marks\.status = 'submitted'/);
        assert.match(statsQuery, /\(SELECT count\(\*\)::integer FROM students WHERE status = 'active'\) AS total_students/);
        assert.match(statsQuery, /\(SELECT count\(\*\)::integer FROM subjects WHERE is_active\) AS active_subjects/);
    });
});

test("CSRF rejection and logout revocation use the server-side session", async () => {
    const rawSession = "raw-session-token";
    const rawCsrf = "raw-csrf-token";
    const sessionHash = hashOpaqueToken(rawSession);
    const csrfHash = hashOpaqueToken(rawCsrf);
    const queries = [];
    const pool = {
        async query(sql, parameters) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            queries.push({ sql: normalized, parameters });
            if (normalized.startsWith("SELECT s.id")) {
                return {
                    rows: [{
                        id: "session-id",
                        created_at: new Date(),
                        expires_at: new Date(Date.now() + ABSOLUTE_TIMEOUT_MS),
                        last_used_at: new Date(),
                        revoked_at: null,
                        csrf_token_hash: csrfHash,
                        user_id: "admin-id",
                        email: "admin@example.test",
                        role: "admin",
                        is_active: true
                    }]
                };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET last_used_at")) {
                return { rows: [{ id: "session-id" }] };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET revoked_at")) {
                return { rows: [{ id: "session-id" }] };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const missingCsrf = await fetch(`${baseUrl}/api/auth/logout`, {
            method: "POST",
            headers: {
                Origin: "http://127.0.0.1:5501",
                Cookie: `eagles_session=${rawSession}`
            }
        });
        assert.equal(missingCsrf.status, 403);

        const wrongCsrf = await fetch(`${baseUrl}/api/auth/logout`, {
            method: "POST",
            headers: {
                Origin: "http://127.0.0.1:5501",
                Cookie: `eagles_session=${rawSession}`,
                "X-CSRF-Token": "wrong-token"
            }
        });
        assert.equal(wrongCsrf.status, 403);

        const validLogout = await fetch(`${baseUrl}/api/auth/logout`, {
            method: "POST",
            headers: {
                Origin: "http://127.0.0.1:5501",
                Cookie: `eagles_session=${rawSession}`,
                "X-CSRF-Token": rawCsrf
            }
        });
        assert.equal(validLogout.status, 200);
        assert.deepEqual(await validLogout.json(), { success: true });
        assert.equal(validLogout.headers.get("set-cookie")?.includes("eagles_session="), true);
        assert.equal(
            queries.some(query =>
                query.sql.includes("revoked_at") &&
                query.parameters[0] === sessionHash
            ),
            true
        );
    });
});

test("logout clears the browser cookie and reports failure when revocation fails", async () => {
    const rawSession = "logout-session-token";
    const rawCsrf = "logout-csrf-token";
    const pool = {
        async query(sql) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (normalized.startsWith("SELECT s.id")) {
                return {
                    rows: [{
                        id: "session-id",
                        created_at: new Date(),
                        expires_at: new Date(Date.now() + ABSOLUTE_TIMEOUT_MS),
                        last_used_at: new Date(),
                        revoked_at: null,
                        csrf_token_hash: hashOpaqueToken(rawCsrf),
                        user_id: "admin-id",
                        email: "admin@example.test",
                        role: "admin",
                        is_active: true
                    }]
                };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET last_used_at")) {
                return { rows: [{ id: "session-id" }] };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET revoked_at")) {
                throw new Error("Database unavailable.");
            }
            throw new Error(`Unexpected query: ${normalized}`);
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const response = await fetch(`${baseUrl}/api/auth/logout`, {
            method: "POST",
            headers: {
                Origin: "http://127.0.0.1:5501",
                Cookie: `eagles_session=${rawSession}`,
                "X-CSRF-Token": rawCsrf
            }
        });
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), { error: "Logout could not be completed." });
        assert.match(response.headers.get("set-cookie") || "", /eagles_session=;/);
        assert.match(response.headers.get("set-cookie") || "", /Expires=Thu, 01 Jan 1970/);
    });
});

test("frontend API base preserves local host for cookies and requires production configuration", async () => {
    const source = await readFile(
        new URL("../../js/auth-client.js", import.meta.url),
        "utf8"
    );
    async function loginUrl(pageUrl, apiBase) {
        let requestedUrl;
        const context = {
            document: {
                querySelector() {
                    return { content: apiBase };
                }
            },
            window: { location: new URL(pageUrl) },
            URL,
            Headers,
            sessionStorage: {
                getItem() { return null; },
                setItem() {},
                removeItem() {}
            },
            fetch: async url => {
                requestedUrl = url;
                return {
                    ok: true,
                    headers: { get: () => "application/json" },
                    json: async () => ({})
                };
            }
        };
        runInNewContext(source, context);
        await context.window.EaglesAuth.login("admin@example.test", "password");
        return requestedUrl;
    }

    assert.equal(
        await loginUrl("http://127.0.0.1:5501/login.html", ""),
        "http://127.0.0.1:3000/api/auth/login"
    );
    assert.equal(
        await loginUrl("http://localhost:5501/login.html", ""),
        "http://localhost:3000/api/auth/login"
    );
    assert.equal(
        await loginUrl("http://[::1]:5501/login.html", ""),
        "http://[::1]:3000/api/auth/login"
    );
    assert.equal(
        await loginUrl("https://school.example/login.html", "https://api.example"),
        "https://api.example/api/auth/login"
    );
    await assert.rejects(
        loginUrl("https://school.example/login.html", ""),
        /API configuration is missing/
    );
    await assert.rejects(
        loginUrl("https://school.example/login.html", "https://user:pass@api.example"),
        /API configuration is invalid/
    );
});

test("frontend report downloads use the mounted POST route and administrator CSRF token", async () => {
    const source = await readFile(
        new URL("../../js/auth-client.js", import.meta.url),
        "utf8"
    );
    const requests = [];
    const context = {
        document: { querySelector: () => ({ content: "https://api.example/api" }) },
        window: { location: new URL("https://school.example/admin-dashboard.html") },
        URL,
        Headers,
        sessionStorage: {
            getItem: () => "csrf-token",
            setItem() {},
            removeItem() {}
        },
        fetch: async (url, options) => {
            requests.push({ url, options });
            return {
                ok: true,
                headers: { get: () => "application/pdf" },
                json: async () => ({})
            };
        }
    };
    runInNewContext(source, context);

    const payload = {
        termId: "term-id",
        bulk: false,
        reports: [{ studentId: "student-id", classId: "class-id" }]
    };
    await context.window.EaglesAuth.downloadAdminReports(payload);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://api.example/api/admin/reports/download");
    assert.equal(requests[0].options.method, "POST");
    assert.equal(requests[0].options.credentials, "include");
    assert.equal(requests[0].options.headers.get("X-CSRF-Token"), "csrf-token");
    assert.deepEqual(JSON.parse(requests[0].options.body), payload);
});

test("frontend subject APIs use the shared authenticated API client", async () => {
    const source = await readFile(
        new URL("../../js/auth-client.js", import.meta.url),
        "utf8"
    );
    const requests = [];
    const context = {
        document: {
            querySelector() {
                return { content: "" };
            }
        },
        window: { location: new URL("http://localhost:5501/admin-dashboard.html") },
        URL,
        Headers,
        sessionStorage: {
            getItem() { return "csrf-token"; },
            setItem() {},
            removeItem() {}
        },
        fetch: async (url, options) => {
            requests.push({ url, options });
            const body = options.method === "POST"
                ? { subject: { id: "subject-id", isActive: true } }
                : { subjects: [] };
            return {
                ok: true,
                headers: { get: () => "application/json" },
                json: async () => body
            };
        },
        console: { info() {}, error() {} }
    };
    runInNewContext(source, context);

    await context.window.EaglesAuth.createSubject({
        name: "Biology",
        code: "BIO",
        forms: [2, 3]
    });
    await context.window.EaglesAuth.subjects();

    assert.equal(requests[0].url, "http://localhost:3000/api/admin/subjects");
    assert.equal(requests[0].options.method, "POST");
    assert.equal(requests[0].options.credentials, "include");
    assert.equal(requests[0].options.headers.get("X-CSRF-Token"), "csrf-token");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        name: "Biology",
        code: "BIO",
        forms: [2, 3]
    });
    assert.equal(requests[1].url, "http://localhost:3000/api/admin/subjects");
});

test("teacher class assignment updates send the selected class and surface validation details", async () => {
    const source = await readFile(
        new URL("../../js/auth-client.js", import.meta.url),
        "utf8"
    );
    const requests = [];
    const context = {
        document: { querySelector: () => ({ content: "" }) },
        window: { location: new URL("http://localhost:5501/admin-dashboard.html") },
        URL,
        Headers,
        sessionStorage: {
            getItem: () => "csrf-token",
            setItem() {},
            removeItem() {}
        },
        fetch: async (url, options) => {
            requests.push({ url, options });
            return {
                ok: false,
                headers: { get: () => "application/json" },
                json: async () => ({
                    error: "Invalid request",
                    details: {
                        body: {
                            fieldErrors: { classId: ["Invalid UUID"] },
                            formErrors: ["Unrecognized key: extra"]
                        }
                    }
                })
            };
        }
    };
    runInNewContext(source, context);

    await assert.rejects(
        context.window.EaglesAuth.updateTeacherSubjects(
            "teacher-id", ["subject-id"], "", "class-id"
        ),
        error => {
            assert.match(error.message, /body\.classId: Invalid UUID/);
            assert.match(error.message, /body: Unrecognized key: extra/);
            return true;
        }
    );
    assert.equal(requests[0].url, "http://localhost:3000/api/admin/teachers/teacher-id/subjects");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        subjectIds: ["subject-id"],
        classId: "class-id"
    });
});

test("frontend student and class APIs use the authenticated admin endpoints", async () => {
    const source = await readFile(
        new URL("../../js/auth-client.js", import.meta.url),
        "utf8"
    );
    const requests = [];
    const context = {
        document: { querySelector: () => ({ content: "" }) },
        window: { location: new URL("http://localhost:5501/admin-dashboard.html") },
        URL,
        Headers,
        sessionStorage: {
            getItem: () => "csrf-token",
            setItem() {},
            removeItem() {}
        },
        fetch: async (url, options) => {
            requests.push({ url, options });
            return {
                ok: true,
                headers: { get: () => "application/json" },
                json: async () => url.endsWith("/classes")
                    ? { classes: [] }
                    : options.method === "GET"
                        ? { students: [] }
                        : { student: { id: "student-id" } }
            };
        }
    };
    runInNewContext(source, context);

    await context.window.EaglesAuth.students();
    await context.window.EaglesAuth.classes();
    await context.window.EaglesAuth.createStudent({ fullName: "Amina", classId: null });
    await context.window.EaglesAuth.updateStudent("student-id", { fullName: "Amina", classId: null });

    assert.deepEqual(requests.map(item => item.url), [
        "http://localhost:3000/api/admin/students",
        "http://localhost:3000/api/admin/classes",
        "http://localhost:3000/api/admin/students",
        "http://localhost:3000/api/admin/students/student-id"
    ]);
    assert.equal(requests[2].options.method, "POST");
    assert.equal(requests[3].options.method, "PUT");
    assert.equal(requests[3].options.headers.get("X-CSRF-Token"), "csrf-token");
});

test("login rejects frontend actor identity and originless state changes", async () => {
    const pool = {
        async query() {
            throw new Error("Identity-bearing login should be rejected before database queries.");
        }
    };
    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"]
        },
        poolProvider: () => pool
    });

    await withServer(app, async baseUrl => {
        const actorPayload = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: "http://127.0.0.1:5501"
            },
            body: JSON.stringify({
                email: "admin@example.test",
                password: "password",
                userId: "attacker-id",
                role: "admin"
            })
        });
        assert.equal(actorPayload.status, 400);

        const originless = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                email: "admin@example.test",
                password: "password"
            })
        });
        assert.equal(originless.status, 403);
    });
});

test("expired, revoked and idle sessions are rejected", async () => {
    const now = new Date();
    const invalidSessions = [
        {
            revoked_at: now,
            expires_at: new Date(now.getTime() + 60000),
            last_used_at: now
        },
        {
            revoked_at: null,
            expires_at: new Date(now.getTime() - 1),
            last_used_at: now
        },
        {
            revoked_at: null,
            expires_at: new Date(now.getTime() + 60000),
            last_used_at: new Date(now.getTime() - IDLE_TIMEOUT_MS - 1)
        }
    ];

    for (const invalid of invalidSessions) {
        const pool = {
            async query(sql) {
                const normalized = sql.replace(/\s+/g, " ").trim();
                if (normalized.startsWith("SELECT s.id")) {
                    return {
                        rows: [{
                            id: "session-id",
                            is_active: true,
                            role: "admin",
                            email: "admin@example.test",
                            csrf_token_hash: "0".repeat(64),
                            user_id: "admin-id",
                            ...invalid
                        }]
                    };
                }
                if (normalized.startsWith("UPDATE auth_sessions")) return { rows: [] };
                throw new Error(`Unexpected query: ${normalized}`);
            }
        };
        const app = createApp({
            appConfig: {
                nodeEnv: "development",
                frontendOrigins: ["http://127.0.0.1:5501"]
            },
            poolProvider: () => pool
        });
        await withServer(app, async baseUrl => {
            const result = await fetch(`${baseUrl}/api/auth/me`, {
                headers: { Cookie: "eagles_session=raw-token" }
            });
            assert.equal(result.status, 401);
        });
    }
});
