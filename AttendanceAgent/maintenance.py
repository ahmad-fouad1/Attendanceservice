"""Database backup/restore, config installation, and legacy-data migration.

None of these operations delete attendance data: superseded databases are moved to
``quarantine\\`` and replaced configs are copied to ``backups\\`` first.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import agent
import dpapi

BACKUP_RETENTION = {"daily": 14, "preupdate": 10, "manual": 20, "prerestore": 10}
_BACKUP_NAME = re.compile(r"^agent-(?P<reason>[a-z]+)-(?P<stamp>\d{8}T\d{6}Z)(?:-(?P<n>\d+))?\.sqlite3$")


class DatabaseError(RuntimeError):
    """The local SQLite database failed an integrity check or could not be copied."""


def backup_dir() -> Path:
    return agent.DATA_DIR / "backups"


def quarantine_dir() -> Path:
    return agent.DATA_DIR / "quarantine"


def legacy_dir() -> Path:
    override = os.environ.get("PHARMACY_ATTENDANCE_LEGACY_DIR")
    if override:
        return Path(override)
    return Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "AttendanceAgent"


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _unique(path: Path) -> Path:
    if not path.exists():
        return path
    for n in range(1, 1000):
        candidate = path.with_name(f"{path.stem}-{n}{path.suffix}")
        if not candidate.exists():
            return candidate
    raise DatabaseError(f"Could not choose a unique file name near {path}")


def integrity_ok(path: Path, quick: bool = False) -> tuple[bool, str]:
    try:
        db = sqlite3.connect(path, timeout=30)
        try:
            rows = db.execute("PRAGMA quick_check" if quick else "PRAGMA integrity_check").fetchall()
        finally:
            db.close()
    except sqlite3.DatabaseError as exc:
        return False, str(exc)
    messages = [str(row[0]) for row in rows]
    return messages == ["ok"], "; ".join(messages[:5])


def copy_database(source: Path, target: Path) -> None:
    """Consistent copy via SQLite's online backup API (safe while WAL is active)."""
    partial = target.with_name(target.name + ".partial")
    if partial.exists():
        partial.unlink()
    src = sqlite3.connect(source, timeout=30)
    try:
        dst = sqlite3.connect(partial)
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    ok, detail = integrity_ok(partial)
    if not ok:
        partial.unlink()
        raise DatabaseError(f"Backup copy failed its integrity check: {detail}")
    os.replace(partial, target)


def backup_database(reason: str) -> Path | None:
    if reason not in BACKUP_RETENTION:
        raise ValueError(f"Unknown backup reason {reason!r}")
    if not agent.DB_PATH.exists():
        return None
    directory = backup_dir()
    directory.mkdir(parents=True, exist_ok=True)
    stamp = _stamp()
    # Never reuse a name freed by pruning, or a newer backup would sort as older.
    used = [n for s, n in map(_backup_order, list_backups(reason)) if s == stamp]
    suffix = f"-{max(used) + 1}" if used else ""
    target = _unique(directory / f"agent-{reason}-{stamp}{suffix}.sqlite3")
    copy_database(agent.DB_PATH, target)
    prune_backups(reason)
    return target


def _backup_order(path: Path) -> tuple[str, int]:
    match = _BACKUP_NAME.match(path.name)
    return match["stamp"], int(match["n"] or 0)


def list_backups(reason: str | None = None) -> list[Path]:
    directory = backup_dir()
    if not directory.exists():
        return []
    found = []
    for path in directory.iterdir():
        match = _BACKUP_NAME.match(path.name)
        if match and (reason is None or match["reason"] == reason):
            found.append(path)
    return sorted(found, key=_backup_order)


def prune_backups(reason: str) -> None:
    # Only rotates backup copies this agent created; the live database is never touched.
    backups = list_backups(reason)
    for old in backups[: max(0, len(backups) - BACKUP_RETENTION[reason])]:
        old.unlink()


