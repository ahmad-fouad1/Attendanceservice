/**
 * Attendance persistence boundary.
 * A single transaction verifies the registered device, detects idempotent retries,
 * rejects conflicting record keys, and commits new records before the route sends ACK.
 */
import type { AttendanceRecord, PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import type { AttendanceInput, IngestPayload } from '../schemas/attendance.schema.js';
import { rebuildDailyAttendance } from './attendance-processing.service.js';

export interface IngestResult {
  accepted: number;
  duplicates: number;
}

function matchesRecord(stored: AttendanceRecord, incoming: AttendanceInput): boolean {
  const fields = ['branchId', 'deviceId', 'employeeId', 'deviceRecordUid', 'occurredAtLocal', 'punch'] as const;
  return fields.every((field) => field === 'punch'
    ? stored.punch === (incoming.punch === 0 ? 'CLOCK_IN' : 'CLOCK_OUT')
    : stored[field] === incoming[field]);
}

function previousDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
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
    const affectedEmployees = new Set<string>();
    const affectedDates = new Set<string>();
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
        punch: record.punch === 0 ? 'CLOCK_IN' : 'CLOCK_OUT',
        schemaVersion: payload.schemaVersion,
        deviceIp: payload.deviceIp,
        deviceModel: payload.deviceModel,
        sentAtUtc: new Date(payload.sentAtUtc),
        receivedAtUtc,
      };
      incoming.push(row);
      byKey.set(record.recordKey, row);
      affectedEmployees.add(record.employeeId);
      const date = record.occurredAtLocal.slice(0, 10);
      affectedDates.add(date);
      affectedDates.add(previousDate(date));
    }
    if (incoming.length) await tx.attendanceRecord.createMany({ data: incoming });
    if (affectedEmployees.size) {
      const branchConfig = await tx.branch.findUnique({
        where: { id: payload.branchId },
        select: {
          id: true,
          shift1OnDutyMinutes: true, shift1OffDutyMinutes: true,
          shift2OnDutyMinutes: true, shift2OffDutyMinutes: true,
          shift3OnDutyMinutes: true, shift3OffDutyMinutes: true,
        },
      });
      if (!branchConfig) throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
      await rebuildDailyAttendance(tx, branchConfig, [...affectedEmployees], [...affectedDates]);
    }
    return { accepted: incoming.length, duplicates: payload.records.length - incoming.length };
  }, { maxWait: 10000, timeout: 10000 });
}
