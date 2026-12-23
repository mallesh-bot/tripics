import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp } from './app.js';
import { scheduleBackups } from './backup.js';
import { config, paths } from './config.js';
import { q } from './db.js';
import { closeFaceDb } from './faceDb.js';
import { clusterAll, recoverFaces } from './faceJobs.js';
import { restoreFaces } from './backup.js';
import { recoverOnStart } from './processing.js';
import { cancelUploads } from './routes/trips.js';
import { storageKind } from './storage/index.js';

const app = createApp();

// Hourly housekeeping: expired sessions, abandoned uploads, stray temp files.
async function housekeeping() {
  try {
    q('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    q("DELETE FROM usage WHERE day < date('now', '-30 days')").run();
    await cancelUploads('u.expires_at < ?', new Date().toISOString());
    const live = new Set(q('SELECT tmp_path FROM uploads').all().map((r) => r.tmp_path));
    for (const f of await readdir(paths.tmp)) {
      const p = join(paths.tmp, f);
      if (live.has(p)) continue;
      const s = await stat(p).catch(() => null);
      if (s && Date.now() - s.mtimeMs > 24 * 3600_000) await rm(p, { force: true });
    }
    await clusterAll();
  } catch (err) {
    console.error('[housekeeping]', err);
  }
}

const server = app.listen(config.port, () => {
  console.log(`Tripics listening on ${config.publicUrl} (port ${config.port})`);
  console.log(`  storage: ${storageKind}${config.devMode ? '  |  DEV MODE: email sign-in, do not expose publicly' : ''}`);
  console.log(`  owner:   ${config.ownerEmail}`);
});
server.requestTimeout = 6 * 60_000; // time to receive one request (an 8 MB chunk at most), so slow senders can't hold connections; downloads aren't limited
server.headersTimeout = 65_000;
server.keepAliveTimeout = 61_000;

await restoreFaces().catch((err) => console.error('[restore] faces:', err.message));
recoverOnStart();
recoverFaces();
scheduleBackups();
setInterval(housekeeping, 3600_000).unref();
housekeeping();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`${sig}: shutting down`);
    server.close(() => closeFaceDb().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
