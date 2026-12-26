import { existsSync } from 'node:fs';
import { open, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import archiver from 'archiver';
import express, { Router } from 'express';
import { fileTypeFromBuffer } from 'file-type';
import { atLeast, mediaWithAccess, requireTrip } from '../access.js';
import { config, paths } from '../config.js';
import { q } from '../db.js';
import { deletePhotoFaces, getFace, getPerson, mediaIdsForPerson, photoFaceList } from '../faces.js';
import { addUsage, atOnce, checkUsage } from '../limits.js';
import { enqueue, playbackPath } from '../processing.js';
import { storageConnected, storageFor, tripStorage } from '../storage/index.js';
import { bad, contentDisposition, dateFromName, forbidden, HttpError, int, notFound, randomToken, safeName } from '../util.js';

export const mediaRouter = Router();

const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff', dng: 'image/x-adobe-dng',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', '3gp': 'video/3gpp', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo',
};

function mediaJson(m) {
  return {
    id: m.id,
    kind: m.kind,
    status: m.status,
    width: m.width,
    height: m.height,
    duration: m.duration_s,
    takenAt: m.sort_at,
    day: m.sort_at?.slice(0, 10),
    uploaderId: m.uploader_id,
    hasThumb: Boolean(m.thumb_path),
    mime: m.mime,
  };
}

// ---------- upload ----------

/** Uploads pause for a moment here before they reach Drive; never let them fill the server's disk. */
async function checkDisk(size) {
  const s = await statfs(paths.tmp);
  const coming = q('SELECT COALESCE(SUM(total_bytes - bytes_confirmed), 0) n FROM uploads').get().n;
  if (s.bavail * s.bsize - coming - size < config.limits.freeDiskGb * 1024 ** 3) throw new HttpError(503, 'server_full', 'The server is short on space right now. Try again later.');
}

