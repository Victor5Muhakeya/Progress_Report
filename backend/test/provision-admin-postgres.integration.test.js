import assert from "node:assert/strict";
import argon2 from "argon2";
import pg from "pg";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runMigrations } from "../src/db/migration-runner.js";
import {
    checkAdminStatus,
    provisionAdmin
} from "../scripts/provision-admin.js";
import { installProvisioningFunction } from "./support/install-provisioning-function.js";
import {
    assertStage2DockerPortBinding,
    loadLocalProvisioningTarget,
    provisioningDatabaseIdentity,
    verifyConnectedProvisioningIdentity
} from "./support/local-postgres-policy.js";

const { Pool } = pg;
const integrationEnabled =
    process.env.NODE_ENV === "test" &&
    process.env.STAGE2_POSTGRES_PROVISIONING_INTEGRATION === "1";
const backendDirectory = fileURLToPath(new URL("../", import.meta.url));
const migrationsDirectory = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));

function provisioningTarget(localTarget) {
    return {
        databaseUrl: localTarget.poolConfig.connectionString,
        expectedDatabase: provisioningDatabaseIdentity.database,
        schema: provisioningDatabaseIdentity.schema
    };
}

function identityCheckingPool(pool, target) {
    return {
        async connect() {
            const client = await pool.connect();
            try {
                await verifyConnectedProvisioningIdentity(client, target);
                return client;
            } catch (error) {
                client.release(error);
                throw error;
            }
        }
    };
}

async function withClient(pool, target, callback) {
    const client = await pool.connect();
    try {
        await verifyConnectedProvisioningIdentity(client, target);
        return await callback(client);
    } finally {
        client.release();
    }
}

async function grantProvisioningPrivileges(migrationPool, migrationTarget) {
    await withClient(migrationPool, migrationTarget, async client => {
        await client.query(`
            GRANT SELECT (id, email, role, is_active)
            ON eagles_provisioning.users
            TO eagles_provisioning_test
        `);
        await client.query(`
            GRANT SELECT (version)
            ON eagles_provisioning.schema_migrations
            TO eagles_provisioning_test
        `);
    });
}

async function resetUsers(migrationPool, migrationTarget) {
    await withClient(migrationPool, migrationTarget, client =>
        client.query("TRUNCATE eagles_provisioning.users CASCADE")
    );
}

async function assertExactMigrationCheckpoint(migrationPool, migrationTarget) {
    return withClient(migrationPool, migrationTarget, async client => {
        const { rows } = await client.query(
            "SELECT version FROM eagles_provisioning.schema_migrations ORDER BY version"
        );
        assert.deepEqual(rows.map(row => row.version), [
            "001_initial_schema.sql",
            "002_integrity_and_auth_foundation.sql"
        ]);
    });
}

async function readCounts(migrationPool, migrationTarget) {
    return withClient(migrationPool, migrationTarget, async client => {
        const { rows } = await client.query(`
            SELECT
                (SELECT count(*)::integer FROM eagles_provisioning.users) AS users,
                (SELECT count(*)::integer FROM eagles_provisioning.schema_migrations) AS migrations
        `);
        return rows[0];
    });
}

