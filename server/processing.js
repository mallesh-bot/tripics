// After an upload lands: verify bytes, read metadata, make thumbnails, crop faces.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import exifr from 'exifr';
import sharp from 'sharp';
import { paths } from './config.js';
import { q } from './db.js';
import { cropFaceThumbs } from './faces.js';
import { storage } from './storage/index.js';
import { naiveLocal } from './util.js';

sharp.cache(false);
sharp.concurrency(2);

const hasBin = (b) => {
  try {
    return spawnSync(b, ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
};
export const ffmpegAvailable = hasBin('ffmpeg');
const ffprobeAvailable = hasBin('ffprobe');
if (!ffmpegAvailable) console.warn('[processing] ffmpeg not found: videos will have no poster frame');

// ---------- queue ----------
const queue = [];
const queued = new Set();
let running = 0;
const CONCURRENCY = 2;

export function enqueue(mediaId) {
  if (queued.has(mediaId)) return;
  queued.add(mediaId);
  queue.push(mediaId);
  pump();
}
export const queueLength = () => queue.length + running;

function pump() {
  while (running < CONCURRENCY && queue.length) {
    const id = queue.shift();
    running++;
    processMedia(id)
      .catch((err) => {
        console.error('[processing] media', id, err);
        q("UPDATE media SET status = 'failed', error = ? WHERE id = ? AND status = 'processing'").run(String(err.message || err).slice(0, 500), id);
      })
      .finally(() => {
        running--;
        queued.delete(id);
        pump();
      });
  }
}

// ---------- helpers ----------
async function hashFile(p) {
  const s = createHash('sha256');
  const m = createHash('md5');
  let size = 0;
  for await (const c of createReadStream(p)) {
    s.update(c);
    m.update(c);
    size += c.length;
  }
  return { sha256: s.digest('hex'), md5: m.digest('hex'), size };
}

async function downloadToTmp(media) {
  const out = join(paths.tmp, `rebuild_${media.id}`);
  const { stream } = await storage.download(media.drive_file_id);
  await pipeline(stream, createWriteStream(out));
  return out;
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} exited ${code}: ${Buffer.concat(err).toString().slice(-300)}`))));
  });
}

async function photoMeta(file) {
  try {
    const e = await exifr.parse(file, { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false });
    if (!e) return {};
    const t = e.DateTimeOriginal || e.CreateDate || e.ModifyDate;
    return {
      taken_at: t instanceof Date && !isNaN(t) ? naiveLocal(t) : null,
      camera: [e.Make, e.Model].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || null,
      lat: Number.isFinite(e.latitude) ? e.latitude : null,
      lng: Number.isFinite(e.longitude) ? e.longitude : null,
    };
  } catch {
    return {};
  }
}

async function videoMeta(file) {
  if (!ffprobeAvailable) return {};
  try {
    const j = JSON.parse((await run('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file])).toString());
    const v = j.streams?.find((s) => s.codec_type === 'video');
    const tags = { ...(j.format?.tags || {}), ...(v?.tags || {}) };
    const created = tags['com.apple.quicktime.creationdate'] || tags.creation_time;
    const loc = tags['com.apple.quicktime.location.ISO6709'] || tags.location;
    const m = loc && /([+-]\d+\.\d+)([+-]\d+\.\d+)/.exec(loc);
    let w = v?.width;
    let h = v?.height;
    const rot = Math.abs(Number(v?.tags?.rotate || v?.side_data_list?.find((s) => s.rotation != null)?.rotation || 0));
    if (rot === 90 || rot === 270) [w, h] = [h, w];
    const d = created ? new Date(created) : null;
    return {
      taken_at: d && !isNaN(d) ? naiveLocal(d) : null,
      duration_s: Number(j.format?.duration) || null,
      width: w || null,
      height: h || null,
      camera: [tags['com.apple.quicktime.make'], tags['com.apple.quicktime.model']].filter(Boolean).join(' ') || null,
      lat: m ? Number(m[1]) : null,
      lng: m ? Number(m[2]) : null,
      codec: v?.codec_name,
    };
  } catch {
    return {};
  }
}

async function decodable(file, mime) {
  if (/heic|heif/i.test(mime)) {
    try {
      await sharp(file).resize(8).toBuffer();
      return file; // libvips build can read it
    } catch {
      const { default: convert } = await import('heic-convert');
      return await convert({ buffer: await readFile(file), format: 'JPEG', quality: 0.92 });
    }
  }
  return file;
}

async function makeThumbs(media, input) {
  const dir = join(paths.thumbs, String(media.trip_id));
  await mkdir(dir, { recursive: true });
  const thumb = join(dir, `${media.id}_400.webp`);
  const preview = join(dir, `${media.id}_1600.webp`);
  const base = () => sharp(input, { failOn: 'none' }).rotate();
  await base().resize(400, 400, { fit: 'outside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumb);
  const info = await base().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 84 }).toFile(preview);
  const meta = await base().metadata();
  const rotated = meta.orientation && meta.orientation >= 5;
  return {
    thumb_path: thumb,
    preview_path: preview,
    width: rotated ? meta.height : meta.width,
    height: rotated ? meta.width : meta.height,
    previewW: info.width,
  };
}

async function videoPoster(file, duration) {
  if (!ffmpegAvailable) return null;
  const at = duration && duration < 2 ? 0 : 1;
  try {
    return await run('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
  } catch {
    return await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']).catch(() => null);
  }
}

// ---------- main ----------
async function processMedia(mediaId) {
  const media = q('SELECT * FROM media WHERE id = ?').get(mediaId);
  if (!media || !['processing', 'ready'].includes(media.status)) return;
  const upload = q('SELECT * FROM uploads WHERE media_id = ?').get(mediaId);
  const rebuild = media.status === 'ready';

  let file = upload?.tmp_path;
  let downloaded = false;
  if (!file || !existsSync(file)) {
    file = await downloadToTmp(media);
    downloaded = true;
  }

  try {
    if (!rebuild) {
      // NFR-R1: done only when Drive's size + md5 and our SHA-256 all match.
      const h = await hashFile(file);
      const problems = [];
      if (h.size !== media.size) problems.push(`size ${h.size} != ${media.size}`);
      if (h.sha256 !== media.sha256) problems.push('SHA-256 mismatch');
      if (media.md5 && h.md5 !== media.md5) problems.push('Drive MD5 mismatch');
      if (problems.length) {
        await storage.trash(media.drive_file_id).catch(() => {});
        q("UPDATE media SET status = 'failed', error = ? WHERE id = ?").run('Verification failed: ' + problems.join(', '), media.id);
        q('DELETE FROM uploads WHERE media_id = ?').run(media.id);
        return;
      }
    }

    const meta = media.kind === 'photo' ? await photoMeta(file) : await videoMeta(file);
    let thumbs = {};
    try {
      if (media.kind === 'photo') {
        thumbs = await makeThumbs(media, await decodable(file, media.mime));
      } else {
        const poster = await videoPoster(file, meta.duration_s);
        if (poster) {
          const t = await makeThumbs(media, poster);
          thumbs = { thumb_path: t.thumb_path, preview_path: t.preview_path };
        }
      }
    } catch (err) {
      console.warn('[processing] thumbnail failed for', media.id, err.message);
    }

    q(`UPDATE media SET status = 'ready', error = NULL,
         taken_at = COALESCE(?, taken_at), camera = COALESCE(?, camera), lat = COALESCE(?, lat), lng = COALESCE(?, lng),
         width = COALESCE(?, width), height = COALESCE(?, height), duration_s = COALESCE(?, duration_s),
         thumb_path = COALESCE(?, thumb_path), preview_path = COALESCE(?, preview_path)
       WHERE id = ?`).run(
      meta.taken_at ?? null,
      meta.camera ?? null,
      meta.lat ?? null,
      meta.lng ?? null,
      meta.width ?? thumbs.width ?? null,
      meta.height ?? thumbs.height ?? null,
      meta.duration_s ?? null,
      thumbs.thumb_path ?? null,
      thumbs.preview_path ?? null,
      media.id,
    );
    if (upload) q('DELETE FROM uploads WHERE id = ?').run(upload.id);
    if (rebuild) q('UPDATE faces SET thumb_path = NULL WHERE media_id = ?').run(media.id);
    await cropFaceThumbs(media.id);
  } finally {
    if (downloaded || upload) await rm(file, { force: true });
  }
}

/** On start: resume interrupted processing and rebuild thumbnails missing from disk (NFR-R4). */
export function recoverOnStart() {
  for (const { id } of q("SELECT id FROM media WHERE status = 'processing'").all()) enqueue(id);
  let missing = 0;
  for (const m of q("SELECT id, kind, thumb_path FROM media WHERE status = 'ready' AND drive_file_id IS NOT NULL").all()) {
    if ((m.thumb_path && !existsSync(m.thumb_path)) || (!m.thumb_path && (m.kind === 'photo' || ffmpegAvailable))) {
      enqueue(m.id);
      missing++;
    }
  }
  if (missing) console.log(`[processing] rebuilding thumbnails for ${missing} items`);
}
