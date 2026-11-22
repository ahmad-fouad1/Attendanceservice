import assert from 'node:assert/strict';
import test from 'node:test';
import { validateApiOrigin, readEnvironment } from '../config/environment.ts';
import { defaultExportDate, isDate, localPunch, localToday, punchLabel } from '../src/format.ts';
import { createApiClient, emptyFilters, ApiError } from '../src/api.ts';

test('production refuses insecure and local API configuration', () => {
  for (const origin of ['http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.1.1', 'https://user:secret@example.com', 'https://example.com/api', 'https://api.local', 'https://api.internal', 'https://api.test', 'https://api', 'https://198.51.100.1', 'https://203.0.113.1', 'https://[2001:db8::1]', 'https://[fc00::1]']) {
    assert.throws(() => validateApiOrigin(origin, true));
  }
  assert.equal(validateApiOrigin('https://attend-api.alosratraining.online', true), 'https://attend-api.alosratraining.online');
  assert.throws(() => validateApiOrigin('https://attend-api.alosratraining.online', false));
  assert.throws(() => readEnvironment({ VITE_API_BASE_URL: 'http://localhost:8000' }, false, true));
  assert.equal(readEnvironment({ VITE_API_BASE_URL: 'http://localhost:8000', VITE_DEV_HOST: '127.0.0.1', VITE_DEV_PORT: '5174' }, false, true).port, 5174);
});

test('dates remain device-local and validate real calendar days', () => {
  assert.equal(isDate('2026-02-29'), false);
  assert.equal(isDate('2024-02-29'), true);
  assert.equal(isDate('2026-04-31'), false);
  assert.equal(defaultExportDate('2026-11-11', '2026-11-10'), '2026-11-10');
  assert.equal(defaultExportDate(null, '2026-11-10'), '');
  assert.deepEqual(localPunch('2026-11-10T08:30:15+03:00'), { date: '2026-11-10', time: '08:30:15' });
  assert.equal(localPunch('2026-11-10T25:00:00').time, 'غير متاح');
  assert.equal(localToday(new Date(2026, 10, 10, 0, 1)), '2026-11-10');
  assert.equal(punchLabel(0), 'حضور');
  assert.equal(punchLabel(1), 'انصراف');
  assert.match(punchLabel(9), /^رمز /);
});

