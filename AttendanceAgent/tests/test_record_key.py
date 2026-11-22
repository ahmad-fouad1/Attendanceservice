"""The recordKey is the server's idempotency key; it must be computed identically on both sides."""

from __future__ import annotations

from datetime import datetime
from types import SimpleNamespace

import agent
from conftest import CAIRO, base_config


def record(employee_id: str, local: datetime, status: int = 1, punch: int = 0, uid: int = 7):
    return SimpleNamespace(user_id=employee_id, timestamp=local, status=status, punch=punch, uid=uid)


SAMPLES = [
    record("1001", datetime(2026, 1, 15, 8, 0, 0)),
    record("موظف-٢٣", datetime(2026, 7, 1, 23, 59, 59), status=4, punch=5, uid=65535),
    record("emoji-\U0001F600", datetime(2026, 3, 1, 0, 0, 0), uid=0),
    record("del\x7fchar", datetime(2026, 11, 14, 12, 30, 0)),
]


def test_record_key_is_deterministic_and_field_sensitive():
    cfg = base_config()
    a = agent.make_record_payload(SAMPLES[0], cfg, CAIRO)
    assert a == agent.make_record_payload(SAMPLES[0], cfg, CAIRO)
    changed = agent.make_record_payload(record("1001", datetime(2026, 1, 15, 8, 0, 1)), cfg, CAIRO)
    assert changed["recordKey"] != a["recordKey"]
    assert "occurredAtUtc" not in a
    assert "status" not in a
    assert "timeZone" not in a
    assert a["occurredAtLocal"] == "2026-01-15T08:00:00"
    assert a["employeeName"] is None


def test_employee_name_is_enriched_from_current_device_profiles():
    cfg = base_config()
    payload = agent.make_record_payload(SAMPLES[0], cfg, CAIRO, {"1001": "Ahmed Ali"})
    assert payload["employeeId"] == "1001"
    assert payload["employeeName"] == "Ahmed Ali"
    assert payload["recordKey"] == agent.make_record_payload(SAMPLES[0], cfg, CAIRO)["recordKey"]
