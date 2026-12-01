import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import argon2 from "argon2";
import {
    UncertainCommitError,
    checkAdminStatus,
    hashAdminPassword,
    loadProvisioningConfig,
    main,
    normalizeAdminEmail,
    parseProvisioningArguments,
    provisionAdmin,
    readSecret,
    validateAdminPassword,
    verifyMigrationPrerequisites,
    verifyProvisioningTarget
} from "../scripts/provision-admin.js";

const target = {
    databaseUrl: "postgresql://provisioner:secret@db.example.test:5432/reports",
    expectedDatabase: "reports",
    schema: "eagles_stage2"
};

function createClient({ actualDatabase = "reports", actualSchema = "eagles_stage2", adminCount = 0, duplicate = false, accountRole = "admin", accountActive = true, ledger = ["001_initial_schema.sql", "002_integrity_and_auth_foundation.sql"], ledgerStructure = true, insertError, commitError } = {}) {
    const calls = [];
    const client = {
        async query(sql, parameters) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            calls.push({ sql: normalized, parameters });
            if (normalized.startsWith("SET ")) return { rows: [] };
            if (normalized.startsWith("SELECT c.relkind AS relation_kind")) {
                return ledgerStructure
                    ? { rows: [
                        { relation_kind: "r", column_name: "version", data_type: "text", is_not_null: true, default_expression: null, is_primary_key: true },
                        { relation_kind: "r", column_name: "applied_at", data_type: "timestamp with time zone", is_not_null: true, default_expression: "now()", is_primary_key: false }
                    ] }
                    : { rows: [] };
            }
            if (normalized === "SELECT version FROM schema_migrations ORDER BY version") {
                return { rows: ledger.map(version => ({ version })) };
            }
            if (normalized.startsWith("SELECT current_database()")) {
                return { rows: [{ database_name: actualDatabase, schema_name: actualSchema }] };
            }
            if (normalized.includes("information_schema.columns")) {
                return { rows: [{ column_default: "gen_random_uuid()", is_nullable: "NO", data_type: "uuid" }] };
            }
            if (normalized.includes("FROM pg_indexes")) {
                return {
                    rows: [
                        {
                            indexname: "users_email_lower_uq",
                            indexdef: "CREATE UNIQUE INDEX users_email_lower_uq ON eagles_stage2.users USING btree (lower(email))"
                        },
                        {
                            indexname: "users_at_most_one_admin_uq",
                            indexdef: "CREATE UNIQUE INDEX users_at_most_one_admin_uq ON eagles_stage2.users USING btree (role) WHERE (role = 'admin'::text)"
                        }
                    ]
                };
            }
            if (normalized.includes("count(*)::integer AS count")) return { rows: [{ count: adminCount }] };
            if (normalized === "SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1") {
                return { rowCount: duplicate ? 1 : 0, rows: duplicate ? [{ 1: 1 }] : [] };
            }
            if (normalized.startsWith('SELECT "eagles_stage2".create_first_administrator')) {
                if (insertError) throw insertError;
                return { rows: [{ id: "generated-id" }] };
            }
            if (normalized === "COMMIT" && commitError) throw commitError;
            if (normalized === "ROLLBACK") return { rows: [] };
            if (normalized === "SELECT pg_advisory_xact_lock($1)") return { rows: [] };
            if (normalized === "SELECT role, is_active FROM users WHERE lower(email) = $1") {
                return { rows: duplicate ? [{ role: accountRole, is_active: accountActive }] : [] };
            }
            return { rows: [] };
        },
        release() {}
    };
    return { client, calls };
}

function createPool(options) {
    const harness = createClient(options);
    return { ...harness, pool: { async connect() { return harness.client; } } };
}

test("administrator email is normalized and validated", () => {
    assert.equal(normalizeAdminEmail("  Admin@Example.COM "), "admin@example.com");
    assert.throws(() => normalizeAdminEmail("not-an-email"), /invalid/i);
});

test("administrator password validation requires confirmation and safe length", () => {
    assert.doesNotThrow(() => validateAdminPassword("correct horse battery", "correct horse battery"));
    assert.throws(() => validateAdminPassword("short", "short"), /12 characters/);
    assert.throws(() => validateAdminPassword("correct horse battery", "different password"), /match/);
});

test("Argon2id hashing returns a complete PHC string", async () => {
    const hash = await hashAdminPassword("correct horse battery");
    assert.match(hash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$[^$]+\$[^$]+$/);
    assert.equal(await argon2.verify(hash, "correct horse battery"), true);
    assert.equal(await argon2.verify(hash, "wrong password"), false);
});

test("concealed input does not echo the entered password and restores raw mode", async () => {
    const input = new EventEmitter();
    input.isTTY = true;
    input.isRaw = false;
    const rawModeCalls = [];
    input.setRawMode = value => rawModeCalls.push(value);
    input.resume = () => {};
    input.pause = () => {};
    const output = { writes: [], write(value) { this.writes.push(value); } };

    const secretPromise = readSecret("Password: ", { input, output });
    input.emit("data", Buffer.from("secret-value\r"));
    assert.equal(await secretPromise, "secret-value");
    assert.deepEqual(rawModeCalls, [true, false]);
    assert.equal(output.writes.join(""), "Password: \n");
    assert.equal(output.writes.join("").includes("secret-value"), false);
});

