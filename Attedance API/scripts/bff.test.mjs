import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import Database from 'better-sqlite3';
import * as oidc from 'openid-client';
import { loadConfig, validateServiceUrl } from '../dist/src/config.js';
import { humanBoundary } from '../dist/src/human-boundary.js';
import { createAuthRouter } from '../dist/src/routes/auth.routes.js';
import { createRecordsRouter, csvCell, parseFrom, parseLimit, strictQuery } from '../dist/src/routes/records.routes.js';
import { authenticateHuman, cookieSettings, encryptToken, decryptToken, hashId, randomId } from '../dist/src/services/session.service.js';
import { discoverOidc } from '../dist/src/services/oidc.service.js';

// No listeners, external requests, persistent databases, or production secrets are used by these tests.
const template = parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'));
const env = { ...template, OIDC_CLIENT_SECRET: randomId(), SESSION_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
const config = loadConfig(env);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
const metadata = {
  issuer: config.oidcIssuer,
  authorization_endpoint: `${config.oidcIssuer}/authorize`, token_endpoint: `${config.oidcIssuer}/token`,
  userinfo_endpoint: `${config.oidcIssuer}/userinfo`, jwks_uri: `${config.oidcIssuer}/jwks`,
  end_session_endpoint: `${config.oidcIssuer}/logout`, response_types_supported: ['code'],
  id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['client_secret_basic'], authorization_response_iss_parameter_supported: true,
};
function jwt(claims) {
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}
function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}
class MockResponse extends EventEmitter {
  locals = {};
  headers = {};
  cookies = [];
  cleared = [];
  statusCode = 200;
  chunks = [];
  destroyed = false;
  writableEnded = false;
  backpressure = false;
  status(value) { this.statusCode = value; return this; }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  vary(name) { this.headers.vary = [this.headers.vary, name].filter(Boolean).join(', '); }
  cookie(name, value, options) { this.cookies.push({ name, value, options }); return this; }
  clearCookie(name, options) { this.cleared.push({ name, options }); return this; }
  json(value) { this.body = value; return this; }
  redirect(status, location) { this.statusCode = status; this.location = location; return this; }
  write(value) {
    this.chunks.push(value);
    if (this.disconnectOnWrite) { this.destroyed = true; queueMicrotask(() => this.emit('close')); return false; }
    if (this.backpressure) { queueMicrotask(() => this.emit('drain')); return false; }
    return true;
  }
  end() { this.writableEnded = true; }
}
function request(originalUrl, headers = {}, method = 'GET') {
  return { originalUrl, url: originalUrl, headers, method, get: (name) => headers[name.toLowerCase()] };
}
async function invoke(router, method, path, req, res = new MockResponse()) {
  const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method.toLowerCase()]);
  assert.ok(route, `route ${method} ${path} exists`);
  for (const layer of route.route.stack) {
    let next = false;
    await layer.handle(req, res, (error) => { if (error) throw error; next = true; });
    if (!next) break;
  }
  return res;
}
function fixture(metadataOverride = {}) {
  const sessions = new Map();
  const transactions = new Map();
  const calls = { userinfo: 0, tokens: 0, queries: [] };
  const state = {
    user: { sub: 'admin-subject', name: 'مدير', role: 'ADMIN', permissions: ['attendance.read', 'attendance.export'] },
    refusal: null, invalidNonce: false, invalidSignature: false,
  };
  function model(map) {
    return {
      async findUnique({ where }) { return map.get(where.idHash) ?? null; },
      async create({ data }) { map.set(data.idHash, data); return data; },
      async deleteMany({ where }) {
        let count = 0;
        for (const [key, value] of map) {
          if (where.idHash && where.idHash !== key) continue;
          if (where.expiresAt?.gt && !(value.expiresAt > where.expiresAt.gt)) continue;
          if (where.expiresAt?.lte && !(value.expiresAt <= where.expiresAt.lte)) continue;
          map.delete(key); count++;
        }
        return { count };
      },
    };
  }
  const client = new oidc.Configuration({ ...metadata, ...metadataOverride }, config.oidcClientId, {
    client_secret: config.oidcClientSecret, token_endpoint_auth_method: 'client_secret_basic',
  }, oidc.ClientSecretBasic(config.oidcClientSecret));
  oidc.allowInsecureRequests(client);
  oidc.enableNonRepudiationChecks(client);
  let loginNonce;
  let loginChallenge;
  client[oidc.customFetch] = async (url, init) => {
    if (String(url) === metadata.userinfo_endpoint) {
      calls.userinfo++;
      if (state.refusal === 'network') throw new TypeError('mock network failure');
      if (typeof state.refusal === 'number') return json({ error: state.refusal >= 500 ? 'server_error' : 'invalid_token' }, state.refusal);
      return json(state.user);
    }
    if (String(url) === metadata.jwks_uri) return json({ keys: [jwk] });
    if (String(url) === metadata.token_endpoint) {
      calls.tokens++;
      assert.equal(transactions.size, 0, 'transaction is consumed before token redemption');
      const headers = new Headers(init.headers);
      const authorization = headers.get('authorization');
      assert.ok(authorization.startsWith('Basic '));
      const credentials = Buffer.from(authorization.slice(6), 'base64').toString('utf8').split(':');
      assert.equal(decodeURIComponent(credentials[0].replaceAll('+', ' ')), config.oidcClientId);
      assert.equal(decodeURIComponent(credentials[1].replaceAll('+', ' ')), config.oidcClientSecret);
      const body = new URLSearchParams(init.body);
      assert.ok(body.get('code_verifier'));
      if (await oidc.calculatePKCECodeChallenge(body.get('code_verifier')) !== loginChallenge) return json({ error: 'invalid_grant' }, 400);
      assert.equal(body.get('redirect_uri'), `${config.apiBaseUrl}/api/v1/auth/callback`);
      assert.equal(body.get('client_secret'), null);
      const now = Math.floor(Date.now() / 1000);
      let idToken = jwt({ iss: config.oidcIssuer, aud: config.oidcClientId, sub: 'admin-subject', iat: now, exp: now + 300,
        nonce: state.invalidNonce ? 'incorrect-nonce' : loginNonce });
      if (state.invalidSignature) idToken = `${idToken.slice(0, idToken.lastIndexOf('.') + 1)}${randomBytes(256).toString('base64url')}`;
      return json({ access_token: 'mock-access-token', id_token: idToken, expires_in: state.tokenExpiry ?? 300, token_type: 'Bearer', refresh_token: 'ignored-refresh-token' });
    }
    throw new Error('Unexpected mocked provider URL.');
  };
  const db = {
    session: model(sessions), authTransaction: model(transactions),
    attendanceRecord: {
      async findMany(query) { calls.queries.push(query); return []; },
      async aggregate() { return { _max: { occurredAtLocal: null } }; },
    },
  };
  const options = { db, config, oidc: client };
  const auth = createAuthRouter(options);
  const records = createRecordsRouter(options);
  function installSession() {
    const id = randomId(); const idHash = hashId(id);
    sessions.set(idHash, {
      idHash, subject: 'admin-subject', expiresAt: new Date(Date.now() + 300000),
      encryptedAccessToken: encryptToken('mock-access-token', config.sessionEncryptionKey, `${idHash}:access`),
      encryptedIdToken: encryptToken('mock-id-token', config.sessionEncryptionKey, `${idHash}:id`),
    });
    return { cookie: `${cookieSettings(config).session}=${id}` };
  }
  async function login() {
    const response = await invoke(auth, 'GET', '/login', request('/api/v1/auth/login?returnTo=%2F'));
    const url = new URL(response.location);
    loginNonce = url.searchParams.get('nonce');
    loginChallenge = url.searchParams.get('code_challenge');
    const cookie = response.cookies.find((entry) => entry.name === cookieSettings(config).transaction);
    const query = new URLSearchParams({ code: 'mock-code', state: url.searchParams.get('state'), iss: config.oidcIssuer });
    return { response, url, query, headers: { cookie: `${cookie.name}=${cookie.value}` } };
  }
  return { sessions, transactions, calls, state, db, options, auth, records, installSession, login };
}
const status = (expected) => (error) => error.status === expected;

