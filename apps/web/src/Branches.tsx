import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, errorMessage, isAbortError } from './api.ts';
import type { ApiClient, Branch, BranchShiftInput, Device } from './api.ts';
import { formatNumber, formatReceived } from './format.ts';
import { Icon } from './Icons.tsx';

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type Load = { loading: boolean; loaded: boolean; message: string };
const initialLoad: Load = { loading: true, loaded: false, message: '' };
const defaultShifts: BranchShiftInput = {
  shift1OnDuty: '01:00', shift1OffDuty: '09:00',
  shift2OnDuty: '09:00', shift2OffDuty: '17:00',
  shift3OnDuty: '17:00', shift3OffDuty: '01:00',
};
const shiftGroups = [
  { number: 1, onDuty: 'shift1OnDuty', offDuty: 'shift1OffDuty' },
  { number: 2, onDuty: 'shift2OnDuty', offDuty: 'shift2OffDuty' },
  { number: 3, onDuty: 'shift3OnDuty', offDuty: 'shift3OffDuty' },
] as const;

type ActionNotice = { text: string; error: boolean } | null;

function unauthorized(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

function failureText(error: unknown, messages: Record<string, string>): string {
  if (error instanceof ApiError && error.code && messages[error.code]) return messages[error.code];
  if (error instanceof ApiError && error.status === 400) return 'تحقق من القيم المدخلة ثم أعد المحاولة.';
  return errorMessage(error);
}

function looksLikeIp(value: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) {
    return value.split('.').every((part) => Number(part) <= 255);
  }
  return /^[0-9a-fA-F:]+$/.test(value) && value.includes(':') && value.length <= 45;
}