test("administrator provisioning PostgreSQL integration (requires explicit isolated-local opt-in)", {
    skip: integrationEnabled
        ? false
        : "Requires NODE_ENV=test and STAGE2_POSTGRES_PROVISIONING_INTEGRATION=1."
}, async t => {
    const migrationLocalTarget = await loadLocalProvisioningTarget(provisioningDatabaseIdentity.migrationRole, {
        integrationOptIn: "1",
        nodeEnv: "test"
    });
    const provisioningLocalTarget = await loadLocalProvisioningTarget(provisioningDatabaseIdentity.provisioningRole, {
        integrationOptIn: "1",
        nodeEnv: "test"
    });

    await assertStage2DockerPortBinding({
        composeFile: "compose.stage2.yml",
        composeDirectory: backendDirectory
    });

    const migrationTarget = {
        role: provisioningDatabaseIdentity.migrationRole,
        identityMarker: migrationLocalTarget.identityMarker
    };
    const provisioningIdentity = {
        role: provisioningDatabaseIdentity.provisioningRole,
        identityMarker: provisioningLocalTarget.identityMarker
    };
    const provisioningConfig = provisioningTarget(provisioningLocalTarget);
    const migrationPool = new Pool(migrationLocalTarget.poolConfig);
    const provisioningPool = new Pool(provisioningLocalTarget.poolConfig);

    try {
        const checkedMigrationPool = identityCheckingPool(migrationPool, migrationTarget);
        await runMigrations({
            pool: checkedMigrationPool,
            migrationsDirectory,
            schema: provisioningDatabaseIdentity.schema,
            through: "002",
            logger: { info() {} }
        });
        await assertExactMigrationCheckpoint(migrationPool, migrationTarget);
        await withClient(migrationPool, migrationTarget, installProvisioningFunction);
        await grantProvisioningPrivileges(migrationPool, migrationTarget);

        await t.test("creates the first administrator with an Argon2id hash", async () => {
            await resetUsers(migrationPool, migrationTarget);
            const result = await provisionAdmin({
                pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                target: provisioningConfig,
                email: "admin@example.test",
                password: "correct horse battery",
                confirmation: "correct horse battery"
            });
            assert.ok(result.id);

            await withClient(migrationPool, migrationTarget, async client => {
                const { rows } = await client.query(
                    "SELECT role, is_active, password_hash FROM eagles_provisioning.users WHERE id = $1",
                    [result.id]
                );
                assert.equal(rows[0].role, "admin");
                assert.equal(rows[0].is_active, true);
                assert.match(rows[0].password_hash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
                assert.equal(await argon2.verify(rows[0].password_hash, "correct horse battery"), true);
            });
        });

        await t.test("refuses existing and inactive administrators", async () => {
            await assert.rejects(
                provisionAdmin({
                    pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                    target: provisioningConfig,
                    email: "second@example.test",
                    password: "correct horse battery",
                    confirmation: "correct horse battery"
                }),
                /administrator already exists/
            );
            await resetUsers(migrationPool, migrationTarget);
            await withClient(migrationPool, migrationTarget, client =>
                client.query(
                    `INSERT INTO eagles_provisioning.users (email, role, is_active)
                     VALUES ($1, 'admin', false)`,
                    ["inactive@example.test"]
                )
            );
            await assert.rejects(
                provisionAdmin({
                    pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                    target: provisioningConfig,
                    email: "new@example.test",
                    password: "correct horse battery",
                    confirmation: "correct horse battery"
                }),
                /administrator already exists/
            );
        });

        await t.test("refuses a teacher email and preserves the ledger", async () => {
            await resetUsers(migrationPool, migrationTarget);
            await withClient(migrationPool, migrationTarget, client =>
                client.query(
                    `INSERT INTO eagles_provisioning.users (email, role, is_active)
                     VALUES ($1, 'teacher', true)`,
                    ["teacher@example.test"]
                )
            );
            const before = await readCounts(migrationPool, migrationTarget);
            await assert.rejects(
                provisionAdmin({
                    pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                    target: provisioningConfig,
                    email: "teacher@example.test",
                    password: "correct horse battery",
                    confirmation: "correct horse battery"
                }),
                /already in use/
            );
            assert.deepEqual(await readCounts(migrationPool, migrationTarget), before);
        });

        await t.test("status mode is read-only and reports the diagnostic state", async () => {
            await resetUsers(migrationPool, migrationTarget);
            const before = await readCounts(migrationPool, migrationTarget);
            const status = await checkAdminStatus({
                pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                target: provisioningConfig,
                email: "nobody@example.test"
            });
            assert.equal(status.outcome, "none");
            assert.deepEqual(await readCounts(migrationPool, migrationTarget), before);
        });

        await t.test("status mode distinguishes every administrator state without writing", async () => {
            const statusFor = email => checkAdminStatus({
                pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                target: provisioningConfig,
                email
            });

            await resetUsers(migrationPool, migrationTarget);
            assert.equal((await statusFor("admin@example.test")).outcome, "none");

            await withClient(migrationPool, migrationTarget, client => client.query(
                "INSERT INTO eagles_provisioning.users (email, role, is_active) VALUES ($1, 'admin', true)",
                ["admin@example.test"]
            ));
            assert.equal((await statusFor("admin@example.test")).outcome, "matching-admin");
            assert.equal((await statusFor("other@example.test")).outcome, "different-admin-email");

            await withClient(migrationPool, migrationTarget, client => client.query(
                "INSERT INTO eagles_provisioning.users (email, role, is_active) VALUES ($1, 'teacher', true)",
                ["teacher-status@example.test"]
            ));
            assert.equal((await statusFor("teacher-status@example.test")).outcome, "non-admin-email");

            await withClient(migrationPool, migrationTarget, client => client.query(
                "INSERT INTO eagles_provisioning.users (email, role, is_active) VALUES ($1, 'admin', false)",
                ["second-admin@example.test"]
            ));
            assert.equal((await statusFor("admin@example.test")).outcome, "multiple");
        });

        await t.test("provisioning role has only the required data privileges", async () => {
            await withClient(provisioningPool, provisioningIdentity, async client => {
                const { rows } = await client.query(`
                    SELECT
                        has_schema_privilege(current_user, 'eagles_provisioning', 'USAGE') AS schema_usage,
                        has_schema_privilege(current_user, 'eagles_provisioning', 'CREATE') AS schema_create,
                        has_table_privilege(current_user, 'eagles_provisioning.users', 'SELECT') AS users_select,
                        has_table_privilege(current_user, 'eagles_provisioning.users', 'INSERT') AS users_insert,
                        has_table_privilege(current_user, 'eagles_provisioning.users', 'UPDATE') AS users_update,
                        has_table_privilege(current_user, 'eagles_provisioning.users', 'DELETE') AS users_delete,
                        has_table_privilege(current_user, 'eagles_provisioning.schema_migrations', 'SELECT') AS ledger_select,
                        has_table_privilege(current_user, 'eagles_provisioning.schema_migrations', 'INSERT') AS ledger_insert,
                        has_database_privilege(current_user, current_database(), 'CREATE') AS database_create,
                        has_function_privilege('public', 'eagles_provisioning.create_first_administrator(text,text)', 'EXECUTE') AS public_execute,
                        rolsuper,
                        rolcreatedb,
                        rolcreaterole,
                        rolinherit
                    FROM pg_roles
                    WHERE rolname = current_user
                `);
                assert.deepEqual(rows[0], {
                    schema_usage: true,
                    schema_create: false,
                    users_select: true,
                        users_insert: false,
                    users_update: false,
                    users_delete: false,
                    ledger_select: true,
                    ledger_insert: false,
                    database_create: false,
                    public_execute: false,
                    rolsuper: false,
                    rolcreatedb: false,
                    rolcreaterole: false,
                    rolinherit: false
                });
            });
        });

        await t.test("provisioning role can only call the protected administrator operation", async () => {
            await withClient(provisioningPool, provisioningIdentity, async client => {
                await client.query("BEGIN");
                try {
                    for (const sql of [
                        "UPDATE eagles_provisioning.users SET email = 'changed@example.test'",
                        "DELETE FROM eagles_provisioning.users",
                        "INSERT INTO eagles_provisioning.users (email, role, is_active) VALUES ('direct@example.test', 'admin', true)",
                        "INSERT INTO eagles_provisioning.schema_migrations (version) VALUES ('999_bad.sql')",
                        "UPDATE eagles_provisioning.schema_migrations SET version = '999_bad.sql'",
                        "DELETE FROM eagles_provisioning.schema_migrations",
                        "CREATE TABLE eagles_provisioning.not_allowed (id integer)",
                        "CREATE SCHEMA eagles_not_allowed",
                        "ALTER TABLE eagles_provisioning.users ADD COLUMN not_allowed integer",
                        "CREATE OR REPLACE FUNCTION eagles_provisioning.create_first_administrator(text, text) RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid'",
                        "DROP FUNCTION eagles_provisioning.create_first_administrator(text, text)"
                    ]) {
                        await client.query("SAVEPOINT privilege_denial");
                        await assert.rejects(
                            client.query(sql),
                            error => error && error.code === "42501"
                        );
                        await client.query("ROLLBACK TO SAVEPOINT privilege_denial");
                        await client.query("RELEASE SAVEPOINT privilege_denial");
                    }
                } finally {
                    await client.query("ROLLBACK");
                }
            });
            await withClient(provisioningPool, provisioningIdentity, async client => {
                for (const sql of ["CREATE ROLE eagles_not_allowed", "CREATE DATABASE eagles_not_allowed"]) {
                    await assert.rejects(client.query(sql), error => error && error.code === "42501");
                }
            });
        });

        await t.test("unexpected migration records are rejected before account changes", async () => {
            await resetUsers(migrationPool, migrationTarget);
            await withClient(migrationPool, migrationTarget, client => client.query(
                "INSERT INTO eagles_provisioning.schema_migrations (version) VALUES ($1)",
                ["003_auth_security.sql"]
            ));
            const before = await readCounts(migrationPool, migrationTarget);
            await assert.rejects(
                provisionAdmin({
                    pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                    target: provisioningConfig,
                    email: "blocked@example.test",
                    password: "correct horse battery",
                    confirmation: "correct horse battery"
                }),
                /exact administrator-provisioning checkpoint/
            );
            assert.deepEqual(await readCounts(migrationPool, migrationTarget), before);
            await withClient(migrationPool, migrationTarget, client => client.query(
                "DELETE FROM eagles_provisioning.schema_migrations WHERE version = $1",
                ["003_auth_security.sql"]
            ));
            await assertExactMigrationCheckpoint(migrationPool, migrationTarget);
        });

        await t.test("concurrent provisioning attempts create at most one administrator", async () => {
            await resetUsers(migrationPool, migrationTarget);
            const attempts = await Promise.allSettled([
                provisionAdmin({
                    pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                    target: provisioningConfig,
                    email: "one@example.test",
                    password: "correct horse battery",
                    confirmation: "correct horse battery"
                }),
                provisionAdmin({
                    pool: identityCheckingPool(provisioningPool, provisioningIdentity),
                    target: provisioningConfig,
                    email: "two@example.test",
                    password: "correct horse battery",
                    confirmation: "correct horse battery"
                })
            ]);
            assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
            assert.equal(attempts.filter(attempt => attempt.status === "rejected").length, 1);
            await withClient(migrationPool, migrationTarget, async client => {
                const { rows } = await client.query(
                    "SELECT count(*)::integer AS count FROM eagles_provisioning.users WHERE role = 'admin'"
                );
                assert.equal(rows[0].count, 1);
            });
        });
    } finally {
        await Promise.all([migrationPool.end(), provisioningPool.end()]);
    }
});
