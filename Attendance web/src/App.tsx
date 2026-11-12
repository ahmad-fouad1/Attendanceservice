import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, createApiClient, errorMessage, isAbortError } from './api.ts';
import type { AttendanceRecord, SessionUser } from './api.ts';
import { defaultExportDate, formatDate, formatNumber, formatReceived, isDate, localPunch, localToday, punchLabel } from './format.ts';
import { Icon } from './Icons.tsx';
import logo from './assets/pharmacy-logo.png';

type AuthState =
  | { kind: 'checking' | 'redirecting' | 'loggedOut' | 'authError' | 'forbidden' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready'; user: SessionUser };

type ListState = {
  records: AttendanceRecord[];
  latestDate: string | null;
  loading: boolean;
  loaded: boolean;
  message: string;
};

function RecordRow({ record }: { record: AttendanceRecord }) {
  const punchTime = localPunch(record.occurredAtLocal);
  return <tr>
    <td><span className="employee-id"><span className="employee-mark" aria-hidden="true">#</span><bdi>{record.employeeId}</bdi></span></td>
    <td><span className="branch-name">{record.branchName || 'فرع غير محدد'}</span><span className="cell-secondary">رقم الفرع: <bdi>{record.branchId ?? 'غير متاح'}</bdi></span></td>
    <td><bdi className="device-id">{record.deviceId}</bdi></td>
    <td><span className="punch-time" dir="ltr">{punchTime.time}</span><span className="cell-secondary" dir="ltr">{punchTime.date}</span></td>
    <td><span className={`punch-badge ${record.punch === 0 ? 'in' : record.punch === 1 ? 'out' : 'other'}`}><span aria-hidden="true" />{punchLabel(record.punch)}</span></td>
    <td><bdi className="zone">{record.timeZone || 'غير متاح'}</bdi></td>
    <td><span className="received-time">{formatReceived(record.receivedAtUtc)}</span></td>
  </tr>;
}

function SkeletonRows() {
  return <>{Array.from({ length: 5 }, (_, row) => <tr key={row} aria-hidden="true" className="skeleton-row">{Array.from({ length: 7 }, (_, cell) => <td key={cell}><span className={`skeleton skeleton-${cell % 3}`} /></td>)}</tr>)}</>;
}

export function App({ apiOrigin, development }: { apiOrigin: string; development: boolean }) {
  const api = useMemo(() => createApiClient(apiOrigin, development), [apiOrigin, development]);
  const markers = useMemo(() => {
    const query = new URLSearchParams(window.location.search);
    return { loggedOut: query.get('loggedOut') === '1', authError: query.has('authError'), authDenied: query.get('authError') === 'forbidden' };
  }, []);
  const [auth, setAuth] = useState<AuthState>(() => ({ kind: markers.loggedOut ? 'loggedOut' : markers.authDenied ? 'forbidden' : markers.authError ? 'authError' : 'checking' }));
  const [sessionRevision, setSessionRevision] = useState(0);
  const [online, setOnline] = useState(navigator.onLine);
  const [limit, setLimit] = useState(50);
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<ListState>({ records: [], latestDate: null, loading: true, loaded: false, message: '' });
  const [today, setToday] = useState(() => localToday());
  const [from, setFrom] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const mounted = useRef(false);
  const loginStarted = useRef(false);
  const sessionLock = useRef(true);
  const listLock = useRef(true);
  const exportLock = useRef(false);
  const logoutLock = useRef(false);
  const dateInitialized = useRef(false);
  const dateTouched = useRef(false);
  const listController = useRef<AbortController | null>(null);
  const exportController = useRef<AbortController | null>(null);
  const logoutController = useRef<AbortController | null>(null);
  const downloads = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const stateHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    mounted.current = true;
    const activeDownloads = downloads.current;
    return () => {
      mounted.current = false;
      exportController.current?.abort();
      logoutController.current?.abort();
      for (const [url, timer] of activeDownloads) { clearTimeout(timer); URL.revokeObjectURL(url); }
      activeDownloads.clear();
    };
  }, []);

  useEffect(() => {
    const update = () => { setOnline(navigator.onLine); setToday(localToday()); };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    window.addEventListener('focus', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
      window.removeEventListener('focus', update);
    };
  }, []);

  useEffect(() => {
    const nextDay = new Date();
    nextDay.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => setToday(localToday()), nextDay.getTime() - Date.now() + 100);
    return () => clearTimeout(timer);
  }, [today]);

  const login = useCallback((automatic = false) => {
    if (automatic && (markers.loggedOut || markers.authError)) {
      setAuth({ kind: markers.loggedOut ? 'loggedOut' : markers.authDenied ? 'forbidden' : 'authError' });
      return;
    }
    if (loginStarted.current) return;
    loginStarted.current = true;
    setAuth({ kind: 'redirecting' });
    try { window.location.assign(api.loginUrl()); }
    catch { loginStarted.current = false; setAuth({ kind: 'authError' }); }
  }, [api, markers]);

  const accessError = useCallback((error: unknown) => {
    if (!(error instanceof ApiError)) return false;
    if (error.status === 401) { login(true); return true; }
    if (error.status === 403) { setAuth({ kind: 'forbidden' }); return true; }
    return false;
  }, [login]);

  useEffect(() => {
    if (markers.loggedOut || markers.authError) return;
    const controller = new AbortController();
    sessionLock.current = true;
    setAuth({ kind: 'checking' });
    if (!navigator.onLine) {
      sessionLock.current = false;
      setAuth({ kind: 'failed', message: 'أنت غير متصل بالإنترنت. تحقق من اتصالك ثم أعد المحاولة.' });
      return () => controller.abort();
    }
    void api.session(controller.signal).then(user => {
      if (mounted.current && !controller.signal.aborted) setAuth({ kind: 'ready', user });
    }).catch(error => {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setAuth({ kind: 'failed', message: errorMessage(error) });
    }).finally(() => {
      if (!controller.signal.aborted) sessionLock.current = false;
    });
    return () => controller.abort();
  }, [api, markers, sessionRevision, accessError]);

  const authorized = auth.kind === 'ready';
  useEffect(() => {
    if (!authorized) return;
    const controller = new AbortController();
    listController.current = controller;
    listLock.current = true;
    setList(previous => ({ ...previous, loading: true, message: '' }));
    void api.records(limit, controller.signal).then(result => {
      if (!mounted.current || controller.signal.aborted) return;
      setList({ records: result.records, latestDate: result.latestDate, loading: false, loaded: true, message: '' });
      if (!dateInitialized.current) {
        dateInitialized.current = true;
        if (!dateTouched.current) setFrom(defaultExportDate(result.latestDate, localToday()));
      }
    }).catch(error => {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setList(previous => ({ ...previous, loading: false, message: errorMessage(error) }));
    }).finally(() => {
      if (!controller.signal.aborted) listLock.current = false;
    });
    return () => { controller.abort(); if (listController.current === controller) listController.current = null; };
  }, [api, authorized, limit, revision, accessError]);

  useEffect(() => {
    if (auth.kind !== 'ready' && auth.kind !== 'checking') stateHeading.current?.focus();
  }, [auth.kind]);

  function refresh() {
    if (listLock.current || !online || logoutLock.current) return;
    listLock.current = true;
    setList(previous => ({ ...previous, loading: true, message: '' }));
    setRevision(value => value + 1);
  }

  function changeLimit(value: number) {
    if (![25, 50, 100].includes(value) || value === limit || logoutLock.current) return;
    listController.current?.abort();
    listLock.current = true;
    setList(previous => ({ ...previous, loading: true, message: '' }));
    setLimit(value);
  }

  const dateInvalid = Boolean(from && (!isDate(from) || from > today));

  async function exportRecords(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (exportLock.current || logoutLock.current || !online || !from || !isDate(from) || from > localToday()) return;
    exportLock.current = true;
    setExportBusy(true);
    setExportNotice(null);
    const controller = new AbortController();
    exportController.current = controller;
    try {
      const blob = await api.exportRecords(from, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const timer = setTimeout(() => { URL.revokeObjectURL(url); downloads.current.delete(url); }, 30_000);
      downloads.current.set(url, timer);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `سجلات-الحضور-${from}.csv`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setExportNotice({ text: 'تم تجهيز ملف السجلات للتنزيل.', error: false });
    } catch (error) {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setExportNotice({
        text: error instanceof ApiError && error.status === 404 ? 'لا توجد سجلات منذ التاريخ المحدد' : errorMessage(error),
        error: true,
      });
    } finally {
      exportLock.current = false;
      if (mounted.current && !controller.signal.aborted) setExportBusy(false);
      if (exportController.current === controller) exportController.current = null;
    }
  }

  async function logout() {
    if (logoutLock.current || exportLock.current || !online) return;
    logoutLock.current = true;
    setLogoutBusy(true);
    setLogoutError('');
    const controller = new AbortController();
    logoutController.current = controller;
    try {
      const url = await api.logout(controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      listController.current?.abort();
      setAuth({ kind: 'redirecting' });
      window.location.assign(url);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setLogoutError('تعذّر تسجيل الخروج. ' + errorMessage(error));
    } finally {
      logoutLock.current = false;
      if (mounted.current && !controller.signal.aborted) setLogoutBusy(false);
      if (logoutController.current === controller) logoutController.current = null;
    }
  }

  const waiting = auth.kind === 'checking' || auth.kind === 'redirecting';
  const authTitle = auth.kind === 'loggedOut' ? 'تم تسجيل الخروج' : auth.kind === 'forbidden' ? 'لا تملك صلاحية الوصول إلى نظام الحضور' :
    auth.kind === 'authError' ? 'تعذّر إكمال تسجيل الدخول' : auth.kind === 'failed' ? 'تعذّر الاتصال بنظام الحضور' : 'جارٍ التحقق من الجلسة';
  const authDescription = auth.kind === 'loggedOut' ? 'تم إنهاء جلستك. يمكنك تسجيل الدخول مجدداً عند الحاجة.' :
    auth.kind === 'authError' ? 'تعذّر إكمال تسجيل الدخول بأمان. يمكنك المحاولة مرة أخرى.' :
    auth.kind === 'forbidden' ? 'يرجى التواصل مع مسؤول النظام للحصول على صلاحية الوصول.' :
    auth.kind === 'failed' ? auth.message : auth.kind === 'redirecting' ? 'جارٍ الانتقال بأمان. يرجى الانتظار.' : 'نتحقق من صلاحية الوصول إلى سجلات الحضور.';

  return <>
    <a className="skip-link" href="#main-content">الانتقال إلى المحتوى</a>
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand"><img src={logo} alt="شعار صيدليات الأسرة" width="52" height="52" /><div><strong>سجلات الحضور</strong><span>صيدليات الأسرة</span></div></div>
        {auth.kind === 'ready' ? <div className="user-area">
          <div className="user-details"><strong><bdi>{auth.user.name || 'مستخدم النظام'}</bdi></strong><span className="role-chip">{auth.user.role.toUpperCase() === 'ADMIN' ? 'مدير النظام' : 'مستخدم النظام'}</span></div>
          <span className="header-divider" aria-hidden="true" />
          <button className="button button-quiet logout-button" onClick={() => void logout()} disabled={logoutBusy || exportBusy || !online}><Icon name="logout" />{logoutBusy ? 'جارٍ الخروج…' : 'تسجيل الخروج'}</button>
        </div> : <span className="secure-label"><Icon name="shield" />بوابة الحضور</span>}
      </div>
    </header>

    <main id="main-content" className="page" tabIndex={-1}>
      <div className="connection-announcement" role="status" aria-live="polite" aria-atomic="true">{!online && <div className="notice notice-warning"><Icon name="offline" /><span>أنت غير متصل بالإنترنت. تُعرض آخر بيانات محمّلة، ولا يمكن تحديثها حتى يعود الاتصال.</span></div>}</div>
      {!authorized ? <section className="auth-panel" aria-busy={waiting}>
        <div className={`auth-symbol ${waiting ? 'is-waiting' : ''}`}>{waiting ? <span className="spinner" /> : <Icon name={auth.kind === 'loggedOut' ? 'check' : auth.kind === 'forbidden' ? 'shield' : 'warning'} />}</div>
        <span className="eyebrow">صيدليات الأسرة · نظام الحضور</span>
        <h1 ref={stateHeading} tabIndex={-1}>{auth.kind === 'redirecting' ? 'جارٍ الانتقال' : authTitle}</h1>
        <p role="status" aria-live="polite">{authDescription}</p>
        {!waiting && (auth.kind === 'failed' || (auth.kind === 'forbidden' && !markers.authDenied) ? <button className="button button-primary" disabled={!online} onClick={() => { if (!sessionLock.current) { sessionLock.current = true; setSessionRevision(value => value + 1); } }}><Icon name="refresh" />إعادة المحاولة</button> : <button className="button button-primary" disabled={!online} onClick={() => login()}><Icon name="arrow" />{auth.kind === 'authError' ? 'إعادة محاولة تسجيل الدخول' : 'تسجيل الدخول'}</button>)}
      </section> : <>
        <section className="overview" aria-labelledby="page-title">
          <div className="page-heading"><span className="eyebrow"><span className="small-line" />إدارة الحضور والانصراف</span><h1 id="page-title">سجلات الحضور</h1><p>كل بصمة في مكان واحد، لمتابعة أدقّ لفريقك.</p></div>
          <div className="stats">
            <article className="stat-card"><div className="stat-icon sage"><Icon name="calendar" /></div><div><h2>تاريخ أحدث سجل</h2><strong className="stat-date">{list.loaded ? formatDate(list.latestDate) : '—'}</strong><span>بحسب وقت البصمة المحلي</span></div></article>
            <article className="stat-card"><div className="stat-icon peach"><Icon name="records" /></div><div><h2>السجلات المعروضة</h2><strong className="stat-number">{list.loaded ? formatNumber(list.records.length) : '—'}<small> سجل</small></strong><span>من آخر {formatNumber(limit)} سجلاً</span></div></article>
          </div>
        </section>

        {logoutError && <div className="notice notice-error" role="alert"><Icon name="warning" /><span>{logoutError}</span></div>}

        <section className="export-panel" aria-labelledby="export-title">
          <div className="export-intro"><div className="export-icon"><Icon name="download" /></div><div><h2 id="export-title">تحميل السجلات</h2><p>ملف جاهز للمراجعة، من التاريخ المحدد وحتى أحدث سجل متاح.</p></div></div>
          <form onSubmit={event => void exportRecords(event)} className="export-form" aria-busy={exportBusy}>
            <div className="date-field"><label htmlFor="from-date">من تاريخ</label><input id="from-date" type="date" value={from} max={today} required disabled={exportBusy || logoutBusy} aria-invalid={dateInvalid} aria-describedby="date-hint export-feedback" onChange={event => { dateTouched.current = true; setFrom(event.target.value); setExportNotice(null); }} /></div>
            <button type="submit" className="button button-primary" disabled={exportBusy || logoutBusy || !online || !from || dateInvalid}>{exportBusy ? <span className="spinner" /> : <Icon name="download" />}{exportBusy ? 'جارٍ تجهيز الملف…' : 'تحميل السجلات'}</button>
          </form>
          <p id="date-hint" className={`export-hint ${dateInvalid ? 'text-error' : ''}`}>{dateInvalid ? 'اختر تاريخاً صالحاً لا يتجاوز تاريخ اليوم.' : 'يشمل التنزيل جميع السجلات منذ تاريخ البداية، وليس المعروض في الجدول فقط.'}</p>
          <div id="export-feedback" className="export-feedback" aria-live="polite" aria-atomic="true">{exportNotice && <p className={exportNotice.error ? 'text-error' : 'text-success'}><Icon name={exportNotice.error ? 'warning' : 'check'} />{exportNotice.text}</p>}</div>
        </section>

        <section className="records-panel" aria-labelledby="records-title">
          <div className="records-toolbar"><div className="records-heading"><span className="section-mark" aria-hidden="true" /><div><h2 id="records-title">آخر السجلات</h2><p>تفاصيل الحضور والانصراف الواردة من أجهزة البصمة</p></div></div><div className="records-controls"><div className="limit-field"><label htmlFor="records-limit">عرض آخر</label><select id="records-limit" value={limit} disabled={logoutBusy || !online} onChange={event => changeLimit(Number(event.target.value))}><option value={25}>٢٥</option><option value={50}>٥٠</option><option value={100}>١٠٠</option></select></div><button className="button button-outline" disabled={list.loading || logoutBusy || !online} onClick={refresh}><Icon name="refresh" className={list.loading ? 'rotating' : ''} />{list.loading ? 'جارٍ التحديث…' : 'تحديث'}</button></div></div>
          <div className="list-announcement" role="status" aria-live="polite" aria-atomic="true">{list.loading ? 'جارٍ تحميل سجلات الحضور.' : list.message ? '' : list.loaded ? `تم تحميل ${formatNumber(list.records.length)} سجلاً.` : ''}</div>
          {list.message && <div className="notice notice-error list-error" role="alert"><Icon name="warning" /><span>{list.message}{list.loaded && ' البيانات الظاهرة من آخر تحميل ناجح.'}</span><button className="button button-outline" disabled={!online || list.loading || logoutBusy} onClick={refresh}>إعادة المحاولة</button></div>}
          <div className="table-scroll" role="region" aria-label="جدول سجلات الحضور؛ يمكن تمريره أفقياً" tabIndex={0} aria-busy={list.loading}>
            <table><caption className="sr-only">آخر سجلات الحضور والانصراف، مع وقت البصمة والمنطقة الزمنية ووقت استلام السجل.</caption><thead><tr><th scope="col">الموظف</th><th scope="col">الفرع</th><th scope="col">الجهاز</th><th scope="col">وقت البصمة المحلي</th><th scope="col">الحالة</th><th scope="col">المنطقة الزمنية</th><th scope="col">وقت الاستلام<span className="th-secondary">بتوقيت جهازك</span></th></tr></thead><tbody>
              {list.loading && !list.loaded ? <SkeletonRows /> : list.records.map((record, index) => <RecordRow key={`${record.recordKey}-${index}`} record={record} />)}
            </tbody></table>
          </div>
          {!list.loading && !list.message && list.records.length === 0 && <div className="empty-state"><span className="empty-symbol"><Icon name="records" /></span><h3>لا توجد سجلات حتى الآن</h3><p>ستظهر سجلات الحضور هنا عند وصولها من أجهزة البصمة.</p><button className="button button-outline" onClick={refresh} disabled={!online || logoutBusy}><Icon name="refresh" />تحديث السجلات</button></div>}
          {!list.loading && list.message && !list.loaded && <div className="empty-state compact"><span className="empty-symbol"><Icon name="warning" /></span><h3>لم نتمكّن من تحميل السجلات</h3><p>أعد المحاولة من الزر أعلاه بعد التحقق من الاتصال.</p></div>}
          <div className="table-footer"><span><span className={`status-dot ${list.message || !online ? 'muted' : ''}`} aria-hidden="true" />{list.loading ? 'جارٍ جلب أحدث البيانات' : list.message || !online ? 'آخر بيانات متاحة' : 'البيانات محدّثة'}</span><span>{list.loaded ? `${formatNumber(list.records.length)} سجل معروض` : 'بانتظار السجلات'}<span className="footer-separator" aria-hidden="true">·</span>وقت البصمة بحسب منطقة الجهاز</span></div>
        </section>
      </>}
    </main>
    <footer className="page-footer"><span>صيدليات الأسرة</span><span>نظام سجلات الحضور والانصراف</span></footer>
  </>;
}
