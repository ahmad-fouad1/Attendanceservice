import { useState, type FormEvent } from 'react';
import { ApiError } from './api.ts';
import { Icon } from './Icons.tsx';
import logo from './assets/pharmacy-logo.png';

export function SignIn({ onSubmit, notice, online }: {
  onSubmit: (phone: string, password: string) => Promise<void>;
  notice: 'loggedOut' | 'expired' | null;
  online: boolean;
}) {
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !online) return;
    const trimmed = phone.trim();
    if (!/^0\d{10}$/.test(trimmed)) { setError('أدخل رقم هاتف صحيحاً مكوّناً من 11 رقماً يبدأ بـ 0.'); return; }
    if (!password) { setError('أدخل كلمة المرور.'); return; }
    setBusy(true);
    setError('');
    try {
      await onSubmit(trimmed, password);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setError('رقم الهاتف أو كلمة المرور غير صحيحة.');
      else if (err instanceof ApiError && err.status === 400) setError('تحقق من رقم الهاتف وكلمة المرور ثم أعد المحاولة.');
      else if (err instanceof ApiError && err.kind === 'network') setError('تعذّر الاتصال بالخادم. تحقق من اتصالك ثم أعد المحاولة.');
      else if (err instanceof ApiError && err.kind === 'timeout') setError('استغرق الاتصال وقتاً أطول من المتوقع. حاول مرة أخرى.');
      else setError('تعذّر تسجيل الدخول. حاول مرة أخرى.');
      setBusy(false);
    }
  };

  return (
    <main className="auth-page">
      <section className="auth-panel">
        <div className="auth-card auth-center">
          <img className="auth-logo auth-logo-signin" src={logo} alt="شعار صيدليات الأسرة" />

          <div className="auth-eyebrow">
            <span className="eyebrow-line" /> أهلًا بعودتك
          </div>
          <h1>
            مستعد لمتابعة فريقك<span className="title-period">؟</span>
          </h1>
          <p className="auth-intro">سجّل الدخول لمواصلة متابعة الحضور والانصراف.</p>

          {notice && (
            <div className={`auth-notice ${notice === 'expired' ? 'auth-notice-warn' : ''}`} role="status">
              <Icon name={notice === 'expired' ? 'warning' : 'check'} />
              <span>{notice === 'expired' ? 'انتهت جلستك. سجّل الدخول مجدداً للمتابعة.' : 'تم تسجيل الخروج بنجاح. يمكنك تسجيل الدخول مجدداً عند الحاجة.'}</span>
            </div>
          )}

          {!online && (
            <div className="auth-notice auth-notice-warn" role="alert">
              <Icon name="offline" />
              <span>أنت غير متصل بالإنترنت. تحقق من اتصالك لتسجيل الدخول.</span>
            </div>
          )}

          {error && (
            <div className="auth-error" role="alert">
              <Icon name="close" />
              <span>{error}</span>
            </div>
          )}

          <form className="auth-form" onSubmit={submit}>
            <div className="form-field">
              <label htmlFor="phone">رقم الهاتف</label>
              <div className="input-wrap">
                <Icon name="user" />
                <input
                  id="phone"
                  name="phone"
                  type="tel"
                  dir="ltr"
                  inputMode="numeric"
                  autoComplete="username"
                  placeholder="01012345678"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <div className="auth-label-row">
                <label htmlFor="password">كلمة المرور</label>
              </div>
              <div className="input-wrap has-eye">
                <Icon name="lock" />
                <input
                  id="password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="أدخل كلمة المرور"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
                <button
                  className="auth-eye"
                  type="button"
                  aria-label={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                  onClick={() => setShowPassword((value) => !value)}
                >
                  <Icon name="eye" />
                </button>
              </div>
            </div>

            <button className="auth-submit" type="submit" disabled={busy || !online}>
              {busy ? 'جارٍ تسجيل الدخول…' : 'تسجيل الدخول'} <Icon name="arrow" />
            </button>
          </form>

          <p className="auth-footnote">
            بالمتابعة، أنت تؤكد أن المعلومات التي تُدخلها صحيحة.
          </p>
        </div>
      </section>
    </main>
  );
}