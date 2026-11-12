import { BlockList, isIP } from 'node:net';

export interface AppConfig {
  nodeEnv: 'development' | 'production';
  host: string;
  port: number;
  databaseUrl: string;
  frontendUrl: string;
  apiBaseUrl: string;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  sessionEncryptionKey: Buffer;
}

export class ConfigError extends Error {}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ConfigError(`${name} is required and must not contain control characters or surrounding whitespace.`);
  }
  return value;
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(network, prefix, 'ipv4');
blocked.addSubnet('2001:db8::', 32, 'ipv6');

export function isLoopback(host: string): boolean {
  const hostname = host.replace(/^\[|\]$/g, '').toLowerCase();
  return hostname === 'localhost' || hostname === '::1'
    || (isIP(hostname) === 4 && hostname.startsWith('127.'));
}

export function validateServiceUrl(value: string, production: boolean, name: string, originOnly = false): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new ConfigError(`${name} must be an absolute URL.`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || (originOnly && url.pathname !== '/')) {
    throw new ConfigError(`${name} must be an HTTP(S) URL without credentials, query, or fragment${originOnly ? ' and without a path' : ''}.`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!production) {
    if (!isLoopback(hostname)) throw new ConfigError(`${name} must use a loopback host in development.`);
  } else {
    const ip = isIP(hostname);
    const localName = !hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example)\.?$/.test(hostname);
    const privateIp = ip === 4 ? blocked.check(hostname, 'ipv4')
      : ip === 6 ? !/^[23][0-9a-f]{3}:/.test(hostname) || blocked.check(hostname, 'ipv6') : false;
    if (url.protocol !== 'https:' || (ip ? privateIp : localName)) {
      throw new ConfigError(`${name} must use HTTPS and a public, non-local host in production.`);
    }
  }
  return url;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = required(env, 'NODE_ENV');
  if (nodeEnv !== 'development' && nodeEnv !== 'production') throw new ConfigError('NODE_ENV must be development or production.');
  const production = nodeEnv === 'production';
  const host = required(env, 'HOST');
  if ((!isIP(host) && host !== 'localhost') || (!production && !isLoopback(host))) {
    throw new ConfigError('HOST must be a bind IP (or localhost), and loopback in development.');
  }
  const portText = required(env, 'PORT');
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('PORT must be an integer between 1 and 65535.');
  }
  const databaseUrl = required(env, 'DATABASE_URL');
  if (!databaseUrl.startsWith('file:') || databaseUrl.length <= 5 || /[?#]/.test(databaseUrl)) {
    throw new ConfigError('DATABASE_URL must be a SQLite file: URL.');
  }
  const frontendUrl = validateServiceUrl(required(env, 'FRONTEND_URL'), production, 'FRONTEND_URL', true).origin;
  const apiBaseUrl = validateServiceUrl(required(env, 'API_BASE_URL'), production, 'API_BASE_URL', true).origin;
  const oidcIssuer = required(env, 'OIDC_ISSUER');
  validateServiceUrl(oidcIssuer, production, 'OIDC_ISSUER');
  if (frontendUrl === apiBaseUrl) throw new ConfigError('FRONTEND_URL and API_BASE_URL must be distinct origins.');
  const oidcClientId = required(env, 'OIDC_CLIENT_ID');
  if (oidcClientId !== 'attendance') throw new ConfigError('OIDC_CLIENT_ID must be attendance.');
  const oidcClientSecret = required(env, 'OIDC_CLIENT_SECRET');
  if (oidcClientSecret.length < 32) throw new ConfigError('OIDC_CLIENT_SECRET must contain at least 32 characters.');
  const key = required(env, 'SESSION_ENCRYPTION_KEY');
  const sessionEncryptionKey = Buffer.from(key, 'base64');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(key) || sessionEncryptionKey.length !== 32 || sessionEncryptionKey.toString('base64') !== key) {
    throw new ConfigError('SESSION_ENCRYPTION_KEY must be canonical base64 encoding of exactly 32 bytes.');
  }
  return { nodeEnv, host, port, databaseUrl, frontendUrl, apiBaseUrl, oidcIssuer, oidcClientId, oidcClientSecret, sessionEncryptionKey };
}