test('configuration requires every value and validates base64 key without exposing values', () => {
  for (const name of Object.keys(env)) {
    if (name.startsWith('#')) continue;
    assert.throws(() => loadConfig({ ...env, [name]: '' }), (error) => error.message.includes(name));
  }
  assert.throws(() => loadConfig({ ...env, SESSION_ENCRYPTION_KEY: randomId() }));
  assert.throws(() => loadConfig({ ...env, PORT: '1e3' }));
  assert.throws(() => loadConfig({ ...env, FRONTEND_URL: 'http://10.1.1.1' }));
});

test('production guards HTTPS and local/private IPs, but permits wildcard bind host', () => {
  const production = parseEnv(readFileSync(new URL('../.env.production.example', import.meta.url), 'utf8'));
  assert.throws(() => loadConfig(production), (error) => error.message.includes('OIDC_ISSUER'));
  assert.equal(loadConfig({ ...production, OIDC_ISSUER: `${production.FRONTEND_URL}/oidc`,
    OIDC_CLIENT_SECRET: randomId(), SESSION_ENCRYPTION_KEY: env.SESSION_ENCRYPTION_KEY }).host, production.HOST);
  for (const url of ['http://public.example.org', 'https://localhost', 'https://127.0.0.1', 'https://10.0.0.1',
    'https://172.16.0.1', 'https://192.168.1.2', 'https://169.254.1.1', 'https://[::1]', 'https://[fc00::1]',
    'https://[::ffff:192.168.1.1]', 'https://oidc.local', 'https://oidc.internal']) {
    assert.throws(() => validateServiceUrl(url, true, 'test URL'));
  }
});