mediaRouter.post('/api/trips/:id/uploads', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'editor', { write: true });
  const storage = storageFor(trip.owner_id);
  const b = req.body || {};
  const name = safeName(b.name || 'file', 200);
  const size = Number(b.size);
  const sha = String(b.sha256 || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw bad('Missing SHA-256');
  if (!Number.isInteger(size) || size <= 0) throw bad('Bad file size');
  if (size > config.maxFileBytes) throw new HttpError(413, 'too_large', `Files over ${config.maxFileBytes / 1024 ** 3} GB are not allowed`);
  const ext = name.split('.').pop().toLowerCase();
  let mime = String(b.mime || '');
  if (!/^(image|video)\//.test(mime)) mime = EXT_MIME[ext] || '';
  if (!mime) throw new HttpError(415, 'unsupported', 'Only photos and videos can be uploaded');

  // A copy someone chose to add again is stored as "<sha256>:<random>", because a trip holds each value once.
  let key = sha;
  for (const m of q("SELECT * FROM media WHERE trip_id = ? AND sha256 BETWEEN ? AND ? || ':~'").all(trip.id, sha, sha)) {
    const mine = m.uploader_id === req.user.id;
    if (m.status === 'uploading' && mine) {
      const up = q('SELECT * FROM uploads WHERE media_id = ?').get(m.id);
      if (up) {
        const st = await storage.queryUpload(up.drive_session_uri, up.total_bytes).catch(() => null);
        if (st) {
          q('UPDATE uploads SET bytes_confirmed = ? WHERE id = ?').run(st.confirmed, up.id);
          return res.json({ uploadId: up.id, mediaId: m.id, bytesConfirmed: st.confirmed, chunkSize: config.chunkBytes, resumed: true });
        }
      }
      q('DELETE FROM media WHERE id = ?').run(m.id); // stale session: start over
    } else if (m.status === 'failed') {
      q('DELETE FROM media WHERE id = ?').run(m.id);
    } else if (b.again === true) {
      key = `${sha}:${randomToken(6)}`;
    } else {
      const by = q('SELECT name FROM users WHERE id = ?').get(m.uploader_id)?.name;
      throw new HttpError(409, 'duplicate', mine ? 'Already uploaded' : `Already in this trip${by ? ` (uploaded by ${by})` : ''}`, {
        mediaId: m.id,
      });
    }
  }
  if (!storageConnected(trip.owner_id)) throw new HttpError(503, 'drive_disconnected', 'Uploads are paused: the trip owner needs to reconnect Google Drive.');
  if (!trip.drive_folder_id) throw new HttpError(503, 'drive_disconnected', 'Trip folder missing in Drive');

  checkUsage(req.user, 'up', size);
  const unfinished = q('SELECT COUNT(*) n FROM uploads u JOIN media m ON m.id = u.media_id WHERE m.uploader_id = ?').get(req.user.id).n;
  if (unfinished >= config.limits.openUploads) throw new HttpError(429, 'rate_limited', 'You have too many unfinished uploads. Let some finish first.');
  await checkDisk(size);

  // Fallback capture time: the date in the file name, else file modified time in the uploader's local clock.
  let takenAt = dateFromName(name);
  const lm = Number(b.lastModified);
  if (!takenAt && Number.isFinite(lm) && lm > 0) {
    const off = Number(b.tzOffset) || 0;
    takenAt = new Date(lm - off * 60000).toISOString().slice(0, 19);
  }
  const stamp = (takenAt || new Date().toISOString()).slice(0, 19).replace(/-/g, '').replace('T', '_').replace(/:/g, '');
  const who = safeName(req.user.name.split(' ')[0], 20);
  const driveName = `${stamp}_${who}_${name}`;
  const kind = mime.startsWith('video/') ? 'video' : 'photo';

  const mediaId = Number(
    q(
      "INSERT INTO media (trip_id, uploader_id, kind, drive_name, original_name, mime, size, sha256, taken_at, status) VALUES (?,?,?,?,?,?,?,?,?, 'uploading')",
    ).run(trip.id, req.user.id, kind, driveName, name, mime, size, key, takenAt).lastInsertRowid,
  );
  let session;
  try {
    session = await storage.startUpload({ name: driveName, mime, size, parentId: trip.drive_folder_id });
  } catch (err) {
    q('DELETE FROM media WHERE id = ?').run(mediaId);
    throw err;
  }
  addUsage(req.user.id, size, 0);
  const tmp = join(paths.tmp, `up_${mediaId}`);
  const expires = new Date(Date.now() + 6 * 86400_000).toISOString();
  const uploadId = Number(
    q('INSERT INTO uploads (media_id, drive_session_uri, total_bytes, tmp_path, expires_at) VALUES (?,?,?,?,?)').run(mediaId, session, size, tmp, expires)
      .lastInsertRowid,
  );
  res.status(201).json({ uploadId, mediaId, bytesConfirmed: 0, chunkSize: config.chunkBytes });
});

function uploadForUser(user, uploadId) {
  const up = q('SELECT u.*, m.uploader_id, m.trip_id, m.status FROM uploads u JOIN media m ON m.id = u.media_id WHERE u.id = ?').get(uploadId);
  if (!up) throw notFound('Upload not found or already finished');
  requireTrip(user, up.trip_id, 'editor', { write: true });
  if (up.uploader_id !== user.id) throw forbidden();
  return up;
}

mediaRouter.get('/api/uploads/:uploadId', async (req, res) => {
  const up = uploadForUser(req.user, int(req.params.uploadId));
  const st = await tripStorage(up.trip_id).queryUpload(up.drive_session_uri, up.total_bytes);
  q('UPDATE uploads SET bytes_confirmed = ? WHERE id = ?').run(st.confirmed, up.id);
  res.json({ uploadId: up.id, mediaId: up.media_id, bytesConfirmed: st.confirmed, total: up.total_bytes });
});

