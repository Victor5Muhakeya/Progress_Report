import pg from "pg";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildPoolConfig } from "../src/config/database.js";
import {
    buildProvisioningFunctionPrivilegeSql,
    buildProvisioningFunctionSql,
    quoteIdentifier
} from "../src/db/provisioning-function.js";

export const provisioningFunctionTarget = Object.freeze({
    host: "127.0.0.1",
    port: 54329,
    database: "eagles_progress_report_provisioning_test",
    schema: "eagles_provisioning",
    ownerRole: "eagles_migration_test",
    provisioningRole: "eagles_provisioning_test",
    postgresMajor: 17,
    purpose: "administrator-provisioning-integration"
});

const fixedTargetVariables = Object.freeze({
    ADMIN_PROVISIONING_FUNCTION_DATABASE_NAME: provisioningFunctionTarget.database,
    ADMIN_PROVISIONING_FUNCTION_SCHEMA: provisioningFunctionTarget.schema,
    ADMIN_PROVISIONING_FUNCTION_OWNER: provisioningFunctionTarget.ownerRole,
    ADMIN_PROVISIONING_FUNCTION_ROLE: provisioningFunctionTarget.provisioningRole
});

const productionSchema = "public";
const expectedLedger = Object.freeze([
    "001_initial_schema.sql",
    "002_integrity_and_auth_foundation.sql"
]);
const expectedLedgerStructure = Object.freeze([
    { relation_kind: "r", column_name: "version", data_type: "text", is_not_null: true, default_expression: null, is_primary_key: true },
    { relation_kind: "r", column_name: "applied_at", data_type: "timestamp with time zone", is_not_null: true, default_expression: "now()", is_primary_key: false }
]);

function readIdentityMarker(environment = process.env) {
    if (!environment.LOCALAPPDATA) {
        throw new Error("LOCALAPPDATA is required for the dedicated provisioning target.");
    }
    const directory = resolve(join(environment.LOCALAPPDATA, "EaglesProgressReport", "stage2"));
    const workspace = resolve(process.cwd());
    if (directory === workspace || directory.startsWith(`${workspace}\\`)) {
        throw new Error("The provisioning identity directory must remain outside the project workspace.");
    }
    const marker = readFileSync(join(directory, "provisioning-database-identity"), "utf8").trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(marker)) {
        throw new Error("The dedicated provisioning identity marker is invalid.");
    }
    return marker;
}

export function loadInstallerTarget(environment = process.env, identityMarker = readIdentityMarker(environment)) {
    for (const [name, expected] of Object.entries(fixedTargetVariables)) {
        if (environment[name] !== undefined && environment[name] !== expected) {
            throw new Error("The installer target does not match the fixed local provisioning policy.");
        }
    }
    if (!environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_URL) {
        throw new Error("ADMIN_PROVISIONING_FUNCTION_DATABASE_URL is required.");
    }
    const url = new URL(environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_URL);
    if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        url.hostname !== provisioningFunctionTarget.host ||
        url.port !== String(provisioningFunctionTarget.port) ||
        url.pathname !== `/${provisioningFunctionTarget.database}` ||
        url.username !== provisioningFunctionTarget.ownerRole ||
        !url.password || url.search || url.hash
    ) {
        throw new Error("The installer target is not the approved local provisioning database.");
    }
    return {
        connectionString: url.toString(),
        ...provisioningFunctionTarget,
        identityMarker
    };
}

async function verifyDatabaseIdentity(client, target) {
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
        identity.database_name !== target.database ||
        identity.role_name !== target.ownerRole ||
        identity.server_port !== "5432" ||
        identity.version_number < target.postgresMajor * 10000 ||
        identity.version_number >= (target.postgresMajor + 1) * 10000 ||
        identity.identity_marker !== target.identityMarker ||
        identity.purpose !== target.purpose
    ) {
        throw new Error("Connected database identity does not match the fixed provisioning target.");
    }
}

