import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import Database from 'better-sqlite3';
import { loadConfig, validateServiceUrl } from '../dist/src/config.js';
import { humanBoundary } from '../dist/src/human-boundary.js';
import { createAuthRouter } from '../dist/src/routes/auth.routes.js';
import { createRecordsRouter, csvCell, parseFilters, parseFrom, parseLimit, strictQuery } from '../dist/src/routes/records.routes.js';
import { createBranchesRouter } from '../dist/src/routes/branches.routes.js';
import { createAdminsRouter } from '../dist/src/routes/admins.routes.js';
import { createEmployeesRouter } from '../dist/src/routes/employees.routes.js';
import { adminView, authenticateAdmin, createAdminSession, hashId, randomId } from '../dist/src/services/admin-auth.service.js';
import { hashPassword, verifyPassword } from '../dist/src/services/password.service.js';

// No listeners, external requests, persistent databases, or production secrets are used by these tests.
const env = parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'));
const config = loadConfig(env);

class MockResponse extends EventEmitter {
  locals = {};
  headers = {};
  statusCode = 200;
  chunks = [];
  destroyed = false;
  writableEnded = false;
  backpressure = false;
  status(value) { this.statusCode = value; return this; }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  vary(name) { this.headers.vary = [this.headers.vary, name].filter(Boolean).join(', '); }
  json(value) { this.body = value; return this; }
  write(value) {
    this.chunks.push(value);
    if (this.disconnectOnWrite) { this.destroyed = true; queueMicrotask(() => this.emit('close')); return false; }
    if (this.backpressure) { queueMicrotask(() => this.emit('drain')); return false; }
    return true;
  }
  end() { this.writableEnded = true; }
}
function request(originalUrl, headers = {}, method = 'GET', body = undefined) {
  const req = { originalUrl, url: originalUrl, headers, method, get: (name) => headers[name.toLowerCase()] };
  if (body !== undefined) { req.body = body; req._body = true; }
  return req;
}
async function invoke(router, method, path, req, res = new MockResponse(), params = {}) {
  const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method.toLowerCase()]);
  assert.ok(route, `route ${method} ${path} exists`);
  req.params = params;
  for (const layer of route.route.stack) {
    let next = false;
    await layer.handle(req, res, (error) => { if (error) throw error; next = true; });
    if (!next) break;
  }
  return res;
}
const status = (expected) => (error) => error.status === expected;

