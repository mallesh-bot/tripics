import { statfs } from 'node:fs/promises';
import { Router } from 'express';
import { requireOwner } from '../auth.js';
import { runBackup } from '../backup.js';
import { config } from '../config.js';
import { getSetting, q, setSetting } from '../db.js';
import { faceQueueLength } from '../faceJobs.js';
import { ffmpegAvailable, queueLength } from '../processing.js';
import { bad, int, notFound } from '../util.js';

export const adminRouter = Router();
const startedAt = Date.now();

adminRouter.get('/api/admin/status', requireOwner, async (req, res) => {
  const disk = await statfs(config.dataDir).then((s) => ({ total: s.blocks * s.bsize, free: s.bavail * s.bsize })).catch(() => null);
  res.json({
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
    settings: { tripCreation: getSetting('tripCreation', 'anyone') },
    devMode: config.devMode,
    users: q("SELECT COUNT(*) n FROM users WHERE email != ''").get().n,
    trips: q('SELECT COUNT(*) n FROM trips').get().n,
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

// Who uses the most, so the site owner can spot and stop abuse. Never shows what is in their trips.
adminRouter.get('/api/admin/users', requireOwner, (req, res) => {
  const users = q(
    `SELECT u.id, u.name, u.email, u.blocked, u.created_at createdAt, u.is_owner isOwner,
       (SELECT COUNT(*) FROM trips WHERE owner_id = u.id) trips,
       COALESCE(SUM(g.up), 0) up, COALESCE(SUM(g.down), 0) down
     FROM users u LEFT JOIN usage g ON g.user_id = u.id AND g.day > date('now', '-7 days')
     WHERE u.email != '' GROUP BY u.id ORDER BY u.blocked DESC, up + down DESC LIMIT 200`,
  ).all();
  res.json({ users: users.map((u) => ({ ...u, blocked: Boolean(u.blocked), isOwner: Boolean(u.isOwner) })) });
});

adminRouter.patch('/api/admin/users/:id', requireOwner, (req, res) => {
  const user = q('SELECT * FROM users WHERE id = ?').get(int(req.params.id));
  if (!user) throw notFound('User not found');
  if (user.is_owner) throw bad('The site owner cannot be blocked');
  q('UPDATE users SET blocked = ? WHERE id = ?').run(req.body?.blocked ? 1 : 0, user.id);
  if (req.body?.blocked) q('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  res.json({ ok: true });
});