test('discovery validates exact issuer and refuses discovered non-loopback development endpoints', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => json(metadata);
    const client = await discoverOidc(config);
    assert.equal(client.serverMetadata().issuer, config.oidcIssuer);
    globalThis.fetch = async () => json({ ...metadata, issuer: `${config.oidcIssuer}/wrong` });
    await assert.rejects(() => discoverOidc(config));
    globalThis.fetch = async () => json({ ...metadata, token_endpoint: 'http://10.0.0.1/token' });
    await assert.rejects(() => discoverOidc(config));
  } finally { globalThis.fetch = originalFetch; }
});

test('AES-GCM encryption authenticates tokens and their session/type context', () => {
  const encrypted = encryptToken('test credential', config.sessionEncryptionKey, 'session:access');
  assert.equal(decryptToken(encrypted, config.sessionEncryptionKey, 'session:access'), 'test credential');
  assert.ok(!encrypted.includes('test credential'));
  assert.throws(() => decryptToken(encrypted, config.sessionEncryptionKey, 'session:id'));
  assert.throws(() => decryptToken(encrypted, randomBytes(32), 'session:access'));
});

test('login is relative-only and stores hashed transaction ID with S256, nonce, state, and ten-minute cookie', async () => {
  const f = fixture();
  for (const query of ['returnTo=https://evil.invalid', 'returnTo=//evil.invalid', 'returnTo=/&returnTo=/', 'unknown=1']) {
    await assert.rejects(() => invoke(f.auth, 'GET', '/login', request(`/api/v1/auth/login?${query}`)), status(400));
  }
  const { response, url } = await f.login();
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'openid profile attendance');
  assert.ok(url.searchParams.get('state')); assert.ok(url.searchParams.get('nonce'));
  const cookie = response.cookies[0];
  assert.equal(cookie.options.maxAge, 600000);
  assert.ok(f.transactions.has(hashId(cookie.value))); assert.ok(!f.transactions.has(cookie.value));
});

test('callback verifies signature/nonce, rotates browser session, encrypts tokens, and cannot replay', async () => {
  const f = fixture(); const login = await f.login();
  const callback = `/api/v1/auth/callback?${login.query}`;
  const result = await invoke(f.auth, 'GET', '/callback', request(callback, login.headers));
  assert.equal(result.location, `${config.frontendUrl}/`);
  const cookie = result.cookies.find((entry) => entry.name === cookieSettings(config).session);
  assert.equal(cookie.options.maxAge, undefined); assert.equal(cookie.options.expires, undefined);
  const session = f.sessions.get(hashId(cookie.value));
  assert.ok(session); assert.ok(!session.encryptedAccessToken.includes('mock-access-token'));
  assert.equal(Object.hasOwn(session, 'refreshToken'), false);
  assert.ok(session.expiresAt <= new Date(Date.now() + 300000));
  await assert.rejects(() => invoke(f.auth, 'GET', '/callback', request(callback, login.headers)), status(401));
  assert.equal(f.calls.tokens, 1);
});

