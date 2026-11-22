import { randomUUID } from 'node:crypto';
import type { AttendanceStatus, Prisma, PrismaClient, PunchType } from '#prisma-client';

type Tx = Prisma.TransactionClient;

export interface BranchShiftConfig {
  id: string;
  shift1OnDutyMinutes: number;
  shift1OffDutyMinutes: number;
  shift2OnDutyMinutes: number;
  shift2OffDutyMinutes: number;
  shift3OnDutyMinutes: number;
  shift3OffDutyMinutes: number;
}

interface RawEvent {
  employeeId: string;
  employeeName: string | null;
  occurredAtLocal: string;
  punch: PunchType;
}

interface ParsedEvent extends RawEvent {
  absoluteMinute: number;
  attendanceDate: string;
  shiftNumber: number;
  onDuty: string;
  offDuty: string;
  onDutyAbsolute: number;
  offDutyAbsolute: number;
  role: 'in' | 'out';
}

interface DailyRow {
  id: string;
  branchId: string;
  employeeId: string;
  employeeName: string | null;
  department: string | null;
  attendanceDate: string;
  shiftNumber: number;
  assignedShiftNumber: number | null;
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

interface ShiftDefinition {
  number: number;
  onDutyMinutes: number;
  offDutyMinutes: number;
}

const dayMinutes = 24 * 60;
const completeShiftMinutes = 7 * 60 + 45;
const overtimeThresholdMinutes = 8 * 60;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function timeText(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

function dateText(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

function parseLocal(value: string): { date: string; absoluteMinute: number } {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) throw new Error(`Invalid local timestamp: ${value}`);
  const minuteOfDay = Number(match[2]) * 60 + Number(match[3]);
  const date = match[1]!;
  return { date, absoluteMinute: dayNumber(date) * dayMinutes + minuteOfDay };
}

function shifts(branch: BranchShiftConfig): ShiftDefinition[] {
  return [
    { number: 1, onDutyMinutes: branch.shift1OnDutyMinutes, offDutyMinutes: branch.shift1OffDutyMinutes },
    { number: 2, onDutyMinutes: branch.shift2OnDutyMinutes, offDutyMinutes: branch.shift2OffDutyMinutes },
    { number: 3, onDutyMinutes: branch.shift3OnDutyMinutes, offDutyMinutes: branch.shift3OffDutyMinutes },
  ];
}

function classifyEvent(branch: BranchShiftConfig, event: RawEvent): ParsedEvent {
  const parsed = parseLocal(event.occurredAtLocal);
  const eventDay = Math.floor(parsed.absoluteMinute / dayMinutes);
  const candidates: Array<ParsedEvent & { distance: number; rolePreference: number }> = [];
  for (const baseDay of [eventDay - 1, eventDay, eventDay + 1]) {
    for (const shift of shifts(branch)) {
      const start = baseDay * dayMinutes + shift.onDutyMinutes;
      let end = baseDay * dayMinutes + shift.offDutyMinutes;
      if (end <= start) end += dayMinutes;
      const startDistance = Math.abs(parsed.absoluteMinute - start);
      const endDistance = Math.abs(parsed.absoluteMinute - end);
      const preferredRole = event.punch === 'CLOCK_IN' ? 'in' : 'out';
      candidates.push({
        ...event,
        absoluteMinute: parsed.absoluteMinute,
        attendanceDate: dateText(baseDay),
        shiftNumber: shift.number,
        onDuty: timeText(shift.onDutyMinutes),
        offDuty: timeText(shift.offDutyMinutes),
        onDutyAbsolute: start,
        offDutyAbsolute: end,
        role: 'in',
        distance: startDistance,
        rolePreference: preferredRole === 'in' ? 0 : 1,
      });
      candidates.push({
        ...event,
        absoluteMinute: parsed.absoluteMinute,
        attendanceDate: dateText(baseDay),
        shiftNumber: shift.number,
        onDuty: timeText(shift.onDutyMinutes),
        offDuty: timeText(shift.offDutyMinutes),
        onDutyAbsolute: start,
        offDutyAbsolute: end,
        role: 'out',
        distance: endDistance,
        rolePreference: preferredRole === 'out' ? 0 : 1,
      });
    }
  }
  candidates.sort((a, b) => a.distance - b.distance || a.rolePreference - b.rolePreference || a.shiftNumber - b.shiftNumber);
  const selected = candidates[0]!;
  return selected;
}

function normalizeGroup(
  branchId: string,
  employeeId: string,
  employeeName: string | null,
  department: string | null,
  events: ParsedEvent[],
  assignedShiftNumber: number | null,
): DailyRow {
  events.sort((a, b) => a.absoluteMinute - b.absoluteMinute);
  let firstIn: ParsedEvent | null = null;
  for (const event of events) {
    if (event.role !== 'in') continue;
    if (firstIn === null) {
      firstIn = event;
      continue;
    }
    if (event.absoluteMinute - firstIn.absoluteMinute >= 240) event.role = 'out';
  }
  const clockInEvent = events.find((event) => event.role === 'in') ?? null;
  const clockOutEvent = clockInEvent === null
    ? null
    : [...events].reverse().find((event) => event.role === 'out' && event.absoluteMinute > clockInEvent.absoluteMinute) ?? null;
  const actualShift = events[0]!;
  const outOfShift = assignedShiftNumber !== null && assignedShiftNumber !== actualShift.shiftNumber;
  const attTimeMinutes = clockInEvent && clockOutEvent
    ? Math.max(0, clockOutEvent.absoluteMinute - clockInEvent.absoluteMinute)
    : null;
  const lateMinutes = clockInEvent && !outOfShift
    ? Math.max(0, clockInEvent.absoluteMinute - actualShift.onDutyAbsolute)
    : assignedShiftNumber === null || outOfShift ? 0 : null;
  const earlyMinutes = clockOutEvent && !outOfShift
    ? Math.max(0, actualShift.offDutyAbsolute - clockOutEvent.absoluteMinute)
    : clockOutEvent === null ? null : 0;
  const attStatus: AttendanceStatus | null = clockInEvent === null || clockOutEvent === null
    ? null
    : outOfShift
      ? 'OUT_OF_SHIFT'
      : attTimeMinutes !== null && attTimeMinutes >= completeShiftMinutes ? 'COMPLETE_SHIFT' : 'NOT_COMPLETE_SHIFT';
  return {
    id: randomUUID(), branchId, employeeId, employeeName, department,
    attendanceDate: actualShift.attendanceDate, shiftNumber: actualShift.shiftNumber,
    assignedShiftNumber,
    onDuty: actualShift.onDuty, offDuty: actualShift.offDuty,
    clockIn: clockInEvent?.occurredAtLocal ?? null,
    clockOut: clockOutEvent?.occurredAtLocal ?? null,
    attTimeMinutes, lateMinutes, earlyMinutes, overtimeMinutes: 0, attStatus,
  };
}

function absentRow(branchId: string, employeeId: string, employeeName: string | null,
  department: string | null, attendanceDate: string, assignedShiftNumber: number, shift: ShiftDefinition): DailyRow {
  return {
    id: randomUUID(), branchId, employeeId, employeeName, department, attendanceDate,
    shiftNumber: assignedShiftNumber, assignedShiftNumber,
    onDuty: timeText(shift.onDutyMinutes),
    offDuty: timeText(shift.offDutyMinutes), clockIn: null, clockOut: null,
    attTimeMinutes: null, lateMinutes: null, earlyMinutes: null,
    overtimeMinutes: 0, attStatus: 'ABSENT',
  };
}

function normalizeDay(branch: BranchShiftConfig, branchId: string, employeeId: string,
  employeeName: string | null, department: string | null, attendanceDate: string,
  events: RawEvent[], assignedShiftNumber: number | null): DailyRow[] {
  const grouped = new Map<string, ParsedEvent[]>();
  for (const raw of events) {
    const parsed = classifyEvent(branch, raw);
    if (parsed.attendanceDate !== attendanceDate) continue;
    const key = `${parsed.attendanceDate}:${parsed.shiftNumber}`;
    const group = grouped.get(key) ?? [];
    group.push(parsed);
    grouped.set(key, group);
  }
  const rows = [...grouped.values()].map((group) => normalizeGroup(branchId, employeeId, employeeName, department, group, assignedShiftNumber));
  if (assignedShiftNumber !== null && !rows.some((row) => row.shiftNumber === assignedShiftNumber)) {
    const shift = shifts(branch).find((item) => item.number === assignedShiftNumber);
    if (shift) rows.push(absentRow(branchId, employeeId, employeeName, department, attendanceDate, assignedShiftNumber, shift));
  }
  rows.sort((a, b) => a.shiftNumber - b.shiftNumber);
  const totalAttendance = rows.reduce((sum, row) => sum + (row.attTimeMinutes ?? 0), 0);
  const overtimeMinutes = Math.max(0, totalAttendance - overtimeThresholdMinutes);
  const lastWorked = [...rows].reverse().find((row) => row.attTimeMinutes !== null);
  if (lastWorked && overtimeMinutes > 0) {
    lastWorked.overtimeMinutes = overtimeMinutes;
  }
  return rows;
}

function monthBounds(now: Date): { current: [string, string]; previous: [string, string] } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1));
  const next = new Date(Date.UTC(year, month + 1, 1));
  const previousStart = new Date(Date.UTC(year, month - 1, 1));
  return {
    current: [start.toISOString().slice(0, 10), next.toISOString().slice(0, 10)],
    previous: [previousStart.toISOString().slice(0, 10), start.toISOString().slice(0, 10)],
  };
}

