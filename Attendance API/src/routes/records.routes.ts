import express from 'express';
import type { Response } from 'express';
import type { AttendanceStatus, Prisma, PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import { authenticateAdmin } from '../services/admin-auth.service.js';

const recordSelect = {
  id: true, employeeId: true, employeeName: true, branchId: true,
  attendanceDate: true, shiftNumber: true, assignedShiftNumber: true, department: true,
  onDuty: true, offDuty: true, clockIn: true, clockOut: true,
  attTimeMinutes: true, lateMinutes: true, earlyMinutes: true, overtimeMinutes: true, attStatus: true,
  branch: { select: { name: true } },
} satisfies Prisma.DailyAttendanceSelect;
type StoredRecord = Prisma.DailyAttendanceGetPayload<{ select: typeof recordSelect }>;

export interface RecordView {
  recordKey: string;
  employeeId: string;
  employeeName: string | null;
  branchId: string;
  branchName: string;
  attendanceDate: string;
  shiftNumber: number;
  assignedShiftNumber: number | null;
  department: string | null;
  onDuty: string;
  offDuty: string;
  clockIn: string | null;
  clockOut: string | null;
  attTimeMinutes: number | null;
  lateMinutes: number | null;
  earlyMinutes: number | null;
  overtimeMinutes: number;
  attStatus: AttendanceStatus | null;
}
export interface RecordsResponse { ok: true; latestDate: string | null; records: RecordView[] }

function view(record: StoredRecord): RecordView {
  return {
    recordKey: record.id, employeeId: record.employeeId,
    employeeName: record.employeeName,
    branchId: record.branchId,
    branchName: record.branch.name,
    attendanceDate: record.attendanceDate,
    shiftNumber: record.shiftNumber,
    assignedShiftNumber: record.assignedShiftNumber,
    department: record.department,
    onDuty: record.onDuty,
    offDuty: record.offDuty,
    clockIn: record.clockIn,
    clockOut: record.clockOut,
    attTimeMinutes: record.attTimeMinutes,
    lateMinutes: record.lateMinutes,
    earlyMinutes: record.earlyMinutes,
    overtimeMinutes: record.overtimeMinutes,
    attStatus: record.attStatus,
  };
}

export function strictQuery(originalUrl: string, allowed: readonly string[]): URLSearchParams {
  const query = new URLSearchParams(originalUrl.includes('?') ? originalUrl.slice(originalUrl.indexOf('?') + 1) : '');
  if ([...query.keys()].some((key) => !allowed.includes(key) || query.getAll(key).length !== 1)) {
    throw new RequestError(400, 'INVALID_QUERY', 'Query parameters must be known and must not be duplicated.');
  }
  return query;
}

export function parseLimit(value: string | null): number {
  if (value === null) return 50;
  if (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > 500) {
    throw new RequestError(400, 'INVALID_QUERY', 'limit must be an integer from 1 to 500.');
  }
  return Number(value);
}

export function parseFrom(value: string | null): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) {
    throw new RequestError(400, 'INVALID_DATE', 'from must be a real calendar date in YYYY-MM-DD format.');
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new RequestError(400, 'INVALID_DATE', 'from must be a real calendar date in YYYY-MM-DD format.');
  }
  return value;
}

export interface RecordFilters {
  from: string | null;
  to: string | null;
  branchId: string | null;
  employeeId: string | null;
}

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

function filterIdentifier(value: string, label: string): string {
  if (!identifierPattern.test(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', `${label} must be 1-64 characters from A-Z, a-z, 0-9, "_" or "-", starting with a letter or digit.`);
  }
  return value;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });
}

function filterText(value: string, label: string): string {
  if (!value.trim() || value !== value.trim() || value.length > 128 || hasControlCharacter(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', `${label} must be a nonempty trimmed string of at most 128 characters without control characters.`);
  }
  return value;
}

export function parseFilters(query: URLSearchParams): RecordFilters {
  const from = query.get('from');
  const to = query.get('to');
  const branchId = query.get('branchId');
  const employeeId = query.get('employeeId');
  return {
    from: from === null ? null : parseFrom(from),
    to: to === null ? null : parseFrom(to),
    branchId: branchId === null ? null : filterIdentifier(branchId, 'branchId'),
    employeeId: employeeId === null ? null : filterText(employeeId, 'employeeId'),
  };
}

function filterWhere(filters: RecordFilters): Prisma.DailyAttendanceWhereInput {
  const attendanceDate: Prisma.StringFilter<'DailyAttendance'> = {
    ...(filters.from === null ? {} : { gte: filters.from }),
    ...(filters.to === null ? {} : { lte: filters.to }),
  };
  return {
    ...(filters.from === null && filters.to === null ? {} : { attendanceDate }),
    ...(filters.branchId === null ? {} : { branchId: filters.branchId }),
    ...(filters.employeeId === null ? {} : { employeeId: filters.employeeId }),
  };
}

// Content-Disposition is a latin1 header, so only identifier-safe characters survive.
function filenamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 64);
}