async function verifyMigrationCheckpoint(client, schema) {
    const structure = await client.query(`
        SELECT c.relkind AS relation_kind,
               a.attname AS column_name,
               format_type(a.atttypid, a.atttypmod) AS data_type,
               a.attnotnull AS is_not_null,
               pg_get_expr(d.adbin, d.adrelid) AS default_expression,
               EXISTS (
                   SELECT 1 FROM pg_constraint AS con
                   WHERE con.conrelid = c.oid AND con.contype = 'p'
                     AND con.conkey = ARRAY[a.attnum]::smallint[]
               ) AS is_primary_key
        FROM pg_class AS c
        JOIN pg_namespace AS n ON n.oid = c.relnamespace
        LEFT JOIN pg_attribute AS a
          ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relname = 'schema_migrations'
        ORDER BY a.attnum
    `, [schema]);
    if (
        structure.rows.length !== expectedLedgerStructure.length ||
        structure.rows.some((row, index) => Object.entries(expectedLedgerStructure[index]).some(([key, value]) => row[key] !== value))
    ) {
        throw new Error("The migration ledger is missing or malformed.");
    }
    const { rows } = await client.query(
        `SELECT version FROM ${quoteIdentifier(schema)}.schema_migrations ORDER BY version`
    );
    if (rows.length !== expectedLedger.length || rows.some((row, index) => row.version !== expectedLedger[index])) {
        throw new Error("The migration ledger is not at the exact 001/002 checkpoint.");
    }
}

export function parseInstallerArguments(args = []) {
    if (args.length === 0) return { mode: "local" };
    if (
        args.length === 3 &&
        args[0] === "--production" &&
        args[1] === "--confirm-target" &&
        args[2].length > 0
    ) {
        return { mode: "production", confirmedTarget: args[2] };
    }
    throw new Error(
        "Usage: npm run db:install-provisioning-function -- --production --confirm-target <host>/<database>/<schema>"
    );
}

export function loadProductionInstallerTarget(environment = process.env, confirmedTarget) {
    const connectionString = environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_URL;
    const expectedHost = environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_HOST;
    const expectedDatabase = environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_NAME;
    const schema = environment.ADMIN_PROVISIONING_FUNCTION_SCHEMA;
    const ownerRole = environment.ADMIN_PROVISIONING_FUNCTION_OWNER;
    const provisioningRole = environment.ADMIN_PROVISIONING_FUNCTION_ROLE;

    if (!connectionString || !expectedHost || !expectedDatabase || !schema || !ownerRole || !provisioningRole) {
        throw new Error("Production provisioning target configuration is incomplete.");
    }
    if (
        !/^[a-zA-Z0-9.-]+$/.test(expectedHost) ||
        !/^(?:[a-z0-9-]+\.)+supabase\.(?:co|com)$/i.test(expectedHost) ||
        !/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/.test(expectedDatabase) ||
        schema !== productionSchema ||
        !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(ownerRole) ||
        !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(provisioningRole) ||
        ownerRole === provisioningRole
    ) {
        throw new Error("Production provisioning target configuration is invalid.");
    }

    let url;
    try {
        url = new URL(connectionString);
    } catch {
        throw new Error("Production provisioning database URL is invalid.");
    }
    let username;
    try {
        username = decodeURIComponent(url.username);
    } catch {
        throw new Error("Production provisioning database URL is invalid.");
    }
    const directUsername = username === ownerRole;
    const poolerUsername = url.hostname.endsWith(".pooler.supabase.com") &&
        username.startsWith(`${ownerRole}.`) &&
        /^[A-Za-z_][A-Za-z0-9_-]*\.[A-Za-z0-9_-]+$/.test(username);
    if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        url.hostname !== expectedHost.toLowerCase() ||
        !/^(?:[a-z0-9-]+\.)+supabase\.(?:co|com)$/i.test(url.hostname) ||
        !["", "5432", "6543"].includes(url.port) ||
        url.pathname !== `/${expectedDatabase}` ||
        (!directUsername && !poolerUsername) ||
        !url.password ||
        url.search ||
        url.hash
    ) {
        throw new Error("Production provisioning database URL does not match the confirmed Supabase target.");
    }

    const expectedConfirmation = `${expectedHost.toLowerCase()}/${expectedDatabase}/${schema}`;
    if (confirmedTarget !== expectedConfirmation) {
        throw new Error("Explicit production target confirmation does not match the configured target.");
    }

    return {
        mode: "production",
        connectionString,
        host: expectedHost.toLowerCase(),
        database: expectedDatabase,
        schema,
        ownerRole,
        provisioningRole,
        certificatePath: environment.ADMIN_PROVISIONING_FUNCTION_DATABASE_SSL_CA_FILE || ""
    };
}

