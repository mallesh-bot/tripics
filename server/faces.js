// Face grouping. Detection happens in the uploader's browser; the server only stores
// 128-number descriptors and groups them into people, strictly within one trip.
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { config, paths } from './config.js';
import { q, tx } from './db.js';

const { matchThreshold: THRESHOLD, neighbours: K } = config.faces;

export const toDescriptor = (blob) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
const toBlob = (arr) => Buffer.from(new Float32Array(arr).buffer);

function dist(a, b) {
  let s = 0;
  for (let i = 0; i < 128; i++) {
    const d = a[i] - b[i];
    s += d * d;
  }
  return Math.sqrt(s);
}

/** Average distance from d to the K nearest of the given descriptors. */
function personDistance(d, descs) {
  const ds = descs.map((x) => dist(d, x)).sort((a, b) => a - b);
  const n = Math.min(K, ds.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += ds[i];
  return s / n;
}

function loadAssigned(tripId) {
  const rows = q(
    'SELECT id, person_id, media_id, descriptor FROM faces WHERE trip_id = ? AND person_id IS NOT NULL AND not_face = 0',
  ).all(tripId);
  const byPerson = new Map();
  for (const r of rows) {
    let p = byPerson.get(r.person_id);
    if (!p) byPerson.set(r.person_id, (p = { descs: [], media: new Set() }));
    p.descs.push(toDescriptor(r.descriptor));
    p.media.add(r.media_id);
  }
  return byPerson;
}

/** Best person for descriptor d, skipping people already present in this photo. */
function bestMatch(d, byPerson, blocked) {
  let best = null;
  let bestD = Infinity;
  for (const [pid, p] of byPerson) {
    if (blocked.has(pid)) continue;
    const pd = personDistance(d, p.descs);
    if (pd < bestD) {
      bestD = pd;
      best = pid;
    }
  }
  return bestD < THRESHOLD ? best : null;
}

function newPerson(tripId) {
  return Number(q('INSERT INTO people (trip_id) VALUES (?)').run(tripId).lastInsertRowid);
}

/**
 * Store faces detected in the browser for one media item and assign each to a person.
 * faces: [{ box: {x,y,w,h} (0..1), score, descriptor: number[128] }]
 */
export function addFaces(media, faces) {
  const clean = [];
  for (const f of faces.slice(0, 100)) {
    const b = f?.box;
    if (!b || !Array.isArray(f.descriptor) || f.descriptor.length !== 128) continue;
    if (!f.descriptor.every(Number.isFinite)) continue;
    const box = [b.x, b.y, b.w, b.h].map(Number);
    if (!box.every((v) => v >= -0.05 && v <= 1.05)) continue;
    if (!(f.score >= config.faces.minScore)) continue;
    clean.push({ box, score: Number(f.score), descriptor: f.descriptor });
  }
  const existing = q('SELECT COUNT(*) n FROM faces WHERE media_id = ?').get(media.id).n;
  if (existing > 0) return { added: 0 }; // already processed (idempotent)

  const ids = tx(() => {
    const byPerson = loadAssigned(media.trip_id);
    const blocked = new Set();
    const out = [];
    for (const f of clean) {
      const d = new Float32Array(f.descriptor);
      let pid = bestMatch(d, byPerson, blocked);
      if (!pid) {
        pid = newPerson(media.trip_id);
        byPerson.set(pid, { descs: [], media: new Set() });
      }
      blocked.add(pid);
      byPerson.get(pid).descs.push(d);
      const id = Number(
        q(
          'INSERT INTO faces (media_id, trip_id, person_id, box_x, box_y, box_w, box_h, score, descriptor) VALUES (?,?,?,?,?,?,?,?,?)',
        ).run(media.id, media.trip_id, pid, ...f.box, f.score, toBlob(f.descriptor)).lastInsertRowid,
      );
      out.push(id);
    }
    return out;
  });
  return { added: ids.length };
}

/** Crop 160px face thumbnails from the media's preview for faces that don't have one yet. */
export async function cropFaceThumbs(mediaId) {
  const m = q('SELECT id, trip_id, preview_path FROM media WHERE id = ?').get(mediaId);
  if (!m?.preview_path || !existsSync(m.preview_path)) return;
  const faces = q('SELECT * FROM faces WHERE media_id = ? AND thumb_path IS NULL').all(mediaId);
  if (!faces.length) return;
  const img = sharp(m.preview_path);
  const { width: W, height: H } = await img.metadata();
  const dir = join(paths.faces, String(m.trip_id));
  await mkdir(dir, { recursive: true });
  for (const f of faces) {
    const size = Math.max(f.box_w * W, f.box_h * H) * 1.5;
    const cx = (f.box_x + f.box_w / 2) * W;
    const cy = (f.box_y + f.box_h / 2) * H;
    const left = Math.max(0, Math.round(cx - size / 2));
    const top = Math.max(0, Math.round(cy - size / 2));
    const w = Math.max(1, Math.min(W - left, Math.round(size)));
    const h = Math.max(1, Math.min(H - top, Math.round(size)));
    const out = join(dir, `${f.id}.webp`);
    try {
      await sharp(m.preview_path).extract({ left, top, width: w, height: h }).resize(160, 160, { fit: 'cover' }).webp({ quality: 82 }).toFile(out);
      q('UPDATE faces SET thumb_path = ? WHERE id = ?').run(out, f.id);
    } catch (err) {
      console.warn('[faces] crop failed', f.id, err.message);
    }
  }
}

/** Delete faces (rows + thumbnails). */
export async function deleteFaces(faceRows) {
  for (const f of faceRows) {
    q('DELETE FROM faces WHERE id = ?').run(f.id);
    if (f.thumb_path) await rm(f.thumb_path, { force: true });
  }
}

/** Remove people with no faces left, clearing claims and covers that pointed at them. */
export function pruneEmptyPeople(tripId) {
  const empty = q(
    'SELECT p.id FROM people p WHERE p.trip_id = ? AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_id = p.id AND f.not_face = 0)',
  ).all(tripId);
  for (const { id } of empty) {
    q('UPDATE members SET claimed_person_id = NULL WHERE claimed_person_id = ?').run(id);
    q('UPDATE faces SET person_id = NULL WHERE person_id = ?').run(id);
    q('DELETE FROM people WHERE id = ?').run(id);
  }
  return empty.length;
}

/**
 * Re-run grouping for a trip (FACE-7). Manually placed faces and names stay fixed.
 * Density-style approach: greedy assignment seeded by manual faces, then refinement
 * passes that re-assign faces and merge groups whose members are mutually close.
 */
export function recluster(tripId) {
  const rows = q('SELECT id, person_id, media_id, descriptor, manual FROM faces WHERE trip_id = ? AND not_face = 0 ORDER BY score DESC').all(tripId);
  const faces = rows.map((r) => ({ ...r, d: toDescriptor(r.descriptor), cluster: null }));
  const clusters = []; // { personId|null, faces: Set }
  const seedOf = new Map();
  for (const f of faces.filter((f) => f.manual && f.person_id)) {
    let c = seedOf.get(f.person_id);
    if (!c) {
      c = { personId: f.person_id, faces: new Set(), fixed: true };
      seedOf.set(f.person_id, c);
      clusters.push(c);
    }
    c.faces.add(f);
    f.cluster = c;
  }
  const auto = faces.filter((f) => !f.manual || !f.person_id);

  const clusterDist = (f, c) => {
    const others = [...c.faces].filter((x) => x !== f);
    if (!others.length) return Infinity;
    if (others.some((x) => x.media_id === f.media_id)) return Infinity; // same photo can't be same person
    return personDistance(f.d, others.map((x) => x.d));
  };
  const assign = (f) => {
    let best = null;
    let bestD = THRESHOLD;
    for (const c of clusters) {
      if (!c.faces.size) continue;
      const d = clusterDist(f, c);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best;
  };

  for (const f of auto) {
    const c = assign(f) || (clusters.push({ personId: null, faces: new Set(), fixed: false }), clusters.at(-1));
    c.faces.add(f);
    f.cluster = c;
  }

  for (let pass = 0; pass < 3; pass++) {
    // Re-assign each automatic face to its best cluster.
    for (const f of auto) {
      f.cluster.faces.delete(f);
      const c = assign(f) || (f.cluster.faces.size === 0 ? f.cluster : (clusters.push({ personId: null, faces: new Set(), fixed: false }), clusters.at(-1)));
      c.faces.add(f);
      f.cluster = c;
    }
    // Merge clusters whose faces are close on average (and never share a photo).
    const live = clusters.filter((c) => c.faces.size);
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i];
        const b = live[j];
        if (!a.faces.size || !b.faces.size || (a.fixed && b.fixed)) continue;
        const am = new Set([...a.faces].map((f) => f.media_id));
        if ([...b.faces].some((f) => am.has(f.media_id))) continue;
        let s = 0;
        let n = 0;
        for (const f of b.faces) {
          s += personDistance(f.d, [...a.faces].map((x) => x.d));
          n++;
        }
        if (s / n < THRESHOLD * 0.95) {
          const [keep, drop] = b.fixed ? [b, a] : [a, b];
          for (const f of drop.faces) {
            keep.faces.add(f);
            f.cluster = keep;
          }
          drop.faces.clear();
        }
      }
    }
  }

  // Map new clusters back onto existing people (majority vote) so names and claims survive.
  const used = new Set(clusters.filter((c) => c.personId).map((c) => c.personId));
  for (const c of clusters.filter((c) => c.faces.size && !c.personId).sort((a, b) => b.faces.size - a.faces.size)) {
    const votes = new Map();
    for (const f of c.faces) if (f.person_id && !used.has(f.person_id)) votes.set(f.person_id, (votes.get(f.person_id) || 0) + 1);
    const top = [...votes].sort((a, b) => b[1] - a[1])[0];
    if (top) {
      c.personId = top[0];
      used.add(top[0]);
    }
  }

  return tx(() => {
    let created = 0;
    for (const c of clusters) {
      if (!c.faces.size) continue;
      if (!c.personId) {
        c.personId = newPerson(tripId);
        created++;
      }
      for (const f of c.faces) if (f.person_id !== c.personId) q('UPDATE faces SET person_id = ? WHERE id = ?').run(c.personId, f.id);
    }
    const removed = pruneEmptyPeople(tripId);
    return { faces: faces.length, people: clusters.filter((c) => c.faces.size).length, created, removed };
  });
}
