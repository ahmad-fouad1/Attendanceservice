import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { Configuration } from 'openid-client';
import { createApp } from '../dist/src/app.js';
import { loadConfig } from '../dist/src/config.js';

const config = loadConfig({ ...parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8')),
  OIDC_CLIENT_SECRET: randomBytes(32).toString('base64url'), SESSION_ENCRYPTION_KEY: randomBytes(32).toString('base64') });

function fixture() {
  const logs = [];
  const db = {
    $queryRaw: async () => [{ value: 1 }],
    session: { findUnique: async () => null, deleteMany: async () => ({ count: 0 }) },
    authTransaction: { findUnique: async () => null, deleteMany: async () => ({ count: 0 }) },
  };
  const app = createApp({ db, config, oidc: new Configuration({ issuer: config.oidcIssuer }, config.oidcClientId),
    logger: { info: entry => logs.push(entry), error: entry => logs.push(entry), warn: entry => logs.push(entry) } });
  return { db, app, logs };
}

function dispatch(app, method, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({ read() {}, write(chunk, encoding, done) { done(); } });
    const req = new IncomingMessage(socket);
    req.method = method; req.url = url; req.headers = headers;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const chunks = [];
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    res.write = (chunk, ...args) => { chunks.push(Buffer.from(chunk)); return write(chunk, ...args); };
    res.end = (chunk, ...args) => { if (chunk) chunks.push(Buffer.from(chunk)); return end(chunk, ...args); };
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Offline transport did not finish.')); }, 1000);
    res.once('finish', () => {
      clearTimeout(timer);
      const response = { status: res.statusCode, headers: res.getHeaders(), body: Buffer.concat(chunks).toString('utf8') };
      socket.destroy(); resolve(response);
    });
    res.once('error', error => { clearTimeout(timer); socket.destroy(); reject(error); });
    app.handle(req, res);
  });
}

test('Express composition protects record/session endpoints and preserves branch authentication', async () => {
  const { app } = fixture();
  for (const url of ['/api/v1/auth/session', '/api/v1/attendance/records', '/api/v1/attendance/records/export?from=2026-11-01']) {
    const response = await dispatch(app, 'GET', url);
    assert.equal(response.status, 401);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal((await dispatch(app, 'POST', '/api/v1/attendance/ingest')).status, 401);
});

test('Express composition delivers CORS preflight and safe callback failures', async () => {
  const { app } = fixture();
  assert.equal((await dispatch(app, 'OPTIONS', '/api/v1/auth/logout', {
    origin: config.frontendUrl, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
  })).status, 204);
  assert.equal((await dispatch(app, 'GET', '/api/v1/auth/session', { origin: 'https://evil.invalid' })).status, 403);
  const failed = await dispatch(app, 'GET', '/api/v1/auth/callback?code=untrusted&state=untrusted');
  assert.equal(failed.status, 302);
  assert.equal(failed.headers.location, `${config.frontendUrl}/?authError=failed`);
  const logout = await dispatch(app, 'POST', '/api/v1/auth/logout', { origin: config.frontendUrl });
  assert.equal(logout.status, 200);
  assert.equal(JSON.parse(logout.body).logoutUrl, `${config.frontendUrl}/?loggedOut=1`);
});

test('health readiness fails safely and probes remain outside request logs', async () => {
  const { app, db, logs } = fixture();
  assert.equal((await dispatch(app, 'GET', '/health/live')).status, 200);
  assert.equal((await dispatch(app, 'GET', '/health/ready')).status, 200);
  db.$queryRaw = async () => { throw new Error('test database unavailable'); };
  const failed = await dispatch(app, 'GET', '/health/ready');
  assert.equal(failed.status, 503);
  assert.equal(JSON.parse(failed.body).error.code, 'DATABASE_UNAVAILABLE');
  assert.equal(logs.length, 0);
});

test('selected backend env files override inherited URLs, credentials, database and ports', async () => {
  const scriptUrl = new URL('./run.mjs', import.meta.url).href;
  const source = readFileSync(new URL(scriptUrl), 'utf8')
    .replace(/^import .+;\r?\n/gm, '').replaceAll('import.meta.url', 'scriptUrl');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const execute = new AsyncFunction('spawn', 'fileURLToPath', 'readFileSync', 'parseEnv', 'process', 'console', 'scriptUrl', source);
  for (const environment of ['development', 'production']) {
    const envText = readFileSync(new URL(environment === 'production' ? '../.env.production.example' : '../.env.example', import.meta.url), 'utf8');
    const expected = parseEnv(envText);
    const processStub = Object.assign(new EventEmitter(), {
      argv: ['node', 'run.mjs', 'build', environment], execPath: 'node',
      env: { NODE_ENV: 'development', PORT: '9999', DATABASE_URL: 'file:unrelated.db',
        OIDC_ISSUER: 'https://inherited.invalid/api/v1/oidc', OIDC_CLIENT_SECRET: 'inherited-secret',
        SESSION_ENCRYPTION_KEY: 'inherited-key' },
      exit(code) { throw new Error(`Unexpected exit ${code}`); },
    });
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    };
    await execute(spawn, fileURLToPath, path => {
      assert.ok(path.endsWith(`.env.${environment}`));
      return envText;
    }, parseEnv, processStub, { error() {} }, scriptUrl);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.options.env.NODE_ENV, environment);
      for (const name of ['PORT', 'DATABASE_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_SECRET', 'SESSION_ENCRYPTION_KEY']) {
        assert.equal(call.options.env[name], expected[name]);
      }
    }
  }
});
