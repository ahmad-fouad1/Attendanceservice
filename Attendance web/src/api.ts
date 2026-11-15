export type AdminUser = {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  gender: string | null;
  status: string;
  branchId: string | null;
  createdAt: string;
};

export type LoginResult = { accessToken: string; expiresAt: string; admin: AdminUser };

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

// Empty strings mean "no filter"; the client omits them because the API rejects blank values.
export type RecordFilters = {
  from: string;
  branchId: string;
  employeeId: string;
};

export const emptyFilters: RecordFilters = { from: '', branchId: '', employeeId: '' };

export type Branch = {
  id: string;
  name: string;
  deviceCount: number;
  recordCount: number;
};

export type Device = {
  branchId: string;
  id: string;
  model: string;
  ipAddress: string;
  isActive: boolean;
  recordCount: number;
  createdAt: string;
};

export type AdminAccount = AdminUser & {
  branchName: string | null;
  self: boolean;
};

export type CreatedBranch = { branch: Branch; apiToken: string | null };

type ErrorKind = 'http' | 'network' | 'timeout' | 'invalid';

export class ApiError extends Error {
  readonly status: number;
  readonly kind: ErrorKind;
  readonly code: string | null;
  constructor(kind: ErrorKind, status = 0, code: string | null = null) {
    super('تعذّر إكمال الطلب.');
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.code = code;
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

function admin(value: unknown): value is AdminUser {
  return object(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.phone === 'string' && (value.email === null || typeof value.email === 'string') &&
    (value.gender === null || typeof value.gender === 'string') && typeof value.status === 'string' &&
    (value.branchId === null || typeof value.branchId === 'string') && typeof value.createdAt === 'string';
}

function record(value: unknown): value is AttendanceRecord {
  return object(value) && typeof value.recordKey === 'string' && identifier(value.employeeId) &&
    (value.branchId === null || identifier(value.branchId)) &&
    (value.branchName === null || typeof value.branchName === 'string') && identifier(value.deviceId) &&
    typeof value.occurredAtLocal === 'string' && typeof value.timeZone === 'string' &&
    (value.status === null || identifier(value.status)) && Number.isInteger(value.punch) &&
    typeof value.receivedAtUtc === 'string';
}

function branch(value: unknown): value is Branch {
  return object(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    Number.isInteger(value.deviceCount) && Number.isInteger(value.recordCount);
}

function device(value: unknown): value is Device {
  return object(value) && typeof value.branchId === 'string' && typeof value.id === 'string' &&
    typeof value.model === 'string' && typeof value.ipAddress === 'string' && typeof value.isActive === 'boolean' &&
    Number.isInteger(value.recordCount) && typeof value.createdAt === 'string';
}

function adminAccount(value: unknown): value is AdminAccount {
  if (!admin(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  return (record.branchName === null || typeof record.branchName === 'string') && typeof record.self === 'boolean';
}

function listOf<T>(value: unknown, guard: (item: unknown) => item is T): T[] | null {
  return Array.isArray(value) && value.every(guard) ? value : null;
}

function applyFilters(url: URL, filters: RecordFilters): void {
  for (const key of ['from', 'branchId', 'employeeId'] as const) {
    const value = filters[key].trim();
    if (value) url.searchParams.set(key, value);
  }
}

export function createApiClient(apiOrigin: string) {
  function endpoint(path: string): URL {
    return new URL(`/api/v1/${path}`, apiOrigin);
  }

  async function failure(response: Response): Promise<ApiError> {
    let code: string | null = null;
    try {
      const value: unknown = await response.json();
      if (object(value) && object(value.error) && typeof value.error.code === 'string') code = value.error.code;
    } catch { /* body is not the JSON error contract */ }
    return new ApiError('http', response.status, code);
  }

  // يشمل المهلة قراءة جسم الاستجابة، وليس وصول الترويسات فقط.
  async function request<T>(url: URL, signal: AbortSignal, read: (response: Response) => Promise<T>,
    options: { method?: string; token?: string; body?: unknown } = {}): Promise<T> {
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
      const headers: Record<string, string> = { Accept: 'application/json, text/csv' };
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(url, {
        method: options.method ?? 'GET',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      if (!response.ok) throw await failure(response);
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
    async login(phone: string, password: string, signal: AbortSignal): Promise<LoginResult> {
      return request(endpoint('auth/login'), signal, async response => {
        const value = await json(response);
        if (typeof value.accessToken !== 'string' || typeof value.expiresAt !== 'string' || !admin(value.admin)) throw new ApiError('invalid');
        return { accessToken: value.accessToken, expiresAt: value.expiresAt, admin: value.admin };
      }, { method: 'POST', body: { phone, password } });
    },
    async session(token: string, signal: AbortSignal): Promise<AdminUser> {
      return request(endpoint('auth/session'), signal, async response => {
        const value = await json(response);
        if (!admin(value.admin)) throw new ApiError('invalid');
        return value.admin;
      }, { token });
    },
    async records(token: string, limit: number, filters: RecordFilters, signal: AbortSignal): Promise<RecordsResponse> {
      if (![25, 50, 100].includes(limit)) throw new ApiError('invalid');
      const url = endpoint('attendance/records');
      url.searchParams.set('limit', String(limit));
      applyFilters(url, filters);
      return request(url, signal, async response => {
        const value = await json(response);
        if (!(value.latestDate === null || typeof value.latestDate === 'string') ||
            !Array.isArray(value.records) || !value.records.every(record)) throw new ApiError('invalid');
        return value as RecordsResponse;
      }, { token });
    },
    async exportRecords(token: string, filters: RecordFilters, signal: AbortSignal): Promise<Blob> {
      const url = endpoint('attendance/records/export');
      applyFilters(url, filters);
      return request(url, signal, async response => {
        const type = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (!type.startsWith('text/csv') && !type.startsWith('application/octet-stream') &&
            !type.startsWith('application/csv') && !type.startsWith('application/vnd.ms-excel')) throw new ApiError('invalid');
        const blob = await response.blob();
        if (!blob.size) throw new ApiError('invalid');
        return blob;
      }, { token });
    },
    async branches(token: string, signal: AbortSignal): Promise<Branch[]> {
      return request(endpoint('attendance/branches'), signal, async response => {
        const value = await json(response);
        const branches = listOf(value.branches, branch);
        if (!branches) throw new ApiError('invalid');
        return branches;
      }, { token });
    },
    async createBranch(token: string, input: { id: string; name: string }, signal: AbortSignal): Promise<CreatedBranch> {
      return request(endpoint('attendance/branches'), signal, async response => {
        const value = await json(response);
        if (!branch(value.branch)) throw new ApiError('invalid');
        if (value.apiToken !== undefined && typeof value.apiToken !== 'string') throw new ApiError('invalid');
        return { branch: value.branch, apiToken: typeof value.apiToken === 'string' ? value.apiToken : null };
      }, { method: 'POST', token, body: input });
    },
    async deleteBranch(token: string, branchId: string, signal: AbortSignal): Promise<void> {
      await request(endpoint(`attendance/branches/${encodeURIComponent(branchId)}`), signal,
        async response => { await json(response); }, { method: 'DELETE', token });
    },
    async devices(token: string, branchId: string, signal: AbortSignal): Promise<Device[]> {
      return request(endpoint(`attendance/branches/${encodeURIComponent(branchId)}/devices`), signal, async response => {
        const value = await json(response);
        const devices = listOf(value.devices, device);
        if (!devices) throw new ApiError('invalid');
        return devices;
      }, { token });
    },
    async createDevice(token: string, branchId: string,
      input: { id: string; model: string; ipAddress: string }, signal: AbortSignal): Promise<Device> {
      return request(endpoint(`attendance/branches/${encodeURIComponent(branchId)}/devices`), signal, async response => {
        const value = await json(response);
        if (!device(value.device)) throw new ApiError('invalid');
        return value.device;
      }, { method: 'POST', token, body: input });
    },
    async deleteDevice(token: string, branchId: string, deviceId: string, signal: AbortSignal): Promise<void> {
      await request(endpoint(`attendance/branches/${encodeURIComponent(branchId)}/devices/${encodeURIComponent(deviceId)}`),
        signal, async response => { await json(response); }, { method: 'DELETE', token });
    },
    async admins(token: string, signal: AbortSignal): Promise<AdminAccount[]> {
      return request(endpoint('attendance/admins'), signal, async response => {
        const value = await json(response);
        const accounts = listOf(value.admins, adminAccount);
        if (!accounts) throw new ApiError('invalid');
        return accounts;
      }, { token });
    },
    async createAdmin(token: string,
      input: { name: string; phone: string; password: string; branchId?: string }, signal: AbortSignal): Promise<AdminAccount> {
      return request(endpoint('attendance/admins'), signal, async response => {
        const value = await json(response);
        if (!adminAccount(value.admin)) throw new ApiError('invalid');
        return value.admin;
      }, { method: 'POST', token, body: input });
    },
    async deleteAdmin(token: string, adminId: string, signal: AbortSignal): Promise<void> {
      await request(endpoint(`attendance/admins/${encodeURIComponent(adminId)}`), signal,
        async response => { await json(response); }, { method: 'DELETE', token });
    },
    async logout(token: string, signal: AbortSignal): Promise<void> {
      await request(endpoint('auth/logout'), signal, async response => { await json(response); }, { method: 'POST', token });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.kind === 'timeout') return 'استغرق الاتصال وقتاً أطول من المتوقع. يرجى المحاولة مرة أخرى.';
  if (error instanceof ApiError && error.kind === 'network') return 'تعذّر الاتصال بالخادم. تحقق من اتصالك ثم أعد المحاولة.';
  return 'تعذّر إكمال الطلب. يرجى المحاولة مرة أخرى.';
}