#Requires -Version 5.1
#Requires -RunAsAdministrator
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ServiceName = 'AttendanceAgent'
$InstallDir = Join-Path $env:ProgramFiles 'AttendanceAgent'
$DataDir = Join-Path $env:ProgramData 'AttendanceAgent'
$ConfigPath = Join-Path $DataDir 'config.json'
$PackageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PythonVersionToInstall = '3.13.17'
$PythonInstallDir = Join-Path $env:ProgramFiles 'Python313'
$PythonInstallerUrl = "https://www.python.org/ftp/python/$PythonVersionToInstall/python-$PythonVersionToInstall-amd64.exe"

function Assert-LastExitCode([string]$Activity) {
    if ($LASTEXITCODE -ne 0) { throw "$Activity failed with exit code $LASTEXITCODE." }
}

function Test-PythonExecutable([string]$Executable) {
    if (-not $Executable -or -not (Test-Path -LiteralPath $Executable)) { return $false }
    try {
        $info = & $Executable -c 'import sys,struct; print("%d.%d|%d|%s" % (sys.version_info[0],sys.version_info[1],struct.calcsize("P")*8,sys.executable))' 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $info) { return $false }
        $parts = ([string]($info | Select-Object -Last 1)).Trim().Split('|')
        if ($parts.Count -lt 4) { return $false }
        if ($parts[0] -notin @('3.13','3.11') -or $parts[1] -ne '64') { return $false }
        $full = [System.IO.Path]::GetFullPath($parts[3])
        $profile = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\') + '\'
        if ($full.StartsWith($profile, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
        return $true
    }
    catch { return $false }
}

function Get-RegisteredMachinePython {
    # Python's installer records machine-wide installations here. Checking the
    # registry avoids assuming that TargetDir was honored exactly as requested.
    $registryKeys = @(
        'HKLM:\SOFTWARE\Python\PythonCore\3.13\InstallPath',
        'HKLM:\SOFTWARE\Python\PythonCore\3.11\InstallPath',
        'HKLM:\SOFTWARE\WOW6432Node\Python\PythonCore\3.13\InstallPath',
        'HKLM:\SOFTWARE\WOW6432Node\Python\PythonCore\3.11\InstallPath'
    )
    foreach ($key in $registryKeys) {
        try {
            if (Test-Path -LiteralPath $key) {
                $installPath = (Get-Item -LiteralPath $key).GetValue('')
                if ($installPath) {
                    $candidate = Join-Path ([string]$installPath) 'python.exe'
                    if (Test-PythonExecutable $candidate) { return $candidate }
                }
            }
        }
        catch { }
    }
    return $null
}

function Find-MachinePython {
    # Prefer Python 3.13, then retain compatibility with an existing machine-wide 3.11.
    $launcherCommands = @()
    $launcher = Get-Command 'py.exe' -ErrorAction SilentlyContinue
    if ($launcher) { $launcherCommands += $launcher.Source }
    $windowsLauncher = Join-Path $env:WINDIR 'py.exe'
    if ((Test-Path -LiteralPath $windowsLauncher) -and $windowsLauncher -notin $launcherCommands) {
        $launcherCommands += $windowsLauncher
    }
    foreach ($launcherPath in $launcherCommands) {
        foreach ($version in @('3.13','3.11')) {
            try {
                $candidate = & $launcherPath "-$version" -c 'import sys; print(sys.executable)' 2>$null
                if ($LASTEXITCODE -eq 0 -and $candidate) {
                    $candidate = [string]($candidate | Select-Object -Last 1)
                    if (Test-PythonExecutable $candidate) { return $candidate }
                }
            }
            catch { }
        }
    }

    $registered = Get-RegisteredMachinePython
    if ($registered) { return $registered }

    # Also check common all-users install locations if the Python Launcher is absent.
    $candidatePaths = @(
        (Join-Path $env:ProgramFiles 'Python313\python.exe'),
        (Join-Path $env:ProgramFiles 'Python311\python.exe')
    )
    if (${env:ProgramFiles(x86)}) {
        $candidatePaths += (Join-Path ${env:ProgramFiles(x86)} 'Python313\python.exe')
        $candidatePaths += (Join-Path ${env:ProgramFiles(x86)} 'Python311\python.exe')
    }
    foreach ($candidate in $candidatePaths) {
        if (Test-PythonExecutable $candidate) { return $candidate }
    }
    return $null
}

function Install-Python313 {
    Write-Host "No suitable machine-wide Python 3.13/3.11 x64 runtime found." -ForegroundColor Yellow
    Write-Host "Downloading official Python $PythonVersionToInstall x64 installer from python.org..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $tempInstaller = Join-Path $env:TEMP "python-$PythonVersionToInstall-amd64.exe"
    try {
        Invoke-WebRequest -Uri $PythonInstallerUrl -OutFile $tempInstaller -UseBasicParsing
        if (-not (Test-Path -LiteralPath $tempInstaller) -or (Get-Item $tempInstaller).Length -lt 10MB) {
            throw 'Python installer download appears incomplete.'
        }
        $signature = Get-AuthenticodeSignature -FilePath $tempInstaller
        if ($signature.Status -ne 'Valid') {
            throw "Python installer signature validation failed: $($signature.Status). The installer will not be executed."
        }
        Write-Host "Installing Python $PythonVersionToInstall for all users..."
        $pythonInstallLog = Join-Path $env:TEMP 'AttendanceAgent-Python-Install.log'
        # Pass one explicitly quoted command-line string. Start-Process joins array
        # arguments in a way that can lose the quotes around TargetDir paths.
        $argumentLine = '/quiet InstallAllUsers=1 TargetDir="' + $PythonInstallDir + '" ' +
            'PrependPath=0 Include_launcher=1 InstallLauncherAllUsers=1 ' +
            'Include_pip=1 Include_test=0 Shortcuts=0 /log "' + $pythonInstallLog + '"'
        $process = Start-Process -FilePath $tempInstaller -ArgumentList $argumentLine -Wait -PassThru
        if ($process.ExitCode -notin @(0,3010)) {
            throw "Python installation failed with exit code $($process.ExitCode). See $pythonInstallLog."
        }
        if ($process.ExitCode -eq 3010) {
            Write-Warning 'Python setup requested a Windows restart. Continuing; a restart may be needed before the service can run.'
        }
    }
    finally {
        if (Test-Path -LiteralPath $tempInstaller) { Remove-Item -LiteralPath $tempInstaller -Force -ErrorAction SilentlyContinue }
    }

    # Do not assume the requested TargetDir is the final location. Discover the
    # installation through the launcher, Python registry, and common locations.
    $installedPython = $null
    for ($attempt = 0; $attempt -lt 12 -and -not $installedPython; $attempt++) {
        $installedPython = Find-MachinePython
        if (-not $installedPython) { Start-Sleep -Seconds 5 }
    }
    if (-not $installedPython) {
        $expected = Join-Path $PythonInstallDir 'python.exe'
        $installLog = Join-Path $env:TEMP 'AttendanceAgent-Python-Install.log'
        throw "Python setup exited successfully, but no usable machine-wide 64-bit Python 3.13/3.11 runtime was discovered. Expected: $expected. Installer log: $installLog. Check Apps > Installed apps and the install log before retrying."
    }
    Write-Host "Python runtime discovered at: $installedPython" -ForegroundColor Green
    return $installedPython
}

function Set-DataDirectoryPermissions([string]$Path) {
    & icacls.exe $Path /inheritance:r /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not protect permissions on $Path" }
    & icacls.exe $Path /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not grant SYSTEM/admin permissions on $Path" }
}

function Test-Config([object]$Config) {
    foreach ($key in @('branch_id','device_id','device_model','device_ip','device_port','device_comm_password','device_timeout_seconds','api_url','api_token','timezone','initial_lookback_hours','overlap_hours','batch_size','http_timeout_seconds','clock_skew_warning_seconds','poll_interval_seconds')) {
        if ($null -eq $Config.$key) { throw "config.json is missing '$key'." }
    }
    foreach ($key in @('branch_id','device_id','api_token')) {
        $value = [string]$Config.$key
        if ([string]::IsNullOrWhiteSpace($value) -or $value -match 'REPLACE_WITH') {
            throw "Edit config.json and replace the placeholder for '$key' before installing."
        }
    }
    if (([string]$Config.api_token).Length -lt 32) { throw 'api_token must be at least 32 characters.' }
    $port = 0
    if (-not [int]::TryParse([string]$Config.device_port, [ref]$port) -or $port -lt 1 -or $port -gt 65535) { throw 'device_port must be between 1 and 65535.' }
    $interval = 0
    if (-not [int]::TryParse([string]$Config.poll_interval_seconds, [ref]$interval) -or $interval -lt 60) { throw 'poll_interval_seconds must be at least 60.' }
    $api = $null
    if (-not [Uri]::TryCreate([string]$Config.api_url, [UriKind]::Absolute, [ref]$api)) { throw 'api_url must be a valid absolute URL.' }
    $localHttp = ($api.Scheme -eq 'http' -and $api.Host -in @('localhost','127.0.0.1','::1'))
    if ($api.Scheme -ne 'https' -and -not $localHttp) { throw 'Remote API URLs must use HTTPS. HTTP is allowed only for localhost testing.' }
    if (-not [string]::IsNullOrEmpty($api.UserInfo)) { throw 'Do not put username/password credentials in api_url.' }
}

function Install-Pywin32ServiceRuntime([string]$VenvPython) {
    $sitePackages = & $VenvPython -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])'
    Assert-LastExitCode 'Locating virtual environment packages'
    $sitePackages = [string]($sitePackages | Select-Object -Last 1)
    $venvScripts = Split-Path -Parent $VenvPython
    $runtime = & $VenvPython -c 'import sys; print("%d%d" % (sys.version_info[0],sys.version_info[1])); print(sys.base_prefix)'
    Assert-LastExitCode 'Locating Python runtime files'
    $runtime = @($runtime)
    $pythonTag = [string]$runtime[0]
    $pythonBaseDir = [string]$runtime[1]
    $files = @(
        @{ Source = (Join-Path $sitePackages 'win32\pythonservice.exe'); Destination = 'pythonservice.exe' },
        @{ Source = (Join-Path $sitePackages "pywin32_system32\pywintypes$pythonTag.dll"); Destination = "pywintypes$pythonTag.dll" },
        @{ Source = (Join-Path $pythonBaseDir "python$pythonTag.dll"); Destination = "python$pythonTag.dll" }
    )
    foreach ($item in $files) {
        if (-not (Test-Path -LiteralPath $item.Source)) { throw "Required pywin32/Python runtime file not found: $($item.Source)" }
        Copy-Item -LiteralPath $item.Source -Destination (Join-Path $venvScripts $item.Destination) -Force
    }
}

