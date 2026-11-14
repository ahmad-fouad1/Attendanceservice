import express from 'express';
import type { PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import { adminView, authenticateAdmin, createAdminSession } from '../services/admin-auth.service.js';
import type { AdminLocals } from '../services/admin-auth.service.js';
import { verifyPassword } from '../services/password.service.js';

function loginInput(body: unknown): { phone: string; password: string } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'The request body must be a JSON object.');
  }
  const { phone, password } = body as Record<string, unknown>;
  if (typeof phone !== 'string' || !/^0\d{10}$/.test(phone)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'phone must be exactly 11 digits starting with 0.');
  }
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'password must be a nonempty string of at most 128 characters.');
  }
  return { phone, password };
}

export function createAuthRouter({ db }: { db: PrismaClient }): express.Router {
  const router = express.Router();

  router.post('/login', express.json({ limit: '16kb', strict: true }), async (req, res) => {
    const { phone, password } = loginInput(req.body);
    const admin = await db.admin.findUnique({ where: { phone } });
    if (!admin || !(await verifyPassword(password, admin.passwordHash))) {
      throw new RequestError(401, 'INVALID_CREDENTIALS', 'The phone number or password is incorrect.');
    }
    if (admin.status !== 'ACTIVE') throw new RequestError(401, 'UNAUTHORIZED', 'The account is not active.');
    const { token, expiresAt } = await createAdminSession(db, admin.id);
    res.json({ ok: true, accessToken: token, expiresAt: expiresAt.toISOString(), admin: adminView(admin) });
  });

  router.post('/logout', authenticateAdmin(db), async (req, res) => {
    const { adminSessionIdHash } = res.locals as AdminLocals;
    await db.adminSession.deleteMany({ where: { idHash: adminSessionIdHash } });
    res.json({ ok: true });
  });

  router.get('/session', authenticateAdmin(db), (req, res) => {
    const { admin } = res.locals as AdminLocals;
    res.json({ ok: true, admin: adminView(admin) });
  });

  return router;
}