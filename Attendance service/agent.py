from __future__ import annotations

import hashlib
import json
import logging
import logging.handlers
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import requests
from zk import ZK

ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(r"C:\ProgramData\AttendanceAgent")
LOG_DIR = DATA_DIR / "logs"
DB_PATH = DATA_DIR / "agent.sqlite3"
CONFIG_PATH = ROOT / "config.json"


def setup_logging() -> logging.Logger:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("attendance_agent")
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        handler = logging.handlers.RotatingFileHandler(
            LOG_DIR / "agent.log", maxBytes=5_000_000, backupCount=5, encoding="utf-8"
        )
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        logger.addHandler(handler)
    return logger


logger = setup_logging()


def load_config() -> dict[str, Any]:
    if not CONFIG_PATH.exists():
        raise FileNotFoundError(
            f"Missing {CONFIG_PATH}. Copy config.example.json to config.json and edit it."
        )
    with CONFIG_PATH.open("r", encoding="utf-8") as f:
        cfg = json.load(f)

    required = ["branch_id", "device_id", "device_ip", "api_url", "api_token", "timezone"]
    missing = [key for key in required if not cfg.get(key)]
    if missing:
        raise ValueError(f"Missing required config keys: {', '.join(missing)}")
    api_url = urlsplit(str(cfg["api_url"]))
    is_local_http = (
        api_url.scheme == "http"
        and api_url.hostname in {"localhost", "127.0.0.1", "::1"}
        and api_url.username is None
        and api_url.password is None
    )
    if api_url.scheme != "https" and not is_local_http:
        raise ValueError(
            "api_url must use HTTPS, except HTTP on localhost, 127.0.0.1, or [::1] "
            "for local testing. Do not disable TLS certificate verification."
        )
    return cfg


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


def make_record_payload(record: Any, cfg: dict[str, Any], tz: ZoneInfo) -> dict[str, Any]:
    occurred_utc = to_utc(record.timestamp, tz)
    raw_uid = getattr(record, "uid", 0)
    try:
        device_record_uid = int(raw_uid or 0)
    except (TypeError, ValueError):
        device_record_uid = 0

    # UID is included as extra context, but is not trusted as the sole unique identifier.
    key_material = {
        "branchId": str(cfg["branch_id"]),
        "deviceId": str(cfg["device_id"]),
        "deviceRecordUid": device_record_uid,
        "employeeId": str(record.user_id),
        "occurredAtUtc": iso_utc(occurred_utc),
        "status": int(record.status),
        "punch": int(record.punch),
    }
    canonical = json.dumps(key_material, sort_keys=True, separators=(",", ":"))
    record_key = hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    return {
        "recordKey": record_key,
        **key_material,
        "occurredAtLocal": record.timestamp.isoformat(timespec="seconds"),
        "timeZone": cfg["timezone"],
    }


def insert_records_and_advance_scan(
    records: list[Any], cfg: dict[str, Any], tz: ZoneInfo, scan_started_utc: datetime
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
                payload = make_record_payload(record, cfg, tz)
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


def send_pending(cfg: dict[str, Any]) -> int:
    batch_size = max(1, min(int(cfg.get("batch_size", 200)), 500))
    sent_total = 0
    headers = {
        "Authorization": f"Bearer {cfg['api_token']}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }

    while True:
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


def sync_once() -> None:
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
            if skew_seconds > int(cfg.get("clock_skew_warning_seconds", 120)):
                logger.warning("Device/PC clock difference is %.0f seconds; verify device time and PC time", skew_seconds)
        except Exception as exc:
            logger.warning("Could not read device clock: %s", exc)

        records = connection.get_attendance()
        considered, inserted = insert_records_and_advance_scan(records, cfg, tz, scan_started_utc)
        logger.info(
            "Device read complete: device_records=%s eligible_in_window=%s newly_queued=%s",
            len(records), considered, inserted
        )
    except Exception as exc:
        device_read_error = exc
        logger.exception("Could not read from fingerprint device")
    finally:
        if connection is not None:
            try:
                connection.disconnect()
            except Exception:
                logger.exception("Error while disconnecting from device")

    # Even if the device is temporarily offline, upload any batches already stored locally.
    sent = send_pending(cfg)
    logger.info("Sync cycle completed: records_acknowledged=%s", sent)
    if device_read_error is not None:
        raise device_read_error


def run_once() -> None:
    sync_once()


if __name__ == "__main__":
    setup_logging()
    try:
        run_once()
    except Exception:
        logger.exception("One-shot sync failed")
        raise
