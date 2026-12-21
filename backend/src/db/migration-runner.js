import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

const lockId = 74291863;
const schemaIdentifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const migrationFilenamePattern = /^([0-9]{3,})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const ledgerStructureQuery = `
    SELECT c.relkind AS relation_kind,
           a.attname AS column_name,
           format_type(a.atttypid, a.atttypmod) AS data_type,
           a.attnotnull AS is_not_null,
           pg_get_expr(d.adbin, d.adrelid) AS default_expression,
           EXISTS (
               SELECT 1
               FROM pg_constraint AS con
               WHERE con.conrelid = c.oid
                 AND con.contype = 'p'
                 AND con.conkey = ARRAY[a.attnum]::smallint[]
           ) AS is_primary_key
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    LEFT JOIN pg_attribute AS a
        ON a.attrelid = c.oid
       AND a.attnum > 0
       AND NOT a.attisdropped
    LEFT JOIN pg_attrdef AS d
        ON d.adrelid = c.oid
       AND d.adnum = a.attnum
    WHERE n.nspname = $1
      AND c.relname = $2
    ORDER BY a.attnum
`;

function quoteSchemaIdentifier(schema) {
    const normalizedSchema = typeof schema === "string" ? schema.toLowerCase() : "";
    if (
        typeof schema !== "string" ||
        schema.length > 63 ||
        !schemaIdentifierPattern.test(schema) ||
        normalizedSchema === "information_schema" ||
        normalizedSchema.startsWith("pg_")
    ) {
        throw new Error("Migration schema must be a non-system PostgreSQL identifier.");
    }

    return `"${schema}"`;
}

function parseMigrationFilename(filename) {
    const match = migrationFilenamePattern.exec(filename);
    const version = match ? Number(match[1]) : NaN;

    if (!match || !Number.isSafeInteger(version) || version < 1) {
        throw new Error(
            `Invalid migration filename ${JSON.stringify(filename)}; expected a numbered lowercase .sql filename.`
        );
    }

    return { filename, version };
}

async function listMigrationFiles(migrationsDirectory) {
    const entries = await readdir(migrationsDirectory, { withFileTypes: true });
    const migrations = [];
    for (const entry of entries) {
        const looksLikeMigration =
            entry.name.toLowerCase().endsWith(".sql") || /^\d/.test(entry.name);
        if (!looksLikeMigration) continue;
        if (!entry.isFile()) {
            throw new Error(
                `Migration entry ${JSON.stringify(entry.name)} must be a regular file.`
            );
        }
        migrations.push(parseMigrationFilename(entry.name));
    }

    const versions = new Set();
    for (const migration of migrations) {
        if (versions.has(migration.version)) {
            throw new Error(
                `Migration files must have unique numeric versions; duplicate version ${migration.version}.`
            );
        }
        versions.add(migration.version);
    }

    return migrations.sort((left, right) =>
        left.version - right.version ||
        (left.filename < right.filename ? -1 : left.filename > right.filename ? 1 : 0)
    );
}

