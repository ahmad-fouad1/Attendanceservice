"""Process lifecycle: the same contract WinSW relies on, exercised on real processes.

Runs ``python main.py`` by default, or the frozen build when AGENT_EXE is set (build.ps1 does
this). It does not install a Windows service; tests\\windows\\Invoke-ServiceAcceptanceTests.ps1
covers that on an elevated test PC.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

import agent
import maintenance
from conftest import FakeIngestServer, ROOT, base_config, free_port, outbox, write_json


def command(*args: str) -> list[str]:
    exe = os.environ.get("AGENT_EXE")
    return [exe, *args] if exe else [sys.executable, str(ROOT / "main.py"), *args]


@pytest.fixture
def env(data_dir, tmp_path):
    values = dict(os.environ)
    values["PHARMACY_ATTENDANCE_DATA_DIR"] = str(data_dir)
    values["PHARMACY_ATTENDANCE_LEGACY_DIR"] = str(tmp_path / "legacy")
    values.pop("ATTENDANCE_POLL_INTERVAL_SECONDS", None)
    return values


def configure(api_url: str) -> None:
    # The device port is closed, so every device read fails fast (a branch with the K30 offline).
    write_json(agent.CONFIG_PATH, base_config(api_url=api_url, device_port=free_port()))


def run(env, *args: str, timeout: float = 60) -> subprocess.CompletedProcess:
    return subprocess.run(command(*args), env=env, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=timeout)


def start(env) -> subprocess.Popen:
    return subprocess.Popen(command("run"), env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def status_file() -> dict:
    try:
        return json.loads((agent.DATA_DIR / "status.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def wait_for(predicate, timeout: float = 60, what: str = "condition"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.25)
    raise AssertionError(f"Timed out waiting for {what}; status.json = {status_file()}")


def stop(env, proc: subprocess.Popen) -> int:
    assert run(env, "stop", "run").returncode == 0
    return proc.wait(timeout=60)


def seed_pending(keys: list[str]) -> None:
    db = agent.db_connect()
    with db:
        for key in keys:
            db.execute("INSERT INTO outbox(record_key, payload_json, created_at_utc) VALUES(?, ?, ?)",
                       (key, json.dumps({"recordKey": key}), "2026-11-14T00:00:00Z"))
    db.close()


def test_run_status_single_instance_and_graceful_stop(env, server):
    configure(server.url)
    (agent.DATA_DIR / "stop.request").write_text("stale", encoding="ascii")
    proc = start(env)
    try:
        wait_for(lambda: status_file().get("state") == "running", what="state running")
        assert proc.poll() is None, "a stale stop request from an earlier run must not stop a new one"

        second = run(env, "run")
        assert second.returncode == 4, second.stderr

        wait_for(lambda: status_file().get("lastCycleFinishedUtc"), what="first cycle")
        result = run(env, "status")
        report = json.loads(result.stdout)
        assert result.returncode == 1 and report["health"] == "degraded"
        assert report["processRunning"] is True
        assert report["lastError"]["phase"] == "device"
        assert report["version"] == run(env, "version").stdout.strip()
    finally:
        code = stop(env, proc)
    assert code == 0
    assert status_file()["state"] == "stopped"
    assert run(env, "status").returncode == 2
    events = [json.loads(line).get("event") for line in
              (agent.DATA_DIR / "logs" / "agent.log").read_text(encoding="utf-8").splitlines()]
    assert "agent_running" in events and "agent_stopped" in events


def test_kill_and_restart_delivers_pending_records(env):
    port = free_port()
    configure(f"http://127.0.0.1:{port}/api/v1/attendance/ingest")
    keys = [f"pending-{i}" for i in range(3)]
    seed_pending(keys)

    proc = start(env)
    try:
        wait_for(lambda: status_file().get("lastError", {}) and status_file()["lastError"].get("phase") == "upload",
                 what="failed upload while the API is down")
    finally:
        proc.kill()  # unexpected termination: no graceful shutdown
        proc.wait(timeout=30)

    assert status_file()["state"] == "running", "status.json still claims running after a crash"
    result = run(env, "status")
    assert result.returncode == 2 and json.loads(result.stdout)["health"] == "not-running"
    assert maintenance.integrity_ok(agent.DB_PATH)[0]
    assert [sent for _, sent in outbox(agent.DB_PATH)] == [None, None, None]

    api = FakeIngestServer().start(port)
    proc = start(env)
    try:
        wait_for(lambda: len(api.records) == 3, what="redelivery after restart")
        wait_for(lambda: all(sent for _, sent in outbox(agent.DB_PATH)), what="local acknowledgement")
    finally:
        assert stop(env, proc) == 0
        api.stop()
    assert sorted(api.records) == keys


def test_invalid_config_exits_with_code_2(env):
    write_json(agent.CONFIG_PATH, base_config(api_token="REPLACE_WITH_BRANCH_TOKEN"))
    result = run(env, "run")
    assert result.returncode == 2
    assert status_file()["state"] == "error" and status_file()["lastError"]["phase"] == "config"


def test_corrupt_database_exits_with_code_3(env, server):
    configure(server.url)
    agent.DB_PATH.write_bytes(b"SQLite format 3\x00" + b"\xff" * 4096)
    result = run(env, "run")
    assert result.returncode == 3
    assert status_file()["lastError"]["phase"] == "database"
    assert agent.DB_PATH.exists(), "a corrupt database is never deleted automatically"


def test_self_test_and_version(env):
    result = run(env, "self-test")
    assert result.returncode == 0, result.stdout + result.stderr
    report = json.loads(result.stdout)
    assert report["ok"] is True
    if os.environ.get("AGENT_EXE"):
        assert report["frozen"] is True
    expected = (Path(ROOT) / "VERSION.txt").read_text(encoding="utf-8").strip()
    assert run(env, "version").stdout.strip() == expected
