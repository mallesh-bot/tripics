// decode -> sample -> detect -> track -> quality gate -> best shot -> embed once per track.
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { faceConfig as C } from '../faceConfig.js';
import { createTracker } from './bytetrack.js';
import { align, detect, embed, isAnchor, minSide, normalise, relativeBox, sharpness } from './pipeline.js';

/** Sampled frames as { data: RGB, width, height }. ffmpeg applies the video's rotation. */
export async function* frames(file) {
  const scale = `scale='min(${C.maxSide},iw)':'min(${C.maxSide},ih)':force_original_aspect_ratio=decrease`;
  const p = spawn('ffmpeg', ['-protocol_whitelist', 'file,pipe', '-v', 'error', '-i', file, '-an', '-vf', `fps=${C.videoFps},${scale}`, '-f', 'image2pipe', '-c:v', 'ppm', '-pix_fmt', 'rgb24', 'pipe:1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let error = '';
  p.stderr.on('data', (d) => (error = (error + d).slice(-500)));
  const exit = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', resolve);
  });
  exit.catch(() => {});
  let chunks = [];
  let have = 0;
  let need = 0;
  let header = null;
  try {
    for await (const chunk of p.stdout) {
      chunks.push(chunk);
      have += chunk.length;
      while (have >= (header ? need : 32)) {
        let buf = Buffer.concat(chunks);
        if (!header) {
          const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(buf.subarray(0, 32).toString('latin1'));
          if (!m) throw new Error('Unreadable video frame');
          header = { width: Number(m[1]), height: Number(m[2]), skip: m[0].length };
          need = header.skip + header.width * header.height * 3;
        }
        if (buf.length < need) {
          chunks = [buf];
          break;
        }
        yield { data: buf.subarray(header.skip, need), width: header.width, height: header.height };
        buf = buf.subarray(need);
        chunks = buf.length ? [buf] : [];
        have = buf.length;
        header = null;
      }
    }
    if ((await exit) !== 0) throw new Error(`ffmpeg failed: ${error}`);
  } finally {
    if (p.exitCode === null) p.kill();
  }
}

/** 1 when the nose sits midway between the eyes and between the mouth corners. */
export function frontalness([leftEye, rightEye, nose, leftMouth, rightMouth]) {
  const ratio = (a, b) => {
    const [x, y] = [Math.hypot(nose[0] - a[0], nose[1] - a[1]), Math.hypot(nose[0] - b[0], nose[1] - b[1])];
    return Math.min(x, y) / (Math.max(x, y) || 1);
  };
  return (ratio(leftEye, rightEye) + ratio(leftMouth, rightMouth)) / 2;
}

async function thumbnail(img, [x1, y1, x2, y2]) {
  const size = Math.max(x2 - x1, y2 - y1) * 1.5;
  const left = Math.max(0, Math.round((x1 + x2 - size) / 2));
  const top = Math.max(0, Math.round((y1 + y2 - size) / 2));
  return sharp(img.data, { raw: { width: img.width, height: img.height, channels: 3 } })
    .extract({ left, top, width: Math.min(img.width - left, Math.round(size)), height: Math.min(img.height - top, Math.round(size)) })
    .resize(160, 160, { fit: 'cover' })
    .webp({ quality: 82 })
    .toBuffer();
}

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

/**
 * Appearance re-ID. At 2 fps a moving camera shifts a face further than its own width, so
 * position alone splits one person into many short tracks: join them by what they look like
 * (never two that share a frame, unless near-identical).
 */
export function stitch(tracks) {
  const out = tracks.map((t) => ({ ...t, weight: t.frames.size }));
  for (;;) {
    let best = null;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const s = dot(out[i].embedding, out[j].embedding);
        if (s < C.assignSimilarity || s <= (best?.s ?? 0)) continue;
        if (s >= C.videoSameFace || ![...out[j].frames].some((f) => out[i].frames.has(f))) best = { i, j, s };
      }
    }
    if (!best) return out.map(({ weight: _w, ...t }) => t);
    const [a, b] = [out[best.i], out.splice(best.j, 1)[0]];
    const top = b.quality > a.quality ? b : a;
    out[best.i] = {
      ...top,
      trackId: a.trackId,
      startMs: Math.min(a.startMs, b.startMs),
      endMs: Math.max(a.endMs, b.endMs),
      anchor: a.anchor || b.anchor,
      embedding: normalise(a.embedding.map((x, k) => x * a.weight + b.embedding[k] * b.weight)),
      frames: new Set([...a.frames, ...b.frames]),
      weight: a.weight + b.weight,
    };
  }
}

/** One entry per face track: { trackId, startMs, endMs, bbox, quality, embedding, thumb }. */
export async function videoFaces(file) {
  const track = createTracker();
  const tracks = new Map();
  let n = 0;
  for await (const img of frames(file)) {
    const ms = Math.round((n++ * 1000) / C.videoFps);
    for (const { trackId, det } of track(await detect(img, C.trackLow))) {
      let t = tracks.get(trackId);
      if (!t) tracks.set(trackId, (t = { trackId, startMs: ms, endMs: ms, frames: new Set(), best: [] }));
      t.endMs = ms;
      t.frames.add(ms);
      if (det.score < C.indexScore || minSide(det) < C.minFacePx) continue;
      const crop = align(img, det.kps);
      const blur = sharpness(crop);
      if (blur < C.blurMin) continue;
      const rank = det.score * Math.min(1, minSide(det) / 112) * Math.min(1, blur / (C.blurMin * 4)) * frontalness(det.kps);
      if (t.best.length >= C.videoTopCrops && rank <= t.best.at(-1).rank) continue;
      t.best.push({ rank, crop, px: minSide(det), quality: det.score, bbox: relativeBox(img, det.box), thumb: await thumbnail(img, det.box) });
      t.best.sort((a, b) => b.rank - a.rank);
      t.best.length = Math.min(t.best.length, C.videoTopCrops);
    }
  }
  const kept = [...tracks.values()].filter((t) => t.best.length); // length is judged after joining
  const embeddings = await embed(kept.flatMap((t) => t.best.map((b) => b.crop)));
  let at = 0;
  const faces = kept.flatMap((t) => {
    const mine = embeddings.slice(at, (at += t.best.length));
    const good = t.best.map((b, i) => ({ ...b, e: mine[i] })).filter((b) => b.e.norm >= C.minNorm);
    if (!good.length) return [];
    const mean = new Float32Array(512);
    for (const { e } of good) for (let i = 0; i < 512; i++) mean[i] += e[i] / good.length;
    const { quality, bbox, thumb } = good[0];
    const anchor = good.some((b) => isAnchor(b.quality, b.px, b.e.norm));
    return { trackId: t.trackId, startMs: t.startMs, endMs: t.endMs, bbox, quality, thumb, anchor, embedding: normalise(mean), frames: t.frames };
  });
  // A short track is usually a false positive, unless one of its crops is a clear face.
  return stitch(faces).filter((t) => t.anchor || t.frames.size >= C.videoMinTrackFrames);
}
