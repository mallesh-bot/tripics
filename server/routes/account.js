// What a person controls about themselves: their Drive connection and their account.
import { Router } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { q, tx } from '../db.js';
import { deletePerson } from '../faces.js';
import { driveRow, storageConnected, storageFor, storageKind } from '../storage/index.js';
import { bad, decrypt, forbidden } from '../util.js';
import { cancelUploads, removeTrip } from './trips.js';

export const accountRouter = Router();

accountRouter.get('/api/drive', async (req, res) => {
  const id = req.user.id;
  const connected = storageConnected(id);
  let usage = null;
  let usageError = null;
  if (connected) {
    try {
      usage = await storageFor(id).usage();
    } catch (err) {
      usageError = err.message;
    }
  }
  const row = driveRow(id);
  const trips = q(
    `SELECT t.id, t.name, t.archived, COUNT(m.id) items, COALESCE(SUM(m.size),0) bytes
     FROM trips t LEFT JOIN media m ON m.trip_id = t.id AND m.status IN ('ready','processing')
     WHERE t.owner_id = ? GROUP BY t.id ORDER BY bytes DESC`,
  ).all(id);
  // Asking Google may have just shown that access was revoked.
  res.json({ kind: storageKind, connected: storageConnected(id), needsReconnect: Boolean(row?.needs_reconnect), connectedAt: row?.connected_at, usage, usageError, trips });
});

accountRouter.post('/api/drive/disconnect', (req, res) => {
  q('UPDATE drives SET refresh_token_enc = NULL, needs_reconnect = 0 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

accountRouter.delete('/api/me', async (req, res) => {
  const { user } = req;
  if (user.is_owner) throw forbidden('The site owner account cannot be deleted here');
  if (String(req.body?.confirm || '').trim().toLowerCase() !== user.email) throw bad('Type your email address to confirm');
  for (const trip of q('SELECT * FROM trips WHERE owner_id = ?').all(user.id)) await removeTrip(trip); // originals stay in their Drive
  await cancelUploads('m.uploader_id = ?', user.id);
  for (const m of q('SELECT claimed_person_id id FROM members WHERE user_id = ? AND claimed_person_id IS NOT NULL').all(user.id)) await deletePerson(m.id);
  const token = driveRow(user.id)?.refresh_token_enc;
  if (token && storageKind === 'drive') await new OAuth2Client().revokeToken(decrypt(token)).catch(() => {});
  tx(() => {
    for (const table of ['sessions', 'members', 'drives', 'usage', 'likes']) q(`DELETE FROM ${table} WHERE user_id = ?`).run(user.id);
    q('DELETE FROM invites WHERE email = ?').run(user.email);
    // The row stays, emptied: photos they added to friends' trips still need an uploader.
    q("UPDATE users SET google_sub = 'deleted:' || id, email = '', name = 'Deleted user', avatar_url = NULL WHERE id = ?").run(user.id);
  });
  res.json({ ok: true });
});
