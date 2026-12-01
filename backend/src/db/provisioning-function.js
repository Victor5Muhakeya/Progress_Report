export function quoteIdentifier(identifier) {
    if (typeof identifier !== "string" || !/^[a-z_][a-z0-9_]*$/i.test(identifier)) {
        throw new Error("Invalid PostgreSQL identifier.");
    }
    return `"${identifier.replaceAll('"', '""')}"`;
}

export function buildProvisioningFunctionSql(schema) {
    const qualifiedSchema = quoteIdentifier(schema);
    const schemaLiteral = schema.replaceAll("'", "''");
    return `
CREATE OR REPLACE FUNCTION ${qualifiedSchema}.create_first_administrator(
    p_email text,
    p_password_hash text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ${qualifiedSchema}
AS $$
DECLARE
    normalized_email text;
    administrator_id uuid;
BEGIN
    normalized_email := lower(btrim(p_email));
    IF normalized_email IS NULL
       OR length(normalized_email) > 320
       OR normalized_email !~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$' THEN
        RAISE EXCEPTION 'Administrator email is invalid.';
    END IF;
    IF p_password_hash IS NULL
       OR p_password_hash !~ '^\\$argon2id\\$v=19\\$m=65536,t=3,p=1\\$[^$]+\\$[^$]+$' THEN
        RAISE EXCEPTION 'Administrator password hash is invalid.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(74291863);

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS c
        JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = '${schemaLiteral}'
          AND c.relname = 'schema_migrations'
          AND c.relkind = 'r'
          AND (
              SELECT count(*)
              FROM pg_catalog.pg_attribute AS a
              WHERE a.attrelid = c.oid
                AND a.attnum > 0
                AND NOT a.attisdropped
          ) = 2
          AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = c.oid AND attname = 'version'
                AND atttypid = 'text'::regtype AND attnotnull
          )
          AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = c.oid AND attname = 'applied_at'
                AND atttypid = 'timestamptz'::regtype AND attnotnull
          )
    ) THEN
        RAISE EXCEPTION 'The migration ledger is missing or malformed.';
    END IF;

    IF (
        SELECT array_agg(version ORDER BY version)
        FROM ${qualifiedSchema}.schema_migrations
    ) IS DISTINCT FROM ARRAY[
        '001_initial_schema.sql',
        '002_integrity_and_auth_foundation.sql'
    ]::text[] THEN
        RAISE EXCEPTION 'The migration ledger is not at the exact 001/002 checkpoint.';
    END IF;

    IF EXISTS (SELECT 1 FROM ${qualifiedSchema}.users WHERE role = 'admin') THEN
        RAISE EXCEPTION 'An administrator already exists; provisioning refused.';
    END IF;
    INSERT INTO ${qualifiedSchema}.users (email, role, is_active, password_hash)
    VALUES (normalized_email, 'admin', true, p_password_hash)
    RETURNING id INTO administrator_id;
    RETURN administrator_id;
END
$$;
`;
}

export function buildProvisioningFunctionPrivilegeSql(schema, ownerRole, provisioningRole) {
    const qualifiedSchema = quoteIdentifier(schema);
    return `
ALTER FUNCTION ${qualifiedSchema}.create_first_administrator(text, text)
    OWNER TO ${quoteIdentifier(ownerRole)};
REVOKE ALL ON FUNCTION ${qualifiedSchema}.create_first_administrator(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${qualifiedSchema}.create_first_administrator(text, text)
    TO ${quoteIdentifier(provisioningRole)};
`;
}
