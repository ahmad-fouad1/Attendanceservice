/**
 * Branch and device administration.
 * Deletion is refused when immutable attendance history or admin assignments depend on the row.
 */
import express from 'express';
import type { Request, RequestHandler, Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import { authenticateAdmin } from '../services/admin-auth.service.js';
import { rebuildDailyAttendance } from '../services/attendance-processing.service.js';

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

interface BranchView {
  id: string;
  name: string;
  deviceCount: number;
  recordCount: number;
}

interface DeviceView {
  branchId: string;
  id: string;
  model: string;
  ipAddress: string;
  isActive: boolean;
  recordCount: number;
  createdAt: string;
}

interface ShiftView {
  number: number;
  onDuty: string;
  offDuty: string;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function objectBody(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'The request body must be a JSON object.');
  }
  const body = value as Record<string, unknown>;
  if (required.some((key) => !Object.hasOwn(body, key)) || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'The request body contains missing or unknown fields.');
  }
  return body;
}

function text(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value !== value.trim()
    || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', `${label} must be a nonempty trimmed string of at most ${limit} characters without control characters.`);
  }
  return value;
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !identifierPattern.test(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', `${label} must be 1-64 characters from A-Z, a-z, 0-9, "_" or "-", starting with a letter or digit.`);
  }
  return value;
}

function apiToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 512 || /\s/u.test(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'apiToken must be 32-512 non-whitespace characters.');
  }
  return value;
}

async function requireBranch(db: PrismaClient, branchId: string): Promise<void> {
  const branch = await db.branch.findUnique({ where: { id: branchId }, select: { id: true } });
  if (!branch) throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
}

function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string') {
    throw new RequestError(404, 'NOT_FOUND', 'Route parameter is missing.');
  }
  return value;
}

function minutes(value: unknown, label: string): number {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', `${label} must be a time in HH:mm format.`);
  }
  const [hours, mins] = value.split(':').map(Number) as [number, number];
  return hours * 60 + mins;
}