test('API client authenticates with bearer tokens and classifies unauthorized responses', async () => {
  const original = globalThis.fetch;
  const requests = [];
  const admin = { id: 'admin-1', name: 'اختبار', phone: '01000000000', email: null, gender: null, status: 'ACTIVE', branchId: null, createdAt: '2026-11-14T00:00:00.000Z' };
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response(JSON.stringify({ ok: true, accessToken: 'token-abc', expiresAt: '2026-11-14T08:00:00.000Z', admin }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const client = createApiClient('http://localhost:8000');
    const signal = new AbortController().signal;
    const login = await client.login('01000000000', 'secret123', signal);
    assert.equal(login.accessToken, 'token-abc');
    assert.equal(login.admin.name, 'اختبار');
    assert.ok(requests[0].url.endsWith('/api/v1/auth/login'));
    assert.equal(requests[0].options.method, 'POST');
    assert.equal(requests[0].options.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(requests[0].options.body), { phone: '01000000000', password: 'secret123' });

    const user = await client.session('token-abc', signal);
    assert.equal(user.status, 'ACTIVE');
    assert.ok(requests[1].url.endsWith('/api/v1/auth/session'));
    assert.equal(requests[1].options.headers.Authorization, 'Bearer token-abc');
    assert.equal(requests[1].options.credentials, 'include');
    assert.equal(requests[1].options.cache, 'no-store');

    await client.logout('token-abc', signal);
    assert.ok(requests[2].url.endsWith('/api/v1/auth/logout'));
    assert.equal(requests[2].options.method, 'POST');
    assert.equal(requests[2].options.headers.Authorization, 'Bearer token-abc');

    globalThis.fetch = async () => new Response('', { status: 401 });
    await assert.rejects(client.records('token-abc', 25, emptyFilters, signal), error => error instanceof ApiError && error.status === 401);
  } finally {
    globalThis.fetch = original;
  }
});
test('management API client validates branch, device, and admin payloads', async () => {
  const original = globalThis.fetch;
  const requests = [];
  const branch = { id: 'branch-a', name: 'فرع أ', deviceCount: 1, recordCount: 3 };
  const device = { branchId: 'branch-a', id: 'K30-01', model: 'ZKTeco K30', ipAddress: '192.168.1.20', isActive: true, recordCount: 0, createdAt: '2026-11-01T00:00:00.000Z' };
  const account = { id: 'admin-2', name: 'ندى', phone: '01000000002', email: null, gender: 'FEMALE', status: 'ACTIVE', branchId: 'branch-a', branchName: 'فرع أ', self: false, createdAt: '2026-11-14T00:00:00.000Z' };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    requests.push({ path, options });
    if (options.method === 'DELETE') return reply({ ok: true });
    if (options.method === 'POST' && path.endsWith('/admins')) return reply({ ok: true, admin: account }, 201);
    if (options.method === 'POST' && path.endsWith('/branches')) return reply({ ok: true, branch, apiToken: 'a'.repeat(43) }, 201);
    if (options.method === 'POST' && path.endsWith('/devices')) return reply({ ok: true, device }, 201);
    if (path.endsWith('/branches')) return reply({ ok: true, branches: [branch] });
    if (path.endsWith('/devices')) return reply({ ok: true, devices: [device] });
    return reply({ ok: true, admins: [account] });
  };
  try {
    const client = createApiClient('http://localhost:8000');
    const signal = new AbortController().signal;
    assert.deepEqual(await client.branches('token-abc', signal), [branch]);
    const branchResult = await client.createBranch('token-abc', { id: 'branch-a', name: 'فرع أ' }, signal);
    assert.deepEqual(branchResult, { branch, apiToken: 'a'.repeat(43) });
    assert.deepEqual(JSON.parse(requests[1].options.body), { id: 'branch-a', name: 'فرع أ' });
    assert.equal(requests[1].options.headers.Authorization, 'Bearer token-abc');
    assert.deepEqual(await client.devices('token-abc', 'branch-a', signal), [device]);
    await client.deleteDevice('token-abc', 'branch-a', 'K30-01', signal);
    assert.equal(requests[3].options.method, 'DELETE');
    assert.ok(requests[3].path.endsWith('/branches/branch-a/devices/K30-01'));
    assert.deepEqual(await client.admins('token-abc', signal), [account]);
    const input = { name: 'ندى', phone: '01000000002', password: 'password123', branchId: 'branch-a' };
    assert.deepEqual(await client.createAdmin('token-abc', input, signal), account);
    assert.equal(requests[5].options.method, 'POST');
    assert.equal(requests[5].options.headers.Authorization, 'Bearer token-abc');
    assert.deepEqual(JSON.parse(requests[5].options.body), input);
    await client.deleteAdmin('token-abc', 'admin-2', signal);
    assert.ok(requests[6].path.endsWith('/admins/admin-2'));
    assert.equal(requests[6].options.method, 'DELETE');

    globalThis.fetch = async () => reply({ ok: false, error: { code: 'BRANCH_HAS_DEVICES', message: 'blocked' } }, 409);
    await assert.rejects(() => client.deleteBranch('token-abc', 'branch-a', signal),
      error => error instanceof ApiError && error.status === 409 && error.code === 'BRANCH_HAS_DEVICES');
  } finally {
    globalThis.fetch = original;
  }
});

