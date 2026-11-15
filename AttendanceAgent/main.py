"""Command-line entry point for AttendanceAgent.exe.

``run`` is the long-running mode started by WinSW; every other command is an
operator or installer utility. Exit codes are part of the installer contract.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

import agent
import dpapi
import instance
import maintenance
from status import StatusFile, parse_utc, read_status, utc_now
from version import __version__

EXIT_OK = 0
EXIT_FAILURE = 1
EXIT_CONFIG = 2
EXIT_DATABASE = 3
EXIT_ALREADY_RUNNING = 4
EXIT_CONFIG_EXISTS = 5

HEARTBEAT_SECONDS = 60
STALE_AFTER_SECONDS = 15 * 60


def lock_path() -> Path:
    return agent.DATA_DIR / "agent.lock"


def stop_path() -> Path:
    return agent.DATA_DIR / "stop.request"


def status_path() -> Path:
    return agent.DATA_DIR / "status.json"


def emit(data: Any) -> None:
    print(json.dumps(data, indent=2, ensure_ascii=False, default=str))


def error_info(exc: BaseException, phase: str) -> dict[str, Any]:
    return {"phase": phase, "type": type(exc).__name__, "message": str(exc)[:500], "atUtc": utc_now()}


def failed_phase(summary: dict[str, Any]) -> str:
    if summary.get("upload_ok") is False:
        return "upload"
    if summary.get("device_ok") is False:
        return "device"
    return "config"


def poll_interval(log) -> int:
    try:
        configured = agent.load_config().get("poll_interval_seconds", 300)
    except Exception:
        log.exception("Could not load poll interval; using 5 minutes")
        configured = 300
    try:
        # Kept from v1.2.0: an environment override for the cadence, 60-second minimum.
        return max(60, int(os.getenv("ATTENDANCE_POLL_INTERVAL_SECONDS", str(configured))))
    except ValueError:
        return max(60, int(configured))


def service_loop(log) -> int:
    stop_file = stop_path()
    instance.clear_stop_request(stop_file)
    stop_flag = threading.Event()
    instance.install_console_handler(stop_flag)

    status = StatusFile(
        status_path(), version=__version__, pid=os.getpid(), startedAtUtc=utc_now(),
        consecutiveFailures=0, lastError=None,
    )
    last_beat = [time.monotonic()]

    def should_stop() -> bool:
        # Also called between upload batches, so long uploads keep the heartbeat fresh.
        if time.monotonic() - last_beat[0] >= HEARTBEAT_SECONDS:
            last_beat[0] = time.monotonic()
            status.update()
        return stop_flag.is_set() or instance.stop_requested(stop_file)

    status.update(state="starting")
    log.info("Agent starting", extra={"event": "agent_starting", "data": {
        "version": __version__, "dataDir": str(agent.DATA_DIR), "pid": os.getpid()}})

    try:
        cfg = agent.load_config()
    except Exception as exc:
        log.critical("Configuration is invalid; synchronization not started: %s", exc,
                     extra={"event": "config_invalid"})
        status.update(state="error", lastError=error_info(exc, "config"))
        return EXIT_CONFIG
    try:
        maintenance.check_database()
    except maintenance.DatabaseError as exc:
        log.critical("%s", exc, extra={"event": "database_corrupt"})
        status.update(state="error", lastError=error_info(exc, "database"))
        return EXIT_DATABASE

    status.update(state="running", branchId=cfg["branch_id"], deviceId=cfg["device_id"])
    log.info("Agent running", extra={"event": "agent_running", "data": {
        "branchId": cfg["branch_id"], "deviceId": cfg["device_id"]}})

    while not should_stop():
        summary: dict[str, Any] = {}
        status.update(cycleInProgress=True, lastCycleStartedUtc=utc_now())
        error: Exception | None = None
        try:
            agent.sync_once(should_stop, summary)
        except Exception as exc:
            error = exc
            log.exception("Sync cycle failed; pending records will be retried",
                          extra={"event": "sync_cycle_failed", "data": summary})
        fields: dict[str, Any] = {"cycleInProgress": False, "lastCycleFinishedUtc": utc_now(), "lastCycle": summary}
        try:
            fields.update(agent.pending_summary())
        except Exception:
            log.exception("Could not count pending records")
        if error is None:
            fields.update(lastSuccessUtc=utc_now(), lastError=None, consecutiveFailures=0)
        else:
            fields.update(lastError=error_info(error, failed_phase(summary)),
                          consecutiveFailures=status.data.get("consecutiveFailures", 0) + 1)
        status.update(**fields)

        try:
            backup = maintenance.daily_backup_if_due()
            if backup:
                log.info("Daily database backup written: %s", backup, extra={"event": "backup_written"})
        except Exception:
            log.exception("Daily database backup failed", extra={"event": "backup_failed"})

        interval = poll_interval(log)
        deadline = time.monotonic() + interval
        status.update(nextCycleUtc=(datetime.now(timezone.utc) + timedelta(seconds=interval))
                      .isoformat(timespec="seconds").replace("+00:00", "Z"))
        while not should_stop() and time.monotonic() < deadline:
            time.sleep(1)

    instance.clear_stop_request(stop_file)
    status.update(state="stopped", stoppedUtc=utc_now(), cycleInProgress=False)
    log.info("Agent stopped", extra={"event": "agent_stopped"})
    return EXIT_OK


def cmd_run(_args) -> int:
    log = agent.setup_logging()
    lock = instance.InstanceLock(lock_path())
    if not lock.acquire():
        log.error("Another AttendanceAgent instance is already running; exiting",
                  extra={"event": "instance_conflict"})
        print("Another AttendanceAgent instance is already running.", file=sys.stderr)
        return EXIT_ALREADY_RUNNING
    try:
        return service_loop(log)
    except Exception as exc:
        log.exception("Agent terminated unexpectedly", extra={"event": "agent_crashed"})
        try:
            StatusFile(status_path(), **(read_status(status_path()) or {})).update(
                state="error", lastError=error_info(exc, "runtime"))
        except Exception:
            pass
        return EXIT_FAILURE
    finally:
        lock.release()


def with_lock(action: Callable[[], int]) -> int:
    lock = instance.InstanceLock(lock_path())
    if not lock.acquire():
        print("The agent is running. Stop the PharmacyAttendanceAgent service first.", file=sys.stderr)
        return EXIT_ALREADY_RUNNING
    try:
        return action()
    finally:
        lock.release()


def cmd_once(_args) -> int:
    log = agent.setup_logging(console=True)

    def action() -> int:
        try:
            agent.load_config()
            maintenance.check_database()
        except agent.ConfigError as exc:
            print(f"Configuration error: {exc}", file=sys.stderr)
            return EXIT_CONFIG
        except maintenance.DatabaseError as exc:
            print(str(exc), file=sys.stderr)
            return EXIT_DATABASE
        summary: dict[str, Any] = {}
        try:
            agent.sync_once(None, summary)
        except Exception:
            log.exception("One-shot sync failed")
            emit({"ok": False, **summary})
            return EXIT_FAILURE
        emit({"ok": True, **summary, **agent.pending_summary()})
        return EXIT_OK

    return with_lock(action)


def cmd_stop(_args) -> int:
    instance.request_stop(stop_path())
    print("Stop requested.")
    return EXIT_OK


def cmd_status(_args) -> int:
    data = read_status(status_path()) or {}
    running = instance.is_locked(lock_path())
    beat = parse_utc(data.get("heartbeatUtc"))
    age = None if beat is None else round((datetime.now(timezone.utc) - beat).total_seconds())
    if not running or data.get("state") != "running" or age is None or age > STALE_AFTER_SECONDS:
        health = "not-running" if not running else "stale"
        code = 2
    elif data.get("consecutiveFailures", 0):
        health, code = "degraded", 1
    else:
        health, code = "healthy", 0
    emit({"health": health, "processRunning": running, "heartbeatAgeSeconds": age, **data})
    return code


def cmd_check_config(args) -> int:
    path = Path(args.config) if args.config else agent.CONFIG_PATH
    try:
        raw = agent.read_config_file(path)
        cfg = agent.validate_config(raw, path)
    except agent.ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return EXIT_CONFIG
    unknown = sorted(set(raw) - set(agent.CONFIG_KEYS))
    emit({
        "ok": True, "config": str(path), "branch_id": cfg["branch_id"], "device_id": cfg["device_id"],
        "device": f"{cfg['device_ip']}:{cfg.get('device_port', 4370)}", "api_url": cfg["api_url"],
        "api_token": "DPAPI-protected" if str(raw["api_token"]).startswith(dpapi.PREFIX)
        else "PLAINTEXT - run 'AttendanceAgent.exe protect-config'",
        "unknown_keys": unknown,
    })
    return EXIT_OK


def cmd_install_config(args) -> int:
    code, message = EXIT_OK, ""
    try:
        message = maintenance.install_config(Path(args.source), args.replace)
    except maintenance.ConfigExistsError as exc:
        code, message = EXIT_CONFIG_EXISTS, str(exc)
    except agent.ConfigError as exc:
        code, message = EXIT_CONFIG, f"Configuration error: {exc}"
    except Exception as exc:
        code, message = EXIT_FAILURE, f"{type(exc).__name__}: {exc}"
    if args.result_file:
        Path(args.result_file).write_text(("OK" if code == 0 else "ERROR") + "\n" + message + "\n", encoding="utf-8")
    print(message, file=sys.stdout if code == 0 else sys.stderr)
    return code


def cmd_protect_config(_args) -> int:
    try:
        changed = maintenance.protect_config()
    except agent.ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return EXIT_CONFIG
    print("api_token is now DPAPI-protected." if changed else "api_token was already DPAPI-protected.")
    return EXIT_OK


def cmd_migrate_legacy(_args) -> int:
    def action() -> int:
        result = maintenance.migrate_legacy()
        if result["config"] == "copied":
            try:
                maintenance.protect_config()
                result["tokenProtected"] = True
            except agent.ConfigError as exc:
                result["tokenProtected"] = False
                result["configError"] = str(exc)
        emit(result)
        return EXIT_OK

    return with_lock(action)


def cmd_backup(args) -> int:
    try:
        path = maintenance.backup_database(args.reason)
    except maintenance.DatabaseError as exc:
        print(str(exc), file=sys.stderr)
        return EXIT_DATABASE
    print(str(path) if path else "No database exists yet; nothing to back up.")
    return EXIT_OK


def cmd_restore(args) -> int:
    if not args.confirm:
        print("Restoring replaces the live database. Re-run with --confirm.", file=sys.stderr)
        return EXIT_FAILURE

    def action() -> int:
        try:
            moved = maintenance.restore_database(Path(args.file))
        except maintenance.DatabaseError as exc:
            print(str(exc), file=sys.stderr)
            return EXIT_DATABASE
        emit({"ok": True, "restoredFrom": args.file, "previousDatabaseMovedTo": moved})
        return EXIT_OK

    return with_lock(action)


def probe_api(cfg: dict[str, Any]) -> dict[str, Any]:
    """Check reachability and the bearer token without writing attendance data.

    Uses the existing ingest endpoint with an empty batch: the server authenticates
    first (401 for a bad token) and then rejects the empty batch with INVALID_PAYLOAD.
    """
    body = {
        "schemaVersion": 1, "branchId": cfg["branch_id"], "deviceId": cfg["device_id"],
        "deviceIp": cfg["device_ip"], "deviceModel": cfg.get("device_model", "ZKTeco K30"),
        "sentAtUtc": agent.iso_utc(datetime.now(timezone.utc)), "records": [],
    }
    try:
        response = agent.requests.post(
            cfg["api_url"], json=body, timeout=(10, int(cfg.get("http_timeout_seconds", 45))),
            headers={"Authorization": f"Bearer {cfg['api_token']}", "Accept": "application/json"},
        )
    except Exception as exc:
        return {"ok": False, "message": f"API unreachable: {type(exc).__name__}: {exc}"}
    try:
        code = (response.json().get("error") or {}).get("code")
    except Exception:
        code = None
    if response.status_code == 400 and code == "INVALID_PAYLOAD":
        return {"ok": True, "status": 400, "message": "API reachable and the branch token was accepted."}
    if response.status_code == 401:
        return {"ok": False, "status": 401, "message": "API rejected the branch token (401)."}
    return {"ok": False, "status": response.status_code, "code": code,
            "message": f"Unexpected API response {response.status_code} {code or ''}".strip()}


def probe_device(cfg: dict[str, Any]) -> dict[str, Any]:
    # Read-only: connect, read the clock, disconnect. Never clears device data.
    zk = agent.ZK(
        cfg["device_ip"], port=int(cfg.get("device_port", 4370)),
        timeout=int(cfg.get("device_timeout_seconds", 15)),
        password=int(cfg.get("device_comm_password", 0)),
        force_udp=False, ommit_ping=True, verbose=False,
    )
    connection = None
    try:
        connection = zk.connect()
        device_time = connection.get_time()
        return {"ok": True, "message": f"Device reachable; device clock {device_time.isoformat()}"}
    except Exception as exc:
        return {"ok": False, "message": f"Device unreachable: {type(exc).__name__}: {exc}"}
    finally:
        if connection is not None:
            try:
                connection.disconnect()
            except Exception:
                pass


def cmd_diagnose(args) -> int:
    try:
        cfg = agent.load_config(Path(args.config) if args.config else None)
    except agent.ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return EXIT_CONFIG
    result: dict[str, Any] = {"api": probe_api(cfg)}
    if args.skip_device:
        result["device"] = {"ok": None, "message": "skipped"}
    else:
        lock = instance.InstanceLock(lock_path())
        if lock.acquire():
            try:
                result["device"] = probe_device(cfg)
            finally:
                lock.release()
        else:
            result["device"] = {"ok": None, "message": "skipped: the service is using the device"}
    emit(result)
    return EXIT_OK if all(part["ok"] is not False for part in result.values()) else EXIT_FAILURE


def cmd_self_test(_args) -> int:
    checks: dict[str, str] = {}
    ok = True

    def check(name: str, fn: Callable[[], Any]) -> None:
        nonlocal ok
        try:
            value = fn()
            checks[name] = "ok" if value is None else f"ok: {value}"
        except Exception as exc:
            ok = False
            checks[name] = f"FAILED: {type(exc).__name__}: {exc}"

    def zone() -> str:
        from zoneinfo import ZoneInfo
        return datetime(2026, 7, 1, 12, tzinfo=ZoneInfo("Africa/Cairo")).isoformat()

    def tls() -> str:
        import certifi
        bundle = Path(certifi.where())
        if not bundle.is_file():
            raise FileNotFoundError(bundle)
        return bundle.name

    def dpapi_roundtrip() -> None:
        if dpapi.unprotect(dpapi.protect("self-test-value")) != "self-test-value":
            raise RuntimeError("DPAPI roundtrip mismatch")

    def sqlite_version() -> str:
        import sqlite3
        return sqlite3.sqlite_version

    check("pyzk", lambda: agent.ZK.__module__)
    check("requests", lambda: agent.requests.__version__)
    check("tls_bundle", tls)
    check("timezone_data", zone)
    check("sqlite", sqlite_version)
    check("dpapi", dpapi_roundtrip)
    emit({"ok": ok, "version": __version__, "frozen": bool(getattr(sys, "frozen", False)), "checks": checks})
    return EXIT_OK if ok else EXIT_FAILURE


def cmd_version(_args) -> int:
    print(__version__)
    return EXIT_OK


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="AttendanceAgent", description="Pharmacy attendance collection agent")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("run", help="Run continuously (used by the Windows Service)").add_argument("extra", nargs="*")
    sub.add_parser("once", help="Run one synchronization cycle interactively")
    # WinSW appends the service arguments ("run") to the stop arguments.
    sub.add_parser("stop", help="Ask the running agent to stop gracefully").add_argument("extra", nargs="*")
    sub.add_parser("status", help="Print status.json with a health verdict")
    p = sub.add_parser("check-config", help="Validate config.json")
    p.add_argument("--config")
    p = sub.add_parser("install-config", help="Install a staged config with a DPAPI-protected token")
    p.add_argument("--source", required=True)
    p.add_argument("--replace", action="store_true")
    p.add_argument("--result-file")
    sub.add_parser("protect-config", help="Encrypt a plaintext api_token in place")
    sub.add_parser("migrate-legacy", help="Copy v1.x data from %%ProgramData%%\\AttendanceAgent")
    p = sub.add_parser("backup", help="Write a verified SQLite backup")
    p.add_argument("--reason", choices=["manual", "preupdate"], default="manual")
    p = sub.add_parser("restore", help="Replace the database with a verified backup")
    p.add_argument("--file", required=True)
    p.add_argument("--confirm", action="store_true")
    p = sub.add_parser("diagnose", help="Check API token and device reachability")
    p.add_argument("--config")
    p.add_argument("--skip-device", action="store_true")
    sub.add_parser("self-test", help="Verify bundled runtime components")
    sub.add_parser("version", help="Print the agent version")
    return parser


COMMANDS: dict[str, Callable[[argparse.Namespace], int]] = {
    "run": cmd_run, "once": cmd_once, "stop": cmd_stop, "status": cmd_status,
    "check-config": cmd_check_config, "install-config": cmd_install_config,
    "protect-config": cmd_protect_config, "migrate-legacy": cmd_migrate_legacy,
    "backup": cmd_backup, "restore": cmd_restore, "diagnose": cmd_diagnose,
    "self-test": cmd_self_test, "version": cmd_version,
}


def main(argv: list[str] | None = None) -> int:
    # Redirected output (installer, WinSW) uses the ANSI code page; never crash on Arabic text.
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")
    args = build_parser().parse_args(argv)
    return COMMANDS[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
