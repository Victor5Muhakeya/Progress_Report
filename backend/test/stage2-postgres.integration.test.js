import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { test } from "node:test";
import { hashOpaqueToken } from "../src/auth/session.js";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migration-runner.js";
import {
    assertStage2DockerPortBinding,
    loadLocalStage2Target,
    stage2DatabaseIdentity,
    verifyConnectedStage2Identity
} from "./support/local-postgres-policy.js";

const { Pool } = pg;
const integrationEnabled =
    process.env.NODE_ENV === "test" &&
    process.env.STAGE2_POSTGRES_INTEGRATION === "1";
const backendDirectory = fileURLToPath(new URL("../", import.meta.url));
const migrationsDirectory = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));
const stage2Admin = Object.freeze({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    email: "gndema94@gmail.com",
    passwordHash: "$argon2id$v=19$m=19456,t=2,p=1$c3RhZ2UyLXRlc3QtYWRtaW4$bm90LWEtcmVhbC1jcmVkZW50aWFs"
});

async function withVerifiedClient(pool, target, run) {
    const client = await pool.connect();
    let clientError;
    try {
        await verifyConnectedStage2Identity(client, target);
        return await run(client);
    } catch (error) {
        clientError = error;
        throw error;
    } finally {
        client.release(clientError);
    }
}

function createIdentityCheckingPool(pool, target) {
    return {
        async connect() {
            const client = await pool.connect();
            try {
                await verifyConnectedStage2Identity(client, target);
                return client;
            } catch (error) {
                client.release(error);
                throw error;
            }
        }
    };
}

async function withRollbackTransaction(pool, target, run) {
    return withVerifiedClient(pool, target, async client => {
        await client.query("BEGIN");
        let value;
        let operationError;
        try {
            value = await run(client);
        } catch (error) {
            operationError = error;
        }

        let rollbackError;
        try {
            await client.query("ROLLBACK");
        } catch (error) {
            rollbackError = error;
        }

        if (operationError && rollbackError) {
            throw new AggregateError(
                [operationError, rollbackError],
                "Test data operation failed and could not be rolled back."
            );
        }
        if (operationError) throw operationError;
        if (rollbackError) throw rollbackError;
        return value;
    });
}

async function ensureStage2Admin(migrationPool, migrationTarget) {
    await withVerifiedClient(migrationPool, migrationTarget, async client => {
        const { rows } = await client.query(`
            SELECT id, email
            FROM users
            WHERE role = 'admin'
        `);
        assert.ok(rows.length <= 1, "Stage 2 must contain at most one bootstrap administrator.");
        if (rows.length === 0) {
            await client.query(`
                INSERT INTO users (id, email, role, is_active, password_hash)
                VALUES ($1, $2, 'admin', true, $3)
            `, [stage2Admin.id, stage2Admin.email, stage2Admin.passwordHash]);
            return;
        }
        assert.equal(rows[0].id, stage2Admin.id);
        assert.equal(rows[0].email, stage2Admin.email);
    });
}

