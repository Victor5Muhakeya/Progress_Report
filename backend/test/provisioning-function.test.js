import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProvisioningFunctionSql } from "../src/db/provisioning-function.js";

test("protected provisioning function validates the checkpoint before inserting", () => {
    const sql = buildProvisioningFunctionSql("eagles_provisioning");
    const lockIndex = sql.indexOf("pg_advisory_xact_lock(74291863)");
    const ledgerIndex = sql.indexOf("schema_migrations");
    const insertIndex = sql.indexOf("INSERT INTO \"eagles_provisioning\".users");
    assert.match(sql, /SECURITY DEFINER/);
    assert.match(sql, /SET search_path = pg_catalog, \"eagles_provisioning\"/);
    assert.match(sql, /001_initial_schema\.sql/);
    assert.match(sql, /002_integrity_and_auth_foundation\.sql/);
    assert.ok(lockIndex >= 0 && lockIndex < ledgerIndex && ledgerIndex < insertIndex);
    assert.doesNotMatch(sql, /EXECUTE\s+format|EXECUTE\s+\$/i);
});

test("protected function rejects non-approved ledger contents in its own transaction", () => {
    const sql = buildProvisioningFunctionSql("eagles_provisioning");
    assert.match(sql, /array_agg\(version ORDER BY version\)/);
    assert.match(sql, /IS DISTINCT FROM ARRAY\[/);
    assert.match(sql, /The migration ledger is not at the exact 001\/002 checkpoint/);
});
