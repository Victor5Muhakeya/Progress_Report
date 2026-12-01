import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

export const stage2DatabaseIdentity = Object.freeze({
    host: "127.0.0.1",
    port: 54329,
    database: "eagles_progress_report_test",
    schema: "eagles_stage2",
    bootstrapRole: "stage2_bootstrap",
    migrationRole: "eagles_migration_test",
    applicationRole: "eagles_app_test",
    provisioningRole: "eagles_provisioning_test"
});

export const provisioningDatabaseIdentity = Object.freeze({
    host: "127.0.0.1",
    port: 54329,
    database: "eagles_progress_report_provisioning_test",
    schema: "eagles_provisioning",
    migrationRole: "eagles_migration_test",
    provisioningRole: "eagles_provisioning_test"
});

const allowedTestRoles = new Set([
    stage2DatabaseIdentity.migrationRole,
    stage2DatabaseIdentity.applicationRole
]);
const runFile = promisify(execFile);

function getLocalDirectory(localDirectory) {
    if (localDirectory) return localDirectory;
    if (!process.env.LOCALAPPDATA) {
        throw new Error("Stage 2 local credentials require the Windows LOCALAPPDATA directory.");
    }

    return join(process.env.LOCALAPPDATA, "EaglesProgressReport", "stage2");
}

async function readLocalFile(path, description) {
    try {
        return await readFile(path, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new Error(`Stage 2 local ${description} file is missing.`);
        }
        throw new Error(`Stage 2 local ${description} file could not be read.`, {
            cause: error
        });
    }
}

export function assertLocalStage2Target(databaseUrl, {
    role,
    nodeEnv = process.env.NODE_ENV,
    integrationOptIn = process.env.STAGE2_POSTGRES_INTEGRATION
} = {}) {
    if (nodeEnv !== "test" || integrationOptIn !== "1") {
        throw new Error("Stage 2 PostgreSQL integration requires explicit test-mode opt-in.");
    }
    if (!allowedTestRoles.has(role)) {
        throw new Error("Stage 2 PostgreSQL integration role is not permitted.");
    }

    let url;
    try {
        url = new URL(databaseUrl);
    } catch {
        throw new Error("Stage 2 PostgreSQL target is not the approved local database.");
    }

    if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        url.hostname !== stage2DatabaseIdentity.host ||
        url.port !== String(stage2DatabaseIdentity.port) ||
        url.pathname !== `/${stage2DatabaseIdentity.database}` ||
        url.username !== role ||
        !url.password ||
        url.search ||
        url.hash
    ) {
        throw new Error("Stage 2 PostgreSQL target is not the approved local database.");
    }

    return {
        connectionString: url.toString(),
        ssl: false,
        max: 2,
        connectionTimeoutMillis: 5000,
        query_timeout: 10000,
        statement_timeout: 10000
    };
}

export async function loadLocalStage2Target(role, options = {}) {
    const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
    const integrationOptIn = options.integrationOptIn ?? process.env.STAGE2_POSTGRES_INTEGRATION;
    if (nodeEnv !== "test" || integrationOptIn !== "1") {
        throw new Error("Stage 2 PostgreSQL integration requires explicit test-mode opt-in.");
    }
    if (!allowedTestRoles.has(role)) {
        throw new Error("Stage 2 PostgreSQL integration role is not permitted.");
    }

    const localDirectory = getLocalDirectory(options.localDirectory);
    const [passwordContents, identityContents] = await Promise.all([
        readLocalFile(join(localDirectory, `${role}.password`), "role credential"),
        readLocalFile(join(localDirectory, "database-identity"), "database identity")
    ]);
    const password = passwordContents.replace(/\r?\n$/, "");
    const identityMarker = identityContents.replace(/\r?\n$/, "");

    if (!/^[A-Za-z0-9_-]{43}$/.test(password)) {
        throw new Error("Stage 2 local database credentials are missing or invalid.");
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(identityMarker)) {
        throw new Error("Stage 2 local database identity marker is missing or invalid.");
    }

    const databaseUrl = new URL(
        `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@` +
        `${stage2DatabaseIdentity.host}:${stage2DatabaseIdentity.port}/` +
        stage2DatabaseIdentity.database
    );

    return {
        poolConfig: assertLocalStage2Target(databaseUrl.toString(), {
            ...options,
            role,
            nodeEnv,
            integrationOptIn
        }),
        identityMarker,
        role
    };
}

