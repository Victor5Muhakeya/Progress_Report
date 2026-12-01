import { fileURLToPath } from "node:url";
import { getPool, closePool } from "../src/config/database.js";
import { runMigrations } from "../src/db/migration-runner.js";

const migrationsDirectory = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));

export function parseMigrationArguments(args = []) {
    if (args.length === 0) return {};
    if (args.length !== 2 || args[0] !== "--through") {
        throw new Error("Usage: npm run db:migrate -- [--through NNN]");
    }
    if (typeof args[1] !== "string" || !/^\d{3,}$/.test(args[1])) {
        throw new Error("Invalid --through value; use a migration version such as 002.");
    }
    return { through: args[1] };
}

export async function main(args = process.argv.slice(2)) {
    try {
        const options = parseMigrationArguments(args);
        await runMigrations({
            pool: getPool(),
            migrationsDirectory,
            ...options
        });
    } catch (error) {
        console.error("Database migration failed.", error.message);
        process.exitCode = 1;
    } finally {
        await closePool();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
