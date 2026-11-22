const numbers = new Intl.NumberFormat('ar-SA');
const dateFormatter = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { day: 'numeric', month: 'long', year: 'numeric' });
const receivedFormatter = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

export function localToday(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(`${value}T12:00:00`);
  return !Number.isNaN(date.getTime()) && date.getFullYear() === year && date.getMonth() + 1 === month && date.getDate() === day;
}

export function defaultExportDate(latestDate: string | null, today: string): string {
  return latestDate && isDate(latestDate) ? (latestDate > today ? today : latestDate) : '';
}

export function formatDate(value: string | null): string {
  return value && isDate(value) ? dateFormatter.format(new Date(`${value}T12:00:00`)) : 'لا توجد بيانات';
}

export function formatDateNumericNoYear(value: string | null): string {
  if (!value || !isDate(value)) return '—';
  return `${value.slice(8, 10)}/${value.slice(5, 7)}`;
}

export function formatNumber(value: number): string {
  return numbers.format(value);
}

export function formatDurationMinutes(value: number | null): string {
  if (value === null) return '—';
  if (value < 60) return `${value} m`;
  const hours = Math.floor(value / 60);
  const minutes = value % 60;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} m`;
}

export function formatTime12(value: string | null): string {
  if (!value) return '—';
  const match = /(?:^|[T ])(\d{2}):(\d{2})/.exec(value);
  if (!match) return 'غير متاح';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return 'غير متاح';
  const suffix = hour < 12 ? 'AM' : 'PM';
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${String(minute).padStart(2, '0')} ${suffix}`;
}

export function punchLabel(punch: number): string {
  return punch === 0 ? 'حضور' : punch === 1 ? 'انصراف' : `رمز ${numbers.format(punch)}`;
}

export function localPunch(value: string): { date: string; time: string } {
  // وقت البصمة محلي للجهاز: لا نطبّق عليه تحويل المنطقة الزمنية للمتصفح.
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?/.exec(value);
  if (!match || !isDate(match[1])) return { date: 'غير متاح', time: 'غير متاح' };
  const [, date, time, seconds] = match;
  const [hour, minute] = time.split(':').map(Number);
  if (hour > 23 || minute > 59 || Number(seconds ?? 0) > 59) return { date: 'غير متاح', time: 'غير متاح' };
  return { date, time: `${time}:${seconds ?? '00'}` };
}

export function formatReceived(value: string): string {
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return 'غير متاح';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'غير متاح' : receivedFormatter.format(date);
}