const inFlight = new Set();
// Each chunk sits in memory (8 MB), so the total is capped as well.
mediaRouter.put('/api/uploads/:uploadId', atOnce(6, 40), express.raw({ type: () => true, limit: config.chunkBytes + 1024 * 1024 }), async (req, res) => {
  const up = uploadForUser(req.user, int(req.params.uploadId));
  const storage = tripStorage(up.trip_id);
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers['content-range'] || '');
  if (!m) throw bad('Content-Range header required');
  const [start, end, total] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length !== end - start + 1) throw bad('Chunk length does not match Content-Range');
  if (total !== up.total_bytes) throw bad('Total size changed');
  if (end + 1 < total && buf.length % (256 * 1024) !== 0) throw bad('Chunks must be multiples of 256 KB');
  if (inFlight.has(up.id)) throw new HttpError(409, 'busy', 'Another chunk for this file is in progress');
  inFlight.add(up.id);
  try {
    let confirmed = up.bytes_confirmed;
    if (start !== confirmed) {
      confirmed = (await storage.queryUpload(up.drive_session_uri, total)).confirmed;
      q('UPDATE uploads SET bytes_confirmed = ? WHERE id = ?').run(confirmed, up.id);
      if (start !== confirmed) throw new HttpError(409, 'offset_mismatch', 'Resume from the confirmed offset', { bytesConfirmed: confirmed });
    }
    if (start === 0) {
      // NFR-S7: trust the bytes, not the extension.
      const ft = await fileTypeFromBuffer(buf.subarray(0, 64 * 1024));
      if (!ft || !/^(image|video)\//.test(ft.mime)) {
        await storage.cancelUpload(up.drive_session_uri);
        q('DELETE FROM media WHERE id = ?').run(up.media_id);
        throw new HttpError(415, 'unsupported', 'This file is not a photo or video');
      }
      const kind = ft.mime.startsWith('video/') ? 'video' : 'photo';
      q('UPDATE media SET mime = ?, kind = ? WHERE id = ?').run(ft.mime, kind, up.media_id);
    }
    // Keep a local copy for verification and thumbnails, written before forwarding.
    const fh = await open(up.tmp_path, existsSync(up.tmp_path) ? 'r+' : 'w');
    await fh.write(buf, 0, buf.length, start);
    await fh.close();

    const r = await storage.putChunk(up.drive_session_uri, buf, start, total);
    q('UPDATE uploads SET bytes_confirmed = ? WHERE id = ?').run(r.confirmed, up.id);
    if (r.done) {
      q("UPDATE media SET drive_file_id = ?, md5 = ?, status = 'processing' WHERE id = ?").run(r.file.id, r.file.md5 || null, up.media_id);
      enqueue(up.media_id);
    }
    res.json({ bytesConfirmed: r.confirmed, done: r.done, mediaId: up.media_id });
  } finally {
    inFlight.delete(up.id);
  }
});

mediaRouter.delete('/api/uploads/:uploadId', async (req, res) => {
  const up = uploadForUser(req.user, int(req.params.uploadId));
  await tripStorage(up.trip_id).cancelUpload(up.drive_session_uri);
  await rm(up.tmp_path, { force: true });
  q("DELETE FROM media WHERE id = ? AND status = 'uploading'").run(up.media_id);
  res.json({ ok: true });
});

// ---------- gallery ----------

async function filters(req, tripId) {
  const where = ['m.trip_id = ?', "m.status IN ('ready','processing')"];
  const args = [tripId];
  const { uploader, person, kind, day, ids, liked } = req.query;
  if (liked) {
    where.push('m.id IN (SELECT media_id FROM likes WHERE user_id = ?)');
    args.push(req.user.id);
  }
  if (uploader) {
    where.push('m.uploader_id = ?');
    args.push(Number(uploader));
  }
  // photo, video, or with a shape: photo-vertical, video-horizontal...
  const [type, shape] = String(kind || '').split('-');
  if (type === 'photo' || type === 'video') {
    where.push('m.kind = ?');
    args.push(type);
    if (shape === 'vertical') where.push('m.height > m.width');
    if (shape === 'horizontal') where.push('m.width > m.height');
  }
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    where.push('substr(m.sort_at, 1, 10) = ?');
    args.push(day);
  }
  // Person and selfie-search results come from the face database as media ids.
  for (const list of [person && (await mediaIdsForPerson(Number(person) || 0)), ids && String(ids).split(',').map(Number).filter(Number.isInteger)]) {
    if (!list) continue;
    where.push('m.id IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(list));
  }
  return { where, args };
}

