/**
 * Attendance persistence boundary.
 * A single transaction verifies the registered device, detects idempotent retries,
 * rejects conflicting record keys, and commits new records before the route sends ACK.
 */
import type { AttendanceRecord, PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import type { AttendanceInput, IngestPayload } from '../schemas/attendance.schema.js';

export interface IngestResult {
  accepted: number;
  duplicates: number;
}

const futureToleranceMs = 120000;

function matchesRecord(stored: AttendanceRecord, incoming: AttendanceInput): boolean {
  const fields = ['branchId', 'deviceId', 'employeeId', 'deviceRecordUid', 'occurredAtLocal', 'timeZone', 'status', 'punch'] as const;
  return fields.every((field) => stored[field] === incoming[field])
    && stored.occurredAtUtc.getTime() === new Date(incoming.occurredAtUtc).getTime();
}

export async function ingestAttendance(db: PrismaClient, payload: IngestPayload, receivedAtUtc: Date): Promise<IngestResult> {
  return db.$transaction(async (tx): Promise<IngestResult> => {
    const device = await tx.device.findUnique({
      where: { branchId_id: { branchId: payload.branchId, id: payload.deviceId } },
    });
    if (!device?.isActive) {
      throw new RequestError(403, 'UNAUTHORIZED_DEVICE', 'The device is unknown or disabled for this branch.');
    }
    const existing = await tx.attendanceRecord.findMany({
      where: { recordKey: { in: [...new Set(payload.records.map((record) => record.recordKey))] } },
    });
    const byKey = new Map(existing.map((record) => [record.recordKey, record]));
    const incoming: AttendanceRecord[] = [];
    for (const record of payload.records) {
      const stored = byKey.get(record.recordKey);
      if (stored) {
        if (!matchesRecord(stored, record)) {
          throw new RequestError(409, 'RECORD_CONFLICT', 'A record key is already associated with different attendance data.');
        }
        continue;
      }
      const row: AttendanceRecord = {
        ...record,
        occurredAtUtc: new Date(record.occurredAtUtc),
        schemaVersion: payload.schemaVersion,
        deviceIp: payload.deviceIp,
        deviceModel: payload.deviceModel,
        sentAtUtc: new Date(payload.sentAtUtc),
        receivedAtUtc,
      };
      incoming.push(row);
      byKey.set(record.recordKey, row);
    }
    if (incoming.length) await tx.attendanceRecord.createMany({ data: incoming });
    return { accepted: incoming.length, duplicates: payload.records.length - incoming.length };
  }, { maxWait: 10000, timeout: 10000 });
}

export function countFutureRecords(payload: IngestPayload, receivedAtUtc: Date): number {
  const limit = receivedAtUtc.getTime() + futureToleranceMs;
  return payload.records.filter((record) => new Date(record.occurredAtUtc).getTime() > limit).length;
}
