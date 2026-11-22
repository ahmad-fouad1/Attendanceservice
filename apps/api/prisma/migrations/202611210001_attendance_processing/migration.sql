-- Attendance processing model: device-profile names, configurable branch shifts,
-- normalized daily results, and one current statistics snapshot per branch.
PRAGMA foreign_keys=OFF;

ALTER TABLE "Branch" ADD COLUMN "shift1OnDutyMinutes" INTEGER NOT NULL DEFAULT 60;
ALTER TABLE "Branch" ADD COLUMN "shift1OffDutyMinutes" INTEGER NOT NULL DEFAULT 540;
ALTER TABLE "Branch" ADD COLUMN "shift2OnDutyMinutes" INTEGER NOT NULL DEFAULT 540;
ALTER TABLE "Branch" ADD COLUMN "shift2OffDutyMinutes" INTEGER NOT NULL DEFAULT 1020;
ALTER TABLE "Branch" ADD COLUMN "shift3OnDutyMinutes" INTEGER NOT NULL DEFAULT 1020;
ALTER TABLE "Branch" ADD COLUMN "shift3OffDutyMinutes" INTEGER NOT NULL DEFAULT 60;

CREATE TABLE "new_AttendanceRecord" (
    "recordKey" TEXT NOT NULL PRIMARY KEY,
    "branchId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "employeeName" TEXT,
    "deviceRecordUid" INTEGER NOT NULL,
    "occurredAtLocal" TEXT NOT NULL,
    "punch" INTEGER NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "deviceIp" TEXT NOT NULL,
    "deviceModel" TEXT NOT NULL,
    "sentAtUtc" DATETIME NOT NULL,
    "receivedAtUtc" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "new_AttendanceRecord_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "new_AttendanceRecord_branchId_deviceId_fkey" FOREIGN KEY ("branchId", "deviceId") REFERENCES "Device" ("branchId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

INSERT INTO "new_AttendanceRecord" (
    "recordKey", "branchId", "deviceId", "employeeId", "employeeName",
    "deviceRecordUid", "occurredAtLocal", "punch", "schemaVersion",
    "deviceIp", "deviceModel", "sentAtUtc", "receivedAtUtc"
)
SELECT ar."recordKey", ar."branchId", ar."deviceId", ar."employeeId",
       e."name", ar."deviceRecordUid", ar."occurredAtLocal", ar."punch",
       ar."schemaVersion", ar."deviceIp", ar."deviceModel", ar."sentAtUtc",
       ar."receivedAtUtc"
FROM "AttendanceRecord" ar
LEFT JOIN "Employee" e ON e."id" = ar."employeeId";

DROP TABLE "AttendanceRecord";
ALTER TABLE "new_AttendanceRecord" RENAME TO "AttendanceRecord";

CREATE INDEX "AttendanceRecord_branchId_occurredAtLocal_idx"
    ON "AttendanceRecord"("branchId", "occurredAtLocal");
CREATE INDEX "AttendanceRecord_branchId_deviceId_occurredAtLocal_idx"
    ON "AttendanceRecord"("branchId", "deviceId", "occurredAtLocal");
CREATE INDEX "AttendanceRecord_branchId_employeeId_occurredAtLocal_idx"
    ON "AttendanceRecord"("branchId", "employeeId", "occurredAtLocal");
CREATE INDEX "AttendanceRecord_employeeId_idx"
    ON "AttendanceRecord"("employeeId");
CREATE INDEX "AttendanceRecord_occurredAtLocal_idx"
    ON "AttendanceRecord"("occurredAtLocal");

CREATE TABLE "DailyAttendance" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "branchId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "employeeName" TEXT,
    "attendanceDate" TEXT NOT NULL,
    "shiftNumber" INTEGER NOT NULL,
    "assignedShiftNumber" INTEGER,
    "actualShiftNumber" INTEGER NOT NULL,
    "onDuty" TEXT NOT NULL,
    "offDuty" TEXT NOT NULL,
    "clockIn" TEXT,
    "clockOut" TEXT,
    "workTimeMinutes" INTEGER,
    "lateMinutes" INTEGER,
    "earlyMinutes" INTEGER,
    "overtimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "attStatus" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DailyAttendance_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DailyAttendance_branchId_employeeId_attendanceDate_shiftNumber_key"
    ON "DailyAttendance"("branchId", "employeeId", "attendanceDate", "shiftNumber");
CREATE INDEX "DailyAttendance_branchId_attendanceDate_idx"
    ON "DailyAttendance"("branchId", "attendanceDate");
CREATE INDEX "DailyAttendance_branchId_employeeId_attendanceDate_idx"
    ON "DailyAttendance"("branchId", "employeeId", "attendanceDate");

CREATE TABLE "EmployeeShiftAssignment" (
    "branchId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "assignedShiftNumber" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("branchId", "employeeId"),
    CONSTRAINT "EmployeeShiftAssignment_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EmployeeShiftAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "EmployeeShiftAssignment_employeeId_idx"
    ON "EmployeeShiftAssignment"("employeeId");

CREATE TABLE "BranchAttendanceStatistics" (
    "branchId" TEXT NOT NULL PRIMARY KEY,
    "lateEmployeeThisMonth" INTEGER NOT NULL DEFAULT 0,
    "lateEmployeeLastMonth" INTEGER NOT NULL DEFAULT 0,
    "onTimeEmployee" INTEGER NOT NULL DEFAULT 0,
    "absentEmployee" INTEGER NOT NULL DEFAULT 0,
    "incompleteShiftEmployee" INTEGER NOT NULL DEFAULT 0,
    "overtimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BranchAttendanceStatistics_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

INSERT INTO "BranchAttendanceStatistics" ("branchId")
SELECT "id" FROM "Branch";

PRAGMA foreign_keys=ON;
