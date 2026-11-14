/**
 * HTTP boundary for the agent-to-server handshake:
 * bearer token -> branch identity -> payload validation -> transactional ingest -> ACK.
 * The agent marks its local outbox rows sent only after receiving this successful ACK.
 */
import express from 'express';
import type { RequestHandler, Router } from 'express';
import type { PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import type { ApiFailure } from '../errors.js';
import { validatePayload } from '../schemas/attendance.schema.js';
import { countFutureRecords, ingestAttendance } from '../services/attendance.service.js';
import { findBranchIdByToken } from '../services/auth.service.js';

type IngestResponse = { ok: true; accepted: number; duplicates: number } | ApiFailure;
type Params = Record<string, string>;
type Query = Record<string, never>;
type Locals = { branchId: string };
type IngestHandler = RequestHandler<Params, IngestResponse, unknown, Query, Locals>;

interface AttendanceRouterOptions {
  db: PrismaClient;
  logger: Pick<Console, 'warn'>;
}

export function createAttendanceRouter({ db, logger }: AttendanceRouterOptions): Router {
  const router = express.Router();

  const authenticate: IngestHandler = async (req, res, next) => {
    const token = /^Bearer ([^\s]{1,512})$/i.exec(req.get('authorization') ?? '')?.[1];
    const branchId = token ? await findBranchIdByToken(db, token) : undefined;
    if (!branchId) throw new RequestError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
    res.locals.branchId = branchId;
    next();
  };

  const requireJson: IngestHandler = (req, res, next) => {
    if (!req.is('application/json')) throw new RequestError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.');
    next();
  };

  const ingest: IngestHandler = async (req, res) => {
    const payload = validatePayload(req.body);
    if (payload.branchId !== res.locals.branchId) {
      throw new RequestError(403, 'UNAUTHORIZED_BRANCH', 'The token does not authorize this branch.');
    }
    const receivedAtUtc = new Date();
    const result = await ingestAttendance(db, payload, receivedAtUtc);
    const futureCount = countFutureRecords(payload, receivedAtUtc);
    if (futureCount) logger.warn({ event: 'future_attendance_timestamp', records: futureCount });
    res.status(200).json({ ok: true, ...result });
  };

  router.post<Params, IngestResponse, unknown, Query, Locals>(
    '/ingest', authenticate, requireJson, express.json({ limit: '1mb', strict: true }), ingest,
  );
  return router;
}