function time(value: number): string {
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

function shiftViews(branch: {
  shift1OnDutyMinutes: number; shift1OffDutyMinutes: number;
  shift2OnDutyMinutes: number; shift2OffDutyMinutes: number;
  shift3OnDutyMinutes: number; shift3OffDutyMinutes: number;
}): ShiftView[] {
  return [
    { number: 1, onDuty: time(branch.shift1OnDutyMinutes), offDuty: time(branch.shift1OffDutyMinutes) },
    { number: 2, onDuty: time(branch.shift2OnDutyMinutes), offDuty: time(branch.shift2OffDutyMinutes) },
    { number: 3, onDuty: time(branch.shift3OnDutyMinutes), offDuty: time(branch.shift3OffDutyMinutes) },
  ];
}

function previousDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export function createBranchesRouter({ db }: { db: PrismaClient }): Router {
  const router = express.Router();
  const admin: RequestHandler = authenticateAdmin(db);
  const json = express.json({ limit: '16kb', strict: true });

  router.get('/branches', admin, async (_req, res) => {
    const [branches, recordCounts] = await Promise.all([
      db.branch.findMany({
        orderBy: { id: 'asc' },
        select: { id: true, name: true, device: { select: { id: true } } },
      }),
      db.attendanceRecord.groupBy({ by: ['branchId'], _count: { _all: true } }),
    ]);
    const recordsByBranch = new Map(recordCounts.map((row) => [row.branchId, row._count._all]));
    const views: BranchView[] = branches.map((branch) => ({
      id: branch.id,
      name: branch.name,
      deviceCount: branch.device ? 1 : 0,
      recordCount: recordsByBranch.get(branch.id) ?? 0,
    }));
    res.json({ ok: true, branches: views });
  });

  router.post('/branches', admin, json, async (req, res) => {
    const shiftFields = ['shift1OnDuty', 'shift1OffDuty', 'shift2OnDuty', 'shift2OffDuty', 'shift3OnDuty', 'shift3OffDuty'] as const;
    const body = objectBody(req.body, ['id', 'name', 'apiToken', ...shiftFields], ['id', 'name']);
    const id = identifier(body.id, 'id');
    const name = text(body.name, 'name', 128);
    const provided = body.apiToken === undefined ? undefined : apiToken(body.apiToken);
    const shiftDefaults = { shift1OnDutyMinutes: 60, shift1OffDutyMinutes: 540, shift2OnDutyMinutes: 540,
      shift2OffDutyMinutes: 1020, shift3OnDutyMinutes: 1020, shift3OffDutyMinutes: 60 };
    const hasShiftInput = shiftFields.some((field) => Object.hasOwn(body, field));
    if (hasShiftInput && shiftFields.some((field) => !Object.hasOwn(body, field))) {
      throw new RequestError(400, 'INVALID_PAYLOAD', 'Provide all six shift boundaries when configuring shifts.');
    }
    const shiftValues = hasShiftInput ? {
      shift1OnDutyMinutes: minutes(body.shift1OnDuty, 'shift1OnDuty'),
      shift1OffDutyMinutes: minutes(body.shift1OffDuty, 'shift1OffDuty'),
      shift2OnDutyMinutes: minutes(body.shift2OnDuty, 'shift2OnDuty'),
      shift2OffDutyMinutes: minutes(body.shift2OffDuty, 'shift2OffDuty'),
      shift3OnDutyMinutes: minutes(body.shift3OnDuty, 'shift3OnDuty'),
      shift3OffDutyMinutes: minutes(body.shift3OffDuty, 'shift3OffDuty'),
    } : shiftDefaults;
    if (await db.branch.findUnique({ where: { id }, select: { id: true } })) {
      throw new RequestError(409, 'BRANCH_EXISTS', 'A branch with this id already exists.');
    }
    const token = provided ?? randomBytes(32).toString('base64url');
    const apiTokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
    let branch: { id: string; name: string };
    try {
      branch = await db.branch.create({ data: { id, name, apiTokenHash, ...shiftValues }, select: { id: true, name: true } });
    } catch (error) {
      if (errorCode(error) !== 'P2002') throw error;
      if (await db.branch.findUnique({ where: { id }, select: { id: true } })) {
        throw new RequestError(409, 'BRANCH_EXISTS', 'A branch with this id already exists.');
      }
      throw new RequestError(409, 'API_TOKEN_IN_USE', 'This API token is already assigned to another branch.');
    }
    const now = new Date();
    await db.branchAttendanceStatistics.create({
      data: { branchId: branch.id, periodYear: now.getUTCFullYear(), periodMonth: now.getUTCMonth() + 1 },
    });
    res.status(201).json({
      ok: true,
      branch: { id: branch.id, name: branch.name, deviceCount: 0, recordCount: 0 },
      ...(provided === undefined ? { apiToken: token } : {}),
    });
  });

  router.get('/branches/:branchId/statistics', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    await requireBranch(db, branchId);
    const now = new Date();
    const statistics = await db.branchAttendanceStatistics.upsert({
      where: { branchId },
      create: { branchId, periodYear: now.getUTCFullYear(), periodMonth: now.getUTCMonth() + 1 },
      update: {},
    });
    res.json({ ok: true, statistics });
  });

  router.get('/branches/:branchId/shifts', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const branch = await db.branch.findUnique({
      where: { id: branchId },
      select: {
        shift1OnDutyMinutes: true, shift1OffDutyMinutes: true,
        shift2OnDutyMinutes: true, shift2OffDutyMinutes: true,
        shift3OnDutyMinutes: true, shift3OffDutyMinutes: true,
      },
    });
    if (!branch) throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
    res.json({ ok: true, shifts: shiftViews(branch) });
  });

  router.put('/branches/:branchId/shifts', admin, json, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const body = objectBody(req.body,
      ['shift1OnDuty', 'shift1OffDuty', 'shift2OnDuty', 'shift2OffDuty', 'shift3OnDuty', 'shift3OffDuty'],
      ['shift1OnDuty', 'shift1OffDuty', 'shift2OnDuty', 'shift2OffDuty', 'shift3OnDuty', 'shift3OffDuty']);
    const values = {
      shift1OnDutyMinutes: minutes(body.shift1OnDuty, 'shift1OnDuty'),
      shift1OffDutyMinutes: minutes(body.shift1OffDuty, 'shift1OffDuty'),
      shift2OnDutyMinutes: minutes(body.shift2OnDuty, 'shift2OnDuty'),
      shift2OffDutyMinutes: minutes(body.shift2OffDuty, 'shift2OffDuty'),
      shift3OnDutyMinutes: minutes(body.shift3OnDuty, 'shift3OnDuty'),
      shift3OffDutyMinutes: minutes(body.shift3OffDuty, 'shift3OffDuty'),
    };
    await requireBranch(db, branchId);
    const branch = await db.branch.update({
      where: { id: branchId }, data: values,
      select: {
        shift1OnDutyMinutes: true, shift1OffDutyMinutes: true,
        shift2OnDutyMinutes: true, shift2OffDutyMinutes: true,
        shift3OnDutyMinutes: true, shift3OffDutyMinutes: true,
      },
    });
    res.json({ ok: true, shifts: shiftViews(branch) });
  });

  router.put('/branches/:branchId/employee-shifts', admin, json, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const body = objectBody(req.body, ['employeeId', 'assignedShiftNumber'], ['employeeId', 'assignedShiftNumber']);
    const employeeId = text(body.employeeId, 'employeeId', 128);
    const assigned = body.assignedShiftNumber;
    if (assigned !== null && (typeof assigned !== 'number' || !Number.isInteger(assigned) || assigned < 1 || assigned > 3)) {
      throw new RequestError(400, 'INVALID_PAYLOAD', 'assignedShiftNumber must be null, 1, 2, or 3.');
    }
    const result = await db.$transaction(async (tx) => {
      const branch = await tx.branch.findUnique({
        where: { id: branchId },
        select: {
          id: true,
          shift1OnDutyMinutes: true, shift1OffDutyMinutes: true,
          shift2OnDutyMinutes: true, shift2OffDutyMinutes: true,
          shift3OnDutyMinutes: true, shift3OffDutyMinutes: true,
        },
      });
      if (!branch) throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
      if (!await tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } })) {
        throw new RequestError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found.');
      }
      if (assigned === null) {
        await tx.employeeShiftAssignment.deleteMany({ where: { branchId, employeeId } });
      } else {
        await tx.employeeShiftAssignment.upsert({
          where: { branchId_employeeId: { branchId, employeeId } },
          create: { branchId, employeeId, assignedShiftNumber: assigned },
          update: { assignedShiftNumber: assigned },
        });
      }
      const records = await tx.attendanceRecord.findMany({
        where: { branchId, employeeId }, select: { occurredAtLocal: true },
      });
      const dates = new Set<string>();
      for (const record of records) {
        const date = record.occurredAtLocal.slice(0, 10);
        dates.add(date); dates.add(previousDate(date));
      }
      if (dates.size) await rebuildDailyAttendance(tx, branch, [employeeId], [...dates]);
      return { assignedShiftNumber: assigned };
    });
    res.json({ ok: true, branchId, employeeId, assignedShiftNumber: result.assignedShiftNumber });
  });

  router.delete('/branches/:branchId', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const branch = await db.branch.findUnique({
      where: { id: branchId },
      select: { id: true, device: { select: { id: true } } },
    });
    if (!branch) throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
    if (branch.device) {
      throw new RequestError(409, 'BRANCH_HAS_DEVICES', 'Delete the branch devices before deleting the branch.');
    }
    const admins = await db.admin.count({ where: { branchId } });
    if (admins) {
      throw new RequestError(409, 'BRANCH_IN_USE', 'Administrators still reference this branch.');
    }
    try {
      await db.branch.delete({ where: { id: branchId } });
    } catch (error) {
      if (errorCode(error) === 'P2003') {
        throw new RequestError(409, 'BRANCH_HAS_DEVICES', 'Delete the branch devices before deleting the branch.');
      }
      if (errorCode(error) === 'P2025') {
        throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
      }
      throw error;
    }
    res.json({ ok: true });
  });

  router.get('/branches/:branchId/devices', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    await requireBranch(db, branchId);
    const devices = await db.device.findMany({
      where: { branchId },
      orderBy: { id: 'asc' },
      select: {
        id: true, model: true, ipAddress: true, isActive: true, createdAt: true,
        _count: { select: { attendanceRecords: true } },
      },
    });
    const views: DeviceView[] = devices.map((device) => ({
      branchId,
      id: device.id,
      model: device.model,
      ipAddress: device.ipAddress,
      isActive: device.isActive,
      recordCount: device._count.attendanceRecords,
      createdAt: device.createdAt.toISOString(),
    }));
    res.json({ ok: true, devices: views });
  });

  router.post('/branches/:branchId/devices', admin, json, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const body = objectBody(req.body, ['id', 'model', 'ipAddress'], ['id', 'model', 'ipAddress']);
    const id = identifier(body.id, 'id');
    const model = text(body.model, 'model', 128);
    const ipAddress = text(body.ipAddress, 'ipAddress', 45);
    if (!isIP(ipAddress)) {
      throw new RequestError(400, 'INVALID_PAYLOAD', 'ipAddress must be a valid IPv4 or IPv6 address.');
    }
    await requireBranch(db, branchId);
    if (await db.device.findUnique({ where: { branchId }, select: { id: true } })) {
      throw new RequestError(409, 'BRANCH_HAS_DEVICE', 'This branch already has a device.');
    }
    if (await db.device.findUnique({ where: { branchId_id: { branchId, id } }, select: { id: true } })) {
      throw new RequestError(409, 'DEVICE_EXISTS', 'A device with this id already exists in the branch.');
    }
    let device: { id: string; model: string; ipAddress: string; isActive: boolean; createdAt: Date };
    try {
      device = await db.device.create({
        data: { branchId, id, model, ipAddress },
        select: { id: true, model: true, ipAddress: true, isActive: true, createdAt: true },
      });
    } catch (error) {
      if (errorCode(error) !== 'P2002') throw error;
      throw new RequestError(409, 'DEVICE_EXISTS', 'A device with this id already exists in the branch.');
    }
    res.status(201).json({
      ok: true,
      device: {
        branchId,
        id: device.id,
        model: device.model,
        ipAddress: device.ipAddress,
        isActive: device.isActive,
        recordCount: 0,
        createdAt: device.createdAt.toISOString(),
      },
    });
  });

  router.put('/branches/:branchId/devices/:deviceId/api-token', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const deviceId = routeParam(req, 'deviceId');
    const device = await db.device.findUnique({
      where: { branchId_id: { branchId, id: deviceId } },
      select: { id: true },
    });
    if (!device) throw new RequestError(404, 'DEVICE_NOT_FOUND', 'Device not found.');

    const token = randomBytes(32).toString('base64url');
    const apiTokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
    try {
      await db.branch.update({ where: { id: branchId }, data: { apiTokenHash }, select: { id: true } });
    } catch (error) {
      if (errorCode(error) === 'P2002') {
        throw new RequestError(409, 'API_TOKEN_IN_USE', 'This API token is already assigned to another branch.');
      }
      if (errorCode(error) === 'P2025') {
        throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
      }
      throw error;
    }
    res.json({ ok: true, apiToken: token });
  });

  router.delete('/branches/:branchId/devices/:deviceId', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const deviceId = routeParam(req, 'deviceId');
    const device = await db.device.findUnique({
      where: { branchId_id: { branchId, id: deviceId } },
      select: { id: true, attendanceRecords: { select: { recordKey: true }, take: 1 } },
    });
    if (!device) throw new RequestError(404, 'DEVICE_NOT_FOUND', 'Device not found.');
    if (device.attendanceRecords.length) {
      throw new RequestError(409, 'DEVICE_HAS_RECORDS', 'This device has attendance history and cannot be deleted.');
    }
    try {
      await db.device.delete({ where: { branchId_id: { branchId, id: deviceId } } });
    } catch (error) {
      if (errorCode(error) === 'P2003') {
        throw new RequestError(409, 'DEVICE_HAS_RECORDS', 'This device has attendance history and cannot be deleted.');
      }
      if (errorCode(error) === 'P2025') {
        throw new RequestError(404, 'DEVICE_NOT_FOUND', 'Device not found.');
      }
      throw error;
    }
    res.json({ ok: true });
  });

  return router;
}