test("configuration requires a separate provisioning connection and explicit target", () => {
    assert.throws(() => loadProvisioningConfig({}), /ADMIN_PROVISIONING_DATABASE_URL/);
    assert.throws(() => loadProvisioningConfig({
        ADMIN_PROVISIONING_DATABASE_URL: target.databaseUrl,
        ADMIN_PROVISIONING_DATABASE_NAME: "reports"
    }), /ADMIN_PROVISIONING_SCHEMA/);
    const config = loadProvisioningConfig({
        ADMIN_PROVISIONING_DATABASE_URL: target.databaseUrl,
        ADMIN_PROVISIONING_DATABASE_NAME: "reports",
        ADMIN_PROVISIONING_SCHEMA: "eagles_stage2"
    });
    assert.equal(config.databaseUrl, target.databaseUrl);
});

test("invalid target is rejected before account queries", async () => {
    const harness = createPool({ actualDatabase: "wrong_database" });
    await assert.rejects(
        verifyProvisioningTarget(harness.client, target),
        /target could not be verified/
    );
    assert.equal(harness.calls.some(call => call.sql.includes("FROM users")), false);
});

test("migration prerequisites require the exact contiguous checkpoint and never write", async () => {
    for (const ledger of [
        ["002_integrity_and_auth_foundation.sql"],
        ["001_initial_schema.sql"],
        ["001_initial_schema.sql", "003_auth_security.sql"],
        ["001_initial_schema.sql", "002_integrity_and_auth_foundation.sql", "003_auth_security.sql"],
        ["001_initial_schema.sql", "002_unknown.sql"],
        ["001_initial_schema.sql", "001_initial_schema.sql", "002_integrity_and_auth_foundation.sql"],
        [null, "002_integrity_and_auth_foundation.sql"]
    ]) {
        const harness = createPool({ ledger });
        await assert.rejects(
            verifyMigrationPrerequisites(harness.client, target),
            /exact administrator-provisioning checkpoint/
        );
        assert.equal(harness.calls.some(call => !call.sql.startsWith("SELECT")), false);
    }

    await assert.rejects(
        verifyMigrationPrerequisites(createPool({ ledgerStructure: false }).client, target),
        /missing or has an invalid structure/
    );
});

test("inaccessible migration ledger fails closed", async () => {
    const client = {
        async query(sql) {
            if (sql.includes("pg_class AS c")) throw new Error("permission denied");
            throw new Error("unexpected query");
        }
    };
    await assert.rejects(
        verifyMigrationPrerequisites(client, target),
        /permission denied/
    );
});

test("main verifies the ledger before prompting for a password", async () => {
    const harness = createPool({ ledger: ["001_initial_schema.sql"] });
    let prompted = false;
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    await main([], {
        environment: {
            ADMIN_PROVISIONING_DATABASE_URL: target.databaseUrl,
            ADMIN_PROVISIONING_DATABASE_NAME: target.expectedDatabase,
            ADMIN_PROVISIONING_SCHEMA: target.schema
        },
        pool: harness.pool,
        readLine: async () => {
            prompted = true;
            throw new Error("password prompt should not be reached");
        },
        output: { write() {} }
    });
    process.exitCode = previousExitCode;
    assert.equal(prompted, false);
});

test("ledger verification is read-only and precedes provisioning writes", async () => {
    const harness = createPool();
    await provisionAdmin({
        pool: harness.pool,
        target,
        email: "admin@example.com",
        password: "correct horse battery",
        confirmation: "correct horse battery"
    });
    const lockIndex = harness.calls.findIndex(call => call.sql === "SELECT pg_advisory_xact_lock($1)");
    assert.deepEqual(harness.calls[lockIndex].parameters, [74291863]);
    const ledgerIndex = harness.calls.findIndex(call => call.sql === "SELECT version FROM schema_migrations ORDER BY version");
    const insertIndex = harness.calls.findIndex(call => call.sql.startsWith('SELECT "eagles_stage2".create_first_administrator'));
    assert.ok(lockIndex >= 0 && lockIndex < ledgerIndex && ledgerIndex < insertIndex);
    assert.equal(harness.calls.some(call => /INSERT INTO schema_migrations|UPDATE schema_migrations|DELETE FROM schema_migrations/i.test(call.sql)), false);
});

test("a failed final ledger check rolls back before any administrator insert", async () => {
    const harness = createPool({ ledger: ["001_initial_schema.sql", "003_auth_security.sql"] });
    await assert.rejects(
        provisionAdmin({
            pool: harness.pool,
            target,
            email: "admin@example.com",
            password: "correct horse battery",
            confirmation: "correct horse battery"
        }),
        /exact administrator-provisioning checkpoint/
    );
    assert.equal(harness.calls.some(call => call.sql.startsWith('SELECT "eagles_stage2".create_first_administrator')), false);
    assert.equal(harness.calls.at(-1).sql, "ROLLBACK");
});