async function verifyProductionTarget(client, target) {
    const { rows } = await client.query(`
        SELECT current_database() AS database_name,
               current_user AS role_name,
               current_setting('server_version_num')::integer AS server_version,
               EXISTS (
                   SELECT 1 FROM pg_namespace WHERE nspname = $1
               ) AS schema_exists
    `, [target.schema]);
    const identity = rows[0];
    if (
        !identity ||
        identity.database_name !== target.database ||
        identity.role_name !== target.ownerRole ||
        identity.schema_exists !== true ||
        identity.server_version < 120000
    ) {
        throw new Error("Connected database identity does not match the confirmed production target.");
    }
    await client.query(`SET LOCAL search_path TO pg_catalog, ${quoteIdentifier(target.schema)}`);
}

function assertVerifiedTls(client) {
    const stream = client.connection?.stream;
    if (!stream?.encrypted || stream.authorized !== true || !stream.getProtocol?.()) {
        throw new Error("Production database TLS verification failed.");
    }
}

async function verifyProductionRolesAndPrivileges(client, target) {
    const roles = await client.query(`
        SELECT roles.rolname,
               roles.rolsuper,
               roles.rolcreatedb,
               roles.rolcreaterole,
               roles.rolreplication,
               roles.rolbypassrls,
               pg_has_role($3, $2, 'MEMBER') AS provisioner_member_of_owner,
               EXISTS (
                   SELECT 1
                   FROM pg_roles AS elevated
                   WHERE elevated.oid <> roles.oid
                     AND (
                         elevated.rolsuper OR elevated.rolcreatedb OR
                         elevated.rolcreaterole OR elevated.rolreplication OR
                         elevated.rolbypassrls
                     )
                     AND pg_has_role(roles.rolname, elevated.rolname, 'MEMBER')
               ) AS member_of_elevated_role
        FROM pg_roles AS roles
        WHERE roles.rolname = ANY($1::text[])
    `, [[target.ownerRole, target.provisioningRole], target.ownerRole, target.provisioningRole]);
    const roleByName = new Map(roles.rows.map(row => [row.rolname, row]));
    const owner = roleByName.get(target.ownerRole);
    const provisioner = roleByName.get(target.provisioningRole);
    if (
        !owner ||
        !provisioner ||
        owner.rolsuper ||
        owner.rolcreatedb ||
        owner.rolcreaterole ||
        owner.rolreplication ||
        owner.rolbypassrls ||
        owner.member_of_elevated_role ||
        provisioner.rolsuper ||
        provisioner.rolcreatedb ||
        provisioner.rolcreaterole ||
        provisioner.rolreplication ||
        provisioner.rolbypassrls ||
        provisioner.member_of_elevated_role ||
        provisioner.provisioner_member_of_owner
    ) {
        throw new Error("Production provisioning roles are missing or over-privileged.");
    }

    const usersTable = `${quoteIdentifier(target.schema)}."users"`;
    const ledgerTable = `${quoteIdentifier(target.schema)}."schema_migrations"`;
    const { rows } = await client.query(`
        SELECT has_schema_privilege($1, $2, 'CREATE') AS owner_can_create,
               has_schema_privilege($1, $2, 'USAGE') AS owner_can_use_schema,
               has_column_privilege($1, $3, 'email', 'INSERT') AS owner_can_insert_email,
               has_column_privilege($1, $3, 'role', 'INSERT') AS owner_can_insert_role,
               has_column_privilege($1, $3, 'is_active', 'INSERT') AS owner_can_insert_active,
               has_column_privilege($1, $3, 'password_hash', 'INSERT') AS owner_can_insert_password,
               has_table_privilege($1, $3, 'INSERT') AS owner_has_table_insert,
               has_column_privilege($1, $3, 'role', 'SELECT') AS owner_can_read_role,
               has_column_privilege($1, $5, 'version', 'SELECT') AS owner_can_read_ledger,
               has_table_privilege($1, $3, 'UPDATE')
                 OR has_any_column_privilege($1, $3, 'UPDATE') AS owner_can_update,
               has_table_privilege($1, $3, 'DELETE')
                 OR has_any_column_privilege($1, $3, 'DELETE') AS owner_can_delete,
               has_table_privilege($1, $3, 'TRUNCATE') AS owner_can_truncate,
               has_schema_privilege($4, $2, 'USAGE') AS provisioner_can_use_schema,
               has_schema_privilege($4, $2, 'CREATE') AS provisioner_can_create,
               has_column_privilege($4, $3, 'email', 'SELECT') AS provisioner_can_read_email,
               has_column_privilege($4, $3, 'role', 'SELECT') AS provisioner_can_read_role,
               has_column_privilege($4, $3, 'is_active', 'SELECT') AS provisioner_can_read_active,
               has_column_privilege($4, $5, 'version', 'SELECT') AS provisioner_can_read_ledger,
               has_table_privilege($4, $3, 'INSERT')
                 OR has_any_column_privilege($4, $3, 'INSERT') AS provisioner_can_insert,
               has_table_privilege($4, $3, 'UPDATE')
                 OR has_any_column_privilege($4, $3, 'UPDATE') AS provisioner_can_update,
               has_table_privilege($4, $3, 'DELETE')
                 OR has_any_column_privilege($4, $3, 'DELETE') AS provisioner_can_delete,
               has_table_privilege($4, $3, 'TRUNCATE') AS provisioner_can_truncate
    `, [target.ownerRole, target.schema, usersTable, target.provisioningRole, ledgerTable]);
    const privileges = rows[0];
    if (
        !privileges ||
        !privileges.owner_can_create ||
        !privileges.owner_can_use_schema ||
        !privileges.owner_can_insert_email ||
        !privileges.owner_can_insert_role ||
        !privileges.owner_can_insert_active ||
        !privileges.owner_can_insert_password ||
        privileges.owner_has_table_insert ||
        !privileges.owner_can_read_role ||
        !privileges.owner_can_read_ledger ||
        privileges.owner_can_update ||
        privileges.owner_can_delete ||
        privileges.owner_can_truncate ||
        !privileges.provisioner_can_use_schema ||
        privileges.provisioner_can_create ||
        !privileges.provisioner_can_read_email ||
        !privileges.provisioner_can_read_role ||
        !privileges.provisioner_can_read_active ||
        !privileges.provisioner_can_read_ledger ||
        privileges.provisioner_can_insert ||
        privileges.provisioner_can_update ||
        privileges.provisioner_can_delete ||
        privileges.provisioner_can_truncate
    ) {
        throw new Error("Production provisioning roles do not meet the required least-privilege policy.");
    }
}

