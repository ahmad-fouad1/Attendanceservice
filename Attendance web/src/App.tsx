import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, createApiClient, emptyFilters, errorMessage, isAbortError } from './api.ts';
import type { AdminUser, AttendanceRecord, Branch, RecordFilters } from './api.ts';
import { defaultExportDate, formatDate, formatDateNumericNoYear, formatDurationMinutes, formatNumber, formatTime12, isDate, localToday } from './format.ts';
import { Icon } from './Icons.tsx';
import { SignIn } from './SignIn.tsx';
import { BranchesView } from './Branches.tsx';
import { AdminsView } from './Admins.tsx';
import logo from './assets/pharmacy-logo.png';

type AuthState =
  | { kind: 'signedOut'; notice: 'loggedOut' | 'expired' | null }
  | { kind: 'ready'; user: AdminUser };

type View = 'records' | 'branches' | 'accounts';

const views: { id: View; label: string; icon: 'records' | 'branch' | 'users' }[] = [
  { id: 'records', label: 'السجلات', icon: 'records' },
  { id: 'branches', label: 'الفروع والأجهزة', icon: 'branch' },
  { id: 'accounts', label: 'الحسابات', icon: 'users' },
];

type ListState = {
  records: AttendanceRecord[];
  latestDate: string | null;
  loading: boolean;
  loaded: boolean;
  message: string;
};

function RecordRow({ record }: { record: AttendanceRecord }) {
  const duration = (value: number | null) => formatDurationMinutes(value);
  return <tr>
    <td className="attendance-employee-cell">
      <span className={`employee-name ${record.employeeName ? '' : 'unnamed'}`}>{record.employeeName || 'غير مسمّى'}</span>
      <span className="cell-secondary">الرقم: <bdi>{record.employeeId}</bdi></span>
    </td>
    <td className="attendance-branch-cell"><span className="branch-name">{record.branchName}</span><span className="cell-secondary"><bdi>{record.branchId}</bdi></span></td>
    <td className="attendance-date-cell"><span className="date-badge" dir="ltr">{formatDateNumericNoYear(record.attendanceDate)}</span><span className="cell-secondary">وردية {record.shiftNumber}</span></td>
    <td className="attendance-shift-cell"><span className="cell-secondary">بداية <bdi dir="ltr">{formatTime12(record.onDuty)}</bdi></span><span className="cell-secondary">نهاية <bdi dir="ltr">{formatTime12(record.offDuty)}</bdi></span></td>
    <td className="attendance-punch-cell"><div className="punch-pair"><span className="punch-value"><small>حضور</small><bdi dir="ltr">{formatTime12(record.clockIn)}</bdi></span><span className="punch-value punch-out"><small>انصراف</small><bdi dir="ltr">{formatTime12(record.clockOut)}</bdi></span></div></td>
    <td className="attendance-work-cell">
      <table className="work-metrics-table" aria-label="العمل والتأخير">
        <tbody>
          <tr><th scope="col">ATT Time</th><th scope="col">Late</th><th scope="col">Early</th></tr>
          <tr><td dir="ltr">{duration(record.attTimeMinutes)}</td><td dir="ltr">{duration(record.lateMinutes)}</td><td dir="ltr">{duration(record.earlyMinutes)}</td></tr>
        </tbody>
      </table>
    </td>
    <td className="attendance-status-cell"><span className={`state-chip ${record.attStatus === 'COMPLETE_SHIFT' ? 'active' : 'inactive'}`}>{record.attStatus ?? '—'}</span><span className="cell-secondary">Overtime {duration(record.overtimeMinutes)}</span></td>
  </tr>;
}

function SkeletonRows() {
  return <>{Array.from({ length: 5 }, (_, row) => <tr key={row} aria-hidden="true" className="skeleton-row">{Array.from({ length: 7 }, (_, cell) => <td key={cell}><span className={`skeleton skeleton-${cell % 3}`} /></td>)}</tr>)}</>;
}

