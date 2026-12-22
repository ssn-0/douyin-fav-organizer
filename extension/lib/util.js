export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function uid(prefix) {
  return (prefix || '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function truncate(str, max) {
  const s = String(str == null ? '' : str);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

export function fmtClock(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) return '--:--:--';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

export function fmtDuration(ms) {
  const sec = Math.round(Number(ms || 0) / 1000);
  if (!sec) return '';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? m + ':' + pad2(s) : s + '秒';
}

export function normKey(s) {
  return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
}

export function pct(n) {
  return Math.round((Number(n) || 0) * 100) + '%';
}