mediaRouter.get('/api/trips/:id/media', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const { where, args } = await filters(req, trip.id);
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
  if (req.query.cursor) {
    const [s, id] = Buffer.from(String(req.query.cursor), 'base64url').toString().split('|');
    where.push('(m.sort_at < ? OR (m.sort_at = ? AND m.id < ?))');
    args.push(s, s, Number(id));
  }
  const rows = q(`SELECT m.*, EXISTS (SELECT 1 FROM likes WHERE media_id = m.id AND user_id = ?) liked FROM media m WHERE ${where.join(' AND ')} ORDER BY m.sort_at DESC, m.id DESC LIMIT ?`).all(req.user.id, ...args, limit + 1);
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  res.json({
    items: items.map((m) => ({ ...mediaJson(m), liked: Boolean(m.liked) })),
    nextCursor: more ? Buffer.from(`${last.sort_at}|${last.id}`).toString('base64url') : null,
  });
});

mediaRouter.get('/api/trips/:id/days', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const { where, args } = await filters({ user: req.user, query: { ...req.query, day: undefined } }, trip.id);
  const days = q(`SELECT substr(m.sort_at, 1, 10) day, COUNT(*) n FROM media m WHERE ${where.join(' AND ')} GROUP BY day ORDER BY day DESC`).all(...args);
  res.json({ days, total: days.reduce((s, d) => s + d.n, 0) });
});

mediaRouter.get('/api/media/:id', async (req, res) => {
  const { media, role } = mediaWithAccess(req.user, int(req.params.id));
  const uploader = q('SELECT id, name, avatar_url FROM users WHERE id = ?').get(media.uploader_id);
  const faces = await photoFaceList(media.id);
  res.json({
    ...mediaJson(media),
    originalName: media.original_name,
    size: media.size,
    camera: media.camera,
    lat: media.lat,
    lng: media.lng,
    sha256: media.sha256.slice(0, 64),
    createdAt: media.created_at,
    error: media.error,
    uploader: uploader && { id: uploader.id, name: uploader.name, avatarUrl: uploader.avatar_url },
    faces,
    canDelete: role === 'admin' || (atLeast(role, 'editor') && media.uploader_id === req.user.id),
  });
});

// Likes are private to each person, so viewers can like too, also in an archived trip.
mediaRouter.post('/api/media/:id/like', (req, res) => {
  const { media } = mediaWithAccess(req.user, int(req.params.id));
  q('INSERT OR IGNORE INTO likes (user_id, media_id) VALUES (?, ?)').run(req.user.id, media.id);
  res.json({ ok: true });
});
mediaRouter.delete('/api/media/:id/like', (req, res) => {
  const { media } = mediaWithAccess(req.user, int(req.params.id));
  q('DELETE FROM likes WHERE user_id = ? AND media_id = ?').run(req.user.id, media.id);
  res.json({ ok: true });
});

async function deleteMedia(media) {
  if (media.drive_file_id) await tripStorage(media.trip_id).trash(media.drive_file_id);
  await deletePhotoFaces(media.trip_id, media.id);
  q('DELETE FROM media WHERE id = ?').run(media.id);
  q('UPDATE trips SET cover_media_id = NULL WHERE cover_media_id = ?').run(media.id);
  for (const p of [media.thumb_path, media.preview_path, playbackPath(media)]) if (p) await rm(p, { force: true });
}

