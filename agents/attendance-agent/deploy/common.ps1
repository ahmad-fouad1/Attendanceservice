# Shared helpers for the deploy scripts. Dot-source only.

$ErrorActionPreference = 'Stop'

$ServiceName = 'PharmacyAttendanceAgent'
$ProgramFilesDir = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$AppDir = Join-Path $ProgramFilesDir 'PharmacyAttendanceAgent'
$DataDir = Join-Path $env:ProgramData 'PharmacyAttendanceAgent'
$AgentExe = Join-Path $AppDir 'AttendanceAgent.exe'

$SetupExitCodes = @{
    0  = 'Success.'
    1  = 'Setup failed to initialize (for example a missing or invalid /CONFIGFILE). See the setup log.'
    2  = 'Setup was cancelled before installation started.'
    3  = 'A fatal error occurred while preparing the next installation phase.'
    4  = 'A fatal error occurred during installation. See the setup log.'
    5  = 'Setup was cancelled during installation.'
    6  = 'Setup was terminated.'
    7  = 'The preparation step stopped the installation (service did not stop, backup failed, or legacy service declined). Nothing was changed.'
    8  = 'The preparation step requires a restart.'
    20 = 'Files were installed but configuration, registration, or service start failed. See the setup log.'
    21 = 'The update failed and the previous version was restored.'
}

function Assert-Administrator {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this script from an elevated PowerShell (Run as administrator).'
    }
}

function New-LogPath([string]$Prefix) {
    $dir = Join-Path $env:TEMP 'PharmacyAttendanceAgent'
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    Join-Path $dir ("{0}-{1}.log" -f $Prefix, (Get-Date -Format 'yyyyMMdd-HHmmss'))
}

function Invoke-Setup([string]$Setup, [string[]]$Arguments, [string]$LogFile) {
    $all = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$LogFile`"") + $Arguments
    Write-Host "Running $Setup $($all -join ' ')"
    $process = Start-Process -FilePath $Setup -ArgumentList $all -Wait -PassThru
    $code = $process.ExitCode
    $meaning = $SetupExitCodes[$code]
    if (-not $meaning) { $meaning = 'Unknown exit code.' }
    Write-Host "Setup exit code $code - $meaning"
    Write-Host "Setup log: $LogFile"
    return $code
}

function Show-AgentStatus {
    if (-not (Test-Path -LiteralPath $AgentExe)) {
        Write-Warning "$AgentExe was not found."
        return 2
    }
    & $AgentExe status | Out-Host    $code = $LASTEXITCODE
    switch ($code) {
        0 { Write-Host 'Agent health: healthy' }
        1 { Write-Warning 'Agent health: degraded (running, last cycle failed; it keeps retrying)' }
        default { Write-Warning 'Agent health: not running or stale' }
    }
    return $code
}
