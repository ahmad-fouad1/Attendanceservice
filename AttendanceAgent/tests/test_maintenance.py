from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest

import agent
import main
import maintenance
from conftest import base_config, outbox, punch, write_json


def seed(count: int = 3, prefix: str = "k") -> None:
    db = agent.db_connect()
    with db:
        for i in range(count):
            db.execute("INSERT INTO outbox(record_key, payload_json, created_at_utc) VALUES(?, '{}', ?)",
                       (f"{prefix}{i}", "2026-11-14T00:00:00Z"))
    db.close()


def corrupt(path) -> None:
    path.write_bytes(b"SQLite format 3\x00" + b"\xff" * 4096)


def test_backup_is_a_verified_consistent_copy(data_dir):
    assert maintenance.backup_database("manual") is None
    seed(3)
    holder = agent.db_connect()  # an open connection keeps recent pages in the WAL
    try:
        target = maintenance.backup_database("manual")
        assert maintenance.integrity_ok(target)[0]
        assert len(outbox(target)) == 3
    finally:
        holder.close()


def test_backup_rotation_only_touches_backup_copies(data_dir, monkeypatch):
    seed(1)
    monkeypatch.setitem(maintenance.BACKUP_RETENTION, "manual", 2)
    made = [maintenance.backup_database("manual") for _ in range(4)]
    remaining = maintenance.list_backups("manual")
    assert remaining == made[-2:]
    assert agent.DB_PATH.exists() and len(outbox(agent.DB_PATH)) == 1


def test_daily_backup_runs_once_per_day(data_dir):
    seed(1)
    first = maintenance.daily_backup_if_due()
    assert first is not None
    assert maintenance.daily_backup_if_due() is None
    later = datetime.now(timezone.utc) + timedelta(hours=25)
    assert maintenance.daily_backup_if_due(later) is not None


def test_corrupt_database_is_detected(data_dir):
    maintenance.check_database()
    seed(1)
    maintenance.check_database()
    corrupt(agent.DB_PATH)
    with pytest.raises(maintenance.DatabaseError, match="restore"):
        maintenance.check_database()


def test_restore_replaces_and_quarantines_never_deletes(data_dir):
    seed(2, "good")
    backup = maintenance.backup_database("manual")
    seed(1, "late")
    moved = maintenance.restore_database(backup)
    assert [k for k, _ in outbox(agent.DB_PATH)] == ["good0", "good1"]
    assert moved is not None and moved.parent.name == "quarantine"
    assert "late0" in [k for k, _ in outbox(moved)]
    assert maintenance.list_backups("prerestore"), "a pre-restore backup of the live database is kept"


def test_restore_of_a_corrupt_database_without_prerestore_backup(data_dir):
    seed(2)
    backup = maintenance.backup_database("manual")
    corrupt(agent.DB_PATH)
    moved = maintenance.restore_database(backup)
    assert len(outbox(agent.DB_PATH)) == 2
    assert moved.exists(), "the corrupt file is kept in quarantine for analysis"
    assert maintenance.list_backups("prerestore") == []


def test_restore_refuses_a_bad_backup(data_dir, tmp_path):
    seed(2)
    bad = tmp_path / "bad.sqlite3"
    corrupt(bad)
    with pytest.raises(maintenance.DatabaseError):
        maintenance.restore_database(bad)
    with pytest.raises(maintenance.DatabaseError, match="not found"):
        maintenance.restore_database(tmp_path / "missing.sqlite3")
    assert len(outbox(agent.DB_PATH)) == 2


def test_migrate_legacy_copies_and_leaves_originals(data_dir, tmp_path):
    legacy = tmp_path / "legacy"
    write_json(legacy / "config.json", base_config())
    old = sqlite3.connect(legacy / "agent.sqlite3")
    old.execute("CREATE TABLE outbox (record_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, "
                "created_at_utc TEXT NOT NULL, sent_at_utc TEXT NULL)")
    old.execute("INSERT INTO outbox VALUES('legacy-pending', '{}', '2026-01-01T00:00:00Z', NULL)")
    old.commit()
    old.close()

    result = maintenance.migrate_legacy()
    assert result["config"] == "copied" and result["database"] == "copied"
    assert outbox(agent.DB_PATH) == [("legacy-pending", None)]
    assert (legacy / "config.json").exists() and (legacy / "agent.sqlite3").exists()
    agent.db_connect().close()  # the v2 schema opens a v1 database unchanged

    again = maintenance.migrate_legacy()
    assert again["config"] == "kept-existing" and again["database"] == "kept-existing"


def test_cli_migrate_legacy_protects_the_copied_token(data_dir, tmp_path, capsys):
    write_json(tmp_path / "legacy" / "config.json", base_config())
    assert main.main(["migrate-legacy"]) == main.EXIT_OK
    out = json.loads(capsys.readouterr().out)
    assert out["tokenProtected"] is True
    assert json.loads(agent.CONFIG_PATH.read_text(encoding="utf-8"))["api_token"].startswith("DPAPI:")


# ---- command-line contract used by the installer and operators ----

def test_once_exit_codes(data_dir, write_config, device, server, capsys):
    assert main.main(["once"]) == main.EXIT_CONFIG
    write_config(api_url=server.url)
    device.records = [punch("1", 5)]
    assert main.main(["once"]) == main.EXIT_OK
    assert json.loads(capsys.readouterr().out)["ok"] is True
    corrupt(agent.DB_PATH)
    for sidecar in ("-wal", "-shm"):
        agent.DB_PATH.with_name(agent.DB_PATH.name + sidecar).unlink(missing_ok=True)
    assert main.main(["once"]) == main.EXIT_DATABASE


def test_maintenance_commands_refuse_while_agent_holds_the_lock(data_dir, write_config):
    write_config()
    import instance
    lock = instance.InstanceLock(main.lock_path())
    assert lock.acquire()
    try:
        assert main.main(["once"]) == main.EXIT_ALREADY_RUNNING
        assert main.main(["migrate-legacy"]) == main.EXIT_ALREADY_RUNNING
        assert main.main(["restore", "--file", "x", "--confirm"]) == main.EXIT_ALREADY_RUNNING
    finally:
        lock.release()


def test_restore_requires_confirmation(data_dir):
    assert main.main(["restore", "--file", "x"]) == main.EXIT_FAILURE


def test_status_without_a_running_agent(data_dir, capsys):
    assert main.main(["status"]) == 2
    assert json.loads(capsys.readouterr().out)["health"] == "not-running"


def test_stop_writes_the_request_file_and_accepts_winsw_arguments(data_dir):
    assert main.main(["stop", "run"]) == main.EXIT_OK
    assert main.stop_path().exists()


def test_diagnose_api_probe(data_dir, write_config, server, capsys):
    write_config(api_url=server.url)
    assert main.main(["diagnose", "--skip-device"]) == main.EXIT_OK
    assert json.loads(capsys.readouterr().out)["api"]["ok"] is True
    assert server.records == {} and server.requests == [], "the probe writes no attendance data"
    server.token = "another-token-" + "z" * 30
    assert main.main(["diagnose", "--skip-device"]) == main.EXIT_FAILURE
    assert json.loads(capsys.readouterr().out)["api"]["status"] == 401