test("valid provisioning locks, inserts only an active administrator, and commits", async () => {
    const harness = createPool();
    const result = await provisionAdmin({
        pool: harness.pool,
        target,
        email: " Admin@Example.com ",
        password: "correct horse battery",
        confirmation: "correct horse battery"
    });
    assert.equal(result.id, "generated-id");
    const lockIndex = harness.calls.findIndex(call => call.sql === "SELECT pg_advisory_xact_lock($1)");
    const adminCheckIndex = harness.calls.findIndex(call => call.sql.includes("count(*)::integer AS count"));
    assert.ok(lockIndex >= 0 && adminCheckIndex > lockIndex);
    const functionCall = harness.calls.find(call => call.sql.startsWith('SELECT "eagles_stage2".create_first_administrator'));
    assert.deepEqual(functionCall.parameters.slice(0, 1), ["admin@example.com"]);
    assert.match(functionCall.parameters[1], /^\$argon2id\$/);
    assert.equal(functionCall.parameters.includes("correct horse battery"), false);
    assert.equal(harness.calls.at(-1).sql, "COMMIT");
});

test("existing administrator and duplicate email are refused and rolled back", async () => {
    await assert.rejects(
        provisionAdmin({
            pool: createPool({ adminCount: 1 }).pool,
            target,
            email: "admin@example.com",
            password: "correct horse battery",
            confirmation: "correct horse battery"
        }),
        /administrator already exists/
    );

    const duplicate = createPool({ duplicate: true });
    await assert.rejects(
        provisionAdmin({
            pool: duplicate.pool,
            target,
            email: "admin@example.com",
            password: "correct horse battery",
            confirmation: "correct horse battery"
        }),
        /already in use/
    );
    assert.equal(duplicate.calls.at(-1).sql, "ROLLBACK");
});

test("insert failures roll back and uncertain commits are never retried", async () => {
    const failedInsert = createPool({ insertError: new Error("insert failed") });
    await assert.rejects(
        provisionAdmin({
            pool: failedInsert.pool,
            target,
            email: "admin@example.com",
            password: "correct horse battery",
            confirmation: "correct horse battery"
        }),
        /insert failed/
    );
    assert.equal(failedInsert.calls.at(-1).sql, "ROLLBACK");

    const uncertain = createPool({ commitError: new Error("connection dropped") });
    await assert.rejects(
        provisionAdmin({
            pool: uncertain.pool,
            target,
            email: "admin@example.com",
            password: "correct horse battery",
            confirmation: "correct horse battery"
        }),
        error => error instanceof UncertainCommitError
    );
    assert.equal(uncertain.calls.some(call => call.sql === "ROLLBACK"), false);
    assert.equal(uncertain.calls.filter(call => call.sql.startsWith('SELECT "eagles_stage2".create_first_administrator')).length, 1);
});

test("status checks are read-only and never require a password argument", async () => {
    assert.deepEqual(parseProvisioningArguments([]), { mode: "provision" });
    assert.deepEqual(
        parseProvisioningArguments(["--status", "--email", "Admin@Example.com"]),
        { mode: "status", email: "admin@example.com" }
    );
    assert.throws(
        () => parseProvisioningArguments(["--email", "admin@example.com", "--password", "secret"]),
        /Usage/
    );

    const status = await checkAdminStatus({
        pool: createPool().pool,
        target,
        email: "admin@example.com"
    });
    assert.deepEqual(status, {
        administratorCount: 0,
        outcome: "none",
        exists: false,
        active: false
    });
});

test("status mode distinguishes administrator counts and account ownership", async () => {
    const cases = [
        [{ adminCount: 0 }, "none"],
        [{ adminCount: 1, duplicate: true, accountRole: "admin" }, "matching-admin"],
        [{ adminCount: 1 }, "different-admin-email"],
        [{ adminCount: 2, duplicate: true, accountRole: "admin" }, "multiple"],
        [{ adminCount: 1, duplicate: true, accountRole: "teacher" }, "non-admin-email"]
    ];
    for (const [options, outcome] of cases) {
        const status = await checkAdminStatus({
            pool: createPool(options).pool,
            target,
            email: "admin@example.com"
        });
        assert.equal(status.outcome, outcome);
    }
});

test("secret input restores terminal state on EOF, errors, and repeated cleanup", async () => {
    for (const ending of ["end", "error"]) {
        const input = new EventEmitter();
        input.isTTY = true;
        input.isRaw = false;
        const rawModeCalls = [];
        input.setRawMode = value => rawModeCalls.push(value);
        input.resume = () => {};
        input.pause = () => {};
        const output = { write() {} };
        const pending = readSecret("Password: ", { input, output });
        if (ending === "end") input.emit("end");
        else input.emit("error", new Error("input failed"));
        await assert.rejects(pending);
        assert.deepEqual(rawModeCalls, [true, false]);
        input.emit("end");
        assert.deepEqual(rawModeCalls, [true, false]);
    }
});
