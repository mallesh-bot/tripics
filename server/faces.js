// Face storage and grouping (Postgres + pgvector). People never cross trips.
// A person's centroid is a running SUM of its faces' embeddings plus a count; cosine
// distance ignores the sum's length, so it is never rescanned or renormalised.
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { paths } from './config.js';
import { q } from './db.js';
import { fromVector, query, toVector, transaction } from './faceDb.js';
import { faceConfig as C } from './faceConfig.js';

// Face writes run one at a time, so matching never races itself.
let chain = Promise.resolve();
const locked = (fn) => {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
};

// ---------- centroid bookkeeping ----------

// Video faces are soft and small: at full weight they drag a person's centroid and pull in strangers.
const weighted = (f) => `CASE WHEN ${f}.track_id IS NULL THEN ${f}.embedding ELSE ${f}.embedding * array_fill(${Number(C.videoWeight)}::real, ARRAY[512])::vector END`;

async function linkFace(t, personId, faceId) {
  await t(
    `UPDATE persons SET
       centroid_sum = COALESCE(centroid_sum + (SELECT ${weighted('f')} FROM faces f WHERE f.id = $2), (SELECT ${weighted('f')} FROM faces f WHERE f.id = $2)),
       face_count = face_count + 1
     WHERE id = $1`,
    [personId, faceId],
  );
  await t('UPDATE faces SET person_id = $1 WHERE id = $2', [personId, faceId]);
}

async function leave(t, faceId) {
  await t(
    `UPDATE persons p SET centroid_sum = CASE WHEN p.face_count > 1 THEN p.centroid_sum - (${weighted('f')}) END, face_count = p.face_count - 1
     FROM faces f WHERE f.id = $1 AND p.id = f.person_id`,
    [faceId],
  );
  await t('UPDATE faces SET person_id = NULL WHERE id = $1', [faceId]);
  await t('UPDATE persons SET cover_face_id = NULL WHERE cover_face_id = $1', [faceId]);
}

const newPerson = async (t, tripId, name = null) =>
  Number((await t('INSERT INTO persons (trip_id, name) VALUES ($1, $2) RETURNING id', [tripId, name]))[0].id);

const forgetClaims = (ids) => {
  for (const id of ids) q('UPDATE members SET claimed_person_id = NULL WHERE claimed_person_id = ?').run(id);
};

/** Remove people with no faces left. */
async function prune(tripId) {
  const gone = await query('DELETE FROM persons WHERE trip_id = $1 AND face_count <= 0 RETURNING id', [tripId]);
  forgetClaims(gone.map((r) => Number(r.id)));
}

const thumbPath = (tripId, faceId) => join(paths.faces, String(tripId), `${faceId}.webp`);

// Two faces in one photo, or on screen together in one video, are different people.
const together = (a, b) => `${a}.photo_id = ${b}.photo_id AND (${a}.start_ms IS NULL OR (${a}.start_ms <= ${b}.end_ms AND ${b}.start_ms <= ${a}.end_ms))`;

// ---------- indexing ----------

/** Put a face with the closest person, if close enough. People already in that frame are skipped. */
async function assign(t, tripId, faceId) {
  const [best, next] = await t(
    `SELECT p.id, 1 - (p.centroid_sum <=> f.embedding) AS similarity FROM persons p, faces f
     WHERE f.id = $1 AND p.trip_id = $2 AND p.face_count > 0
       AND NOT EXISTS (SELECT 1 FROM faces a WHERE a.person_id = p.id AND ${together('a', 'f')})
     ORDER BY p.centroid_sum <=> f.embedding LIMIT 2`,
    [faceId, tripId],
  );
  if (!best) return;
  const clearlyClosest = best.similarity >= C.weakSimilarity && best.similarity - (next?.similarity ?? 0) >= C.weakMargin;
  if (best.similarity >= C.assignSimilarity || clearlyClosest) await linkFace(t, best.id, faceId);
}

/**
 * Store one photo's or video's faces and assign each to the closest existing person.
 * found: [{ bbox:[x,y,w,h], quality, embedding, trackId?, startMs?, endMs?, thumb? }]
 */
