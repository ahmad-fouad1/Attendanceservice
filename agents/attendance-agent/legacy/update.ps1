#Requires -Version 5.1
#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$ServiceName = 'AttendanceAgent'
$InstallDir = Join-Path $env:ProgramFiles 'AttendanceAgent'
$DataDir = Join-Path $env:ProgramData 'AttendanceAgent'
$PackageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$venvPython = Join-Path $InstallDir '.venv\Scripts\python.exe'

foreach ($file in @('agent.py', 'service.py', 'requirements.txt')) {
    if (-not (Test-Path -LiteralPath (Join-Path $PackageRoot $file))) {
        throw "Update package is incomplete: missing $file."
    }
}
if (-not (Test-Path -LiteralPath $venvPython)) { throw "Installed Python environment not found: $venvPython" }
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $svc) { throw "Service $ServiceName is not installed. Run install.ps1 first." }

if ($svc.Status -ne 'Stopped') {
    Stop-Service -Name $ServiceName -Force
    (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
}

# Create a consistent SQLite backup before replacing application code.
$db = Join-Path $DataDir 'agent.sqlite3'
if (Test-Path -LiteralPath $db) {
    $backupDir = Join-Path $DataDir 'backups'
    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = Join-Path $backupDir "agent-$stamp.sqlite3"
    $backupCode = 'import sqlite3,sys; src=sqlite3.connect(sys.argv[1]); dst=sqlite3.connect(sys.argv[2]); src.backup(dst); dst.close(); src.close()'
    & $venvPython -c $backupCode $db $backup
    if ($LASTEXITCODE -ne 0) { throw 'SQLite backup failed; update cancelled.' }
    Write-Host "SQLite backup: $backup" -ForegroundColor Green
}

# Replace application source only. Do not copy config.json or database from the package.
foreach ($file in @('agent.py', 'service.py', 'requirements.txt', 'config.example.json', 'README.md', 'VERSION.txt')) {
    $source = Join-Path $PackageRoot $file
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $InstallDir -Force }
}

& $venvPython -m pip install --disable-pip-version-check -r (Join-Path $InstallDir 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'Dependency update failed. The service remains stopped; review the pip error.' }

$sitePackages = & $venvPython -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])'
if ($LASTEXITCODE -ne 0 -or -not $sitePackages) { throw 'Could not locate virtual environment site-packages.' }
$runtime = & $venvPython -c 'import sys; print("%d%d" % (sys.version_info[0],sys.version_info[1])); print(sys.base_prefix)'
if ($LASTEXITCODE -ne 0 -or -not $runtime) { throw 'Could not locate Python runtime files.' }
$runtime = @($runtime)
$pythonTag = [string]$runtime[0]
$pythonBaseDir = [string]$runtime[1]
$sitePackages = [string]($sitePackages | Select-Object -Last 1)
$venvScripts = Split-Path -Parent $venvPython
$runtimeFiles = @(
    @{ Source = (Join-Path $sitePackages 'win32\pythonservice.exe'); Destination = 'pythonservice.exe' },
    @{ Source = (Join-Path $sitePackages "pywin32_system32\pywintypes$pythonTag.dll"); Destination = "pywintypes$pythonTag.dll" },
    @{ Source = (Join-Path $pythonBaseDir "python$pythonTag.dll"); Destination = "python$pythonTag.dll" }
)
foreach ($item in $runtimeFiles) {
    if (-not (Test-Path -LiteralPath $item.Source)) { throw "Missing Python/pywin32 runtime file: $($item.Source)" }
    Copy-Item -LiteralPath $item.Source -Destination (Join-Path $venvScripts $item.Destination) -Force
}
Push-Location $InstallDir
try {
    & $venvPython -c 'from agent import load_config; load_config(); print("Configuration OK")'
    if ($LASTEXITCODE -ne 0) { throw 'Configuration validation failed. The service remains stopped.' }
}
finally { Pop-Location }

Start-Service -Name $ServiceName
Start-Sleep -Seconds 3
$svc = Get-Service -Name $ServiceName
if ($svc.Status -ne 'Running') { throw "Update finished but service status is $($svc.Status). Check $DataDir\logs\agent.log." }
Write-Host "Update completed. $ServiceName is Running. Configuration and database were preserved." -ForegroundColor Green
