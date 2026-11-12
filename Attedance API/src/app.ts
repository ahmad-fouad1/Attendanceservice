/**
 * Express composition root.
 * Keep transport wiring here; authorization, validation, and persistence are delegated
 * to routes/, schemas/, and services/ so the API remains independently testable.
 */
import express from 'express';
import type { Express } from 'express';
import type { PrismaClient } from '#prisma-client';
import { createErrorHandler, notFound } from './errors.js';
import { createAttendanceRouter } from './routes/attendance.routes.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createRecordsRouter } from './routes/records.routes.js';
import { humanBoundary } from './human-boundary.js';
import type { AppConfig } from './config.js';
import type { Configuration } from 'openid-client';

export interface AppOptions {
  db: PrismaClient;
  config: AppConfig;
  oidc: Configuration;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export function createApp({ db, config, oidc, logger = console }: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  // Mounted before the request logger so frequent container probes stay out of the logs.
  app.use('/health', createHealthRouter({ db }));
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    // Captured up front because mounted routers rewrite req.url while handling.
    const path = req.path;
    res.on('finish', () => {
      logger.info({
        event: 'http_request',
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Number(process.hrtime.bigint() - started) / 1e6,
        branchId: res.locals.branchId,
      });
    });
    next();
  });
  app.use('/api/v1/attendance', createAttendanceRouter({ db, logger }));
  app.use('/api/v1/auth', humanBoundary(config, ['GET', 'POST']), createAuthRouter({ db, config, oidc }));
  app.use('/api/v1/attendance/records', humanBoundary(config, ['GET']));
  app.use('/api/v1/attendance', createRecordsRouter({ db, config, oidc }));
  app.use(notFound);
  app.use(createErrorHandler(logger));
  return app;
}
