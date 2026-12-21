import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMigrations } from "../src/db/migration-runner.js";
import { parseMigrationArguments } from "../scripts/migrate.js";

const validLedgerStructure = [
    {
        relation_kind: "r",
        column_name: "version",
        data_type: "text",
        is_not_null: true,
        default_expression: null,
        is_primary_key: true
    },
    {
        relation_kind: "r",
        column_name: "applied_at",
        data_type: "timestamp with time zone",
        is_not_null: true,
        default_expression: "now()",
        is_primary_key: false
    }
];

async function withMigrations(files, run) {
    const directory = await mkdtemp(join(tmpdir(), "eagles-migrations-"));
    try {
        for (const [file, contents] of Object.entries(files)) {
            await writeFile(join(directory, file), contents, "utf8");
        }
        await run(directory);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

function createPool({
    applied = [],
    failOn,
    commitError,
    rollbackError,
    ledgerStructure = validLedgerStructure,
    schemaRows = [{ "?column?": 1 }]
} = {}) {
    const calls = [];
    let connections = 0;
    let releases = 0;
    const releaseErrors = [];
    const client = {
        async query(sql, parameters) {
            calls.push({ sql: sql.replace(/\s+/g, " ").trim(), parameters });
            if (sql.includes("FROM pg_namespace")) return { rows: schemaRows };
            if (sql.includes("FROM pg_class AS c")) return { rows: ledgerStructure };
            if (sql.includes("SELECT version FROM schema_migrations")) {
                return { rows: applied.map(version => ({ version })) };
            }
            if (sql === "COMMIT" && commitError) throw commitError;
            if (failOn && sql.includes(failOn)) throw new Error("migration failed");
            if (sql === "ROLLBACK" && rollbackError) throw rollbackError;
            return { rows: [] };
        },
        release(error) {
            releases += 1;
            releaseErrors.push(error);
        }
    };

    return {
        calls,
        get connections() {
            return connections;
        },
        get releases() {
            return releases;
        },
        releaseErrors,
        pool: {
            async connect() {
                connections += 1;
                return client;
            }
        }
    };
}

test("migration runner validates schema and applies sorted unapplied files transactionally", async () => {
    await withMigrations({
        "010_tenth.sql": "SELECT 'tenth';",
        "002_second.sql": "SELECT 'second';",
        "001_first.sql": "SELECT 'first';",
        "notes.txt": "not a migration"
    }, async migrationsDirectory => {
        const harness = createPool({ applied: ["001_first.sql"] });
        const log = [];
        const result = await runMigrations({
            pool: harness.pool,
            migrationsDirectory,
            schema: "eagles_stage2",
            logger: { info: message => log.push(message) }
        });

        assert.deepEqual(result.applied, ["002_second.sql", "010_tenth.sql"]);
        assert.deepEqual(result.skipped, []);
        assert.deepEqual(
            harness.calls.map(call => call.sql),
            [
                "BEGIN",
                'SET LOCAL search_path TO "eagles_stage2", pg_catalog',
                "SELECT pg_advisory_xact_lock($1)",
                "SELECT 1 FROM pg_namespace WHERE nspname = $1",
                "CREATE TABLE IF NOT EXISTS schema_migrations ( version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now() )",
                "SELECT c.relkind AS relation_kind, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS data_type, a.attnotnull AS is_not_null, pg_get_expr(d.adbin, d.adrelid) AS default_expression, EXISTS ( SELECT 1 FROM pg_constraint AS con WHERE con.conrelid = c.oid AND con.contype = 'p' AND con.conkey = ARRAY[a.attnum]::smallint[] ) AS is_primary_key FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace LEFT JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped LEFT JOIN pg_attrdef AS d ON d.adrelid = c.oid AND d.adnum = a.attnum WHERE n.nspname = $1 AND c.relname = $2 ORDER BY a.attnum",
                "SELECT version FROM schema_migrations",
                "SAVEPOINT migration_2",
                "SELECT 'second';",
                "RELEASE SAVEPOINT migration_2",
                "INSERT INTO schema_migrations (version) VALUES ($1)",
                "SAVEPOINT migration_10",
                "SELECT 'tenth';",
                "RELEASE SAVEPOINT migration_10",
                "INSERT INTO schema_migrations (version) VALUES ($1)",
                "COMMIT"
            ]
        );
        assert.deepEqual(harness.calls[2].parameters, [74291863]);
        assert.deepEqual(harness.calls[3].parameters, ["eagles_stage2"]);
        assert.deepEqual(harness.calls[10].parameters, ["002_second.sql"]);
        assert.deepEqual(harness.calls[14].parameters, ["010_tenth.sql"]);
        assert.equal(harness.releases, 1);
        assert.deepEqual(log, [
            "Migration target: all pending migrations",
            "Running migration 002_second.sql…",
            "Running migration 010_tenth.sql…",
            "Applied migration 002_second.sql",
            "Applied migration 010_tenth.sql",
            "Database schema is up to date."
        ]);
    });
});

test("migration runner applies only through the requested existing version", async () => {
    await withMigrations({
        "001_first.sql": "SELECT 'first';",
        "002_second.sql": "SELECT 'second';",
        "003_third.sql": "SELECT 'third';",
        "004_fourth.sql": "SELECT 'fourth';"
    }, async migrationsDirectory => {
        const harness = createPool();
        const log = [];
        const result = await runMigrations({
            pool: harness.pool,
            migrationsDirectory,
            through: "002",
            logger: { info: message => log.push(message) }
        });

        assert.deepEqual(result.applied, ["001_first.sql", "002_second.sql"]);
        assert.deepEqual(result.skipped, []);
        assert.equal(
            harness.calls.some(call => call.sql === "SELECT 'third';"),
            false
        );
        assert.equal(
            harness.calls.some(call => call.sql === "SELECT 'fourth';"),
            false
        );
        assert.deepEqual(log, [
            "Migration target: 002",
            "Running migration 001_first.sql…",
            "Running migration 002_second.sql…",
            "Applied migration 001_first.sql",
            "Applied migration 002_second.sql",
            "Database schema is up to date."
        ]);
    });
});

test("migration runner rejects unknown and malformed targets before applying migrations", async () => {
    await withMigrations({
        "001_first.sql": "SELECT 'first';",
        "002_second.sql": "SELECT 'second';"
    }, async migrationsDirectory => {
        for (const through of ["003", "2", "02", "2.0", "abc", "-1"]) {
            const harness = createPool();
            await assert.rejects(
                runMigrations({
                    pool: harness.pool,
                    migrationsDirectory,
                    through,
                    logger: { info() {} }
                }),
                /Unknown migration target|Invalid migration target/
            );
            assert.equal(
                harness.calls.some(call => call.sql === "SELECT 'first';"),
                false
            );
            assert.equal(harness.connections, 0);
        }
    });
});

test("migration runner rereads the ledger only after acquiring the advisory lock", async () => {
    await withMigrations({
        "001_first.sql": "SELECT 'first';"
    }, async migrationsDirectory => {
        const harness = createPool({ applied: ["001_first.sql"] });
        await runMigrations({
            pool: harness.pool,
            migrationsDirectory,
            logger: { info() {} }
        });

        const lockIndex = harness.calls.findIndex(call => call.sql === "SELECT pg_advisory_xact_lock($1)");
        const ledgerIndex = harness.calls.findIndex(call => call.sql === "SELECT version FROM schema_migrations");
        assert.ok(lockIndex >= 0);
        assert.ok(ledgerIndex > lockIndex);
    });
});

test("concurrent migration runners serialize at the advisory lock", async () => {
    await withMigrations({
        "001_first.sql": "SELECT 'first';"
    }, async migrationsDirectory => {
        let lockHeld = false;
        let releaseFirstMigration;
        let firstMigrationStartedResolve;
        const firstMigrationStarted = new Promise(resolve => {
            firstMigrationStartedResolve = resolve;
        });
        const firstMigrationGate = new Promise(resolve => {
            releaseFirstMigration = resolve;
        });
        let ledgerReads = 0;
        const calls = [];

        const createClient = () => ({
            async query(sql, parameters) {
                const normalized = sql.replace(/\s+/g, " ").trim();
                calls.push({ sql: normalized, parameters });
                if (normalized === "SELECT pg_advisory_xact_lock($1)") {
                    while (lockHeld) await new Promise(resolve => setTimeout(resolve, 0));
                    lockHeld = true;
                    return { rows: [] };
                }
                if (normalized.includes("FROM pg_namespace")) return { rows: [{ "?column?": 1 }] };
                if (normalized.includes("FROM pg_class AS c")) return { rows: validLedgerStructure };
                if (normalized === "SELECT version FROM schema_migrations") {
                    ledgerReads += 1;
                    return { rows: [] };
                }
                if (normalized === "SELECT 'first';") {
                    firstMigrationStartedResolve();
                    await firstMigrationGate;
                }
                if (normalized === "COMMIT") lockHeld = false;
                return { rows: [] };
            },
            release() {}
        });
        const pool = { async connect() { return createClient(); } };

        const first = runMigrations({
            pool,
            migrationsDirectory,
            logger: { info() {} }
        });
        await firstMigrationStarted;
        const second = runMigrations({
            pool,
            migrationsDirectory,
            logger: { info() {} }
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(ledgerReads, 1);

        releaseFirstMigration();
        await Promise.all([first, second]);
        assert.equal(ledgerReads, 2);
        assert.equal(calls.filter(call => call.sql === "SELECT pg_advisory_xact_lock($1)").length, 2);
    });
});

test("migration CLI accepts only the optional --through version argument", () => {
    assert.deepEqual(parseMigrationArguments([]), {});
    assert.deepEqual(parseMigrationArguments(["--through", "002"]), { through: "002" });
    for (const args of [
        ["--through"],
        ["--through", "2"],
        ["--through", "abc"],
        ["--all"],
        ["--through", "002", "extra"]
    ]) {
        assert.throws(
            () => parseMigrationArguments(args),
            /Usage|Invalid --through/
        );
    }
});

test("migration runner rejects reserved, unsafe, and overlong schema names before connecting", async () => {
    await withMigrations({}, async migrationsDirectory => {
        let connections = 0;
        const pool = {
            async connect() {
                connections += 1;
                throw new Error("must not connect");
            }
        };

        for (const schema of [
            "pg_catalog",
            "PG_CATALOG",
            "pg_toast",
            "information_schema",
            "Information_Schema",
            "eagles-stage2",
            'stage2"; DROP SCHEMA public;--',
            "x".repeat(64)
        ]) {
            await assert.rejects(
                runMigrations({ pool, migrationsDirectory, schema }),
                /non-system PostgreSQL identifier/
            );
        }
        assert.equal(connections, 0);
    });
});

test("migration runner propagates connection failures without pretending to start a transaction", async () => {
    const connectionError = new Error("connection failed");
    const pool = {
        async connect() {
            throw connectionError;
        }
    };

    await withMigrations({ "001_first.sql": "SELECT 1;" }, async migrationsDirectory => {
        await assert.rejects(
            runMigrations({ pool, migrationsDirectory }),
            error => error === connectionError
        );
    });
});

test("migration runner validates the migration ledger structure before reading entries", async () => {
    await withMigrations({
        "001_first.sql": "SELECT 1;"
    }, async migrationsDirectory => {
        for (const mutateStructure of [
            rows => {
                rows[0].data_type = "character varying";
            },
            rows => {
                rows[0].relation_kind = "v";
            },
            rows => {
                rows.push({ ...rows[1], column_name: "unexpected" });
            }
        ]) {
            const invalidStructure = validLedgerStructure.map(row => ({ ...row }));
            mutateStructure(invalidStructure);
            const harness = createPool({ ledgerStructure: invalidStructure });

            await assert.rejects(
                runMigrations({
                    pool: harness.pool,
                    migrationsDirectory,
                    logger: { info() {} }
                }),
                /Migration ledger.*invalid structure/
            );
            assert.equal(
                harness.calls.some(call => call.sql === "SELECT version FROM schema_migrations"),
                false
            );
            assert.equal(harness.calls.at(-1).sql, "ROLLBACK");
            assert.equal(harness.releases, 1);
        }
    });
});

test("migration runner rejects malformed and duplicate migration filenames", async () => {
    for (const files of [
        { "004-bad-name.sql": "SELECT 1;" },
        { "004_bad.SQL": "SELECT 1;" },
        { "004_bad.sql.backup": "SELECT 1;" },
        {
            "004_first.sql": "SELECT 1;",
            "004_second.sql": "SELECT 2;"
        }
    ]) {
        await withMigrations(files, async migrationsDirectory => {
            const harness = createPool();
            await assert.rejects(
                runMigrations({
                    pool: harness.pool,
                    migrationsDirectory,
                    logger: { info() {} }
                }),
                /Invalid migration filename|unique numeric versions/
            );
            assert.equal(harness.connections, 0);
            assert.equal(harness.calls.length, 0);
            assert.equal(harness.releases, 0);
        });
    }
});

test("migration runner rejects unexpected and out-of-order ledger entries", async () => {
    for (const applied of [
        ["099_missing.sql"],
        ["not-a-migration"],
        ["002_second.sql"]
    ]) {
        await withMigrations({
            "001_first.sql": "SELECT 1;",
            "002_second.sql": "SELECT 2;"
        }, async migrationsDirectory => {
            const harness = createPool({ applied });
            await assert.rejects(
                runMigrations({
                    pool: harness.pool,
                    migrationsDirectory,
                    logger: { info() {} }
                }),
                /Invalid migration filename|missing migration|not a contiguous prefix/
            );
            assert.equal(harness.calls.at(-1).sql, "ROLLBACK");
            assert.equal(harness.releases, 1);
        });
    }
});

test("migration runner rolls back a failed migration and releases its client", async () => {
    await withMigrations({
        "001_failure.sql": "BROKEN MIGRATION;"
    }, async migrationsDirectory => {
        const harness = createPool({ failOn: "BROKEN MIGRATION" });

        await assert.rejects(
            runMigrations({
                pool: harness.pool,
                migrationsDirectory,
                logger: { info() {} }
            }),
            /migration failed/
        );
        assert.equal(harness.calls.at(-1).sql, "ROLLBACK");
        assert.equal(harness.releases, 1);
    });
});

test("migration runner rolls back a failed commit and releases its client", async () => {
    await withMigrations({
        "001_first.sql": "SELECT 1;"
    }, async migrationsDirectory => {
        const commitError = new Error("commit failed");
        const harness = createPool({ commitError });

        await assert.rejects(
            runMigrations({
                pool: harness.pool,
                migrationsDirectory,
                logger: { info() {} }
            }),
            error => error === commitError
        );
        assert.equal(harness.calls.at(-2).sql, "COMMIT");
        assert.equal(harness.calls.at(-1).sql, "ROLLBACK");
        assert.equal(harness.releases, 1);
    });
});

test("migration runner reports migration and rollback errors and still releases its client", async () => {
    await withMigrations({
        "001_failure.sql": "BROKEN MIGRATION;"
    }, async migrationsDirectory => {
        const rollbackError = new Error("rollback failed");
        const harness = createPool({
            failOn: "BROKEN MIGRATION",
            rollbackError
        });

        await assert.rejects(
            runMigrations({
                pool: harness.pool,
                migrationsDirectory,
                logger: { info() {} }
            }),
            error => {
                assert.ok(error instanceof AggregateError);
                assert.equal(error.errors[0].message, "migration failed");
                assert.equal(error.errors[1], rollbackError);
                return true;
            }
        );
        assert.equal(harness.releases, 1);
        assert.equal(harness.releaseErrors[0], rollbackError);
    });
});
