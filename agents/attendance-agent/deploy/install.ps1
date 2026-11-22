#Requires -Version 5.1
<#
.SYNOPSIS
  Unattended first installation of the Pharmacy Attendance Collection Agent on a branch PC.

.EXAMPLE
  .\install.ps1 -ConfigFile D:\branch-03\config.json

.NOTES
  The config file holds the branch API token in plain text. Setup encrypts the copy it installs
  (DPAPI, machine scope); delete or securely store the source file afterwards.
  On a PC that already has a configuration, the existing one is kept unless -ReplaceConfig is given
  (the current file is backed up to %ProgramData%\PharmacyAttendanceAgent\backups first).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ConfigFile,
    [string]$Setup = (Join-Path $PSScriptRoot 'AttendanceAgent-Setup.exe'),
    [switch]$ReplaceConfig,
    [string]$LogFile = ''
)

. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Administrator

if (-not (Test-Path -LiteralPath $Setup -PathType Leaf)) { throw "Setup not found: $Setup (use -Setup <path>)." }
$ConfigFile = (Resolve-Path -LiteralPath $ConfigFile).Path
if (-not $LogFile) { $LogFile = New-LogPath 'install' }

$arguments = @("/CONFIGFILE=`"$ConfigFile`"")
if ($ReplaceConfig) { $arguments += '/REPLACECONFIG' }

$code = Invoke-Setup -Setup $Setup -Arguments $arguments -LogFile $LogFile
if ($code -eq 0) {
    Show-AgentStatus | Out-Null
    Write-Warning "Delete or securely store $ConfigFile - it contains the plaintext branch token."
}
exit $code
