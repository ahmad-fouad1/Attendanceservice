type IconName = 'records' | 'calendar' | 'download' | 'refresh' | 'logout' | 'arrow' | 'shield' | 'warning' | 'offline' | 'check';

const paths: Record<IconName, string> = {
  records: 'M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2h-3M8 2h8v4H8zM7 11h10M7 15h10M7 18h6',
  calendar: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M7 14h2M15 14h2M7 18h2',
  download: 'M12 3v12M7 10l5 5 5-5M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5',
  refresh: 'M20 7a9 9 0 0 0-15-2L2 8M2 2v6h6M4 17a9 9 0 0 0 15 2l3-3M22 22v-6h-6',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  arrow: 'M19 12H5M11 6l-6 6 6 6',
  shield: 'M12 2l9 4v6c0 5-5 8-9 10-4-2-9-5-9-10V6l9-4M8 12l3 3 5-6',
  warning: 'M10.3 3.7L1.8 18.5A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.5L13.7 3.7a2 2 0 0 0-3.4 0M12 9v4M12 17h.01',
  offline: 'M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M12 20h.01M5 12a10 10 0 0 1 3-2M12 9a10 10 0 0 1 7 3M2 7a16 16 0 0 1 2.5-1.6M8 4a16 16 0 0 1 14 3',
  check: 'M20 6L9 17l-5-5',
};

export function Icon({ name, className = '' }: { name: IconName; className?: string }) {
  return <svg className={`icon ${className}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={paths[name]} /></svg>;
}