async function verifyProductionUsersSchema(client, target) {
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
        !/^gen_random_uuid\(\)$/i.test((id.column_default || "").trim())
    ) {
        throw new Error("Production users schema does not match the provisioning prerequisites.");
    }

    const indexes = await client.query(`
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = $1
          AND tablename = 'users'
          AND indexname IN ('users_email_lower_uq', 'users_at_most_one_admin_uq')
    `, [target.schema]);
    const definitions = new Map(indexes.rows.map(row => [row.indexname, row.indexdef]));
    const emailIndex = definitions.get("users_email_lower_uq") || "";
    const adminIndex = definitions.get("users_at_most_one_admin_uq") || "";
    if (
        !/UNIQUE INDEX/i.test(emailIndex) ||
        !/lower\(email\)/i.test(emailIndex) ||
        !/UNIQUE INDEX/i.test(adminIndex) ||
        !/\(role\)/i.test(adminIndex) ||
        !/admin/i.test(adminIndex)
    ) {
        throw new Error("Production users schema does not match the provisioning prerequisites.");
    }

    const administrators = await client.query(
        "SELECT count(*)::integer AS count FROM users WHERE role = 'admin'"
    );
    if (administrators.rows[0]?.count !== 0) {
        throw new Error("An administrator already exists; provisioning function installation refused.");
    }
}

async function verifyProductionFunctionIsAbsent(client, target) {
    const result = await client.query(`
        SELECT EXISTS (
            SELECT 1
            FROM pg_proc AS p
            JOIN pg_namespace AS n ON n.oid = p.pronamespace
            WHERE n.nspname = $1
              AND p.proname = 'create_first_administrator'
        ) AS function_exists
    `, [target.schema]);
    if (result.rows[0]?.function_exists !== false) {
        throw new Error("A provisioning function already exists; refusing to replace it.");
    }
}

async function verifyProvisionerHasNoUnrelatedPrivilegedFunctions(client, target) {
    const result = await client.query(`
        SELECT n.nspname AS schema_name,
               p.proname AS function_name
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE p.prosecdef
          AND has_schema_privilege($1, n.oid, 'USAGE')
          AND has_function_privilege($1, p.oid, 'EXECUTE')
        LIMIT 1
    `, [target.provisioningRole]);
    if (result.rows.length > 0) {
        throw new Error(
            "The provisioning role can execute an unrelated SECURITY DEFINER function."
        );
    }
}

