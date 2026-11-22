from __future__ import annotations

import json
import logging
import socket
import sys
import threading
import time
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from zoneinfo import ZoneInfo

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import agent  # noqa: E402

# Test-only value; never a real branch token.
TEST_TOKEN = "test-token-" + "x" * 40
CAIRO = ZoneInfo("Africa/Cairo")


def base_config(api_url: str = "http://127.0.0.1:9/api/v1/attendance/ingest", **overrides: Any) -> dict[str, Any]:
    cfg = {
        "branch_id": "BR-TEST",
        "device_id": "K30-TEST-01",
        "device_model": "ZKTeco K30",
        "device_ip": "127.0.0.1",
        "device_port": 4370,
        "device_comm_password": 0,
        "device_timeout_seconds": 1,
        "api_url": api_url,
        "api_token": TEST_TOKEN,
        "timezone": "Africa/Cairo",
        "initial_lookback_hours": 24,
        "overlap_hours": 24,
        "batch_size": 200,
        "http_timeout_seconds": 5,
        "clock_skew_warning_seconds": 120,
        "poll_interval_seconds": 300,
    }
    cfg.update(overrides)
    return cfg


def write_json(path: Path, data: Any) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    return path


@pytest.fixture
def data_dir(tmp_path, monkeypatch) -> Path:
    directory = tmp_path / "data"
    directory.mkdir()
    monkeypatch.setattr(agent, "DATA_DIR", directory)
    monkeypatch.setattr(agent, "LOG_DIR", directory / "logs")
    monkeypatch.setattr(agent, "DB_PATH", directory / "agent.sqlite3")
    monkeypatch.setattr(agent, "CONFIG_PATH", directory / "config.json")
    monkeypatch.setenv("PHARMACY_ATTENDANCE_LEGACY_DIR", str(tmp_path / "legacy"))
    monkeypatch.delenv("ATTENDANCE_POLL_INTERVAL_SECONDS", raising=False)
    yield directory
    log = logging.getLogger("attendance_agent")
    for handler in list(log.handlers):
        log.removeHandler(handler)
        handler.close()


@pytest.fixture
def write_config(data_dir):
    def _write(**overrides: Any) -> dict[str, Any]:
        cfg = base_config(**overrides)
        write_json(agent.CONFIG_PATH, cfg)
        return cfg
    return _write


def punch(employee_id: str, minutes_ago: int, status: int = 1, punch_value: int = 0, uid: int = 1):
    local_now = datetime.now(CAIRO).replace(tzinfo=None, microsecond=0)
    return SimpleNamespace(user_id=employee_id, timestamp=local_now - timedelta(minutes=minutes_ago),
                           status=status, punch=punch_value, uid=uid)


class FakeDevice:
    """Stands in for pyzk's ZK class. Clearing device data fails the test."""

    def __init__(self) -> None:
        self.records: list[Any] = []
        self.users: list[Any] = []
        self.fail: Exception | None = None
        self.connects = 0

    def factory(self, *_args, **_kwargs):
        device = self

        class Connection:
            def get_time(self):
                return datetime.now(CAIRO).replace(tzinfo=None)

            def get_users(self):
                return list(device.users)

            def get_attendance(self):
                return list(device.records)

            def disconnect(self):
                pass

            def clear_attendance(self):
                raise AssertionError("The agent must never clear attendance on the device")

        class ZK:
            def connect(self):
                device.connects += 1
                if device.fail is not None:
                    raise device.fail
                return Connection()

        return ZK()


@pytest.fixture
def device(monkeypatch) -> FakeDevice:
    fake = FakeDevice()
    monkeypatch.setattr(agent, "ZK", fake.factory)
    return fake


class FakeIngestServer:
    """Idempotent stand-in for POST /api/v1/attendance/ingest (same auth and response shape).

    ``actions`` is consumed one per non-empty batch:
      ok       commit, then 200 {"ok": true, "accepted", "duplicates"}
      error500 no commit, 500
      slow     commit, then answer after ``delay`` seconds (the client times out first)
      drop     commit, then close the connection without a response (ACK lost)
      not_ok   no commit, 200 {"ok": false}
      garbage  no commit, 200 text/html
    """

    def __init__(self, token: str = TEST_TOKEN) -> None:
        self.token = token
        self.records: dict[str, dict[str, Any]] = {}
        self.actions: list[str] = []
        self.requests: list[dict[str, Any]] = []
        self.delay = 3.0
        self.lock = threading.Lock()
        self._httpd: ThreadingHTTPServer | None = None
        self.port = 0

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/api/v1/attendance/ingest"

    def commit(self, records: list[dict[str, Any]]) -> tuple[int, int]:
        with self.lock:
            accepted = 0
            for record in records:
                if record["recordKey"] not in self.records:
                    self.records[record["recordKey"]] = record
                    accepted += 1
            return accepted, len(records) - accepted

    def start(self, port: int = 0) -> "FakeIngestServer":
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def reply(self, status: int, body: Any, content_type: str = "application/json") -> None:
                data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
                if self.headers.get("Authorization") != f"Bearer {server.token}":
                    return self.reply(401, {"ok": False, "error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                records = body.get("records") or []
                if not records:
                    return self.reply(400, {"ok": False, "error": {"code": "INVALID_PAYLOAD", "message": "empty"}})
                with server.lock:
                    action = server.actions.pop(0) if server.actions else "ok"
                    server.requests.append({"action": action, "count": len(records), "body": body})
                if action == "error500":
                    return self.reply(500, {"ok": False, "error": {"code": "INTERNAL", "message": "boom"}})
                if action == "not_ok":
                    return self.reply(200, {"ok": False})
                if action == "garbage":
                    return self.reply(200, b"<html>proxy page</html>", "text/html")
                accepted, duplicates = server.commit(records)
                if action == "drop":
                    self.close_connection = True
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return None
                if action == "slow":
                    time.sleep(server.delay)
                return self.reply(200, {"ok": True, "accepted": accepted, "duplicates": duplicates})

        self._httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self._httpd.daemon_threads = True
        self.port = self._httpd.server_address[1]
        threading.Thread(target=self._httpd.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None


@pytest.fixture
def server():
    fake = FakeIngestServer().start()
    yield fake
    fake.stop()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def outbox(db_path: Path) -> list[tuple[str, str | None]]:
    import sqlite3
    db = sqlite3.connect(db_path)
    try:
        return db.execute("SELECT record_key, sent_at_utc FROM outbox ORDER BY record_key").fetchall()
    finally:
        db.close()