export function addFaces(media, found) {
  return locked(async () => {
    if (!q('SELECT 1 FROM media WHERE id = ?').get(media.id)) return { added: 0 }; // deleted meanwhile
    if ((await query('SELECT 1 FROM faces WHERE photo_id = $1 LIMIT 1', [media.id])).length) return { added: 0 };
    const thumbs = [];
    await transaction(async (t) => {
      for (const f of found) {
        const vector = toVector(f.embedding);
        const [{ id }] = await t(
          `INSERT INTO faces (trip_id, photo_id, bbox, embedding, quality, track_id, start_ms, end_ms, anchor)
           VALUES ($1, $2, $3::real[], $4::vector, $5, $6, $7, $8, $9) RETURNING id`,
          [media.trip_id, media.id, `{${f.bbox.join(',')}}`, vector, f.quality, f.trackId ?? null, f.startMs ?? null, f.endMs ?? null, f.anchor ?? true],
        );
        await assign(t, media.trip_id, id);
        if (f.thumb) thumbs.push({ id: Number(id), thumb: f.thumb });
      }
    });
    await mkdir(join(paths.faces, String(media.trip_id)), { recursive: true });
    for (const { id, thumb } of thumbs) {
      await writeFile(thumbPath(media.trip_id, id), thumb);
      await query('UPDATE faces SET thumbnail_path = $1 WHERE id = $2', [thumbPath(media.trip_id, id), id]);
    }
    return { added: found.length };
  });
}

/** Cut 160px face thumbnails from a photo's preview for faces that don't have one. */
export async function cropFaceThumbs(mediaId) {
  const m = q('SELECT trip_id, preview_path FROM media WHERE id = ?').get(mediaId);
  if (!m?.preview_path || !existsSync(m.preview_path)) return;
  const faces = await query('SELECT id, bbox, thumbnail_path FROM faces WHERE photo_id = $1 AND track_id IS NULL', [mediaId]);
  const missing = faces.filter((f) => !f.thumbnail_path || !existsSync(f.thumbnail_path));
  if (!missing.length) return;
  const { width: W, height: H } = await sharp(m.preview_path).metadata();
  await mkdir(join(paths.faces, String(m.trip_id)), { recursive: true });
  for (const f of missing) {
    const [x, y, w, h] = f.bbox;
    const size = Math.max(w * W, h * H) * 1.5;
    const left = Math.max(0, Math.round((x + w / 2) * W - size / 2));
    const top = Math.max(0, Math.round((y + h / 2) * H - size / 2));
    const out = thumbPath(m.trip_id, f.id);
    try {
      await sharp(m.preview_path)
        .extract({ left, top, width: Math.max(1, Math.min(W - left, Math.round(size))), height: Math.max(1, Math.min(H - top, Math.round(size))) })
        .resize(160, 160, { fit: 'cover' })
        .webp({ quality: 82 })
        .toFile(out);
      await query('UPDATE faces SET thumbnail_path = $1 WHERE id = $2', [out, f.id]);
    } catch (err) {
      console.warn('[faces] crop failed', f.id, err.message);
    }
  }
}

// ---------- batch clustering of unassigned faces ----------

const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/**
 * Agglomerative clustering, average linkage, nearest-neighbour-chain algorithm.
 * groups: initial clusters (arrays of item indexes). distance(i, j) may be Infinity (cannot link).
 */
