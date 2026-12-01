import assert from "node:assert/strict";
import { test } from "node:test";
import {
    installProvisioningFunction,
    loadProductionInstallerTarget,
    parseInstallerArguments,
    provisioningFunctionTarget
} from "../scripts/install-provisioning-function.js";

const marker = "11111111-2222-3333-4444-555555555555";

function environment(overrides = {}) {
    return {
        ADMIN_PROVISIONING_FUNCTION_DATABASE_URL:
            `postgresql://${provisioningFunctionTarget.ownerRole}:secret@` +
            `${provisioningFunctionTarget.host}:${provisioningFunctionTarget.port}/` +
            provisioningFunctionTarget.database,
        ADMIN_PROVISIONING_FUNCTION_DATABASE_NAME: provisioningFunctionTarget.database,
        ADMIN_PROVISIONING_FUNCTION_SCHEMA: provisioningFunctionTarget.schema,
        ADMIN_PROVISIONING_FUNCTION_OWNER: provisioningFunctionTarget.ownerRole,
        ADMIN_PROVISIONING_FUNCTION_ROLE: provisioningFunctionTarget.provisioningRole,
        ...overrides
    };
}

test("the validated local installer connects without TLS", async () => {
    let poolConfig;
    class Pool {
        constructor(config) { poolConfig = config; }
        async connect() { return { query: async () => ({ rows: [] }), release() {} }; }
        async end() {}
    }
    await assert.rejects(
        installProvisioningFunction({ environment: environment(), identityMarker: marker, Pool }),
        /fixed provisioning target/
    );
    assert.equal(poolConfig.ssl, false);
});

test("connection-string TLS parameters cannot override the local policy", async () => {
    for (const search of ["?sslmode=require", "?sslmode=disable", "?ssl=true"]) {
        const url = new URL(environment().ADMIN_PROVISIONING_FUNCTION_DATABASE_URL);
        url.search = search;
        let connections = 0;
        class Pool { async connect() { connections += 1; throw new Error("must not connect"); } }
        await assert.rejects(
            installProvisioningFunction({
                environment: environment({ ADMIN_PROVISIONING_FUNCTION_DATABASE_URL: url.toString() }),
                identityMarker: marker,
                Pool
            }),
            /approved local provisioning database/
        );
        assert.equal(connections, 0);
    }
});

function poolHarness({ identity = {}, ledger = provisioningFunctionTarget } = {}) {
    const calls = [];
    const client = {
        async query(sql, parameters) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            calls.push({ sql: normalized, parameters });
            if (normalized === "SELECT current_database() AS database_name, current_user AS role_name") {
                return { rows: [{ database_name: provisioningFunctionTarget.database, role_name: provisioningFunctionTarget.ownerRole }] };
            }
            if (normalized.includes("FROM eagles_provisioning.provisioning_database_identity")) {
                return { rows: [{
                    database_name: provisioningFunctionTarget.database,
                    role_name: provisioningFunctionTarget.ownerRole,
                    version_number: 170000,
                    server_port: "5432",
                    identity_marker: marker,
                    purpose: provisioningFunctionTarget.purpose,
                    ...identity
                }] };
            }
            if (normalized.includes("FROM pg_class AS c")) return { rows: [
                { relation_kind: "r", column_name: "version", data_type: "text", is_not_null: true, default_expression: null, is_primary_key: true },
                { relation_kind: "r", column_name: "applied_at", data_type: "timestamp with time zone", is_not_null: true, default_expression: "now()", is_primary_key: false }
            ] };
            if (normalized === 'SELECT version FROM "eagles_provisioning".schema_migrations ORDER BY version') {
                return { rows: (ledger.rows ?? [
                    "001_initial_schema.sql",
                    "002_integrity_and_auth_foundation.sql"
                ]).map(version => ({ version })) };
            }
            return { rows: [] };
        },
        release() {}
    };
    return {
        calls,
        Pool: class {
            async connect() { calls.push({ sql: "POOL.CONNECT" }); return client; }
            async end() { calls.push({ sql: "POOL.END" }); }
        }
    };
}

