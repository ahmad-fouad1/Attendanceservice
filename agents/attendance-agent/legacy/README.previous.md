# Pharmacy Attendance Agent — Windows deployment package

This package deploys the existing ZKTeco attendance agent as a Windows Service. It is designed to be copied to each branch PC and installed using one elevated PowerShell command.

## What this package does

- Uses Python 3.11 and creates an isolated `.venv` under `C:\Program Files\AttendanceAgent`.
- Downloads packages listed in `requirements.txt` from PyPI.
- Installs the existing `AttendanceAgent` Windows Service using `pywin32`.
- Creates a branch-specific `config.json` under `C:\ProgramData\AttendanceAgent` when one does not already exist.
- Keeps the SQLite outbox and rotating logs under `C:\ProgramData\AttendanceAgent`.
- Preserves existing config and database files on reinstall/update.
- Does not clear attendance records from the fingerprint device.

## Prerequisites

- Windows 10/11 or Windows Server.
- 64-bit Python 3.11 installed **for all users** (preferably under `C:\Program Files\Python311`) and available through `py -3.11` or `python.exe`. A per-user Anaconda/Python under `C:\Users\...` is not suitable for a LocalSystem service.
- Internet access to download Python packages from PyPI.
- A Windows account with local Administrator privileges for installation.
- Network access from the branch PC to the ZKTeco device on TCP port 4370.
- The provisioned HTTPS API URL and branch-specific bearer token.

The installer does not silently install Python itself. Install 64-bit Python 3.11 first from https://www.python.org/downloads/windows/ and enable the Python Launcher. Choose the installer option **Install for all users**. This keeps the interpreter and `python311.dll` accessible to the Windows Service running as LocalSystem.

## One-command first installation

1. Extract this package to a local folder, for example `C:\AttendanceAgent-Setup`.
2. Open PowerShell **as Administrator**.
3. Run this command, replacing the branch values and API URL with the values provided by your system administrator:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\AttendanceAgent-Setup\install.ps1" -BranchId "BRANCH_001" -DeviceId "K30-BRANCH-01" -DeviceIp "192.168.1.201" -ApiUrl "https://attendance.example.com/api/v1/attendance/ingest"
```

The installer prompts securely for the branch API bearer token. The token is stored in the protected ProgramData configuration file; it is not included in the command line or deployment ZIP.

If `DeviceId` is omitted, the installer uses `K30-<BranchId>`. `DevicePort` defaults to 4370 and `PollIntervalSeconds` defaults to 300 (five minutes).

Example with a different polling interval:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\AttendanceAgent-Setup\install.ps1" -BranchId "BRANCH_002" -DeviceIp "192.168.1.202" -ApiUrl "https://attendance.example.com/api/v1/attendance/ingest" -PollIntervalSeconds 600
```

The installer preserves an existing `config.json`. It refuses to reuse a config belonging to a different branch. It does not silently replace branch identity or credentials. For an existing installation, use `update.ps1` to update the application code or edit the config file deliberately and restart the service.

## Installed layout

```text
C:\Program Files\AttendanceAgent\
    .venv\
    agent.py
    service.py
    requirements.txt

C:\ProgramData\AttendanceAgent\
    config.json             # Branch/device/API settings and API token
    agent.sqlite3           # Durable local SQLite outbox and sync state
    logs\agent.log
    backups\                # Backups created before application updates
```

The service internal name is `AttendanceAgent`; its display name is `Attendance Agent`. All branch PCs use the same service name. Branch identity comes from each PC's config file. The installer also places the pywin32 service host and its Python 3.11 DLL dependencies in the virtual environment `Scripts` folder; this is required for this venv-based service-host layout. It does not run `pywin32_postinstall` inside the venv.

## Useful commands

Run PowerShell as Administrator:

```powershell
Get-Service -Name AttendanceAgent
Start-Service -Name AttendanceAgent
Stop-Service -Name AttendanceAgent
Restart-Service -Name AttendanceAgent
Get-Content "$env:ProgramData\AttendanceAgent\logs\agent.log" -Tail 50
notepad "$env:ProgramData\AttendanceAgent\config.json"
```

After editing config, restart the service. Keep the API URL HTTPS for remote servers. The code does not disable TLS certificate verification.

## Updating the application

Extract the new version package to a temporary folder and run the included `update.ps1` from an elevated PowerShell window:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\AttendanceAgent-Update\update.ps1"
```

The update script stops the service, makes a consistent SQLite backup using SQLite's backup API, replaces application code, installs any updated dependencies, validates the existing config, and starts the service. It does not overwrite `config.json` or `agent.sqlite3`.

## Uninstalling

From an elevated PowerShell window:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\AttendanceAgent-Setup\uninstall.ps1"
```

This unregisters the Windows Service and removes application files. It intentionally preserves `C:\ProgramData\AttendanceAgent`, including the config, database, backups and logs. Review and back up the data before deleting it manually.

## Debug mode

For interactive testing, stop the installed service first so two copies do not read the same device or SQLite database simultaneously. Open an elevated PowerShell window:

```powershell
Set-Location "C:\Program Files\AttendanceAgent"
& ".\.venv\Scripts\python.exe" ".\agent.py"
```

This runs one synchronization cycle. It does not install or start the Windows Service.

For SCM debug mode, use:

```powershell
& "C:\Program Files\AttendanceAgent\.venv\Scripts\python.exe" "C:\Program Files\AttendanceAgent\service.py" debug
```

Stop debug mode with Ctrl+C.

## Important safety notes

- Never put live API tokens in the ZIP, source control, screenshots or command-line arguments.
- The configuration and data directory ACLs are restricted to LocalSystem and local Administrators. The pywin32 service uses its default LocalSystem service account in this initial deployment package. This is a privileged account; before broad rollout, test a dedicated lower-privilege service identity and adjust ACLs accordingly. The pywin32 documentation recommends machine-accessible Python for Windows Services; LocalSystem generally cannot access a Python installation under an ordinary user profile. See the pywin32 installation guidance: https://pypi.org/project/pywin32/
- Keep branch PCs physically and logically protected. A local administrator can still alter local application files or attendance data.
- The agent reads device records and uploads batches; it does not clear device records or change device settings.
- The agent currently scans the device records with the configured lookback/overlap window. Verify device clocks, overlap policy, record retention, and server idempotency before production rollout.
- The current record key includes device/user/time/status/punch and the device UID as context. It is not proof against every possible duplicate transaction if the device provides unstable or non-unique UIDs.
- A successful install means the Windows Service is running; it does not guarantee the API endpoint accepts the payload. Check the logs and verify the endpoint's `{ "ok": true }` acknowledgment contract before deploying to all branches.
