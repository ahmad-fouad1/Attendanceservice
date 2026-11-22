from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

import servicemanager
import win32event
import win32service
import win32serviceutil

from agent import load_config, run_once, setup_logging


class AttendanceAgentService(win32serviceutil.ServiceFramework):
    """Windows SCM adapter; the actual collection/sync workflow lives in agent.py."""

    _svc_name_ = "AttendanceAgent"
    _service_host = Path(sys.prefix) / "Scripts" / "pythonservice.exe"
    _exe_name_ = str(_service_host) if _service_host.is_file() else None
    _svc_display_name_ = "Attendance Agent"
    _svc_description_ = "Reads ZKTeco attendance records and securely syncs them to the central HR API."

    def __init__(self, args):
        super().__init__(args)
        self.stop_event = win32event.CreateEvent(None, 0, 0, None)
        self.logger = logging.getLogger("attendance_agent")

    def SvcStop(self):
        self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING)
        win32event.SetEvent(self.stop_event)
        self.logger.info("Windows Service stop requested")

    def SvcDoRun(self):
        self.logger = setup_logging()
        self.logger.info("Windows Service started")
        servicemanager.LogInfoMsg("ZKTeco Attendance Agent started")

        while True:
            # Run immediately after service start, then wait between polling cycles.
            try:
                run_once()
            except Exception:
                self.logger.exception("Sync cycle failed; pending records will be retried")

            # The service cadence is an operating-system environment setting so it can
            # be changed without editing the application config or changing sync logic.
            # Keep the historical 300-second default and 60-second safety minimum.
            try:
                interval = max(60, int(os.getenv(
                    "ATTENDANCE_POLL_INTERVAL_SECONDS",
                    str(load_config().get("poll_interval_seconds", 300)),
                )))
            except Exception:
                self.logger.exception("Could not load poll interval; using 5 minutes")
                interval = 300

            wait_result = win32event.WaitForSingleObject(self.stop_event, interval * 1000)
            if wait_result == win32event.WAIT_OBJECT_0:
                break

        self.logger.info("Windows Service stopped")
        servicemanager.LogInfoMsg("ZKTeco Attendance Agent stopped")


if __name__ == "__main__":
    win32serviceutil.HandleCommandLine(AttendanceAgentService)