function fixture() {
  const admins = new Map();
  const sessions = new Map();
  const branches = new Map();
  const devices = new Map();
  const employees = new Map();
  const attendance = [];
  const daily = [];
  const statistics = new Map();
  const deviceKey = (branchId, id) => `${branchId}/${id}`;
  const calls = { queries: [] };
  const db = {
    admin: {
      async findUnique({ where }) {
        for (const admin of admins.values()) {
          if (where.id !== undefined && admin.id === where.id) return admin;
          if (where.phone !== undefined && admin.phone === where.phone) return admin;
          if (where.email !== undefined && admin.email === where.email) return admin;
        }
        return null;
      },
      async findMany({ orderBy } = {}) {
        const rows = [...admins.values()].sort((a, b) => a.createdAt - b.createdAt);
        if (orderBy?.createdAt === 'desc') rows.reverse();
        return rows;
      },
      async create({ data }) {
        const existing = [...admins.values()];
        if (existing.some((admin) => admin.phone === data.phone)
          || (data.email && existing.some((admin) => admin.email === data.email))) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const admin = {
          ...data, email: data.email ?? null, gender: data.gender ?? null, branchId: data.branchId ?? null,
          status: data.status ?? 'ACTIVE', createdAt: new Date(), updatedAt: new Date(),
        };
        admins.set(admin.id, admin);
        return admin;
      },
      async count({ where = {} }) {
        return [...admins.values()].filter((admin) =>
          (where.status === undefined || admin.status === where.status)
          && (where.branchId === undefined || admin.branchId === where.branchId)).length;
      },
      async delete({ where }) {
        const admin = admins.get(where.id);
        if (!admin) throw Object.assign(new Error('missing'), { code: 'P2025' });
        admins.delete(where.id);
        for (const [key, session] of sessions) {
          if (session.adminId === admin.id) sessions.delete(key);
        }
        return admin;
      },
    },
    adminSession: {
      async findUnique({ where }) {
        const session = sessions.get(where.idHash);
        if (!session) return null;
        return { ...session, admin: admins.get(session.adminId) };
      },
      async create({ data }) { sessions.set(data.idHash, data); return data; },
      async deleteMany({ where }) {
        let count = 0;
        for (const [key, value] of sessions) {
          if (where.idHash && where.idHash !== key) continue;
          if (where.expiresAt?.lte && !(value.expiresAt <= where.expiresAt.lte)) continue;
          sessions.delete(key); count++;
        }
        return { count };
      },
    },
    branch: {
      async findMany({ orderBy, where } = {}) {
        const rows = [...branches.values()]
          .filter((branch) => !where?.id?.in || where.id.in.includes(branch.id))
          .sort((a, b) => a.id.localeCompare(b.id));
        if (orderBy?.id === 'desc') rows.reverse();
        return rows.map((branch) => ({
          id: branch.id,
          name: branch.name,
          device: [...devices.values()].find((device) => device.branchId === branch.id)
            ? { id: [...devices.values()].find((device) => device.branchId === branch.id).id }
            : null,
        }));
      },
      async findUnique({ where, select }) {
        const branch = branches.get(where.id);
        if (!branch) return null;
        if (select?.device) {
          const device = [...devices.values()].find((item) => item.branchId === branch.id);
          return { id: branch.id, device: device ? { id: device.id } : null };
        }
        if (select?.devices) {
          const take = select.devices.take ?? Infinity;
          return {
            id: branch.id,
            devices: [...devices.values()]
              .filter((device) => device.branchId === branch.id)
              .slice(0, take)
              .map((device) => ({ id: device.id })),
          };
        }
        return branch;
      },
      async create({ data }) {
        if (branches.has(data.id)
          || [...branches.values()].some((branch) => branch.apiTokenHash === data.apiTokenHash)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const branch = { id: data.id, name: data.name, apiTokenHash: data.apiTokenHash };
        branches.set(data.id, branch);
        return { id: branch.id, name: branch.name };
      },
      async delete({ where }) {
        const branch = branches.get(where.id);
        if (!branch) throw Object.assign(new Error('missing'), { code: 'P2025' });
        branches.delete(where.id);
        return branch;
      },
    },
    device: {
      async findMany({ where }) {
        return [...devices.values()]
          .filter((device) => device.branchId === where.branchId)
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((device) => ({
            id: device.id,
            model: device.model,
            ipAddress: device.ipAddress,
            isActive: device.isActive,
            createdAt: device.createdAt,
            _count: {
              attendanceRecords: attendance.filter((record) =>
                record.branchId === device.branchId && record.deviceId === device.id).length,
            },
          }));
      },
      async findUnique({ where, select }) {
        const key = where.branchId_id ?? where;
        const device = where.branchId_id
          ? devices.get(deviceKey(key.branchId, key.id))
          : [...devices.values()].find((item) => item.branchId === key.branchId);
        if (!device) return null;
        if (select?.attendanceRecords) {
          const take = select.attendanceRecords.take ?? Infinity;
          return {
            id: device.id,
            attendanceRecords: attendance
              .filter((record) => record.branchId === device.branchId && record.deviceId === device.id)
              .slice(0, take)
              .map((record) => ({ recordKey: record.recordKey })),
          };
        }
        return device;
      },
      async create({ data }) {
        if (devices.has(deviceKey(data.branchId, data.id))) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const device = {
          ...data, isActive: true, createdAt: new Date('2026-01-01T00:00:00Z'),
        };
        devices.set(deviceKey(data.branchId, data.id), device);
        return device;
      },
      async delete({ where }) {
        const key = where.branchId_id;
        if (attendance.some((record) => record.branchId === key.branchId && record.deviceId === key.id)) {
          throw Object.assign(new Error('foreign key'), { code: 'P2003' });
        }
        const mapKey = deviceKey(key.branchId, key.id);
        const device = devices.get(mapKey);
        if (!device) throw Object.assign(new Error('missing'), { code: 'P2025' });
        devices.delete(mapKey);
        return device;
      },
    },
    employee: {
      async findMany({ where } = {}) {
        let rows = [...employees.values()];
        if (where?.id?.in) rows = rows.filter((employee) => where.id.in.includes(employee.id));
        return rows.sort((a, b) => a.createdAt - b.createdAt).map((employee) => ({
          id: employee.id, name: employee.name, createdAt: employee.createdAt, updatedAt: employee.updatedAt,
        }));
      },
      async findUnique({ where }) { return employees.get(where.id) ?? null; },
      async create({ data }) {
        if (employees.has(data.id)) throw Object.assign(new Error('unique'), { code: 'P2002' });
        const employee = { ...data, createdAt: new Date(), updatedAt: new Date() };
        employees.set(employee.id, employee);
        return employee;
      },
      async update({ where, data }) {
        const employee = employees.get(where.id);
        if (!employee) throw Object.assign(new Error('missing'), { code: 'P2025' });
        Object.assign(employee, data, { updatedAt: new Date() });
        return employee;
      },
      async delete({ where }) {
        const employee = employees.get(where.id);
        if (!employee) throw Object.assign(new Error('missing'), { code: 'P2025' });
        employees.delete(where.id);
        return employee;
      },
    },
    attendanceRecord: {
      async findMany(query) { calls.queries.push(query); return []; },
      async aggregate() { return { _max: { occurredAtLocal: null } }; },
      async groupBy({ by = [] } = {}) {
        if (by.includes('employeeId')) {
          const stats = new Map();
          for (const record of attendance) {
            if (typeof record.employeeId !== 'string') continue;
            const stat = stats.get(record.employeeId) ?? {
              employeeId: record.employeeId, _count: { _all: 0 }, _max: { occurredAtLocal: null },
            };
            stat._count._all += 1;
            if (typeof record.occurredAtLocal === 'string'
              && (stat._max.occurredAtLocal === null || record.occurredAtLocal > stat._max.occurredAtLocal)) {
              stat._max.occurredAtLocal = record.occurredAtLocal;
            }
            stats.set(record.employeeId, stat);
          }
          return [...stats.values()];
        }
        const counts = new Map();
        for (const record of attendance) {
          counts.set(record.branchId, (counts.get(record.branchId) ?? 0) + 1);
        }
        return [...counts].map(([branchId, count]) => ({ branchId, _count: { _all: count } }));
      },
    },
    dailyAttendance: {
      async findMany(query) { calls.queries.push(query); return daily; },
      async aggregate() { return { _max: { attendanceDate: null } }; },
    },
    branchAttendanceStatistics: {
      async create({ data }) {
        const row = { branchId: data.branchId, lateEmployeeThisMonth: 0, lateEmployeeLastMonth: 0,
          onTimeEmployeeThisMonth: 0, absentEmployeeThisMonth: 0,
          incompleteShiftEmployeeThisMonth: 0, overtimeMinutesThisMonth: 0,
          periodYear: data.periodYear, periodMonth: data.periodMonth };
        statistics.set(data.branchId, row); return row;
      },
      async upsert({ where, create }) {
        const row = statistics.get(where.branchId) ?? { branchId: create.branchId, lateEmployeeThisMonth: 0,
          lateEmployeeLastMonth: 0, onTimeEmployeeThisMonth: 0, absentEmployeeThisMonth: 0,
          incompleteShiftEmployeeThisMonth: 0, overtimeMinutesThisMonth: 0,
          periodYear: create.periodYear, periodMonth: create.periodMonth };
        statistics.set(where.branchId, row); return row;
      },
    },
    async $transaction(callback) { return callback(db); },
  };
  const auth = createAuthRouter({ db });
  const records = createRecordsRouter({ db });
  const branchesRouter = createBranchesRouter({ db });
  const adminsRouter = createAdminsRouter({ db });
  const employeesRouter = createEmployeesRouter({ db });
  async function addAdmin(overrides = {}) {
    const admin = {
      id: randomUUID(), name: 'مدير', phone: '01012345678', email: null, gender: null,
      status: 'ACTIVE', branchId: null, createdAt: new Date(), updatedAt: new Date(),
      passwordHash: await hashPassword('password123'), ...overrides,
    };
    admins.set(admin.id, admin);
    return admin;
  }
  async function authHeaders(admin) {
    const { token } = await createAdminSession(db, admin.id);
    return { authorization: `Bearer ${token}` };
  }
  const login = (body) => invoke(auth, 'POST', '/login', request('/api/v1/auth/login', { 'content-type': 'application/json' }, 'POST', body));
  return {
    admins, sessions, calls, db, auth, records, addAdmin, authHeaders, login,
    branchesRouter, branchRows: branches, deviceRows: devices, attendance, daily, statistics, adminsRouter,
    employeesRouter, employeeRows: employees,
  };
}

test('configuration requires every value and validates ports and development URLs', () => {
  for (const name of Object.keys(env)) {
    if (name.startsWith('#')) continue;
    assert.throws(() => loadConfig({ ...env, [name]: '' }), (error) => error.message.includes(name));
  }
  assert.throws(() => loadConfig({ ...env, PORT: '1e3' }));
  assert.throws(() => loadConfig({ ...env, FRONTEND_URL: 'http://10.1.1.1' }));
  assert.throws(() => loadConfig({ ...env, FRONTEND_URL: env.API_BASE_URL }));
});

test('production guards HTTPS and local/private IPs, but permits wildcard bind host', () => {
  const production = parseEnv(readFileSync(new URL('../.env.production.example', import.meta.url), 'utf8'));
  assert.throws(() => loadConfig(production), (error) => error.message.includes('FRONTEND_URL'));
  assert.equal(loadConfig({ ...production, FRONTEND_URL: 'https://attendance.example.com',
    API_BASE_URL: 'https://api.attendance.example.com' }).host, production.HOST);
  for (const url of ['http://public.example.org', 'https://localhost', 'https://127.0.0.1', 'https://10.0.0.1',
    'https://172.16.0.1', 'https://192.168.1.2', 'https://169.254.1.1', 'https://[::1]', 'https://[fc00::1]',
    'https://[::ffff:192.168.1.1]', 'https://oidc.local', 'https://oidc.internal']) {
    assert.throws(() => validateServiceUrl(url, true, 'test URL'));
  }
});

test('scrypt hashing round-trips, rejects wrong passwords and malformed stored values, and hides plaintext', async () => {
  const stored = await hashPassword('password123');
  assert.ok(stored.startsWith('scrypt$'));
  assert.ok(!stored.includes('password123'));
  assert.equal(await verifyPassword('password123', stored), true);
  assert.equal(await verifyPassword('password124', stored), false);
  assert.equal(await verifyPassword('password123', 'not-a-hash'), false);
  assert.equal(await verifyPassword('password123', 'scrypt$abc$8$1$00$00'), false);
  assert.equal(await verifyPassword('password123', 'scrypt$16384$8$1$$'), false);
  const other = await hashPassword('password123');
  assert.notEqual(stored, other); // random salt
});

test('login issues a bearer token and admin view for valid active credentials', async () => {
  const f = fixture(); const admin = await f.addAdmin();
  const res = await f.login({ phone: admin.phone, password: 'password123' });
  assert.equal(res.body.ok, true);
  assert.match(res.body.accessToken, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(res.body.expiresAt);
  assert.deepEqual(res.body.admin, adminView(admin));
  assert.ok(!JSON.stringify(res.body).includes(admin.passwordHash));
  assert.ok(f.sessions.has(hashId(res.body.accessToken)));
});

test('login rejects bad credentials, unknown phone, inactive accounts, and invalid payloads', async () => {
  const f = fixture(); const admin = await f.addAdmin();
  await assert.rejects(() => f.login({ phone: admin.phone, password: 'wrong-password' }), status(401));
  await assert.rejects(() => f.login({ phone: '01099999999', password: 'password123' }), status(401));
  await assert.rejects(() => f.login({ phone: '123', password: 'password123' }), status(400));
  await assert.rejects(() => f.login({ phone: admin.phone }), status(400));
  await assert.rejects(() => f.login(null), status(400));
  assert.equal(f.sessions.size, 0);
  const disabled = await f.addAdmin({ phone: '01022222222', status: 'DISABLED' });
  await assert.rejects(() => f.login({ phone: disabled.phone, password: 'password123' }), status(401));
  assert.equal(f.sessions.size, 0);
});

test('authenticateAdmin requires a well-formed bearer token mapped to an active, unexpired session', async () => {
  const f = fixture(); const admin = await f.addAdmin();
  const middleware = authenticateAdmin(f.db);
  for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer short' }, { authorization: `Bearer ${randomId()}` }]) {
    await assert.rejects(() => middleware(request('/api/v1/auth/session', headers), new MockResponse(), () => {}), status(401));
  }
  const headers = await f.authHeaders(admin);
  const res = new MockResponse(); let proceeded = false;
  await middleware(request('/api/v1/auth/session', headers), res, () => { proceeded = true; });
  assert.ok(proceeded);
  assert.equal(res.locals.admin.id, admin.id);
});

test('expired sessions are removed and inactive accounts are refused on every request', async () => {
  const f = fixture(); const admin = await f.addAdmin();
  const headers = await f.authHeaders(admin);
  [...f.sessions.values()][0].expiresAt = new Date(Date.now() - 1);
  await assert.rejects(() => invoke(f.auth, 'GET', '/session', request('/api/v1/auth/session', headers)), status(401));
  assert.equal(f.sessions.size, 0);
  const disabled = await f.addAdmin({ phone: '01033333333' });
  const disabledHeaders = await f.authHeaders(disabled);
  disabled.status = 'LOCKED';
  await assert.rejects(() => invoke(f.auth, 'GET', '/session', request('/api/v1/auth/session', disabledHeaders)), status(401));
});

test('session returns the admin view and logout revokes the bearer token', async () => {
  const f = fixture(); const admin = await f.addAdmin();
  const headers = await f.authHeaders(admin);
  const session = await invoke(f.auth, 'GET', '/session', request('/api/v1/auth/session', headers));
  assert.deepEqual(session.body, { ok: true, admin: adminView(admin) });
  const logout = await invoke(f.auth, 'POST', '/logout', request('/api/v1/auth/logout', headers, 'POST'));
  assert.equal(logout.body.ok, true);
  assert.equal(f.sessions.size, 0);
  await assert.rejects(() => invoke(f.auth, 'GET', '/session', request('/api/v1/auth/session', headers)), status(401));
});

test('any active admin has full authority over records and export (no permission tiers)', async () => {
  const f = fixture(); const admin = await f.addAdmin();
  const headers = await f.authHeaders(admin);
  await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  await assert.rejects(() => invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-01-01', headers)),
    (error) => error.status === 404 && error.code === 'NO_RECORDS');
  await assert.rejects(() => invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records')), status(401));
});

test('security headers and credentialed CORS allow the Authorization header', () => {
  const boundary = humanBoundary(config, ['GET', 'POST']); const res = new MockResponse();
  boundary(request('/api/v1/auth/session', { origin: config.frontendUrl }), res, () => {});
  assert.equal(res.headers['access-control-allow-origin'], config.frontendUrl);
  assert.equal(res.headers['access-control-allow-credentials'], 'true');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.throws(() => boundary(request('/', { origin: 'https://evil.invalid' }), new MockResponse(), () => {}), status(403));
  const preflight = new MockResponse();
  boundary(request('/', { origin: config.frontendUrl, 'access-control-request-method': 'POST', 'access-control-request-headers': 'Content-Type, Authorization' }, 'OPTIONS'), preflight, () => {});
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-headers'], 'Accept, Content-Type, Authorization');
  const badPreflight = new MockResponse();
  assert.throws(() => boundary(request('/', { origin: config.frontendUrl, 'access-control-request-method': 'POST', 'access-control-request-headers': 'X-evil' }, 'OPTIONS'), badPreflight, () => {}), status(403));
});

test('branch administration requires an admin session', async () => {
  const f = fixture();
  const branchRequest = () => request('/api/v1/attendance/branches');
  await assert.rejects(() => invoke(f.branchesRouter, 'GET', '/branches', branchRequest()), status(401));
  await assert.rejects(() => invoke(f.branchesRouter, 'POST', '/branches',
    request('/api/v1/attendance/branches', {}, 'POST', { id: 'branch-local', name: 'Local' })), status(401));
  await assert.rejects(() => invoke(f.branchesRouter, 'DELETE', '/branches/:branchId',
    request('/api/v1/attendance/branches/branch-local', {}, 'DELETE'), undefined, { branchId: 'branch-local' }), status(401));
});

test('branch creation returns a one-time token, lists counts, and deletes empty branches', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const created = await invoke(f.branchesRouter, 'POST', '/branches',
    request('/api/v1/attendance/branches', { ...headers, 'content-type': 'application/json' }, 'POST',
      { id: 'branch-local', name: 'الفرع الرئيسي' }));
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.body.branch, { id: 'branch-local', name: 'الفرع الرئيسي', deviceCount: 0, recordCount: 0 });
  assert.match(created.body.apiToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.branchRows.get('branch-local').apiTokenHash, hashId(created.body.apiToken));

  const list = await invoke(f.branchesRouter, 'GET', '/branches', request('/api/v1/attendance/branches', headers));
  assert.deepEqual(list.body, {
    ok: true,
    branches: [{ id: 'branch-local', name: 'الفرع الرئيسي', deviceCount: 0, recordCount: 0 }],
  });

  const deleted = await invoke(f.branchesRouter, 'DELETE', '/branches/:branchId',
    request('/api/v1/attendance/branches/branch-local', headers, 'DELETE'), undefined, { branchId: 'branch-local' });
  assert.deepEqual(deleted.body, { ok: true });
  assert.equal(f.branchRows.size, 0);
});

