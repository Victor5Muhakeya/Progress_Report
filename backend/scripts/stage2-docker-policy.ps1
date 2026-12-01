# Shared Docker resource-detection policy for local Stage 2 setup.
#
# A missing container or volume is a normal first-run condition and must be
# reported as $false. Any other Docker failure (unavailable daemon, unexpected
# exit code, unexpected output) must fail closed so initialization never
# proceeds on an unverified Docker state. This file contains functions only;
# it is dot-sourced by initialize-stage2-local.ps1 and by tests.

function Test-Stage2DockerResource {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$DockerArguments
    )

    # Docker writes "No such container"/"no such volume" to stderr. Under
    # $ErrorActionPreference = "Stop", Windows PowerShell 5.1 turns redirected
    # native stderr into a terminating NativeCommandError before the exit code
    # can be inspected. Temporarily relax the preference so stderr is collected
    # as data and the exit code decides the outcome.
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & docker @DockerArguments 2>&1
    }
    finally {
        $ErrorActionPreference = $previousPreference
    }

    if ($LASTEXITCODE -eq 0) {
        return $true
    }

    $text = ($output | Out-String)
    if (
        $text -match "No such container" -or
        $text -match "no such volume"
    ) {
        return $false
    }

    throw (
        "Docker inspection failed with exit code $LASTEXITCODE. " +
        "Verify the Docker daemon is running before initializing Stage 2. " +
        "No Docker or local resource state was changed."
    )
}
