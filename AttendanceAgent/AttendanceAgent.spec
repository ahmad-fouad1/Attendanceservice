# PyInstaller 6.22 spec: one-directory build of the agent (single process, so WinSW can track it).
# Build with build.ps1; it runs: pyinstaller --noconfirm --clean AttendanceAgent.spec
import re
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files
from PyInstaller.utils.win32.versioninfo import (
    FixedFileInfo, StringFileInfo, StringStruct, StringTable, VarFileInfo, VarStruct, VSVersionInfo,
)

root = Path(SPECPATH)
version = re.search(r'__version__\s*=\s*"([^"]+)"', (root / "version.py").read_text()).group(1)
parts = tuple(int(p) for p in version.split(".")) + (0,) * (4 - len(version.split(".")))

version_info = VSVersionInfo(
    ffi=FixedFileInfo(filevers=parts, prodvers=parts),
    kids=[
        StringFileInfo([StringTable("040904B0", [
            StringStruct("CompanyName", "Pharmacy"),
            StringStruct("FileDescription", "Pharmacy Attendance Collection Agent"),
            StringStruct("FileVersion", version),
            StringStruct("InternalName", "AttendanceAgent"),
            StringStruct("OriginalFilename", "AttendanceAgent.exe"),
            StringStruct("ProductName", "Pharmacy Attendance Collection Agent"),
            StringStruct("ProductVersion", version),
        ])]),
        VarFileInfo([VarStruct("Translation", [1033, 1200])]),
    ],
)

a = Analysis(
    [str(root / "main.py")],
    pathex=[str(root)],
    # zoneinfo resolves Africa/Cairo from the tzdata package on Windows; certifi supplies the TLS CA bundle.
    datas=collect_data_files("tzdata") + collect_data_files("certifi"),
    hiddenimports=["zk", "zk.base", "zk.attendance", "zk.user", "zk.finger", "zk.const", "zk.exception"],
    excludes=["tkinter", "unittest", "pydoc", "pytest", "_pytest", "IPython", "numpy"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="AttendanceAgent",
    console=True,  # WinSW captures stdout/stderr; console control events drive graceful shutdown.
    upx=False,
    version=version_info,
)
coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name="AttendanceAgent")
