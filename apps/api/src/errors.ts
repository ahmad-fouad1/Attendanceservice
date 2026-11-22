/**
 * Consistent HTTP error contract. Expected validation/auth errors are exposed safely;
 * unexpected database/runtime details are logged only as classified error codes.
 */
import type { ErrorRequestHandler, RequestHandler } from 'express';

export interface ApiFailure {
  ok: false;
  error: { code: string; message: string };
}

export class RequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const transientDatabaseCodes = ['P1001', 'P1002', 'P1008', 'P1017', 'P2002', 'P2024', 'P2028', 'P2034'];

export const notFound: RequestHandler<Record<string, string>, ApiFailure> = (req, res) => {
  res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } });
};

export function createErrorHandler(logger: Pick<Console, 'error'>): ErrorRequestHandler<Record<string, string>, ApiFailure> {
  return (error: unknown, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof RequestError) {
      return res.status(error.status).json({ ok: false, error: { code: error.code, message: error.message } });
    }
    const type = typeof error === 'object' && error !== null && 'type' in error ? error.type : undefined;
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'The request must not exceed 1 MiB.' } });
    }
    if (type === 'charset.unsupported' || type === 'encoding.unsupported') {
      return res.status(415).json({ ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported request encoding.' } });
    }
    if (type === 'entity.parse.failed' || type === 'request.aborted' || type === 'request.size.invalid') {
      return res.status(400).json({ ok: false, error: { code: 'INVALID_JSON', message: 'The request body must contain valid JSON.' } });
    }
    const unavailable = typeof code === 'string' && transientDatabaseCodes.includes(code);
    logger.error({ event: 'ingest_failed', code: unavailable ? 'DATABASE_UNAVAILABLE' : 'INTERNAL_ERROR' });
    return res.status(unavailable ? 503 : 500).json({
      ok: false,
      error: {
        code: unavailable ? 'DATABASE_UNAVAILABLE' : 'INTERNAL_ERROR',
        message: unavailable ? 'The database is temporarily unavailable. Retry the batch.' : 'The request could not be completed.',
      },
    });
  };
}
