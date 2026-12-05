// Resumable chunked uploader (UP-3, UP-4, UP-10).
// - SHA-256 per file (streamed, works for multi-GB videos), duplicates skipped by the server.
// - 8 MB chunks, 3 files in parallel, auto-retry with backoff, resumes after drops.
// - Queue persisted in IndexedDB (File objects included) so it resumes after a reload.
import { createSHA256 } from 'hash-wasm';
import { api, ApiError } from '../api.js';
import { detectFaces } from './faces.js';

const PARALLEL = 3;
const HASH_SLICE = 8 * 1024 * 1024;
const IMAGE_EXT = /\.(jpe?g|png|heic|heif|webp|gif|avif|tiff?|dng)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|mkv|webm|avi)$/i;

let nextId = 1;
const items = new Map(); // id -> item
const listeners = new Set();
let snapshot = [];
let onDone = () => {};
let faceGroupingEnabled = () => true;

function emit() {
  snapshot = [...items.values()].map((i) => ({ ...i, file: undefined }));
  for (const l of listeners) l();
  updateWakeLock();
}
function patch(item, changes) {
  Object.assign(item, changes);
  emit();
}

export const uploader = {
  subscribe(l) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  getSnapshot: () => snapshot,
  onItemDone(fn) {
    onDone = fn;
  },
  setFaceGrouping(fn) {
    faceGroupingEnabled = fn;
  },
  isMedia: (f) => /^(image|video)\//.test(f.type) || IMAGE_EXT.test(f.name) || VIDEO_EXT.test(f.name),

  add(tripId, files, { restoredKey } = {}) {
    const added = [];
    for (const file of files) {
      if (!uploader.isMedia(file)) continue;
      const item = {
        id: nextId++,
        key: restoredKey || `${tripId}:${file.name}:${file.size}:${file.lastModified}`,
        tripId,
        file,
        name: file.name,
        size: file.size,
        kind: /^video\//.test(file.type) || VIDEO_EXT.test(file.name) ? 'video' : 'photo',
        status: 'queued', // queued | hashing | uploading | finishing | done | duplicate | failed | canceled
        progress: 0,
        sent: 0,
        speed: 0,
        error: null,
        attempts: 0,
      };
      if ([...items.values()].some((i) => i.key === item.key && !['done', 'duplicate', 'canceled', 'failed'].includes(i.status))) continue;
      items.set(item.id, item);
      added.push(item);
      if (!restoredKey) persist.put(item);
    }
    emit();
    pump();
    return added.length;
  },

  retry(id) {
    const it = items.get(id);
    if (!it || !['failed', 'canceled'].includes(it.status)) return;
    patch(it, { status: 'queued', error: null, attempts: 0 });
    persist.put(it);
    pump();
  },

  async cancel(id) {
    const it = items.get(id);
    if (!it) return;
    if (['done', 'duplicate'].includes(it.status)) return;
    patch(it, { status: 'canceled', speed: 0 });
    it.abort?.(); // the running task sees 'canceled' and frees its slot
    persist.del(it.key);
    if (it.uploadId) api.del(`/api/uploads/${it.uploadId}`).catch(() => {});
  },

  clearFinished() {
    for (const [id, it] of items) if (['done', 'duplicate', 'canceled'].includes(it.status)) items.delete(id);
    emit();
  },

  retryAllFailed() {
    for (const it of items.values()) if (it.status === 'failed') uploader.retry(it.id);
  },

  /** Restore unfinished uploads from IndexedDB after a reload. */
  async restore() {
    const rows = await persist.all().catch(() => []);
    for (const r of rows) {
      if (r.file) uploader.add(r.tripId, [r.file], { restoredKey: r.key });
    }
    return rows.length;
  },

  activeCount: () => [...items.values()].filter((i) => ['queued', 'hashing', 'uploading', 'finishing'].includes(i.status)).length,
};

