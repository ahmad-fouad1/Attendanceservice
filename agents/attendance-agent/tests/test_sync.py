"""Delivery guarantees: at-least-once upload, local ACK only after the server confirms."""

from __future__ import annotations

import pytest
import requests
from types import SimpleNamespace

import agent
from conftest import free_port, outbox, punch


def pending(db_path):
    return [key for key, sent in outbox(db_path) if sent is None]


def sent(db_path):
    return [key for key, sent_at in outbox(db_path) if sent_at is not None]


def test_happy_path_uploads_and_acknowledges(write_config, device, server):
    write_config(api_url=server.url)
    device.records = [punch("1", 30), punch("2", 20), punch("موظف", 10)]
    summary = {}
    agent.sync_once(None, summary)
    assert summary["device_ok"] and summary["upload_ok"]
    assert summary["queued"] == 3 and summary["sent"] == 3
    assert len(server.records) == 3
    assert pending(agent.DB_PATH) == [] and len(sent(agent.DB_PATH)) == 3
    assert agent.pending_summary()["pending_records"] == 0


def test_device_profile_name_is_sent_and_removed_fields_are_absent(write_config, device, server):
    write_config(api_url=server.url)
    device.users = [SimpleNamespace(user_id="1", name="Ahmed Ali")]
    device.records = [punch("1", 30)]

    agent.sync_once()

    record = next(iter(server.records.values()))
    assert record["employeeId"] == "1"
    assert record["employeeName"] == "Ahmed Ali"
    assert "timeZone" not in record
    assert "occurredAtUtc" not in record
    assert "status" not in record


def test_device_failure_still_uploads_queue_and_keeps_checkpoint(write_config, device, server):
    write_config(api_url=server.url)
    device.records = [punch("1", 30)]
    server.actions = ["error500"]
    with pytest.raises(requests.HTTPError):
        agent.sync_once()
    assert len(pending(agent.DB_PATH)) == 1

    db = agent.db_connect()
    checkpoint = agent.get_state(db, "last_device_scan_utc")
    db.close()

    device.fail = ConnectionRefusedError("device offline")
    summary = {}
    with pytest.raises(ConnectionRefusedError):
        agent.sync_once(None, summary)
    assert summary["device_ok"] is False and summary["upload_ok"] is True and summary["sent"] == 1
    assert pending(agent.DB_PATH) == []
    db = agent.db_connect()
    assert agent.get_state(db, "last_device_scan_utc") == checkpoint, "a failed read must not advance the scan window"
    db.close()


def test_internet_outage_then_recovery(write_config, device, server):
    down_port = free_port()
    write_config(api_url=f"http://127.0.0.1:{down_port}/api/v1/attendance/ingest")
    device.records = [punch("1", 30), punch("2", 25)]
    summary = {}
    with pytest.raises(requests.ConnectionError):
        agent.sync_once(None, summary)
    assert summary["device_ok"] is True and summary["upload_ok"] is False
    assert len(pending(agent.DB_PATH)) == 2

    device.records.append(punch("3", 5))
    with pytest.raises(requests.ConnectionError):
        agent.sync_once()
    assert len(pending(agent.DB_PATH)) == 3

    write_config(api_url=server.url)
    agent.sync_once()
    assert pending(agent.DB_PATH) == [] and len(server.records) == 3


def test_api_timeout_keeps_batch_and_retry_is_idempotent(write_config, device, server):
    write_config(api_url=server.url, http_timeout_seconds=1)
    server.delay = 3
    server.actions = ["slow"]
    device.records = [punch("1", 30), punch("2", 20)]
    with pytest.raises(requests.Timeout):
        agent.sync_once()
    assert len(pending(agent.DB_PATH)) == 2
    assert len(server.records) == 2, "the server committed even though the client timed out"

    agent.sync_once()
    assert pending(agent.DB_PATH) == []
    assert len(server.records) == 2
    assert server.requests[-1]["count"] == 2