function localTime(value: string | null): string {
  if (!value) return '';
  const match = /(?:^|[T ])\d{2}:\d{2}(?::\d{2})?/.exec(value);
  return match ? match[0].replace(/^[T ]/u, '') : '';
}

function timetable(record: StoredRecord): string {
  return `Shift ${record.assignedShiftNumber ?? record.shiftNumber}`;
}

function attTime(record: StoredRecord): number | '' {
  return record.attTimeMinutes ?? '';
}

export function csvCell(value: string | number): string {
  let text = String(value);
  // Neutralize formulas even after whitespace, and leading tabs/CR used by spreadsheet importers.
  if (/^(?:[=+\-@\t\r]|\s+[=+\-@\t\r])/u.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function writeChunk(res: Response, text: string): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(text)) return true;
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      res.off('drain', drain);
      res.off('close', closed);
      res.off('error', closed);
      resolve(ready);
    };
    const drain = () => finish(true);
    const closed = () => finish(false);
    res.once('drain', drain);
    res.once('close', closed);
    res.once('error', closed);
    if (res.destroyed || res.writableEnded) finish(false);
  });
}

const orderBy = [{ attendanceDate: 'desc' }, { shiftNumber: 'desc' }, { id: 'desc' }] satisfies Prisma.DailyAttendanceOrderByWithRelationInput[];

export function createRecordsRouter({ db }: { db: PrismaClient }): express.Router {
  const router = express.Router();
  router.get('/records', authenticateAdmin(db), async (req, res) => {
    const query = strictQuery(req.originalUrl, ['limit', 'from', 'to', 'branchId', 'employeeId']);
    const limit = parseLimit(query.get('limit'));
    const filters = parseFilters(query);
    if (filters.from !== null && filters.to !== null && filters.from > filters.to) {
      throw new RequestError(400, 'INVALID_DATE_RANGE', 'from must be on or before to.');
    }
    const where = filterWhere(filters);
    const [records, latest] = await Promise.all([
      db.dailyAttendance.findMany({ where, select: recordSelect, orderBy, take: limit }),
      db.dailyAttendance.aggregate({ where, _max: { attendanceDate: true } }),
    ]);
    const response: RecordsResponse = {
      ok: true, latestDate: latest._max.attendanceDate ?? null,
      records: records.map((record) => view(record)),
    };
    res.json(response);
  });

  router.get('/records/export', authenticateAdmin(db), async (req, res) => {
    const query = strictQuery(req.originalUrl, ['from', 'to', 'branchId', 'employeeId']);
    const filters = parseFilters(query);
    if (filters.from !== null && filters.to !== null && filters.from > filters.to) {
      throw new RequestError(400, 'INVALID_DATE_RANGE', 'from must be on or before to.');
    }
    // Immutable rows plus an ingestion-time cutoff exclude records arriving during this export.
    const base: Prisma.DailyAttendanceWhereInput = { ...filterWhere(filters) };
    let batch = await db.dailyAttendance.findMany({ where: base, select: recordSelect, orderBy, take: 1000 });
    if (batch.length === 0) throw new RequestError(404, 'NO_RECORDS', 'No attendance records match these filters.');
    if (res.destroyed) return;
    const name = ['attendance', filters.from ?? 'start', filters.to ?? 'all', filters.branchId, filters.employeeId]
      .map((part) => (part === null ? '' : filenamePart(part))).filter(Boolean).join('-');
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
    const headers = ['Name', 'Date', 'Timetable', 'On duty', 'Off duty', 'Clock In', 'Clock Out', 'Late', 'Early', 'Absent', 'Department', 'ATT_Time'];
    if (!await writeChunk(res, `\uFEFF${headers.map(csvCell).join(',')}\r\n`)) return;
    while (batch.length) {
      const lines = batch.map((record) => [
        record.employeeName ?? '', record.attendanceDate, timetable(record), record.onDuty, record.offDuty,
        localTime(record.clockIn), localTime(record.clockOut), record.lateMinutes ?? '', record.earlyMinutes ?? '',
        record.attStatus === 'ABSENT' ? 'ABSENT' : '', record.department ?? '', attTime(record),
      ].map(csvCell).join(',')).join('\r\n');
      if (!await writeChunk(res, `${lines}\r\n`)) return;
      if (batch.length < 1000 || res.destroyed) break;
      const last = batch[batch.length - 1]!;
      batch = await db.dailyAttendance.findMany({
        where: { AND: [base, { OR: [
          { attendanceDate: { lt: last.attendanceDate } },
          { attendanceDate: last.attendanceDate, shiftNumber: { lt: last.shiftNumber } },
          { attendanceDate: last.attendanceDate, shiftNumber: last.shiftNumber, id: { lt: last.id } },
        ] }] },
        select: recordSelect, orderBy, take: 1000,
      });
      if (res.destroyed) return;
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  });
  return router;
}