async function refreshBranchStatistics(tx: Tx, branchId: string, now = new Date()): Promise<void> {
  const { current, previous } = monthBounds(now);
  const rows = await tx.dailyAttendance.findMany({
    where: { branchId, attendanceDate: { gte: previous[0], lt: current[1] } },
    select: { employeeId: true, attendanceDate: true, lateMinutes: true, attStatus: true, overtimeMinutes: true },
  });
  const currentRows = rows.filter((row) => row.attendanceDate >= current[0] && row.attendanceDate < current[1]);
  const previousRows = rows.filter((row) => row.attendanceDate >= previous[0] && row.attendanceDate < previous[1]);
  const distinct = (items: typeof rows, predicate: (row: typeof rows[number]) => boolean): number =>
    new Set(items.filter(predicate).map((row) => row.employeeId)).size;
  const overtimeMinutesThisMonth = currentRows.reduce((sum, row) => sum + row.overtimeMinutes, 0);
  const periodYear = now.getUTCFullYear();
  const periodMonth = now.getUTCMonth() + 1;
  await tx.branchAttendanceStatistics.upsert({
    where: { branchId },
    create: {
      branchId,
      lateEmployeeThisMonth: distinct(currentRows, (row) => (row.lateMinutes ?? 0) > 0),
      lateEmployeeLastMonth: distinct(previousRows, (row) => (row.lateMinutes ?? 0) > 0),
      onTimeEmployeeThisMonth: distinct(currentRows, (row) => row.attStatus === 'COMPLETE_SHIFT'),
      absentEmployeeThisMonth: distinct(currentRows, (row) => row.attStatus === 'ABSENT'),
      incompleteShiftEmployeeThisMonth: distinct(currentRows, (row) => row.attStatus === 'NOT_COMPLETE_SHIFT'),
      overtimeMinutesThisMonth,
      periodYear,
      periodMonth,
    },
    update: {
      lateEmployeeThisMonth: distinct(currentRows, (row) => (row.lateMinutes ?? 0) > 0),
      lateEmployeeLastMonth: distinct(previousRows, (row) => (row.lateMinutes ?? 0) > 0),
      onTimeEmployeeThisMonth: distinct(currentRows, (row) => row.attStatus === 'COMPLETE_SHIFT'),
      absentEmployeeThisMonth: distinct(currentRows, (row) => row.attStatus === 'ABSENT'),
      incompleteShiftEmployeeThisMonth: distinct(currentRows, (row) => row.attStatus === 'NOT_COMPLETE_SHIFT'),
      overtimeMinutesThisMonth,
      periodYear,
      periodMonth,
    },
  });
}

