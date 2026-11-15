#Requires -Version 5.1
<#
.SYNOPSIS
  Removes the service and program files. Configuration, the attendance database, pending
  records, backups, and logs in %ProgramData%\PharmacyAttendanceAgent are always kept.

.NOTES
  This script never deletes the data folder. Remove it by hand only when the PC will never
  collect attendance again (unsent records in it would be lost).
#>
[CmdletBinding()]
param([string]$LogFile = '')

. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Administrator

$uninstaller = Get-ChildItem -LiteralPath $AppDir -Filter 'unins*.exe' -ErrorAction SilentlyContinue |
    Sort-Object Name | Select-Object -Last 1
if (-not $uninstaller) { throw "No uninstaller found in $AppDir. Is the agent installed?" }
if (-not $LogFile) { $LogFile = New-LogPath 'uninstall' }

$all = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$LogFile`"")
Write-Host "Running $($uninstaller.FullName) $($all -join ' ')"
$process = Start-Process -FilePath $uninstaller.FullName -ArgumentList $all -Wait -PassThru
Write-Host "Uninstaller exit code $($process.ExitCode). Log: $LogFile"

$deadline = (Get-Date).AddSeconds(120)
while ((Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
}
if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
    Write-Warning "The $ServiceName service is still registered."
    exit 1
}
Write-Host "Service removed. Data kept in $DataDir"
exit $process.ExitCode