async function installProductionProvisioningFunction({
    target,
    Pool = pg.Pool
}) {
    const pool = new Pool(buildPoolConfig(target.connectionString, target.certificatePath));
    let client;
    let transactionStarted = false;
    let commitAttempted = false;
    try {
        client = await pool.connect();
        assertVerifiedTls(client);
        await client.query("BEGIN");
        transactionStarted = true;
        await client.query("SELECT pg_advisory_xact_lock($1)", [74291863]);
        await verifyProductionTarget(client, target);
        await verifyProductionRolesAndPrivileges(client, target);
        await verifyMigrationCheckpoint(client, target.schema);
        await verifyProductionUsersSchema(client, target);
        await verifyProductionFunctionIsAbsent(client, target);
        await verifyProvisionerHasNoUnrelatedPrivilegedFunctions(client, target);
        const replaceFunctionSql = buildProvisioningFunctionSql(target.schema);
        const createFunctionSql = replaceFunctionSql.replace(
            /^(\s*)CREATE OR REPLACE FUNCTION /,
            "$1CREATE FUNCTION "
        );
        if (createFunctionSql === replaceFunctionSql) {
            throw new Error("Provisioning function definition has an unexpected form.");
        }
        await client.query(createFunctionSql);
        await client.query(buildProvisioningFunctionPrivilegeSql(
            target.schema,
            target.ownerRole,
            target.provisioningRole
        ));
        commitAttempted = true;
        await client.query("COMMIT");
        transactionStarted = false;
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch {
                throw new Error("Provisioning function installation failed and rollback could not be confirmed.");
            }
        }
        if (commitAttempted) {
            const uncertain = new Error(
                "Provisioning function installation outcome is uncertain; inspect the target before retrying."
            );
            uncertain.code = "PROVISIONING_FUNCTION_INSTALL_UNCERTAIN";
            throw uncertain;
        }
        throw error;
    } finally {
        if (client) client.release();
        await pool.end();
    }
}

export async function installProvisioningFunction({
    environment = process.env,
    Pool = pg.Pool,
    identityMarker,
    mode = "local",
    confirmedTarget
} = {}) {
    if (mode === "production") {
        const target = loadProductionInstallerTarget(environment, confirmedTarget);
        return installProductionProvisioningFunction({ target, Pool });
    }
    if (mode !== "local") throw new Error("Provisioning installer mode is invalid.");

    const target = loadInstallerTarget(
        environment,
        identityMarker ?? readIdentityMarker(environment)
    );
    // The only permitted target is the fixed loopback provisioning-test
    // database validated by loadInstallerTarget. It runs on local Docker
    // without TLS, matching assertLocalProvisioningTarget in
    // test/support/local-postgres-policy.js. Connection-string parameters
    // cannot change this: sslmode etc. are rejected by the URL validation
    // (url.search must be empty), and the pool config below sets ssl
    // explicitly.
    const pool = new Pool({
        connectionString: target.connectionString,
        ssl: false
    });
    const client = await pool.connect();
    let transactionStarted = false;
    try {
        await client.query("BEGIN");
        transactionStarted = true;
        await client.query("SELECT pg_advisory_xact_lock($1)", [74291863]);
        await verifyDatabaseIdentity(client, target);
        await verifyMigrationCheckpoint(client, target.schema);
        await client.query(buildProvisioningFunctionSql(target.schema));
        await client.query(buildProvisioningFunctionPrivilegeSql(
            target.schema,
            target.ownerRole,
            target.provisioningRole
        ));
        await client.query("COMMIT");
        transactionStarted = false;
    } catch (error) {
        if (transactionStarted) {
            try { await client.query("ROLLBACK"); } catch {}
        }
        throw error;
    } finally {
        client.release();
        await pool.end();
    }
}

if (process.argv[1]?.endsWith("install-provisioning-function.js")) {
    try {
        const options = parseInstallerArguments(process.argv.slice(2));
        await installProvisioningFunction(options);
        console.log("Provisioning function installed; no administrator was created.");
    } catch (error) {
        console.error(error?.code === "PROVISIONING_FUNCTION_INSTALL_UNCERTAIN"
            ? "Provisioning function installation outcome is uncertain; inspect the target before retrying."
            : "Provisioning function installation failed; target details are suppressed.");
        process.exitCode = 1;
    }
}
