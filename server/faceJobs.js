// Background indexing queues. Photos and videos have separate queues so a long video
// never holds up photos; nothing here runs inside a request.
import { createWriteStream, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { paths } from './config.js';
import { q } from './db.js';
import { addFaces, clusterUnassigned, cropFaceThumbs, deletePhotoFaces, deleteTripFaces, tripsWithUnassigned } from './faces.js';
import { fairQueue } from './limits.js';
import { tripStorage } from './storage/index.js';
import { decodable, modelsAvailable, photoFaces } from './vision/pipeline.js';
import { videoFaces } from './vision/video.js';

const queues = { photo: { jobs: fairQueue(), busy: false }, video: { jobs: fairQueue(), busy: false } };
const queued = new Set();
const dirtyTrips = new Set();

export const faceQueueLength = () => queued.size;

/** file is an optional local copy that this queue now owns and deletes. */
export function enqueueFaces(mediaId, file) {
  const media = q('SELECT kind, trip_id, uploader_id FROM media WHERE id = ?').get(mediaId);
  if (!media || !facesOn(media.trip_id) || !modelsAvailable() || queued.has(mediaId)) return false;
  queued.add(mediaId);
  queues[media.kind].jobs.push({ mediaId, file, who: media.uploader_id });
  pump(media.kind);
  return true;
}

async function pump(kind) {
  const queue = queues[kind];
  if (queue.busy) return;
  queue.busy = true;
  while (queue.jobs.length) {
    const job = queue.jobs.take();
    try {
      await index(job);
    } catch (err) {
      console.warn('[faces] indexing failed for media', job.mediaId, err.message); // retried on next start
    }
    queued.delete(job.mediaId);
  }
  queue.busy = false;
  if (!queued.size) await clusterTrips([...dirtyTrips]);
}

export async function clusterTrips(ids) {
  for (const id of ids) {
    dirtyTrips.delete(id);
    await clusterUnassigned(id).catch((err) => console.warn('[faces] clustering trip', id, err.message));
  }
}
export const clusterAll = async () => clusterTrips(await tripsWithUnassigned());

const facesOn = (tripId) => Boolean(q('SELECT faces_on FROM trips WHERE id = ?').get(tripId)?.faces_on);
const optedOut = (m) => q('SELECT face_opt_out FROM members WHERE trip_id = ? AND user_id = ?').get(m.trip_id, m.uploader_id)?.face_opt_out;

async function index({ mediaId, file }) {
  const media = q('SELECT * FROM media WHERE id = ?').get(mediaId);
  let local = file;
  try {
    if (!media || media.faces_scanned || !facesOn(media.trip_id) || optedOut(media)) return;
    if (!local || !existsSync(local)) {
      local = join(paths.tmp, `faces_${media.id}`);
      const { stream } = await tripStorage(media.trip_id).download(media.drive_file_id);
      await pipeline(stream, createWriteStream(local));
    }
    const found = media.kind === 'photo' ? await photoFaces(await decodable(local, media.mime)) : await videoFaces(local);
    if (optedOut(media)) return;
    await addFaces(media, found);
    if (!facesOn(media.trip_id)) return void (await deletePhotoFaces(media.trip_id, media.id)); // turned off meanwhile
    if (media.kind === 'photo') await cropFaceThumbs(media.id);
    q('UPDATE media SET faces_scanned = 1 WHERE id = ?').run(media.id);
    dirtyTrips.add(media.trip_id);
  } finally {
    if (local) await rm(local, { force: true });
  }
}

/** The trip owner's switch. Off deletes every face, person and claim in the trip; on scans what is there. */
export async function setTripFaces(tripId, on) {
  q('UPDATE trips SET faces_on = ? WHERE id = ?').run(on ? 1 : 0, tripId);
  if (on) return scanBacklog('AND m.trip_id = ?', tripId);
  await deleteTripFaces(tripId);
  q('UPDATE media SET faces_scanned = 0 WHERE trip_id = ?').run(tripId);
  q('UPDATE members SET claimed_person_id = NULL WHERE trip_id = ?').run(tripId);
  await rm(join(paths.faces, String(tripId)), { recursive: true, force: true });
}

function scanBacklog(where = '', ...args) {
  const rows = q(`SELECT m.id FROM media m JOIN trips t ON t.id = m.trip_id
    WHERE t.faces_on AND m.status = 'ready' AND m.faces_scanned = 0 AND m.drive_file_id IS NOT NULL ${where}`).all(...args);
  for (const { id } of rows) enqueueFaces(id);
  return rows.length;
}

/** On start: index anything not yet scanned (also the backlog from before this pipeline). */
export function recoverFaces() {
  if (!modelsAvailable()) {
    console.warn('[faces] models not found: run `npm run models`. Face grouping is off until then.');
    return;
  }
  const n = scanBacklog();
  if (n) console.log(`[faces] indexing ${n} items`);
}