export async function agglomerate(groups, distance, cut) {
  const n = groups.length;
  const d = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let s = 0;
      for (const a of groups[i]) for (const b of groups[j]) s += distance(a, b);
      d[i * n + j] = d[j * n + i] = s / (groups[i].length * groups[j].length);
    }
    if (i % 100 === 99) await new Promise((r) => setImmediate(r)); // keep the server responsive
  }
  const members = groups.map((g) => [...g]);
  const active = new Set(members.keys());
  const done = [];
  const chainStack = [];
  while (active.size) {
    if (!chainStack.length) chainStack.push(active.values().next().value);
    const a = chainStack.at(-1);
    const prev = chainStack.at(-2);
    let best = prev ?? -1;
    let bestD = prev === undefined ? Infinity : d[a * n + prev];
    for (const b of active) if (b !== a && d[a * n + b] < bestD) [best, bestD] = [b, d[a * n + b]];
    if (best < 0 || bestD > cut) {
      // Average linkage never brings clusters closer later, so this one is finished.
      active.delete(a);
      done.push(members[a]);
      chainStack.pop();
    } else if (best === prev) {
      chainStack.length -= 2;
      const [na, nb] = [members[a].length, members[best].length];
      for (const k of active) {
        if (k === a || k === best) continue;
        d[a * n + k] = d[k * n + a] = (na * d[a * n + k] + nb * d[best * n + k]) / (na + nb);
      }
      members[a].push(...members[best]);
      active.delete(best);
    } else chainStack.push(best);
  }
  return done;
}

/** Cluster a trip's unassigned faces; a cluster seen in 2+ photos becomes a person. */
export function clusterUnassigned(tripId) {
  return locked(async () => {
    // Merges are permanent: an unassigned face linked to an assigned one joins that person.
    await transaction(async (t) => {
      const linked = await t(
        `SELECT DISTINCT ON (u.id) u.id, a.person_id FROM must_link m
         JOIN faces u ON u.id IN (m.face_a, m.face_b)
         JOIN faces a ON a.id IN (m.face_a, m.face_b) AND a.id <> u.id
         WHERE u.trip_id = $1 AND u.person_id IS NULL AND NOT u.not_face AND a.person_id IS NOT NULL`,
        [tripId],
      );
      for (const f of linked) await linkFace(t, f.person_id, f.id);
    });
    // shortcut: the distance matrix is n^2, so one run takes the 6000 best faces; partition by day if a trip outgrows it.
    const rows = await query(
      `SELECT id, photo_id, start_ms, end_ms, embedding::text AS embedding FROM faces
       WHERE trip_id = $1 AND person_id IS NULL AND anchor AND NOT not_face ORDER BY quality DESC LIMIT 6000`,
      [tripId],
    );
    const faces = rows.map((r) => ({ ...r, id: Number(r.id), v: fromVector(r.embedding) }));
    const index = new Map(faces.map((f, i) => [f.id, i]));
    const parent = faces.map((_, i) => i);
    const root = (i) => (parent[i] === i ? i : (parent[i] = root(parent[i])));
    for (const l of await query('SELECT face_a, face_b FROM must_link')) {
      const [a, b] = [index.get(Number(l.face_a)), index.get(Number(l.face_b))];
      if (a !== undefined && b !== undefined) parent[root(a)] = root(b);
    }
    const groups = new Map();
    faces.forEach((_, i) => groups.set(root(i), [...(groups.get(root(i)) || []), i]));
    const overlap = (a, b) => a.photo_id === b.photo_id && (a.start_ms == null || (a.start_ms <= b.end_ms && b.start_ms <= a.end_ms));
    const clusters = await agglomerate(
      [...groups.values()],
      (i, j) => (overlap(faces[i], faces[j]) ? Infinity : 1 - dot(faces[i].v, faces[j].v)),
      C.clusterDistance,
    );
    let created = 0;
    for (const c of clusters) {
      if (new Set(c.map((i) => faces[i].photo_id)).size < C.clusterMinPhotos) continue;
      await transaction(async (t) => {
        const personId = await newPerson(t, tripId);
        for (const i of c) await linkFace(t, personId, faces[i].id);
      });
      created++;
    }
    // Now try everything still unassigned (weak faces, and videos indexed before their person existed).
    await transaction(async (t) => {
      const left = await t('SELECT id FROM faces WHERE trip_id = $1 AND person_id IS NULL AND NOT not_face ORDER BY quality DESC', [tripId]);
      for (const f of left) await assign(t, tripId, f.id);
    });
    return { faces: faces.length, created };
  });
}

export const tripsWithUnassigned = async () =>
  (await query('SELECT DISTINCT trip_id FROM faces WHERE person_id IS NULL AND NOT not_face')).map((r) => r.trip_id);

// ---------- reading ----------

