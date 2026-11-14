/**
 * Local administrator authentication: opaque bearer tokens backed by AdminSession.
 * Only the SHA-256 hash of a token is stored. Any ACTIVE account has full authority;
 * there are no roles or per-endpoint permission tiers.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Admin, PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';

export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export function randomId(): string { return randomBytes(32).toString('base64url'); }
export function hashId(id: string): string { return createHash('sha256').update(id).digest('hex'); }

export interface AdminView {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  gender: string | null;
  status: string;
  branchId: string | null;
  createdAt: string;
}

export function adminView(admin: Admin): AdminView {
  return {
    id: admin.id, name: admin.name, phone: admin.phone, email: admin.email,
    gender: admin.gender, status: admin.status, branchId: admin.branchId,
    createdAt: admin.createdAt.toISOString(),
  };
}

export interface AdminLocals { admin: Admin; adminSessionIdHash: string }

export async function createAdminSession(db: PrismaClient, adminId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomId();
  const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_MS);
  await db.adminSession.create({ data: { idHash: hashId(token), adminId, expiresAt } });
  return { token, expiresAt };
}

export function authenticateAdmin(db: PrismaClient): RequestHandler {
  return async (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!token) throw new RequestError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
    const idHash = hashId(token);
    const session = await db.adminSession.findUnique({ where: { idHash }, include: { admin: true } });
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      if (session) await db.adminSession.deleteMany({ where: { idHash } });
      throw new RequestError(401, 'UNAUTHORIZED', 'The session is missing or has expired. Sign in again.');
    }
    if (session.admin.status !== 'ACTIVE') throw new RequestError(401, 'UNAUTHORIZED', 'The account is not active.');
    res.locals.admin = session.admin;
    res.locals.adminSessionIdHash = idHash;
    next();
  };
}