def daily_backup_if_due(now: datetime | None = None) -> Path | None:
    now = now or datetime.now(timezone.utc)
    existing = list_backups("daily")
    if existing:
        stamp = _BACKUP_NAME.match(existing[-1].name)["stamp"]
        last = datetime.strptime(stamp, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        if now - last < timedelta(hours=24):
            return None
    return backup_database("daily")


def check_database() -> None:
    if not agent.DB_PATH.exists():
        return
    ok, detail = integrity_ok(agent.DB_PATH, quick=True)
    if not ok:
        raise DatabaseError(
            f"{agent.DB_PATH} failed PRAGMA quick_check ({detail}). Stop the service and run "
            "'AttendanceAgent.exe restore --file <backup> --confirm' with a file from the backups folder."
        )


def quarantine_live_database() -> Path | None:
    if not agent.DB_PATH.exists():
        return None
    directory = quarantine_dir()
    directory.mkdir(parents=True, exist_ok=True)
    target = _unique(directory / f"agent-replaced-{_stamp()}.sqlite3")
    os.replace(agent.DB_PATH, target)
    for suffix in ("-wal", "-shm"):
        sidecar = agent.DB_PATH.with_name(agent.DB_PATH.name + suffix)
        if sidecar.exists():
            os.replace(sidecar, target.with_name(target.name + suffix))
    return target


def restore_database(backup: Path) -> Path | None:
    """Replace the live database with a verified backup. Caller must hold the instance lock."""
    if not backup.is_file():
        raise DatabaseError(f"Backup not found: {backup}")
    ok, detail = integrity_ok(backup)
    if not ok:
        raise DatabaseError(f"{backup} failed its integrity check: {detail}")
    if agent.DB_PATH.exists() and integrity_ok(agent.DB_PATH, quick=True)[0]:
        backup_database("prerestore")
    moved = quarantine_live_database()
    copy_database(backup, agent.DB_PATH)
    return moved


def ordered_config(data: dict[str, Any]) -> dict[str, Any]:
    ordered = {key: data[key] for key in agent.CONFIG_KEYS if key in data}
    ordered.update({key: value for key, value in data.items() if key not in ordered})
    return ordered


def write_config_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(ordered_config(data), indent=2, ensure_ascii=False) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def protected_copy(raw: dict[str, Any], source: Path | str) -> dict[str, Any]:
    """Validate ``raw`` and return it with api_token stored as DPAPI ciphertext."""
    resolved = agent.validate_config(raw, source)
    stored = dict(raw)
    if not str(raw["api_token"]).startswith(dpapi.PREFIX):
        stored["api_token"] = dpapi.protect(resolved["api_token"])
    return stored


class ConfigExistsError(RuntimeError):
    pass


def install_config(source: Path, replace: bool) -> str:
    """Validate a staged config, protect its token, and install it atomically.

    The staged file holds a plaintext token, so it is removed on success and failure.
    """
    try:
        raw = agent.read_config_file(source)
        stored = protected_copy(raw, source)
        target = agent.CONFIG_PATH
        if target.exists():
            if not replace:
                raise ConfigExistsError(
                    f"{target} already exists. Keep it, or explicitly choose to replace it."
                )
            backup_dir().mkdir(parents=True, exist_ok=True)
            saved = _unique(backup_dir() / f"config-{_stamp()}.json")
            shutil.copy2(target, saved)
        write_config_atomic(target, stored)
        return f"Configuration saved for branch {stored['branch_id']} with a DPAPI-protected token."
    finally:
        try:
            source.unlink()
        except FileNotFoundError:
            pass


def protect_config() -> bool:
    raw = agent.read_config_file(agent.CONFIG_PATH)
    if isinstance(raw, dict) and str(raw.get("api_token", "")).startswith(dpapi.PREFIX):
        agent.validate_config(raw)
        return False
    write_config_atomic(agent.CONFIG_PATH, protected_copy(raw, agent.CONFIG_PATH))
    return True


def migrate_legacy() -> dict[str, Any]:
    """Copy v1.x config and database from %ProgramData%\\AttendanceAgent when absent here.

    Legacy files are left in place. The legacy service must be stopped first so the
    database copy is consistent.
    """
    old = legacy_dir()
    result: dict[str, Any] = {"legacyDir": str(old), "config": "absent", "database": "absent"}
    old_config = old / "config.json"
    old_db = old / "agent.sqlite3"
    agent.DATA_DIR.mkdir(parents=True, exist_ok=True)
    if old_config.is_file():
        if agent.CONFIG_PATH.exists():
            result["config"] = "kept-existing"
        else:
            shutil.copy2(old_config, agent.CONFIG_PATH)
            result["config"] = "copied"
    if old_db.is_file():
        if agent.DB_PATH.exists():
            result["database"] = "kept-existing"
        else:
            copy_database(old_db, agent.DB_PATH)
            result["database"] = "copied"
    return result
