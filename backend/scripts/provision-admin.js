import argon2 from "argon2";
import { fileURLToPath } from "node:url";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import pg from "pg";
import { buildPoolConfig } from "../src/config/database.js";
import { validateDatabaseUrl } from "../src/config/env.js";

const { Pool } = pg;
const provisioningLockKey = 74291863;
const schemaPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const argon2Options = {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32,
    saltLength: 16
};
const expectedMigrationCheckpoint = [
    "001_initial_schema.sql",
    "002_integrity_and_auth_foundation.sql"
];

const migrationLedgerStructureQuery = `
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
    ORDER BY a.attnum`;

const expectedMigrationLedgerStructure = [
    ["r", "version", "text", true, null, true],
    ["r", "applied_at", "timestamp with time zone", true, "now()", false]
];

function quoteSchemaIdentifier(schema) {
    if (typeof schema !== "string" || schema.length > 63 || !schemaPattern.test(schema) || schema.toLowerCase().startsWith("pg_")) {
        throw new Error("Provisioning schema is invalid.");
    }
    return `"${schema}"`;
}

export class UncertainCommitError extends Error {
    constructor(cause) {
        super("Administrator provisioning commit outcome is uncertain.", { cause });
        this.name = "UncertainCommitError";
        this.code = "PROVISIONING_COMMIT_UNCERTAIN";
    }
}

export function normalizeAdminEmail(value) {
    if (typeof value !== "string") throw new Error("Administrator email is required.");

    const normalized = value.trim().toLowerCase();
    if (normalized.length > 320 || !emailPattern.test(normalized)) {
        throw new Error("Administrator email is invalid.");
    }

    return normalized;
}

export function validateAdminPassword(password, confirmation) {
    if (typeof password !== "string" || typeof confirmation !== "string") {
        throw new Error("Administrator password is required.");
    }
    if (password !== confirmation) throw new Error("Administrator passwords do not match.");
    if (password.length < 12) {
        throw new Error("Administrator password must contain at least 12 characters.");
    }
    if (password.length > 1024) {
        throw new Error("Administrator password is too long.");
    }
}

export async function hashAdminPassword(password) {
    return argon2.hash(password, argon2Options);
}

export function parseProvisioningArguments(args = []) {
    if (args.length === 0) return { mode: "provision" };

    if (args.length === 3 && args[0] === "--status" && args[1] === "--email") {
        return { mode: "status", email: normalizeAdminEmail(args[2]) };
    }

    throw new Error(
        "Usage: npm run db:provision-admin [-- --status --email administrator@example.com]"
    );
}

export function loadProvisioningConfig(environment = process.env) {
    const databaseUrl = environment.ADMIN_PROVISIONING_DATABASE_URL;
    const expectedDatabase = environment.ADMIN_PROVISIONING_DATABASE_NAME;
    const schema = environment.ADMIN_PROVISIONING_SCHEMA;

    if (!databaseUrl) {
        throw new Error("ADMIN_PROVISIONING_DATABASE_URL is required.");
    }
    if (!expectedDatabase || !/^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$/.test(expectedDatabase)) {
        throw new Error("ADMIN_PROVISIONING_DATABASE_NAME is required and invalid.");
    }
    if (!schema || schema.length > 63 || !schemaPattern.test(schema) || schema.toLowerCase().startsWith("pg_")) {
        throw new Error("ADMIN_PROVISIONING_SCHEMA is required and invalid.");
    }

    validateDatabaseUrl(databaseUrl);

    return {
        databaseUrl,
        expectedDatabase,
        schema,
        certificatePath: environment.ADMIN_PROVISIONING_DATABASE_SSL_CA_FILE
    };
}

export function createProvisioningPool(target) {
    return new Pool(buildPoolConfig(target.databaseUrl, target.certificatePath));
}

