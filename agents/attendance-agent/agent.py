from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import logging.handlers
import os
import re
import sqlite3
import sys
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import requests
from zk import ZK

import dpapi

APP_NAME = "PharmacyAttendanceAgent"
# The override exists for automated tests; production always uses %ProgramData%.
DATA_DIR = Path(
    os.environ.get("PHARMACY_ATTENDANCE_DATA_DIR")
    or Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / APP_NAME
)
LOG_DIR = DATA_DIR / "logs"
DB_PATH = DATA_DIR / "agent.sqlite3"
CONFIG_PATH = DATA_DIR / "config.json"

# The config.json schema is unchanged from v1.2.0. The only extension is that
# api_token may be stored as "DPAPI:<base64>" instead of plaintext.
CONFIG_KEYS = (
    "branch_id", "device_id", "device_model", "device_ip", "device_port",
    "device_comm_password", "device_timeout_seconds", "api_url", "api_token",
    "timezone", "initial_lookback_hours", "overlap_hours", "batch_size",
    "http_timeout_seconds", "clock_skew_warning_seconds", "poll_interval_seconds",
)


class JsonFormatter(logging.Formatter):
    """One JSON object per line so logs can be parsed by monitoring tools."""

    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, timezone.utc)
            .isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            "pid": record.process,
            "msg": record.getMessage(),
        }
        event = getattr(record, "event", None)
        if event:
            entry["event"] = event
        data = getattr(record, "data", None)
        if isinstance(data, dict):
            entry["data"] = data
        if record.exc_info:
            entry["exc"] = self.formatException(record.exc_info)
        return json.dumps(entry, ensure_ascii=False, default=str)


def setup_logging(console: bool = False) -> logging.Logger:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("attendance_agent")
    logger.setLevel(logging.INFO)
    logger.propagate = False
    log_file = str((LOG_DIR / "agent.log").resolve())
    if not any(
        isinstance(handler, logging.handlers.RotatingFileHandler)
        and getattr(handler, "baseFilename", None) == log_file
        for handler in logger.handlers
    ):
        handler = logging.handlers.RotatingFileHandler(
            log_file, maxBytes=5_000_000, backupCount=10, encoding="utf-8"
        )
        handler.setFormatter(JsonFormatter())
        logger.addHandler(handler)
    if console and not any(getattr(h, "_agent_console", False) for h in logger.handlers):
        stream = logging.StreamHandler(sys.stderr)
        stream.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        stream._agent_console = True  # type: ignore[attr-defined]
        logger.addHandler(stream)
    return logger


# Do not open files during import. The interactive process or Windows Service
# explicitly initializes logging after its runtime paths and permissions exist.
logger = logging.getLogger("attendance_agent")


class ConfigError(ValueError):
    """config.json is missing, unreadable, or contains invalid values."""


_UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f]")
_UNSAFE_TOKEN = re.compile(r"[\s\x00-\x1f\x7f]")


def _int_setting(cfg: dict[str, Any], key: str, default: int, low: int, high: int) -> int:
    raw = cfg.get(key, default)
    if isinstance(raw, bool):
        raise ConfigError(f"{key} must be an integer")
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{key} must be an integer") from exc
    if not low <= value <= high:
        raise ConfigError(f"{key} must be between {low} and {high}")
    return value


def _identifier(cfg: dict[str, Any], key: str, source: Path | str) -> None:
    # Mirrors the server's text() checks so a bad value fails here, not as a
    # permanently rejected batch at the head of the outbox.
    value = cfg.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{key} must be a nonempty string")
    if "REPLACE_WITH" in value.upper():
        raise ConfigError(f"Replace the placeholder value for '{key}' in {source}")
    if value != value.strip() or len(value) > 128 or _UNSAFE_TEXT.search(value):
        raise ConfigError(
            f"{key} must be at most 128 characters without surrounding spaces or control characters"
        )


def resolve_token(raw: Any, source: Path | str = CONFIG_PATH) -> str:
    """Return the plaintext token from a plaintext or ``DPAPI:`` config value."""
    if not isinstance(raw, str) or not raw.strip():
        raise ConfigError("api_token must be a nonempty string")
    if "REPLACE_WITH" in raw.upper():
        raise ConfigError(f"Replace the placeholder value for 'api_token' in {source}")
    if raw.startswith(dpapi.PREFIX):
        try:
            token = dpapi.unprotect(raw)
        except dpapi.DpapiError as exc:
            raise ConfigError(f"api_token could not be decrypted: {exc}") from exc
    else:
        token = raw
    if len(token) < 32:
        raise ConfigError("api_token must be a branch-specific token of at least 32 characters")
    if len(token) > 512 or _UNSAFE_TOKEN.search(token):
        raise ConfigError("api_token must be at most 512 characters with no spaces or control characters")
    return token


