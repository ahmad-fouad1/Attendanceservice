import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { CookieOptions, Request, RequestHandler, Response } from 'express';
import type { Session, PrismaClient } from '#prisma-client';
import type { Configuration } from 'openid-client';
import type { AppConfig } from '../config.js';
import { RequestError } from '../errors.js';
import { requirePermissions, verifiedUser } from './oidc.service.js';
import type { AttendancePermission, AttendanceUser } from './oidc.service.js';

export interface HumanOptions { db: PrismaClient; config: AppConfig; oidc: Configuration }
export interface HumanLocals { session: Session; user: AttendanceUser }

export function randomId(): string { return randomBytes(32).toString('base64url'); }
export function hashId(id: string): string { return createHash('sha256').update(id).digest('hex'); }

export function encryptToken(token: string, key: Buffer, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptToken(value: string, key: Buffer, context: string): string {
  const [version, iv, tag, encrypted, extra] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !encrypted || extra !== undefined) throw new Error('Invalid encrypted credential.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

export function cookieSettings(config: AppConfig): { session: string; transaction: string; options: CookieOptions } {
  const production = config.nodeEnv === 'production';
  const prefix = production ? '__Host-' : '';
  return {
    session: `${prefix}attendance-session`, transaction: `${prefix}attendance-transaction`,
    options: { secure: production, httpOnly: true, sameSite: 'lax', path: '/' },
  };
}

export function readCookie(req: Pick<Request, 'headers'>, name: string): string | undefined {
  const matches = (req.headers.cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`));
  if (matches.length !== 1) return undefined;
  const id = matches[0]?.slice(name.length + 1);
  return id && /^[A-Za-z0-9_-]{43}$/.test(id) ? id : undefined;
}

export async function deleteSession(db: PrismaClient, config: AppConfig, res: Response, idHash?: string): Promise<void> {
  if (idHash) await db.session.deleteMany({ where: { idHash } });
  const cookies = cookieSettings(config);
  res.clearCookie(cookies.session, cookies.options);
}

export function authenticateHuman({ db, config, oidc }: HumanOptions, permissions: readonly AttendancePermission[] = []): RequestHandler {
  return async (req, res, next) => {
    const cookies = cookieSettings(config);
    const id = readCookie(req, cookies.session);
    const idHash = id ? hashId(id) : undefined;
    const session = idHash ? await db.session.findUnique({ where: { idHash } }) : null;
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      await deleteSession(db, config, res, idHash);
      throw new RequestError(401, 'UNAUTHORIZED', 'A valid browser session is required.');
    }
    let accessToken: string;
    try { accessToken = decryptToken(session.encryptedAccessToken, config.sessionEncryptionKey, `${session.idHash}:access`); }
    catch {
      await deleteSession(db, config, res, session.idHash);
      throw new RequestError(401, 'UNAUTHORIZED', 'The session credential is invalid. Sign in again.');
    }
    let user: AttendanceUser;
    try { user = await verifiedUser(oidc, accessToken, session.subject); }
    catch (error) {
      if (error instanceof RequestError && error.status === 401) await deleteSession(db, config, res, session.idHash);
      throw error;
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      await deleteSession(db, config, res, session.idHash);
      throw new RequestError(401, 'UNAUTHORIZED', 'The session has expired. Sign in again.');
    }
    requirePermissions(user, permissions);
    res.locals.session = session;
    res.locals.user = user;
    next();
  };
}