test('branch creation validates input and accepts a supplied token without echoing it', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const post = (body) => invoke(f.branchesRouter, 'POST', '/branches',
    request('/api/v1/attendance/branches', { ...headers, 'content-type': 'application/json' }, 'POST', body));
  const token = '5O4nbHXD71-s-IP8-H3oDwAOS24wDJMIpmBWXFJ-zZY';
  const created = await post({ id: 'branch-local', name: 'Local', apiToken: token });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.apiToken, undefined);
  assert.equal(f.branchRows.get('branch-local').apiTokenHash, hashId(token));

  await assert.rejects(() => post({ id: 'branch-local', name: 'Other' }),
    (error) => error.status === 409 && error.code === 'BRANCH_EXISTS');
  await assert.rejects(() => post({ id: 'b4', name: 'Other', apiToken: token }),
    (error) => error.status === 409 && error.code === 'API_TOKEN_IN_USE');
  for (const body of [
    { id: 'bad id', name: 'X' }, { id: 'b5', name: '' }, { id: 'b6', name: 'X', extra: 1 },
    { id: 'b7', name: 'X', apiToken: 'short' },
  ]) {
    await assert.rejects(() => post(body), (error) => error.status === 400 && error.code === 'INVALID_PAYLOAD');
  }
});

test('device administration validates input and blocks deletion when history exists', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const jsonHeaders = { ...headers, 'content-type': 'application/json' };
  await invoke(f.branchesRouter, 'POST', '/branches',
    request('/api/v1/attendance/branches', jsonHeaders, 'POST', { id: 'branch-local', name: 'الفرع' }));
  const addDevice = (branchId, body) => invoke(f.branchesRouter, 'POST', '/branches/:branchId/devices',
    request(`/api/v1/attendance/branches/${branchId}/devices`, jsonHeaders, 'POST', body), undefined, { branchId });

  const created = await addDevice('branch-local', { id: 'K30-BRANCH-01', model: 'ZKTeco K30', ipAddress: '192.168.1.201' });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.body.device, {
    branchId: 'branch-local', id: 'K30-BRANCH-01', model: 'ZKTeco K30', ipAddress: '192.168.1.201',
    isActive: true, recordCount: 0, createdAt: '2026-01-01T00:00:00.000Z',
  });
  await assert.rejects(() => addDevice('branch-local', { id: 'K30-BRANCH-01', model: 'x', ipAddress: '192.168.1.2' }),
    (error) => error.status === 409 && error.code === 'BRANCH_HAS_DEVICE');
  await assert.rejects(() => addDevice('missing', { id: 'D1', model: 'x', ipAddress: '192.168.1.2' }),
    (error) => error.status === 404 && error.code === 'BRANCH_NOT_FOUND');
  await assert.rejects(() => addDevice('branch-local', { id: 'D2', model: 'x', ipAddress: '999.1.1.1' }),
    (error) => error.status === 400 && error.code === 'INVALID_PAYLOAD');

  const list = await invoke(f.branchesRouter, 'GET', '/branches/:branchId/devices',
    request('/api/v1/attendance/branches/branch-local/devices', headers), undefined, { branchId: 'branch-local' });
  assert.equal(list.body.devices.length, 1);
  assert.equal(list.body.devices[0].recordCount, 0);

  f.attendance.push({ branchId: 'branch-local', deviceId: 'K30-BRANCH-01', recordKey: 'key' });
  const deleteDevice = () => invoke(f.branchesRouter, 'DELETE', '/branches/:branchId/devices/:deviceId',
    request('/api/v1/attendance/branches/branch-local/devices/K30-BRANCH-01', headers, 'DELETE'),
    undefined, { branchId: 'branch-local', deviceId: 'K30-BRANCH-01' });
  const deleteBranch = () => invoke(f.branchesRouter, 'DELETE', '/branches/:branchId',
    request('/api/v1/attendance/branches/branch-local', headers, 'DELETE'), undefined, { branchId: 'branch-local' });

  await assert.rejects(deleteDevice, (error) => error.status === 409 && error.code === 'DEVICE_HAS_RECORDS');
  await assert.rejects(deleteBranch, (error) => error.status === 409 && error.code === 'BRANCH_HAS_DEVICES');

  f.attendance.length = 0;
  assert.deepEqual((await deleteDevice()).body, { ok: true });
  admin.branchId = 'branch-local';
  await assert.rejects(deleteBranch, (error) => error.status === 409 && error.code === 'BRANCH_IN_USE');
  admin.branchId = null;
  assert.deepEqual((await deleteBranch()).body, { ok: true });
  assert.equal(f.branchRows.size, 0);
});

