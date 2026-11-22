#Requires -Version 5.1
#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$ServiceName = 'AttendanceAgent'
$InstallDir = Join-Path $env:ProgramFiles 'AttendanceAgent'
$DataDir = Join-Path $env:ProgramData 'AttendanceAgent'
$venvPython = Join-Path $InstallDir '.venv\Scripts\python.exe'
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue

if ($svc) {
    if ($svc.Status -ne 'Stopped') {
        Stop-Service -Name $ServiceName -Force
        (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    }
    if (Test-Path -LiteralPath $venvPython) {
        & $venvPython (Join-Path $InstallDir 'service.py') remove
        if ($LASTEXITCODE -ne 0) { throw 'Could not unregister the Windows Service. Application files were kept.' }
    }
    else {
        & sc.exe delete $ServiceName | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Could not delete the Windows Service registration.' }
    }
}

if (Test-Path -LiteralPath $InstallDir) {
    Remove-Item -LiteralPath $InstallDir -Recurse -Force
}

Write-Host 'Windows Service and application files removed.' -ForegroundColor Green
Write-Host "Preserved branch configuration, SQLite database, backups and logs at: $DataDir" -ForegroundColor Yellow
Write-Host 'Those data files were intentionally not deleted.'
