#Requires -Version 5.1
<#
.SYNOPSIS
  Manually restores the program files kept by the last update and restarts the service.

.DESCRIPTION
  Setup already rolls back automatically when an update fails to start. Use this script when an
  update succeeded but the new version misbehaves later. Only program files are restored; the
  configuration and attendance data are not touched. To roll the database back as well, use
  "AttendanceAgent.exe restore --file <backups\agent-preupdate-*.sqlite3> --confirm" while the
  service is stopped.
#>
[CmdletBinding()]
param([int]$StartTimeoutSeconds = 120)

. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Administrator

$rollbackDir = Join-Path $DataDir 'rollback\app'
$keptExe = Join-Path $rollbackDir 'AttendanceAgent.exe'
if (-not (Test-Path -LiteralPath $keptExe)) { throw "No rollback copy found in $rollbackDir." }
Write-Host "Kept version: $(& $keptExe version)"
if (Test-Path -LiteralPath $AgentExe) { Write-Host "Installed version: $(& $AgentExe version)" }

# This script may run from {app}\deploy, which robocopy /MIR is about to rewrite; work from a copy.
if ($PSScriptRoot -like "$AppDir*") {
    $tempDir = Join-Path $env:TEMP ('PharmacyAttendanceAgent-rollback-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempDir | Out-Null
    Copy-Item -Path (Join-Path $PSScriptRoot '*.ps1') -Destination $tempDir
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tempDir 'rollback.ps1') -StartTimeoutSeconds $StartTimeoutSeconds
    exit $LASTEXITCODE
}

$service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $service) { throw "The $ServiceName service is not installed." }
if ($service.Status -ne 'Stopped') {
    Write-Host "Stopping $ServiceName ..."
    Stop-Service -Name $ServiceName
    $service.WaitForStatus('Stopped', [TimeSpan]::FromMinutes(5))
}

Write-Host "Restoring $rollbackDir -> $AppDir"
& robocopy.exe $rollbackDir $AppDir /MIR /R:2 /W:1 /NP /NFL /NDL /NJH /NJS
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE; the service was left stopped." }

Write-Host "Starting $ServiceName ..."
Start-Service -Name $ServiceName
$deadline = (Get-Date).AddSeconds($StartTimeoutSeconds)
do {
    Start-Sleep -Seconds 2
    & $AgentExe status | Out-Null
    $code = $LASTEXITCODE
} while ($code -ge 2 -and (Get-Date) -lt $deadline)

Write-Host "Running version: $(& $AgentExe version)"
exit (Show-AgentStatus)
