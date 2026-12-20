// ByteTrack (Zhang et al. 2022): Kalman prediction plus two-stage IoU association,
// so weak detections keep an existing track alive instead of being thrown away.
import { faceConfig as C } from '../faceConfig.js';
import { iou } from './pipeline.js';

// Constant-velocity Kalman filter. ByteTrack's matrices only couple each measurement
// with its own velocity, so four independent 2-state filters are equivalent.
const noise = (h) => ({
  p: [h / 20, h / 20, 1e-2, h / 20],
  v: [h / 160, h / 160, 1e-5, h / 160],
  m: [h / 20, h / 20, 1e-1, h / 20],
});
const toXYAH = ([x1, y1, x2, y2]) => [(x1 + x2) / 2, (y1 + y2) / 2, (x2 - x1) / (y2 - y1), y2 - y1];

class Track {
  constructor(id, det) {
    this.id = id;
    const n = noise(det.box[3] - det.box[1]);
    this.s = toXYAH(det.box).map((z, i) => ({ x: z, v: 0, pp: (2 * n.p[i]) ** 2, pv: 0, vv: (10 * n.v[i]) ** 2 }));
    this.lost = 0;
    this.hits = 1;
  }

  predict() {
    const n = noise(this.s[3].x);
    if (this.lost) this.s[3].v = 0; // as in ByteTrack: don't let a lost box keep growing
    for (const [i, k] of this.s.entries()) {
      k.x += k.v;
      k.pp += 2 * k.pv + k.vv + n.p[i] ** 2;
      k.pv += k.vv;
      k.vv += n.v[i] ** 2;
    }
  }

  update(det) {
    const n = noise(this.s[3].x);
    for (const [i, z] of toXYAH(det.box).entries()) {
      const k = this.s[i];
      const S = k.pp + n.m[i] ** 2;
      const [gx, gv] = [k.pp / S, k.pv / S];
      const y = z - k.x;
      k.x += gx * y;
      k.v += gv * y;
      k.vv -= gv * k.pv;
      k.pv *= 1 - gx;
      k.pp *= 1 - gx;
    }
    this.lost = 0;
    this.hits++;
  }

  get box() {
    const [cx, cy, a, h] = this.s.map((k) => k.x);
    return [cx - (a * h) / 2, cy - h / 2, cx + (a * h) / 2, cy + h / 2];
  }
}

/** Hungarian algorithm (minimum cost). Returns [[row, col]] for a rectangular matrix. */
function assignment(cost) {
  const rows = cost.length;
  const cols = rows ? cost[0].length : 0;
  if (!rows || !cols) return [];
  if (rows > cols) return assignment(cost[0].map((_, j) => cost.map((r) => r[j]))).map(([a, b]) => [b, a]);
  const u = new Array(rows + 1).fill(0);
  const v = new Array(cols + 1).fill(0);
  const p = new Array(cols + 1).fill(0);
  const way = new Array(cols + 1).fill(0);
  for (let i = 1; i <= rows; i++) {
    p[0] = i;
    let j0 = 0;
    const min = new Array(cols + 1).fill(Infinity);
    const used = new Array(cols + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= cols; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < min[j]) {
          min[j] = cur;
          way[j] = j0;
        }
        if (min[j] < delta) {
          delta = min[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= cols; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else min[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      p[j0] = p[way[j0]];
      j0 = way[j0];
    } while (j0);
  }
  const out = [];
  for (let j = 1; j <= cols; j++) if (p[j]) out.push([p[j] - 1, j - 1]);
  return out;
}

export function createTracker() {
  let tracks = [];
  let nextId = 1;
  let frame = 0;

  const match = (candidates, dets, minIou) => {
    const overlap = candidates.map((t) => dets.map((d) => iou(t.box, d.box)));
    return assignment(overlap.map((r) => r.map((v) => 1 - v)))
      .filter(([i, j]) => overlap[i][j] >= minIou)
      .map(([i, j]) => [candidates[i], dets[j]]);
  };

  /** One sampled frame. Returns [{ trackId, det }] for the tracks seen in it. */
  return function update(detections) {
    frame++;
    const high = detections.filter((d) => d.score >= C.trackHigh);
    const low = detections.filter((d) => d.score < C.trackHigh && d.score >= C.trackLow);
    for (const t of tracks) t.predict();
    const confirmed = tracks.filter((t) => t.hits > 1 || t.born === 1);
    const tentative = tracks.filter((t) => !confirmed.includes(t));
    const seen = [];
    const usedTracks = new Set();
    const usedDets = new Set();
    const take = (pairs) => {
      for (const [t, d] of pairs) {
        t.update(d);
        usedTracks.add(t);
        usedDets.add(d);
        seen.push({ trackId: t.id, det: d });
      }
    };
    take(match(confirmed, high, C.trackMatchIou));
    take(match(confirmed.filter((t) => !usedTracks.has(t) && !t.lost), low, C.trackLowMatchIou));
    take(match(tentative, high.filter((d) => !usedDets.has(d)), C.trackMatchIou));
    for (const t of tracks) if (!usedTracks.has(t)) t.lost++;
    tracks = tracks.filter((t) => usedTracks.has(t) || (confirmed.includes(t) && t.lost <= C.trackMaxLost));
    for (const d of high) {
      if (usedDets.has(d) || d.score < C.trackNew) continue;
      const t = new Track(nextId++, d);
      t.born = frame;
      tracks.push(t);
      seen.push({ trackId: t.id, det: d });
    }
    return seen;
  };
}