async function withHttpServer(application, run) {
    const server = createServer(application);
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

function createSavepointMigrationPool(client) {
    // Keep scratch fixtures available for assertions after the migration's rollback.
    const savepointName = "stage2_migration_runner";

    return {
        async connect() {
            return {
                async query(sql, parameters) {
                    if (sql === "BEGIN") {
                        return client.query(`SAVEPOINT ${savepointName}`);
                    }
                    if (sql === "ROLLBACK") {
                        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
                        return client.query(`RELEASE SAVEPOINT ${savepointName}`);
                    }
                    if (sql === "COMMIT") {
                        return client.query(`RELEASE SAVEPOINT ${savepointName}`);
                    }
                    return client.query(sql, parameters);
                },
                release() {}
            };
        }
    };
}

async function createMigrationDirectory(migrationSql) {
    const directory = await mkdtemp(join(tmpdir(), "eagles-stage2-migration-"));
    const filenames = [
        "001_initial_schema.sql",
        "002_integrity_and_auth_foundation.sql",
        "003_auth_security.sql"
    ];

    try {
        await Promise.all(filenames.map(filename =>
            writeFile(join(directory, filename), "SELECT 1;\n", "utf8")
        ));
        await writeFile(
            join(directory, "004_academic_period_uniqueness.sql"),
            migrationSql,
            "utf8"
        );
        return directory;
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}

async function insertMigration004Fixture(client, fixtureKind) {
    if (fixtureKind === "multiple-active-years") {
        await client.query(
            `INSERT INTO eagles_stage2.academic_years (label, is_active)
             VALUES ($1, true), ($2, true)`,
            [`Stage2 active ${randomUUID()}`, `Stage2 active ${randomUUID()}`]
        );
    } else if (fixtureKind === "multiple-open-terms") {
        const { rows } = await client.query(
            `INSERT INTO eagles_stage2.academic_years (label, is_active)
             VALUES ($1, $2) RETURNING id`,
            [`Stage2 year ${randomUUID()}`, false]
        );
        await client.query(
            `INSERT INTO eagles_stage2.terms (academic_year_id, name, is_open)
             VALUES ($1, $2, true), ($1, $3, true)`,
            [rows[0].id, `Stage2 term ${randomUUID()}`, `Stage2 term ${randomUUID()}`]
        );
    }
}

async function readAcademicPeriods(client) {
    const { rows: years } = await client.query(
        `SELECT id, label, starts_on, ends_on, is_active
         FROM eagles_stage2.academic_years
         ORDER BY label, id`
    );
    const { rows: terms } = await client.query(
        `SELECT id, academic_year_id, name, starts_on, ends_on, is_open
         FROM eagles_stage2.terms
         ORDER BY academic_year_id, name, id`
    );
    return { years, terms };
}

async function readMigrationLedger(client) {
    const { rows } = await client.query(
        `SELECT version
         FROM eagles_stage2.schema_migrations
         ORDER BY version`
    );
    return rows.map(row => row.version);
}

async function readMigration004Conflicts(client) {
    const { rows } = await client.query(`
        SELECT
            (SELECT count(*) > 1
             FROM eagles_stage2.academic_years
             WHERE is_active) AS multiple_active_years,
            EXISTS (
                SELECT 1
                FROM eagles_stage2.terms
                WHERE is_open
                GROUP BY academic_year_id
                HAVING count(*) > 1
            ) AS multiple_open_terms
    `);
    return rows[0];
}

async function assertMigration004ArtifactsAbsent(client) {
    const { rows } = await client.query(
        `SELECT to_regclass('eagles_stage2.academic_years_at_most_one_active_uq')::text
                    AS active_year_index,
                to_regclass('eagles_stage2.terms_at_most_one_open_per_year_uq')::text
                    AS open_term_index,
                EXISTS (
                    SELECT 1
                    FROM eagles_stage2.schema_migrations
                    WHERE version = '004_academic_period_uniqueness.sql'
                ) AS migration_entry`
    );
    assert.deepEqual(rows[0], {
        active_year_index: null,
        open_term_index: null,
        migration_entry: false
    });
}

async function createCompleteMigrationDirectory() {
    const directory = await mkdtemp(join(tmpdir(), "eagles-stage2-complete-migration-"));
    try {
        const filenames = (await readdir(migrationsDirectory))
            .filter(filename => /^\d{3,}_[a-z0-9_]+\.sql$/.test(filename));
        await Promise.all(filenames.map(filename =>
            copyFile(join(migrationsDirectory, filename), join(directory, filename))
        ));
        return directory;
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}

async function assertMigration004FailureIsIsolated({
    migrationPool,
    migrationTarget,
    fixtureKind,
    migrationSql,
    expectedError
}) {
    const periodsBeforeTransaction = await withVerifiedClient(
        migrationPool,
        migrationTarget,
        readAcademicPeriods
    );

    await withRollbackTransaction(migrationPool, migrationTarget, async client => {
        const ledgerBefore = await readMigrationLedger(client);
        await insertMigration004Fixture(client, fixtureKind);
        const periodsBeforeMigration = await readAcademicPeriods(client);
        const migrationsDirectory = await createMigrationDirectory(migrationSql);

        try {
            const savepointPool = createIdentityCheckingPool(
                createSavepointMigrationPool(client),
                migrationTarget
            );
            await assert.rejects(
                runMigrations({
                    pool: savepointPool,
                    migrationsDirectory,
                    schema: stage2DatabaseIdentity.schema,
                    logger: { info() {} }
                }),
                expectedError
            );
        } finally {
            await rm(migrationsDirectory, { recursive: true, force: true });
        }

        assert.deepEqual(
            await readAcademicPeriods(client),
            periodsBeforeMigration
        );
        assert.deepEqual(await readMigrationLedger(client), ledgerBefore);
        await assertMigration004ArtifactsAbsent(client);
    });

    const periodsAfterTransaction = await withVerifiedClient(
        migrationPool,
        migrationTarget,
        readAcademicPeriods
    );
    assert.deepEqual(periodsAfterTransaction, periodsBeforeTransaction);
}

async function expectSqlState(client, sql, parameters, code) {
    await client.query("SAVEPOINT stage2_constraint_probe");
    await assert.rejects(
        client.query(sql, parameters),
        error => error.code === code
    );
    await client.query("ROLLBACK TO SAVEPOINT stage2_constraint_probe");
    await client.query("RELEASE SAVEPOINT stage2_constraint_probe");
}

test("Stage 2 PostgreSQL integration (requires separate authorization and provisioned local target)", {
    skip: integrationEnabled ? false : "Requires NODE_ENV=test and STAGE2_POSTGRES_INTEGRATION=1."
}, async t => {
    const migrationTarget = await loadLocalStage2Target(
        stage2DatabaseIdentity.migrationRole
    );
    const applicationTarget = await loadLocalStage2Target(
        stage2DatabaseIdentity.applicationRole
    );

    await assertStage2DockerPortBinding({
        composeFile: "compose.stage2.yml",
        composeDirectory: backendDirectory
    });

    const migrationPool = new Pool(migrationTarget.poolConfig);
    const applicationPool = new Pool(applicationTarget.poolConfig);

    try {
        const expectedMigrations = [
            "001_initial_schema.sql",
            "002_integrity_and_auth_foundation.sql",
            "003_auth_security.sql",
            "004_academic_period_uniqueness.sql",
            "005_auth_session_activity.sql",
            "006_admin_display_name.sql",
            "007_academic_calendar_records.sql",
            "008_teacher_workflows.sql",
            "009_student_guardian_details.sql",
            "010_teacher_password_auth.sql",
            "011_reporting_workflow.sql",
            "012_student_archival.sql",
            "013_subject_deletion.sql",
            "014_student_report_remarks.sql"
        ];
        let previouslyApplied = await withVerifiedClient(
            migrationPool,
            migrationTarget,
            async client => {
                const { rows: ledgerRows } = await client.query(`
                    SELECT to_regclass('eagles_stage2.schema_migrations')::text AS ledger
                `);
                if (!ledgerRows[0].ledger) return [];
                const { rows } = await client.query(
                    "SELECT version FROM eagles_stage2.schema_migrations ORDER BY version"
                );
                return rows.map(row => row.version);
            }
        );
        const checkedMigrationPool = createIdentityCheckingPool(migrationPool, migrationTarget);
        assert.ok(
            previouslyApplied.every(version => expectedMigrations.includes(version)),
            "The isolated migration ledger contains an unrecognized version."
        );
        if (!previouslyApplied.includes("002_integrity_and_auth_foundation.sql")) {
            const applied = await runMigrations({
                pool: checkedMigrationPool,
                migrationsDirectory,
                schema: stage2DatabaseIdentity.schema,
                logger: { info() {} },
                through: "002"
            });
            assert.deepEqual(
                applied,
                expectedMigrations.slice(0, 2).filter(version => !previouslyApplied.includes(version))
            );
        }
        await ensureStage2Admin(migrationPool, migrationTarget);
        previouslyApplied = await withVerifiedClient(
            migrationPool,
            migrationTarget,
            async client => {
                const { rows } = await client.query(
                    "SELECT version FROM eagles_stage2.schema_migrations ORDER BY version"
                );
                return rows.map(row => row.version);
            }
        );
        if (!previouslyApplied.includes("003_auth_security.sql")) {
            const applied = await runMigrations({
                pool: checkedMigrationPool,
                migrationsDirectory,
                schema: stage2DatabaseIdentity.schema,
                logger: { info() {} },
                through: "003"
            });
            assert.deepEqual(
                applied,
                expectedMigrations.slice(0, 3).filter(version => !previouslyApplied.includes(version))
            );
        }
        previouslyApplied = await withVerifiedClient(
            migrationPool,
            migrationTarget,
            async client => {
                const { rows } = await client.query(
                    "SELECT version FROM eagles_stage2.schema_migrations ORDER BY version"
                );
                return rows.map(row => row.version);
            }
        );
        assert.ok(
            previouslyApplied.every(version => expectedMigrations.includes(version)),
            "The isolated migration ledger contains an unrecognized version."
        );

        const migration004Pending =
            expectedMigrations.slice(0, 3).every(version => previouslyApplied.includes(version)) &&
            !previouslyApplied.includes("004_academic_period_uniqueness.sql");
        await t.test("migration 004 failure cases run only while migration 004 is pending", {
            skip: migration004Pending
                ? false
                : "Requires migrations 001-003 applied and migration 004 not yet applied."
        }, async t => {
            const migrationSql = await readFile(
                new URL("../src/db/migrations/004_academic_period_uniqueness.sql", import.meta.url),
                "utf8"
            );

            await t.test("active-year conflict fails without changing existing periods", async () => {
                await assertMigration004FailureIsIsolated({
                    migrationPool,
                    migrationTarget,
                    fixtureKind: "multiple-active-years",
                    migrationSql,
                    expectedError: /multiple active years exist/
                });
            });

            await t.test("open-term conflict fails without changing existing periods", async t => {
                const conflicts = await withVerifiedClient(
                    migrationPool,
                    migrationTarget,
                    readMigration004Conflicts
                );
                if (conflicts.multiple_active_years || conflicts.multiple_open_terms) {
                    t.skip("Existing rows already conflict; do not add another conflicting fixture.");
                    return;
                }

                await assertMigration004FailureIsIsolated({
                    migrationPool,
                    migrationTarget,
                    fixtureKind: "multiple-open-terms",
                    migrationSql,
                    expectedError: /multiple open terms/
                });
            });

            await t.test("failure after index creation rolls back indexes and ledger entry", async t => {
                const conflicts = await withVerifiedClient(
                    migrationPool,
                    migrationTarget,
                    readMigration004Conflicts
                );
                if (conflicts.multiple_active_years || conflicts.multiple_open_terms) {
                    t.skip("Existing rows conflict with migration 004; index-rollback probe is unsafe.");
                    return;
                }

                await assertMigration004FailureIsIsolated({
                    migrationPool,
                    migrationTarget,
                    fixtureKind: "none",
                    migrationSql: `${migrationSql}\nSELECT 1 / 0;\n`,
                    expectedError: /division by zero/
                });
            });
        });

        const initialMigrations = await runMigrations({
            pool: checkedMigrationPool,
            migrationsDirectory,
            schema: stage2DatabaseIdentity.schema,
            logger: { info() {} }
        });
        assert.deepEqual(
            initialMigrations,
            expectedMigrations.filter(version => !previouslyApplied.includes(version))
        );

        await t.test("migration ledger and schema remain in the isolated schema", async () => {
            await withVerifiedClient(applicationPool, applicationTarget, async client => {
                const { rows } = await client.query(`
                    SELECT
                        (SELECT array_agg(version ORDER BY version)
                           FROM eagles_stage2.schema_migrations) AS versions,
                        (SELECT n.nspname
                           FROM pg_class AS c
                           JOIN pg_namespace AS n ON n.oid = c.relnamespace
                           WHERE c.oid = to_regclass('eagles_stage2.users')) AS isolated_users_schema,
                        (SELECT n.nspname
                           FROM pg_class AS c
                           JOIN pg_namespace AS n ON n.oid = c.relnamespace
                           WHERE c.oid = to_regclass('eagles_stage2.schema_migrations')) AS isolated_ledger_schema,
                        to_regclass('public.users')::text AS public_users,
                        to_regclass('public.schema_migrations')::text AS public_ledger
                `);
                assert.deepEqual(rows[0].versions, expectedMigrations);
                assert.equal(rows[0].isolated_users_schema, "eagles_stage2");
                assert.equal(rows[0].isolated_ledger_schema, "eagles_stage2");
                assert.equal(rows[0].public_users, null);
                assert.equal(rows[0].public_ledger, null);
            });

            const rerun = await runMigrations({
                pool: checkedMigrationPool,
                migrationsDirectory,
                schema: stage2DatabaseIdentity.schema,
                logger: { info() {} }
            });
            assert.deepEqual(rerun, []);
        });

        await t.test("migration 004 enforces academic-period uniqueness", async t => {
            await t.test("allows multiple inactive academic years", async () => {
                await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                    const labels = [
                        `Stage2 inactive ${randomUUID()}`,
                        `Stage2 inactive ${randomUUID()}`
                    ];
                    await client.query(
                        `INSERT INTO academic_years (label, is_active)
                         VALUES ($1, false), ($2, false)`,
                        labels
                    );
                    const { rows } = await client.query(
                        `SELECT count(*)::integer AS count
                         FROM academic_years
                         WHERE label = ANY($1::text[]) AND NOT is_active`,
                        [labels]
                    );
                    assert.equal(rows[0].count, 2);
                });
            });

            await t.test("allows one active year and rejects a second with SQLSTATE 23505", async () => {
                await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                    const { rows: existingActive } = await client.query(
                        "SELECT id FROM academic_years WHERE is_active"
                    );
                    assert.ok(existingActive.length <= 1);

                    if (existingActive.length === 0) {
                        await client.query(
                            `INSERT INTO academic_years (label, is_active)
                             VALUES ($1, true)`,
                            [`Stage2 active ${randomUUID()}`]
                        );
                    }

                    const { rows: active } = await client.query(
                        "SELECT count(*)::integer AS count FROM academic_years WHERE is_active"
                    );
                    assert.equal(active[0].count, 1);
                    await expectSqlState(
                        client,
                        `INSERT INTO academic_years (label, is_active)
                         VALUES ($1, true)`,
                        [`Stage2 duplicate active ${randomUUID()}`],
                        "23505"
                    );
                });
            });

            await t.test("allows an open term in each of multiple academic years", async () => {
                await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                    const yearLabels = [
                        `Stage2 open-year ${randomUUID()}`,
                        `Stage2 open-year ${randomUUID()}`
                    ];
                    const { rows: years } = await client.query(
                        `INSERT INTO academic_years (label, is_active)
                         VALUES ($1, false), ($2, false)
                         RETURNING id`,
                        yearLabels
                    );
                    await client.query(
                        `INSERT INTO terms (academic_year_id, name, is_open)
                         VALUES ($1, $2, true), ($3, $4, true)`,
                        [
                            years[0].id,
                            `Stage2 open term ${randomUUID()}`,
                            years[1].id,
                            `Stage2 open term ${randomUUID()}`
                        ]
                    );
                    const { rows } = await client.query(
                        `SELECT count(*)::integer AS count
                         FROM terms
                         WHERE academic_year_id = ANY($1::uuid[]) AND is_open`,
                        [[years[0].id, years[1].id]]
                    );
                    assert.equal(rows[0].count, 2);
                });
            });

            await t.test("rejects a second open term in the same year with SQLSTATE 23505", async () => {
                await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                    const { rows: years } = await client.query(
                        `INSERT INTO academic_years (label, is_active)
                         VALUES ($1, false)
                         RETURNING id`,
                        [`Stage2 same-year ${randomUUID()}`]
                    );
                    await client.query(
                        `INSERT INTO terms (academic_year_id, name, is_open)
                         VALUES ($1, $2, true)`,
                        [years[0].id, `Stage2 open term ${randomUUID()}`]
                    );
                    await expectSqlState(
                        client,
                        `INSERT INTO terms (academic_year_id, name, is_open)
                         VALUES ($1, $2, true)`,
                        [years[0].id, `Stage2 second open term ${randomUUID()}`],
                        "23505"
                    );
                });
            });

            await t.test("allows multiple closed terms in the same year", async () => {
                await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                    const { rows: years } = await client.query(
                        `INSERT INTO academic_years (label, is_active)
                         VALUES ($1, false)
                         RETURNING id`,
                        [`Stage2 closed-year ${randomUUID()}`]
                    );
                    const names = [
                        `Stage2 closed term ${randomUUID()}`,
                        `Stage2 closed term ${randomUUID()}`
                    ];
                    await client.query(
                        `INSERT INTO terms (academic_year_id, name, is_open)
                         VALUES ($1, $2, false), ($1, $3, false)`,
                        [years[0].id, ...names]
                    );
                    const { rows } = await client.query(
                        `SELECT count(*)::integer AS count
                         FROM terms
                         WHERE academic_year_id = $1 AND NOT is_open`,
                        [years[0].id]
                    );
                    assert.equal(rows[0].count, 2);
                });
            });
        });

        await t.test("failed migration rolls back its DDL and ledger entry without cleanup deletes", async () => {
            const directory = await createCompleteMigrationDirectory();
            const filename = "900_stage2_transaction_failure.sql";
            const probeTable = `stage2_rollback_probe_${randomUUID().replaceAll("-", "")}`;
            try {
                await writeFile(
                    join(directory, filename),
                    `CREATE TABLE ${probeTable} (id integer);\nSELECT 1 / 0;\n`,
                    "utf8"
                );

                await assert.rejects(
                    runMigrations({
                        pool: checkedMigrationPool,
                        migrationsDirectory: directory,
                        schema: stage2DatabaseIdentity.schema,
                        logger: { info() {} }
                    }),
                    /division by zero/
                );

                await withVerifiedClient(migrationPool, migrationTarget, async client => {
                    const { rows } = await client.query(
                        `SELECT to_regclass($1)::text AS probe,
                                EXISTS (
                                    SELECT 1
                                    FROM eagles_stage2.schema_migrations
                                    WHERE version = $2
                                ) AS ledger_entry`,
                        [`eagles_stage2.${probeTable}`, filename]
                    );
                    assert.equal(rows[0].probe, null);
                    assert.equal(rows[0].ledger_entry, false);
                    const { rows: persistentObjects } = await client.query(`
                        SELECT
                            (SELECT n.nspname FROM pg_class AS c
                             JOIN pg_namespace AS n ON n.oid = c.relnamespace
                             WHERE c.oid = to_regclass('eagles_stage2.users')) AS users_schema,
                            (SELECT n.nspname FROM pg_class AS c
                             JOIN pg_namespace AS n ON n.oid = c.relnamespace
                             WHERE c.oid = to_regclass('eagles_stage2.schema_migrations')) AS ledger_schema
                    `);
                    assert.equal(persistentObjects[0].users_schema, "eagles_stage2");
                    assert.equal(persistentObjects[0].ledger_schema, "eagles_stage2");
                });
            } finally {
                await rm(directory, { recursive: true, force: true });
            }
        });

        await t.test("application role has data access but no administrative or DDL privileges", async () => {
            await withVerifiedClient(applicationPool, applicationTarget, async client => {
                const { rows } = await client.query(`
                    SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole,
                           n.nspowner::regrole::text AS schema_owner,
                           has_schema_privilege(current_user, 'eagles_stage2', 'CREATE') AS can_create
                    FROM pg_roles AS r
                    CROSS JOIN pg_namespace AS n
                    WHERE r.rolname = current_user
                      AND n.nspname = 'eagles_stage2'
                `);
                assert.deepEqual(rows[0], {
                    rolsuper: false,
                    rolcreatedb: false,
                    rolcreaterole: false,
                    schema_owner: stage2DatabaseIdentity.migrationRole,
                    can_create: false
                });
            });

            await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                await expectSqlState(
                    client,
                    "CREATE TABLE eagles_stage2.stage2_app_ddl_probe (id integer)",
                    [],
                    "42501"
                );
            });
        });

        await t.test("database constraints protect test fixtures and all test data is rolled back", async () => {
            const email = `stage2-${randomUUID()}@example.invalid`;
            const admissionNumber = `STAGE2-${randomUUID()}`;

            await withRollbackTransaction(applicationPool, applicationTarget, async client => {
                const { rows: userRows } = await client.query(
                    "INSERT INTO users (email, role) VALUES ($1, 'teacher') RETURNING id",
                    [email]
                );
                const userId = userRows[0].id;
                const { rows: profileRows } = await client.query(
                    `INSERT INTO teacher_profiles
                        (user_id, full_name, first_name, last_name, email, status, staff_id)
                     VALUES ($1, 'Stage Two Test', 'Stage', 'Two', $2, 'active', $3)
                     RETURNING id`,
                    [userId, `stage-two-${randomUUID()}@example.invalid`, `staff-${randomUUID()}`]
                );
                const { rows: studentRows } = await client.query(
                    "INSERT INTO students (admission_number, full_name) VALUES ($1, 'Stage Two Test Student') RETURNING id",
                    [admissionNumber]
                );
                const { rows: classRows } = await client.query(
                    "INSERT INTO classes (name, form_number, stream) VALUES ($1, 1, $2) RETURNING id",
                    [`Stage Two ${randomUUID()}`, `stream-${randomUUID()}`]
                );
                const { rows: secondClassRows } = await client.query(
                    "INSERT INTO classes (name, form_number, stream) VALUES ($1, 1, $2) RETURNING id",
                    [`Stage Two ${randomUUID()}`, `stream-${randomUUID()}`]
                );
                const { rows: subjectRows } = await client.query(
                    "INSERT INTO subjects (name, code) VALUES ($1, $2) RETURNING id",
                    [`Stage Two ${randomUUID()}`, `code-${randomUUID()}`]
                );
                const { rows: yearRows } = await client.query(
                    "INSERT INTO academic_years (label, is_active) VALUES ($1, false) RETURNING id",
                    [`Stage Two ${randomUUID()}`]
                );
                const { rows: termRows } = await client.query(
                    "INSERT INTO terms (academic_year_id, name) VALUES ($1, $2) RETURNING id",
                    [yearRows[0].id, `Term ${randomUUID()}`]
                );
                const { rows: assignmentRows } = await client.query(
                    `INSERT INTO teacher_subject_assignments
                        (teacher_id, class_id, subject_id, academic_year_id, term_id)
                     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                    [
                        profileRows[0].id,
                        classRows[0].id,
                        subjectRows[0].id,
                        yearRows[0].id,
                        termRows[0].id
                    ]
                );
                const { rows: enrollmentRows } = await client.query(
                    `INSERT INTO student_class_assignments
                        (student_id, class_id, academic_year_id)
                     VALUES ($1, $2, $3) RETURNING id`,
                    [studentRows[0].id, classRows[0].id, yearRows[0].id]
                );

                await expectSqlState(
                    client,
                    "INSERT INTO users (email, role) VALUES ($1, 'teacher')",
                    [email.toUpperCase()],
                    "23505"
                );
                await expectSqlState(
                    client,
                    `INSERT INTO student_class_assignments
                        (student_id, class_id, academic_year_id)
                     VALUES ($1, $2, $3)`,
                    [studentRows[0].id, secondClassRows[0].id, yearRows[0].id],
                    "23505"
                );
                await expectSqlState(
                    client,
                    "INSERT INTO subject_form_offerings (subject_id, form_number) VALUES ($1, 5)",
                    [subjectRows[0].id],
                    "23514"
                );

                const markParameters = [
                    enrollmentRows[0].id,
                    studentRows[0].id,
                    classRows[0].id,
                    assignmentRows[0].id,
                    subjectRows[0].id,
                    termRows[0].id,
                    yearRows[0].id,
                    userId
                ];
                await client.query(`
                    SELECT set_config('app.user_role', 'teacher', true),
                           set_config('app.teacher_profile_id', $1, true)
                `, [profileRows[0].id]);
                await client.query(
                    `INSERT INTO student_subject_marks
                        (student_class_assignment_id, student_id, class_id,
                         teacher_subject_assignment_id, subject_id, term_id,
                         academic_year_id, mark, updated_by_user_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 82, $8)`,
                    markParameters
                );
                await expectSqlState(
                    client,
                    `INSERT INTO student_subject_marks
                        (student_class_assignment_id, student_id, class_id,
                         teacher_subject_assignment_id, subject_id, term_id,
                         academic_year_id, mark, updated_by_user_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 101, $8)`,
                    markParameters,
                    "23514"
                );
                await expectSqlState(
                    client,
                    `INSERT INTO student_subject_marks
                        (student_class_assignment_id, student_id, class_id,
                         teacher_subject_assignment_id, subject_id, term_id,
                         academic_year_id, mark, updated_by_user_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 83, $8)`,
                    markParameters,
                    "23505"
                );
                await expectSqlState(
                    client,
                    `INSERT INTO student_subject_marks
                        (student_class_assignment_id, student_id, class_id,
                         teacher_subject_assignment_id, subject_id, term_id,
                         academic_year_id, mark, updated_by_user_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 83, $8)`,
                    [
                        ...markParameters.slice(0, 3),
                        randomUUID(),
                        ...markParameters.slice(4)
                    ],
                    "42501"
                );
            });

            await withVerifiedClient(applicationPool, applicationTarget, async client => {
                const { rows } = await client.query(
                    "SELECT count(*)::integer AS users FROM users WHERE email = $1",
                    [email]
                );
                assert.equal(rows[0].users, 0);
                const { rows: students } = await client.query(
                    "SELECT count(*)::integer AS students FROM students WHERE admission_number = $1",
                    [admissionNumber]
                );
                assert.equal(students[0].students, 0);
                const { rows: schema } = await client.query(`
                    SELECT
                        (SELECT n.nspname FROM pg_class AS c
                         JOIN pg_namespace AS n ON n.oid = c.relnamespace
                         WHERE c.oid = to_regclass('eagles_stage2.users')) AS users_schema,
                        (SELECT n.nspname FROM pg_class AS c
                         JOIN pg_namespace AS n ON n.oid = c.relnamespace
                         WHERE c.oid = to_regclass('eagles_stage2.schema_migrations')) AS ledger_schema
                `);
                assert.equal(schema[0].users_schema, "eagles_stage2");
                assert.equal(schema[0].ledger_schema, "eagles_stage2");
            });
        });

        await t.test("transaction-scoped advisory lock serializes migration clients", async () => {
            const first = await migrationPool.connect();
            let firstInTransaction = false;
            let second;
            let secondInTransaction = false;
            try {
                await verifyConnectedStage2Identity(first, migrationTarget);
                second = await migrationPool.connect();
                await verifyConnectedStage2Identity(second, migrationTarget);

                await first.query("BEGIN");
                firstInTransaction = true;
                await first.query("SELECT pg_advisory_xact_lock($1)", [74291863]);
                await second.query("BEGIN");
                secondInTransaction = true;
                const { rows } = await second.query(
                    "SELECT pg_try_advisory_xact_lock($1) AS acquired",
                    [74291863]
                );
                assert.equal(rows[0].acquired, false);

                await first.query("COMMIT");
                firstInTransaction = false;
                await second.query("SELECT pg_advisory_xact_lock($1)", [74291863]);
            } finally {
                let rollbackError;
                try {
                    if (secondInTransaction) await second.query("ROLLBACK");
                } catch (error) {
                    rollbackError = error;
                } finally {
                    try {
                        if (firstInTransaction) await first.query("ROLLBACK");
                    } catch (error) {
                        rollbackError = rollbackError
                            ? new AggregateError([rollbackError, error], "Advisory-lock test rollback failed.")
                            : error;
                    } finally {
                        second?.release(rollbackError);
                        first.release(rollbackError);
                    }
                }
                if (rollbackError) throw rollbackError;
            }
        });

        await t.test("subject deletion uses application privileges and selected-subject RLS", async () => {
            const ids = {
                teacherUser: randomUUID(),
                teacherProfile: randomUUID(),
                student: randomUUID(),
                studentClassAssignment: randomUUID(),
                class: randomUUID(),
                academicYear: randomUUID(),
                term: randomUUID(),
                lifeSkills: randomUUID(),
                socialStudies: randomUUID(),
                mathematics: randomUUID(),
                lifeAssignment: randomUUID(),
                socialAssignment: randomUUID(),
                mathAssignment: randomUUID(),
                adminSession: randomUUID(),
                teacherSession: randomUUID()
            };
            const subjects = [
                { id: ids.lifeSkills, name: "Life Skills", code: `LIFE-${randomUUID().slice(0, 8)}` },
                { id: ids.socialStudies, name: "Social Studies", code: `SOCS-${randomUUID().slice(0, 8)}` },
                { id: ids.mathematics, name: "Mathematics", code: `MATH-${randomUUID().slice(0, 8)}` }
            ];
            const blockerTable =
                `eagles_stage2.subject_deletion_fk_blocker_${randomUUID().replace(/-/g, "")}`;
            const targetSubjectIds = subjects.map(subject => subject.id);
            const grantSql = `
                GRANT DELETE ON TABLE
                    eagles_stage2.student_term_report_summaries,
                    eagles_stage2.student_subject_marks,
                    eagles_stage2.teacher_subject_results,
                    eagles_stage2.teacher_subject_assignments,
                    eagles_stage2.subject_form_offerings,
                    eagles_stage2.subjects
                TO eagles_app_test;
                GRANT UPDATE ON TABLE eagles_stage2.subjects TO eagles_app_test;
                GRANT UPDATE ON TABLE eagles_stage2.auth_sessions TO eagles_app_test
            `;
            const revokeSql = `
                REVOKE DELETE ON TABLE
                    eagles_stage2.student_term_report_summaries,
                    eagles_stage2.student_subject_marks,
                    eagles_stage2.teacher_subject_results,
                    eagles_stage2.teacher_subject_assignments,
                    eagles_stage2.subject_form_offerings,
                    eagles_stage2.subjects
                FROM eagles_app_test;
                REVOKE UPDATE ON TABLE eagles_stage2.subjects FROM eagles_app_test;
                REVOKE UPDATE ON TABLE eagles_stage2.auth_sessions FROM eagles_app_test
            `;
            const adminToken = `stage2-subject-delete-${randomUUID()}`;
            const adminCsrf = `stage2-subject-csrf-${randomUUID()}`;
            const teacherToken = `stage2-teacher-session-${randomUUID()}`;
            const teacherCsrf = `stage2-teacher-csrf-${randomUUID()}`;
            let createdSocialLifeId;
            let grantsAttempted = false;
            let blockerCreated = false;

            const readFixtureState = async () => withVerifiedClient(
                migrationPool,
                migrationTarget,
                async client => {
                    await client.query("BEGIN");
                    try {
                        await client.query("SELECT set_config('app.user_role', 'admin', true)");
                        const { rows } = await client.query(`
                            SELECT
                                (SELECT count(*)::integer FROM subjects
                                 WHERE id = ANY($1::uuid[])) AS subjects,
                                (SELECT count(*)::integer FROM student_subject_marks
                                 WHERE subject_id = ANY($1::uuid[])) AS marks,
                                (SELECT count(*)::integer FROM teacher_subject_results
                                 WHERE subject_id = ANY($1::uuid[])) AS legacy_results,
                                (SELECT count(*)::integer FROM teacher_subject_assignments
                                 WHERE subject_id = ANY($1::uuid[])) AS assignments,
                                (SELECT count(*)::integer FROM subject_form_offerings
                                 WHERE subject_id = ANY($1::uuid[])) AS offerings,
                                (SELECT count(*)::integer FROM student_term_report_summaries
                                 WHERE student_id = $2 AND class_id = $3
                                   AND academic_year_id = $4 AND term_id = $5) AS summaries,
                                (SELECT count(*)::integer FROM students
                                 WHERE id = $2) AS students,
                                (SELECT count(*)::integer FROM teacher_profiles
                                 WHERE id = $6) AS teachers,
                                (SELECT count(*)::integer FROM classes
                                 WHERE id = $3) AS classes,
                                (SELECT count(*)::integer FROM academic_years
                                 WHERE id = $4) AS academic_years,
                                (SELECT count(*)::integer FROM terms
                                 WHERE id = $5) AS terms
                        `, [
                            targetSubjectIds,
                            ids.student,
                            ids.class,
                            ids.academicYear,
                            ids.term,
                            ids.teacherProfile
                        ]);
                        const { rows: auditRows } = await client.query(`
                            SELECT actor_user_id, entity_id, details
                            FROM audit_logs
                            WHERE entity_type = 'subject'
                              AND entity_id = ANY($1::uuid[])
                            ORDER BY details->'subject'->>'name'
                        `, [targetSubjectIds]);
                        await client.query("COMMIT");
                        return { counts: rows[0], auditRows };
                    } catch (error) {
                        await client.query("ROLLBACK");
                        throw error;
                    }
                }
            );

            const cleanup = async () => {
                await withVerifiedClient(migrationPool, migrationTarget, async client => {
                    await client.query("BEGIN");
                    try {
                        await client.query("SELECT set_config('app.user_role', 'admin', true)");
                        if (blockerCreated) await client.query(`DROP TABLE IF EXISTS ${blockerTable}`);
                        const cleanupSubjectIds = createdSocialLifeId
                            ? [...targetSubjectIds, createdSocialLifeId]
                            : targetSubjectIds;
                        await client.query(
                            "DELETE FROM student_term_report_summaries WHERE student_id = $1 AND class_id = $2 AND academic_year_id = $3 AND term_id = $4",
                            [ids.student, ids.class, ids.academicYear, ids.term]
                        );
                        for (const subjectId of cleanupSubjectIds) {
                            await client.query(
                                "SELECT set_config('app.subject_delete_id', $1, true)",
                                [subjectId]
                            );
                            await client.query(
                                "DELETE FROM student_subject_marks WHERE subject_id = $1",
                                [subjectId]
                            );
                        }
                        await client.query(
                            "DELETE FROM teacher_subject_results WHERE subject_id = ANY($1::uuid[])",
                            [cleanupSubjectIds]
                        );
                        await client.query(
                            "DELETE FROM teacher_subject_assignments WHERE subject_id = ANY($1::uuid[])",
                            [cleanupSubjectIds]
                        );
                        await client.query(
                            "DELETE FROM subject_form_offerings WHERE subject_id = ANY($1::uuid[])",
                            [cleanupSubjectIds]
                        );
                        await client.query(
                            "DELETE FROM subjects WHERE id = ANY($1::uuid[])",
                            [cleanupSubjectIds]
                        );
                        await client.query(
                            "DELETE FROM auth_sessions WHERE id = ANY($1::uuid[])",
                            [[ids.adminSession, ids.teacherSession]]
                        );
                        await client.query(
                            "DELETE FROM student_class_assignments WHERE id = $1",
                            [ids.studentClassAssignment]
                        );
                        await client.query("DELETE FROM students WHERE id = $1", [ids.student]);
                        await client.query("DELETE FROM classes WHERE id = $1", [ids.class]);
                        await client.query("DELETE FROM terms WHERE id = $1", [ids.term]);
                        await client.query(
                            "DELETE FROM academic_years WHERE id = $1",
                            [ids.academicYear]
                        );
                        await client.query(
                            "DELETE FROM teacher_profiles WHERE id = $1",
                            [ids.teacherProfile]
                        );
                        await client.query("DELETE FROM users WHERE id = $1", [ids.teacherUser]);
                        await client.query("COMMIT");
                    } catch (error) {
                        await client.query("ROLLBACK");
                        throw error;
                    }
                });
            };

            try {
                await withVerifiedClient(migrationPool, migrationTarget, async client => {
                    const { rows } = await client.query(`
                        SELECT
                            has_table_privilege('eagles_app_test', 'eagles_stage2.subjects', 'DELETE') AS subject_delete,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.student_subject_marks', 'DELETE') AS marks_delete,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.subjects', 'UPDATE') AS subject_update,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.auth_sessions', 'UPDATE') AS auth_update
                    `);
                    assert.deepEqual(rows[0], {
                        subject_delete: false,
                        marks_delete: false,
                        subject_update: false,
                        auth_update: false
                    });
                    grantsAttempted = true;
                    await client.query(grantSql);
                });

                await withVerifiedClient(migrationPool, migrationTarget, async client => {
                    await client.query("BEGIN");
                    try {
                        await client.query("SELECT set_config('app.user_role', 'admin', true)");
                        await client.query(
                            "INSERT INTO users (id, email, role, is_active, display_name) VALUES ($1, $2, 'teacher', true, 'Subject Deletion Integration Teacher')",
                            [ids.teacherUser, `subject-delete-${randomUUID()}@example.invalid`]
                        );
                        await client.query(`
                            INSERT INTO teacher_profiles
                                (id, user_id, full_name, first_name, last_name, email, status, staff_id)
                            VALUES ($1, $2, 'Subject Deletion Integration Teacher',
                                    'Subject', 'Deletion', $3, 'active', $4)
                        `, [
                            ids.teacherProfile,
                            ids.teacherUser,
                            `subject-teacher-${randomUUID()}@example.invalid`,
                            `subject-delete-${randomUUID()}`
                        ]);
                        await client.query(
                            "INSERT INTO students (id, admission_number, full_name) VALUES ($1, $2, 'Subject Deletion Integration Student')",
                            [ids.student, `SUBJDEL-${randomUUID()}`]
                        );
                        await client.query(
                            "INSERT INTO classes (id, name, form_number, stream) VALUES ($1, $2, 1, $3)",
                            [ids.class, `Subject Deletion Integration ${randomUUID()}`, `delete-${randomUUID()}`]
                        );
                        await client.query(
                            "INSERT INTO academic_years (id, label, is_active) VALUES ($1, $2, false)",
                            [ids.academicYear, `Subject Deletion Integration ${randomUUID()}`]
                        );
                        await client.query(
                            "INSERT INTO terms (id, academic_year_id, name) VALUES ($1, $2, $3)",
                            [ids.term, ids.academicYear, `Subject Deletion Integration ${randomUUID()}`]
                        );
                        await client.query(
                            "INSERT INTO student_class_assignments (id, student_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)",
                            [ids.studentClassAssignment, ids.student, ids.class, ids.academicYear]
                        );

                        for (const subject of subjects) {
                            await client.query(
                                "INSERT INTO subjects (id, name, code) VALUES ($1, $2, $3)",
                                [subject.id, subject.name, subject.code]
                            );
                            await client.query(
                                "INSERT INTO subject_form_offerings (subject_id, form_number) VALUES ($1, 1), ($1, 2), ($1, 3), ($1, 4)",
                                [subject.id]
                            );
                            const assignmentId = subject.id === ids.lifeSkills
                                ? ids.lifeAssignment
                                : subject.id === ids.socialStudies
                                    ? ids.socialAssignment
                                    : ids.mathAssignment;
                            await client.query(`
                                INSERT INTO teacher_subject_assignments
                                    (id, teacher_id, class_id, subject_id, academic_year_id, term_id, is_active)
                                VALUES ($1, $2, $3, $4, $5, $6, true)
                            `, [
                                assignmentId,
                                ids.teacherProfile,
                                ids.class,
                                subject.id,
                                ids.academicYear,
                                ids.term
                            ]);
                            await client.query(`
                                SELECT set_config('app.user_role', 'teacher', true),
                                       set_config('app.teacher_profile_id', $1, true)
                            `, [ids.teacherProfile]);
                            await client.query(`
                                INSERT INTO student_subject_marks
                                    (student_class_assignment_id, student_id, class_id,
                                     teacher_subject_assignment_id, subject_id, term_id,
                                     academic_year_id, mark, updated_by_user_id)
                                VALUES ($1, $2, $3, $4, $5, $6, $7, 80, $8)
                            `, [
                                ids.studentClassAssignment,
                                ids.student,
                                ids.class,
                                assignmentId,
                                subject.id,
                                ids.term,
                                ids.academicYear,
                                stage2Admin.id
                            ]);
                            await client.query(`
                                INSERT INTO teacher_subject_results
                                    (teacher_profile_id, student_id, subject_id,
                                     academic_year_id, term_id, mark)
                                VALUES ($1, $2, $3, $4, $5, 80)
                            `, [
                                ids.teacherProfile,
                                ids.student,
                                subject.id,
                                ids.academicYear,
                                ids.term
                            ]);
                        }
                        await client.query(`
                            SELECT set_config('app.user_role', 'admin', true),
                                   set_config('app.teacher_profile_id', '', true)
                        `);
                        await client.query(`
                            INSERT INTO student_term_report_summaries
                                (student_id, class_id, academic_year_id, term_id,
                                 expected_subject_count, marked_subject_count,
                                 average_mark, overall_grade, overall_position,
                                 status, is_complete)
                            VALUES ($1, $2, $3, $4, 3, 3, 80, 'B', 1, 'PASS', true)
                        `, [ids.student, ids.class, ids.academicYear, ids.term]);
                        await client.query(`
                            INSERT INTO auth_sessions
                                (id, user_id, token_hash, csrf_token_hash,
                                 created_at, last_used_at, expires_at)
                            VALUES
                                ($1, $2, $3, $4, now(), now(), now() + interval '1 hour'),
                                ($5, $6, $7, $8, now(), now(), now() + interval '1 hour')
                        `, [
                            ids.adminSession,
                            stage2Admin.id,
                            hashOpaqueToken(adminToken),
                            hashOpaqueToken(adminCsrf),
                            ids.teacherSession,
                            ids.teacherUser,
                            hashOpaqueToken(teacherToken),
                            hashOpaqueToken(teacherCsrf)
                        ]);
                        await client.query("COMMIT");
                    } catch (error) {
                        await client.query("ROLLBACK");
                        throw error;
                    }
                });

                await withVerifiedClient(migrationPool, migrationTarget, async client => {
                    await client.query(`
                        CREATE TABLE ${blockerTable} (
                            subject_id uuid NOT NULL
                                REFERENCES eagles_stage2.subjects(id) ON DELETE RESTRICT
                        )
                    `);
                    blockerCreated = true;
                    await client.query(
                        `INSERT INTO ${blockerTable} (subject_id) VALUES ($1)`,
                        [ids.lifeSkills]
                    );
                });

                const application = createApp({
                    appConfig: {
                        nodeEnv: "test",
                        frontendOrigins: ["http://localhost:5501"]
                    },
                    poolProvider: () => applicationPool
                });
                const baseline = await readFixtureState();
                assert.deepEqual(baseline.counts, {
                    subjects: 3,
                    marks: 3,
                    legacy_results: 3,
                    assignments: 3,
                    offerings: 12,
                    summaries: 1,
                    students: 1,
                    teachers: 1,
                    classes: 1,
                    academic_years: 1,
                    terms: 1
                });
                assert.equal(baseline.auditRows.length, 0);

                await withVerifiedClient(migrationPool, migrationTarget, async client => {
                    const { rows } = await client.query(`
                        SELECT
                            has_table_privilege('eagles_app_test', 'eagles_stage2.student_term_report_summaries', 'DELETE') AS summaries,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.student_subject_marks', 'DELETE') AS marks,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.teacher_subject_results', 'DELETE') AS legacy_results,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.teacher_subject_assignments', 'DELETE') AS assignments,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.subject_form_offerings', 'DELETE') AS offerings,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.subjects', 'DELETE') AS subjects,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.subjects', 'UPDATE') AS subjects_update,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.students', 'DELETE') AS students,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.teacher_profiles', 'DELETE') AS teachers,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.classes', 'DELETE') AS classes,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.academic_years', 'DELETE') AS years,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.terms', 'DELETE') AS terms,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.audit_logs', 'DELETE') AS audit,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.audit_logs', 'INSERT') AS audit_insert,
                            has_table_privilege('eagles_app_test', 'eagles_stage2.auth_sessions', 'UPDATE') AS auth_update
                    `);
                    assert.deepEqual(rows[0], {
                        summaries: true,
                        marks: true,
                        legacy_results: true,
                        assignments: true,
                        offerings: true,
                        subjects: true,
                        subjects_update: true,
                        students: false,
                        teachers: false,
                        classes: false,
                        years: false,
                        terms: false,
                        audit: false,
                        audit_insert: true,
                        auth_update: true
                    });
                });

                const roleState = await applicationPool.query(`
                    SELECT current_user AS role, roles.rolsuper, roles.rolbypassrls,
                           marks.relrowsecurity AS marks_rls,
                           marks.relforcerowsecurity AS marks_force_rls,
                           EXISTS (
                               SELECT 1 FROM pg_policies
                               WHERE schemaname = 'eagles_stage2'
                                 AND tablename = 'student_subject_marks'
                                 AND policyname = 'student_subject_marks_admin_subject_delete'
                                 AND cmd = 'DELETE'
                           ) AS selected_subject_policy
                    FROM pg_roles AS roles
                    CROSS JOIN pg_class AS marks
                    JOIN pg_namespace AS schema ON schema.oid = marks.relnamespace
                    WHERE roles.rolname = current_user
                      AND schema.nspname = 'eagles_stage2'
                      AND marks.relname = 'student_subject_marks'
                `);
                assert.deepEqual(roleState.rows[0], {
                    role: stage2DatabaseIdentity.applicationRole,
                    rolsuper: false,
                    rolbypassrls: false,
                    marks_rls: true,
                    marks_force_rls: true,
                    selected_subject_policy: true
                });

                const rlsClient = await applicationPool.connect();
                try {
                    await verifyConnectedStage2Identity(rlsClient, applicationTarget);
                    await rlsClient.query("BEGIN");
                    await rlsClient.query("SELECT set_config('app.user_role', 'admin', true)");
                    await rlsClient.query(
                        "SELECT set_config('app.subject_delete_id', $1, true)",
                        [ids.lifeSkills]
                    );
                    const selectedMark = await rlsClient.query(
                        "DELETE FROM student_subject_marks WHERE subject_id = $1 RETURNING id",
                        [ids.lifeSkills]
                    );
                    assert.equal(selectedMark.rowCount, 1);
                    const unrelatedMark = await rlsClient.query(
                        "DELETE FROM student_subject_marks WHERE subject_id = $1 RETURNING id",
                        [ids.mathematics]
                    );
                    assert.equal(unrelatedMark.rowCount, 0);
                    await rlsClient.query("ROLLBACK");
                } catch (error) {
                    try {
                        await rlsClient.query("ROLLBACK");
                    } catch {}
                    throw error;
                } finally {
                    rlsClient.release();
                }

                await withHttpServer(application, async baseUrl => {
                    const url = `${baseUrl}/api/admin/subjects/${ids.lifeSkills}`;
                    const origin = "http://localhost:5501";
                    const adminHeaders = {
                        Origin: origin,
                        Cookie: `eagles_session=${adminToken}`,
                        "X-CSRF-Token": adminCsrf,
                        "Content-Type": "application/json"
                    };
                    const teacherHeaders = {
                        Origin: origin,
                        Cookie: `eagles_session=${teacherToken}`,
                        "X-CSRF-Token": teacherCsrf
                    };

                    const unauthenticated = await fetch(url, {
                        method: "DELETE",
                        headers: { Origin: origin }
                    });
                    assert.equal(unauthenticated.status, 401);

                    const nonAdmin = await fetch(url, {
                        method: "DELETE",
                        headers: teacherHeaders
                    });
                    assert.equal(nonAdmin.status, 401);

                    const missingCsrf = await fetch(url, {
                        method: "DELETE",
                        headers: { Origin: origin, Cookie: adminHeaders.Cookie }
                    });
                    assert.equal(missingCsrf.status, 403);

                    const invalidCsrf = await fetch(url, {
                        method: "DELETE",
                        headers: { ...adminHeaders, "X-CSRF-Token": `${adminCsrf}-invalid` }
                    });
                    assert.equal(invalidCsrf.status, 403);
                    assert.deepEqual(await readFixtureState(), baseline);

                    const blocked = await fetch(url, {
                        method: "DELETE",
                        headers: adminHeaders
                    });
                    assert.equal(blocked.status, 409);
                    assert.match((await blocked.json()).error, /foreign-key dependency/);
                    assert.deepEqual(await readFixtureState(), baseline);

                    await withVerifiedClient(migrationPool, migrationTarget, client =>
                        client.query(
                            `DELETE FROM ${blockerTable} WHERE subject_id = $1`,
                            [ids.lifeSkills]
                        )
                    );
                    const lifeSkillsDeleted = await fetch(url, {
                        method: "DELETE",
                        headers: adminHeaders
                    });
                    assert.equal(lifeSkillsDeleted.status, 200);
                    const lifeSkillsResult = await lifeSkillsDeleted.json();
                    assert.equal(lifeSkillsResult.subject.name, "Life Skills");
                    assert.equal(lifeSkillsResult.deletedCounts.studentSubjectMarks, 1);
                    assert.equal(lifeSkillsResult.deletedCounts.teacherSubjectResults, 1);
                    assert.equal(lifeSkillsResult.deletedCounts.teacherSubjectAssignments, 1);
                    assert.equal(lifeSkillsResult.deletedCounts.subjectFormOfferings, 4);
                    assert.equal(lifeSkillsResult.deletedCounts.studentTermReportSummaries, 1);

                    const socialStudiesDeleted = await fetch(
                        `${baseUrl}/api/admin/subjects/${ids.socialStudies}`,
                        { method: "DELETE", headers: adminHeaders }
                    );
                    assert.equal(socialStudiesDeleted.status, 200);
                    assert.equal((await socialStudiesDeleted.json()).subject.name, "Social Studies");

                    const socialLifeCreated = await fetch(`${baseUrl}/api/admin/subjects`, {
                        method: "POST",
                        headers: adminHeaders,
                        body: JSON.stringify({
                            name: "Social Life",
                            code: `SOC-${randomUUID().slice(0, 8)}`,
                            forms: [1, 2, 3, 4]
                        })
                    });
                    assert.equal(socialLifeCreated.status, 201);
                    const createdSubject = (await socialLifeCreated.json()).subject;
                    assert.equal(createdSubject.name, "Social Life");
                    createdSocialLifeId = createdSubject.id;
                });

                const finalState = await readFixtureState();
                assert.deepEqual(finalState.counts, {
                    subjects: 1,
                    marks: 1,
                    legacy_results: 1,
                    assignments: 1,
                    offerings: 4,
                    summaries: 0,
                    students: 1,
                    teachers: 1,
                    classes: 1,
                    academic_years: 1,
                    terms: 1
                });
                assert.equal(finalState.auditRows.length, 2);
                assert.deepEqual(finalState.auditRows.map(row => ({
                    actor: row.actor_user_id,
                    id: row.entity_id,
                    name: row.details.subject.name,
                    code: row.details.subject.code,
                    action: row.details.deletedCounts
                })), [
                    {
                        actor: stage2Admin.id,
                        id: ids.lifeSkills,
                        name: "Life Skills",
                        code: subjects[0].code,
                        action: {
                            studentSubjectMarks: 1,
                            teacherSubjectResults: 1,
                            teacherSubjectAssignments: 1,
                            subjectFormOfferings: 4,
                            studentTermReportSummaries: 1
                        }
                    },
                    {
                        actor: stage2Admin.id,
                        id: ids.socialStudies,
                        name: "Social Studies",
                        code: subjects[1].code,
                        action: {
                            studentSubjectMarks: 1,
                            teacherSubjectResults: 1,
                            teacherSubjectAssignments: 1,
                            subjectFormOfferings: 4,
                            studentTermReportSummaries: 0
                        }
                    }
                ]);
            } finally {
                try {
                    await cleanup();
                } finally {
                    if (grantsAttempted) {
                        await withVerifiedClient(migrationPool, migrationTarget, client =>
                            client.query(revokeSql)
                        );
                        const privilegeState = await withVerifiedClient(
                            migrationPool,
                            migrationTarget,
                            async client => {
                                const { rows } = await client.query(`
                                    SELECT
                                        has_table_privilege('eagles_app_test', 'eagles_stage2.subjects', 'DELETE') AS subject_delete,
                                        has_table_privilege('eagles_app_test', 'eagles_stage2.student_subject_marks', 'DELETE') AS marks_delete,
                                        has_table_privilege('eagles_app_test', 'eagles_stage2.subjects', 'UPDATE') AS subject_update,
                                        has_table_privilege('eagles_app_test', 'eagles_stage2.auth_sessions', 'UPDATE') AS auth_update
                                `);
                                return rows[0];
                            }
                        );
                        assert.deepEqual(privilegeState, {
                            subject_delete: false,
                            marks_delete: false,
                            subject_update: false,
                            auth_update: false
                        });
                    }
                }
            }
        });
    } finally {
        await Promise.all([migrationPool.end(), applicationPool.end()]);
    }
});
