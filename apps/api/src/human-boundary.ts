import type { RequestHandler } from 'express';
import type { AppConfig } from './config.js';
import { RequestError } from './errors.js';

export function humanBoundary(config: AppConfig, methods: readonly string[]): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (config.nodeEnv === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.vary('Origin');
    const origin = req.get('origin');
    if (origin !== undefined && origin !== config.frontendUrl) {
      throw new RequestError(403, 'INVALID_ORIGIN', 'This browser origin is not allowed.');
    }
    if (origin === config.frontendUrl) {
      res.setHeader('Access-Control-Allow-Origin', config.frontendUrl);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    if (req.method === 'OPTIONS') {
      res.vary('Access-Control-Request-Method');
      res.vary('Access-Control-Request-Headers');
      const requestedMethod = req.get('access-control-request-method');
      const headers = (req.get('access-control-request-headers') ?? '').split(',').map((header) => header.trim().toLowerCase()).filter(Boolean);
      if (origin !== config.frontendUrl || !requestedMethod || !methods.includes(requestedMethod)
        || headers.some((header) => !['accept', 'content-type', 'authorization'].includes(header))) {
        throw new RequestError(403, 'INVALID_PREFLIGHT', 'This CORS preflight is not allowed.');
      }
      res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
      res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type, Authorization');
      res.status(204).end();
      return;
    }
    next();
  };
}