test('callback rejects missing/incorrect issuer and wrong state before token redemption', async () => {
  for (const mutation of ['missing-issuer', 'wrong-issuer', 'wrong-state', 'duplicate']) {
    const f = fixture(); const login = await f.login();
    if (mutation === 'missing-issuer') login.query.delete('iss');
    if (mutation === 'wrong-issuer') login.query.set('iss', `${config.oidcIssuer}/wrong`);
    if (mutation === 'wrong-state') login.query.set('state', randomId());
    if (mutation === 'duplicate') login.query.append('code', 'duplicate-code');
    await assert.rejects(() => invoke(f.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${login.query}`, login.headers)));
    assert.equal(f.calls.tokens, 0); assert.equal(f.transactions.size, 0); assert.equal(f.sessions.size, 0);
  }
});

test('callback refuses tampered signatures and wrong nonce', async () => {
  for (const option of ['invalidSignature', 'invalidNonce']) {
    const f = fixture(); f.state[option] = true; const login = await f.login();
    await assert.rejects(() => invoke(f.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${login.query}`, login.headers)), status(401));
    assert.equal(f.sessions.size, 0);
  }
});

test('a wrong PKCE verifier cannot establish a session', async () => {
  const f = fixture(); const login = await f.login();
  [...f.transactions.values()][0].codeVerifier = oidc.randomPKCECodeVerifier();
  await assert.rejects(() => invoke(f.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${login.query}`, login.headers)), status(401));
  assert.equal(f.sessions.size, 0); assert.equal(f.transactions.size, 0);
});

test('concurrent callbacks perform one atomic transaction consumption and token redemption', async () => {
  const f = fixture(); const login = await f.login();
  const results = await Promise.allSettled([1, 2].map(() => invoke(f.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${login.query}`, login.headers))));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.calls.tokens, 1);
});

test('expired transactions and zero token expiry cannot create sessions; optional RFC9207 remains compatible', async () => {
  const expired = fixture(); const expiredLogin = await expired.login();
  [...expired.transactions.values()][0].expiresAt = new Date(Date.now() - 1);
  await assert.rejects(() => invoke(expired.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${expiredLogin.query}`, expiredLogin.headers)), status(401));
  assert.equal(expired.calls.tokens, 0);
  const zero = fixture(); zero.state.tokenExpiry = 0; const zeroLogin = await zero.login();
  await assert.rejects(() => invoke(zero.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${zeroLogin.query}`, zeroLogin.headers)), status(401));
  assert.equal(zero.sessions.size, 0);
  const optional = fixture({ authorization_response_iss_parameter_supported: false }); const optionalLogin = await optional.login();
  optionalLogin.query.delete('iss');
  await invoke(optional.auth, 'GET', '/callback', request(`/api/v1/auth/callback?${optionalLogin.query}`, optionalLogin.headers));
  assert.equal(optional.sessions.size, 1);
});

test('missing and duplicate session cookies fail authentication without provider calls', async () => {
  const f = fixture();
  await assert.rejects(() => authenticateHuman(f.options)(request('/records'), new MockResponse(), () => {}), status(401));
  const headers = f.installSession(); headers.cookie = `${headers.cookie}; ${headers.cookie}`;
  await assert.rejects(() => authenticateHuman(f.options)(request('/records', headers), new MockResponse(), () => {}), status(401));
  assert.equal(f.calls.userinfo, 0);
});

test('each protected request rechecks UserInfo; session contract is exact', async () => {
  const f = fixture(); const headers = f.installSession();
  const result = await invoke(f.auth, 'GET', '/session', request('/api/v1/auth/session', headers));
  assert.deepEqual(result.body, { ok: true, user: { id: 'admin-subject', name: 'مدير', role: 'ADMIN', permissions: ['attendance.read', 'attendance.export'] } });
  await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  assert.equal(f.calls.userinfo, 2);
});

test('refused/expired/mismatched tokens remove sessions, while provider/network errors preserve them', async () => {
  for (const refusal of [401, 403, 429, 500, 503, 'network']) {
    const f = fixture(); const headers = f.installSession(); f.state.refusal = refusal;
    const unauthorized = refusal === 401 || refusal === 403;
    await assert.rejects(() => invoke(f.auth, 'GET', '/session', request('/api/v1/auth/session', headers)), status(unauthorized ? 401 : 503));
    assert.equal(f.sessions.size, unauthorized ? 0 : 1);
  }
  const mismatch = fixture(); const headers = mismatch.installSession(); mismatch.state.user.sub = 'wrong-subject';
  await assert.rejects(() => invoke(mismatch.auth, 'GET', '/session', request('/api/v1/auth/session', headers)), status(401));
  assert.equal(mismatch.sessions.size, 0);
  const expired = fixture(); const expiredHeaders = expired.installSession();
  [...expired.sessions.values()][0].expiresAt = new Date(Date.now() - 1);
  await assert.rejects(() => invoke(expired.auth, 'GET', '/session', request('/api/v1/auth/session', expiredHeaders)), status(401));
  assert.equal(expired.sessions.size, 0); assert.equal(expired.calls.userinfo, 0);
});

