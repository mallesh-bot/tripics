// Google Drive storage, one account per trip owner, using their drive.file refresh token. All bytes are proxied
// through the server; Drive files are never shared publicly.
import { Readable } from 'node:stream';
import { OAuth2Client } from 'google-auth-library';
import { config } from '../config.js';
import { q } from '../db.js';
import { decrypt, HttpError, sleep } from '../util.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';

const clients = new Map(); // user id -> { client, token }

function getClient(userId) {
  const c = q('SELECT * FROM drives WHERE user_id = ?').get(userId ?? 0);
  if (!c?.refresh_token_enc || c.needs_reconnect) throw driveDown();
  const cached = clients.get(userId);
  if (cached?.token === c.refresh_token_enc) return cached.client;
  const client = new OAuth2Client(config.google.clientId, config.google.clientSecret);
  client.setCredentials({ refresh_token: decrypt(c.refresh_token_enc) });
  clients.set(userId, { client, token: c.refresh_token_enc });
  return client;
}

const driveDown = () =>
  new HttpError(503, 'drive_disconnected', "The trip owner's Google Drive is not connected. They need to reconnect it.");

async function token(userId) {
  try {
    const { token: t } = await getClient(userId).getAccessToken();
    return t;
  } catch (err) {
    const msg = String(err?.response?.data?.error || err?.message || err);
    if (/invalid_grant|unauthorized_client|invalid_client/i.test(msg)) {
      q('UPDATE drives SET needs_reconnect = 1 WHERE user_id = ?').run(userId);
      throw driveDown();
    }
    if (err instanceof HttpError) throw err;
    throw new HttpError(503, 'drive_error', 'Could not reach Google: ' + msg);
  }
}

/** fetch with auth + exponential backoff on 429 / 403 rateLimit / 5xx (up to 6 retries). */
async function gfetch(userId, url, opts = {}, { retries = 6, okStatuses = [] } = {}) {
  for (let attempt = 0; ; attempt++) {
    const headers = { ...(opts.headers || {}), Authorization: `Bearer ${await token(userId)}` };
    let res;
    try {
      res = await fetch(url, { ...opts, headers, redirect: 'manual' });
    } catch (err) {
      if (attempt >= retries) throw new HttpError(503, 'drive_error', 'Network error talking to Google Drive');
      await sleep(backoff(attempt));
      continue;
    }
    if (res.ok || okStatuses.includes(res.status)) return res;
    let retry = res.status >= 500 || res.status === 429;
    let body = '';
    if (res.status === 403) {
      body = await res.text();
      retry = /rateLimitExceeded|userRateLimitExceeded/.test(body);
      if (/storageQuotaExceeded/.test(body)) throw new HttpError(507, 'drive_full', "The trip owner's Google Drive is full");
      if (/uploadLimitExceeded|dailyLimitExceeded/i.test(body))
        throw new HttpError(429, 'drive_daily_limit', 'Google Drive daily upload limit (750 GB) reached. Try again tomorrow.');
    }
    if (res.status === 401) {
      clients.delete(userId); // force refresh
      retry = attempt < 1;
    }
    if (!retry || attempt >= retries) {
      if (!body) body = await res.text().catch(() => '');
      if (res.status === 404) throw new HttpError(404, 'drive_not_found', 'File not found in Drive');
      throw new HttpError(502, 'drive_error', `Drive error ${res.status}: ${body.slice(0, 300)}`);
    }
    await res.body?.cancel().catch(() => {});
    await sleep(backoff(attempt));
  }
}
const backoff = (a) => Math.min(32000, 500 * 2 ** a) + Math.random() * 300;