export const getPerson = async (id) => (await query('SELECT id::int, trip_id, name, cover_face_id::int FROM persons WHERE id = $1', [id]))[0];
export const getFace = async (id) =>
  (await query('SELECT id::int, trip_id, photo_id, person_id::int, thumbnail_path FROM faces WHERE id = $1', [id]))[0];

export const listPeople = (tripId) =>
  query(
    `SELECT p.id::int, p.name, p.cover_face_id::int, count(DISTINCT f.photo_id)::int AS n,
       array_agg(f.id::int ORDER BY f.manual DESC, f.quality DESC) FILTER (WHERE f.thumbnail_path IS NOT NULL) AS with_thumb
     FROM persons p JOIN faces f ON f.person_id = p.id AND NOT f.not_face
     WHERE p.trip_id = $1 GROUP BY p.id`,
    [tripId],
  );

export const personFaces = (personId) =>
  query(
    `SELECT id::int, photo_id AS "mediaId", start_ms AS "startMs", manual, quality AS score, thumbnail_path IS NOT NULL AS "hasThumb"
     FROM faces WHERE person_id = $1 AND NOT not_face ORDER BY photo_id DESC, start_ms`,
    [personId],
  );

export const photoFaceList = async (mediaId) =>
  (
    await query(
      `SELECT f.id::int, f.bbox, f.start_ms, f.end_ms, f.person_id::int, p.name FROM faces f
       LEFT JOIN persons p ON p.id = f.person_id WHERE f.photo_id = $1 AND NOT f.not_face ORDER BY f.start_ms, f.id`,
      [mediaId],
    )
  ).map((f) => ({ id: f.id, x: f.bbox[0], y: f.bbox[1], w: f.bbox[2], h: f.bbox[3], startMs: f.start_ms, endMs: f.end_ms, personId: f.person_id, personName: f.name }));

export const mediaIdsForPerson = async (personId) =>
  (await query('SELECT DISTINCT photo_id FROM faces WHERE person_id = $1 AND NOT not_face', [personId])).map((r) => r.photo_id);

/** Nearest faces to a selfie embedding, computed by Postgres, grouped per photo/video. */
export async function searchByEmbedding(tripId, embedding) {
  const rows = await query(
    `SELECT id::int, photo_id, start_ms, end_ms, 1 - d AS similarity FROM (
       SELECT id, photo_id, start_ms, end_ms, embedding <=> $1::vector AS d FROM faces
       WHERE trip_id = $2 AND NOT not_face ORDER BY embedding <=> $1::vector LIMIT $3
     ) nearest WHERE d <= $4 ORDER BY d`,
    [toVector(embedding), tripId, C.searchLimit, 1 - C.searchSimilarity],
  );
  const byMedia = new Map();
  for (const r of rows) {
    let m = byMedia.get(r.photo_id);
    if (!m) byMedia.set(r.photo_id, (m = { mediaId: r.photo_id, similarity: r.similarity, moments: [] }));
    if (r.start_ms != null) m.moments.push({ faceId: r.id, startMs: r.start_ms, endMs: r.end_ms });
  }
  for (const m of byMedia.values()) m.moments.sort((a, b) => a.startMs - b.startMs);
  return [...byMedia.values()];
}

// ---------- human edits ----------

export const renamePerson = (id, name) => query('UPDATE persons SET name = $1 WHERE id = $2', [name, id]);

export async function setCover(personId, faceId) {
  const rows = await query('UPDATE persons SET cover_face_id = $2 WHERE id = $1 AND EXISTS (SELECT 1 FROM faces WHERE id = $2 AND person_id = $1) RETURNING id', [personId, faceId]);
  return rows.length > 0;
}

