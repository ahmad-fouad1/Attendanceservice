/**
 * Unauthenticated liveness/readiness probes for container orchestration.
 * They expose no data: liveness reports the process is up, readiness that the database answers.
 */
import express from 'express';
import type { Router } from 'express';
import type { PrismaClient } from '#prisma-client';
import type { ApiFailure } from '../errors.js';

type HealthResponse = { ok: true } | ApiFailure;

export function createHealthRouter({ db }: { db: PrismaClient }): Router {
  const router = express.Router();

  router.get<Record<string, string>, HealthResponse>('/live', (req, res) => {
    res.status(200).json({ ok: true });
  });

  router.get<Record<string, string>, HealthResponse>('/ready', async (req, res) => {
    try {
      await db.$queryRaw`SELECT 1`;
      res.status(200).json({ ok: true });
    } catch {
      res.status(503).json({
        ok: false,
        error: { code: 'DATABASE_UNAVAILABLE', message: 'The database is temporarily unavailable.' },
      });
    }
  });

  return router;
}
