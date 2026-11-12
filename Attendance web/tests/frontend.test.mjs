import assert from 'node:assert/strict';
import test from 'node:test';
import { validateApiOrigin, readEnvironment, validateLogoutUrl } from '../config/environment.ts';
import { defaultExportDate, isDate, localPunch, localToday, punchLabel } from '../src/format.ts';
import { createApiClient, ApiError } from '../src/api.ts';

test('production refuses insecure and local API configuration', () => {
  for (const origin of ['http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.1.1', 'https://user:secret@example.com', 'https://example.com/api', 'https://api.local', 'https://api.internal', 'https://api.test', 'https://api', 'https://198.51.100.1', 'https://203.0.113.1', 'https://[2001:db8::1]', 'https://[fc00::1]']) {
    assert.throws(() => validateApiOrigin(origin, true));
  }
  assert.equal(validateApiOrigin('https://attend-api.alosratraining.online', true), 'https://attend-api.alosratraining.online');
  assert.throws(() => validateApiOrigin('https://attend-api.alosratraining.online', false));
  assert.throws(() => readEnvironment({ VITE_API_BASE_URL: 'http://localhost:8000' }, false, true));
  assert.equal(readEnvironment({ VITE_API_BASE_URL: 'http://localhost:8000', VITE_DEV_HOST: '127.0.0.1', VITE_DEV_PORT: '5174' }, false, true).port, 5174);
});

test('logout navigation refuses unsafe protocols', () => {
  assert.throws(() => validateLogoutUrl('javascript:alert(1)', true));
  assert.throws(() => validateLogoutUrl('http://example.com', true));
  assert.throws(() => validateLogoutUrl('http://localhost:4000', false));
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

test('API requests include cookies and classify unauthorized responses', async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response(JSON.stringify({ ok: true, user: { id: 'test', name: 'اختبار', role: 'ADMIN', permissions: ['attendance.read'] } }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const client = createApiClient('http://localhost:8000', true);
    assert.equal((await client.session(new AbortController().signal)).role, 'ADMIN');
    assert.equal(requests[0].options.credentials, 'include');
    assert.equal(requests[0].options.cache, 'no-store');
    assert.equal(new URL(client.loginUrl()).searchParams.get('returnTo'), '/');
    globalThis.fetch = async () => new Response('', { status: 401 });
    await assert.rejects(client.records(25, new AbortController().signal), error => error instanceof ApiError && error.status === 401);
  } finally {
    globalThis.fetch = original;
  }
});