test('ADMIN and own endpoint permission are both required', async () => {
  const f = fixture(); const headers = f.installSession();
  f.state.user.role = 'USER';
  await assert.rejects(() => invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers)), status(403));
  f.state.user.role = 'ADMIN'; f.state.user.permissions = ['attendance.read'];
  await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  await assert.rejects(() => invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-01-01', headers)), status(403));
  f.state.user.permissions = ['attendance.export'];
  await assert.rejects(() => invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers)), status(403));
});

test('logout requires exact frontend Origin and returns provider end-session redirect after local deletion', async () => {
  const f = fixture(); const headers = f.installSession();
  for (const origin of [undefined, 'https://evil.invalid']) {
    await assert.rejects(() => invoke(f.auth, 'POST', '/logout', request('/api/v1/auth/logout', { ...headers, origin }, 'POST')), status(403));
  }
  const result = await invoke(f.auth, 'POST', '/logout', request('/api/v1/auth/logout', { ...headers, origin: config.frontendUrl }, 'POST'));
  assert.equal(result.body.ok, true);
  assert.equal(new URL(result.body.logoutUrl).searchParams.get('post_logout_redirect_uri'), `${config.frontendUrl}/?loggedOut=1`);
  assert.equal(f.sessions.size, 0); assert.ok(result.cleared.some((cookie) => cookie.name === cookieSettings(config).session));
});

test('local logout works without a provider, for revoked accounts, and for missing sessions', async () => {
  for (const refusal of ['network', 401]) {
    const f = fixture(); const headers = f.installSession(); f.state.refusal = refusal;
    const result = await invoke(f.auth, 'POST', '/logout', request('/api/v1/auth/logout', { ...headers, origin: config.frontendUrl }, 'POST'));
    assert.equal(result.body.ok, true); assert.equal(f.sessions.size, 0); assert.equal(f.calls.userinfo, 0);
  }
  const f = fixture();
  const result = await invoke(f.auth, 'POST', '/logout', request('/api/v1/auth/logout', { origin: config.frontendUrl }, 'POST'));
  assert.equal(result.body.logoutUrl, `${config.frontendUrl}/?loggedOut=1`);
});

test('cookies, exact credentialed CORS/preflight, no-store, and security headers', () => {
  const production = cookieSettings({ ...config, nodeEnv: 'production' });
  assert.equal(production.session, '__Host-attendance-session'); assert.equal(production.transaction, '__Host-attendance-transaction');
  assert.deepEqual(production.options, { secure: true, httpOnly: true, sameSite: 'lax', path: '/' });
  assert.equal(cookieSettings(config).options.secure, false);
  const boundary = humanBoundary(config, ['GET', 'POST']); const res = new MockResponse();
  boundary(request('/api/v1/auth/session', { origin: config.frontendUrl }), res, () => {});
  assert.equal(res.headers['access-control-allow-origin'], config.frontendUrl);
  assert.equal(res.headers['access-control-allow-credentials'], 'true'); assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.throws(() => boundary(request('/', { origin: 'https://evil.invalid' }), new MockResponse(), () => {}), status(403));
  const preflight = new MockResponse();
  boundary(request('/', { origin: config.frontendUrl, 'access-control-request-method': 'POST', 'access-control-request-headers': 'Content-Type' }, 'OPTIONS'), preflight, () => {});
  assert.equal(preflight.statusCode, 204);
});

test('queries reject duplicates, unknown parameters, non-integer limits, and rollover dates', () => {
  assert.equal(parseLimit(null), 50); assert.equal(parseLimit('500'), 500);
  for (const value of ['0', '501', '1.5', '1e2', '-1', '', '050']) assert.throws(() => parseLimit(value), status(400));
  for (const query of ['?limit=1&limit=2', '?other=1', '?limit[]=1']) assert.throws(() => strictQuery(`/records${query}`, ['limit']), status(400));
  assert.equal(parseFrom('2024-02-29'), '2024-02-29');
  for (const value of [null, '2023-02-29', '2024-02-30', '2024-13-01', '0000-01-01', '2024-1-01']) assert.throws(() => parseFrom(value), status(400));
});