async function verifyUsersSchema(client, target) {
    const targetResult = await client.query(
        "SELECT current_database() AS database_name, current_schema() AS schema_name"
    );
    const connectedTarget = targetResult.rows[0];
    if (
        !connectedTarget ||
        connectedTarget.database_name !== target.expectedDatabase ||
        connectedTarget.schema_name !== target.schema
    ) {
        throw new Error("Provisioning database target could not be verified.");
    }

    const idColumn = await client.query(
        `SELECT column_default, is_nullable, data_type
         FROM information_schema.columns
         WHERE table_schema = $1
           AND table_name = 'users'
           AND column_name = 'id'`,
        [target.schema]
    );
    const id = idColumn.rows[0];
    if (
        !id ||
        id.is_nullable !== "NO" ||
        id.data_type !== "uuid" ||
        !/^gen_random_uuid\(\)$/i.test((id.column_default ?? "").trim())
    ) {
        throw new Error("The users.id UUID default could not be verified.");
    }

    const indexes = await client.query(
        `SELECT indexname, indexdef
         FROM pg_indexes
         WHERE schemaname = $1
           AND tablename = 'users'
           AND indexname IN ('users_email_lower_uq', 'users_at_most_one_admin_uq')`,
        [target.schema]
    );
    const definitions = new Map(indexes.rows.map(row => [row.indexname, row.indexdef]));
    const emailIndex = definitions.get("users_email_lower_uq") ?? "";
    const adminIndex = definitions.get("users_at_most_one_admin_uq") ?? "";
    if (
        !/UNIQUE INDEX/i.test(emailIndex) ||
        !/lower\(email\)/i.test(emailIndex) ||
        !/UNIQUE INDEX/i.test(adminIndex) ||
        !/\(role\)/i.test(adminIndex) ||
        !/admin/i.test(adminIndex)
    ) {
        throw new Error("The users uniqueness indexes could not be verified.");
    }
}

export async function verifyProvisioningTarget(client, target, { transaction = false } = {}) {
    const quotedSchema = quoteSchemaIdentifier(target.schema);
    await client.query(
        `SET ${transaction ? "LOCAL " : ""}search_path TO ${quotedSchema}, pg_catalog`
    );
    await verifyUsersSchema(client, target);
}

export async function verifyMigrationPrerequisites(client, target) {
    const structure = await client.query(migrationLedgerStructureQuery, [
        target.schema,
        "schema_migrations"
    ]);
    const actual = structure.rows.map(row => [
        row.relation_kind,
        row.column_name,
        row.data_type,
        row.is_not_null,
        row.default_expression,
        row.is_primary_key
    ]);
    if (
        actual.length !== expectedMigrationLedgerStructure.length ||
        actual.some((row, index) => row.some((value, column) =>
            value !== expectedMigrationLedgerStructure[index][column]
        ))
    ) {
        throw new Error("The migration ledger is missing or has an invalid structure.");
    }

    const records = await client.query(
        "SELECT version FROM schema_migrations ORDER BY version"
    );
    if (records.rows.length !== expectedMigrationCheckpoint.length) {
        throw new Error("The migration ledger is not at the exact administrator-provisioning checkpoint.");
    }

    const versions = records.rows.map(row => row.version);
    if (
        versions.some(version => typeof version !== "string") ||
        versions.some((version, index) => version !== expectedMigrationCheckpoint[index])
    ) {
        throw new Error("The migration ledger is not at the exact administrator-provisioning checkpoint.");
    }
}

export function readSecret(prompt, { input = defaultInput, output = defaultOutput } = {}) {
    if (!input.isTTY || typeof input.setRawMode !== "function") {
        return Promise.reject(new Error("A concealed interactive password prompt is required."));
    }

    return new Promise((resolve, reject) => {
        let value = "";
        let finished = false;
        const originalRawMode = input.isRaw === true;

        const cleanup = () => {
            if (finished) return;
            finished = true;
            input.removeListener("data", onData);
            input.removeListener("end", onEnd);
            input.removeListener("error", onError);
            try {
                input.setRawMode(originalRawMode);
            } finally {
                input.pause();
                output.write("\n");
            }
        };
        const fail = error => {
            try {
                cleanup();
            } finally {
                reject(error);
            }
        };
        const onData = chunk => {
            const text = String(chunk);
            for (const character of text) {
                if (character === "\u0003") return fail(new Error("Password entry cancelled."));
                if (character === "\r" || character === "\n") {
                    cleanup();
                    return resolve(value);
                }
                if (character === "\b" || character === "\u007f") {
                    value = value.slice(0, -1);
                } else {
                    value += character;
                }
            }
        };
        const onEnd = () => fail(new Error("Password input ended unexpectedly."));
        const onError = error => fail(error instanceof Error ? error : new Error("Password input failed."));

        try {
            output.write(prompt);
            input.setRawMode(true);
            input.resume();
            input.on("data", onData);
            input.on("end", onEnd);
            input.on("error", onError);
        } catch (error) {
            fail(error);
        }
    });
}

