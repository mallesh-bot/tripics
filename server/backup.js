// Nightly SQLite backup to Tripics/_backups/ in the site owner's Drive at 03:00 IST, keeping the latest 14.
import { existsSync } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { config, paths } from './config.js';
import { db, q } from './db.js';
import { exportFaces, importFaces } from './faces.js';
import { ensureBackups, storageConnected, storageFor } from './storage/index.js';

export async function runBackup() {
  const d = new Date(Date.now() + 5.5 * 3600_000); // IST date for the name
  const name = `tripics-${d.toISOString().slice(0, 10).replace(/-/g, '')}.db`;
  const tmp = join(paths.tmp, `backup-${Date.now()}.db`);
  try {
    const admin = q('SELECT id FROM users WHERE is_owner = 1 AND email = ?').get(config.ownerEmail)?.id;
    if (!admin || !storageConnected(admin)) throw new Error("The site owner's Drive is not connected");
    const storage = storageFor(admin);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); // consistent online snapshot
    const buffer = await readFile(tmp);
    const backupsId = await ensureBackups(admin);
    const existing = await storage.list(backupsId);
    for (const f of existing.filter((f) => f.name === name)) await storage.deleteFile(f.id); // re-run same day
    await storage.uploadSmall({ name, mime: 'application/x-sqlite3', parentId: backupsId, buffer });
    const all = (await storage.list(backupsId)).filter((f) => /^tripics-\d{8}\.db$/.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
    for (const f of all.slice(0, Math.max(0, all.length - config.backupKeep))) await storage.deleteFile(f.id);
    // Names and merges live in the face database, so it is backed up next to SQLite.
    const facesName = name.replace('tripics-', 'faces-').replace(/db$/, 'json.gz');
    for (const f of (await storage.list(backupsId)).filter((f) => f.name === facesName)) await storage.deleteFile(f.id);
    await storage.uploadSmall({ name: facesName, mime: 'application/gzip', parentId: backupsId, buffer: gzipSync(JSON.stringify(await exportFaces())) });
    const faceFiles = (await storage.list(backupsId)).filter((f) => /^faces-\d{8}\.json\.gz$/.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
    for (const f of faceFiles.slice(0, Math.max(0, faceFiles.length - config.backupKeep))) await storage.deleteFile(f.id);
    q('INSERT INTO backups (name, size, ok) VALUES (?, ?, 1)').run(name, buffer.length);
    console.log(`[backup] ${name} (${buffer.length} bytes)`);
    return { ok: true, name, size: buffer.length };
  } catch (err) {
    q('INSERT INTO backups (name, ok, error) VALUES (?, 0, ?)').run(name, String(err.message || err));
    console.error('[backup] failed:', err.message);
    return { ok: false, error: err.message };
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Restore drill: put a downloaded faces-*.json.gz at data/db/faces-restore.json.gz and restart. */
export async function restoreFaces() {
  const file = join(paths.db, 'faces-restore.json.gz');
  if (!existsSync(file)) return;
  const done = await importFaces(JSON.parse(gunzipSync(await readFile(file))));
  console.log(done ? '[restore] face data imported' : '[restore] face database is not empty: nothing imported');
  await rename(file, `${file}.done`);
}

/** ms until next 03:00 Asia/Kolkata (21:30 UTC). */
function msUntilNext() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21, 30, 0));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next - now;
}

export function scheduleBackups() {
  const tick = () => {
    setTimeout(async () => {
      await runBackup();
      tick();
    }, msUntilNext()).unref();
  };
  tick();
}
