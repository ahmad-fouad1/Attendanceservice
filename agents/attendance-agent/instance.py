"""Single-instance lock and stop-request channel.

Both live in the ACL-protected data directory rather than in named kernel objects:
an unprivileged local user can pre-create a Global\\ mutex or event and block or stop
the service, but cannot create files in %ProgramData%\\PharmacyAttendanceAgent.
"""

from __future__ import annotations

import ctypes
import msvcrt
import os
import threading
from ctypes import wintypes
from pathlib import Path

_CTRL_C_EVENT = 0
_CTRL_BREAK_EVENT = 1
_CTRL_CLOSE_EVENT = 2
_CTRL_LOGOFF_EVENT = 5
_CTRL_SHUTDOWN_EVENT = 6
_handler_ref = None


def install_console_handler(stop_flag: threading.Event) -> None:
    """Turn console stop events into a graceful stop, and ignore user logoff.

    Without this, the default handler calls ExitProcess when *any* user logs off,
    because a service's console child process still receives CTRL_LOGOFF_EVENT.
    """
    global _handler_ref
    handler_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.DWORD)

    def handler(event: int) -> bool:
        if event == _CTRL_LOGOFF_EVENT:
            return True
        if event in (_CTRL_C_EVENT, _CTRL_BREAK_EVENT, _CTRL_CLOSE_EVENT, _CTRL_SHUTDOWN_EVENT):
            stop_flag.set()
            return True
        return False

    _handler_ref = handler_type(handler)
    if not ctypes.windll.kernel32.SetConsoleCtrlHandler(_handler_ref, True):
        raise OSError(ctypes.get_last_error(), "SetConsoleCtrlHandler failed")


class InstanceLock:
    """Exclusive byte-range lock released by Windows when the process exits or is killed."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._file = None

    def acquire(self) -> bool:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(self.path, "a+b")
        try:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            handle.close()
            return False
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()).encode("ascii"))
        handle.flush()
        self._file = handle
        return True

    def release(self) -> None:
        if self._file is None:
            return
        try:
            self._file.seek(0)
            msvcrt.locking(self._file.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        self._file.close()
        self._file = None

    def __enter__(self) -> "InstanceLock":
        return self

    def __exit__(self, *_exc) -> None:
        self.release()


def is_locked(path: Path) -> bool:
    """True when another process currently holds the instance lock."""
    probe = InstanceLock(path)
    if probe.acquire():
        probe.release()
        return False
    return True


def request_stop(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(str(os.getpid()), encoding="ascii")


def stop_requested(path: Path) -> bool:
    return path.exists()


def clear_stop_request(path: Path) -> None:
    try:
        path.unlink()
    except FileNotFoundError:
        pass
