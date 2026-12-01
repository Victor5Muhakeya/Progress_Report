# Temporary verification harness (delete after use) — verifies stage2-docker-policy.ps1 behavior only.
# Does NOT run the initializer, Docker Compose, PostgreSQL, or migrations.
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "..\backend\scripts\stage2-docker-policy.ps1")

# 1) Docker daemon available, missing container -> should return $false (no throw)
try {
    $result = Test-Stage2DockerResource -DockerArguments @("container", "inspect", "eagles-pg-stage2")
    Write-Output "1) missing container -> $result"
}
catch {
    Write-Output "1) missing container -> THREW: $($_.Exception.Message)"
}

# 2) Docker daemon available, missing volume -> should return $false (no throw)
try {
    $result = Test-Stage2DockerResource -DockerArguments @("volume", "inspect", "eagles-stage2-pgdata")
    Write-Output "2) missing volume -> $result"
}
catch {
    Write-Output "2) missing volume -> THREW: $($_.Exception.Message)"
}
