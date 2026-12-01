import pg from "pg";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config, validateDatabaseUrl } from "./env.js";

const { Pool } = pg;
let pool;

function readCertificate(certificatePath) {
    if (!certificatePath) return undefined;

    try {
        return readFileSync(resolve(process.cwd(), certificatePath), "utf8");
    } catch (error) {
        throw new Error(`Unable to read DATABASE_SSL_CA_FILE: ${error.message}`);
    }
}

export function buildPoolConfig(databaseUrl, certificatePath = process.env.DATABASE_SSL_CA_FILE) {
    validateDatabaseUrl(databaseUrl);

    const certificate = readCertificate(certificatePath);

    return {
        connectionString: databaseUrl,
        ssl: certificate
            ? { ca: certificate, rejectUnauthorized: true }
            : { rejectUnauthorized: true },
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
        query_timeout: 10000,
        statement_timeout: 10000
    };
}

export function getPool() {
    if (!config.databaseUrl) {
        throw new Error("DATABASE_URL is not configured.");
    }

    if (!pool) {
        pool = new Pool(buildPoolConfig(config.databaseUrl));
    }

    return pool;
}

export async function closePool() {
    if (!pool) return;
    await pool.end();
    pool = undefined;
}
