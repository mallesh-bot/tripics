// SCRFD detection + ArcFace embedding (InsightFace buffalo_l), on onnxruntime.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { faceConfig as C, modelPath } from '../faceConfig.js';

export const modelsAvailable = () => existsSync(modelPath(C.detModel)) && existsSync(modelPath(C.recModel));

let loading;
function sessions() {
  return (loading ??= (async () => {
    const ort = (await import('onnxruntime-node')).default;
    const [det, rec] = await Promise.all([C.detModel, C.recModel].map((m) => ort.InferenceSession.create(modelPath(m), { logSeverityLevel: 3 })));
    return { ort, det, rec };
  })().catch((err) => ((loading = null), Promise.reject(err))));
}

// ---------- images are { data: RGB bytes, width, height } ----------

/** EXIF-rotated RGB pixels, longest side at most maxSide. */
export async function loadImage(input, maxSide = C.maxSide) {
  const { data, info } = await sharp(input, { failOn: 'none' })
    .rotate()
    .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

const fromRaw = (img) => sharp(img.data, { raw: { width: img.width, height: img.height, channels: 3 } });

async function centreCrop(img, fraction) {
  const width = Math.max(1, Math.round(img.width * fraction));
  const height = Math.max(1, Math.round(img.height * fraction));
  const left = Math.floor((img.width - width) / 2);
  const top = Math.floor((img.height - height) / 2);
  return { data: await fromRaw(img).extract({ left, top, width, height }).raw().toBuffer(), width, height };
}

/** HWC bytes to a normalised NCHW slot. */
function fillTensor(out, offset, data, size, std) {
  const plane = size * size;
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) out[offset + c * plane + i] = (data[i * 3 + c] - 127.5) / std;
  }
}

// ---------- detection ----------

export function iou(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter);
}

/** Returns [{ box: [x1,y1,x2,y2], score, kps: [[x,y] x5] }] in img pixels. */
export async function detect(img, minScore = C.detScore) {
  const { ort, det } = await sessions();
  const S = C.detSize;
  const scale = S / Math.max(img.width, img.height);
  const w = Math.min(S, Math.round(img.width * scale));
  const h = Math.min(S, Math.round(img.height * scale));
  const resized = await fromRaw(img).resize(w, h, { fit: 'fill' }).raw().toBuffer();
  const boxed = Buffer.alloc(S * S * 3); // letterbox: image top-left, black padding
  for (let y = 0; y < h; y++) resized.copy(boxed, y * S * 3, y * w * 3, (y + 1) * w * 3);
  const input = new Float32Array(3 * S * S);
  fillTensor(input, 0, boxed, S, 128);
  const outputs = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, S, S]) });

  // Nine outputs: score / box / keypoints for strides 8, 16, 32. Identify them by shape.
  const byKind = new Map();
  for (const name of det.outputNames) {
    const t = outputs[name];
    const width = t.dims.at(-1);
    byKind.set(`${t.data.length / width}:${width}`, t.data);
  }
  const found = [];
  for (const stride of [8, 16, 32]) {
    const cells = S / stride;
    const n = cells * cells * 2; // 2 anchors per location
    const scores = byKind.get(`${n}:1`);
    const boxes = byKind.get(`${n}:4`);
    const kps = byKind.get(`${n}:10`);
    if (!scores || !boxes || !kps) throw new Error('Unexpected detector outputs: is det_10g.onnx the right file?');
    for (let i = 0; i < n; i++) {
      if (scores[i] < minScore) continue;
      const cell = i >> 1;
      const cx = (cell % cells) * stride;
      const cy = Math.floor(cell / cells) * stride;
      const d = (k) => (boxes[i * 4 + k] * stride) / scale;
      found.push({
        score: scores[i],
        box: [cx / scale - d(0), cy / scale - d(1), cx / scale + d(2), cy / scale + d(3)],
        kps: [0, 1, 2, 3, 4].map((k) => [
          (cx + kps[i * 10 + k * 2] * stride) / scale,
          (cy + kps[i * 10 + k * 2 + 1] * stride) / scale,
        ]),
      });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of found) if (!keep.some((k) => iou(k.box, f.box) > C.nmsIou)) keep.push(f); // greedy NMS
  return keep;
}

export const minSide = (f) => Math.min(f.box[2] - f.box[0], f.box[3] - f.box[1]);

// ---------- alignment ----------

const TEMPLATE = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

/** Least-squares similarity transform src -> dst: [a, b, tx, ty] with x' = a*x - b*y + tx, y' = b*x + a*y + ty. */
export function similarity(src, dst = TEMPLATE) {
  const mean = (pts, i) => pts.reduce((s, p) => s + p[i], 0) / pts.length;
  const [sx, sy, dx, dy] = [mean(src, 0), mean(src, 1), mean(dst, 0), mean(dst, 1)];
  let a = 0;
  let b = 0;
  let norm = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i][0] - sx;
    const y = src[i][1] - sy;
    const u = dst[i][0] - dx;
    const v = dst[i][1] - dy;
    a += x * u + y * v;
    b += x * v - y * u;
    norm += x * x + y * y;
  }
  a /= norm || 1;
  b /= norm || 1;
  return [a, b, dx - a * sx + b * sy, dy - b * sx - a * sy];
}

