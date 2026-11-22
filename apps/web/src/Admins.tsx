import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, errorMessage, isAbortError } from './api.ts';
import type { AdminAccount, ApiClient, Branch } from './api.ts';
import { formatReceived } from './format.ts';
import { Icon } from './Icons.tsx';

const phonePattern = /^0\d{10}$/;

type Load = { loading: boolean; loaded: boolean; message: string };
type Notice = { text: string; error: boolean } | null;

const statusLabels: Record<string, string> = { ACTIVE: 'نشط', DISABLED: 'موقوف', LOCKED: 'مقفل' };

function unauthorized(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

function failureText(error: unknown, messages: Record<string, string>): string {
  if (error instanceof ApiError && error.code && messages[error.code]) return messages[error.code];
  if (error instanceof ApiError && error.status === 400) return 'تحقق من القيم المدخلة ثم أعد المحاولة.';
  return errorMessage(error);
}

export function AdminsView({ api, token, online, onUnauthorized }: {
  api: ApiClient;
  token: string;
  online: boolean;
  onUnauthorized: () => void;
}) {
  const [accounts, setAccounts] = useState<AdminAccount[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [load, setLoad] = useState<Load>({ loading: true, loaded: false, message: '' });
  const [form, setForm] = useState({ name: '', phone: '', password: '', branchId: '' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(() => {
    if (load.loading) return;
    setLoad(previous => ({ ...previous, loading: true, message: '' }));
    setRevision(value => value + 1);
  }, [load.loading]);

  useEffect(() => {
    const controller = new AbortController();
    setLoad(previous => ({ ...previous, loading: true, message: '' }));
    void Promise.all([api.admins(token, controller.signal), api.branches(token, controller.signal)]).then(([rows, branchRows]) => {
      if (controller.signal.aborted) return;
      setAccounts(rows);
      setBranches(branchRows);
      setLoad({ loading: false, loaded: true, message: '' });
    }).catch(error => {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (unauthorized(error)) { onUnauthorized(); return; }
      setLoad({ loading: false, loaded: false, message: errorMessage(error) });
    });
    return () => controller.abort();
  }, [api, token, revision, onUnauthorized]);

  function report(error: unknown, messages: Record<string, string>): void {
    if (unauthorized(error)) { onUnauthorized(); return; }
    setNotice({ text: failureText(error, messages), error: true });
  }

  async function addAdmin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !online) return;
    const name = form.name.trim();
    const phone = form.phone.trim();
    const password = form.password;
    if (!name || name.length > 128) {
      setNotice({ text: 'اسم المدير مطلوب وبحد أقصى 128 حرفاً.', error: true });
      return;
    }
    if (!phonePattern.test(phone)) {
      setNotice({ text: 'رقم الهاتف يجب أن يتكوّن من 11 رقماً ويبدأ بالصفر.', error: true });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      setNotice({ text: 'كلمة المرور يجب أن تكون بين 8 و128 حرفاً.', error: true });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const created = await api.createAdmin(token, {
        name, phone, password, ...(form.branchId ? { branchId: form.branchId } : {}),
      }, new AbortController().signal);
      if (!mounted.current) return;
      setForm({ name: '', phone: '', password: '', branchId: '' });
      setRevision(value => value + 1);
      setNotice({ text: `تم إنشاء حساب ${created.name} وأصبح نشطاً ويمكنه تسجيل الدخول.`, error: false });
    } catch (error) {
      if (!mounted.current) return;
      report(error, {
        PHONE_IN_USE: 'يوجد مدير مسجّل بهذا الرقم بالفعل.',
        EMAIL_IN_USE: 'يوجد مدير مسجّل بهذا البريد الإلكتروني بالفعل.',
        BRANCH_NOT_FOUND: 'لم يعد الفرع المحدد موجوداً. حدّث القائمة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function removeAdmin(account: AdminAccount) {
    if (busy || !online || account.self) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteAdmin(token, account.id, new AbortController().signal);
      if (!mounted.current) return;
      setConfirming(null);
      setRevision(value => value + 1);
      setNotice({ text: `تم حذف حساب ${account.name}.`, error: false });
    } catch (error) {
      if (!mounted.current) return;
      setConfirming(null);
      report(error, {
        CANNOT_DELETE_SELF: 'لا يمكنك حذف حسابك الحالي.',
        ADMIN_NOT_FOUND: 'لم يعد الحساب موجوداً. حدّث القائمة.',
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const disabled = busy || !online;
  const formDisabled = disabled || load.loading;

  return <section className="records-panel" aria-labelledby="admins-title">
    <div className="records-toolbar">
      <div className="records-heading"><span className="section-mark" aria-hidden="true" /><div><h2 id="admins-title">الحسابات</h2><p>أنشئ حسابات مديرين جديدة أو احذف الحسابات غير المستخدمة</p></div></div>
      <div className="records-controls"><button className="button button-outline" type="button" disabled={load.loading || disabled} onClick={refresh}><Icon name="refresh" className={load.loading ? 'rotating' : ''} />{load.loading ? 'جارٍ التحديث…' : 'تحديث'}</button></div>
    </div>

    {load.message && <div className="notice notice-error list-error" role="alert"><Icon name="warning" /><span>{load.message}</span><button className="button button-outline" type="button" disabled={disabled || load.loading} onClick={refresh}>إعادة المحاولة</button></div>}

    <form className="management-form" onSubmit={event => void addAdmin(event)} aria-busy={busy}>
      <div className="management-fields">
        <div className="management-field"><label htmlFor="admin-name">اسم المدير</label><input id="admin-name" value={form.name} maxLength={128} placeholder="اسم المدير" disabled={formDisabled} onChange={event => setForm({ ...form, name: event.target.value })} /></div>
        <div className="management-field"><label htmlFor="admin-phone">رقم الهاتف</label><input id="admin-phone" dir="ltr" inputMode="numeric" value={form.phone} maxLength={11} placeholder="01012345678" disabled={formDisabled} onChange={event => setForm({ ...form, phone: event.target.value })} /></div>
        <div className="management-field"><label htmlFor="admin-password">كلمة المرور</label><input id="admin-password" dir="ltr" type="password" autoComplete="new-password" value={form.password} minLength={8} maxLength={128} placeholder="8 أحرف على الأقل" disabled={formDisabled} onChange={event => setForm({ ...form, password: event.target.value })} /></div>
        <div className="management-field"><label htmlFor="admin-branch">الفرع (اختياري)</label><select id="admin-branch" value={form.branchId} disabled={formDisabled} onChange={event => setForm({ ...form, branchId: event.target.value })}><option value="">بدون فرع</option>{branches.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></div>
        <button className="button button-primary" type="submit" disabled={formDisabled || !form.name || !form.phone || !form.password}>{busy ? <span className="spinner" /> : <Icon name="users" />}إضافة حساب</button>
      </div>
      <p className="management-hint">يُفعّل الحساب فور إنشائه ويمكنه تسجيل الدخول برقم الهاتف وكلمة المرور مباشرة.</p>
    </form>

    {notice && <div className={`notice ${notice.error ? 'notice-error' : 'notice-success'} management-notice`} role={notice.error ? 'alert' : 'status'}><Icon name={notice.error ? 'warning' : 'check'} /><span>{notice.text}</span></div>}

    {load.loading && !load.loaded ? <div className="empty-state compact" role="status"><span className="spinner" /><p>جارٍ تحميل الحسابات…</p></div> : <div className="table-scroll" role="region" aria-label="جدول حسابات المديرين" tabIndex={0}>
      <table className="management-table"><caption className="sr-only">حسابات المديرين المسجلة في النظام.</caption>
        <thead><tr><th scope="col">الاسم</th><th scope="col">رقم الهاتف</th><th scope="col">الفرع</th><th scope="col">الحالة</th><th scope="col">تاريخ الإنشاء</th><th scope="col">إجراء</th></tr></thead>
        <tbody>{accounts.map(account => <tr key={account.id}>
          <td><span className="branch-name">{account.name}</span>{account.self && <span className="self-chip">أنت</span>}</td>
          <td><bdi dir="ltr" className="phone-value">{account.phone}</bdi></td>
          <td>{account.branchId === null ? <span className="cell-secondary">بدون فرع</span> : account.branchName === null ? <span className="text-error">فرع محذوف</span> : <bdi>{account.branchName}</bdi>}</td>
          <td><span className={`state-chip ${account.status === 'ACTIVE' ? 'active' : 'inactive'}`}>{statusLabels[account.status] ?? account.status}</span></td>
          <td><span className="cell-secondary">{formatReceived(account.createdAt)}</span></td>
          <td className="row-actions">{account.self
            ? <span className="cell-secondary">حسابك الحالي</span>
            : confirming === account.id
              ? <><button className="button button-danger" type="button" disabled={disabled} onClick={() => void removeAdmin(account)}>{busy ? <span className="spinner" /> : null}تأكيد الحذف</button><button className="button button-outline" type="button" disabled={busy} onClick={() => setConfirming(null)}>إلغاء</button></>
              : <button className="button button-outline danger-text" type="button" disabled={formDisabled} onClick={() => setConfirming(account.id)}><Icon name="trash" />حذف</button>}</td>
        </tr>)}</tbody>
      </table>
    </div>}

    {!load.loading && load.loaded && !load.message && accounts.length === 0 && <div className="empty-state"><span className="empty-symbol"><Icon name="users" /></span><h3>لا توجد حسابات</h3><p>أضف حساب المدير الأول من النموذج أعلاه.</p><button className="button button-outline" type="button" disabled={disabled} onClick={refresh}><Icon name="refresh" />تحديث الحسابات</button></div>}
  </section>;
}