def validate_config(cfg: Any, source: Path | str = CONFIG_PATH) -> dict[str, Any]:
    """Validate a parsed config.json and return a copy with the plaintext token."""
    if not isinstance(cfg, dict):
        raise ConfigError(f"{source} must contain a JSON object")

    required = ["branch_id", "device_id", "device_ip", "api_url", "api_token", "timezone"]
    missing = [key for key in required if not cfg.get(key)]
    if missing:
        raise ConfigError(f"Missing required config keys: {', '.join(missing)}")

    # Refuse to start with the sample placeholders. This prevents a copied template
    # from silently running as a real branch installation.
    _identifier(cfg, "branch_id", source)
    _identifier(cfg, "device_id", source)
    if "device_model" in cfg:
        _identifier(cfg, "device_model", source)
    token = resolve_token(cfg["api_token"], source)

    try:
        ipaddress.ip_address(str(cfg["device_ip"]).strip())
    except ValueError as exc:
        # The server validates deviceIp as an IP literal, so a hostname would be rejected.
        raise ConfigError("device_ip must be an IPv4 or IPv6 address") from exc
    try:
        ZoneInfo(str(cfg["timezone"]))
    except Exception as exc:
        raise ConfigError(f"timezone is not a valid IANA timezone: {cfg['timezone']!r}") from exc

    _int_setting(cfg, "device_port", 4370, 1, 65535)
    _int_setting(cfg, "device_comm_password", 0, 0, 999_999_999)
    _int_setting(cfg, "device_timeout_seconds", 15, 1, 300)
    _int_setting(cfg, "poll_interval_seconds", 300, 60, 86_400)
    _int_setting(cfg, "batch_size", 200, 1, 500)
    _int_setting(cfg, "http_timeout_seconds", 45, 1, 600)
    _int_setting(cfg, "initial_lookback_hours", 24, 0, 87_600)
    _int_setting(cfg, "overlap_hours", 24, 0, 8_760)
    _int_setting(cfg, "clock_skew_warning_seconds", 120, 0, 86_400)

    api_url = urlsplit(str(cfg["api_url"]))
    if api_url.username is not None or api_url.password is not None:
        raise ConfigError("Do not put credentials in api_url; the bearer token is sent separately")
    is_local_http = api_url.scheme == "http" and api_url.hostname in {"localhost", "127.0.0.1", "::1"}
    if api_url.scheme != "https" and not is_local_http:
        raise ConfigError(
            "api_url must use HTTPS, except HTTP on localhost, 127.0.0.1, or [::1] "
            "for local testing. Do not disable TLS certificate verification."
        )
    if not api_url.hostname:
        raise ConfigError("api_url must be an absolute URL")

    resolved = dict(cfg)
    resolved["api_token"] = token
    return resolved


def read_config_file(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise ConfigError(
            f"Missing {path}. Run AttendanceAgent-Setup.exe to create the branch configuration."
        )
    try:
        with path.open("r", encoding="utf-8-sig") as f:
            return json.load(f)
    except json.JSONDecodeError as exc:
        raise ConfigError(f"{path} is not valid JSON: {exc}") from exc
    except OSError as exc:
        raise ConfigError(f"{path} could not be read: {exc}") from exc


def load_config(path: Path | None = None) -> dict[str, Any]:
    source = path or CONFIG_PATH
    return validate_config(read_config_file(source), source)


def db_connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH, timeout=30)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=FULL")
    db.execute(
        """CREATE TABLE IF NOT EXISTS outbox (
            record_key TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            created_at_utc TEXT NOT NULL,
            sent_at_utc TEXT NULL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS agent_state (
            state_key TEXT PRIMARY KEY,
            state_value TEXT NOT NULL
        )"""
    )
    db.execute("CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(sent_at_utc)")
    return db


def get_state(db: sqlite3.Connection, key: str) -> str | None:
    row = db.execute(
        "SELECT state_value FROM agent_state WHERE state_key = ?", (key,)
    ).fetchone()
    return row[0] if row else None


def set_state(db: sqlite3.Connection, key: str, value: str) -> None:
    db.execute(
        "INSERT INTO agent_state(state_key, state_value) VALUES(?, ?) "
        "ON CONFLICT(state_key) DO UPDATE SET state_value = excluded.state_value",
        (key, value),
    )


def to_utc(record_timestamp: datetime, tz: ZoneInfo) -> datetime:
    # ZKTeco timestamps are normally naive local device time.
    if record_timestamp.tzinfo is None:
        local_dt = record_timestamp.replace(tzinfo=tz)
    else:
        local_dt = record_timestamp.astimezone(tz)
    return local_dt.astimezone(timezone.utc)


