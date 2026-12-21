import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import argon2 from "argon2";
import { hashOpaqueToken } from "../src/auth/session.js";
import { createApp } from "../src/app.js";
import { ABSOLUTE_TIMEOUT_MS } from "../src/auth/session.js";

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

test("migration 016 allows a pending-invite administrator but still requires the hash once activated", async () => {
    const sql = await readFile(
        new URL("../src/db/migrations/016_admin_pending_invite.sql", import.meta.url),
        "utf8"
    );
    assert.match(sql, /ADD COLUMN IF NOT EXISTS password_set boolean/);
    assert.match(sql, /DROP CONSTRAINT IF EXISTS users_admin_password_hash_ck/);
    assert.match(sql, /ADD CONSTRAINT users_admin_password_hash_ck/);
    assert.match(
        sql,
        /password_set\s+AND password_hash IS NOT NULL\s+AND btrim\(password_hash\) <> ''/
    );
    assert.match(sql, /OR password_hash IS NULL/);
    // The constraint is never dropped entirely.
    assert.doesNotMatch(sql, /^\s*ALTER TABLE users\s+DROP CONSTRAINT users_admin_password_hash_ck;/im);
});

test("POST /api/admins creates a pending-invite admin, sends the invite, and the create-password flow sets the hash", async () => {
    const originalFetch = globalThis.fetch;
    const providerRequests = [];
    const magicAccessToken = "admin-supabase-access-token";
    const adminEmail = "gladys@example.test";
    const adminId = "99999999-9999-4999-9999-999999999999";
    const rawSession = "raw-created-admin-session";
    const rawCsrf = "raw-created-admin-csrf";
    const queries = [];
    let storedAdminPasswordHash = null;
    let storedAdminPasswordSet = false;
    const originalConsoleInfo = console.info;
    console.info = () => {};

    globalThis.fetch = async (url, options) => {
        providerRequests.push({ url: String(url), options });
        if (String(url).includes("/auth/v1/")) {
            if (String(url).includes("/auth/v1/invite")) {
                return new Response(JSON.stringify({ id: "supabase-user" }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" }
                });
            }
            if (String(url).includes("/auth/v1/verify")) {
                return new Response(JSON.stringify({
                    access_token: magicAccessToken,
                    user: { email: adminEmail }
                }), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ email: adminEmail }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            });
        }
        return originalFetch(url, options);
    };

    const sessionRow = {
        id: "session-id",
        created_at: new Date(),
        expires_at: new Date(Date.now() + ABSOLUTE_TIMEOUT_MS),
        last_used_at: new Date(),
        revoked_at: null,
        csrf_token_hash: hashOpaqueToken("raw-created-admin-csrf"),
        user_id: adminId,
        email: adminEmail,
        display_name: "Gladys Mwansa",
        role: "admin",
        is_active: true
    };

    const pool = {
        async query(sqlText, parameters = []) {
            const normalized = sqlText.replace(/\s+/g, " ").trim();
            queries.push(normalized);
            if (normalized.includes("FROM auth_sessions AS s")) {
                return { rows: [sessionRow] };
            }
            if (normalized.includes("INSERT INTO auth_login_rate_limits")) {
                return { rows: [{ attempt_count: 1 }] };
            }
            if (normalized.includes("DELETE FROM auth_login_rate_limits")) {
                return { rows: [] };
            }
            if (normalized.startsWith("SELECT id, email, display_name, role, is_active, password_hash")) {
                if (!storedAdminPasswordSet) return { rows: [] };
                return { rows: [{
                    id: adminId,
                    email: adminEmail,
                    display_name: "Gladys Mwansa",
                    role: "admin",
                    is_active: true,
                    password_hash: storedAdminPasswordHash
                }] };
            }
            if (normalized.startsWith("INSERT INTO auth_sessions")) {
                return { rows: [{ id: "login-session-id" }] };
            }
            if (normalized.startsWith("UPDATE auth_sessions SET last_used_at")) {
                return { rows: [{ id: "session-id" }] };
            }
            if (normalized.startsWith("INSERT INTO users (email, role, is_active, display_name, password_set)")) {
                return { rows: [{
                    id: adminId,
                    email: adminEmail,
                    displayName: "Gladys Mwansa",
                    isActive: true,
                    passwordSet: false,
                    createdAt: new Date()
                }] };
            }
            if (normalized.startsWith("SELECT users.id, users.email") && normalized.includes("FROM users")) {
                return { rows: [{
                    id: adminId,
                    email: adminEmail,
                    displayName: "Gladys Mwansa",
                    isActive: true,
                    passwordSet: storedAdminPasswordSet,
                    createdAt: new Date()
                }] };
            }
            if (normalized.startsWith("SELECT id, email FROM users")) {
                return { rows: [{ id: adminId, email: adminEmail }] };
            }
            if (normalized.includes("SELECT id, email, display_name, password_hash, password_set")) {
                if (!storedAdminPasswordSet) return { rows: [{ id: adminId, email: adminEmail, display_name: "Gladys Mwansa", password_hash: null, password_set: false }] };
                return { rows: [{
                    id: adminId,
                    email: adminEmail,
                    display_name: "Gladys Mwansa",
                    password_hash: storedAdminPasswordHash,
                    password_set: true
                }] };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        },
        async connect() {
            return {
                async query(sqlText, parameters = []) {
                    const normalized = sqlText.replace(/\s+/g, " ").trim();
                    queries.push(normalized);
                    if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
                        return { rows: [] };
                    }
                    if (normalized.startsWith("UPDATE users SET password_hash")) {
                        storedAdminPasswordHash = parameters[1];
                        storedAdminPasswordSet = true;
                        return { rows: [] };
                    }
                    if (normalized.startsWith("INSERT INTO auth_sessions")) return { rows: [] };
                    throw new Error(`Unexpected admin setup query: ${normalized}`);
                },
                release() {}
            };
        }
    };

    const app = createApp({
        appConfig: {
            nodeEnv: "development",
            frontendOrigins: ["http://127.0.0.1:5501"],
            supabaseUrl: "https://school.example.test",
            supabaseAnonKey: "test-anon-key",
            supabaseServiceRoleKey: "test-service-role-key",
            supabaseAuthRedirectUrl: "http://127.0.0.1:5501/set-password.html"
        },
        poolProvider: () => pool
    });

    try {
        await withServer(app, async baseUrl => {
            const headers = {
                Origin: "http://127.0.0.1:5501",
                "Content-Type": "application/json",
                Cookie: `eagles_session=${rawSession}`,
                "X-CSRF-Token": rawCsrf
            };

            // 1. Admin creates the new admin — pending invite, no password.
            const created = await fetch(`${baseUrl}/api/admin/admins`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    firstName: "Gladys",
                    lastName: "Mwansa",
                    email: adminEmail
                })
            });
            assert.equal(created.status, 201);
            const createdBody = await created.json();
            assert.equal(createdBody.admin.passwordSet, false);
            assert.match(
                createdBody.message,
                /Invite sent to gladys@example\.test - they must click the link to create their password\./
            );
            const insert = queries.find(query =>
                query.includes("INSERT INTO users (email, role, is_active, display_name, password_set)")
            );
            assert.ok(insert);
            assert.match(insert, /password_set/);
            const invite = providerRequests.find(({ url }) => url.includes("/auth/v1/invite"));
            assert.ok(invite);
            assert.equal(JSON.parse(invite.options.body).email, adminEmail);

            // 2. Resend invite endpoint works.
            const resent = await fetch(`${baseUrl}/api/admin/admins/${adminId}/resend-invite`, {
                method: "POST",
                headers
            });
            assert.equal(resent.status, 200);
            assert.equal((await resent.json()).emailSent, true);

            // 3. New admin verifies the emailed invite token (same endpoint as teachers).
            const verified = await fetch(`${baseUrl}/api/auth/teacher-verify-invite`, {
                method: "POST",
                headers: {
                    Origin: "http://127.0.0.1:5501",
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ tokenHash: "opaque-invite-token-hash" })
            });
            assert.equal(verified.status, 200);
            const verifiedBody = await verified.json();
            assert.equal(verifiedBody.account.role, "admin");
            assert.equal(verifiedBody.hasPassword, false);
            assert.equal(verifiedBody.accessToken, magicAccessToken);

            // 4. New admin creates a password — hash stored, constraint satisfied.
            const password = "SI_SECRET_PASSWORD_9KDMWQ22";
            const saved = await fetch(`${baseUrl}/api/auth/teacher-set-password`, {
                method: "POST",
                headers: {
                    Origin: "http://127.0.0.1:5501",
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${magicAccessToken}`
                },
                body: JSON.stringify({ newPassword: password })
            });
            assert.equal(saved.status, 200);
            assert.equal(storedAdminPasswordSet, true);
            assert.match(storedAdminPasswordHash, /^\$argon2id\$/);
            assert.equal(await argon2.verify(storedAdminPasswordHash, password), true);
            const update = queries.find(query => query.startsWith("UPDATE users SET password_hash"));
            assert.match(update, /password_set = true/);

            // 5. Admin can now log in via the normal login route.
            const login = await fetch(`${baseUrl}/api/auth/login`, {
                method: "POST",
                headers: {
                    Origin: "http://127.0.0.1:5501",
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ email: adminEmail, password })
            });
            assert.equal(login.status, 200);
            const loginBody = await login.json();
            assert.equal(loginBody.user.role, "admin");
        });

        // 6. Create Password page handles role=admin and redirects to the admin dashboard.
        const setPage = await readFile(
            new URL("../../js/set-password.js", import.meta.url),
            "utf8"
        );
        assert.match(setPage, /eagles_setup_role/);
        assert.match(setPage, /admin-dashboard\.html/);
        assert.doesNotMatch(setPage, /otp|one-time password/i);

        // 7. Invite email failure surfaces the resend message, not a password.
        const adminPage = await readFile(
            new URL("../../js/admin-dashboard.js", import.meta.url),
            "utf8"
        );
        assert.match(adminPage, /Admin created but invite email failed - Resend invite/);
        assert.match(adminPage, /data-admin-resend-invite/);
    } finally {
        globalThis.fetch = originalFetch;
        console.info = originalConsoleInfo;
    }
});
