"""The recordKey is the server's idempotency key; it must be computed identically on both sides."""

from __future__ import annotations

import json
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

import agent
from conftest import CAIRO, ROOT, base_config

SERVER_VALIDATOR = ROOT.parent / "Attendance API" / "dist" / "src" / "schemas" / "attendance.schema.js"

NODE_CHECK = """
import { readFileSync } from 'node:fs';
const { validatePayload } = await import(process.argv[1]);
try { validatePayload(JSON.parse(readFileSync(0, 'utf8'))); console.log('VALID'); }
catch (error) { console.log('REJECTED ' + (error.code ?? '') + ' ' + error.message); }
"""


def record(employee_id: str, local: datetime, status: int = 1, punch: int = 0, uid: int = 7):
    return SimpleNamespace(user_id=employee_id, timestamp=local, status=status, punch=punch, uid=uid)


def batch(records):
    cfg = base_config()
    return {
        "schemaVersion": 1, "branchId": cfg["branch_id"], "deviceId": cfg["device_id"],
        "deviceIp": cfg["device_ip"], "deviceModel": cfg["device_model"],
        "sentAtUtc": agent.iso_utc(datetime.now(timezone.utc)),
        "records": [agent.make_record_payload(r, cfg, CAIRO) for r in records],
    }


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
    assert a["occurredAtUtc"] == "2026-01-15T06:00:00Z"
    assert a["occurredAtLocal"] == "2026-01-15T08:00:00"


@pytest.mark.skipif(shutil.which("node") is None or not SERVER_VALIDATOR.exists(),
                    reason="needs node and the built server (Attendance API/dist)")
def test_server_validator_accepts_agent_keys_and_rejects_tampering():
    def check(body) -> str:
        result = subprocess.run(
            ["node", "--input-type=module", "-e", NODE_CHECK, SERVER_VALIDATOR.as_uri()],
            input=json.dumps(body, ensure_ascii=False), capture_output=True, text=True,
            encoding="utf-8", timeout=60,
        )
        assert result.returncode == 0, result.stderr
        return result.stdout.strip()

    assert check(batch(SAMPLES)) == "VALID"
    tampered = batch(SAMPLES[:1])
    tampered["records"][0]["employeeId"] = "1002"
    assert check(tampered).startswith("REJECTED INVALID_PAYLOAD")
