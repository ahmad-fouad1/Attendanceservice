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

export function createBranchesRouter({ db }: { db: PrismaClient }): Router {
  const router = express.Router();
  const admin: RequestHandler = authenticateAdmin(db);
  const json = express.json({ limit: '16kb', strict: true });

  router.get('/branches', admin, async (_req, res) => {
    const [branches, recordCounts] = await Promise.all([
      db.branch.findMany({
        orderBy: { id: 'asc' },
        select: { id: true, name: true, _count: { select: { devices: true } } },
      }),
      db.attendanceRecord.groupBy({ by: ['branchId'], _count: { _all: true } }),
    ]);
    const recordsByBranch = new Map(recordCounts.map((row) => [row.branchId, row._count._all]));
    const views: BranchView[] = branches.map((branch) => ({
      id: branch.id,
      name: branch.name,
      deviceCount: branch._count.devices,
      recordCount: recordsByBranch.get(branch.id) ?? 0,
    }));
    res.json({ ok: true, branches: views });
  });

  router.post('/branches', admin, json, async (req, res) => {
    const body = objectBody(req.body, ['id', 'name', 'apiToken'], ['id', 'name']);
    const id = identifier(body.id, 'id');
    const name = text(body.name, 'name', 128);
    const provided = body.apiToken === undefined ? undefined : apiToken(body.apiToken);
    if (await db.branch.findUnique({ where: { id }, select: { id: true } })) {
      throw new RequestError(409, 'BRANCH_EXISTS', 'A branch with this id already exists.');
    }
    const token = provided ?? randomBytes(32).toString('base64url');
    const apiTokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
    let branch: { id: string; name: string };
    try {
      branch = await db.branch.create({ data: { id, name, apiTokenHash }, select: { id: true, name: true } });
    } catch (error) {
      if (errorCode(error) !== 'P2002') throw error;
      if (await db.branch.findUnique({ where: { id }, select: { id: true } })) {
        throw new RequestError(409, 'BRANCH_EXISTS', 'A branch with this id already exists.');
      }
      throw new RequestError(409, 'API_TOKEN_IN_USE', 'This API token is already assigned to another branch.');
    }
    res.status(201).json({
      ok: true,
      branch: { id: branch.id, name: branch.name, deviceCount: 0, recordCount: 0 },
      ...(provided === undefined ? { apiToken: token } : {}),
    });
  });

  router.delete('/branches/:branchId', admin, async (req, res) => {
    const branchId = routeParam(req, 'branchId');
    const branch = await db.branch.findUnique({
      where: { id: branchId },
      select: { id: true, devices: { select: { id: true }, take: 1 } },
    });
    if (!branch) throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
    if (branch.devices.length) {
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
