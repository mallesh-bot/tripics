import { statfs } from 'node:fs/promises';
import { Router } from 'express';
import { requireOwner } from '../auth.js';
import { runBackup } from '../backup.js';
import { config } from '../config.js';
import { getSetting, q, setSetting } from '../db.js';
import { faceQueueLength } from '../faceJobs.js';
import { ffmpegAvailable, queueLength } from '../processing.js';
import { storage, storageConnected } from '../storage/index.js';
import { bad } from '../util.js';

export const adminRouter = Router();
const startedAt = Date.now();

adminRouter.get('/api/admin/status', requireOwner, async (req, res) => {
  const c = q('SELECT connected_at, needs_reconnect, refresh_token_enc IS NOT NULL has_token FROM owner_credentials WHERE id = 1').get();
  let usage = null;
  let usageError = null;
  if (storageConnected()) {
    try {
      usage = await storage.usage();
    } catch (err) {
      usageError = err.message;
    }
  }
  const disk = await statfs(config.dataDir).then((s) => ({ total: s.blocks * s.bsize, free: s.bavail * s.bsize })).catch(() => null);
  const trips = q(
    `SELECT t.id, t.name, t.archived, COUNT(m.id) items, COALESCE(SUM(m.size),0) bytes
     FROM trips t LEFT JOIN media m ON m.trip_id = t.id AND m.status IN ('ready','processing')
     GROUP BY t.id ORDER BY bytes DESC`,
  ).all();
  res.json({
    storage: {
      kind: storage.kind,
      connected: storageConnected(),
      needsReconnect: Boolean(c?.needs_reconnect),
      connectedAt: c?.connected_at || null,
      usage,
      usageError,
    },
    trips,
    health: {
      uptimeS: Math.round((Date.now() - startedAt) / 1000),
      disk,
      queue: queueLength() + faceQueueLength(),
      uploadsInProgress: q('SELECT COUNT(*) n FROM uploads').get().n,
      failed: q("SELECT COUNT(*) n FROM media WHERE status = 'failed'").get().n,
      ffmpeg: ffmpegAvailable,
      node: process.version,
    },
    backups: q('SELECT name, size, ok, error, created_at createdAt FROM backups ORDER BY id DESC LIMIT 14').all(),
    settings: { tripCreation: getSetting('tripCreation', 'owner') },
    devMode: config.devMode,
    users: q('SELECT COUNT(*) n FROM users').get().n,
  });
});

adminRouter.patch('/api/admin/settings', requireOwner, (req, res) => {
  const { tripCreation } = req.body || {};
  if (tripCreation !== undefined) {
    if (!['owner', 'anyone'].includes(tripCreation)) throw bad('tripCreation must be owner or anyone');
    setSetting('tripCreation', tripCreation);
  }
  res.json({ ok: true });
});

adminRouter.post('/api/admin/backup', requireOwner, async (req, res) => {
  res.json(await runBackup());
});

adminRouter.post('/api/admin/drive/disconnect', requireOwner, (req, res) => {
  q('UPDATE owner_credentials SET refresh_token_enc = NULL, needs_reconnect = 0 WHERE id = 1').run();
  res.json({ ok: true });
});
