/**
 * Administrator account management. There is no approval step: any signed-in
 * ACTIVE admin can create another ACTIVE admin that can log in immediately.
 * Deletion never removes the caller or the last remaining active admin.
 */
import express from 'express';
import type { Request, RequestHandler, Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { Admin, PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import { adminView, authenticateAdmin } from '../services/admin-auth.service.js';
import type { AdminLocals, AdminView } from '../services/admin-auth.service.js';
import { hashPassword } from '../services/password.service.js';

const phonePattern = /^0\d{10}$/u;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

interface AdminAccountView extends AdminView {
  branchName: string | null;
  self: boolean;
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

function optionalText(value: unknown, label: string, limit: number): string | null {
  return value === undefined ? null : text(value, label, limit);
}

function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string') {
    throw new RequestError(404, 'NOT_FOUND', 'Route parameter is missing.');
  }
  return value;
}

export function createAdminsRouter({ db }: { db: PrismaClient }): Router {
  const router = express.Router();
  const admin: RequestHandler = authenticateAdmin(db);
  const json = express.json({ limit: '16kb', strict: true });

  router.get('/admins', admin, async (_req, res) => {
    const [admins, branches] = await Promise.all([
      db.admin.findMany({ orderBy: { createdAt: 'asc' } }),
      db.branch.findMany({ select: { id: true, name: true } }),
    ]);
    const branchNames = new Map(branches.map((branch) => [branch.id, branch.name]));
    const selfId = (res.locals as AdminLocals).admin.id;
    const views: AdminAccountView[] = admins.map((row) => ({
      ...adminView(row),
      branchName: row.branchId === null ? null : branchNames.get(row.branchId) ?? null,
      self: row.id === selfId,
    }));
    res.json({ ok: true, admins: views });
  });

  router.post('/admins', admin, json, async (req, res) => {
    const body = objectBody(req.body, ['name', 'phone', 'password', 'branchId', 'email', 'gender'],
      ['name', 'phone', 'password']);
    const name = text(body.name, 'name', 128);
    const phone = body.phone;
    if (typeof phone !== 'string' || !phonePattern.test(phone)) {
      throw new RequestError(400, 'INVALID_PAYLOAD', 'phone must be exactly 11 digits starting with 0.');
    }
    const password = body.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new RequestError(400, 'INVALID_PAYLOAD', 'password must be 8-128 characters.');
    }
    const email = optionalText(body.email, 'email', 254);
    if (email !== null && !emailPattern.test(email)) {
      throw new RequestError(400, 'INVALID_PAYLOAD', 'email must be a valid email address.');
    }
    const gender = optionalText(body.gender, 'gender', 32);
    const branchId = body.branchId === undefined ? null : text(body.branchId, 'branchId', 64);
    const branch = branchId === null
      ? null
      : await db.branch.findUnique({ where: { id: branchId }, select: { id: true, name: true } });
    if (branchId !== null && !branch) {
      throw new RequestError(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
    }
    if (await db.admin.findUnique({ where: { phone }, select: { id: true } })) {
      throw new RequestError(409, 'PHONE_IN_USE', 'An administrator with this phone number already exists.');
    }
    if (email !== null && await db.admin.findUnique({ where: { email }, select: { id: true } })) {
      throw new RequestError(409, 'EMAIL_IN_USE', 'An administrator with this email already exists.');
    }
    const passwordHash = await hashPassword(password);
    let created: Admin;
    try {
      created = await db.admin.create({
        data: {
          id: randomUUID(), name, phone, email, passwordHash, gender, branchId, status: 'ACTIVE',
        },
      });
    } catch (error) {
      if (errorCode(error) !== 'P2002') throw error;
      if (await db.admin.findUnique({ where: { phone }, select: { id: true } })) {
        throw new RequestError(409, 'PHONE_IN_USE', 'An administrator with this phone number already exists.');
      }
      throw new RequestError(409, 'EMAIL_IN_USE', 'An administrator with this email already exists.');
    }
    res.status(201).json({
      ok: true,
      admin: { ...adminView(created), branchName: branch?.name ?? null, self: false },
    });
  });

  router.delete('/admins/:adminId', admin, async (req, res) => {
    const adminId = routeParam(req, 'adminId');
    const selfId = (res.locals as AdminLocals).admin.id;
    if (adminId === selfId) {
      throw new RequestError(409, 'CANNOT_DELETE_SELF', 'You cannot delete your own account.');
    }
    const target = await db.admin.findUnique({ where: { id: adminId }, select: { id: true } });
    if (!target) throw new RequestError(404, 'ADMIN_NOT_FOUND', 'Administrator not found.');
    try {
      await db.admin.delete({ where: { id: adminId } });
    } catch (error) {
      if (errorCode(error) === 'P2025') {
        throw new RequestError(404, 'ADMIN_NOT_FOUND', 'Administrator not found.');
      }
      throw error;
    }
    res.json({ ok: true });
  });

  return router;
}