export async function rebuildDailyAttendance(
  tx: Tx,
  branch: BranchShiftConfig,
  employeeIds: string[],
  dates: string[],
): Promise<void> {
  const uniqueEmployees = [...new Set(employeeIds)];
  const uniqueDates = [...new Set(dates)].sort();
  for (const employeeId of uniqueEmployees) {
    const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { name: true, department: true } });
    const assignment = await tx.employeeShiftAssignment.findUnique({
      where: { branchId_employeeId: { branchId: branch.id, employeeId } },
      select: { assignedShiftNumber: true },
    });
    const first = dateText(dayNumber(uniqueDates[0]!) - 1);
    const last = dateText(dayNumber(uniqueDates[uniqueDates.length - 1]!) + 2);
    const records = await tx.attendanceRecord.findMany({
      where: { branchId: branch.id, employeeId, occurredAtLocal: { gte: `${first}T00:00:00`, lt: `${last}T00:00:00` } },
      select: { employeeId: true, employeeName: true, occurredAtLocal: true, punch: true },
      orderBy: { occurredAtLocal: 'asc' },
    });
    const employeeName = [...records].reverse().find((row) => row.employeeName)?.employeeName ?? employee?.name ?? null;
    const rawEvents: RawEvent[] = records.map((row) => ({ ...row, employeeName: row.employeeName ?? employeeName }));
    const dailyRows = uniqueDates.flatMap((date) => normalizeDay(
      branch, branch.id, employeeId, employeeName, employee?.department ?? null, date,
      rawEvents, assignment?.assignedShiftNumber ?? null,
    ));
    await tx.dailyAttendance.deleteMany({ where: { branchId: branch.id, employeeId, attendanceDate: { in: uniqueDates } } });
    if (dailyRows.length) await tx.dailyAttendance.createMany({ data: dailyRows });
  }
  await refreshBranchStatistics(tx, branch.id);
}

export async function refreshStatistics(db: PrismaClient, branchId: string): Promise<void> {
  await db.$transaction((tx) => refreshBranchStatistics(tx, branchId));
}