export async function loadLocalProvisioningTarget(role, options = {}) {
    const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
    const integrationOptIn = options.integrationOptIn ?? process.env.STAGE2_POSTGRES_PROVISIONING_INTEGRATION;
    if (nodeEnv !== "test" || integrationOptIn !== "1") {
        throw new Error("Provisioning PostgreSQL integration requires explicit test-mode opt-in.");
    }
    if (![provisioningDatabaseIdentity.migrationRole, provisioningDatabaseIdentity.provisioningRole].includes(role)) {
        throw new Error("Provisioning PostgreSQL integration role is not permitted.");
    }

    const localDirectory = getLocalDirectory(options.localDirectory);
    const [passwordContents, identityContents] = await Promise.all([
        readLocalFile(join(localDirectory, `${role}.password`), "role credential"),
        readLocalFile(join(localDirectory, "provisioning-database-identity"), "provisioning database identity")
    ]);
    const password = passwordContents.replace(/\r?\n$/, "");
    const identityMarker = identityContents.replace(/\r?\n$/, "");
    if (!/^[A-Za-z0-9_-]{43}$/.test(password)) {
        throw new Error("Provisioning local database credentials are missing or invalid.");
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(identityMarker)) {
        throw new Error("Provisioning database identity marker is missing or invalid.");
    }

    const databaseUrl = new URL(
        `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@` +
        `${provisioningDatabaseIdentity.host}:${provisioningDatabaseIdentity.port}/` +
        provisioningDatabaseIdentity.database
    );
    const poolConfig = assertLocalProvisioningTarget(databaseUrl.toString(), {
        ...options,
        role,
        nodeEnv,
        integrationOptIn
    });
    return { poolConfig, identityMarker, role };
}

export function assertLocalProvisioningTarget(databaseUrl, {
    role,
    nodeEnv = process.env.NODE_ENV,
    integrationOptIn = process.env.STAGE2_POSTGRES_PROVISIONING_INTEGRATION
} = {}) {
    if (nodeEnv !== "test" || integrationOptIn !== "1") {
        throw new Error("Provisioning PostgreSQL integration requires explicit test-mode opt-in.");
    }
    if (![provisioningDatabaseIdentity.migrationRole, provisioningDatabaseIdentity.provisioningRole].includes(role)) {
        throw new Error("Provisioning PostgreSQL integration role is not permitted.");
    }

    let url;
    try {
        url = new URL(databaseUrl);
    } catch {
        throw new Error("Provisioning PostgreSQL target is not the approved local database.");
    }
    if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        url.hostname !== provisioningDatabaseIdentity.host ||
        url.port !== String(provisioningDatabaseIdentity.port) ||
        url.pathname !== `/${provisioningDatabaseIdentity.database}` ||
        url.username !== role ||
        !url.password ||
        url.search ||
        url.hash
    ) {
        throw new Error("Provisioning PostgreSQL target is not the approved local database.");
    }
    return {
        connectionString: url.toString(),
        ssl: false,
        max: 2,
        connectionTimeoutMillis: 5000,
        query_timeout: 10000,
        statement_timeout: 10000
    };
}

export async function assertStage2DockerPortBinding({
    composeFile,
    composeDirectory
}) {
    const { stdout } = await runFile(
        "docker",
        ["compose", "-f", composeFile, "port", "postgres", "5432"],
        { cwd: composeDirectory, windowsHide: true }
    );
    assertStage2DockerPortBindingOutput(stdout);
}

export function assertStage2DockerPortBindingOutput(output) {
    if (typeof output !== "string" || output.trim() !== `${stage2DatabaseIdentity.host}:${stage2DatabaseIdentity.port}`) {
        throw new Error("Stage 2 PostgreSQL Docker port is not bound exclusively to the approved loopback endpoint.");
    }
}

export async function verifyConnectedStage2Identity(client, {
    role,
    identityMarker
}) {
    const { rows } = await client.query(`
        SELECT current_database() AS database_name,
               current_user AS role_name,
               current_setting('server_version_num')::integer AS version_number,
               current_setting('port') AS server_port,
               identity_marker::text AS identity_marker
        FROM eagles_stage2.stage2_database_identity
        LIMIT 2
    `);
    const identity = rows.length === 1 ? rows[0] : undefined;

    if (
        !identity ||
        identity.database_name !== stage2DatabaseIdentity.database ||
        identity.role_name !== role ||
        !Number.isInteger(identity.version_number) ||
        identity.version_number < 170000 ||
        identity.version_number >= 180000 ||
        identity.server_port !== "5432" ||
        identity.identity_marker !== identityMarker
    ) {
        throw new Error("Connected PostgreSQL identity does not match the provisioned Stage 2 target.");
    }
}

export async function verifyConnectedProvisioningIdentity(client, {
    role,
    identityMarker
}) {
    const { rows } = await client.query(`
        SELECT current_database() AS database_name,
               current_user AS role_name,
               current_setting('server_version_num')::integer AS version_number,
               current_setting('port') AS server_port,
               identity_marker::text AS identity_marker,
               purpose
        FROM eagles_provisioning.provisioning_database_identity
        LIMIT 2
    `);
    const identity = rows.length === 1 ? rows[0] : undefined;
    if (
        !identity ||
        identity.database_name !== provisioningDatabaseIdentity.database ||
        identity.role_name !== role ||
        !Number.isInteger(identity.version_number) ||
        identity.version_number < 170000 ||
        identity.version_number >= 180000 ||
        identity.server_port !== "5432" ||
        identity.identity_marker !== identityMarker ||
        identity.purpose !== "administrator-provisioning-integration"
    ) {
        throw new Error("Connected PostgreSQL identity does not match the provisioning test target.");
    }
}