export async function provisionAdmin({ pool, target, email, password, confirmation }) {
    const normalizedEmail = normalizeAdminEmail(email);
    validateAdminPassword(password, confirmation);
    const passwordHash = await hashAdminPassword(password);
    const client = await pool.connect();
    let transactionStarted = false;
    let commitAttempted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;
        await verifyProvisioningTarget(client, target, { transaction: true });
        await client.query("SELECT pg_advisory_xact_lock($1)", [provisioningLockKey]);
        await verifyMigrationPrerequisites(client, target);

        const existingAdmin = await client.query(
            "SELECT count(*)::integer AS count FROM users WHERE role = 'admin'"
        );
        if (existingAdmin.rows[0]?.count !== 0) {
            throw new Error("An administrator already exists; provisioning refused.");
        }

        const duplicateEmail = await client.query(
            "SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1",
            [normalizedEmail]
        );
        if (duplicateEmail.rowCount !== 0) {
            throw new Error("That email address is already in use.");
        }

        const provisioningFunction = `${quoteSchemaIdentifier(target.schema)}.create_first_administrator`;
        const inserted = await client.query(
            `SELECT ${provisioningFunction}($1, $2) AS id`,
            [normalizedEmail, passwordHash]
        );

        commitAttempted = true;
        await client.query("COMMIT");
        transactionStarted = false;
        return { id: inserted.rows[0]?.id };
    } catch (error) {
        if (commitAttempted) throw new UncertainCommitError(error);
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                throw new AggregateError([error, rollbackError], "Provisioning rollback failed.");
            }
        }
        throw error;
    } finally {
        client.release();
    }
}

export async function checkAdminStatus({ pool, target, email }) {
    const normalizedEmail = normalizeAdminEmail(email);
    const client = await pool.connect();
    try {
        await verifyProvisioningTarget(client, target);
        // Diagnostic only: this is intentionally not locked and may change concurrently.
        await verifyMigrationPrerequisites(client, target);
        const administratorCount = await client.query(
            "SELECT count(*)::integer AS count FROM users WHERE role = 'admin'"
        );
        const result = await client.query(
            "SELECT role, is_active FROM users WHERE lower(email) = $1",
            [normalizedEmail]
        );
        const account = result.rows[0];
        const count = administratorCount.rows[0]?.count ?? 0;
        return {
            administratorCount: count,
            outcome: count === 0
                ? "none"
                : count > 1
                    ? "multiple"
                    : account?.role === "admin"
                        ? "matching-admin"
                        : account
                            ? "non-admin-email"
                            : "different-admin-email",
            exists: account?.role === "admin",
            active: account?.role === "admin" && account.is_active === true
        };
    } finally {
        client.release();
    }
}

async function preflight(pool, target) {
    const client = await pool.connect();
    try {
        await verifyProvisioningTarget(client, target);
        await verifyMigrationPrerequisites(client, target);
    } finally {
        client.release();
    }
}

export async function main(args = process.argv.slice(2), dependencies = {}) {
    const options = parseProvisioningArguments(args);
    const target = loadProvisioningConfig(dependencies.environment ?? process.env);
    const pool = dependencies.pool ?? createProvisioningPool(target);
    const input = dependencies.input ?? defaultInput;
    const output = dependencies.output ?? defaultOutput;

    try {
        await preflight(pool, target);

        if (options.mode === "status") {
            const status = await checkAdminStatus({ pool, target, email: options.email });
            const message = {
                none: "No administrator account exists.\n",
                multiple: "Multiple administrator accounts exist; manual review is required.\n",
                "matching-admin": status.active
                    ? "Exactly one active administrator matches the requested email.\n"
                    : "Exactly one inactive administrator matches the requested email.\n",
                "different-admin-email": "Exactly one administrator exists with a different email.\n",
                "non-admin-email": "The requested email belongs to a non-administrator account.\n"
            }[status.outcome];
            output.write(message);
            return;
        }

        const emailReader = dependencies.readLine ?? (async prompt => {
            const line = await import("node:readline/promises");
            const reader = line.createInterface({ input, output });
            try {
                return await reader.question(prompt);
            } finally {
                reader.close();
            }
        });
        const email = normalizeAdminEmail(await emailReader("Administrator email: "));
        const password = await readSecret("Password: ", { input, output });
        const confirmation = await readSecret("Confirm password: ", { input, output });
        const result = await provisionAdmin({ pool, target, email, password, confirmation });
        output.write("Administrator provisioned successfully.\n");
    } catch (error) {
        if (error instanceof UncertainCommitError) {
            output.write("Provisioning outcome is uncertain; do not retry automatically. Use --status to verify.\n");
        } else {
            output.write("Administrator provisioning failed.\n");
        }
        process.exitCode = 1;
    } finally {
        if (!dependencies.pool) await pool.end();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
