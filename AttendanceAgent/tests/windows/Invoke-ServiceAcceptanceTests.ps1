#Requires -Version 5.1
<#
.SYNOPSIS
  Service-level acceptance tests for AttendanceAgent-Setup.exe. Run on a TEST PC as administrator.

.DESCRIPTION
  These checks need a real Windows service and administrator rights, so they are not part of the
  automated pytest suite. The script installs, crashes, updates, uninstalls, and reinstalls the
  PharmacyAttendanceAgent service on this PC. Point the config at a test API and test device;
  do not run it on a production branch PC.

  Phase Full (default):
    install from /CONFIGFILE, service account / start mode / recovery settings, data-folder ACL,
    DPAPI token, health, graceful stop, crash recovery by SCM, in-place update with backup and
    rollback copy, uninstall keeps data, reinstall reuses the kept configuration.
  Phase AfterReboot:
    run after restarting Windows: the service started at boot without anyone logging on.

.EXAMPLE
  .\Invoke-ServiceAcceptanceTests.ps1 -Setup ..\..\output\AttendanceAgent-Setup.exe -ConfigFile C:\test\config.json -Force
  # restart Windows, do not log on for a few minutes, then:
  .\Invoke-ServiceAcceptanceTests.ps1 -Phase AfterReboot
#>
[CmdletBinding()]
param(
    [ValidateSet('Full', 'AfterReboot')][string]$Phase = 'Full',
    [string]$Setup = '',
    [string]$ConfigFile = '',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ServiceName = 'PharmacyAttendanceAgent'
$ServiceSid = 'S-1-5-80-2644866710-761362957-4180042961-2981732782-773661899'
$ProgramFilesDir = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$AppDir = Join-Path $ProgramFilesDir 'PharmacyAttendanceAgent'
$DataDir = Join-Path $env:ProgramData 'PharmacyAttendanceAgent'
$AgentExe = Join-Path $AppDir 'AttendanceAgent.exe'
$ConfigPath = Join-Path $DataDir 'config.json'
$Results = New-Object System.Collections.Generic.List[object]
$LogDir = Join-Path $env:TEMP 'PharmacyAttendanceAgent-acceptance'
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

function Check([string]$Name, [scriptblock]$Test) {
    try {
        $detail = & $Test
        $Results.Add([pscustomobject]@{ Result = 'PASS'; Check = $Name; Detail = [string]$detail })
        Write-Host "PASS  $Name $detail" -ForegroundColor Green
    } catch {
        $Results.Add([pscustomobject]@{ Result = 'FAIL'; Check = $Name; Detail = $_.Exception.Message })
        Write-Host "FAIL  $Name - $($_.Exception.Message)" -ForegroundColor Red
    }
}

function Assert-True([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }

function Invoke-Setup([string[]]$Arguments, [string]$Name) {
    $log = Join-Path $LogDir "$Name.log"
    $all = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$log`"") + $Arguments
    $p = Start-Process -FilePath $Setup -ArgumentList $all -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "Setup exit code $($p.ExitCode); log $log" }
    "log $log"
}

function Get-AgentStatus {
    $out = (& $AgentExe status) -join "`n"
    [pscustomobject]@{ Code = $LASTEXITCODE; Data = ($out | ConvertFrom-Json) }
}

function Wait-Healthy([int]$Seconds = 150) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    do {
        $s = Get-AgentStatus
        if ($s.Code -le 1) { return $s }
        Start-Sleep -Seconds 3
    } while ((Get-Date) -lt $deadline)
    throw "Agent not running after $Seconds s (status exit $($s.Code), state $($s.Data.state))"
}

function Get-AgentProcess {
    Get-CimInstance Win32_Process -Filter "Name='AttendanceAgent.exe'" |
        Where-Object { $_.ExecutablePath -eq $AgentExe -and $_.CommandLine -match '\brun\b' }
}

function Get-Events {
    $log = Join-Path $DataDir 'logs\agent.log'
    Get-Content -LiteralPath $log -Encoding UTF8 | ForEach-Object {
        try { $_ | ConvertFrom-Json } catch { $null }
    } | Where-Object { $_ }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run from an elevated PowerShell.'
}

if ($Phase -eq 'AfterReboot') {
    $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
    Check 'service running after reboot' {
        $svc = Get-Service $ServiceName
        Assert-True ($svc.Status -eq 'Running') "service is $($svc.Status)"
        $s = Wait-Healthy
        "health $($s.Data.health)"
    }
    Check 'agent started after this boot' {
        $started = [datetime]::Parse((Get-AgentStatus).Data.startedAtUtc).ToUniversalTime()
        Assert-True ($started -gt $boot) "startedAtUtc $started is before boot $boot"
        "booted $boot, agent started $started"
    }
    Check 'started without an interactive logon' {
        $sessions = @(Get-CimInstance Win32_LogonSession -Filter 'LogonType=2 OR LogonType=10' |
            Where-Object { $_.StartTime -and $_.StartTime.ToUniversalTime() -lt [datetime]::Parse((Get-AgentStatus).Data.startedAtUtc).ToUniversalTime() })
        Assert-True ($sessions.Count -eq 0) 'an interactive logon happened before the agent started; wait at the logon screen next time'
        'no interactive logon before the agent started'
    }
} else {
    if (-not $Force) { throw 'This installs and removes the service on this PC. Re-run with -Force on a TEST PC.' }
    if (-not (Test-Path -LiteralPath $Setup)) { throw 'Pass -Setup <path to AttendanceAgent-Setup.exe>.' }
    if (-not (Test-Path -LiteralPath $ConfigFile)) { throw 'Pass -ConfigFile <test config.json>.' }
    $Setup = (Resolve-Path -LiteralPath $Setup).Path
    $ConfigFile = (Resolve-Path -LiteralPath $ConfigFile).Path
    $replace = if (Test-Path -LiteralPath $ConfigPath) { @('/REPLACECONFIG') } else { @() }

    Check 'install from /CONFIGFILE' { Invoke-Setup (@("/CONFIGFILE=`"$ConfigFile`"") + $replace) 'install' }
    Check 'service account, start mode, recovery' {
        $svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'"
        Assert-True ($svc.StartName -eq "NT SERVICE\$ServiceName") "account is $($svc.StartName)"
        Assert-True ($svc.StartMode -eq 'Auto') "start mode is $($svc.StartMode)"
        Assert-True ([bool]$svc.DelayedAutoStart) 'delayed auto start is off'
        $failure = (& sc.exe qfailure $ServiceName) -join ' '
        Assert-True (([regex]::Matches($failure, 'RESTART')).Count -ge 3) "failure actions: $failure"
        "$($svc.StartName), Auto (delayed), 3 restart actions"
    }
    Check 'data folder ACL' {
        $acl = Get-Acl -LiteralPath $DataDir
        Assert-True $acl.AreAccessRulesProtected 'inheritance from ProgramData is still enabled'
        $sids = $acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique
        $unexpected = $sids | Where-Object { $_ -notin @('S-1-5-18', 'S-1-5-32-544', $ServiceSid) }
        Assert-True (-not $unexpected) "unexpected principals: $($unexpected -join ', ')"
        "only SYSTEM, Administrators, service SID"
    }
    Check 'token stored with DPAPI' {
        $token = (Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json).api_token
        Assert-True ($token -like 'DPAPI:*') 'api_token is plaintext'
        'DPAPI:...'
    }
    Check 'agent healthy as a service' { $s = Wait-Healthy; "health $($s.Data.health), pending $($s.Data.pending_records)" }

    Check 'graceful stop' {
        Stop-Service $ServiceName
        (Get-Service $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromMinutes(2))
        $s = Get-AgentStatus
        Assert-True ($s.Data.state -eq 'stopped') "state is $($s.Data.state) (not a graceful stop)"
        Assert-True ((Get-Events | Select-Object -Last 20).event -contains 'agent_stopped') 'no agent_stopped event'
        'state stopped, agent_stopped logged'
    }
    Check 'service restart' { Start-Service $ServiceName; $s = Wait-Healthy; "pid $($s.Data.pid)" }

    Check 'crash recovery by the Service Control Manager' {
        $before = Get-AgentProcess
        Assert-True ($null -ne $before) 'agent process not found'
        Stop-Process -Id $before.ProcessId -Force
        $deadline = (Get-Date).AddSeconds(180)
        do {
            Start-Sleep -Seconds 5
            $after = Get-AgentProcess
        } while ((-not $after -or $after.ProcessId -eq $before.ProcessId) -and (Get-Date) -lt $deadline)
        Assert-True ($after -and $after.ProcessId -ne $before.ProcessId) 'service was not restarted within 180 s'
        $s = Wait-Healthy
        "pid $($before.ProcessId) killed, restarted as $($after.ProcessId)"
    }

    $configHash = (Get-FileHash -LiteralPath $ConfigPath).Hash
    Check 'update in place keeps config and data' {
        $backupsBefore = @(Get-ChildItem (Join-Path $DataDir 'backups') -Filter 'agent-preupdate-*.sqlite3' -ErrorAction SilentlyContinue).Count
        Invoke-Setup @() 'update' | Out-Null
        Assert-True ((Get-FileHash -LiteralPath $ConfigPath).Hash -eq $configHash) 'config.json changed during update'
        if (Test-Path (Join-Path $DataDir 'agent.sqlite3')) {
            $backupsAfter = @(Get-ChildItem (Join-Path $DataDir 'backups') -Filter 'agent-preupdate-*.sqlite3').Count
            Assert-True ($backupsAfter -gt $backupsBefore) 'no pre-update database backup'
        }
        Assert-True (Test-Path (Join-Path $DataDir 'rollback\app\AttendanceAgent.exe')) 'no rollback copy'
        $s = Wait-Healthy
        "health $($s.Data.health)"
    }
    Check 'manual rollback script' {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $AppDir 'deploy\rollback.ps1')
        Assert-True ($LASTEXITCODE -le 1) "rollback.ps1 exit $LASTEXITCODE"
        'restored and running'
    }

    Check 'uninstall keeps data' {
        $uninstaller = Get-ChildItem -LiteralPath $AppDir -Filter 'unins*.exe' | Select-Object -Last 1
        $p = Start-Process -FilePath $uninstaller.FullName -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
        $deadline = (Get-Date).AddSeconds(120)
        while (((Get-Service $ServiceName -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $AgentExe)) -and (Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 2
        }
        Assert-True (-not (Get-Service $ServiceName -ErrorAction SilentlyContinue)) 'service still registered'
        Assert-True (-not (Test-Path -LiteralPath $AgentExe)) 'program files still present'
        Assert-True (Test-Path -LiteralPath $ConfigPath) 'config.json was removed'
        Assert-True ((Get-FileHash -LiteralPath $ConfigPath).Hash -eq $configHash) 'config.json changed'
        "uninstaller exit $($p.ExitCode); data kept"
    }
    Check 'reinstall reuses the kept configuration' {
        Invoke-Setup @() 'reinstall' | Out-Null
        Assert-True ((Get-FileHash -LiteralPath $ConfigPath).Hash -eq $configHash) 'config.json changed'
        $s = Wait-Healthy
        "health $($s.Data.health)"
    }
    Write-Host ''
    Write-Host 'Next: restart Windows, leave it at the logon screen for 5 minutes, then run with -Phase AfterReboot.'
}

Write-Host ''
$Results | Format-Table -AutoSize -Wrap | Out-Host
$failed = @($Results | Where-Object Result -eq 'FAIL').Count
Write-Host "$($Results.Count - $failed) passed, $failed failed. Setup logs: $LogDir"
exit [int]($failed -gt 0)