/** Merge `from` into `into` and remember it as permanent must-links. */
export function mergePersons(from, into) {
  return locked(() =>
    transaction(async (t) => {
      const faces = await t('SELECT id, person_id FROM faces WHERE person_id IN ($1, $2) ORDER BY (person_id = $2) DESC, quality DESC', [from.id, into.id]);
      const anchor = faces[0].id;
      for (const f of faces.slice(1)) await t('INSERT INTO must_link (face_a, face_b) VALUES ($1, $2) ON CONFLICT DO NOTHING', [anchor, f.id]);
      await t('UPDATE faces SET person_id = $2, manual = true WHERE person_id = $1', [from.id, into.id]);
      await t('UPDATE faces SET manual = true WHERE person_id = $1', [into.id]);
      await t(
        `UPDATE persons i SET centroid_sum = i.centroid_sum + f.centroid_sum, face_count = i.face_count + f.face_count, name = COALESCE(i.name, f.name)
         FROM persons f WHERE i.id = $2 AND f.id = $1`,
        [from.id, into.id],
      );
      await t('DELETE FROM persons WHERE id = $1', [from.id]);
    }),
  );
}

/** Split: move one face to another person, a new person, or mark it "not a face". Returns the new person id. */
export function moveFace(face, { notFace, newName, personId }) {
  return locked(async () => {
    const target = await transaction(async (t) => {
      await t('DELETE FROM must_link WHERE face_a = $1 OR face_b = $1', [face.id]); // a split overrides an old merge
      await leave(t, face.id);
      if (notFace) {
        await t('UPDATE faces SET not_face = true, manual = true WHERE id = $1', [face.id]);
        return null;
      }
      const id = personId ?? (await newPerson(t, face.trip_id, newName));
      await linkFace(t, id, face.id);
      await t('UPDATE faces SET manual = true WHERE id = $1', [face.id]);
      return id;
    });
    await prune(face.trip_id);
    return target;
  });
}

// ---------- deletion ----------

const removeFiles = async (rows) => {
  for (const r of rows) if (r.thumbnail_path) await rm(r.thumbnail_path, { force: true });
};

export function deletePhotoFaces(tripId, mediaId) {
  return locked(async () => {
    const rows = await query('SELECT id, thumbnail_path FROM faces WHERE photo_id = $1', [mediaId]);
    await transaction(async (t) => {
      for (const f of rows) {
        await leave(t, f.id);
        await t('DELETE FROM faces WHERE id = $1', [f.id]);
      }
    });
    await removeFiles(rows);
    await prune(tripId);
  });
}

/** Face opt-out: a person, their embeddings and thumbnails. Returns the number of faces removed. */
export function deletePerson(personId) {
  return locked(async () => {
    const rows = await query('DELETE FROM faces WHERE person_id = $1 RETURNING thumbnail_path', [personId]);
    await query('DELETE FROM persons WHERE id = $1', [personId]);
    forgetClaims([personId]);
    await removeFiles(rows);
    return rows.length;
  });
}

export function deleteTripFaces(tripId) {
  return locked(async () => {
    await query('DELETE FROM faces WHERE trip_id = $1', [tripId]);
    await query('DELETE FROM persons WHERE trip_id = $1', [tripId]);
  });
}

// ---------- backup ----------

export async function exportFaces() {
  return {
    persons: await query('SELECT id::int, trip_id, name, centroid_sum::text, face_count, cover_face_id::int FROM persons'),
    faces: await query(
      'SELECT id::int, trip_id, photo_id, person_id::int, bbox, embedding::text, quality, track_id, start_ms, end_ms, thumbnail_path, manual, not_face, anchor FROM faces',
    ),
    mustLink: await query('SELECT face_a::int, face_b::int FROM must_link'),
  };
}

/** Load a backup into an empty face database. */
export async function importFaces(data) {
  if ((await query('SELECT 1 FROM faces LIMIT 1')).length) return false;
  await transaction(async (t) => {
    const insert = async (table, row) => {
      const keys = Object.keys(row);
      const values = keys.map((k) => (k === 'bbox' ? `{${row[k].join(',')}}` : row[k]));
      await t(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, values);
    };
    for (const p of data.persons) await insert('persons', p);
    for (const f of data.faces) await insert('faces', f);
    for (const l of data.mustLink) await insert('must_link', l);
    for (const table of ['persons', 'faces']) await t(`SELECT setval('${table}_id_seq', (SELECT COALESCE(max(id), 0) + 1 FROM ${table}), false)`);
  });
  return true;
}
