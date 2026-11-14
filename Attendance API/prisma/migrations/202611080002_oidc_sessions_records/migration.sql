-- Additive only: existing attendance events, branches, devices, and ingest indexes are unchanged.
CREATE TABLE "Session" (
    "idHash" TEXT NOT NULL PRIMARY KEY,
    "encryptedAccessToken" TEXT NOT NULL,
    "encryptedIdToken" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL
);

CREATE TABLE "AuthTransaction" (
    "idHash" TEXT NOT NULL PRIMARY KEY,
    "state" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "returnTo" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL
);

CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
CREATE INDEX "AuthTransaction_expiresAt_idx" ON "AuthTransaction"("expiresAt");
CREATE INDEX "AttendanceRecord_occurredAtUtc_recordKey_idx" ON "AttendanceRecord"("occurredAtUtc", "recordKey");
CREATE INDEX "AttendanceRecord_occurredAtLocal_idx" ON "AttendanceRecord"("occurredAtLocal");