export function BranchesView({ api, token, online, onUnauthorized }: {
  api: ApiClient;
  token: string;
  online: boolean;
  onUnauthorized: () => void;
}) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchLoad, setBranchLoad] = useState<Load>(initialLoad);
  const [selected, setSelected] = useState('');
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceLoad, setDeviceLoad] = useState<Load>({ loading: false, loaded: false, message: '' });
  const [branchForm, setBranchForm] = useState({ id: '', name: '', ...defaultShifts });
  const [deviceForm, setDeviceForm] = useState({ id: '', model: '', ipAddress: '' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<ActionNotice>(null);
  const [deviceNotice, setDeviceNotice] = useState<ActionNotice>(null);
  const [created, setCreated] = useState<{ branch: Branch; token: string | null } | null>(null);
  const [rotated, setRotated] = useState<{ branchName: string; deviceId: string; token: string } | null>(null);
  const [shiftDialog, setShiftDialog] = useState<{ branch: Branch; values: BranchShiftInput; loading: boolean; error: string } | null>(null);
  const [copyNotice, setCopyNotice] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(() => {
    if (branchLoad.loading) return;
    setBranchLoad(previous => ({ ...previous, loading: true, message: '' }));
    setRevision(value => value + 1);
  }, [branchLoad.loading]);

  useEffect(() => {
    const controller = new AbortController();
    setBranchLoad(previous => ({ ...previous, loading: true, message: '' }));
    void api.branches(token, controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setBranches(rows);
      setBranchLoad({ loading: false, loaded: true, message: '' });
      setSelected(current => rows.some(branch => branch.id === current) ? current : rows[0]?.id ?? '');
    }).catch(error => {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (unauthorized(error)) { onUnauthorized(); return; }
      setBranchLoad({ loading: false, loaded: false, message: errorMessage(error) });
    });
    return () => controller.abort();
  }, [api, token, revision, onUnauthorized]);

  useEffect(() => {
    if (!selected) {
      setDevices([]);
      setDeviceLoad({ loading: false, loaded: true, message: '' });
      return;
    }
    const controller = new AbortController();
    setDevices([]);
    setDeviceLoad({ loading: true, loaded: false, message: '' });
    void api.devices(token, selected, controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setDevices(rows);
      setDeviceLoad({ loading: false, loaded: true, message: '' });
    }).catch(error => {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (unauthorized(error)) { onUnauthorized(); return; }
      setDeviceLoad({ loading: false, loaded: false, message: errorMessage(error) });
    });
    return () => controller.abort();
  }, [api, token, selected, revision, onUnauthorized]);

  function report(error: unknown, messages: Record<string, string>): void {
    if (unauthorized(error)) { onUnauthorized(); return; }
    setNotice({ text: failureText(error, messages), error: true });
  }

  function reportDevice(error: unknown, messages: Record<string, string>): void {
    if (unauthorized(error)) { onUnauthorized(); return; }
    setDeviceNotice({ text: failureText(error, messages), error: true });
  }

  async function addBranch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !online) return;
    const id = branchForm.id.trim();
    const name = branchForm.name.trim();
    if (!identifierPattern.test(id)) {
      setNotice({ text: 'معرّف الفرع يجب أن يبدأ بحرف أو رقم ويتكوّن من حروف أو أرقام أو _ أو - (حتى 64 حرفاً).', error: true });
      return;
    }
    if (!name || name.length > 128) {
      setNotice({ text: 'اسم الفرع مطلوب وبحد أقصى 128 حرفاً.', error: true });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const { id: _id, name: _name, ...shifts } = branchForm;
      const result = await api.createBranch(token, { id, name, ...shifts }, new AbortController().signal);
      if (!mounted.current) return;
      setCreated({ branch: result.branch, token: result.apiToken });
      setCopyNotice('');
      setBranchForm({ id: '', name: '', ...defaultShifts });
      setSelected(result.branch.id);
      setRevision(value => value + 1);
      setNotice({ text: 'تمت إضافة الفرع بنجاح.', error: false });
    } catch (error) {
      if (!mounted.current) return;
      report(error, {
        BRANCH_EXISTS: 'يوجد فرع بهذا المعرّف بالفعل.',
        API_TOKEN_IN_USE: 'مفتاح الاتصال المولّد مستخدم بالفعل؛ أعد المحاولة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function addDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !online || !selected) return;
    const id = deviceForm.id.trim();
    const model = deviceForm.model.trim();
    const ipAddress = deviceForm.ipAddress.trim();
    if (!identifierPattern.test(id)) {
      setDeviceNotice({ text: 'معرّف الجهاز يجب أن يبدأ بحرف أو رقم ويتكوّن من حروف أو أرقام أو _ أو - (حتى 64 حرفاً).', error: true });
      return;
    }
    if (!model || model.length > 128) {
      setDeviceNotice({ text: 'موديل الجهاز مطلوب وبحد أقصى 128 حرفاً.', error: true });
      return;
    }
    if (!looksLikeIp(ipAddress)) {
      setDeviceNotice({ text: 'أدخل عنوان IP صالحاً (IPv4 أو IPv6).', error: true });
      return;
    }
    setBusy(true);
    setDeviceNotice(null);
    try {
      await api.createDevice(token, selected, { id, model, ipAddress }, new AbortController().signal);
      if (!mounted.current) return;
      setDeviceForm({ id: '', model: '', ipAddress: '' });
      setRevision(value => value + 1);
      setDeviceNotice({ text: 'تمت إضافة الجهاز بنجاح.', error: false });
    } catch (error) {
      if (!mounted.current) return;
      reportDevice(error, {
        DEVICE_EXISTS: 'يوجد جهاز بهذا المعرّف في الفرع نفسه.',
        BRANCH_NOT_FOUND: 'لم يعد الفرع موجوداً. حدّث القائمة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function removeBranch(id: string) {
    if (busy || !online) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteBranch(token, id, new AbortController().signal);
      if (!mounted.current) return;
      setConfirming(null);
      if (created?.branch.id === id) setCreated(null);
      if (selected === id) setSelected('');
      setRevision(value => value + 1);
      setNotice({ text: 'تم حذف الفرع.', error: false });
    } catch (error) {
      if (!mounted.current) return;
      setConfirming(null);
      report(error, {
        BRANCH_HAS_DEVICES: 'لا يمكن حذف الفرع لاحتوائه على أجهزة. احذف الأجهزة أولاً.',
        BRANCH_IN_USE: 'الفرع مرتبط بحسابات مديرين.',
        BRANCH_NOT_FOUND: 'لم يعد الفرع موجوداً. حدّث القائمة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function removeDevice(id: string) {
    if (busy || !online || !selected) return;
    setBusy(true);
    setDeviceNotice(null);
    try {
      await api.deleteDevice(token, selected, id, new AbortController().signal);
      if (!mounted.current) return;
      setConfirming(null);
      setRevision(value => value + 1);
      setDeviceNotice({ text: 'تم حذف الجهاز.', error: false });
    } catch (error) {
      if (!mounted.current) return;
      setConfirming(null);
      reportDevice(error, {
        DEVICE_HAS_RECORDS: 'لا يمكن حذف الجهاز لوجود سجلات حضور مرتبطة به.',
        DEVICE_NOT_FOUND: 'لم يعد الجهاز موجوداً. حدّث القائمة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function rotateDeviceToken(device: Device) {
    if (busy || !online || !selected) return;
    setBusy(true);
    setDeviceNotice(null);
    try {
      const newToken = await api.rotateDeviceToken(token, selected, device.id, new AbortController().signal);
      if (!mounted.current) return;
      setConfirming(null);
      setCreated(null);
      setRotated({
        branchName: branches.find(branch => branch.id === selected)?.name ?? selected,
        deviceId: device.id,
        token: newToken,
      });
      setCopyNotice('');
    } catch (error) {
      if (!mounted.current) return;
      setConfirming(null);
      reportDevice(error, {
        DEVICE_NOT_FOUND: 'لم يعد الجهاز موجوداً. حدّث القائمة.',
        API_TOKEN_IN_USE: 'مفتاح الاتصال الجديد مستخدم بالفعل؛ أعد المحاولة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function copyToken() {
    const value = created?.token;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopyNotice('تم نسخ مفتاح الاتصال.');
    } catch {
      setCopyNotice('تعذّر النسخ تلقائياً؛ حدّد النص وانسخه يدوياً.');
    }
  }

  async function copyRotatedToken() {
    if (!rotated) return;
    try {
      await navigator.clipboard.writeText(rotated.token);
      setCopyNotice('تم نسخ مفتاح الاتصال الجديد.');
    } catch {
      setCopyNotice('تعذّر النسخ تلقائياً؛ حدّد النص وانسخه يدوياً.');
    }
  }

  async function openShiftDialog(branch: Branch) {
    setShiftDialog({ branch, values: defaultShifts, loading: true, error: '' });
    try {
      const rows = await api.shifts(token, branch.id, new AbortController().signal);
      setShiftDialog(current => current?.branch.id !== branch.id ? current : {
        branch, loading: false, error: '', values: {
          shift1OnDuty: rows[0]?.onDuty ?? defaultShifts.shift1OnDuty,
          shift1OffDuty: rows[0]?.offDuty ?? defaultShifts.shift1OffDuty,
          shift2OnDuty: rows[1]?.onDuty ?? defaultShifts.shift2OnDuty,
          shift2OffDuty: rows[1]?.offDuty ?? defaultShifts.shift2OffDuty,
          shift3OnDuty: rows[2]?.onDuty ?? defaultShifts.shift3OnDuty,
          shift3OffDuty: rows[2]?.offDuty ?? defaultShifts.shift3OffDuty,
        },
      });
    } catch (error) {
      setShiftDialog(current => current?.branch.id !== branch.id ? current : {
        ...current, loading: false, error: failureText(error, {}),
      });
      if (unauthorized(error)) onUnauthorized();
    }
  }

  async function saveShiftDialog(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shiftDialog || busy || !online || shiftDialog.loading) return;
    setBusy(true);
    try {
      await api.updateShifts(token, shiftDialog.branch.id, shiftDialog.values, new AbortController().signal);
      setShiftDialog(null);
      setNotice({ text: `تم حفظ ورديات ${shiftDialog.branch.name}.`, error: false });
    } catch (error) {
      if (unauthorized(error)) onUnauthorized();
      setShiftDialog(current => current ? { ...current, error: failureText(error, {}) } : null);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const selectedBranch = branches.find(branch => branch.id === selected) ?? null;
  const formDisabled = busy || !online;

  return <div className="management-stack">
    <section className="records-panel" aria-labelledby="branches-title">
      <div className="records-toolbar">
        <div className="records-heading"><span className="section-mark" aria-hidden="true" /><div><h2 id="branches-title">الفروع</h2><p>أضف فروع الصيدلية واحذف الفروع غير المستخدمة</p></div></div>
        <div className="records-controls"><button className="button button-outline" type="button" disabled={branchLoad.loading || formDisabled} onClick={refresh}><Icon name="refresh" className={branchLoad.loading ? 'rotating' : ''} />{branchLoad.loading ? 'جارٍ التحديث…' : 'تحديث'}</button></div>
      </div>

      {branchLoad.message && <div className="notice notice-error list-error" role="alert"><Icon name="warning" /><span>{branchLoad.message}</span><button className="button button-outline" type="button" disabled={formDisabled || branchLoad.loading} onClick={refresh}>إعادة المحاولة</button></div>}

      <form className="management-form" onSubmit={event => void addBranch(event)} aria-busy={busy}>
        <div className="management-fields">
          <div className="management-field"><label htmlFor="branch-id">معرّف الفرع</label><input id="branch-id" dir="ltr" value={branchForm.id} maxLength={64} placeholder="branch-main" disabled={formDisabled} onChange={event => setBranchForm({ ...branchForm, id: event.target.value })} /></div>
          <div className="management-field"><label htmlFor="branch-name">اسم الفرع</label><input id="branch-name" value={branchForm.name} maxLength={128} placeholder="الفرع الرئيسي" disabled={formDisabled} onChange={event => setBranchForm({ ...branchForm, name: event.target.value })} /></div>
          <button className="button button-primary" type="submit" disabled={formDisabled || !branchForm.id || !branchForm.name}>{busy ? <span className="spinner" /> : <Icon name="branch" />}إضافة فرع</button>
        </div>
        <fieldset className="shift-editor">
          <legend>مواعيد الورديات</legend>
          <p className="management-hint">حدد وقت البداية والنهاية لكل وردية. يمكنك استخدام المواعيد الافتراضية أو تعديلها قبل إنشاء الفرع.</p>
          <div className="shift-editor-grid">{shiftGroups.map(group => {
            const onDuty = group.onDuty as keyof BranchShiftInput;
            const offDuty = group.offDuty as keyof BranchShiftInput;
            return <section className="shift-card" key={group.number} aria-label={`الوردية ${group.number}`}>
              <h3><span>{group.number}</span> الوردية {group.number}</h3>
              <div className="shift-card-times">
                <div className="management-field"><label htmlFor={`new-${onDuty}`}>من</label><input id={`new-${onDuty}`} type="time" dir="ltr" value={branchForm[onDuty]} disabled={formDisabled} onChange={event => setBranchForm({ ...branchForm, [onDuty]: event.target.value })} /></div>
                <div className="management-field"><label htmlFor={`new-${offDuty}`}>إلى</label><input id={`new-${offDuty}`} type="time" dir="ltr" value={branchForm[offDuty]} disabled={formDisabled} onChange={event => setBranchForm({ ...branchForm, [offDuty]: event.target.value })} /></div>
              </div>
            </section>;
          })}</div>
        </fieldset>
        <p className="management-hint">يُولَّد مفتاح اتصال جديد للفرع ويُعرض مرة واحدة بعد الإضافة.</p>
      </form>

      {created && <div className="token-panel" role="status">
        <div className="token-heading"><Icon name="shield" /><div><strong>مفتاح اتصال {created.branch.name}</strong><p>يُستخدم في إعداد جهاز البصمة. لن يُعرض مرة أخرى بعد مغادرة الصفحة.</p></div></div>
        {created.token ? <div className="token-value"><code dir="ltr">{created.token}</code><button className="button button-outline" type="button" onClick={() => void copyToken()}><Icon name="copy" />نسخ</button></div> : <p className="management-hint">تم إنشاء الفرع بمفتاح قدّمه مسؤول آخر.</p>}
        {copyNotice && <p className="token-feedback" role="status">{copyNotice}</p>}
        <button className="token-dismiss" type="button" onClick={() => { setCreated(null); setCopyNotice(''); }}>إغلاق<Icon name="close" /></button>
      </div>}

      {notice && <div className={`notice ${notice.error ? 'notice-error' : 'notice-success'} management-notice`} role={notice.error ? 'alert' : 'status'}><Icon name={notice.error ? 'warning' : 'check'} /><span>{notice.text}</span></div>}

      {branchLoad.loading && !branchLoad.loaded ? <div className="empty-state compact" role="status"><span className="spinner" /><p>جارٍ تحميل الفروع…</p></div> : <div className="table-scroll" role="region" aria-label="جدول الفروع" tabIndex={0}>
        <table className="management-table"><caption className="sr-only">الفروع المسجلة مع عدد الأجهزة والسجلات.</caption>
          <thead><tr><th scope="col">الفرع</th><th scope="col">المعرّف</th><th scope="col">الأجهزة</th><th scope="col">السجلات</th><th scope="col">إجراء</th></tr></thead>
          <tbody>{branches.map(branch => <tr key={branch.id}>
            <td><span className="branch-name">{branch.name}</span></td>
            <td><bdi className="device-id">{branch.id}</bdi></td>
            <td>{formatNumber(branch.deviceCount)}</td>
            <td>{formatNumber(branch.recordCount)}</td>
            <td className="row-actions"><button className="button button-outline" type="button" disabled={formDisabled || busy} onClick={() => void openShiftDialog(branch)}>تعديل الورديات</button>{confirming === `branch:${branch.id}`
              ? <><button className="button button-danger" type="button" disabled={formDisabled} onClick={() => void removeBranch(branch.id)}>تأكيد الحذف</button><button className="button button-outline" type="button" disabled={busy} onClick={() => setConfirming(null)}>إلغاء</button></>
              : <button className="button button-outline danger-text" type="button" disabled={formDisabled || branchLoad.loading} onClick={() => setConfirming(`branch:${branch.id}`)}><Icon name="trash" />حذف</button>}</td>
          </tr>)}</tbody>
        </table>
      </div>}

      {!branchLoad.loading && branchLoad.loaded && !branchLoad.message && branches.length === 0 && <div className="empty-state compact"><span className="empty-symbol"><Icon name="branch" /></span><h3>لا توجد فروع بعد</h3><p>أضف الفرع الأول من النموذج أعلاه لبدء تسجيل الأجهزة.</p></div>}
    </section>

    {shiftDialog && <div className="shift-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) setShiftDialog(null); }}>
      <section className="shift-dialog" role="dialog" aria-modal="true" aria-labelledby="shift-dialog-title">
        <header className="shift-dialog-header"><div><h2 id="shift-dialog-title">ورديات {shiftDialog.branch.name}</h2><p>عدّل وقت بداية ونهاية كل وردية.</p></div><button className="icon-button" type="button" aria-label="إغلاق" disabled={busy} onClick={() => setShiftDialog(null)}><Icon name="close" /></button></header>
        <form onSubmit={event => void saveShiftDialog(event)}>
          {shiftDialog.loading ? <div className="empty-state compact"><span className="spinner" /><p>جارٍ تحميل الورديات…</p></div> : <>
            {shiftDialog.error && <div className="notice notice-error" role="alert"><Icon name="warning" /><span>{shiftDialog.error}</span></div>}
            <div className="shift-editor-grid">{shiftGroups.map(group => {
              const onDuty = group.onDuty as keyof BranchShiftInput;
              const offDuty = group.offDuty as keyof BranchShiftInput;
              return <section className="shift-card" key={`dialog-${group.number}`}>
                <h3><span>{group.number}</span> الوردية {group.number}</h3>
                <div className="shift-card-times">
                  <div className="management-field"><label htmlFor={`dialog-${onDuty}`}>من</label><input id={`dialog-${onDuty}`} type="time" dir="ltr" required value={shiftDialog.values[onDuty]} disabled={busy} onChange={event => setShiftDialog({ ...shiftDialog, values: { ...shiftDialog.values, [onDuty]: event.target.value } })} /></div>
                  <div className="management-field"><label htmlFor={`dialog-${offDuty}`}>إلى</label><input id={`dialog-${offDuty}`} type="time" dir="ltr" required value={shiftDialog.values[offDuty]} disabled={busy} onChange={event => setShiftDialog({ ...shiftDialog, values: { ...shiftDialog.values, [offDuty]: event.target.value } })} /></div>
                </div>
              </section>;
            })}</div>
          </>}
          <footer className="shift-dialog-footer"><button className="button button-outline" type="button" disabled={busy} onClick={() => setShiftDialog(null)}>إلغاء</button><button className="button button-primary" type="submit" disabled={busy || shiftDialog.loading}>{busy ? <span className="spinner" /> : null}حفظ التغييرات</button></footer>
        </form>
      </section>
    </div>}

    <section className="records-panel device-management-panel" aria-labelledby="devices-title">
      <div className="records-toolbar device-management-toolbar">
        <div className="records-heading"><span className="section-mark" aria-hidden="true" /><div><h2 id="devices-title">أجهزة البصمة</h2><p>إعداد جهاز الفرع وإدارة مفتاح الاتصال به</p></div></div>
        <div className="device-branch-control"><label htmlFor="branch-select">الفرع المحدد</label><select id="branch-select" className="branch-select" value={selected} disabled={formDisabled || branches.length === 0} onChange={event => { setConfirming(null); setDeviceNotice(null); setSelected(event.target.value); }}>{branches.length === 0 ? <option value="">لا توجد فروع</option> : branches.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></div>
      </div>

      {deviceNotice && <div className={`notice ${deviceNotice.error ? 'notice-error' : 'notice-success'} management-notice`} role={deviceNotice.error ? 'alert' : 'status'}><Icon name={deviceNotice.error ? 'warning' : 'check'} /><span>{deviceNotice.text}</span></div>}

      {rotated && <div className="token-panel token-panel-warning" role="status">
        <div className="token-heading"><Icon name="shield" /><div><strong>مفتاح API جديد لجهاز {rotated.deviceId} — {rotated.branchName}</strong><p>أُلغي المفتاح السابق فوراً. على جهاز الفرع، أعد تشغيل AttendanceAgent Setup واختر Replace ثم أدخل المفتاح الجديد. السجلات المعلّقة تبقى محفوظة حتى يستأنف الرفع.</p></div></div>
        <div className="token-value"><code dir="ltr">{rotated.token}</code><button className="button button-outline" type="button" onClick={() => void copyRotatedToken()}><Icon name="copy" />نسخ</button></div>
        {copyNotice && <p className="token-feedback" role="status">{copyNotice}</p>}
        <button className="token-dismiss" type="button" onClick={() => { setRotated(null); setCopyNotice(''); }}>إغلاق<Icon name="close" /></button>
      </div>}

      {selectedBranch && <div className="device-branch-summary">
        <span className="device-branch-summary-icon"><Icon name="branch" /></span>
        <div className="device-branch-summary-copy"><span>إدارة أجهزة</span><strong>{selectedBranch.name}</strong></div>
        <p>سجّل جهاز البصمة لهذا الفرع، ثم أدر عنوانه ومفتاح رفع السجلات من بطاقة الجهاز.</p>
        {deviceLoad.loaded && !deviceLoad.message && <span className={`device-count-chip ${devices.length ? 'has-device' : ''}`}>{devices.length ? 'جهاز مسجل' : 'لا يوجد جهاز'}</span>}
      </div>}

      {deviceLoad.message && <div className="notice notice-error list-error" role="alert"><Icon name="warning" /><span>{deviceLoad.message}</span><button className="button button-outline" type="button" disabled={formDisabled || deviceLoad.loading} onClick={refresh}>إعادة المحاولة</button></div>}

      {!selected && branchLoad.loading && !branchLoad.loaded && <div className="device-loading-state" role="status"><span className="spinner" /><span>جارٍ تحميل الفروع…</span></div>}

      {!selected && branchLoad.loaded && branches.length === 0 && <div className="device-empty-state"><span className="device-empty-icon"><Icon name="branch" /></span><h3>أضف فرعاً أولاً</h3><p>بعد إضافة الفرع من القسم أعلاه، يمكنك تسجيل جهاز البصمة وربط سجلاته به.</p></div>}

      {!selected && branchLoad.loaded && branches.length > 0 && <div className="device-empty-state"><span className="device-empty-icon"><Icon name="branch" /></span><h3>ابدأ باختيار فرع</h3><p>اختر فرعاً من القائمة لعرض جهاز البصمة أو تسجيل جهاز جديد.</p></div>}

      {selected && deviceLoad.loading && !deviceLoad.loaded && <div className="device-loading-state" role="status"><span className="spinner" /><span>جارٍ تحميل جهاز الفرع…</span></div>}

      {selected && deviceLoad.loaded && !deviceLoad.message && devices.length === 0 && <form className="device-create-card" onSubmit={event => void addDevice(event)} aria-busy={busy}>
        <div className="device-create-heading"><span className="device-create-icon"><Icon name="devices" /></span><div><span className="device-step-label">إعداد أول مرة</span><h3>تسجيل جهاز بصمة</h3><p>أدخل بيانات الجهاز المتصل بهذا الفرع. يمكنك إنشاء جهاز واحد لكل فرع.</p></div></div>
        <div className="device-create-fields">
          <div className="management-field"><label htmlFor="device-id">معرّف الجهاز</label><input id="device-id" dir="ltr" value={deviceForm.id} maxLength={64} placeholder="K30-BRANCH-01" disabled={formDisabled} onChange={event => setDeviceForm({ ...deviceForm, id: event.target.value })} /></div>
          <div className="management-field"><label htmlFor="device-model">الموديل</label><input id="device-model" value={deviceForm.model} maxLength={128} placeholder="ZKTeco K30" disabled={formDisabled} onChange={event => setDeviceForm({ ...deviceForm, model: event.target.value })} /></div>
          <div className="management-field"><label htmlFor="device-ip">عنوان IP</label><input id="device-ip" dir="ltr" value={deviceForm.ipAddress} maxLength={45} placeholder="192.168.1.201" disabled={formDisabled} onChange={event => setDeviceForm({ ...deviceForm, ipAddress: event.target.value })} /></div>
        </div>
        <div className="device-create-footer"><p><Icon name="shield" />سيُسجَّل الجهاز ضمن <bdi>{selectedBranch?.name}</bdi>.</p><button className="button button-primary" type="submit" disabled={formDisabled || !deviceForm.id || !deviceForm.model || !deviceForm.ipAddress}>{busy ? <span className="spinner" /> : <Icon name="devices" />}إضافة الجهاز</button></div>
      </form>}

      {selected && deviceLoad.loaded && !deviceLoad.message && devices.length > 0 && <div className="device-card-list" aria-label="أجهزة الفرع">
        {devices.map(device => <article className="device-card" key={device.id}>
          <header className="device-card-header">
            <div className="device-card-identity"><span className="device-card-icon"><Icon name="devices" /></span><div><span className="device-card-kicker">جهاز الفرع</span><h3>{device.model}</h3><bdi className="device-id">{device.id}</bdi></div></div>
            <span className={`state-chip ${device.isActive ? 'active' : 'inactive'}`}><span className="device-status-dot" />{device.isActive ? 'نشط' : 'موقوف'}</span>
          </header>

          <dl className="device-details-grid">
            <div><dt>عنوان IP</dt><dd dir="ltr">{device.ipAddress}</dd></div>
            <div><dt>سجلات الحضور</dt><dd>{formatNumber(device.recordCount)} <span>سجل</span></dd></div>
            <div><dt>تاريخ التسجيل</dt><dd>{formatReceived(device.createdAt)}</dd></div>
          </dl>

          {confirming === `rotate:${device.id}` && <div className="device-confirmation device-confirmation-warning" role="alert"><div className="device-confirmation-copy"><Icon name="warning" /><span><strong>تجديد مفتاح الاتصال؟</strong><small>سيتوقف المفتاح الحالي فور التأكيد، وستحتاج إلى تحديث إعداد الجهاز.</small></span></div><div className="device-confirmation-actions"><button className="button button-danger" type="button" disabled={formDisabled} onClick={() => void rotateDeviceToken(device)}>{busy ? <span className="spinner" /> : null}تأكيد التجديد</button><button className="button button-outline" type="button" disabled={busy} onClick={() => setConfirming(null)}>إلغاء</button></div></div>}
          {confirming === `device:${device.id}` && <div className="device-confirmation" role="alert"><div className="device-confirmation-copy"><Icon name="warning" /><span><strong>حذف جهاز البصمة؟</strong><small>لا يمكن حذف جهاز لديه سجلات حضور محفوظة.</small></span></div><div className="device-confirmation-actions"><button className="button button-danger" type="button" disabled={formDisabled} onClick={() => void removeDevice(device.id)}>تأكيد الحذف</button><button className="button button-outline" type="button" disabled={busy} onClick={() => setConfirming(null)}>إلغاء</button></div></div>}

          {!confirming?.endsWith(`:${device.id}`) && <footer className="device-card-footer"><p><Icon name="shield" /><span>مفتاح API يُستخدم لرفع سجلات هذا الفرع.</span></p><div className="device-card-actions"><button className="button button-outline" type="button" disabled={formDisabled || deviceLoad.loading} onClick={() => setConfirming(`rotate:${device.id}`)}><Icon name="refresh" />تجديد المفتاح</button><button className="button button-outline danger-text" type="button" disabled={formDisabled || deviceLoad.loading} onClick={() => setConfirming(`device:${device.id}`)}><Icon name="trash" />حذف الجهاز</button></div></footer>}
        </article>)}
      </div>}
    </section>
  </div>;
}
