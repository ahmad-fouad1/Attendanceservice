-- CreateTable
CREATE TABLE "Branch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "apiTokenHash" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "Device" (
    "branchId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("branchId", "id"),
    CONSTRAINT "Device_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- CreateTable
CREATE TABLE "AttendanceRecord" (
    "recordKey" TEXT NOT NULL PRIMARY KEY,
    "branchId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "deviceRecordUid" INTEGER NOT NULL,
    "occurredAtUtc" DATETIME NOT NULL,
    "occurredAtLocal" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "punch" INTEGER NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "deviceIp" TEXT NOT NULL,
    "deviceModel" TEXT NOT NULL,
    "sentAtUtc" DATETIME NOT NULL,
    "receivedAtUtc" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AttendanceRecord_branchId_deviceId_fkey" FOREIGN KEY ("branchId", "deviceId") REFERENCES "Device" ("branchId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- CreateIndex
CREATE UNIQUE INDEX "Branch_apiTokenHash_key" ON "Branch"("apiTokenHash");

-- CreateIndex
CREATE INDEX "AttendanceRecord_branchId_occurredAtUtc_idx" ON "AttendanceRecord"("branchId", "occurredAtUtc");

-- CreateIndex
CREATE INDEX "AttendanceRecord_branchId_deviceId_occurredAtUtc_idx" ON "AttendanceRecord"("branchId", "deviceId", "occurredAtUtc");

-- CreateIndex
CREATE INDEX "AttendanceRecord_branchId_employeeId_occurredAtUtc_idx" ON "AttendanceRecord"("branchId", "employeeId", "occurredAtUtc");
