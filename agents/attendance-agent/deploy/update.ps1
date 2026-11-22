#Requires -Version 5.1
<#
.SYNOPSIS
  Unattended update of an installed agent to the version in AttendanceAgent-Setup.exe.

.DESCRIPTION
  Setup stops the service, writes a verified pre-update database backup, keeps a copy of the
  current program files in %ProgramData%\PharmacyAttendanceAgent\rollback\app, replaces the
  binaries, keeps config.json and all data, restarts the service and waits for it to report
  "running". If that fails, it restores the previous binaries and exits with code 21.
#>
[CmdletBinding()]
param(
    [string]$Setup = (Join-Path $PSScriptRoot 'AttendanceAgent-Setup.exe'),
    [string]$LogFile = ''
)

. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Administrator

if (-not (Test-Path -LiteralPath $Setup -PathType Leaf)) { throw "Setup not found: $Setup (use -Setup <path>)." }
if (-not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
    throw "The $ServiceName service is not installed on this PC. Use install.ps1 for a first installation."
}
if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'config.json'))) {
    throw "No configuration found at $DataDir\config.json. Use install.ps1 -ConfigFile <path>."
}
if (-not $LogFile) { $LogFile = New-LogPath 'update' }

if (Test-Path -LiteralPath $AgentExe) { Write-Host "Installed version: $(& $AgentExe version)" }
$code = Invoke-Setup -Setup $Setup -Arguments @() -LogFile $LogFile
if ($code -eq 0 -or $code -eq 21) {
    Write-Host "Running version: $(& $AgentExe version)"
    Show-AgentStatus | Out-Null
}
exit $code