test("installer rejects remote and shared-database targets before connecting", async () => {
    for (const url of [
        "postgresql://eagles_migration_test:secret@db.example.test:5432/postgres",
        "postgresql://eagles_migration_test:secret@127.0.0.1:54329/eagles_progress_report_test"
    ]) {
        let connections = 0;
        class Pool {
            async connect() { connections += 1; throw new Error("must not connect"); }
        }
        await assert.rejects(
            installProvisioningFunction({
                environment: environment({ ADMIN_PROVISIONING_FUNCTION_DATABASE_URL: url }),
                identityMarker: marker,
                Pool
            }),
            /approved local provisioning database/
        );
        assert.equal(connections, 0);
    }
});

test("installer rejects arbitrary schema and role overrides before connecting", async () => {
    for (const override of [
        { ADMIN_PROVISIONING_FUNCTION_SCHEMA: "public" },
        { ADMIN_PROVISIONING_FUNCTION_OWNER: "postgres" },
        { ADMIN_PROVISIONING_FUNCTION_ROLE: "postgres" }
    ]) {
        let connections = 0;
        class Pool { async connect() { connections += 1; throw new Error("must not connect"); } }
        await assert.rejects(
            installProvisioningFunction({ environment: environment(override), identityMarker: marker, Pool }),
            /fixed local provisioning policy/
        );
        assert.equal(connections, 0);
    }
});