test('employee API client validates names and passes free-text ids safely', async () => {
  const original = globalThis.fetch;
  const requests = [];
  const employee = {
    employeeId: '5667', name: 'أحمد محمد', recordCount: 2, lastRecordLocal: '2026-11-15',
    createdAt: '2026-11-15T00:00:00.000Z', updatedAt: '2026-11-15T00:00:00.000Z',
  };
  const unassigned = { employeeId: '1024/ب', recordCount: 1, lastRecordLocal: '2026-11-14' };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(String(url));
    requests.push({ url: parsed, options });
    if (options.method === 'PUT') return reply({ ok: true, employee: employee }, 201);
    if (options.method === 'DELETE') return reply({ ok: true });
    if (parsed.pathname.endsWith('/unassigned')) return reply({ ok: true, employees: [unassigned] });
    return reply({ ok: true, employees: [employee] });
  };
  try {
    const client = createApiClient('http://localhost:8000');
    const signal = new AbortController().signal;
    assert.deepEqual(await client.employees('token-abc', signal), [employee]);
    assert.ok(requests[0].url.pathname.endsWith('/api/v1/attendance/employees'));
    assert.deepEqual(await client.unassignedEmployees('token-abc', signal), [unassigned]);
    assert.ok(requests[1].url.pathname.endsWith('/api/v1/attendance/employees/unassigned'));
    assert.deepEqual(await client.saveEmployee('token-abc', { employeeId: '5667', name: 'أحمد محمد' }, signal), employee);
    assert.equal(requests[2].options.method, 'PUT');
    assert.deepEqual(JSON.parse(requests[2].options.body), { employeeId: '5667', name: 'أحمد محمد' });
    await client.deleteEmployee('token-abc', '1024/ب', signal);
    assert.equal(requests[3].options.method, 'DELETE');
    assert.ok(requests[3].url.pathname.endsWith('/api/v1/attendance/employees'));
    assert.equal(requests[3].url.searchParams.get('employeeId'), '1024/ب');
    assert.equal(requests[3].options.headers.Authorization, 'Bearer token-abc');

    globalThis.fetch = async () => reply({ ok: true, employees: [{ employeeId: '5667' }] });
    await assert.rejects(client.employees('token-abc', signal), error => error instanceof ApiError && error.kind === 'invalid');
  } finally {
    globalThis.fetch = original;
  }
});

test('records and export send only the applied filters, trimmed and never blank', async () => {
  const original = globalThis.fetch;
  const requests = [];
  const record = { recordKey: 'k'.repeat(36), employeeId: '1024', employeeName: 'أحمد محمد', branchId: 'BRANCH-01', branchName: 'الفرع',
    attendanceDate: '2026-11-15', shiftNumber: 1, assignedShiftNumber: 1, actualShiftNumber: 1,
    onDuty: '08:00', offDuty: '16:00', clockIn: '2026-11-15T08:00:00', clockOut: '2026-11-15T16:00:00',
    attTimeMinutes: 480, lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 0, attStatus: 'COMPLETE_SHIFT' };
  globalThis.fetch = async (url) => {
    requests.push(new URL(String(url)));
    if (String(url).includes('/export')) return new Response('a,b\r\n1,2\r\n', { headers: { 'content-type': 'text/csv; charset=utf-8' } });
    return new Response(JSON.stringify({ ok: true, latestDate: '2026-11-15', records: [record] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const client = createApiClient('http://localhost:8000');
    const signal = new AbortController().signal;

    assert.equal((await client.records('token-abc', 50, emptyFilters, signal)).latestDate, '2026-11-15');
    assert.equal(requests[0].pathname, '/api/v1/attendance/records');
    assert.equal(requests[0].search, '?limit=50');

    await client.records('token-abc', 25, { from: '2026-11-01', branchId: 'BRANCH-01', employeeId: ' 1024 ' }, signal);
    assert.equal(requests[1].searchParams.get('limit'), '25');
    assert.equal(requests[1].searchParams.get('from'), '2026-11-01');
    assert.equal(requests[1].searchParams.get('branchId'), 'BRANCH-01');
    assert.equal(requests[1].searchParams.get('employeeId'), '1024');

    await client.exportRecords('token-abc', { from: '', branchId: 'BRANCH-01', employeeId: '   ' }, signal);
    assert.equal(requests[2].pathname, '/api/v1/attendance/records/export');
    assert.equal(requests[2].search, '?branchId=BRANCH-01');

    await client.exportRecords('token-abc', emptyFilters, signal);
    assert.equal(requests[3].search, '');

    await assert.rejects(client.records('token-abc', 10, emptyFilters, signal), error => error instanceof ApiError && error.kind === 'invalid');
  } finally {
    globalThis.fetch = original;
  }
});
