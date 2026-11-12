type Environment = Record<string, string | undefined>;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isLoopbackHost(host)) return true;
  if (host.includes(':')) {
    return !/^[23][0-9a-f]{3}:/.test(host) || /^2001:db8(?::|$)/.test(host);
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example)$/.test(host);
  }
  const [a, b, c] = host.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

export function validateApiOrigin(value: string | undefined, production: boolean): string {
  if (!value?.trim()) throw new Error('عنوان واجهة البرمجة مطلوب في إعدادات البيئة.');
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error('عنوان واجهة البرمجة غير صالح.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('يجب أن يكون عنوان واجهة البرمجة أصلاً فقط، دون مسار أو بيانات اعتماد.');
  }
  if (production && (url.protocol !== 'https:' || isPrivateHost(url.hostname))) {
    throw new Error('يتطلب الإنتاج عنوان واجهة برمجة عاماً وآمناً؛ العناوين المحلية والخاصة غير مسموحة.');
  }
  if (!production && !isLoopbackHost(url.hostname)) {
    throw new Error('يجب أن تتصل بيئة التطوير بواجهة برمجة محلية فقط.');
  }
  return url.origin;
}

export function readEnvironment(env: Environment, production: boolean, serving = false) {
  const apiOrigin = validateApiOrigin(env.VITE_API_BASE_URL, production);
  if (!serving) return { apiOrigin, host: undefined, port: undefined };
  const host = env.VITE_DEV_HOST?.trim();
  const rawPort = env.VITE_DEV_PORT?.trim();
  if (!host || !isLoopbackHost(host) || /[/?#@]/.test(host)) {
    throw new Error('عنوان خادم التطوير مطلوب ويجب أن يكون عنواناً محلياً فقط.');
  }
  if (!rawPort || !/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
    throw new Error('منفذ خادم التطوير مطلوب ويجب أن يكون رقماً صالحاً.');
  }
  return { apiOrigin, host, port: Number(rawPort) };
}

export function validateLogoutUrl(value: unknown, development: boolean): string {
  if (typeof value !== 'string') throw new Error('تعذّر إكمال تسجيل الخروج بأمان.');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('تعذّر إكمال تسجيل الخروج بأمان.'); }
  // عنوان يملكه الخادم الموثوق؛ يسمح بمزوّد الهوية عبر اتصال آمن فقط.
  if (url.username || url.password ||
      !(url.protocol === 'https:' || (development && url.protocol === 'http:' && isLoopbackHost(url.hostname)))) {
    throw new Error('تعذّر إكمال تسجيل الخروج بأمان.');
  }
  return url.href;
}
