import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { test } from "node:test";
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
            "004_academic_period_uniqueness.sql"
        ];
        const previouslyApplied = await withVerifiedClient(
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

        const checkedMigrationPool = createIdentityCheckingPool(migrationPool, migrationTarget);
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
                        to_regclass('eagles_stage2.users')::text AS isolated_users,
                        to_regclass('eagles_stage2.schema_migrations')::text AS isolated_ledger,
                        to_regclass('public.users')::text AS public_users,
                        to_regclass('public.schema_migrations')::text AS public_ledger
                `);
                assert.deepEqual(rows[0].versions, [
                    "001_initial_schema.sql",
                    "002_integrity_and_auth_foundation.sql",
                    "003_auth_security.sql",
                    "004_academic_period_uniqueness.sql"
                ]);
                assert.equal(rows[0].isolated_users, "eagles_stage2.users");
                assert.equal(rows[0].isolated_ledger, "eagles_stage2.schema_migrations");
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
            const directory = await mkdtemp(join(tmpdir(), "eagles-stage2-failed-migration-"));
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
                        SELECT to_regclass('eagles_stage2.users')::text AS users,
                               to_regclass('eagles_stage2.schema_migrations')::text AS ledger
                    `);
                    assert.equal(persistentObjects[0].users, "eagles_stage2.users");
                    assert.equal(persistentObjects[0].ledger, "eagles_stage2.schema_migrations");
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
                    "INSERT INTO teacher_profiles (user_id, full_name, staff_id) VALUES ($1, 'Stage Two Test', $2) RETURNING id",
                    [userId, `staff-${randomUUID()}`]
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
                        (teacher_id, class_id, subject_id, academic_year_id)
                     VALUES ($1, $2, $3, $4) RETURNING id`,
                    [profileRows[0].id, classRows[0].id, subjectRows[0].id, yearRows[0].id]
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
                    "23503"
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
                    SELECT to_regclass('eagles_stage2.users')::text AS users,
                           to_regclass('eagles_stage2.schema_migrations')::text AS ledger
                `);
                assert.equal(schema[0].users, "eagles_stage2.users");
                assert.equal(schema[0].ledger, "eagles_stage2.schema_migrations");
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
    } finally {
        await Promise.all([migrationPool.end(), applicationPool.end()]);
    }
});