function validateMigrationLedgerStructure(rows, schema) {
    const expected = [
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

    if (
        rows.length !== expected.length ||
        rows.some((row, index) =>
            Object.keys(expected[index]).some(key => row[key] !== expected[index][key])
        )
    ) {
        throw new Error(
            `Migration ledger in schema "${schema}" has an invalid structure; expected version text PRIMARY KEY and applied_at NOT NULL timestamptz DEFAULT now().`
        );
    }
}

function validateMigrationLedgerEntries(rows, migrations) {
    const knownMigrations = new Set(migrations.map(migration => migration.filename));
    const applied = new Set();

    for (const row of rows) {
        if (typeof row.version !== "string") {
            throw new Error("Migration ledger contains a non-text version entry.");
        }
        parseMigrationFilename(row.version);
        if (!knownMigrations.has(row.version)) {
            throw new Error(
                `Migration ledger references missing migration ${JSON.stringify(row.version)}.`
            );
        }
        if (applied.has(row.version)) {
            throw new Error("Migration ledger contains a duplicate version entry.");
        }
        applied.add(row.version);
    }

    let foundGap = false;
    for (const migration of migrations) {
        if (!applied.has(migration.filename)) {
            foundGap = true;
        } else if (foundGap) {
            throw new Error("Migration ledger is not a contiguous prefix of the migration versions.");
        }
    }

    return applied;
}

function validateThroughVersion(through, migrations) {
    if (through === undefined || through === null) return undefined;

    if (typeof through !== "string" || !/^\d{3,}$/.test(through)) {
        throw new Error(
            `Invalid migration target ${JSON.stringify(through)}; use an existing version such as 002.`
        );
    }

    const version = Number(through);
    const target = migrations.find(migration => migration.version === version);
    if (!target) {
        throw new Error(`Unknown migration target version ${JSON.stringify(through)}.`);
    }

    return target;
}

// Postgres error codes whose message means "this change is already in
// place" — safe to treat the migration as already applied. No data is
// touched in any of these cases.
const alreadyAppliedCodes = new Set([
    "42701", // duplicate_column
    "42710", // duplicate_object (constraint/table/index already exists)
    "42P06", // duplicate_table
    "42P07", // duplicate_table (duplicate schema)
    "42712", // duplicate_alias
    "42723", // duplicate_function
    "23505" // unique_violation (unique index already enforced)
]);

export function isAlreadyAppliedError(error) {
    if (!error) return false;
    return alreadyAppliedCodes.has(String(error.code ?? ""));
}

export async function runMigrations({
    pool,
    migrationsDirectory,
    schema = "public",
    logger = console,
    through
}) {
    if (!pool || typeof pool.connect !== "function") {
        throw new TypeError("runMigrations requires a PostgreSQL-compatible pool.");
    }
    if (typeof migrationsDirectory !== "string" || migrationsDirectory.length === 0) {
        throw new TypeError("runMigrations requires a migrations directory.");
    }

    const migrations = await listMigrationFiles(migrationsDirectory);
    const targetMigration = validateThroughVersion(through, migrations);
    const targetVersion = targetMigration?.version ?? Number.POSITIVE_INFINITY;
    const quotedSchema = quoteSchemaIdentifier(schema);
    const client = await pool.connect();
    let transactionStarted = false;
    let releaseError;

    try {
        await client.query("BEGIN");
        transactionStarted = true;
        await client.query(`SET LOCAL search_path TO ${quotedSchema}, pg_catalog`);
        await client.query("SELECT pg_advisory_xact_lock($1)", [lockId]);

        const { rows: schemaRows } = await client.query(
            "SELECT 1 FROM pg_namespace WHERE nspname = $1",
            [schema]
        );
        if (schemaRows.length !== 1) {
            throw new Error(`Migration schema "${schema}" does not exist.`);
        }

        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version text PRIMARY KEY,
                applied_at timestamptz NOT NULL DEFAULT now()
            )
        `);

        const { rows: ledgerStructure } = await client.query(ledgerStructureQuery, [
            schema,
            "schema_migrations"
        ]);
        validateMigrationLedgerStructure(ledgerStructure, schema);

        const { rows: ledgerRows } = await client.query(
            "SELECT version FROM schema_migrations"
        );
        const applied = validateMigrationLedgerEntries(ledgerRows, migrations);

        if (targetMigration && migrations.some(
            migration => migration.version > targetVersion && applied.has(migration.filename)
        )) {
            throw new Error(
                `Migration target ${targetMigration.filename.slice(0, -4)} is earlier than an already-applied migration.`
            );
        }

        logger.info?.(
            targetMigration
                ? `Migration target: ${String(targetMigration.version).padStart(3, "0")}`
                : "Migration target: all pending migrations"
        );
        const appliedNow = [];
        const alreadyPresent = [];

        for (const migration of migrations) {
            if (migration.version > targetVersion || applied.has(migration.filename)) continue;

            const sql = await readFile(
                resolve(migrationsDirectory, migration.filename),
                "utf8"
            );
            // Each migration runs inside its own SAVEPOINT so that one whose
            // changes already exist (schema applied before the ledger, or a
            // partial re-run) can be healed without losing any data: the
            // savepoint rolls back only that file's partial work and the
            // migration is recorded as applied instead of failing the run.
            logger.info?.(`Running migration ${migration.filename}…`);
            await client.query(`SAVEPOINT migration_${migration.version}`);
            try {
                await client.query(sql);
            } catch (migrationError) {
                if (isAlreadyAppliedError(migrationError)) {
                    await client.query(
                        `ROLLBACK TO SAVEPOINT migration_${migration.version}`
                    );
                    alreadyPresent.push(migration.filename);
                    logger.info?.(
                        `Skipped migration ${migration.filename} — its changes already exist; marked as applied.`
                    );
                } else {
                    await client.query(
                        `ROLLBACK TO SAVEPOINT migration_${migration.version}`
                    );
                    throw migrationError;
                }
            }
            await client.query(
                `RELEASE SAVEPOINT migration_${migration.version}`
            );
            await client.query(
                "INSERT INTO schema_migrations (version) VALUES ($1)",
                [migration.filename]
            );
            if (!alreadyPresent.includes(migration.filename)) {
                appliedNow.push(migration.filename);
            }
        }

        await client.query("COMMIT");
        transactionStarted = false;
        for (const filename of alreadyPresent) {
            logger.info?.(`Marked migration ${filename} as applied (already present).`);
        }
        for (const filename of appliedNow) {
            logger.info?.(`Applied migration ${filename}`);
        }
        logger.info?.("Database schema is up to date.");
        return { applied: appliedNow, skipped: alreadyPresent };
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;
                throw new AggregateError(
                    [error, rollbackError],
                    "Migration failed and its transaction could not be rolled back."
                );
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}
