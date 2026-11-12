import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { validateApiOrigin } from '../config/environment.ts';
import { App } from './App.tsx';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('تعذّر بدء الواجهة.');

try {
  const apiOrigin = validateApiOrigin(import.meta.env.VITE_API_BASE_URL, !import.meta.env.DEV);
  createRoot(root).render(<StrictMode><App apiOrigin={apiOrigin} development={import.meta.env.DEV} /></StrictMode>);
} catch {
  // لا تُعرَض تفاصيل الإعدادات أو الأخطاء الخام للمستخدم.
  root.innerHTML = '<main class="startup-error" role="alert"><h1>تعذّر بدء نظام الحضور</h1><p>إعدادات الاتصال غير مكتملة. يرجى التواصل مع مسؤول النظام.</p></main>';
}