test('CSV neutralizes formulas after whitespace and escapes quotes, commas, CR, and LF', () => {
  for (const value of ['=1+1', '+1', '-1', '@SUM(A1)', '\tformula', '\rformula', '   =1', ' \t=1', '\n =1']) {
    assert.ok(csvCell(value).replace(/^"/, '').startsWith("'"));
  }
  assert.equal(csvCell('a,"b"\r\nc'), '"a,""b""\r\nc"'); assert.equal(csvCell('موظف'), 'موظف');
});

function stored(index, date = '2024-02-29T08:00:00') {
  return { recordKey: String(index).padStart(64, '0'), employeeId: '=FORMULA', branchId: 'branch', deviceId: 'device',
    occurredAtUtc: new Date(`${date}Z`), occurredAtLocal: date, timeZone: 'UTC', status: 0, punch: 1,
    receivedAtUtc: new Date('2024-03-01T00:00:00Z'), device: { branch: { name: 'الفرع' } } };
}

test('records produce exact DTO and global latest local date with stable UTC/key ordering', async () => {
  const f = fixture(); const headers = f.installSession();
  f.db.attendanceRecord.findMany = async (query) => { assert.equal(query.take, 50); assert.deepEqual(query.orderBy, [{ occurredAtUtc: 'desc' }, { recordKey: 'desc' }]); return [stored(1)]; };
  f.db.attendanceRecord.aggregate = async () => ({ _max: { occurredAtLocal: '2024-03-02T00:00:00' } });
  const res = await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  assert.equal(res.body.latestDate, '2024-03-02');
  assert.deepEqual(Object.keys(res.body.records[0]).sort(), ['recordKey', 'employeeId', 'branchId', 'branchName', 'deviceId', 'occurredAtLocal', 'timeZone', 'status', 'punch', 'receivedAtUtc'].sort());
});

test('CSV sends no headers for no records; streams 1000-row keyset batches and handles backpressure/disconnect', async () => {
  const empty = fixture(); const headers = empty.installSession(); const noRecords = new MockResponse();
  await assert.rejects(() => invoke(empty.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-02-29', headers), noRecords), (error) => error.status === 404 && error.code === 'NO_RECORDS');
  assert.equal(noRecords.headers['content-type'], undefined);
  const f = fixture(); const sessionHeaders = f.installSession(); let batches = 0;
  f.db.attendanceRecord.findMany = async (query) => {
    assert.equal(query.take, 1000); batches++;
    if (batches === 1) { assert.equal(query.where.occurredAtLocal.gte, '2024-02-29'); return Array.from({ length: 1000 }, (_, index) => stored(2000 - index)); }
    assert.equal(query.where.AND[1].OR[1].recordKey.lt, stored(1001).recordKey);
    return [stored(1000)];
  };
  const response = new MockResponse(); response.backpressure = true;
  await invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-02-29', sessionHeaders), response);
  assert.equal(batches, 2); assert.equal(response.writableEnded, true);
  const csv = response.chunks.join(''); assert.ok(csv.startsWith('\uFEFF')); assert.ok(csv.includes("'=FORMULA"));
  assert.equal(csv.split('\r\n').length, 1003); assert.equal(response.listenerCount('drain'), 0);
  batches = 0; const disconnected = new MockResponse(); disconnected.disconnectOnWrite = true;
  await invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-02-29', sessionHeaders), disconnected);
  assert.equal(batches, 1); assert.equal(disconnected.listenerCount('drain'), 0);
});

test('additive SQLite migration creates session tables and global indexes without losing attendance data (memory only)', () => {
  const db = new Database(':memory:');
  try {
    db.exec(readFileSync(new URL('../prisma/migrations/202611080001_init/migration.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO Branch (id, name, apiTokenHash) VALUES ('existing', 'existing branch', 'existing-hash')");
    db.exec(readFileSync(new URL('../prisma/migrations/202611080002_oidc_sessions_records/migration.sql', import.meta.url), 'utf8'));
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM Branch').get().count, 1);
    for (const table of ['Session', 'AuthTransaction']) assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
    for (const index of ['AttendanceRecord_occurredAtUtc_recordKey_idx', 'AttendanceRecord_occurredAtLocal_idx']) assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(index));
  } finally { db.close(); }
});
