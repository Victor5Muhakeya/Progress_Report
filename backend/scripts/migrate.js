import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPool, closePool } from "../src/config/database.js";
import { runMigrations } from "../src/db/migration-runner.js";

const migrationsDirectory = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));

export function parseMigrationArguments(args = []) {
    if (args.length === 0) return {};
    if (args.length === 1 && args[0] === "--check") return { check: true };
    if (args.length !== 2 || args[0] !== "--through") {
        throw new Error("Usage: npm run db:migrate -- [--through NNN | --check]");
    }
    if (typeof args[1] !== "string" || !/^\d{3,}$/.test(args[1])) {
        throw new Error("Invalid --through value; use a migration version such as 002.");
    }
    return { through: args[1] };
}

// Dry-run: reports which migrations the ledger considers pending WITHOUT
// executing any SQL against the schema. Read-only and safe on production.
async function checkMode() {
    const pool = getPool();
    try {
        const { rows } = await pool.query(
            "SELECT version FROM schema_migrations ORDER BY version"
        );
        const applied = new Set(rows.map(row => row.version));
        const files = (await readdir(migrationsDirectory))
            .filter(name => /^\d.*\.sql$/i.test(name))
            .sort();
        const pending = files.filter(name => !applied.has(name));
        console.log(`Ledger entries applied: ${rows.length}`);
        console.log(`Migration files on disk: ${files.length}`);
        if (pending.length === 0) {
            console.log("No pending migrations. Database schema is up to date.");
            return;
        }
        console.log(`Pending migrations (${pending.length}):`);
        for (const name of pending) {
            const sql = await readFile(resolve(migrationsDirectory, name), "utf8");
            const summary = sql
                .replace(/--[^\n]*/g, "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 90);
            console.log(`  - ${name}: ${summary}…`);
        }
        console.log(
            "Dry-run only — nothing was executed. Run `npm run db:migrate` to apply."
        );
    } finally {
        await closePool();
    }
}

export async function main(args = process.argv.slice(2)) {
    try {
        const options = parseMigrationArguments(args);
        if (options.check) {
            await checkMode();
            return;
        }
        const result = await runMigrations({
            pool: getPool(),
            migrationsDirectory,
            ...options
        });
        const skipped = Array.isArray(result?.skipped)
            ? result.skipped
            : [];
        if (skipped.length) {
            console.log(
                `${skipped.length} migration(s) were already present and marked as applied.`
            );
        }
    } catch (error) {
        console.error("Database migration failed.", error.message);
        process.exitCode = 1;
    } finally {
        await closePool();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