Write-Host '=== Attendance Agent config-based installer ===' -ForegroundColor Cyan
Write-Host "Package: $PackageRoot"
Write-Host "Install: $InstallDir"
Write-Host "Data:    $DataDir"

foreach ($file in @('agent.py','service.py','requirements.txt','config.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $PackageRoot $file))) { throw "Package is incomplete: missing $file." }
}

# Prefer existing installed config; never overwrite a branch's live config.
if (Test-Path -LiteralPath $ConfigPath) {
    Write-Host "Existing branch config found: $ConfigPath (will preserve it)." -ForegroundColor Yellow
    $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
}
else {
    Write-Host 'Using the config.json included in this package.' -ForegroundColor Yellow
    $config = Get-Content -LiteralPath (Join-Path $PackageRoot 'config.json') -Raw | ConvertFrom-Json
}
Test-Config $config

$pythonBase = Find-MachinePython
if (-not $pythonBase) { $pythonBase = Install-Python313 }
Write-Host "Using machine-wide Python: $pythonBase" -ForegroundColor Green

New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir, (Join-Path $DataDir 'logs'), (Join-Path $DataDir 'backups') | Out-Null
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    Copy-Item -LiteralPath (Join-Path $PackageRoot 'config.json') -Destination $ConfigPath
}
Set-DataDirectoryPermissions -Path $DataDir