export function App({ apiOrigin }: { apiOrigin: string }) {
  const api = useMemo(() => createApiClient(apiOrigin), [apiOrigin]);
  const [auth, setAuth] = useState<AuthState>({ kind: 'signedOut', notice: null });
  const [view, setView] = useState<View>('records');
  const tokenRef = useRef<string | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [limit, setLimit] = useState(50);
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<ListState>({ records: [], latestDate: null, loading: true, loaded: false, message: '' });
  const [today, setToday] = useState(() => localToday());
  const [draft, setDraft] = useState<RecordFilters>(emptyFilters);
  const [applied, setApplied] = useState<RecordFilters>(emptyFilters);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchLoad, setBranchLoad] = useState({ loading: false, loaded: false, message: '' });
  const [branchRevision, setBranchRevision] = useState(0);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const mounted = useRef(false);
  const listLock = useRef(true);
  const exportLock = useRef(false);
  const logoutLock = useRef(false);
  const dateInitialized = useRef(false);
  const dateTouched = useRef(false);
  const listController = useRef<AbortController | null>(null);
  const exportController = useRef<AbortController | null>(null);
  const logoutController = useRef<AbortController | null>(null);
  const downloads = useRef(new Map<string, ReturnType<typeof setTimeout>>());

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

  const submitLogin = useCallback(async (phone: string, password: string) => {
    const controller = new AbortController();
    const result = await api.login(phone, password, controller.signal);
    if (!mounted.current) return;
    tokenRef.current = result.accessToken;
    setView('records');
    setAuth({ kind: 'ready', user: result.admin });
  }, [api]);

  const unauthorized = useCallback(() => {
    tokenRef.current = null;
    setAuth({ kind: 'signedOut', notice: 'expired' });
  }, []);

  const accessError = useCallback((error: unknown) => {
    if (!(error instanceof ApiError)) return false;
    if (error.status === 401 || error.status === 403) {
      unauthorized();
      return true;
    }
    return false;
  }, [unauthorized]);

  const authorized = auth.kind === 'ready';
  useEffect(() => {
    if (!authorized) return;
    const token = tokenRef.current;
    if (!token) return;
    const controller = new AbortController();
    listController.current = controller;
    listLock.current = true;
    setList(previous => ({ ...previous, loading: true, message: '' }));
    void api.records(token, limit, applied, controller.signal).then(result => {
      if (!mounted.current || controller.signal.aborted) return;
      setList({ records: result.records, latestDate: result.latestDate, loading: false, loaded: true, message: '' });
      if (!dateInitialized.current) {
        dateInitialized.current = true;
        const initial = dateTouched.current ? '' : defaultExportDate(result.latestDate, localToday());
        if (initial) {
          setDraft(current => ({ ...current, from: initial }));
          setApplied(current => ({ ...current, from: initial }));
        }
      }
    }).catch(error => {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setList(previous => ({ ...previous, loading: false, message: errorMessage(error) }));
    }).finally(() => {
      if (!controller.signal.aborted) listLock.current = false;
    });
    return () => { controller.abort(); if (listController.current === controller) listController.current = null; };
  }, [api, authorized, limit, revision, applied, accessError]);

  useEffect(() => {
    if (!authorized || view !== 'records') return;
    const token = tokenRef.current;
    if (!token) return;
    const controller = new AbortController();
    setBranchLoad(previous => ({ ...previous, loading: true, message: '' }));
    void api.branches(token, controller.signal).then(rows => {
      if (!mounted.current || controller.signal.aborted) return;
      setBranches(rows);
      setBranchLoad({ loading: false, loaded: true, message: '' });
    }).catch(error => {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setBranchLoad(previous => ({ ...previous, loading: false, message: errorMessage(error) }));
    });
    return () => controller.abort();
  }, [api, authorized, view, branchRevision, accessError]);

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

  const dateInvalid = Boolean(
    (draft.from && (!isDate(draft.from) || draft.from > today)) ||
    (draft.to && (!isDate(draft.to) || draft.to > today)) ||
    (draft.from && draft.to && draft.from > draft.to),
  );
  const filtersActive = Boolean(applied.from || applied.to || applied.branchId || applied.employeeId);
  const pendingChanges = draft.from !== applied.from || draft.to !== applied.to || draft.branchId !== applied.branchId || draft.employeeId.trim() !== applied.employeeId;
  const formDisabled = logoutBusy || exportBusy || !online;
  const appliedBranch = branches.find(branch => branch.id === applied.branchId);
  const appliedSummary = [
    applied.from && `من ${formatDate(applied.from)}`,
    applied.to && `إلى ${formatDate(applied.to)}`,
    applied.branchId && `الفرع: ${appliedBranch?.name ?? applied.branchId}`,
    applied.employeeId && `الموظف: ${applied.employeeId}`,
  ].filter(Boolean).join(' · ');

  function submitFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (dateInvalid || formDisabled) return;
    const next: RecordFilters = { from: draft.from, to: draft.to, branchId: draft.branchId, employeeId: draft.employeeId.trim() };
    setDraft(next);
    setExportNotice(null);
    if (next.from === applied.from && next.to === applied.to && next.branchId === applied.branchId && next.employeeId === applied.employeeId) return;
    setApplied(next);
  }

  function clearFilters() {
    if (formDisabled) return;
    dateTouched.current = true;
    setDraft(emptyFilters);
    setApplied(emptyFilters);
    setExportNotice(null);
  }

  async function exportRecords() {
    const token = tokenRef.current;
    if (exportLock.current || logoutLock.current || !online || !token || pendingChanges) return;
    exportLock.current = true;
    setExportBusy(true);
    setExportNotice(null);
    const controller = new AbortController();
    exportController.current = controller;
    try {
      const blob = await api.exportRecords(token, applied, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const timer = setTimeout(() => { URL.revokeObjectURL(url); downloads.current.delete(url); }, 30_000);
      downloads.current.set(url, timer);
      const anchor = document.createElement('a');
      anchor.href = url;
      const name = ['سجلات-الحضور', applied.from || 'بداية', applied.to || 'الكل', applied.branchId,
        applied.employeeId.replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 64)].filter(Boolean).join('-');
      anchor.download = `${name}.csv`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setExportNotice({ text: 'تم تجهيز ملف السجلات للتنزيل.', error: false });
    } catch (error) {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setExportNotice({
        text: error instanceof ApiError && error.status === 404 ? 'لا توجد سجلات مطابقة للتصفية المحددة' : errorMessage(error),
        error: true,
      });
    } finally {
      exportLock.current = false;
      if (mounted.current && !controller.signal.aborted) setExportBusy(false);
      if (exportController.current === controller) exportController.current = null;
    }
  }

  async function logout() {
    const token = tokenRef.current;
    if (logoutLock.current || exportLock.current || !online || !token) return;
    logoutLock.current = true;
    setLogoutBusy(true);
    setLogoutError('');
    const controller = new AbortController();
    logoutController.current = controller;
    try {
      await api.logout(token, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      listController.current?.abort();
      tokenRef.current = null;
      setAuth({ kind: 'signedOut', notice: 'loggedOut' });
    } catch (error) {
      if (!mounted.current || controller.signal.aborted || isAbortError(error)) return;
      if (!accessError(error)) setLogoutError('تعذّر تسجيل الخروج. ' + errorMessage(error));
    } finally {
      logoutLock.current = false;
      if (mounted.current && !controller.signal.aborted) setLogoutBusy(false);
      if (logoutController.current === controller) logoutController.current = null;
    }
  }

  if (auth.kind !== 'ready') {
    return <SignIn onSubmit={submitLogin} notice={auth.notice} online={online} />;
  }

  return <>
    <a className="skip-link" href="#main-content">الانتقال إلى المحتوى</a>
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand"><img src={logo} alt="شعار صيدليات الأسرة" width="52" height="52" /><div><strong>سجلات الحضور</strong><span>صيدليات الأسرة</span></div></div>
        <div className="user-area">
          <div className="user-details"><strong><bdi>{auth.user.name || 'مستخدم النظام'}</bdi></strong><span className="role-chip">مدير النظام</span></div>
          <span className="header-divider" aria-hidden="true" />
          <button className="button button-quiet logout-button" onClick={() => void logout()} disabled={logoutBusy || exportBusy || !online}><Icon name="logout" />{logoutBusy ? 'جارٍ الخروج…' : 'تسجيل الخروج'}</button>
        </div>
      </div>
    </header>

    <nav className="app-nav" aria-label="أقسام النظام">
      <div className="app-nav-inner">
        {views.map(item => <button key={item.id} type="button" className={`app-nav-tab ${view === item.id ? 'active' : ''}`} aria-current={view === item.id ? 'page' : undefined} onClick={() => setView(item.id)}><Icon name={item.icon} />{item.label}</button>)}
      </div>
    </nav>

    <main id="main-content" className="page" tabIndex={-1}>
      <div className="connection-announcement" role="status" aria-live="polite" aria-atomic="true">{!online && <div className="notice notice-warning"><Icon name="offline" /><span>أنت غير متصل بالإنترنت. تُعرض آخر بيانات محمّلة، ولا يمكن تحديثها حتى يعود الاتصال.</span></div>}</div>

      {logoutError && <div className="notice notice-error" role="alert"><Icon name="warning" /><span>{logoutError}</span></div>}

      {view === 'records' && <>
      <section className="overview" aria-labelledby="page-title">
        <div className="page-heading"><span className="eyebrow"><span className="small-line" />إدارة الحضور والانصراف</span><h1 id="page-title">سجلات الحضور</h1><p>كل بصمة في مكان واحد، لمتابعة أدقّ لفريقك.</p></div>
        <div className="stats">
          <article className="stat-card"><div className="stat-icon sage"><Icon name="calendar" /></div><div><h2>{filtersActive ? 'تاريخ أحدث سجل مطابق' : 'تاريخ أحدث سجل'}</h2><strong className="stat-date" dir="ltr">{list.loaded ? formatDateNumericNoYear(list.latestDate) : '—'}</strong><span>بحسب وقت البصمة المحلي</span></div></article>
          <article className="stat-card"><div className="stat-icon peach"><Icon name="records" /></div><div><h2>السجلات المعروضة</h2><strong className="stat-number">{list.loaded ? formatNumber(list.records.length) : '—'}<small> سجل</small></strong><span>من آخر {formatNumber(limit)} سجلاً{filtersActive ? ' مطابقاً للتصفية' : ''}</span></div></article>
        </div>
      </section>

      <section className="records-panel filter-panel" aria-labelledby="filter-title">
        <div className="records-toolbar">
          <div className="records-heading"><span className="section-mark" aria-hidden="true" /><div><h2 id="filter-title">تصفية السجلات</h2><p>تُطبَّق التصفية على الجدول وعلى ملف التحميل معاً</p></div></div>
        </div>
        <form className="management-form filter-form" onSubmit={submitFilters} aria-busy={list.loading}>
          <div className="management-fields">
            <div className="management-field"><label htmlFor="filter-from">من تاريخ</label><input id="filter-from" type="date" value={draft.from} max={today} disabled={formDisabled} aria-invalid={dateInvalid} aria-describedby="filter-hint" onChange={event => { dateTouched.current = true; setDraft({ ...draft, from: event.target.value }); setExportNotice(null); }} /></div>
            <div className="management-field"><label htmlFor="filter-to">إلى تاريخ</label><input id="filter-to" type="date" value={draft.to} max={today} disabled={formDisabled} aria-invalid={dateInvalid} aria-describedby="filter-hint" onChange={event => { setDraft({ ...draft, to: event.target.value }); setExportNotice(null); }} /></div>
            <div className="management-field"><label htmlFor="filter-branch">الفرع</label><select id="filter-branch" value={draft.branchId} disabled={formDisabled || branchLoad.loading} onChange={event => { setDraft({ ...draft, branchId: event.target.value }); setExportNotice(null); }}><option value="">كل الفروع</option>{branches.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></div>
            <div className="management-field"><label htmlFor="filter-employee">رقم الموظف</label><input id="filter-employee" value={draft.employeeId} maxLength={128} placeholder="فارغ = كل الموظفين" disabled={formDisabled} onChange={event => { setDraft({ ...draft, employeeId: event.target.value }); setExportNotice(null); }} /></div>
            <button type="submit" className="button button-primary" disabled={formDisabled || dateInvalid}><Icon name="check" />تطبيق التصفية</button>
            <button type="button" className="button button-outline" disabled={formDisabled || (!filtersActive && !pendingChanges)} onClick={clearFilters}><Icon name="close" />مسح التصفية</button>
          </div>
          <p id="filter-hint" className={`management-hint ${dateInvalid ? 'text-error' : ''}`}>{dateInvalid ? 'اختر تاريخاً صالحاً لا يتجاوز تاريخ اليوم.' : pendingChanges ? 'اضغط «تطبيق التصفية» لتحديث الجدول وملف التحميل.' : filtersActive ? `التصفية المطبّقة: ${appliedSummary}` : 'اترك الحقول فارغة لعرض كل السجلات.'}</p>
        </form>
        {branchLoad.message && <div className="notice notice-error management-notice" role="alert"><Icon name="warning" /><span>تعذّر تحميل قائمة الفروع. {branchLoad.message}</span><button type="button" className="button button-outline" disabled={formDisabled || branchLoad.loading} onClick={() => setBranchRevision(value => value + 1)}>إعادة المحاولة</button></div>}
      </section>

      <section className="export-panel" aria-labelledby="export-title">
        <div className="export-intro"><div className="export-icon"><Icon name="download" /></div><div><h2 id="export-title">تحميل السجلات</h2><p>ملف جاهز للمراجعة بحسب التصفية المطبّقة أعلاه.</p></div></div>
        <div className="export-form">
          <button type="button" className="button button-primary" onClick={() => void exportRecords()} disabled={formDisabled || pendingChanges} aria-describedby="export-hint export-feedback">{exportBusy ? <span className="spinner" /> : <Icon name="download" />}{exportBusy ? 'جارٍ تجهيز الملف…' : 'تحميل السجلات'}</button>
        </div>
        <p id="export-hint" className="export-hint">{pendingChanges ? 'طبّق التصفية أولاً ليستخدم الملف القيم الجديدة.' : filtersActive ? 'يشمل التنزيل جميع السجلات المطابقة للتصفية، وليس المعروض في الجدول فقط.' : 'يشمل التنزيل جميع السجلات المسجلة، وليس المعروض في الجدول فقط.'}</p>
        <div id="export-feedback" className="export-feedback" aria-live="polite" aria-atomic="true">{exportNotice && <p className={exportNotice.error ? 'text-error' : 'text-success'}><Icon name={exportNotice.error ? 'warning' : 'check'} />{exportNotice.text}</p>}</div>
      </section>

      <section className="records-panel" aria-labelledby="records-title">
        <div className="records-toolbar"><div className="records-heading"><span className="section-mark" aria-hidden="true" /><div><h2 id="records-title">آخر السجلات</h2><p>تفاصيل الحضور والانصراف الواردة من أجهزة البصمة</p></div></div><div className="records-controls"><div className="limit-field"><label htmlFor="records-limit">عرض آخر</label><select id="records-limit" value={limit} disabled={logoutBusy || !online} onChange={event => changeLimit(Number(event.target.value))}><option value={25}>٢٥</option><option value={50}>٥٠</option><option value={100}>١٠٠</option></select></div><button className="button button-outline" disabled={list.loading || logoutBusy || !online} onClick={refresh}><Icon name="refresh" className={list.loading ? 'rotating' : ''} />{list.loading ? 'جارٍ التحديث…' : 'تحديث'}</button></div></div>
        <div className="list-announcement" role="status" aria-live="polite" aria-atomic="true">{list.loading ? 'جارٍ تحميل سجلات الحضور.' : list.message ? '' : list.loaded ? `تم تحميل ${formatNumber(list.records.length)} سجلاً${filtersActive ? ' مطابقاً للتصفية' : ''}.` : ''}</div>
        {list.message && <div className="notice notice-error list-error" role="alert"><Icon name="warning" /><span>{list.message}{list.loaded && ' البيانات الظاهرة من آخر تحميل ناجح.'}</span><button className="button button-outline" disabled={!online || list.loading || logoutBusy} onClick={refresh}>إعادة المحاولة</button></div>}
        <div className="table-scroll" role="region" aria-label="جدول سجلات الحضور؛ يمكن تمريره أفقياً" tabIndex={0} aria-busy={list.loading}>
          <table className="attendance-table"><caption className="sr-only">ملخص الحضور اليومي حسب الموظف والوردية.</caption><thead><tr><th scope="col">الموظف</th><th scope="col">الفرع</th><th scope="col">التاريخ</th><th scope="col">الوردية</th><th scope="col">الحضور والانصراف</th><th scope="col">العمل والتأخير</th><th scope="col">الحالة</th></tr></thead><tbody>
            {list.loading && !list.loaded ? <SkeletonRows /> : list.records.map((record, index) => <RecordRow key={`${record.recordKey}-${index}`} record={record} />)}
          </tbody></table>
        </div>
        {!list.loading && !list.message && list.records.length === 0 && <div className="empty-state"><span className="empty-symbol"><Icon name="records" /></span><h3>{filtersActive ? 'لا توجد سجلات مطابقة للتصفية' : 'لا توجد سجلات حتى الآن'}</h3><p>{filtersActive ? 'جرّب تغيير التاريخ أو الفرع أو رقم الموظف، أو امسح التصفية لعرض كل السجلات.' : 'ستظهر سجلات الحضور هنا عند وصولها من أجهزة البصمة.'}</p>{filtersActive
          ? <button className="button button-outline" onClick={clearFilters} disabled={formDisabled}><Icon name="close" />مسح التصفية</button>
          : <button className="button button-outline" onClick={refresh} disabled={!online || logoutBusy}><Icon name="refresh" />تحديث السجلات</button>}</div>}
        {!list.loading && list.message && !list.loaded && <div className="empty-state compact"><span className="empty-symbol"><Icon name="warning" /></span><h3>لم نتمكّن من تحميل السجلات</h3><p>أعد المحاولة من الزر أعلاه بعد التحقق من الاتصال.</p></div>}
        <div className="table-footer"><span><span className={`status-dot ${list.message || !online ? 'muted' : ''}`} aria-hidden="true" />{list.loading ? 'جارٍ جلب أحدث البيانات' : list.message || !online ? 'آخر بيانات متاحة' : 'البيانات محدّثة'}</span><span>{list.loaded ? `${formatNumber(list.records.length)} سجل معروض` : 'بانتظار السجلات'}<span className="footer-separator" aria-hidden="true">·</span>البيانات اليومية بحسب الوردية</span></div>
      </section>
      </>}

      {view === 'branches' && <BranchesView api={api} token={tokenRef.current ?? ''} online={online} onUnauthorized={unauthorized} />}
      {view === 'accounts' && <AdminsView api={api} token={tokenRef.current ?? ''} online={online} onUnauthorized={unauthorized} />}
    </main>
    <footer className="page-footer"><span>صيدليات الأسرة</span><span>نظام سجلات الحضور والانصراف</span></footer>
  </>;
}