def test_ack_lost_after_server_commit_is_redelivered_without_duplicates(write_config, device, server):
    write_config(api_url=server.url)
    server.actions = ["drop"]
    device.records = [punch("1", 30), punch("2", 20), punch("3", 10)]
    with pytest.raises(requests.ConnectionError):
        agent.sync_once()
    assert len(pending(agent.DB_PATH)) == 3, "no local ACK without a server confirmation"
    assert len(server.records) == 3

    agent.sync_once()
    assert pending(agent.DB_PATH) == []
    assert len(server.records) == 3
    assert [r["action"] for r in server.requests] == ["drop", "ok"]


@pytest.mark.parametrize("action", ["not_ok", "garbage", "error500"])
def test_unconfirmed_responses_are_not_acknowledged(write_config, device, server, action):
    write_config(api_url=server.url)
    server.actions = [action]
    device.records = [punch("1", 30)]
    with pytest.raises((RuntimeError, requests.HTTPError)):
        agent.sync_once()
    assert len(pending(agent.DB_PATH)) == 1
    agent.sync_once()
    assert pending(agent.DB_PATH) == []


def test_rejected_token_keeps_records(write_config, device, server):
    write_config(api_url=server.url)
    server.token = "a-different-token-" + "y" * 30
    device.records = [punch("1", 30)]
    with pytest.raises(requests.HTTPError):
        agent.sync_once()
    assert len(pending(agent.DB_PATH)) == 1 and server.records == {}


def test_repeated_device_reads_do_not_requeue(write_config, device, server):
    write_config(api_url=server.url)
    device.records = [punch("1", 30), punch("2", 20)]
    agent.sync_once()
    agent.sync_once()
    summary = {}
    agent.sync_once(None, summary)
    assert summary["eligible"] == 2 and summary["queued"] == 0 and summary["sent"] == 0
    assert len(outbox(agent.DB_PATH)) == 2
    assert sum(r["count"] for r in server.requests) == 2


def test_duplicate_batch_resent_from_another_copy_is_counted_once(write_config, device, server):
    write_config(api_url=server.url)
    device.records = [punch("1", 30), punch("2", 20)]
    agent.sync_once()
    db = agent.db_connect()
    with db:
        db.execute("UPDATE outbox SET sent_at_utc = NULL")
    db.close()
    agent.sync_once()
    assert len(server.records) == 2
    assert pending(agent.DB_PATH) == []


def test_batches_and_stop_between_batches(write_config, device, server):
    write_config(api_url=server.url, batch_size=2)
    device.records = [punch(str(i), 50 - i) for i in range(5)]
    calls = {"n": 0}

    def stop_after_first_batch():
        calls["n"] += 1
        return calls["n"] > 1

    agent.sync_once(stop_after_first_batch)
    assert len(server.requests) == 1 and len(pending(agent.DB_PATH)) == 3
    agent.sync_once()
    assert [r["count"] for r in server.requests] == [2, 2, 1]
    assert pending(agent.DB_PATH) == []


def test_records_outside_the_window_are_ignored(write_config, device, server):
    write_config(api_url=server.url, initial_lookback_hours=1)
    device.records = [punch("old", 180), punch("new", 10)]
    summary = {}
    agent.sync_once(None, summary)
    assert summary["device_records"] == 2 and summary["eligible"] == 1
    assert [r["employeeId"] for r in server.records.values()] == ["new"]


def test_failed_local_transaction_rolls_back_everything(write_config, device, monkeypatch):
    write_config()
    device.records = [punch("1", 30), punch("2", 20)]
    real = agent.make_record_payload
    calls = {"n": 0}

    def fail_on_second(*args):
        calls["n"] += 1
        if calls["n"] == 2:
            raise OSError("disk full")
        return real(*args)

    monkeypatch.setattr(agent, "make_record_payload", fail_on_second)
    monkeypatch.setattr(agent, "send_pending", lambda *_a, **_k: 0)
    with pytest.raises(OSError):
        agent.sync_once()
    assert outbox(agent.DB_PATH) == []
    db = agent.db_connect()
    assert agent.get_state(db, "last_device_scan_utc") is None
    db.close()


def test_agent_never_clears_device_data():
    import main
    from pathlib import Path
    for module in (agent, main):
        source = Path(module.__file__).read_text(encoding="utf-8")
        for forbidden in ("clear_attendance", "clear_data", "delete_user"):
            assert forbidden not in source, f"{forbidden} found in {module.__name__}"