def iso_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def build_employee_names(users: Any) -> dict[str, str]:
    """Build an in-memory device-profile map for the current sync cycle."""
    names: dict[str, str] = {}
    for user in users or []:
        user_id = getattr(user, "user_id", None)
        name = getattr(user, "name", None)
        if user_id is None or not isinstance(name, str):
            continue
        name = name.strip()
        if name:
            names[str(user_id)] = name
    return names


def make_record_payload(
    record: Any,
    cfg: dict[str, Any],
    tz: ZoneInfo,
    employee_names: dict[str, str] | None = None,
) -> dict[str, Any]:
    # UTC is still used locally for the scan window, but is intentionally not
    # included in the wire record. The server will derive it from local time.
    occurred_at_local = record.timestamp.isoformat(timespec="seconds")
    raw_uid = getattr(record, "uid", 0)
    try:
        device_record_uid = int(raw_uid or 0)
    except (TypeError, ValueError):
        device_record_uid = 0

    employee_id = str(record.user_id)
    employee_name = (employee_names or {}).get(employee_id)

    # Keep the idempotency key based only on fields transmitted in the record.
    # The profile name is deliberately excluded so a renamed employee does not
    # create a second attendance event.
    key_material = {
        "branchId": str(cfg["branch_id"]),
        "deviceId": str(cfg["device_id"]),
        "deviceRecordUid": device_record_uid,
        "employeeId": employee_id,
        "occurredAtLocal": occurred_at_local,
        "punch": int(record.punch),
    }
    canonical = json.dumps(key_material, sort_keys=True, separators=(",", ":"))
    record_key = hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    return {
        "recordKey": record_key,
        "branchId": key_material["branchId"],
        "deviceId": key_material["deviceId"],
        "deviceRecordUid": key_material["deviceRecordUid"],
        "employeeId": key_material["employeeId"],
        "employeeName": employee_name,
        "occurredAtLocal": key_material["occurredAtLocal"],
        "punch": key_material["punch"],
    }


def insert_records_and_advance_scan(
    records: list[Any],
    cfg: dict[str, Any],
    tz: ZoneInfo,
    scan_started_utc: datetime,
    employee_names: dict[str, str] | None = None,
) -> tuple[int, int]:
    db = db_connect()
    inserted = 0
    considered = 0
    try:
        last_scan_value = get_state(db, "last_device_scan_utc")
        if last_scan_value:
            last_scan = datetime.fromisoformat(last_scan_value.replace("Z", "+00:00"))
            overlap_hours = int(cfg.get("overlap_hours", 24))
            cutoff = last_scan - timedelta(hours=overlap_hours)
        else:
            initial_hours = int(cfg.get("initial_lookback_hours", 24))
            cutoff = scan_started_utc - timedelta(hours=initial_hours)

        with db:
            for record in records:
                event_utc = to_utc(record.timestamp, tz)
                if event_utc < cutoff:
                    continue
                considered += 1
                payload = make_record_payload(record, cfg, tz, employee_names)
                cursor = db.execute(
                    "INSERT OR IGNORE INTO outbox(record_key, payload_json, created_at_utc) "
                    "VALUES(?, ?, ?)",
                    (payload["recordKey"], json.dumps(payload, ensure_ascii=False), iso_utc(scan_started_utc)),
                )
                inserted += cursor.rowcount

            # Advance only after the full device read and local SQLite transaction succeed.
            set_state(db, "last_device_scan_utc", iso_utc(scan_started_utc))
        return considered, inserted
    finally:
        db.close()


