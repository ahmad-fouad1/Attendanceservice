# Pharmacy Attendance Collection Agent v2.0.0

A Windows Service that reads punches from a branch's ZKTeco fingerprint device and delivers them to
the central attendance API (`POST /api/v1/attendance/ingest`). One installer,
`AttendanceAgent-Setup.exe`, is used on every branch PC. Branch-specific settings live only in that
PC's `config.json`; nothing branch-specific is compiled into the binaries.

| | |
|---|---|
| Service name | `PharmacyAttendanceAgent` |
| Display name | Pharmacy Attendance Collection Agent |
| Account | `NT SERVICE\PharmacyAttendanceAgent` (virtual account, no password, no interactive logon needed) |
| Start type | Automatic (delayed start) |
| Recovery | restart after 60 s, restart after 60 s, then restart after 5 min; the failure counter resets after 1 day |
| Runtime | bundled Python 3.13 (PyInstaller one-directory build). Branch PCs do **not** need Python. |
| Service wrapper | WinSW 2.12.0 (`PharmacyAttendanceAgentService.exe` + `.xml`) |

## What has and has not been tested

**Executed (on the Windows development PC, not elevated):**

- 61 automated tests (`tests/`):
  - sync and delivery guarantees, config validation and DPAPI, SQLite backup and restore;
  - record-key parity with the real server validator, run in Node;
  - real-process tests for `run`, `stop`, `status`, single instance, kill and restart, invalid config and a corrupt database.
- `build.ps1` reruns the process tests against the frozen `AttendanceAgent.exe`.
- The Inno Setup script compiles, and every PowerShell script parses.

**NOT executed yet. You must run these on a real Windows PC before rolling out:**

- installing, starting, stopping or recovering the service through the Service Control Manager;
- the installer wizard, UAC, and silent install;
- update, automatic rollback, `rollback.ps1`, uninstall and reinstall;
- behaviour after a Windows restart.

