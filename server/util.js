import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from './config.js';

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
export const bad = (msg, code = 'bad_request') => new HttpError(400, code, msg);
export const forbidden = (msg = 'You do not have permission to do that') => new HttpError(403, 'forbidden', msg);
export const notFound = (msg = 'Not found') => new HttpError(404, 'not_found', msg);

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 16) => randomBytes(bytes).toString('base64url');

/** AES-256-GCM. Output: base64(iv | tag | ciphertext). */
export function encrypt(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', config.tokenKey, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
export function decrypt(b64) {
  const buf = Buffer.from(b64, 'base64');
  const d = createDecipheriv('aes-256-gcm', config.tokenKey, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function cookie(name, value, { maxAge, httpOnly = true, path = '/' } = {}) {
  let s = `${name}=${encodeURIComponent(value)}; Path=${path}; SameSite=Lax`;
  if (httpOnly) s += '; HttpOnly';
  if (config.secureCookies) s += '; Secure';
  if (maxAge != null) s += `; Max-Age=${Math.floor(maxAge)}`;
  return s;
}

export function contentDisposition(type, filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export const int = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw notFound();
  return n;
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Simple fixed-window rate limiter keyed by string. Five times over the limit means a flood: blocked for 15 minutes. */
export function rateLimiter(limit, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, windowMs).unref();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, (h = { n: 0, reset: now + windowMs }));
    h.n++;
    if (h.n === limit * 5) h.reset = now + 15 * 60_000;
    return h.n <= limit;
  };
}

/** Format a Date as naive local "YYYY-MM-DDTHH:MM:SS" (EXIF times have no zone). */
export function naiveLocal(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** The date in names like VID_20261026_134643366.mp4 or IMG-20261027-WA0016.jpg (no time: noon). */
export function dateFromName(name) {
  const m = /(?<!\d)(20\d\d)[-_.]?(\d\d)[-_.]?(\d\d)(?:[-_ T]([01]\d|2[0-3])[-_.:]?([0-5]\d)[-_.:]?([0-5]\d)|(?!\d))/.exec(name);
  if (!m) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${day}T00:00:00Z`);
  if (isNaN(d) || d.toISOString().slice(0, 10) !== day || d > Date.now() + 86400_000) return null;
  return `${day}T${m[4] ? `${m[4]}:${m[5]}:${m[6]}` : '12:00:00'}`;
}

export function safeName(s, max = 80) {
  return String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, max) || 'file';
}