test('queries reject duplicates, unknown parameters, non-integer limits, and rollover dates', () => {
  assert.equal(parseLimit(null), 50); assert.equal(parseLimit('500'), 500);
  for (const value of ['0', '501', '1.5', '1e2', '-1', '', '050']) assert.throws(() => parseLimit(value), status(400));
  for (const query of ['?limit=1&limit=2', '?other=1', '?limit[]=1']) assert.throws(() => strictQuery(`/records${query}`, ['limit']), status(400));
  assert.equal(parseFrom('2024-02-29'), '2024-02-29');
  for (const value of [null, '2023-02-29', '2024-02-30', '2024-13-01', '0000-01-01', '2024-1-01']) assert.throws(() => parseFrom(value), status(400));
});

test('record filters are optional and validate identifiers, free text, and dates independently', () => {
  const filters = (query) => parseFilters(new URLSearchParams(query));
  assert.deepEqual(filters(''), { from: null, branchId: null, employeeId: null });
  assert.deepEqual(filters('from=2024-02-29&branchId=BRANCH-01&employeeId=1024'),
    { from: '2024-02-29', branchId: 'BRANCH-01', employeeId: '1024' });
  assert.deepEqual(filters('branchId=a_b-9'), { from: null, branchId: 'a_b-9', employeeId: null });
  assert.deepEqual(filters('employeeId=موظف ١٠'), { from: null, branchId: null, employeeId: 'موظف ١٠' });
  for (const value of ['', '-lead', '_lead', 'a'.repeat(65), 'br anch', 'فرع', 'a/b', 'a.b']) {
    assert.throws(() => filters(`branchId=${encodeURIComponent(value)}`), status(400));
  }
  for (const value of ['', '   ', ' 1024', '1024 ', 'a'.repeat(129),
    `10${String.fromCharCode(0)}24`, `10${String.fromCharCode(9)}24`, `10${String.fromCharCode(127)}24`]) {
    assert.throws(() => filters(`employeeId=${encodeURIComponent(value)}`), status(400));
  }
  assert.throws(() => filters('from=2023-02-29'), status(400));
  assert.throws(() => filters('from=2024-02-29&branchId='), status(400));
});