def send_pending(cfg: dict[str, Any], should_stop: Callable[[], bool] | None = None) -> int:
    batch_size = max(1, min(int(cfg.get("batch_size", 200)), 500))
    sent_total = 0
    headers = {
        "Authorization": f"Bearer {cfg['api_token']}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }

    while True:
        # Each batch is independent, so stopping between batches loses nothing.
        if should_stop is not None and should_stop():
            logger.info("Stop requested; remaining batches stay queued", extra={"event": "upload_interrupted"})
            break
        db = db_connect()
        try:
            rows = db.execute(
                "SELECT record_key, payload_json FROM outbox "
                "WHERE sent_at_utc IS NULL ORDER BY created_at_utc LIMIT ?",
                (batch_size,),
            ).fetchall()
        finally:
            db.close()

        if not rows:
            break

        record_keys = [row[0] for row in rows]
        payload = {
            "schemaVersion": 1,
            "branchId": cfg["branch_id"],
            "deviceId": cfg["device_id"],
            "deviceIp": cfg["device_ip"],
            "deviceModel": cfg.get("device_model", "ZKTeco K30"),
            "sentAtUtc": iso_utc(datetime.now(timezone.utc)),
            "records": [json.loads(row[1]) for row in rows],
        }

        # TLS verification remains enabled (requests default). A 2xx response alone is
        # not enough: the endpoint must confirm its database transaction with {"ok": true}.
        response = requests.post(
            cfg["api_url"],
            headers=headers,
            json=payload,
            timeout=(10, int(cfg.get("http_timeout_seconds", 45))),
        )
        if not response.ok:
            logger.error(
                "Endpoint rejected batch: status=%s records=%s body=%r",
                response.status_code, len(record_keys), response.text[:2000],
            )
            response.raise_for_status()
        try:
            result = response.json()
        except ValueError as exc:
            logger.error("Endpoint returned non-JSON: status=%s body=%r", response.status_code, response.text[:2000])
            raise RuntimeError("Endpoint returned non-JSON response; batch kept in local outbox") from exc
        if not isinstance(result, dict) or result.get("ok") is not True:
            logger.error("Endpoint did not acknowledge batch: status=%s body=%r", response.status_code, response.text[:2000])
            raise RuntimeError("Endpoint did not return {\"ok\": true}; batch kept in local outbox")

        db = db_connect()
        try:
            with db:
                db.executemany(
                    "UPDATE outbox SET sent_at_utc = ? WHERE record_key = ?",
                    [(iso_utc(datetime.now(timezone.utc)), key) for key in record_keys],
                )
        finally:
            db.close()

        sent_total += len(record_keys)
        logger.info(
            "Batch acknowledged by server: sent=%s accepted=%s duplicates=%s",
            len(record_keys), result.get("accepted", "unknown"), result.get("duplicates", "unknown")
        )

    return sent_total


def sync_once(
    should_stop: Callable[[], bool] | None = None,
    summary: dict[str, Any] | None = None,
) -> None:
    """Read the device, queue new records, then upload the outbox.

    ``summary`` (optional) is filled with per-phase results for status reporting;
    the control flow and error propagation are the same as v1.2.0.
    """
    summary = summary if summary is not None else {}
    cfg = load_config()
    tz = ZoneInfo(cfg["timezone"])
    scan_started_utc = datetime.now(timezone.utc)
    zk = ZK(
        cfg["device_ip"],
        port=int(cfg.get("device_port", 4370)),
        timeout=int(cfg.get("device_timeout_seconds", 15)),
        password=int(cfg.get("device_comm_password", 0)),
        force_udp=False,
        ommit_ping=True,
        verbose=False,
    )

    connection = None
    device_read_error: Exception | None = None
    try:
        logger.info("Starting device read: branch=%s device=%s ip=%s", cfg["branch_id"], cfg["device_id"], cfg["device_ip"])
        connection = zk.connect()

        try:
            device_time = connection.get_time()
            device_local = device_time.replace(tzinfo=tz) if device_time.tzinfo is None else device_time.astimezone(tz)
            host_local = datetime.now(tz)
            skew_seconds = abs((device_local - host_local).total_seconds())
            summary["clock_skew_seconds"] = round(skew_seconds)
            if skew_seconds > int(cfg.get("clock_skew_warning_seconds", 120)):
                logger.warning("Device/PC clock difference is %.0f seconds; verify device time and PC time", skew_seconds)
        except Exception as exc:
            logger.warning("Could not read device clock: %s", exc)

        users = connection.get_users()
        employee_names = build_employee_names(users)
        records = connection.get_attendance()
        considered, inserted = insert_records_and_advance_scan(
            records, cfg, tz, scan_started_utc, employee_names,
        )
        summary.update(
            device_ok=True,
            device_users=len(users),
            device_records=len(records),
            eligible=considered,
            queued=inserted,
        )
        logger.info(
            "Device read complete: device_records=%s eligible_in_window=%s newly_queued=%s",
            len(records), considered, inserted
        )
    except Exception as exc:
        device_read_error = exc
        summary.update(device_ok=False, device_error=f"{type(exc).__name__}: {exc}")
        logger.exception("Could not read from fingerprint device")
    finally:
        if connection is not None:
            try:
                connection.disconnect()
            except Exception:
                logger.exception("Error while disconnecting from device")

    # Even if the device is temporarily offline, upload any batches already stored locally.
    summary["upload_ok"] = False
    sent = send_pending(cfg, should_stop)
    summary.update(upload_ok=True, sent=sent)
    logger.info("Sync cycle completed: records_acknowledged=%s", sent)
    if device_read_error is not None:
        raise device_read_error


def pending_summary() -> dict[str, Any]:
    if not DB_PATH.exists():
        return {"pending_records": 0, "oldest_pending_utc": None}
    db = db_connect()
    try:
        count, oldest = db.execute(
            "SELECT COUNT(*), MIN(created_at_utc) FROM outbox WHERE sent_at_utc IS NULL"
        ).fetchone()
    finally:
        db.close()
    return {"pending_records": int(count), "oldest_pending_utc": oldest}


def run_once() -> None:
    sync_once()


if __name__ == "__main__":
    from main import main

    raise SystemExit(main(["once"]))