// ---------- worker pool ----------
let active = 0;
function pump() {
  while (active < PARALLEL) {
    const next = [...items.values()].find((i) => i.status === 'queued');
    if (!next) return;
    active++;
    run(next).finally(() => {
      active--;
      pump();
    });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitOnline = () => (navigator.onLine ? Promise.resolve() : new Promise((r) => window.addEventListener('online', r, { once: true })));

async function sha256File(item) {
  const h = await createSHA256();
  h.init();
  const f = item.file;
  for (let off = 0; off < f.size; off += HASH_SLICE) {
    if (item.status === 'canceled') throw new Error('canceled');
    const buf = new Uint8Array(await f.slice(off, off + HASH_SLICE).arrayBuffer());
    h.update(buf);
    patch(item, { progress: Math.min(1, (off + buf.length) / f.size) });
  }
  return h.digest('hex');
}

function putChunk(item, uploadId, blob, start, total) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads/${uploadId}`);
    xhr.setRequestHeader('x-tripics', '1');
    xhr.setRequestHeader('Content-Range', `bytes ${start}-${start + blob.size - 1}/${total}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.timeout = 5 * 60_000;
    let lastT = performance.now();
    let lastLoaded = 0;
    xhr.upload.onprogress = (e) => {
      const now = performance.now();
      if (now - lastT > 400) {
        const inst = ((e.loaded - lastLoaded) / (now - lastT)) * 1000;
        item.speed = item.speed ? item.speed * 0.7 + inst * 0.3 : inst;
        lastT = now;
        lastLoaded = e.loaded;
      }
      patch(item, { sent: start + e.loaded, progress: (start + e.loaded) / total });
    };
    xhr.onload = () => {
      let body = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new ApiError(xhr.status, body));
    };
    xhr.onerror = () => reject(new ApiError(0, { error: { code: 'network', message: 'Connection lost' } }));
    xhr.ontimeout = () => reject(new ApiError(0, { error: { code: 'network', message: 'Timed out' } }));
    item.abort = () => xhr.abort();
    xhr.onabort = () => reject(new ApiError(0, { error: { code: 'aborted', message: 'Canceled' } }));
    xhr.send(blob);
  });
}

const retryable = (err) => err.status === 0 || err.status >= 500 || err.status === 429 || err.code === 'busy';