test('CSV neutralizes formulas after whitespace and escapes quotes, commas, CR, and LF', () => {
  for (const value of ['=1+1', '+1', '-1', '@SUM(A1)', '\tformula', '\rformula', '   =1', ' \t=1', '\n =1']) {
    assert.ok(csvCell(value).replace(/^"/, '').startsWith("'"));
  }
  assert.equal(csvCell('a,"b"\r\nc'), '"a,""b""\r\nc"'); assert.equal(csvCell('موظف'), 'موظف');
});

function stored(index, date = '2024-02-29T08:00:00') {
  return { id: String(index).padStart(36, '0'), employeeId: '=FORMULA', employeeName: null,
    branchId: 'branch', attendanceDate: date.slice(0, 10), shiftNumber: 1,
    assignedShiftNumber: 1, department: null, onDuty: '08:00', offDuty: '16:00',
    clockIn: date, clockOut: `${date.slice(0, 10)}T16:00:00`, attTimeMinutes: 480,
    lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 0, attStatus: 'COMPLETE_SHIFT',
    branch: { name: 'الفرع' } };
}

test('records produce exact DTO and global latest local date with stable UTC/key ordering', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  f.db.dailyAttendance.findMany = async (query) => { assert.equal(query.take, 50); assert.deepEqual(query.orderBy, [{ attendanceDate: 'desc' }, { shiftNumber: 'desc' }, { id: 'desc' }]); return [stored(1)]; };
  f.db.dailyAttendance.aggregate = async () => ({ _max: { attendanceDate: '2024-03-02' } });
  const res = await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  assert.equal(res.body.latestDate, '2024-03-02');
  assert.deepEqual(Object.keys(res.body.records[0]).sort(), ['recordKey', 'employeeId', 'employeeName', 'branchId', 'branchName',
    'attendanceDate', 'shiftNumber', 'assignedShiftNumber', 'department', 'onDuty', 'offDuty', 'clockIn', 'clockOut',
    'attTimeMinutes', 'lateMinutes', 'earlyMinutes', 'overtimeMinutes', 'attStatus'].sort());
});

test('records apply each filter alone or combined to both rows and latestDate', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const seen = [];
  f.db.dailyAttendance.findMany = async (query) => { seen.push(query); return [stored(1)]; };
  f.db.dailyAttendance.aggregate = async (query) => { seen.push(query); return { _max: { attendanceDate: '2024-03-02' } }; };
  const get = (query) => invoke(f.records, 'GET', '/records', request(`/api/v1/attendance/records${query}`, headers));

  await get('?limit=25');
  assert.deepEqual(seen[0].where, {}); assert.equal(seen[0].take, 25); assert.deepEqual(seen[1].where, {});

  seen.length = 0;
  const combined = await get('?from=2024-02-29&branchId=BRANCH-01&employeeId=1024');
  const where = { attendanceDate: { gte: '2024-02-29' }, branchId: 'BRANCH-01', employeeId: '1024' };
  assert.deepEqual(seen[0].where, where); assert.deepEqual(seen[1].where, where);
  assert.equal(combined.body.latestDate, '2024-03-02');

  for (const [query, expected] of [
    ['?from=2024-02-29', { attendanceDate: { gte: '2024-02-29' } }],
    ['?branchId=BRANCH-02', { branchId: 'BRANCH-02' }],
    ['?employeeId=1024', { employeeId: '1024' }],
  ]) {
    seen.length = 0;
    await get(query);
    assert.deepEqual(seen[0].where, expected); assert.deepEqual(seen[1].where, expected);
  }

  f.db.dailyAttendance.findMany = async () => [];
  f.db.dailyAttendance.aggregate = async () => ({ _max: { attendanceDate: null } });
  assert.deepEqual((await get('?branchId=MISSING')).body, { ok: true, latestDate: null, records: [] });

  for (const query of ['?branch=1', '?branchId=a&branchId=b', '?employeeId=', '?from=2024-02-30']) {
    await assert.rejects(() => get(query), status(400));
  }
});