export const drive = (userId) => ({
  async createFolder(name, parentId) {
    const res = await gfetch(userId, `${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: parentId ? [parentId] : undefined }),
    });
    return (await res.json()).id;
  },

  async renameFolder(id, name) {
    await gfetch(userId, `${API}/files/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },

  async startUpload({ name, mime, size, parentId }) {
    const res = await gfetch(userId, `${UPLOAD}/files?uploadType=resumable&fields=id,size,md5Checksum`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify({ name, parents: [parentId], mimeType: mime }),
    });
    const loc = res.headers.get('location');
    if (!loc) throw new HttpError(502, 'drive_error', 'Drive did not return an upload session');
    return loc;
  },

  /** Send bytes [start, start+buf.length) of total. Returns { confirmed, done, file }. */
  async putChunk(sessionUri, buf, start, total) {
    const end = start + buf.length - 1;
    const res = await gfetch(
      userId,
      sessionUri,
      { method: 'PUT', headers: { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(buf.length) }, body: buf },
      { okStatuses: [308] },
    );
    return parseSession(res);
  },

  /** Ask Drive how many bytes it has for this session. */
  async queryUpload(sessionUri, total) {
    const res = await gfetch(
      userId,
      sessionUri,
      { method: 'PUT', headers: { 'Content-Range': `bytes */${total}`, 'Content-Length': '0' } },
      { okStatuses: [308] },
    );
    return parseSession(res);
  },

  async cancelUpload(sessionUri) {
    try {
      await fetch(sessionUri, { method: 'DELETE' });
    } catch {}
  },

  async meta(fileId) {
    const res = await gfetch(userId, `${API}/files/${fileId}?fields=id,size,md5Checksum,trashed`);
    const j = await res.json();
    return { size: Number(j.size), md5: j.md5Checksum, trashed: j.trashed };
  },

  /** Stream a file. range is the raw Range header or undefined. */
  async download(fileId, range) {
    const res = await gfetch(userId, `${API}/files/${fileId}?alt=media`, { headers: range ? { Range: range } : {} }, {
      okStatuses: [206, 416],
    });
    return {
      status: res.status,
      size: Number(res.headers.get('content-length')),
      contentRange: res.headers.get('content-range'),
      stream: res.body ? Readable.fromWeb(res.body) : Readable.from([]),
    };
  },

  async trash(fileId) {
    await gfetch(userId, `${API}/files/${fileId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    }).catch((e) => {
      if (e.code !== 'drive_not_found') throw e;
    });
  },

  async uploadSmall({ name, mime, parentId, buffer }) {
    const boundary = 'tripics' + Date.now();
    const meta = JSON.stringify({ name, parents: [parentId] });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
      buffer,
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    const res = await gfetch(userId, `${UPLOAD}/files?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return (await res.json()).id;
  },

  async list(parentId) {
    const query = encodeURIComponent(`'${parentId}' in parents and trashed = false`);
    const res = await gfetch(userId, `${API}/files?q=${query}&fields=files(id,name,size,createdTime)&orderBy=name&pageSize=1000`);
    return (await res.json()).files.map((f) => ({ id: f.id, name: f.name, size: Number(f.size || 0) }));
  },

  async deleteFile(fileId) {
    await gfetch(userId, `${API}/files/${fileId}`, { method: 'DELETE' }, { okStatuses: [204] });
  },

  async usage() {
    const res = await gfetch(userId, `${API}/about?fields=storageQuota,user(emailAddress)`);
    const j = await res.json();
    return {
      used: Number(j.storageQuota.usage),
      limit: j.storageQuota.limit ? Number(j.storageQuota.limit) : null,
      account: j.user?.emailAddress,
    };
  },
});

async function parseSession(res) {
  if (res.status === 308) {
    const range = res.headers.get('range'); // "bytes=0-1234"
    const confirmed = range ? Number(range.split('-')[1]) + 1 : 0;
    await res.body?.cancel().catch(() => {});
    return { confirmed, done: false };
  }
  const j = await res.json();
  return { confirmed: Number(j.size), done: true, file: { id: j.id, size: Number(j.size), md5: j.md5Checksum } };
}