mediaRouter.delete('/api/media/:id', async (req, res) => {
  const { media, role } = mediaWithAccess(req.user, int(req.params.id), 'editor', { write: true });
  if (role !== 'admin' && media.uploader_id !== req.user.id) throw forbidden('You can only delete your own uploads');
  await deleteMedia(media);
  res.json({ ok: true });
});

mediaRouter.post('/api/trips/:id/media/delete', async (req, res) => {
  const { trip, role } = requireTrip(req.user, int(req.params.id), 'editor', { write: true });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 5000);
  let deleted = 0;
  let skipped = 0;
  for (const id of ids) {
    const m = q('SELECT * FROM media WHERE id = ? AND trip_id = ?').get(id, trip.id);
    if (!m) continue;
    if (role !== 'admin' && m.uploader_id !== req.user.id) {
      skipped++;
      continue;
    }
    await deleteMedia(m);
    deleted++;
  }
  res.json({ deleted, skipped });
});

// ---------- bytes ----------

const CACHE_30D = 'private, max-age=2592000, immutable';

mediaRouter.get('/api/media/:id/thumb', (req, res) => {
  const { media } = mediaWithAccess(req.user, int(req.params.id));
  const p = req.query.size === '1600' ? media.preview_path : media.thumb_path;
  if (!p || !existsSync(p)) throw notFound('Thumbnail not ready');
  res.set('Cache-Control', CACHE_30D);
  res.type('image/webp').sendFile(p);
});

mediaRouter.get('/api/faces/:id/thumb', async (req, res) => {
  const face = await getFace(int(req.params.id));
  if (!face) throw notFound();
  requireTrip(req.user, face.trip_id);
  if (!face.thumbnail_path || !existsSync(face.thumbnail_path)) throw notFound('Face thumbnail not ready');
  res.set('Cache-Control', 'private, max-age=86400');
  res.type('image/webp').sendFile(face.thumbnail_path);
});

// Instant playback from the small local copy; until it exists, the original.
mediaRouter.get('/api/media/:id/play', atOnce(12), (req, res) => {
  checkUsage(req.user, 'down');
  const { media } = mediaWithAccess(req.user, int(req.params.id));
  if (media.kind !== 'video') throw notFound('Not a video');
  const p = playbackPath(media);
  if (!existsSync(p)) return res.redirect(`/api/media/${media.id}/original`);
  res.set('Cache-Control', 'private, max-age=86400');
  res.type('video/mp4').sendFile(p); // sendFile handles Range, so seeking works
});

// Original bytes from Drive, with Range passthrough (DL-1, DL-4).
mediaRouter.get('/api/media/:id/original', atOnce(12), async (req, res) => {
  checkUsage(req.user, 'down');
  const { media, trip } = mediaWithAccess(req.user, int(req.params.id));
  if (!media.drive_file_id || media.status === 'uploading') throw notFound('Not uploaded yet');
  if (!storageConnected(trip.owner_id)) throw new HttpError(503, 'drive_disconnected', 'Originals are unavailable until the trip owner reconnects Google Drive');
  const range = typeof req.headers.range === 'string' && /^bytes=\d*-\d*$/.test(req.headers.range) ? req.headers.range : undefined;
  const dl = await storageFor(trip.owner_id).download(media.drive_file_id, range);
  if (dl.status === 416) {
    res.status(416).set('Content-Range', dl.contentRange || `bytes */${media.size}`).end();
    return;
  }
  res.status(dl.status);
  res.set({
    'Content-Type': media.mime,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(req.query.download ? 'attachment' : 'inline', media.original_name),
    'Cache-Control': 'private, no-transform',
  });
  if (Number.isFinite(dl.size)) res.set('Content-Length', String(dl.size));
  if (dl.contentRange) res.set('Content-Range', dl.contentRange);
  req.on('close', () => dl.stream.destroy());
  dl.stream.on('error', () => res.destroy());
  dl.stream.pipe(res);
});