test('export treats from as optional, combines filters, and sanitizes the download filename', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const bom = String.fromCharCode(0xfeff);
  const seen = [];
  f.db.dailyAttendance.findMany = async (query) => { seen.push(query); return [stored(1)]; };
  const exportCsv = async (query, response = new MockResponse()) => {
    await invoke(f.records, 'GET', '/records/export', request(`/api/v1/attendance/records/export${query}`, headers), response);
    return response;
  };

  const all = await exportCsv('');
  assert.equal(seen[0].where.attendanceDate, undefined);
  assert.equal(seen[0].where.branchId, undefined);
  assert.equal(all.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(all.headers['content-disposition'], 'attachment; filename="attendance-all.csv"');
  const csv = all.chunks.join('');
  assert.ok(csv.startsWith(bom));
  assert.equal(csv.split('\r\n')[0], bom + ['Name', 'Date', 'Timetable', 'On duty', 'Off duty', 'Clock In', 'Clock Out',
    'Late', 'Early', 'Absent', 'Department', 'ATT_Time'].join(','));
  assert.equal(csv.split('\r\n').length, 3);
  assert.equal(all.writableEnded, true);

  seen.length = 0;
  const filtered = await exportCsv('?from=2024-02-29&branchId=BRANCH-01&employeeId=1024');
  assert.equal(seen[0].where.attendanceDate.gte, '2024-02-29');
  assert.equal(seen[0].where.branchId, 'BRANCH-01');
  assert.equal(seen[0].where.employeeId, '1024');
  assert.equal(filtered.headers['content-disposition'], 'attachment; filename="attendance-2024-02-29-BRANCH-01-1024.csv"');

  const arabic = await exportCsv(`?employeeId=${encodeURIComponent('موظف/1024')}`);
  assert.equal(arabic.headers['content-disposition'], 'attachment; filename="attendance-all-1024.csv"');
  const long = await exportCsv(`?employeeId=${'a'.repeat(128)}`);
  assert.equal(long.headers['content-disposition'], `attachment; filename="attendance-all-${'a'.repeat(64)}.csv"`);

  f.db.dailyAttendance.findMany = async () => [];
  await assert.rejects(() => exportCsv('?branchId=MISSING'), (error) => error.status === 404 && error.code === 'NO_RECORDS');
  await assert.rejects(() => exportCsv('?limit=10'), status(400));
});

test('CSV streams 1000-row keyset batches and handles backpressure/disconnect', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin); let batches = 0;
  f.db.dailyAttendance.findMany = async (query) => {
    assert.equal(query.take, 1000); batches++;
    if (batches === 1) {
      assert.equal(query.where.attendanceDate.gte, '2024-02-29');
      assert.equal(query.where.branchId, 'BRANCH-01'); assert.equal(query.where.employeeId, '1024');
      return Array.from({ length: 1000 }, (_, index) => ({ ...stored(2000 - index), employeeName: index === 0 ? '=FORMULA' : null }));
    }
    assert.equal(query.where.AND[0].branchId, 'BRANCH-01'); assert.equal(query.where.AND[0].employeeId, '1024');
    assert.equal(query.where.AND[1].OR[2].id.lt, stored(1001).id);
    return [stored(1000)];
  };
  const response = new MockResponse(); response.backpressure = true;
  await invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-02-29&branchId=BRANCH-01&employeeId=1024', headers), response);
  assert.equal(batches, 2); assert.equal(response.writableEnded, true);
  const csv = response.chunks.join(''); assert.ok(csv.startsWith(String.fromCharCode(0xfeff))); assert.ok(csv.includes("'=FORMULA"));
  assert.equal(csv.split('\r\n').length, 1003); assert.equal(response.listenerCount('drain'), 0);
  batches = 0; const disconnected = new MockResponse(); disconnected.disconnectOnWrite = true;
  await invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export?from=2024-02-29&branchId=BRANCH-01&employeeId=1024', headers), disconnected);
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
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get('AttendanceRecord_occurredAtLocal_idx'));
  } finally { db.close(); }
});

