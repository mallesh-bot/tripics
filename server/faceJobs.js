// Background indexing queues. Photos and videos have separate queues so a long video
// never holds up photos; nothing here runs inside a request.
import { createWriteStream, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { paths } from './config.js';
import { q } from './db.js';
import { addFaces, clusterUnassigned, cropFaceThumbs, tripsWithUnassigned } from './faces.js';
import { storage } from './storage/index.js';
import { decodable, modelsAvailable, photoFaces } from './vision/pipeline.js';
import { videoFaces } from './vision/video.js';

const queues = { photo: { jobs: [], busy: false }, video: { jobs: [], busy: false } };
const queued = new Set();
const dirtyTrips = new Set();

export const faceQueueLength = () => queued.size;

/** file is an optional local copy that this queue now owns and deletes. */
export function enqueueFaces(mediaId, file) {
  const media = q('SELECT kind FROM media WHERE id = ?').get(mediaId);
  if (!media || !modelsAvailable() || queued.has(mediaId)) return false;
  queued.add(mediaId);
  queues[media.kind].jobs.push({ mediaId, file });
  pump(media.kind);
  return true;
}

async function pump(kind) {
  const queue = queues[kind];
  if (queue.busy) return;
  queue.busy = true;
  while (queue.jobs.length) {
    const job = queue.jobs.shift();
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

const optedOut = (m) => q('SELECT face_opt_out FROM members WHERE trip_id = ? AND user_id = ?').get(m.trip_id, m.uploader_id)?.face_opt_out;

async function index({ mediaId, file }) {
  const media = q('SELECT * FROM media WHERE id = ?').get(mediaId);
  let local = file;
  try {
    if (!media || media.faces_scanned || optedOut(media)) return;
    if (!local || !existsSync(local)) {
      local = join(paths.tmp, `faces_${media.id}`);
      const { stream } = await storage.download(media.drive_file_id);
      await pipeline(stream, createWriteStream(local));
    }
    const found = media.kind === 'photo' ? await photoFaces(await decodable(local, media.mime)) : await videoFaces(local);
    if (optedOut(media)) return;
    await addFaces(media, found);
    if (media.kind === 'photo') await cropFaceThumbs(media.id);
    q('UPDATE media SET faces_scanned = 1 WHERE id = ?').run(media.id);
    dirtyTrips.add(media.trip_id);
  } finally {
    if (local) await rm(local, { force: true });
  }
}

/** On start: index anything not yet scanned (also the backlog from before this pipeline). */
export function recoverFaces() {
  if (!modelsAvailable()) {
    console.warn('[faces] models not found: run `npm run models`. Face grouping is off until then.');
    return;
  }
  const rows = q("SELECT id FROM media WHERE status = 'ready' AND faces_scanned = 0 AND drive_file_id IS NOT NULL").all();
  for (const { id } of rows) enqueueFaces(id);
  if (rows.length) console.log(`[faces] indexing ${rows.length} items`);
}
