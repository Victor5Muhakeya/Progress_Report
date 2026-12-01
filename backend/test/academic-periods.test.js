import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { hashOpaqueToken } from "../src/auth/session.js";
import { createApp } from "../src/app.js";

const origin = "http://127.0.0.1:5501";
const sessionToken = "academic-period-session";
const csrfToken = "academic-period-csrf";
const yearOneId = "11111111-1111-4111-8111-111111111111";
const yearTwoId = "22222222-2222-4222-8222-222222222222";
const termOneId = "33333333-3333-4333-8333-333333333333";
const termTwoId = "44444444-4444-4444-8444-444444444444";

function createPool() {
    const years = [
        { id: yearOneId, label: "2025 / 2026", isActive: true, startsOn: null, endsOn: null },
        { id: yearTwoId, label: "2026 / 2027", isActive: false, startsOn: null, endsOn: null }
    ];
    const terms = [
        { id: termOneId, academicYearId: yearOneId, name: "Term 1", isActive: true, startsOn: null, endsOn: null },
        { id: termTwoId, academicYearId: yearOneId, name: "Term 2", isActive: false, startsOn: null, endsOn: null }
    ];
    const createdAt = new Date().toISOString();

    async function query(sql, parameters = []) {
        const normalized = sql.replace(/\s+/g, " ").trim();
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [] };
        if (normalized.startsWith("SELECT s.id, s.created_at")) {
            return {
                rows: [{
                    id: "session-id",
                    created_at: new Date(Date.now() - 1000),
                    expires_at: new Date(Date.now() + 60_000),
                    last_used_at: new Date(),
                    revoked_at: null,
                    csrf_token_hash: hashOpaqueToken(csrfToken),
                    user_id: "admin-id",
                    email: "admin@example.test",
                    display_name: "Admin",
                    role: "admin",
                    is_active: true
                }]
            };
        }
        if (normalized.startsWith("UPDATE auth_sessions SET last_used_at")) {
            return { rows: [{ id: "session-id" }] };
        }
        if (normalized.startsWith("SELECT id, label, starts_on")) {
            return { rows: years };
        }
        if (normalized.startsWith("SELECT id, academic_year_id AS")) {
            return {
                rows: terms.filter(term => !parameters[0] || term.academicYearId === parameters[0])
            };
        }
        if (normalized.startsWith("INSERT INTO academic_years")) {
            const year = {
                id: "55555555-5555-4555-8555-555555555555",
                label: parameters[0],
                startsOn: parameters[1],
                endsOn: parameters[2],
                isActive: false,
                createdAt
            };
            years.push(year);
            return { rows: [year] };
        }
        if (normalized.startsWith("INSERT INTO terms")) {
            const term = {
                id: "66666666-6666-4666-8666-666666666666",
                academicYearId: parameters[0],
                name: parameters[1],
                startsOn: parameters[2],
                endsOn: parameters[3],
                isActive: false,
                createdAt
            };
            terms.push(term);
            return { rows: [term] };
        }
        if (normalized.startsWith("SELECT id FROM academic_years WHERE id = $1 FOR UPDATE")) {
            return { rows: years.some(year => year.id === parameters[0]) ? [{ id: parameters[0] }] : [] };
        }
        if (normalized.startsWith("UPDATE academic_years SET is_active = false")) {
            years.forEach(year => {
                if (year.id !== parameters[0]) year.isActive = false;
            });
            return { rows: [] };
        }
        if (normalized.startsWith("UPDATE academic_years SET is_active = $2")) {
            const year = years.find(item => item.id === parameters[0]);
            if (!year) return { rows: [] };
            year.isActive = parameters[1];
            return { rows: [year] };
        }
        if (normalized.startsWith("SELECT academic_year_id FROM terms")) {
            const term = terms.find(item => item.id === parameters[0]);
            return { rows: term ? [{ academic_year_id: term.academicYearId }] : [] };
        }
        if (normalized.startsWith("UPDATE terms SET is_open = false")) {
            terms.forEach(term => {
                if (term.academicYearId === parameters[0] && term.id !== parameters[1]) {
                    term.isActive = false;
                }
            });
            return { rows: [] };
        }
        if (normalized.startsWith("UPDATE terms SET is_open = $2")) {
            const term = terms.find(item => item.id === parameters[0]);
            if (!term) return { rows: [] };
            term.isActive = parameters[1];
            return { rows: [term] };
        }
        throw new Error(`Unexpected query: ${normalized}`);
    }

    return {
        years,
        terms,
        query,
        async connect() {
            return {
                query,
                release() {}
            };
        }
    };
}