test('employee-name migration adds the name table and lookup index without touching attendance rows', () => {
  const db = new Database(':memory:');
  try {
    for (const migration of ['202611080001_init', '202611080002_oidc_sessions_records',
      '202611150001_admin_accounts', '202611150002_employee_names']) {
      db.exec(readFileSync(new URL(`../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8'));
    }
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='Employee'").get());
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='AttendanceRecord_employeeId_idx'").get());
    db.exec("INSERT INTO Employee (id, name, updatedAt) VALUES ('5667', 'أحمد محمد', CURRENT_TIMESTAMP)");
    assert.equal(db.prepare('SELECT name FROM Employee WHERE id = ?').get('5667').name, 'أحمد محمد');
  } finally { db.close(); }
});

test('attendance processing migration replaces raw status/time columns and creates shift/report/statistics tables', () => {
  const db = new Database(':memory:');
  try {
    for (const migration of ['202611080001_init', '202611080002_oidc_sessions_records', '202611150001_admin_accounts', '202611150002_employee_names']) {
      db.exec(readFileSync(new URL(`../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8'));
    }
    db.exec("INSERT INTO Branch (id, name, apiTokenHash) VALUES ('b1', 'Branch', 'hash')");
    db.exec("INSERT INTO Device (branchId, id, model, ipAddress) VALUES ('b1', 'd1', 'K30', '127.0.0.1')");
    db.exec("INSERT INTO Employee (id, name, updatedAt) VALUES ('e1', 'Employee', CURRENT_TIMESTAMP)");
    db.exec("INSERT INTO AttendanceRecord (recordKey, branchId, deviceId, employeeId, deviceRecordUid, occurredAtUtc, occurredAtLocal, timeZone, status, punch, schemaVersion, deviceIp, deviceModel, sentAtUtc) VALUES ('k1', 'b1', 'd1', 'e1', 1, CURRENT_TIMESTAMP, '2026-11-21T08:00:00', 'Africa/Cairo', 0, 0, 1, '127.0.0.1', 'K30', CURRENT_TIMESTAMP)");
    db.exec(readFileSync(new URL('../prisma/migrations/202611210001_attendance_processing/migration.sql', import.meta.url), 'utf8'));
    const columns = db.prepare("PRAGMA table_info('AttendanceRecord')").all().map((row) => row.name);
    assert.ok(columns.includes('employeeName') && columns.includes('occurredAtLocal'));
    assert.ok(!columns.includes('status') && !columns.includes('timeZone') && !columns.includes('occurredAtUtc'));
    assert.equal(db.prepare('SELECT employeeName FROM AttendanceRecord WHERE recordKey = ?').get('k1').employeeName, 'Employee');
    assert.equal(db.prepare('SELECT shift1OnDutyMinutes FROM Branch WHERE id = ?').get('b1').shift1OnDutyMinutes, 60);
    for (const table of ['DailyAttendance', 'EmployeeShiftAssignment', 'BranchAttendanceStatistics']) {
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
    }
  } finally { db.close(); }
});
test('admin accounts list profiles with branch names and no credential material', async () => {
  const f = fixture();
  const admin = await f.addAdmin({ createdAt: new Date('2026-11-01T00:00:00Z') });
  const headers = await f.authHeaders(admin);
  f.branchRows.set('branch-a', { id: 'branch-a', name: 'فرع أ', apiTokenHash: 'hash-a' });
  await f.addAdmin({ name: 'ندى', phone: '01000000002', branchId: 'branch-a', gender: 'FEMALE',
    createdAt: new Date('2026-11-02T00:00:00Z') });

  await assert.rejects(() => invoke(f.adminsRouter, 'GET', '/admins',
    request('/api/v1/attendance/admins')), status(401));
  const list = await invoke(f.adminsRouter, 'GET', '/admins', request('/api/v1/attendance/admins', headers));
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.body.admins.map((account) => ({
    name: account.name, branchName: account.branchName, self: account.self, status: account.status,
  })), [
    { name: 'مدير', branchName: null, self: true, status: 'ACTIVE' },
    { name: 'ندى', branchName: 'فرع أ', self: false, status: 'ACTIVE' },
  ]);
  assert.ok(!JSON.stringify(list.body).includes('passwordHash'));
});

test('admin creation activates the account immediately and validates uniqueness', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  f.branchRows.set('branch-a', { id: 'branch-a', name: 'فرع أ', apiTokenHash: 'hash-a' });
  const jsonHeaders = { ...headers, 'content-type': 'application/json' };
  const create = (body) => invoke(f.adminsRouter, 'POST', '/admins',
    request('/api/v1/attendance/admins', jsonHeaders, 'POST', body));

  await assert.rejects(() => invoke(f.adminsRouter, 'POST', '/admins',
    request('/api/v1/attendance/admins', { 'content-type': 'application/json' }, 'POST',
      { name: 'ندى', phone: '01000000002', password: 'password123' })), status(401));

  const created = await create({ name: 'ندى', phone: '01000000002', password: 'password123',
    email: 'nada@example.com', gender: 'FEMALE', branchId: 'branch-a' });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.body.admin, {
    id: created.body.admin.id, name: 'ندى', phone: '01000000002', email: 'nada@example.com',
    gender: 'FEMALE', status: 'ACTIVE', branchId: 'branch-a', branchName: 'فرع أ', self: false,
    createdAt: created.body.admin.createdAt,
  });
  const stored = f.admins.get(created.body.admin.id);
  assert.equal(stored.status, 'ACTIVE');
  assert.ok(stored.passwordHash.startsWith('scrypt$'));
  assert.ok(await verifyPassword('password123', stored.passwordHash));
  assert.ok(!JSON.stringify(created.body).includes('password123'));

  await assert.rejects(() => create({ name: 'آخر', phone: '01000000002', password: 'password123' }),
    (error) => error.status === 409 && error.code === 'PHONE_IN_USE');
  await assert.rejects(() => create({ name: 'آخر', phone: '01000000003', password: 'password123', email: 'nada@example.com' }),
    (error) => error.status === 409 && error.code === 'EMAIL_IN_USE');
  await assert.rejects(() => create({ name: 'آخر', phone: '01000000004', password: 'password123', branchId: 'gone' }),
    (error) => error.status === 404 && error.code === 'BRANCH_NOT_FOUND');
  await assert.rejects(() => create({ name: 'آخر', phone: '0100000000X', password: 'password123' }), status(400));
  await assert.rejects(() => create({ name: 'آخر', phone: '01000000005', password: 'short' }), status(400));
  await assert.rejects(() => create({ name: 'آخر', phone: '01000000005', password: 'password123', role: 'ADMIN' }),
    status(400));
  assert.equal(f.admins.size, 2);
});

