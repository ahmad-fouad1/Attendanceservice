"""Windows DPAPI helpers for protecting the branch API token at rest.

The agent stores ``api_token`` in config.json as ``DPAPI:<base64>``. Decryption is
machine-scoped (CRYPTPROTECT_LOCAL_MACHINE) so the Windows Service can read it without
an interactive profile, while the file's ACL still limits access to SYSTEM,
Administrators, and the service SID.
"""

from __future__ import annotations

import base64
import ctypes
import sys
from ctypes import wintypes

PREFIX = "DPAPI:"
ENTROPY = b"PharmacyAttendanceAgent/config/v1"

_CRYPTPROTECT_UI_FORBIDDEN = 0x1
_CRYPTPROTECT_LOCAL_MACHINE = 0x4


class DpapiError(RuntimeError):
    """Raised when Windows DPAPI cannot protect or unprotect a value."""


class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _blob(data: bytes) -> tuple[_DataBlob, ctypes.Array[ctypes.c_char]]:
    if not data:
        return _DataBlob(0, ctypes.POINTER(ctypes.c_char)()), ctypes.create_string_buffer(1)
    buffer = ctypes.create_string_buffer(data, len(data))
    return _DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char))), buffer


def _libraries():
    if sys.platform != "win32":
        raise DpapiError("DPAPI is only available on Windows.")
    if not hasattr(_libraries, "_cache"):
        crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        crypt32.CryptProtectData.argtypes = [
            ctypes.POINTER(_DataBlob),
            wintypes.LPCWSTR,
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(_DataBlob),
        ]
        crypt32.CryptProtectData.restype = wintypes.BOOL
        crypt32.CryptUnprotectData.argtypes = [
            ctypes.POINTER(_DataBlob),
            ctypes.POINTER(wintypes.LPWSTR),
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(_DataBlob),
        ]
        crypt32.CryptUnprotectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        _libraries._cache = (crypt32, kernel32)
    return _libraries._cache


def protect(secret: str) -> str:
    """Return ``DPAPI:<base64>`` for a nonempty secret."""
    if not isinstance(secret, str) or not secret:
        raise DpapiError("Only a nonempty string can be protected.")
    crypt32, _ = _libraries()
    data_in, _keep_in = _blob(secret.encode("utf-8"))
    entropy, _keep_entropy = _blob(ENTROPY)
    data_out = _DataBlob()
    flags = _CRYPTPROTECT_UI_FORBIDDEN | _CRYPTPROTECT_LOCAL_MACHINE
    if not crypt32.CryptProtectData(
        ctypes.byref(data_in), "PharmacyAttendanceAgent", ctypes.byref(entropy),
        None, None, flags, ctypes.byref(data_out),
    ):
        raise DpapiError(f"CryptProtectData failed with error {ctypes.get_last_error()}.")
    try:
        encrypted = ctypes.string_at(data_out.pbData, data_out.cbData)
    finally:
        ctypes.WinDLL("kernel32").LocalFree(data_out.pbData)
    return PREFIX + base64.b64encode(encrypted).decode("ascii")


def unprotect(value: str) -> str:
    """Decrypt a value produced by :func:`protect` (with or without the prefix)."""
    if not isinstance(value, str) or not value:
        raise DpapiError("The protected value is empty.")
    encoded = value[len(PREFIX):] if value.startswith(PREFIX) else value
    try:
        encrypted = base64.b64decode(encoded, validate=True)
    except Exception as exc:
        raise DpapiError("The protected token is not valid base64.") from exc
    crypt32, _ = _libraries()
    data_in, _keep_in = _blob(encrypted)
    entropy, _keep_entropy = _blob(ENTROPY)
    data_out = _DataBlob()
    flags = _CRYPTPROTECT_UI_FORBIDDEN | _CRYPTPROTECT_LOCAL_MACHINE
    if not crypt32.CryptUnprotectData(
        ctypes.byref(data_in), None, ctypes.byref(entropy),
        None, None, flags, ctypes.byref(data_out),
    ):
        raise DpapiError(
            "CryptUnprotectData failed. The token was protected on another PC or under "
            "a different scope; re-run the installer on this PC to store it again."
        )
    try:
        plaintext = ctypes.string_at(data_out.pbData, data_out.cbData)
    finally:
        ctypes.WinDLL("kernel32").LocalFree(data_out.pbData)
    return plaintext.decode("utf-8")
