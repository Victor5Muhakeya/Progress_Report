import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    assertLocalStage2Target,
    assertStage2DockerPortBindingOutput,
    loadLocalStage2Target,
    stage2DatabaseIdentity,
    verifyConnectedStage2Identity
} from "./support/local-postgres-policy.js";

const role = stage2DatabaseIdentity.migrationRole;
const validUrl = `postgresql://${role}:private-password@127.0.0.1:54329/eagles_progress_report_test`;
const optIn = { role, nodeEnv: "test", integrationOptIn: "1" };

test("local Stage 2 connection policy accepts only the exact disposable test endpoint", () => {
    const config = assertLocalStage2Target(validUrl, optIn);
    assert.equal(config.ssl, false);
    assert.equal(config.max, 2);

    for (const databaseUrl of [
        "not a database URL",
        "https://127.0.0.1:54329/eagles_progress_report_test",
        `postgresql://${role}:private-password@127.0.0.1:54329/`,
        validUrl.replace("127.0.0.1", "localhost"),
        validUrl.replace(":54329/", ":5432/"),
        validUrl.replace("eagles_progress_report_test", "production"),
        validUrl.replace(role, "eagles_other_test"),
        `${validUrl}?sslmode=disable`,
        "postgresql://user:password@supabase.example.test:5432/app"
    ]) {
        assert.throws(
            () => assertLocalStage2Target(databaseUrl, optIn),
            /not the approved local database/
        );
    }

    for (const invalidRole of ["postgres", "eagles_postgres_admin", "unapproved_role"]) {
        assert.throws(
            () => assertLocalStage2Target(validUrl, { ...optIn, role: invalidRole }),
            /role is not permitted/
        );
    }

    assert.throws(
        () => assertLocalStage2Target(validUrl, { ...optIn, integrationOptIn: "" }),
        /explicit test-mode opt-in/
    );
    assert.throws(
        () => assertLocalStage2Target(validUrl, { ...optIn, integrationOptIn: "0" }),
        /explicit test-mode opt-in/
    );
    assert.throws(
        () => assertLocalStage2Target(validUrl, { ...optIn, nodeEnv: "development" }),
        /explicit test-mode opt-in/
    );
});

test("local Stage 2 loader reads the marker separately and requires an exact UUID marker", async () => {
    const localDirectory = await mkdtemp(join(tmpdir(), "eagles-stage2-policy-"));
    try {
        const marker = "df75b72d-89dd-4f66-9b38-44aa3b65fb5b";
        const password = "A".repeat(43);
        await writeFile(join(localDirectory, `${role}.password`), `${password}\n`, "utf8");
        await writeFile(join(localDirectory, "database-identity"), `${marker}\n`, "utf8");

        const target = await loadLocalStage2Target(role, {
            ...optIn,
            localDirectory
        });
        assert.equal(target.identityMarker, marker);
        assert.equal(target.poolConfig.ssl, false);
        assert.match(target.poolConfig.connectionString, /^postgresql:\/\/eagles_migration_test:/);

        await writeFile(join(localDirectory, `${role}.password`), "malformed\n", "utf8");
        await assert.rejects(
            loadLocalStage2Target(role, { ...optIn, localDirectory }),
            /credentials are missing or invalid/
        );

        await writeFile(join(localDirectory, `${role}.password`), password, "utf8");
        await writeFile(join(localDirectory, "database-identity"), "not-a-marker\n", "utf8");
        await assert.rejects(
            loadLocalStage2Target(role, { ...optIn, localDirectory }),
            /identity marker is missing or invalid/
        );
    } finally {
        await rm(localDirectory, { recursive: true, force: true });
    }
});

test("local Stage 2 loader rejects missing credential and identity files", async () => {
    const missingCredentialDirectory = await mkdtemp(join(tmpdir(), "eagles-stage2-missing-credential-"));
    const missingIdentityDirectory = await mkdtemp(join(tmpdir(), "eagles-stage2-missing-identity-"));
    try {
        await writeFile(
            join(missingCredentialDirectory, "database-identity"),
            "df75b72d-89dd-4f66-9b38-44aa3b65fb5b",
            "utf8"
        );
        await assert.rejects(
            loadLocalStage2Target(role, {
                ...optIn,
                localDirectory: missingCredentialDirectory
            }),
            /role credential file is missing/
        );

        await writeFile(join(missingIdentityDirectory, `${role}.password`), "A".repeat(43), "utf8");
        await assert.rejects(
            loadLocalStage2Target(role, {
                ...optIn,
                localDirectory: missingIdentityDirectory
            }),
            /database identity file is missing/
        );
    } finally {
        await Promise.all([
            rm(missingCredentialDirectory, { recursive: true, force: true }),
            rm(missingIdentityDirectory, { recursive: true, force: true })
        ]);
    }
});

test("connected database identity must exactly match all provisioned identity fields", async () => {
    const identityMarker = "df75b72d-89dd-4f66-9b38-44aa3b65fb5b";
    let queryCount = 0;
    let rows = [{
        database_name: stage2DatabaseIdentity.database,
        role_name: role,
        version_number: 170005,
        server_port: "5432",
        identity_marker: identityMarker
    }];
    const client = {
        async query() {
            queryCount += 1;
            return { rows };
        }
    };

    await verifyConnectedStage2Identity(client, { role, identityMarker });
    assert.equal(queryCount, 1);
    await assert.rejects(
        verifyConnectedStage2Identity(client, {
            role,
            identityMarker: "a7fb3325-0ed0-41f3-9166-8976235ea840"
        }),
        /does not match the provisioned Stage 2 target/
    );
    for (const mismatchedIdentity of [
        { database_name: "other_database" },
        { role_name: "postgres" },
        { version_number: 160000 },
        { version_number: 180000 },
        { version_number: "170005" },
        { version_number: Number.NaN },
        { server_port: "54329" },
        { identity_marker: "a7fb3325-0ed0-41f3-9166-8976235ea840" }
    ]) {
        rows = [{ ...rows[0], ...mismatchedIdentity }];
        await assert.rejects(
            verifyConnectedStage2Identity(client, { role, identityMarker }),
            /does not match the provisioned Stage 2 target/
        );
    }
    rows = [];
    await assert.rejects(
        verifyConnectedStage2Identity(client, { role, identityMarker }),
        /does not match the provisioned Stage 2 target/
    );
    rows = [{
        database_name: stage2DatabaseIdentity.database,
        role_name: role,
        version_number: 170005,
        server_port: "5432",
        identity_marker: identityMarker
    }, {
        database_name: stage2DatabaseIdentity.database,
        role_name: role,
        version_number: 170005,
        server_port: "5432",
        identity_marker: identityMarker
    }];
    await assert.rejects(
        verifyConnectedStage2Identity(client, { role, identityMarker }),
        /does not match the provisioned Stage 2 target/
    );
});

test("Docker port policy rejects mappings other than the approved loopback binding", () => {
    assert.doesNotThrow(() => assertStage2DockerPortBindingOutput("127.0.0.1:54329\r\n"));
    for (const binding of [
        undefined,
        "0.0.0.0:54329",
        "localhost:54329",
        "127.0.0.1:5432",
        "127.0.0.1:54329\n127.0.0.1:54330",
        ""
    ]) {
        assert.throws(
            () => assertStage2DockerPortBindingOutput(binding),
            /not bound exclusively/
        );
    }
});
