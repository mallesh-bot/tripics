// Web Worker: finds faces in a photo and returns 128-number descriptors (FACE-1, NFR-P5).
// The original file is never modified; we decode a downscaled copy for detection only.
import * as faceapi from '@vladmandic/face-api';

let ready = null;
let opts = { minScore: 0.6, minBoxPx: 60, detectSize: 1280, blurMin: 12 };

function setupEnv() {
  faceapi.env.setEnv({
    Canvas: OffscreenCanvas,
    CanvasRenderingContext2D: OffscreenCanvasRenderingContext2D,
    Image: class {},
    ImageData,
    Video: class {},
    createCanvasElement: () => new OffscreenCanvas(1, 1),
    createImageElement: () => {
      throw new Error('no images in worker');
    },
    createVideoElement: () => {
      throw new Error('no video in worker');
    },
    fetch: self.fetch.bind(self),
    readFile: () => {
      throw new Error('no filesystem');
    },
  });
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timed out')), ms))]);

async function init() {
  setupEnv();
  const tf = faceapi.tf;
  try {
    if (typeof OffscreenCanvas === 'undefined' || !new OffscreenCanvas(1, 1).getContext('webgl2')) throw new Error('no webgl2');
    await withTimeout(tf.setBackend('webgl').then(() => tf.ready()), 10_000, 'webgl');
  } catch (err) {
    self.postMessage({ type: 'log', message: 'face worker: falling back to cpu (' + err.message + ')' });
    await tf.setBackend('cpu');
    await tf.ready();
  }
  const url = '/models';
  await Promise.all([
    faceapi.nets.ssdMobilenetv1.loadFromUri(url),
    faceapi.nets.faceLandmark68Net.loadFromUri(url),
    faceapi.nets.faceRecognitionNet.loadFromUri(url),
  ]);
  return tf.getBackend();
}

/** Variance of the Laplacian on a grayscale crop: low = blurry. */
function sharpness(canvas, box) {
  const size = 96;
  const c = new OffscreenCanvas(size, size);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);
  const g = new Float32Array(size * size);
  for (let i = 0; i < g.length; i++) g[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      const l = g[i - size] + g[i + size] + g[i - 1] + g[i + 1] - 4 * g[i];
      sum += l;
      sum2 += l * l;
      n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

async function detect(file) {
  // createImageBitmap applies EXIF orientation, matching the server's auto-rotated previews.
  const probe = await createImageBitmap(file);
  const scale = Math.min(1, opts.detectSize / Math.max(probe.width, probe.height));
  const w = Math.round(probe.width * scale);
  const h = Math.round(probe.height * scale);
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(probe, 0, 0, w, h);
  probe.close();

  const tf = faceapi.tf;
  const input = tf.browser.fromPixels(canvas);
  try {
    const results = await faceapi
      .detectAllFaces(input, new faceapi.SsdMobilenetv1Options({ minConfidence: opts.minScore, maxResults: 50 }))
      .withFaceLandmarks()
      .withFaceDescriptors();
    const faces = [];
    for (const r of results) {
      const b = r.detection.box;
      if (r.detection.score < opts.minScore) continue;
      if (Math.min(b.width, b.height) < opts.minBoxPx) continue;
      if (sharpness(canvas, b) < opts.blurMin) continue;
      faces.push({
        box: { x: b.x / w, y: b.y / h, w: b.width / w, h: b.height / h },
        score: r.detection.score,
        descriptor: Array.from(r.descriptor),
      });
    }
    return faces;
  } finally {
    input.dispose();
  }
}

self.onmessage = async (e) => {
  const { id, type, file, options } = e.data;
  try {
    if (type === 'config') {
      opts = { ...opts, ...options };
      return;
    }
    if (type === 'ping') {
      self.postMessage({ id, pong: true, backend: faceapi.tf.getBackend?.() });
      return;
    }
    if (!ready) ready = init();
    const backend = await ready;
    const t0 = performance.now();
    const faces = await detect(file);
    self.postMessage({ id, faces, ms: Math.round(performance.now() - t0), backend });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