test('admin deletion refuses self and revokes the deleted account sessions', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const other = await f.addAdmin({ name: 'ندى', phone: '01000000002' });
  await f.authHeaders(other);
  const remove = (id) => invoke(f.adminsRouter, 'DELETE', '/admins/:adminId',
    request(`/api/v1/attendance/admins/${id}`, headers, 'DELETE'), undefined, { adminId: id });

  await assert.rejects(() => remove(admin.id),
    (error) => error.status === 409 && error.code === 'CANNOT_DELETE_SELF');
  await assert.rejects(() => remove('missing'),
    (error) => error.status === 404 && error.code === 'ADMIN_NOT_FOUND');

  assert.deepEqual((await remove(other.id)).body, { ok: true });
  assert.equal(f.admins.has(other.id), false);
  assert.equal([...f.sessions.values()].some((session) => session.adminId === other.id), false);
  assert.equal(f.admins.size, 1);
});

test('employee names are company-wide, resolved on records and CSV, and removable without touching history', async () => {
  const f = fixture(); const admin = await f.addAdmin(); const headers = await f.authHeaders(admin);
  const table = () => invoke(f.employeesRouter, 'GET', '/employees', request('/api/v1/attendance/employees', headers));
  const unassigned = () => invoke(f.employeesRouter, 'GET', '/employees/unassigned',
    request('/api/v1/attendance/employees/unassigned', headers));
  const put = (body) => invoke(f.employeesRouter, 'PUT', '/employees',
    request('/api/v1/attendance/employees', { ...headers, 'content-type': 'application/json' }, 'PUT', body));
  const remove = (employeeId) => invoke(f.employeesRouter, 'DELETE', '/employees',
    request(`/api/v1/attendance/employees?employeeId=${encodeURIComponent(employeeId)}`, headers, 'DELETE'));

  await assert.rejects(() => invoke(f.employeesRouter, 'GET', '/employees',
    request('/api/v1/attendance/employees')), status(401));
  assert.deepEqual((await table()).body, { ok: true, employees: [] });

  const created = await put({ employeeId: '5667', name: 'أحمد محمد' });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.body.employee, {
    employeeId: '5667', name: 'أحمد محمد', department: null,
    createdAt: created.body.employee.createdAt, updatedAt: created.body.employee.updatedAt,
  });
  assert.equal(f.employeeRows.get('5667').name, 'أحمد محمد');

  const renamed = await put({ employeeId: '5667', name: 'أحمد علي' });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.body.employee.name, 'أحمد علي');

  f.attendance.push(
    { branchId: 'branch', deviceId: 'device', employeeId: '5667', occurredAtLocal: '2024-02-28T08:00:00' },
    { branchId: 'branch', deviceId: 'device', employeeId: '9999', occurredAtLocal: '2024-03-01T09:00:00' },
  );
  assert.deepEqual((await table()).body.employees.map(({ employeeId, name, recordCount, lastRecordLocal }) =>
    ({ employeeId, name, recordCount, lastRecordLocal })), [
    { employeeId: '5667', name: 'أحمد علي', recordCount: 1, lastRecordLocal: '2024-02-28' },
  ]);
  assert.deepEqual((await unassigned()).body.employees, [
    { employeeId: '9999', recordCount: 1, lastRecordLocal: '2024-03-01' },
  ]);

  f.db.dailyAttendance.findMany = async () => [
    { ...stored(1), employeeId: '5667', employeeName: 'أحمد علي', attendanceDate: '2024-02-28' },
    { ...stored(2), employeeId: '9999', attendanceDate: '2024-03-01' },
  ];
  f.db.dailyAttendance.aggregate = async () => ({ _max: { attendanceDate: '2024-03-01' } });
  const records = await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  assert.equal(records.body.records[0].employeeName, 'أحمد علي');
  assert.equal(records.body.records[1].employeeName, null);

  const response = new MockResponse();
  await invoke(f.records, 'GET', '/records/export', request('/api/v1/attendance/records/export', headers), response);
  const lines = response.chunks.join('').split('\r\n');
  assert.ok(lines[1].includes('أحمد علي'));
  assert.ok(!lines[2].includes('أحمد علي'));

  for (const body of [
    { employeeId: '', name: 'x' }, { employeeId: '1', name: '' }, { employeeId: ' 1', name: 'x' },
    { employeeId: '1', name: 'x'.repeat(129) }, { employeeId: '1', name: 'x', extra: 1 }, { employeeId: 5, name: 'x' },
  ]) {
    await assert.rejects(() => put(body), (error) => error.status === 400 && error.code === 'INVALID_PAYLOAD');
  }
  await assert.rejects(() => remove('missing'), (error) => error.status === 404 && error.code === 'EMPLOYEE_NOT_FOUND');
  await assert.rejects(() => invoke(f.employeesRouter, 'DELETE', '/employees',
    request('/api/v1/attendance/employees', headers, 'DELETE')), status(400));
  await assert.rejects(() => invoke(f.employeesRouter, 'DELETE', '/employees',
    request('/api/v1/attendance/employees?employeeId=a&employeeId=b', headers, 'DELETE')), status(400));

  assert.deepEqual((await remove('5667')).body, { ok: true });
  assert.equal(f.attendance.length, 2);
  assert.equal(f.employeeRows.has('5667'), false);
  const after = await invoke(f.records, 'GET', '/records', request('/api/v1/attendance/records', headers));
  assert.equal(after.body.records[0].employeeName, 'أحمد علي');
  assert.deepEqual((await unassigned()).body.employees.map((row) => row.employeeId), ['9999', '5667']);
});
