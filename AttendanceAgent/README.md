# Attendance Agent — config-file deployment v1.2.0

This package installs the ZKTeco attendance agent as a Windows Service. Branch settings are read from `config.json`.

## Prerequisites

- Windows 10/11 or Windows Server, 64-bit.
- Administrator rights.
- Internet access for Python installation (only if required) and PyPI dependencies.
- The PC must be able to reach the K30 on its configured TCP port (normally 4370).

## Python runtime behavior

The installer checks for a machine-wide 64-bit Python 3.13 or 3.11 runtime. It does not use Anaconda or Python installed only in a user's profile. If neither supported runtime is found, it:

1. Downloads the official Python 3.13.17 x64 installer from `python.org`.
2. Checks the installer's Authenticode signature before executing it.
3. Installs Python silently for all users under `C:\Program Files\Python313`.
4. Creates `C:\Program Files\AttendanceAgent\.venv`.
5. Installs packages from `requirements.txt` into that virtual environment.
6. Stages the matching Python DLL and pywin32 service host files for the selected Python version.

Python 3.13.17 is a stable release listed by the official Python for Windows downloads page. See https://www.python.org/downloads/windows/.

## Configure

Edit `config.json` beside `install.ps1` before the first installation. Replace the `branch_id` and `api_token` placeholders. The token must be the real token recognized by your API and at least 32 characters. Also confirm `device_ip` and `api_url`.

`http://localhost` means the API is running on the same PC as this service. For a VPS or another computer, use the reachable HTTPS API URL.

## Install — one command

Extract the package, for example to `C:\AttendanceAgent-Setup\AttendanceAgent-Deployment\`. Open PowerShell as Administrator and run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\AttendanceAgent-Setup\AttendanceAgent-Deployment\install.ps1"
```

The installer preserves an existing `C:\ProgramData\AttendanceAgent\config.json` and SQLite database. It does not clear attendance records from the fingerprint device.

## Verify

```powershell
Get-Service -Name AttendanceAgent
Get-Content "$env:ProgramData\AttendanceAgent\logs\agent.log" -Tail 60
```

## Paths

```text
C:\Program Files\AttendanceAgent\       Application and isolated Python environment
C:\ProgramData\AttendanceAgent\         Branch configuration, SQLite, logs and backups
```

## Update and uninstall

Use `update.ps1` from a newer package to update application files. It backs up SQLite and preserves configuration and data. Use `uninstall.ps1` to remove the service/application; the ProgramData folder is intentionally preserved.

## Important

The installer has been prepared for Windows PowerShell 5.1+ and requires a real Windows test. The agent's API contract must match the backend's expected payload and durable acknowledgement response. Test on one branch before rollout to the other branches.