# Stop an existing instance before replacing its files.
$existingService = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existingService -and $existingService.Status -ne 'Stopped') {
    Stop-Service -Name $ServiceName -Force
    (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
}

foreach ($file in @('agent.py','service.py','requirements.txt','config.example.json','README.md','VERSION.txt')) {
    $source = Join-Path $PackageRoot $file
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $InstallDir -Force }
}

$venvPython = Join-Path $InstallDir '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $venvPython)) {
    Write-Host 'Creating isolated Python virtual environment...'
    & $pythonBase -m venv (Join-Path $InstallDir '.venv')
    Assert-LastExitCode 'Creating virtual environment'
}
Write-Host 'Downloading/installing requirements from PyPI...'
& $venvPython -m pip install --disable-pip-version-check --upgrade pip
Assert-LastExitCode 'Upgrading pip'
& $venvPython -m pip install --disable-pip-version-check -r (Join-Path $InstallDir 'requirements.txt')
Assert-LastExitCode 'Installing requirements'
Install-Pywin32ServiceRuntime -VenvPython $venvPython

# Validate actual config/imports before registering anything.
Push-Location $InstallDir
try {
    & $venvPython -c 'from agent import load_config; c=load_config(); from zk import ZK; import requests, win32serviceutil; print("Config and dependencies OK for branch " + c["branch_id"])'
    Assert-LastExitCode 'Validating config and Python dependencies'
}
finally { Pop-Location }

