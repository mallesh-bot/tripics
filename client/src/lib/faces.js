// Main-thread client for the face worker. One worker, one photo at a time.
let worker = null;
let seq = 0;
const pending = new Map();
let chain = Promise.resolve();
let disabled = false;

function getWorker() {
  if (worker || disabled) return worker;
  if (typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') {
    disabled = true;
    return null;
  }
  worker = new Worker(new URL('./faceWorker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    if (e.data.type === 'log') return console.info(e.data.message);
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.error) p.reject(new Error(e.data.error));
    else p.resolve(e.data.faces);
  };
  worker.onerror = (e) => {
    console.warn('[faces] worker failed', e.message);
    disabled = true;
    for (const p of pending.values()) p.resolve([]);
    pending.clear();
  };
  return worker;
}

export function configureFaces(options) {
  getWorker()?.postMessage({ type: 'config', options });
}

/** Detect faces in a photo File. Resolves [] when detection isn't possible (e.g. HEIC outside Safari). */
export function detectFaces(file) {
  const run = () =>
    new Promise((resolve) => {
      const w = getWorker();
      if (!w) return resolve([]);
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve([]);
      }, 60_000);
      pending.set(id, {
        resolve: (f) => (clearTimeout(timer), resolve(f)),
        reject: (err) => {
          clearTimeout(timer);
          console.info('[faces] skipped', file.name, err.message);
          resolve([]);
        },
      });
      w.postMessage({ id, type: 'detect', file });
    });
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}
