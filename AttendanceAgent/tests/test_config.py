from __future__ import annotations

import json

import pytest

import agent
import dpapi
import main
import maintenance
from conftest import TEST_TOKEN, base_config, write_json


def test_valid_config_loads(write_config):
    write_config()
    cfg = agent.load_config()
    assert cfg["branch_id"] == "BR-TEST"
    assert cfg["api_token"] == TEST_TOKEN


@pytest.mark.parametrize("overrides, message", [
    ({"branch_id": "REPLACE_WITH_BRANCH_ID"}, "placeholder"),
    ({"api_token": "REPLACE_WITH_BRANCH_TOKEN_" + "x" * 20}, "placeholder"),
    ({"api_token": "short"}, "at least 32"),
    ({"api_token": "a b" + "x" * 40}, "no spaces"),
    ({"api_url": "http://server.example/api"}, "HTTPS"),
    ({"api_url": "https://user:pw@server.example/api"}, "credentials"),
    ({"device_ip": "device.local"}, "IPv4 or IPv6"),
    ({"timezone": "Mars/Base"}, "IANA"),
    ({"device_port": 70000}, "between 1 and 65535"),
    ({"poll_interval_seconds": 10}, "between 60"),
    ({"batch_size": True}, "integer"),
    ({"branch_id": " BR-TEST"}, "surrounding spaces"),
    ({"device_id": ""}, "Missing required"),
])
def test_invalid_config_is_rejected(overrides, message):
    with pytest.raises(agent.ConfigError, match=message):
        agent.validate_config(base_config(**overrides))


def test_http_allowed_only_for_loopback():
    agent.validate_config(base_config(api_url="http://localhost:8080/api/v1/attendance/ingest"))
    agent.validate_config(base_config(api_url="http://[::1]:8080/api/v1/attendance/ingest"))


def test_missing_and_malformed_files(data_dir):
    with pytest.raises(agent.ConfigError, match="Missing"):
        agent.load_config()
    agent.CONFIG_PATH.write_text("{not json", encoding="utf-8")
    with pytest.raises(agent.ConfigError, match="not valid JSON"):
        agent.load_config()


def test_utf8_bom_is_accepted(data_dir):
    # Notepad and PowerShell 5.1 write UTF-8 with a BOM.
    agent.CONFIG_PATH.write_bytes(b"\xef\xbb\xbf" + json.dumps(base_config()).encode("utf-8"))
    assert agent.load_config()["device_id"] == "K30-TEST-01"


def test_dpapi_roundtrip_and_tamper_detection():
    protected = dpapi.protect(TEST_TOKEN)
    assert protected.startswith(dpapi.PREFIX) and TEST_TOKEN not in protected
    assert dpapi.unprotect(protected) == TEST_TOKEN
    with pytest.raises(agent.ConfigError, match="decrypted"):
        agent.resolve_token(protected[:-8] + "AAAAAAA=")


def test_protect_config_encrypts_in_place_and_keeps_schema(write_config):
    original = write_config()
    assert maintenance.protect_config() is True
    stored = json.loads(agent.CONFIG_PATH.read_text(encoding="utf-8"))
    assert list(stored) == list(agent.CONFIG_KEYS)
    assert stored["api_token"].startswith(dpapi.PREFIX)
    assert {k: v for k, v in stored.items() if k != "api_token"} == {k: v for k, v in original.items() if k != "api_token"}
    assert agent.load_config()["api_token"] == TEST_TOKEN
    assert maintenance.protect_config() is False


def test_install_config_new_replace_and_refuse(data_dir, tmp_path):
    staged = write_json(tmp_path / "staged.json", base_config())
    maintenance.install_config(staged, replace=False)
    assert not staged.exists(), "the plaintext staged file must be removed"
    first = agent.CONFIG_PATH.read_text(encoding="utf-8")
    assert TEST_TOKEN not in first

    staged = write_json(tmp_path / "staged.json", base_config(device_id="K30-TEST-02"))
    with pytest.raises(maintenance.ConfigExistsError):
        maintenance.install_config(staged, replace=False)
    assert not staged.exists()
    assert agent.CONFIG_PATH.read_text(encoding="utf-8") == first

    staged = write_json(tmp_path / "staged.json", base_config(device_id="K30-TEST-02"))
    maintenance.install_config(staged, replace=True)
    assert agent.load_config()["device_id"] == "K30-TEST-02"
    saved = list((data_dir / "backups").glob("config-*.json"))
    assert len(saved) == 1 and saved[0].read_text(encoding="utf-8") == first


def test_install_config_rejects_invalid_and_keeps_existing(data_dir, tmp_path):
    staged = write_json(tmp_path / "staged.json", base_config())
    maintenance.install_config(staged, replace=False)
    before = agent.CONFIG_PATH.read_text(encoding="utf-8")
    staged = write_json(tmp_path / "staged.json", base_config(api_token="short"))
    with pytest.raises(agent.ConfigError):
        maintenance.install_config(staged, replace=True)
    assert not staged.exists()
    assert agent.CONFIG_PATH.read_text(encoding="utf-8") == before


def test_cli_install_config_exit_codes(data_dir, tmp_path):
    result = tmp_path / "result.txt"
    staged = write_json(tmp_path / "staged.json", base_config())
    assert main.main(["install-config", "--source", str(staged), "--result-file", str(result)]) == main.EXIT_OK
    assert result.read_text(encoding="utf-8").startswith("OK")
    staged = write_json(tmp_path / "staged.json", base_config())
    assert main.main(["install-config", "--source", str(staged), "--result-file", str(result)]) == main.EXIT_CONFIG_EXISTS
    staged = write_json(tmp_path / "staged.json", base_config(timezone="Nope/Nope"))
    assert main.main(["install-config", "--source", str(staged), "--replace", "--result-file", str(result)]) == main.EXIT_CONFIG
    assert result.read_text(encoding="utf-8").startswith("ERROR")


def test_cli_check_config_reports_protection(write_config, capsys):
    write_config()
    assert main.main(["check-config"]) == main.EXIT_OK
    assert "PLAINTEXT" in capsys.readouterr().out
    maintenance.protect_config()
    assert main.main(["check-config"]) == main.EXIT_OK
    assert "DPAPI-protected" in capsys.readouterr().out
    write_config(device_ip="not-an-ip")
    assert main.main(["check-config"]) == main.EXIT_CONFIG
