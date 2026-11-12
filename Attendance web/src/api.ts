import { validateLogoutUrl } from '../config/environment.ts';

export type SessionUser = {
  id: string | number;
  name: string;
  role: string;
  permissions: string[];
};

export type AttendanceRecord = {
  recordKey: string;
  employeeId: string | number;
  branchId: string | number | null;
  branchName: string | null;
  deviceId: string | number;
  occurredAtLocal: string;
  timeZone: string;
  status: string | number | null;
  punch: number;
  receivedAtUtc: string;
};

export type RecordsResponse = {
  ok: true;
  latestDate: string | null;
  records: AttendanceRecord[];
};

type ErrorKind = 'http' | 'network' | 'timeout' | 'invalid';

export class ApiError extends Error {
  readonly status: number;
  readonly kind: ErrorKind;
  constructor(kind: ErrorKind, status = 0) {
    super('تعذّر إكمال الطلب.');
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function record(value: unknown): value is AttendanceRecord {
  return object(value) && typeof value.recordKey === 'string' && identifier(value.employeeId) &&
    (value.branchId === null || identifier(value.branchId)) &&
    (value.branchName === null || typeof value.branchName === 'string') && identifier(value.deviceId) &&
    typeof value.occurredAtLocal === 'string' && typeof value.timeZone === 'string' &&
    (value.status === null || identifier(value.status)) && Number.isInteger(value.punch) &&
    typeof value.receivedAtUtc === 'string';
}

export function createApiClient(apiOrigin: string, development: boolean) {
  function endpoint(path: string): URL {
    return new URL(`/api/v1/${path}`, apiOrigin);
  }

  // يشمل المهلة قراءة جسم الاستجابة، وليس وصول الترويسات فقط.
  async function request<T>(url: URL, signal: AbortSignal, read: (response: Response) => Promise<T>, method = 'GET'): Promise<T> {
    signal.throwIfAborted();
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20_000);
    try {
      const response = await fetch(url, {
        method,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: { Accept: 'application/json, text/csv' },
      });
      if (!response.ok) throw new ApiError('http', response.status);
      return await read(response);
    } catch (error) {
      if (signal.aborted) throw new DOMException('أُلغي الطلب.', 'AbortError');
      if (timedOut) throw new ApiError('timeout');
      if (error instanceof ApiError) throw error;
      throw new ApiError('network');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  async function json(response: Response): Promise<Record<string, unknown>> {
    let value: unknown;
    try { value = await response.json(); }
    catch (error) {
      if (isAbortError(error)) throw error;
      throw new ApiError('invalid');
    }
    if (!object(value) || value.ok !== true) throw new ApiError('invalid');
    return value;
  }

  return {
    loginUrl() {
      const url = endpoint('auth/login');
      url.searchParams.set('returnTo', '/');
      return url.href;
    },
    async session(signal: AbortSignal): Promise<SessionUser> {
      return request(endpoint('auth/session'), signal, async response => {
        const value = await json(response);
        const user = value.user;
        if (!object(user) || !identifier(user.id) || typeof user.name !== 'string' ||
            typeof user.role !== 'string' || !Array.isArray(user.permissions) ||
            !user.permissions.every(permission => typeof permission === 'string')) throw new ApiError('invalid');
        return user as SessionUser;
      });
    },
    async records(limit: number, signal: AbortSignal): Promise<RecordsResponse> {
      if (![25, 50, 100].includes(limit)) throw new ApiError('invalid');
      const url = endpoint('attendance/records');
      url.searchParams.set('limit', String(limit));
      return request(url, signal, async response => {
        const value = await json(response);
        if (!(value.latestDate === null || typeof value.latestDate === 'string') ||
            !Array.isArray(value.records) || !value.records.every(record)) throw new ApiError('invalid');
        return value as RecordsResponse;
      });
    },
    async exportRecords(from: string, signal: AbortSignal): Promise<Blob> {
      const url = endpoint('attendance/records/export');
      url.searchParams.set('from', from);
      return request(url, signal, async response => {
        const type = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (!type.startsWith('text/csv') && !type.startsWith('application/octet-stream') &&
            !type.startsWith('application/csv') && !type.startsWith('application/vnd.ms-excel')) throw new ApiError('invalid');
        const blob = await response.blob();
        if (!blob.size) throw new ApiError('invalid');
        return blob;
      });
    },
    async logout(signal: AbortSignal): Promise<string> {
      return request(endpoint('auth/logout'), signal, async response => {
        const value = await json(response);
        try { return validateLogoutUrl(value.logoutUrl, development); }
        catch { throw new ApiError('invalid'); }
      }, 'POST');
    },
  };
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.kind === 'timeout') return 'استغرق الاتصال وقتاً أطول من المتوقع. يرجى المحاولة مرة أخرى.';
  if (error instanceof ApiError && error.kind === 'network') return 'تعذّر الاتصال بالخادم. تحقق من اتصالك ثم أعد المحاولة.';
  return 'تعذّر إكمال الطلب. يرجى المحاولة مرة أخرى.';
}