async function withServer(pool, run) {
    const server = createServer(createApp({
        appConfig: { nodeEnv: "development", frontendOrigins: [origin] },
        poolProvider: () => pool
    }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    try {
        await run(`http://127.0.0.1:${address.port}`);
    } finally {
        server.close();
        await once(server, "close");
    }
}

function adminHeaders({ csrf = true } = {}) {
    const headers = {
        Cookie: `eagles_session=${sessionToken}`,
        Origin: origin
    };
    if (csrf) headers["X-CSRF-Token"] = csrfToken;
    return headers;
}

test("academic years and terms are listed and created through authenticated APIs", async () => {
    const pool = createPool();
    await withServer(pool, async baseUrl => {
        const yearList = await fetch(`${baseUrl}/api/admin/academic-years`, {
            headers: adminHeaders()
        });
        assert.equal(yearList.status, 200);
        assert.equal((await yearList.json()).academicYears.length, 2);

        const createdYear = await fetch(`${baseUrl}/api/admin/academic-years`, {
            method: "POST",
            headers: { ...adminHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ label: "2027 / 2028", startsOn: "2027-02-01" })
        });
        assert.equal(createdYear.status, 201);
        const year = (await createdYear.json()).academicYear;
        assert.equal(year.label, "2027 / 2028");
        assert.equal(year.startsOn, "2027-02-01");
        assert.equal(year.endsOn, null);
        assert.equal(year.isActive, false);
        assert.equal(typeof year.createdAt, "string");

        const createdTerm = await fetch(`${baseUrl}/api/admin/terms`, {
            method: "POST",
            headers: { ...adminHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({
                academicYearId: yearTwoId,
                name: "Term 1",
                startsOn: "2026-02-01",
                endsOn: "2026-05-01"
            })
        });
        assert.equal(createdTerm.status, 201);
        assert.equal((await createdTerm.json()).term.isActive, false);

        const termList = await fetch(`${baseUrl}/api/admin/terms?academicYearId=${yearTwoId}`, {
            headers: adminHeaders()
        });
        assert.equal(termList.status, 200);
        assert.equal((await termList.json()).terms.length, 1);
    });
});

test("active year and term updates are authenticated, CSRF protected, and replace prior active records", async () => {
    const pool = createPool();
    await withServer(pool, async baseUrl => {
        const rejected = await fetch(`${baseUrl}/api/admin/academic-years/${yearTwoId}/active`, {
            method: "PATCH",
            headers: { ...adminHeaders({ csrf: false }), "Content-Type": "application/json" },
            body: JSON.stringify({ isActive: true })
        });
        assert.equal(rejected.status, 403);

        const missingYear = await fetch(`${baseUrl}/api/admin/academic-years/77777777-7777-4777-8777-777777777777/active`, {
            method: "PATCH",
            headers: { ...adminHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ isActive: true })
        });
        assert.equal(missingYear.status, 404);
        assert.equal(pool.years.find(year => year.id === yearOneId).isActive, true);

        const yearResponse = await fetch(`${baseUrl}/api/admin/academic-years/${yearTwoId}/active`, {
            method: "PATCH",
            headers: { ...adminHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ isActive: true })
        });
        assert.equal(yearResponse.status, 200);
        assert.equal(pool.years.find(year => year.id === yearTwoId).isActive, true);
        assert.equal(pool.years.find(year => year.id === yearOneId).isActive, false);

        const termResponse = await fetch(`${baseUrl}/api/admin/terms/${termTwoId}/active`, {
            method: "PATCH",
            headers: { ...adminHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ isActive: true })
        });
        assert.equal(termResponse.status, 200);
        assert.equal(pool.terms.find(term => term.id === termTwoId).isActive, true);
        assert.equal(pool.terms.find(term => term.id === termOneId).isActive, false);
    });
});