// Streamed zip of originals (DL-2, DL-3). Accepts query (GET) or form/json body (POST).
async function zipHandler(req, res) {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const p = { ...req.query, ...(req.body || {}) };
  if (!storageConnected(trip.owner_id)) throw new HttpError(503, 'drive_disconnected', 'Originals are unavailable until the trip owner reconnects Google Drive');
  let rows;
  let label;
  const base = "SELECT * FROM media WHERE trip_id = ? AND status = 'ready' AND drive_file_id IS NOT NULL";
  if (p.ids) {
    const ids = String(p.ids).split(',').map(Number).filter(Number.isInteger).slice(0, 10000);
    rows = q(`${base} AND id IN (SELECT value FROM json_each(?)) ORDER BY sort_at`).all(trip.id, JSON.stringify(ids));
    label = `${rows.length} items`;
  } else if (p.personId || p.me) {
    let pid = Number(p.personId);
    if (p.me) pid = q('SELECT claimed_person_id FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id)?.claimed_person_id;
    if (!pid) throw bad('Claim yourself in People first ("This is me")');
    const person = await getPerson(pid);
    if (person?.trip_id !== trip.id) throw notFound('Person not found');
    rows = q(`${base} AND id IN (SELECT value FROM json_each(?)) ORDER BY sort_at`).all(trip.id, JSON.stringify(await mediaIdsForPerson(pid)));
    label = p.me ? 'Photos of me' : person.name || `Person ${pid}`;
  } else if (p.day && /^\d{4}-\d{2}-\d{2}$/.test(p.day)) {
    const { where, args } = await filters({ user: req.user, query: p }, trip.id); // only what the gallery is showing
    rows = q(`SELECT m.* FROM media m WHERE ${where.join(' AND ')} AND m.status = 'ready' AND m.drive_file_id IS NOT NULL ORDER BY m.sort_at`).all(...args);
    label = p.day;
  } else if (p.all) {
    rows = q(`${base} ORDER BY sort_at`).all(trip.id);
    label = 'All';
  } else throw bad('Choose items, a person, a day or all');
  if (!rows.length) throw notFound('Nothing to download');

  const total = rows.reduce((s, r) => s + r.size, 0);
  checkUsage(req.user, 'down', total);
  const zipName = `${safeName(trip.name)} - ${safeName(label)}.zip`;
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition('attachment', zipName), 'Cache-Control': 'no-store' });

  // Originals are already compressed: store them as-is for speed.
  const zip = archiver('zip', { store: true, forceZip64: total > 3.5 * 1024 ** 3 });
  let aborted = false;
  req.on('close', () => {
    if (!res.writableFinished) {
      aborted = true;
      zip.abort();
    }
  });
  zip.on('warning', (e) => console.warn('[zip]', e.message));
  zip.on('error', () => res.destroy());
  zip.pipe(res);
  const used = new Set();
  for (const r of rows) {
    if (aborted) break;
    let name = `${r.sort_at.slice(0, 10)}/${r.original_name}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${r.sort_at.slice(0, 10)}/${r.original_name.replace(/(\.[^.]*)?$/, ` (${n})$1`)}`;
    used.add(name.toLowerCase());
    try {
      const dl = await storageFor(trip.owner_id).download(r.drive_file_id);
      await new Promise((resolve, reject) => {
        dl.stream.on('error', reject);
        zip.append(dl.stream, { name, date: new Date(r.sort_at + 'Z') });
        zip.once('entry', resolve);
      });
    } catch (err) {
      console.warn('[zip] skipped', r.id, err.message);
    }
  }
  if (!aborted) await zip.finalize();
}
const zips = atOnce(2, 10);
mediaRouter.get('/api/trips/:id/download', zips, zipHandler);
mediaRouter.post('/api/trips/:id/download', zips, express.urlencoded({ extended: false, limit: '1mb' }), zipHandler);