test("installer performs all identity and ledger checks before DDL", async () => {
    const harness = poolHarness({ identity: { identity_marker: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" } });
    await assert.rejects(
        installProvisioningFunction({ environment: environment(), identityMarker: marker, Pool: class extends harness.Pool {} }),
        /fixed provisioning target/
    );
    assert.equal(harness.calls.some(call => /CREATE OR REPLACE FUNCTION|ALTER FUNCTION|GRANT EXECUTE/.test(call.sql)), false);
    assert.equal(harness.calls.at(-1).sql, "POOL.END");
});

test("invalid migration history rolls back before any DDL", async () => {
    const harness = poolHarness({ ledger: { rows: ["001_initial_schema.sql", "003_auth_security.sql"] } });
    await assert.rejects(
        installProvisioningFunction({ environment: environment(), identityMarker: marker, Pool: class extends harness.Pool {} }),
        /exact 001\/002 checkpoint/
    );
    assert.equal(harness.calls.some(call => /CREATE OR REPLACE FUNCTION|ALTER FUNCTION|GRANT EXECUTE/.test(call.sql)), false);
    assert.ok(harness.calls.some(call => call.sql === "ROLLBACK"));
});

test("successful installer orders checkpoint validation before protected DDL", async () => {
    const harness = poolHarness();
    await installProvisioningFunction({ environment: environment(), identityMarker: marker, Pool: class extends harness.Pool {} });
    const checkpointIndex = harness.calls.findIndex(call => call.sql.startsWith('SELECT version FROM "eagles_provisioning".schema_migrations'));
    const ddlIndex = harness.calls.findIndex(call => call.sql.startsWith("CREATE OR REPLACE FUNCTION"));
    assert.ok(checkpointIndex >= 0 && checkpointIndex < ddlIndex);
    assert.equal(harness.calls.some(call => call.sql.includes("secret")), false);
});

function productionEnvironment(overrides = {}) {
    const host = "db.projectref.supabase.co";
    return {
        ADMIN_PROVISIONING_FUNCTION_DATABASE_URL:
            `postgresql://eagles_function_owner:secret@${host}:5432/postgres`,
        ADMIN_PROVISIONING_FUNCTION_DATABASE_HOST: host,
        ADMIN_PROVISIONING_FUNCTION_DATABASE_NAME: "postgres",
        ADMIN_PROVISIONING_FUNCTION_SCHEMA: "public",
        ADMIN_PROVISIONING_FUNCTION_OWNER: "eagles_function_owner",
        ADMIN_PROVISIONING_FUNCTION_ROLE: "eagles_provisioner",
        ADMIN_PROVISIONING_FUNCTION_DATABASE_SSL_CA_FILE: "",
        ...overrides
    };
}

function productionConfirmation(environment = productionEnvironment()) {
    return [
        environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_HOST,
        environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_NAME,
        environment.ADMIN_PROVISIONING_FUNCTION_SCHEMA
    ].join("/");
}

test("production installer arguments require an explicit target confirmation", () => {
    assert.deepEqual(parseInstallerArguments([]), { mode: "local" });
    assert.deepEqual(
        parseInstallerArguments(["--production", "--confirm-target", "db.projectref.supabase.co/postgres/public"]),
        { mode: "production", confirmedTarget: "db.projectref.supabase.co/postgres/public" }
    );
    for (const args of [
        ["--production"],
        ["--production", "--confirm-target", ""],
        ["--confirm-target", "db.projectref.supabase.co/postgres/public"],
        ["--production", "--confirm-target", "db.projectref.supabase.co/postgres/public", "extra"]
    ]) {
        assert.throws(() => parseInstallerArguments(args), /Usage/);
    }
});

test("production target requires matching Supabase host, database, schema, owner, and confirmation", () => {
    const valid = productionEnvironment();
    const target = loadProductionInstallerTarget(valid, productionConfirmation(valid));
    assert.equal(target.host, "db.projectref.supabase.co");
    assert.equal(target.database, "postgres");
    assert.equal(target.schema, "public");
    assert.equal(target.ownerRole, "eagles_function_owner");

    for (const [environment, confirmation] of [
        [valid, "db.projectref.supabase.co/another-db/public"],
        [valid, "db.otherproject.supabase.co/postgres/public"],
        [productionEnvironment({ ADMIN_PROVISIONING_FUNCTION_DATABASE_HOST: "db.otherproject.supabase.co" }), productionConfirmation()],
        [productionEnvironment({ ADMIN_PROVISIONING_FUNCTION_SCHEMA: "private" }), "db.projectref.supabase.co/postgres/private"],
        [productionEnvironment({ ADMIN_PROVISIONING_FUNCTION_DATABASE_URL: "postgresql://eagles_function_owner:secret@db.example.test:5432/postgres" }), productionConfirmation()],
        [productionEnvironment({ ADMIN_PROVISIONING_FUNCTION_DATABASE_URL: "postgresql://other_role:secret@db.projectref.supabase.co:5432/postgres" }), productionConfirmation()],
        [productionEnvironment({ ADMIN_PROVISIONING_FUNCTION_DATABASE_URL: `${valid.ADMIN_PROVISIONING_FUNCTION_DATABASE_URL}?sslmode=disable` }), productionConfirmation()],
        [productionEnvironment({ ADMIN_PROVISIONING_FUNCTION_OWNER: "eagles_provisioner" }), productionConfirmation()]
    ]) {
        assert.throws(() => loadProductionInstallerTarget(environment, confirmation));
    }

    const pooled = productionEnvironment({
        ADMIN_PROVISIONING_FUNCTION_DATABASE_URL:
            "postgresql://eagles_function_owner.projectref:secret@aws-0-region.pooler.supabase.com:6543/postgres",
        ADMIN_PROVISIONING_FUNCTION_DATABASE_HOST: "aws-0-region.pooler.supabase.com"
    });
    assert.equal(
        loadProductionInstallerTarget(pooled, productionConfirmation(pooled)).host,
        "aws-0-region.pooler.supabase.com"
    );
});

function productionPoolHarness({
    target = {},
    privileges = {},
    roles = {},
    tls = {},
    unrelatedPrivilegedFunction = false,
    commitError
} = {}) {
    const calls = [];
    let poolConfig;
    const client = {
        connection: {
            stream: {
                encrypted: true,
                authorized: true,
                getProtocol: () => "TLSv1.3",
                ...tls
            }
        },
        async query(sql, parameters) {
            const normalized = sql.replace(/\s+/g, " ").trim();
            calls.push({ sql: normalized, parameters });
            if (normalized === "COMMIT" && commitError) throw commitError;
            if (normalized.startsWith("SELECT current_database() AS database_name")) {
                return { rows: [{
                    database_name: "postgres",
                    role_name: "eagles_function_owner",
                    server_version: 170000,
                    schema_exists: true,
                    ...target
                }] };
            }
            if (normalized.startsWith("SELECT roles.rolname")) {
                return { rows: [
                    {
                        rolname: "eagles_function_owner",
                        rolsuper: false,
                        rolcreatedb: false,
                        rolcreaterole: false,
                        rolreplication: false,
                        rolbypassrls: false,
                        provisioner_member_of_owner: false,
                        member_of_elevated_role: false,
                        ...roles.owner
                    },
                    {
                        rolname: "eagles_provisioner",
                        rolsuper: false,
                        rolcreatedb: false,
                        rolcreaterole: false,
                        rolreplication: false,
                        rolbypassrls: false,
                        provisioner_member_of_owner: false,
                        member_of_elevated_role: false,
                        ...roles.provisioner
                    }
                ] };
            }
            if (normalized.startsWith("SELECT has_schema_privilege")) {
                return { rows: [{
                    owner_can_create: true,
                    owner_can_use_schema: true,
                    owner_can_insert_email: true,
                    owner_can_insert_role: true,
                    owner_can_insert_active: true,
                    owner_can_insert_password: true,
                    owner_has_table_insert: false,
                    owner_can_read_role: true,
                    owner_can_read_ledger: true,
                    owner_can_update: false,
                    owner_can_delete: false,
                    owner_can_truncate: false,
                    provisioner_can_use_schema: true,
                    provisioner_can_create: false,
                    provisioner_can_read_email: true,
                    provisioner_can_read_role: true,
                    provisioner_can_read_active: true,
                    provisioner_can_read_ledger: true,
                    provisioner_can_insert: false,
                    provisioner_can_update: false,
                    provisioner_can_delete: false,
                    provisioner_can_truncate: false,
                    ...privileges
                }] };
            }
            if (normalized.startsWith("SELECT c.relkind AS relation_kind")) {
                return { rows: [
                    { relation_kind: "r", column_name: "version", data_type: "text", is_not_null: true, default_expression: null, is_primary_key: true },
                    { relation_kind: "r", column_name: "applied_at", data_type: "timestamp with time zone", is_not_null: true, default_expression: "now()", is_primary_key: false }
                ] };
            }
            if (normalized.startsWith('SELECT version FROM "public".schema_migrations')) {
                return { rows: [
                    { version: "001_initial_schema.sql" },
                    { version: "002_integrity_and_auth_foundation.sql" }
                ] };
            }
            if (normalized.startsWith("SELECT column_default")) {
                return { rows: [{ column_default: "gen_random_uuid()", is_nullable: "NO", data_type: "uuid" }] };
            }
            if (normalized.startsWith("SELECT indexname, indexdef")) {
                return { rows: [
                    { indexname: "users_email_lower_uq", indexdef: "CREATE UNIQUE INDEX users_email_lower_uq ON public.users USING btree (lower(email))" },
                    { indexname: "users_at_most_one_admin_uq", indexdef: "CREATE UNIQUE INDEX users_at_most_one_admin_uq ON public.users USING btree (role) WHERE (role = 'admin'::text)" }
                ] };
            }
            if (normalized.startsWith("SELECT count(*)::integer AS count FROM users")) {
                return { rows: [{ count: 0 }] };
            }
            if (normalized.startsWith("SELECT EXISTS ( SELECT 1 FROM pg_proc")) {
                return { rows: [{ function_exists: false }] };
            }
            if (normalized.startsWith("SELECT n.nspname AS schema_name")) {
                return {
                    rows: unrelatedPrivilegedFunction
                        ? [{ schema_name: "public", function_name: "unrelated_admin_function" }]
                        : []
                };
            }
            return { rows: [] };
        },
        release() { calls.push({ sql: "CLIENT.RELEASE" }); }
    };
    return {
        calls,
        get poolConfig() { return poolConfig; },
        Pool: class {
            constructor(config) { poolConfig = config; }
            async connect() { calls.push({ sql: "POOL.CONNECT" }); return client; }
            async end() { calls.push({ sql: "POOL.END" }); }
        }
    };
}

test("production installer verifies identity and TLS before narrowly scoped function DDL", async () => {
    const env = productionEnvironment();
    const confirmation = productionConfirmation(env);
    const harness = productionPoolHarness();
    await installProvisioningFunction({
        environment: env,
        mode: "production",
        confirmedTarget: confirmation,
        Pool: harness.Pool
    });

    assert.equal(harness.poolConfig.ssl.rejectUnauthorized, true);
    assert.ok(harness.calls.findIndex(call => call.sql === "BEGIN") > -1);
    const targetCheck = harness.calls.findIndex(call => call.sql.startsWith("SELECT current_database()"));
    const checkpointCheck = harness.calls.findIndex(call => call.sql.startsWith("SELECT version FROM"));
    const privilegedFunctionCheck = harness.calls.findIndex(call =>
        call.sql.startsWith("SELECT n.nspname AS schema_name")
    );
    const functionDdl = harness.calls.findIndex(call => call.sql.startsWith("CREATE FUNCTION"));
    const privilegeDdl = harness.calls.findIndex(call => call.sql.startsWith("ALTER FUNCTION"));
    assert.ok(
        targetCheck < checkpointCheck &&
        checkpointCheck < privilegedFunctionCheck &&
        privilegedFunctionCheck < functionDdl &&
        functionDdl < privilegeDdl
    );
    assert.match(harness.calls[privilegedFunctionCheck].sql, /has_schema_privilege\(\$1, n\.oid, 'USAGE'\)/);
    assert.match(harness.calls[privilegedFunctionCheck].sql, /has_function_privilege\(\$1, p\.oid, 'EXECUTE'\)/);
    assert.deepEqual(harness.calls[privilegedFunctionCheck].parameters, ["eagles_provisioner"]);
    assert.match(harness.calls[privilegeDdl].sql, /REVOKE ALL ON FUNCTION .* FROM PUBLIC/);
    assert.match(harness.calls[privilegeDdl].sql, /GRANT EXECUTE ON FUNCTION .* TO "eagles_provisioner"/);
    assert.doesNotMatch(harness.calls[privilegeDdl].sql, /GRANT (?:INSERT|UPDATE|DELETE|ALL) ON/);
    assert.equal(harness.calls.some(call => call.sql.startsWith("INSERT INTO")), false);
    assert.equal(harness.calls.at(-3).sql, "COMMIT");
});

test("production installer rejects unrelated privileged functions executable through PUBLIC or inherited grants", async () => {
    const env = productionEnvironment();
    for (const accessPath of ["PUBLIC EXECUTE grant", "inherited role membership"]) {
        const harness = productionPoolHarness({ unrelatedPrivilegedFunction: true });
        await assert.rejects(installProvisioningFunction({
            environment: env,
            mode: "production",
            confirmedTarget: productionConfirmation(env),
            Pool: harness.Pool
        }), /unrelated SECURITY DEFINER function/);

        const checkIndex = harness.calls.findIndex(call =>
            call.sql.startsWith("SELECT n.nspname AS schema_name")
        );
        assert.ok(checkIndex >= 0, `${accessPath} must be checked`);
        assert.equal(
            harness.calls.some(call => /CREATE (?:OR REPLACE )?FUNCTION|ALTER FUNCTION|GRANT EXECUTE/.test(call.sql)),
            false
        );
        assert.ok(harness.calls.some(call => call.sql === "ROLLBACK"));
    }
});

test("production installer does not retry or report success for an uncertain commit", async () => {
    const env = productionEnvironment();
    const harness = productionPoolHarness({ commitError: new Error("connection interrupted") });
    await assert.rejects(installProvisioningFunction({
        environment: env,
        mode: "production",
        confirmedTarget: productionConfirmation(env),
        Pool: harness.Pool
    }), /outcome is uncertain/);
    assert.equal(harness.calls.filter(call => call.sql.startsWith("CREATE FUNCTION")).length, 1);
    assert.equal(harness.calls.filter(call => call.sql === "COMMIT").length, 1);
});

test("production installer refuses mismatched identity, unverified TLS, or unsafe provisioner privileges before DDL", async () => {
    const env = productionEnvironment();
    const confirmation = productionConfirmation(env);
    const failingCases = [
        { target: { database_name: "unexpected" } },
        { target: { role_name: "unexpected_owner" } },
        { tls: { authorized: false } },
        { privileges: { owner_has_table_insert: true } },
        { privileges: { owner_can_delete: true } },
        { privileges: { provisioner_can_insert: true } },
        { roles: { provisioner: { rolsuper: true } } },
        { roles: { owner: { member_of_elevated_role: true } } },
        { roles: { provisioner: { member_of_elevated_role: true } } }
    ];

    for (const options of failingCases) {
        const harness = productionPoolHarness(options);
        await assert.rejects(installProvisioningFunction({
            environment: env,
            mode: "production",
            confirmedTarget: confirmation,
            Pool: harness.Pool
        }));
        assert.equal(
            harness.calls.some(call => /CREATE (?:OR REPLACE )?FUNCTION|ALTER FUNCTION|GRANT EXECUTE/.test(call.sql)),
            false
        );
        assert.ok(harness.calls.some(call => call.sql === "ROLLBACK") ||
            options.tls?.authorized === false);
    }
});
