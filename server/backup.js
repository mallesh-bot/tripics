// Nightly SQLite backup to Tripics/_backups/ in Drive at 03:00 IST, keeping the latest 14.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { config, paths } from './config.js';
import { db, q } from './db.js';
import { ensureRoot, storage, storageConnected } from './storage/index.js';

export async function runBackup() {
  const d = new Date(Date.now() + 5.5 * 3600_000); // IST date for the name
  const name = `tripics-${d.toISOString().slice(0, 10).replace(/-/g, '')}.db`;
  const tmp = join(paths.tmp, `backup-${Date.now()}.db`);
  try {
    if (!storageConnected()) throw new Error('Drive not connected');
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); // consistent online snapshot
    const buffer = await readFile(tmp);
    const { backupsId } = await ensureRoot();
    const existing = await storage.list(backupsId);
    for (const f of existing.filter((f) => f.name === name)) await storage.deleteFile(f.id); // re-run same day
    await storage.uploadSmall({ name, mime: 'application/x-sqlite3', parentId: backupsId, buffer });
    const all = (await storage.list(backupsId)).filter((f) => /^tripics-\d{8}\.db$/.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
    for (const f of all.slice(0, Math.max(0, all.length - config.backupKeep))) await storage.deleteFile(f.id);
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