/** 112x112 RGB crop aligned on the five keypoints (bilinear, inverse mapping). */
export function align(img, kps) {
  const [a, b, tx, ty] = similarity(kps);
  const det = a * a + b * b || 1;
  const out = Buffer.alloc(112 * 112 * 3);
  const { data, width, height } = img;
  for (let v = 0; v < 112; v++) {
    for (let u = 0; u < 112; u++) {
      const x = (a * (u - tx) + b * (v - ty)) / det;
      const y = (-b * (u - tx) + a * (v - ty)) / det;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      if (x0 < 0 || y0 < 0 || x0 >= width - 1 || y0 >= height - 1) continue;
      const fx = x - x0;
      const fy = y - y0;
      const p = (y0 * width + x0) * 3;
      for (let c = 0; c < 3; c++) {
        const top = data[p + c] * (1 - fx) + data[p + 3 + c] * fx;
        const bottom = data[p + width * 3 + c] * (1 - fx) + data[p + width * 3 + 3 + c] * fx;
        out[(v * 112 + u) * 3 + c] = top * (1 - fy) + bottom * fy + 0.5;
      }
    }
  }
  return out;
}

/** Variance of the Laplacian relative to the crop's contrast (x1000): low means blurry, however dark it is. */
export function sharpness(rgb) {
  const S = 112;
  const g = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) g[i] = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
  let mean = 0;
  for (const v of g) mean += v / g.length;
  let contrast = 0;
  for (const v of g) contrast += (v - mean) ** 2 / g.length;
  let sum = 0;
  let sq = 0;
  let n = 0;
  for (let y = 1; y < S - 1; y++) {
    for (let x = 1; x < S - 1; x++) {
      const i = y * S + x;
      const l = g[i - 1] + g[i + 1] + g[i - S] + g[i + S] - 4 * g[i];
      sum += l;
      sq += l * l;
      n++;
    }
  }
  return (1000 * (sq / n - (sum / n) ** 2)) / Math.max(contrast, 1);
}

// ---------- embedding ----------

export function normalise(v) {
  let s = 0;
  for (const x of v) s += x * x;
  const k = 1 / (Math.sqrt(s) || 1);
  return Float32Array.from(v, (x) => x * k);
}

/** 112x112 aligned crops in, L2-normalised 512-d embeddings out. */
export async function embed(crops) {
  const { ort, rec } = await sessions();
  const out = [];
  for (let i = 0; i < crops.length; i += C.embedBatch) {
    const batch = crops.slice(i, i + C.embedBatch);
    const input = new Float32Array(batch.length * 3 * 112 * 112);
    batch.forEach((crop, n) => fillTensor(input, n * 3 * 112 * 112, crop, 112, 127.5));
    const r = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', input, [batch.length, 3, 112, 112]) });
    const data = r[rec.outputNames[0]].data;
    for (let n = 0; n < batch.length; n++) {
      const v = data.subarray(n * 512, n * 512 + 512);
      out.push(Object.assign(normalise(v), { norm: Math.hypot(...v) })); // raw length tracks how recognisable the face is
    }
  }
  return out;
}

/** Pixel box -> fractions [x, y, w, h] of the image. */
export const relativeBox = (img, [x1, y1, x2, y2]) => [x1 / img.width, y1 / img.height, (x2 - x1) / img.width, (y2 - y1) / img.height];

/** May this face start a new person? */
export const isAnchor = (score, px, norm) => score >= C.anchorScore && px >= C.anchorPx && norm >= C.anchorNorm;

// ---------- the two photo paths ----------

/** Indexing: every face that passes the quality gate, embedded. */
export async function photoFaces(input) {
  const img = await loadImage(input);
  const kept = [];
  for (const f of await detect(img)) {
    if (f.score < C.indexScore || minSide(f) < C.minFacePx) continue;
    const crop = align(img, f.kps);
    if (sharpness(crop) < C.blurMin) continue;
    kept.push({ bbox: relativeBox(img, f.box), quality: f.score, px: minSide(f), crop });
  }
  const embeddings = await embed(kept.map((f) => f.crop));
  return kept
    .map(({ crop, px, ...f }, i) => ({ ...f, embedding: embeddings[i], anchor: isAnchor(f.quality, px, embeddings[i].norm) }))
    .filter((f) => f.embedding.norm >= C.minNorm);
}

/** Enrollment: the largest face, retrying on centre crops. Returns null if there is none. */
export async function selfieEmbedding(input) {
  const full = await loadImage(input);
  for (const fraction of [1, ...C.selfieCrops]) {
    const img = fraction === 1 ? full : await centreCrop(full, fraction);
    const faces = (await detect(img, C.selfieScore)).filter((f) => minSide(f) >= C.minFacePx);
    if (!faces.length) continue;
    const area = (f) => (f.box[2] - f.box[0]) * (f.box[3] - f.box[1]);
    const biggest = faces.reduce((a, b) => (area(b) > area(a) ? b : a));
    return (await embed([align(img, biggest.kps)]))[0];
  }
  return null;
}

/** Something sharp can decode: HEIC (HEVC) goes through heic-convert when libvips can't read it. */
export async function decodable(file, mime) {
  if (!/heic|heif/i.test(mime)) return file;
  try {
    await sharp(file).resize(8).toBuffer();
    return file;
  } catch {
    const { default: convert } = await import('heic-convert');
    return await convert({ buffer: await readFile(file), format: 'JPEG', quality: 0.92 });
  }
}
