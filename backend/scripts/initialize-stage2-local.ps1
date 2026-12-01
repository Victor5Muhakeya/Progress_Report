[CmdletBinding()]
param(
    [switch]$ConfirmProvisioning
)

$ErrorActionPreference = "Stop"

if (-not $ConfirmProvisioning) {
    throw "Pass -ConfirmProvisioning only after separately approving local Stage 2 provisioning."
}
if (-not $env:LOCALAPPDATA) {
    throw "LOCALAPPDATA is required to keep Stage 2 credentials outside the synchronized workspace."
}

$localDirectory = Join-Path $env:LOCALAPPDATA "EaglesProgressReport\stage2"
if ($env:STAGE2_LOCAL_DIR) {
    $configuredLocalDirectory = [System.IO.Path]::GetFullPath($env:STAGE2_LOCAL_DIR)
    $workspaceDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
    if (
        $configuredLocalDirectory.TrimEnd('\') -eq $workspaceDirectory.TrimEnd('\') -or
        $configuredLocalDirectory.StartsWith($workspaceDirectory.TrimEnd('\') + '\', [System.StringComparison]::OrdinalIgnoreCase)
    ) {
        throw "STAGE2_LOCAL_DIR must not point inside the project workspace. Generated credentials and bootstrap SQL stay under LOCALAPPDATA."
    }
    if ($configuredLocalDirectory.TrimEnd('\') -ne $localDirectory.TrimEnd('\')) {
        throw "STAGE2_LOCAL_DIR must match the protected LOCALAPPDATA Stage 2 directory."
    }
}
if (Test-Path -LiteralPath $localDirectory) {
    throw "Stage 2 local files already exist. Preserve them and review the existing local setup; nothing was overwritten."
}

. (Join-Path $PSScriptRoot "stage2-docker-policy.ps1")

if (Test-Stage2DockerResource -DockerArguments @("container", "inspect", "eagles-pg-stage2")) {
    throw "The Stage 2 Docker container already exists. Preserve it; this initializer will not reuse or delete Docker resources."
}

if (Test-Stage2DockerResource -DockerArguments @("volume", "inspect", "eagles-stage2-pgdata")) {
    throw "The Stage 2 Docker volume already exists. Preserve it; this initializer will not reuse or delete Docker resources."
}

function New-Stage2Secret {
    $bytes = [byte[]]::new(32)
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($bytes)
    }
    finally {
        $generator.Dispose()
    }

    return [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

function Write-Stage2File([string]$Path, [string]$Contents) {
    $stream = [System.IO.File]::Open(
        $Path,
        [System.IO.FileMode]::CreateNew,
        [System.IO.FileAccess]::Write,
        [System.IO.FileShare]::None
    )
    try {
        $writer = [System.IO.StreamWriter]::new(
            $stream,
            [System.Text.UTF8Encoding]::new($false)
        )
        try {
            $writer.Write($Contents)
        }
        finally {
            $writer.Dispose()
        }
    }
    finally {
        $stream.Dispose()
    }
}

function Set-Stage2DirectoryAcl([string]$Path) {
    $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $systemSid = [System.Security.Principal.SecurityIdentifier]::new(
        "S-1-5-18"
    )
    $administratorsSid = [System.Security.Principal.SecurityIdentifier]::new(
        [System.Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid,
        $null
    )
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($currentUserSid)

    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor `
        [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $identities = @($currentUserSid, $systemSid, $administratorsSid)
    foreach ($identity in $identities) {
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            $identity,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            $inheritance,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
        )
        $acl.AddAccessRule($rule)
    }

    Set-Acl -LiteralPath $Path -AclObject $acl
}

New-Item -ItemType Directory -Path $localDirectory | Out-Null
Set-Stage2DirectoryAcl $localDirectory

$marker = [System.Guid]::NewGuid().ToString()
$provisioningMarker = [System.Guid]::NewGuid().ToString()
$bootstrapPassword = New-Stage2Secret
$migrationPassword = New-Stage2Secret
$applicationPassword = New-Stage2Secret
$provisioningPassword = New-Stage2Secret

$bootstrapSql = @"
CREATE DATABASE eagles_progress_report_provisioning_test;

CREATE ROLE eagles_migration_test
    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
    PASSWORD '$migrationPassword';
CREATE ROLE eagles_app_test
    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
    PASSWORD '$applicationPassword';
CREATE ROLE eagles_provisioning_test
    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
    PASSWORD '$provisioningPassword';

REVOKE CONNECT ON DATABASE eagles_progress_report_test FROM PUBLIC;
REVOKE TEMPORARY ON DATABASE eagles_progress_report_test FROM PUBLIC;
GRANT CONNECT ON DATABASE eagles_progress_report_test
    TO eagles_migration_test, eagles_app_test, eagles_provisioning_test;

CREATE SCHEMA eagles_stage2 AUTHORIZATION eagles_migration_test;
CREATE TABLE eagles_stage2.stage2_database_identity (
    identity_marker uuid PRIMARY KEY
);
INSERT INTO eagles_stage2.stage2_database_identity (identity_marker)
VALUES ('$marker');
GRANT SELECT ON eagles_stage2.stage2_database_identity
    TO eagles_migration_test, eagles_app_test;
GRANT USAGE ON SCHEMA eagles_stage2 TO eagles_app_test;
GRANT USAGE ON SCHEMA eagles_stage2 TO eagles_provisioning_test;

ALTER ROLE eagles_migration_test IN DATABASE eagles_progress_report_test
    SET search_path TO eagles_stage2, pg_catalog;
ALTER ROLE eagles_app_test IN DATABASE eagles_progress_report_test
    SET search_path TO eagles_stage2, pg_catalog;
ALTER ROLE eagles_provisioning_test IN DATABASE eagles_progress_report_test
    SET search_path TO eagles_stage2, pg_catalog;

ALTER DEFAULT PRIVILEGES FOR ROLE eagles_migration_test
    IN SCHEMA eagles_stage2
    GRANT SELECT, INSERT ON TABLES TO eagles_app_test;

REVOKE CONNECT ON DATABASE eagles_progress_report_provisioning_test FROM PUBLIC;
REVOKE TEMPORARY ON DATABASE eagles_progress_report_provisioning_test FROM PUBLIC;
REVOKE CREATE ON DATABASE eagles_progress_report_provisioning_test FROM PUBLIC;
GRANT CONNECT ON DATABASE eagles_progress_report_provisioning_test
    TO eagles_migration_test, eagles_provisioning_test;

\connect eagles_progress_report_provisioning_test

CREATE SCHEMA eagles_provisioning AUTHORIZATION eagles_migration_test;
CREATE TABLE eagles_provisioning.provisioning_database_identity (
    identity_marker uuid PRIMARY KEY,
    purpose text NOT NULL CHECK (purpose = 'administrator-provisioning-integration')
);
INSERT INTO eagles_provisioning.provisioning_database_identity (identity_marker, purpose)
VALUES ('$provisioningMarker', 'administrator-provisioning-integration');
GRANT SELECT ON eagles_provisioning.provisioning_database_identity
    TO eagles_migration_test, eagles_provisioning_test;
GRANT USAGE ON SCHEMA eagles_provisioning TO eagles_provisioning_test;

ALTER ROLE eagles_migration_test IN DATABASE eagles_progress_report_provisioning_test
    SET search_path TO eagles_provisioning, pg_catalog;
ALTER ROLE eagles_provisioning_test IN DATABASE eagles_progress_report_provisioning_test
    SET search_path TO eagles_provisioning, pg_catalog;
"@

Write-Stage2File (Join-Path $localDirectory "bootstrap-password") $bootstrapPassword
Write-Stage2File (Join-Path $localDirectory "eagles_migration_test.password") $migrationPassword
Write-Stage2File (Join-Path $localDirectory "eagles_app_test.password") $applicationPassword
Write-Stage2File (Join-Path $localDirectory "eagles_provisioning_test.password") $provisioningPassword
Write-Stage2File (Join-Path $localDirectory "database-identity") $marker
Write-Stage2File (Join-Path $localDirectory "provisioning-database-identity") $provisioningMarker
Write-Stage2File (Join-Path $localDirectory "bootstrap.sql") $bootstrapSql

$bootstrapPassword = $null
$migrationPassword = $null
$applicationPassword = $null
$provisioningPassword = $null
$bootstrapSql = $null

Write-Output "Stage 2 local provisioning files are ready under LOCALAPPDATA."
Write-Output "No database, role, schema, volume, or container was created or started."
