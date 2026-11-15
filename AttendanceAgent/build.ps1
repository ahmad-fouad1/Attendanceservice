#Requires -Version 5.1
<#
.SYNOPSIS
  Reproducible build of AttendanceAgent-Setup.exe.

.DESCRIPTION
  1. Creates/reuses .build-venv from a 64-bit CPython 3.13 and installs the exact pins in
     requirements-build.txt, then verifies the environment matches the pins exactly.
  2. Runs the automated tests against the source.
  3. Freezes the agent with PyInstaller (one-directory build, bundled Python runtime).
  4. Adds WinSW 2.12.0 (SHA-256 pinned) as PharmacyAttendanceAgentService.exe.
  5. Smoke-tests the frozen executable and runs the process tests against it.
  6. Compiles installer\AttendanceAgent.iss with Inno Setup 6 into output\AttendanceAgent-Setup.exe.

  Nothing here needs administrator rights. The build machine needs Python 3.13 (64-bit),
  Inno Setup 6, and internet access for the first run (PyPI and GitHub).
#>
[CmdletBinding()]
param(
    [string]$Python = '',
    [string]$IsccPath = '',
    [switch]$SkipTests,
    [switch]$SkipInstaller
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = $PSScriptRoot
$Venv = Join-Path $Root '.build-venv'
$VenvPython = Join-Path $Venv 'Scripts\python.exe'
$DistRoot = Join-Path $Root 'dist'
$Dist = Join-Path $DistRoot 'AttendanceAgent'
$WorkDir = Join-Path $Root 'build'
$OutputDir = Join-Path $Root 'output'
$WinSWVersion = '2.12.0'
$WinSWUrl = "https://github.com/winsw/winsw/releases/download/v$WinSWVersion/WinSW-x64.exe"
# WinSW publishes no checksum and the binary is unsigned. This is the SHA-256 of the official
# v2.12.0 WinSW-x64.exe release asset (18,243,033 bytes) recorded on first download.
$WinSWSha256 = '05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA'
$WinSWCache = Join-Path $Root 'packaging\bin\WinSW-x64.exe'
$ServiceBaseName = 'PharmacyAttendanceAgentService'

function Invoke-Native {
    param([Parameter(Mandatory)][string]$Activity, [Parameter(Mandatory)][scriptblock]$Command)
    Write-Host "==> $Activity"
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Activity failed with exit code $LASTEXITCODE." }
}

function Get-PythonInfo([string]$Executable) {
    try {
        $out = & $Executable -c "import sys,struct;print('%d.%d|%d|%s' % (sys.version_info[0],sys.version_info[1],struct.calcsize('P')*8,sys.executable))" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
        $parts = ([string]($out | Select-Object -Last 1)).Trim().Split('|')
        return [pscustomobject]@{ Version = $parts[0]; Bits = [int]$parts[1]; Path = $parts[2] }
    } catch { return $null }
}

function Resolve-BasePython {
    $candidates = @()
    if ($Python) { $candidates += $Python }
    $py = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($py) {
        $p = & $py.Source -3.13 -c "import sys;print(sys.executable)" 2>$null
        if ($LASTEXITCODE -eq 0 -and $p) { $candidates += ([string]$p).Trim() }
    }
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313\python.exe')
    $candidates += (Join-Path $env:ProgramFiles 'Python313\python.exe')
    $cmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    foreach ($c in $candidates) {
        if (-not $c -or -not (Test-Path -LiteralPath $c)) { continue }
        $info = Get-PythonInfo $c
        if ($info -and $info.Version -eq '3.13' -and $info.Bits -eq 64) { return $info.Path }
    }
    throw 'A 64-bit CPython 3.13 is required on the BUILD machine (not on branch PCs). Install it from python.org or pass -Python <path>.'
}

function Read-Pins([string]$Path) {
    $pins = @{}
    foreach ($line in Get-Content -LiteralPath $Path) {
        $l = $line.Trim()
        if (-not $l -or $l.StartsWith('#')) { continue }
        if ($l.StartsWith('-r ')) {
            $nested = Read-Pins (Join-Path (Split-Path -Parent $Path) $l.Substring(3).Trim())
            foreach ($k in $nested.Keys) { $pins[$k] = $nested[$k] }
            continue
        }
        if ($l -notmatch '^([A-Za-z0-9_.\-]+)==([^\s;#]+)$') { throw "Unpinned requirement in ${Path}: $l" }
        $pins[($Matches[1].ToLowerInvariant() -replace '[_.]', '-')] = $Matches[2]
    }
    return $pins
}

function Find-Iscc {
    $candidates = @()
    if ($IsccPath) { $candidates += $IsccPath }
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe') }
    $candidates += (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
    $cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    foreach ($c in $candidates) { if ($c -and (Test-Path -LiteralPath $c)) { return $c } }
    throw 'Inno Setup 6 (ISCC.exe) was not found. Install it (for example: winget install --id JRSoftware.InnoSetup -e --scope user) or pass -IsccPath.'
}

$Version = ([regex]::Match((Get-Content -Raw -LiteralPath (Join-Path $Root 'version.py')), '__version__\s*=\s*"([^"]+)"')).Groups[1].Value
if (-not $Version) { throw 'Could not read __version__ from version.py.' }
$fileVersion = (Get-Content -Raw -LiteralPath (Join-Path $Root 'VERSION.txt')).Trim()
if ($fileVersion -ne $Version) { throw "VERSION.txt ($fileVersion) does not match version.py ($Version)." }
Write-Host "Building Pharmacy Attendance Agent $Version"

# --- 1. Build environment -------------------------------------------------------------
$venvInfo = if (Test-Path -LiteralPath $VenvPython) { Get-PythonInfo $VenvPython } else { $null }
if (-not $venvInfo -or $venvInfo.Version -ne '3.13' -or $venvInfo.Bits -ne 64) {
    if (Test-Path -LiteralPath $Venv) { throw "$Venv exists but is not a working 64-bit Python 3.13 venv. Rename or remove it, then rerun." }
    $base = Resolve-BasePython
    Invoke-Native "Creating build venv from $base" { & $base -m venv $Venv }
}
Invoke-Native 'Installing pinned build requirements' {
    & $VenvPython -m pip install --disable-pip-version-check --require-virtualenv --no-input -r (Join-Path $Root 'requirements-build.txt')
}

$pins = Read-Pins (Join-Path $Root 'requirements-build.txt')
$installed = @{}
foreach ($line in (& $VenvPython -m pip freeze --disable-pip-version-check --exclude-editable)) {
    if ($line -match '^([A-Za-z0-9_.\-]+)==(.+)$') { $installed[($Matches[1].ToLowerInvariant() -replace '[_.]', '-')] = $Matches[2] }
}
$drift = @()
foreach ($k in $pins.Keys) { if ($installed[$k] -ne $pins[$k]) { $drift += "$k expected $($pins[$k]) found $($installed[$k])" } }
foreach ($k in $installed.Keys) { if (-not $pins.ContainsKey($k)) { $drift += "$k==$($installed[$k]) is installed but not pinned" } }
if ($drift.Count) { throw "Build environment does not match requirements-build.txt:`n  $($drift -join "`n  ")" }
Write-Host 'Build environment matches the pinned requirements exactly.'

# --- 2. Source tests ------------------------------------------------------------------
if (-not $SkipTests) {
    Invoke-Native 'Running automated tests (source)' { & $VenvPython -m pytest (Join-Path $Root 'tests') -q -p no:cacheprovider }
}

# --- 3. Freeze --------------------------------------------------------------------------
if (Test-Path -LiteralPath $Dist) { Remove-Item -LiteralPath $Dist -Recurse -Force }
Invoke-Native 'Freezing with PyInstaller' {
    & $VenvPython -m PyInstaller --noconfirm --clean --distpath $DistRoot --workpath $WorkDir (Join-Path $Root 'AttendanceAgent.spec')
}
if (-not (Test-Path -LiteralPath (Join-Path $Dist 'AttendanceAgent.exe'))) { throw 'PyInstaller did not produce AttendanceAgent.exe.' }
if (Get-ChildItem -LiteralPath $Dist -Recurse -Filter 'config.json' -File) { throw 'A config.json ended up in the build output; refusing to package credentials.' }

# --- 4. WinSW ----------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $WinSWCache)) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $WinSWCache) | Out-Null
    Write-Host "==> Downloading WinSW $WinSWVersion"
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri $WinSWUrl -OutFile "$WinSWCache.download"
    Move-Item -LiteralPath "$WinSWCache.download" -Destination $WinSWCache -Force
}
$actual = (Get-FileHash -LiteralPath $WinSWCache -Algorithm SHA256).Hash
if ($actual -ne $WinSWSha256) {
    throw "WinSW checksum mismatch: expected $WinSWSha256, got $actual. Delete $WinSWCache only if you trust a fresh download."
}
Copy-Item -LiteralPath $WinSWCache -Destination (Join-Path $Dist "$ServiceBaseName.exe") -Force
Copy-Item -LiteralPath (Join-Path $Root "packaging\$ServiceBaseName.xml") -Destination (Join-Path $Dist "$ServiceBaseName.xml") -Force
foreach ($f in 'config.example.json', 'README.md', 'VERSION.txt') {
    Copy-Item -LiteralPath (Join-Path $Root $f) -Destination (Join-Path $Dist $f) -Force
}
Copy-Item -LiteralPath (Join-Path $Root 'deploy') -Destination (Join-Path $Dist 'deploy') -Recurse -Force

# --- 5. Frozen smoke tests ----------------------------------------------------------
$exe = Join-Path $Dist 'AttendanceAgent.exe'
$smokeDir = Join-Path ([IO.Path]::GetTempPath()) ("attendance-agent-smoke-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $smokeDir | Out-Null
$previousDataDir = $env:PHARMACY_ATTENDANCE_DATA_DIR
try {
    $env:PHARMACY_ATTENDANCE_DATA_DIR = $smokeDir
    $reported = (& $exe version | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0 -or ([string]$reported).Trim() -ne $Version) { throw "Frozen 'version' returned '$reported' (exit $LASTEXITCODE)." }
    $selfTest = (& $exe self-test) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "Frozen self-test failed:`n$selfTest" }
    if (-not ($selfTest | ConvertFrom-Json).frozen) { throw 'self-test did not run from the frozen build.' }
    Write-Host 'Frozen executable self-test passed.'
    & (Join-Path $Dist "$ServiceBaseName.exe") version
    if ($LASTEXITCODE -ne 0) { throw 'WinSW could not load its XML definition.' }
} finally {
    $env:PHARMACY_ATTENDANCE_DATA_DIR = $previousDataDir
    Remove-Item -LiteralPath $smokeDir -Recurse -Force -ErrorAction SilentlyContinue
}
if (-not $SkipTests) {
    $env:AGENT_EXE = $exe
    try {
        Invoke-Native 'Running process tests against the frozen executable' {
            & $VenvPython -m pytest (Join-Path $Root 'tests\test_process.py') -q -p no:cacheprovider
        }
    } finally { Remove-Item Env:\AGENT_EXE -ErrorAction SilentlyContinue }
}

# --- 6. Installer ------------------------------------------------------------------------
if ($SkipInstaller) { Write-Host "Skipped installer. Frozen build: $Dist"; return }
$iscc = Find-Iscc
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
Invoke-Native 'Compiling AttendanceAgent-Setup.exe' {
    & $iscc /Qp "/DAppVersion=$Version" "/DSourceDir=$Dist" "/O$OutputDir" (Join-Path $Root 'installer\AttendanceAgent.iss')
}
$setup = Join-Path $OutputDir 'AttendanceAgent-Setup.exe'
$hash = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
"$hash  AttendanceAgent-Setup.exe" | Set-Content -LiteralPath (Join-Path $OutputDir 'AttendanceAgent-Setup.exe.sha256') -Encoding ASCII
# output\ is the deployment kit: Setup.exe, the deploy scripts next to it, and a config template.
Copy-Item -Path (Join-Path $Root 'deploy\*.ps1') -Destination $OutputDir -Force
Copy-Item -LiteralPath (Join-Path $Root 'config.example.json') -Destination $OutputDir -Force
Write-Host "Built $setup"
Write-Host "SHA-256 $hash"