# Re-register if already installed so the service points to this install location.
$existingService = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existingService) {
    Push-Location $InstallDir
    try {
        & $venvPython (Join-Path $InstallDir 'service.py') remove
        Assert-LastExitCode 'Removing previous service registration'
    }
    finally { Pop-Location }
}
Push-Location $InstallDir
try {
    & $venvPython (Join-Path $InstallDir 'service.py') --startup auto install
    Assert-LastExitCode 'Registering Windows Service'
}
finally { Pop-Location }
Set-Service -Name $ServiceName -StartupType Automatic
Start-Service -Name $ServiceName
Start-Sleep -Seconds 3
$finalService = Get-Service -Name $ServiceName
if ($finalService.Status -ne 'Running') { throw "Service did not reach Running state. Check $DataDir\logs\agent.log and Windows Event Viewer." }

$deviceReachable = Test-NetConnection -ComputerName ([string]$config.device_ip) -Port ([int]$config.device_port) -InformationLevel Quiet -WarningAction SilentlyContinue
if (-not $deviceReachable) { Write-Warning "Cannot reach device $($config.device_ip):$($config.device_port) from this PC. Service is installed; check LAN connectivity." }
if ([string]$config.api_url -match '^http://localhost(:|/)') {
    Write-Warning 'api_url uses localhost. This means the API must be running on THIS branch PC, not on another PC or your VPS.'
}

Write-Host ''
Write-Host 'Installation completed.' -ForegroundColor Green
Write-Host "Service: $ServiceName ($($finalService.Status))"
Write-Host "Branch:  $($config.branch_id)"
Write-Host "Device:  $($config.device_id) at $($config.device_ip):$($config.device_port)"
Write-Host "Config:  $ConfigPath"
Write-Host "DB:      $(Join-Path $DataDir 'agent.sqlite3')"
Write-Host "Logs:    $(Join-Path $DataDir 'logs\agent.log')"