`tests/windows/Invoke-ServiceAcceptanceTests.ps1` automates these checks (see [Testing](#testing)).
Run it on a test PC first, then on one branch, before installing on the other four.

## Files on a branch PC

```text
C:\Program Files\PharmacyAttendanceAgent\          read-only for the service
    AttendanceAgent.exe                            the agent (CLI + service entry point)
    PharmacyAttendanceAgentService.exe / .xml      WinSW wrapper and its definition
    _internal\                                     bundled Python runtime and libraries
    deploy\                                        install/update/uninstall/rollback scripts
    unins000.exe                                   Inno Setup uninstaller

C:\ProgramData\PharmacyAttendanceAgent\            ACL: SYSTEM, Administrators, service SID only
    config.json                                    branch configuration (token DPAPI-encrypted)
    agent.sqlite3                                  outbox of punches + checkpoints (never deleted by Setup)
    status.json                                    machine-readable health, refreshed every 60 s
    logs\agent.log                                 structured JSON log (5 MB x 10 files)
    logs\service\                                  WinSW log + captured stdout/stderr
    backups\                                       verified SQLite backups and replaced config files
    quarantine\                                    databases moved aside by "restore" (never deleted)
    rollback\app\                                  copy of the previous program version (made by updates)
```

The ACL on the data folder is protected (it does not inherit permissions). It grants Full Control to
SYSTEM and Administrators and Modify to the service SID. Ordinary users cannot read `config.json`
or the database.

## Building the installer (build PC only)

Prerequisites:

- 64-bit CPython **3.13** from python.org. Only the build PC needs it.
- Inno Setup 6, for example `winget install --id JRSoftware.InnoSetup -e --scope user`.
- Internet access on the first run, for PyPI and the WinSW download.

```powershell
cd "C:\path\to\Attendance project\agents\attendance-agent"
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

Options:

- `-Python <path>` uses a specific python.exe.
- `-IsccPath <path>` points to ISCC.exe.
- `-SkipTests` skips the automated tests.
- `-SkipInstaller` stops after the frozen build.

What the build does:

1. It creates `.build-venv` and installs the exact pins from `requirements-build.txt`. It fails if
   `pip freeze` differs from the pins in any way, which keeps builds reproducible.
2. It runs the test suite.
3. It freezes the agent with `AttendanceAgent.spec` into `dist\AttendanceAgent\`. It refuses to continue if a
   `config.json` ends up in the output, so credentials are never packaged.
4. It adds WinSW. The download is checked against the SHA-256 pinned in `build.ps1`:
   `05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA`. WinSW is unsigned and
   publishes no checksum, so this pin was recorded on first download (trust on first use). The
   cached copy is `packaging\bin\WinSW-x64.exe`.
5. It runs `self-test` and `version` on the frozen exe, then reruns the process tests against it.
6. It compiles `installer\AttendanceAgent.iss`.

The deployment kit is written to `output\`:

```text
AttendanceAgent-Setup.exe
AttendanceAgent-Setup.exe.sha256
install.ps1  update.ps1  uninstall.ps1  rollback.ps1  common.ps1
config.example.json
```

To change the version, edit both `version.py` and `VERSION.txt`. The build checks that they match.

## Per-branch configuration

The schema is the same as v1.x. The values below come from `config.example.json`:

| Key | Meaning |
|---|---|
| `branch_id` | Branch id exactly as registered on the server |
| `device_id` | Device id for this branch (for example `K30-BRANCH-01`) |
| `device_model` | Informational, for example `ZKTeco K30` |
| `device_ip`, `device_port` | Fingerprint device address (port normally 4370) |
| `device_comm_password` | Device comm key, `0` if none |
| `device_timeout_seconds` | TCP timeout for the device |
| `api_url` | Full ingest URL. It must be **https** unless the host is loopback (`localhost`/`127.0.0.1`) |
| `api_token` | Branch API token: at least 32 characters, with no spaces or control characters |
| `timezone` | IANA zone of the device clock, for example `Africa/Cairo` |
| `initial_lookback_hours` | How far back to read on the very first run |
| `overlap_hours` | How far behind the checkpoint each read restarts. Duplicates are harmless. |
| `batch_size` | Records per upload (1 to 500) |
| `http_timeout_seconds` | API request timeout |
| `clock_skew_warning_seconds` | Logs a warning when the device clock drifts more than this |
| `poll_interval_seconds` | Seconds between sync cycles |

**Getting the branch token.**

- Option 1: create the branch in the admin dashboard (or with `POST /api/v1/attendance/branches`).
  The server shows the generated token **once**, so copy it immediately.
- Option 2: generate your own random token of at least 32 characters and supply it when you create the branch.

The token in `config.json` must be the one the server holds for that branch.

The placeholders in `config.example.json` (`REPLACE_WITH_...`) are rejected deliberately, so an
unedited template cannot be installed. You can validate a file before installing it:

```powershell
& "C:\Program Files\PharmacyAttendanceAgent\AttendanceAgent.exe" check-config --config C:\temp\branch3.json
```

**Token protection.** During installation the plaintext token is replaced with
`DPAPI:<base64>` (Windows DPAPI, machine scope) and the file is written to the protected ProgramData
folder. This protects the token from ordinary users, from disk images taken off the PC, and from
copying `config.json` to another computer. It does **not** protect it from local
administrators or from code running as the service, because both can decrypt machine-scope DPAPI.
An encrypted config cannot be moved to another PC. Install a fresh plaintext config there instead.

## Installing on a branch PC

The PC must reach the fingerprint device on TCP 4370 and reach the API URL.

### Interactive

1. Run `AttendanceAgent-Setup.exe` and approve the UAC prompt.
2. On a new PC, enter the branch ID, device ID, device IP, port, comm password, API URL and token.
   Each page is validated when you click Next.
3. Setup then:
   - creates the folders and applies the ACLs;
   - writes `config.json` with the encrypted token;
   - runs `diagnose`, which checks that the API accepts the token (with a no-op request that stores
     nothing) and that the device answers;
   - registers the service, starts it, and waits until `status` reports it running.

   If `diagnose` finds a problem, you see a warning and can still finish. This lets you install before the device is
   wired, for example. Any failure to register or start the service is reported with its cause.

If a configuration already exists, Setup asks whether to **keep it (the default)** or replace it. If you
replace it, you confirm first and the old file is copied to `backups\config-<time>.json`.

### Silent (for remote or scripted deployment)

Prepare one plaintext config per branch from `config.example.json`, then from an elevated PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ConfigFile C:\temp\branch3.json
```

This is equivalent to:

```powershell
.\AttendanceAgent-Setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG="C:\temp\setup.log" /CONFIGFILE="C:\temp\branch3.json"
```

Rules for the silent install:

- A silent install on a PC without a configuration requires `/CONFIGFILE`.
- An existing configuration is **never** replaced unless you also pass `/REPLACECONFIG` (with `install.ps1`, `-ReplaceConfig`). In that
  case the old file is backed up first. If you pass `/CONFIGFILE` without it, the file is ignored and
  Setup logs a warning.
- Setup does not delete the plaintext file you pass. **Delete it yourself after installing**, because it contains the token.

### Rolling out to the 5 branches

1. Build once, then copy the `output\` folder to each PC (or to a share). Check the `.sha256`.
2. Make `branch1.json` … `branch5.json`, each with its own `branch_id`, `device_id`, `device_ip`
   and token, and the same `api_url`.
3. Install on **one** branch. Then run `AttendanceAgent.exe status` and confirm the records show up in the dashboard.
4. Repeat on the remaining branches. Delete each plaintext JSON afterwards.

### Moving from version 1.x

If Setup finds the v1.x service (`AttendanceAgent`), it asks before stopping it. Then it stops the v1.x service and
sets it to **Disabled**; it does not delete it. With no v2 config present, Setup offers to keep
the v1.x settings. It copies `C:\ProgramData\AttendanceAgent\config.json` and `agent.sqlite3` into the new
data folder and encrypts the token. The original v1.x files are left untouched.

Once v2 is confirmed working, you can remove the old service with `legacy\uninstall.ps1` from the
source tree. The pending v1.x records are carried over in the copied database, and records already sent
again are absorbed by server-side idempotency.

## Checking a branch

```powershell
$agent = "C:\Program Files\PharmacyAttendanceAgent\AttendanceAgent.exe"
Get-Service PharmacyAttendanceAgent
& $agent status                 # exit 0 healthy, 1 degraded, 2 not running / stale
& $agent diagnose               # tests API token + device; sends no attendance data
Get-Content "$env:ProgramData\PharmacyAttendanceAgent\logs\agent.log" -Tail 50
```

`status` prints `status.json` with a verdict:

- `healthy`: the process is running and the last cycle succeeded.
- `degraded`: the process is running but recent cycles failed. `lastError.phase` says whether the failure was at the `device` or the `api`.
- `stale`: the process is running but has not reported for 15 minutes.
- `not-running`.

The output also includes the number of pending records, the last success time and counts.

## Updating

Run the newer `AttendanceAgent-Setup.exe` on the PC, interactively or with `update.ps1`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\update.ps1
```

1. Setup stops the service and waits for a graceful stop.
2. It writes a verified backup, `backups\agent-preupdate-<time>.sqlite3`.
3. It copies the current program folder to `ProgramData\...\rollback\app`.
4. It replaces the binaries. `config.json`, the database, logs and backups are never touched.
5. It re-applies the ACLs, re-registers the service, starts it and verifies it.
6. **Automatic rollback.** If the new version fails to start, Setup restores the previous binaries
   from `rollback\app`, restarts the old version, and exits with code **21**.

### Manual rollback

To go back to the previous binaries later:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\PharmacyAttendanceAgent\deploy\rollback.ps1"
```

Limitation: this restores the binaries only. "Apps & features" still shows the newer version number
until you run that version's Setup again.

### Restoring the database

Only needed after corruption or operator error:

```powershell
& $agent backup                                   # take a fresh backup first
Stop-Service PharmacyAttendanceAgent
& $agent restore --file "C:\ProgramData\PharmacyAttendanceAgent\backups\agent-daily-....sqlite3" --confirm
Start-Service PharmacyAttendanceAgent
```

`restore` checks the backup's integrity. It moves the current database into `quarantine\` and
never deletes it. Records re-read from the device after a restore are deduplicated by the server.

**Backup retention:** 14 daily, 10 pre-update, 20 manual and 10 pre-restore backups.

## Uninstalling

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

You can also use "Apps & features". Uninstalling stops and removes the service and deletes `C:\Program Files\PharmacyAttendanceAgent`.
`C:\ProgramData\PharmacyAttendanceAgent` (the config, database, logs and backups) is **kept**.

If you reinstall later, Setup finds the kept configuration and carries on from the saved
checkpoint and pending records. To wipe a PC completely, delete the ProgramData folder by hand
after you have confirmed that no records are pending (`status` → `pendingRecords: 0`).

## Delivery guarantees

- **The device is never cleared.** The agent only reads attendance logs. It never calls
  `clear_attendance`, `clear_data` or `delete_user`, and a test enforces this.
- **At-least-once delivery.** Each punch is written to the local SQLite outbox before any upload.
  A record is marked delivered only after the API answers HTTP 2xx with `{"ok": true, ...}`, which the
  server sends after it commits the batch. On timeouts, 5xx responses, malformed replies, 401/403 or network loss, the record
  stays pending and is retried on the next cycle.
- **Server-side idempotency.** Each record has a `recordKey`: the SHA-256 of its canonical fields. It is
  byte-compatible with the server validator, which a test checks in Node. Re-sent records count
  as `duplicates`, so a lost acknowledgement or overlapping re-reads never create double punches.
- **Crash safety.** SQLite runs in WAL mode and every step is transactional. A crash or power loss at any point
  leads to a retry, never to loss. The checkpoint advances only after a successful device read.

## Exit codes

**`AttendanceAgent-Setup.exe`:**

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Setup failed to initialize, for example a missing `/CONFIGFILE` |
| 2 | Cancelled by the user before installation |
| 3 | Fatal error while preparing |
| 4 | Fatal error during installation |
| 5 | Cancelled by the user during installation |
| 6 | Terminated |
| 7 | Preparing to install failed, for example the old service would not stop or a backup failed. Nothing was changed. |
| 8 | Preparing failed and a restart is required |
| 20 | Files were installed but the configuration, service registration or start failed. See the log. |
| 21 | The update failed and the previous version was restored and restarted |

**`AttendanceAgent.exe`:**

| Code | Meaning |
|---|---|
| 0 | OK (for `status`, healthy) |
| 1 | Failure (for `status`, degraded) |
| 2 | Configuration error (for `status`, not running or stale) |
| 3 | Database error, for example a corrupt or unreadable `agent.sqlite3` |
| 4 | Another instance is running (the service is running, or a maintenance command is blocked) |
| 5 | `install-config` refused to overwrite an existing config |

**CLI commands:**

- `run` (service), `once`, `stop`, `status`, `check-config [--config]`;
- `install-config --source [--replace]`, `protect-config`, `migrate-legacy`;
- `backup [--reason]`, `restore --file --confirm`, `diagnose [--skip-device]`, `self-test`, `version`.

## Troubleshooting

| Symptom | Check |
|---|---|
| `status` shows `degraded`, `lastError.phase = device` | Ping `device_ip`, check that port 4370 is open and that `device_comm_password` is right, then run `diagnose`. Pending records still upload. |
| `degraded`, phase `api`, HTTP 401 | The token is wrong, or the server holds a different token for this branch. Rerun Setup, choose **Replace**, and enter the right token. |
| `degraded`, phase `api`, timeout or connection error | Internet, firewall or `api_url`. Records are kept and sent once the connection returns. |
| Service starts, then stops | `logs\service\*.err.log` and `logs\agent.log`. Exit code 2 means a configuration problem (run `check-config`). Exit code 3 means a database problem (use `restore`). |
| `CryptUnprotectData failed` | The config was copied from another PC. Install a fresh plaintext config on this PC. |
| Clock skew warnings | Set the device clock. Timestamps are converted with `timezone`, so a wrong device clock means wrong punch times. |

## Testing

Source tests, run on any Windows PC with the build venv:

```powershell
.\.build-venv\Scripts\python.exe -m pytest tests -q
```

The record-key parity test needs `node` and the compiled API (`apps\api\dist`). It is skipped
if either is missing. Set `$env:AGENT_EXE` to a frozen `AttendanceAgent.exe` to run
`tests\test_process.py` against it.

The Windows service acceptance test is destructive to the agent's installation on that PC, so use a
test PC or a VM. It needs an elevated PowerShell and a test config that points to a reachable (test) API:

```powershell
.\tests\windows\Invoke-ServiceAcceptanceTests.ps1 -Setup .\output\AttendanceAgent-Setup.exe -ConfigFile C:\temp\test-branch.json -Force
# then restart Windows, do NOT log in for a few minutes, log in and run:
.\tests\windows\Invoke-ServiceAcceptanceTests.ps1 -Phase AfterReboot -Force
```

The full phase covers:

- install, service account, start type and recovery settings;
- ACLs and the DPAPI-protected token;
- a graceful stop, a restart, and crash recovery (it kills the process and waits for SCM to restart it);
- an update that keeps the config, writes a backup and keeps a rollback copy;
- `rollback.ps1`;
- an uninstall that keeps data, and a reinstall that reuses the config.

The after-reboot phase checks that the service started on boot without anyone logging in.

## Source layout

```text
agent.py           device read, SQLite outbox, upload, config validation (sync logic from v1.x, made path-independent)
main.py            CLI / service entry point, exit codes, status, graceful stop
instance.py        single-instance lock and stop-request file
status.py          atomic status.json writer
maintenance.py     backups, restore with quarantine, config install, legacy migration
dpapi.py           DPAPI protect/unprotect for api_token
version.py         __version__ (keep in sync with VERSION.txt)
AttendanceAgent.spec                      PyInstaller definition
packaging\PharmacyAttendanceAgentService.xml   WinSW definition
installer\AttendanceAgent.iss             Inno Setup script
deploy\*.ps1                              install / update / uninstall / rollback helpers
build.ps1                                 reproducible build
tests\                                    automated tests (+ tests\windows acceptance script)
legacy\                                   v1.x scripts and README, kept for reference and v1 removal
```
