export function bytes(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

const parseDay = (d) => {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day);
};

export function dayLabel(d) {
  if (!d) return 'Unknown date';
  return parseDay(d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

/** A day as a heading: "Monday, 26 October". */
export function dayTitle(d) {
  if (!d) return 'Unknown date';
  const date = parseDay(d);
  const year = date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', ...year });
}

export function dateRange(start, end) {
  if (!start && !end) return '';
  const o = { day: 'numeric', month: 'short', year: 'numeric' };
  if (start && end && start !== end) {
    const s = parseDay(start);
    const e = parseDay(end);
    const sameYear = s.getFullYear() === e.getFullYear();
    return `${s.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : o)} – ${e.toLocaleDateString(undefined, o)}`;
  }
  return parseDay(start || end).toLocaleDateString(undefined, o);
}

export function dateTime(naive) {
  if (!naive) return '';
  const d = new Date(naive.length === 19 ? naive : naive.replace(' ', 'T'));
  return d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function duration(s) {
  if (!s) return '';
  s = Math.round(s);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m % 60).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function speed(bps) {
  return bps ? `${bytes(bps)}/s` : '';
}

export const plural = (n, word, many = word + 's') => `${n.toLocaleString()} ${n === 1 ? word : many}`;
