import express from 'express';
import type { Response } from 'express';
import type { Prisma } from '#prisma-client';
import { RequestError } from '../errors.js';
import { authenticateHuman } from '../services/session.service.js';
import type { HumanOptions } from '../services/session.service.js';

const recordSelect = {
  recordKey: true, employeeId: true, branchId: true, deviceId: true,
  occurredAtUtc: true, occurredAtLocal: true, timeZone: true, status: true, punch: true, receivedAtUtc: true,
  device: { select: { branch: { select: { name: true } } } },
} satisfies Prisma.AttendanceRecordSelect;
type StoredRecord = Prisma.AttendanceRecordGetPayload<{ select: typeof recordSelect }>;

export interface RecordView {
  recordKey: string;
  employeeId: string;
  branchId: string;
  branchName: string;
  deviceId: string;
  occurredAtLocal: string;
  timeZone: string;
  status: number;
  punch: number;
  receivedAtUtc: string;
}
export interface RecordsResponse { ok: true; latestDate: string | null; records: RecordView[] }

function view(record: StoredRecord): RecordView {
  return {
    recordKey: record.recordKey, employeeId: record.employeeId, branchId: record.branchId,
    branchName: record.device.branch.name, deviceId: record.deviceId,
    occurredAtLocal: record.occurredAtLocal, timeZone: record.timeZone,
    status: record.status, punch: record.punch, receivedAtUtc: record.receivedAtUtc.toISOString(),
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

const orderBy = [{ occurredAtUtc: 'desc' }, { recordKey: 'desc' }] satisfies Prisma.AttendanceRecordOrderByWithRelationInput[];

export function createRecordsRouter(options: HumanOptions): express.Router {
  const { db } = options;
  const router = express.Router();
  router.get('/records', authenticateHuman(options, ['attendance.read']), async (req, res) => {
    const query = strictQuery(req.originalUrl, ['limit']);
    const limit = parseLimit(query.get('limit'));
    const [records, latest] = await Promise.all([
      db.attendanceRecord.findMany({ select: recordSelect, orderBy, take: limit }),
      db.attendanceRecord.aggregate({ _max: { occurredAtLocal: true } }),
    ]);
    const response: RecordsResponse = {
      ok: true, latestDate: latest._max.occurredAtLocal?.slice(0, 10) ?? null, records: records.map(view),
    };
    res.json(response);
  });

  router.get('/records/export', authenticateHuman(options, ['attendance.export']), async (req, res) => {
    const query = strictQuery(req.originalUrl, ['from']);
    const from = parseFrom(query.get('from'));
    // Immutable rows plus an ingestion-time cutoff exclude records arriving during this export.
    const base: Prisma.AttendanceRecordWhereInput = { occurredAtLocal: { gte: from }, receivedAtUtc: { lte: new Date() } };
    let batch = await db.attendanceRecord.findMany({ where: base, select: recordSelect, orderBy, take: 1000 });
    if (batch.length === 0) throw new RequestError(404, 'NO_RECORDS', 'No attendance records match this date range.');
    if (res.destroyed) return;
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance-${from}.csv"`);
    const headers = ['مفتاح السجل', 'رقم الموظف', 'رقم الفرع', 'اسم الفرع', 'الجهاز', 'التاريخ والوقت المحلي', 'المنطقة الزمنية', 'البصمة', 'الحالة', 'وقت الاستلام UTC'];
    if (!await writeChunk(res, `\uFEFF${headers.map(csvCell).join(',')}\r\n`)) return;
    while (batch.length) {
      const lines = batch.map((record) => [
        record.recordKey, record.employeeId, record.branchId, record.device.branch.name, record.deviceId,
        record.occurredAtLocal, record.timeZone, record.punch, record.status, record.receivedAtUtc.toISOString(),
      ].map(csvCell).join(',')).join('\r\n');
      if (!await writeChunk(res, `${lines}\r\n`)) return;
      if (batch.length < 1000 || res.destroyed) break;
      const last = batch[batch.length - 1]!;
      batch = await db.attendanceRecord.findMany({
        where: { AND: [base, { OR: [
          { occurredAtUtc: { lt: last.occurredAtUtc } },
          { occurredAtUtc: last.occurredAtUtc, recordKey: { lt: last.recordKey } },
        ] }] },
        select: recordSelect, orderBy, take: 1000,
      });
      if (res.destroyed) return;
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  });
  return router;
}