async function run(item) {
  const f = item.file;
  let facesPromise = null;
  try {
    // 1. hash
    patch(item, { status: 'hashing', progress: 0, error: null });
    if (!item.sha256) item.sha256 = await sha256File(item);
    if (item.status === 'canceled') return;

    // 2. open (or resume) an upload session
    let start;
    for (;;) {
      try {
        await waitOnline();
        start = await api.post(`/api/trips/${item.tripId}/uploads`, {
          name: f.name,
          size: f.size,
          mime: f.type,
          sha256: item.sha256,
          lastModified: f.lastModified,
          tzOffset: new Date(f.lastModified || Date.now()).getTimezoneOffset(),
        });
        break;
      } catch (err) {
        if (err.code === 'duplicate') {
          if (err.data.needsFaces && faceGroupingEnabled(item.tripId)) {
            item.mediaId = err.data.mediaId;
            patch(item, { status: 'finishing', progress: 1 });
            finishFaces(item, detectFaces(f), 'duplicate');
          } else {
            patch(item, { status: 'duplicate', progress: 1, error: err.message });
            persist.del(item.key);
          }
          return;
        }
        if (!retryable(err) || ++item.attempts > 8) throw err;
        await sleep(Math.min(30_000, 1000 * 2 ** item.attempts));
      }
    }
    item.uploadId = start.uploadId;
    item.mediaId = start.mediaId;
    const chunk = start.chunkSize;
    let offset = start.bytesConfirmed;
    patch(item, { status: 'uploading', sent: offset, progress: offset / f.size, speed: 0 });

    // 3. faces, in parallel with the upload (photos only)
    if (item.kind === 'photo' && faceGroupingEnabled(item.tripId)) facesPromise = detectFaces(f);

    // 4. chunks
    item.attempts = 0;
    let result = null;
    for (;;) {
      if (item.status === 'canceled') return;
      if (offset >= f.size) throw new Error('Upload did not complete on the server');
      const end = Math.min(offset + chunk, f.size);
      try {
        await waitOnline();
        result = await putChunk(item, item.uploadId, f.slice(offset, end), offset, f.size);
        offset = result.bytesConfirmed;
        item.attempts = 0;
        if (result.done) break;
      } catch (err) {
        if (item.status === 'canceled' || err.code === 'aborted') return;
        if (err.code === 'offset_mismatch') {
          offset = err.data.bytesConfirmed;
          continue;
        }
        if (err.status === 404 && item.attempts < 2) {
          // Session expired or cleaned up: start a fresh one.
          item.attempts++;
          return requeue(item);
        }
        if (!retryable(err) || ++item.attempts > 10) throw err;
        patch(item, { error: `${err.message} – retrying…`, speed: 0 });
        await sleep(Math.min(30_000, 1000 * 2 ** item.attempts));
        patch(item, { error: null });
      }
    }

    // 5. faces: finish in the background so the upload slot is free for the next file.
    patch(item, { status: 'finishing', progress: 1, speed: 0 });
    onDone(item);
    finishFaces(item, facesPromise, 'done');
  } catch (err) {
    if (item.status === 'canceled') return;
    if (err?.name === 'NotReadableError' || err?.name === 'NotFoundError') {
      patch(item, { status: 'failed', error: 'File is no longer readable. Pick it again to resume.', speed: 0 });
      persist.del(item.key);
      return;
    }
    patch(item, { status: 'failed', error: err.message || String(err), speed: 0 });
  } finally {
    item.abort = null;
  }
}

async function finishFaces(item, facesPromise, finalStatus) {
  try {
    const faces = facesPromise ? await facesPromise : [];
    if (faces.length) await api.post(`/api/media/${item.mediaId}/faces`, { faces });
  } catch (e) {
    console.warn('faces upload failed', e);
  }
  if (item.status === 'canceled') return;
  patch(item, { status: finalStatus, error: finalStatus === 'duplicate' ? 'Already uploaded' : null });
  persist.del(item.key);
  onDone(item);
}

function requeue(item) {
  item.uploadId = null;
  patch(item, { status: 'queued' });
}

// ---------- wake lock ("keep screen on" while uploading) ----------
let wakeLock = null;
async function updateWakeLock() {
  const busy = snapshot.some((i) => ['hashing', 'uploading', 'finishing'].includes(i.status));
  try {
    if (busy && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if (!busy && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    wakeLock = null;
    updateWakeLock();
  }
});
window.addEventListener('beforeunload', (e) => {
  if (uploader.activeCount() > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---------- IndexedDB persistence ----------
const persist = (() => {
  let dbp = null;
  const open = () =>
    (dbp ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('tripics-uploads', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('pending', { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const store = async (mode) => (await open()).transaction('pending', mode).objectStore('pending');
  const wrap = (r) => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
  return {
    async put(item) {
      try {
        await wrap((await store('readwrite')).put({ key: item.key, tripId: item.tripId, file: item.file, addedAt: Date.now() }));
      } catch {}
    },
    async del(key) {
      try {
        await wrap((await store('readwrite')).delete(key));
      } catch {}
    },
    async all() {
      return wrap((await store('readonly')).getAll());
    },
  };
})();

/** Recursively collect files from a drag-and-drop (supports folders). */
export async function filesFromDrop(dataTransfer) {
  const entries = [...dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dataTransfer.files];
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) {
      out.push(await new Promise((res, rej) => entry.file(res, rej)));
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e);
      }
    }
  };
  for (const e of entries) await walk(e);
  return out;
}
