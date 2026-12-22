import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from 'express';
import { requireTrip } from '../access.js';
import { requireUser } from '../auth.js';
import { config, paths } from '../config.js';
import { getSetting, q, tx } from '../db.js';
import { ensureRoot, storage, storageConnected } from '../storage/index.js';
import { bad, forbidden, HttpError, int, notFound, randomToken, safeName, sha256 } from '../util.js';
import { deleteTripFaces, listPeople, mediaIdsForPerson } from '../faces.js';

export const tripsRouter = Router();
tripsRouter.use('/api', requireUser);

const isDate = (s) => s == null || s === '' || /^\d{4}-\d{2}-\d{2}$/.test(s);

export function canCreateTrips(user) {
  return Boolean(user?.is_owner || getSetting('tripCreation', 'owner') === 'anyone');
}

function tripSummary(t, role) {
  const stats = q("SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM media WHERE trip_id = ? AND status IN ('ready','processing')").get(t.id);
  const cover =
    t.cover_media_id ||
    q("SELECT id FROM media WHERE trip_id = ? AND status = 'ready' AND thumb_path IS NOT NULL ORDER BY sort_at DESC LIMIT 1").get(t.id)?.id ||
    null;
  const members = q("SELECT COUNT(*) n FROM members WHERE trip_id = ? AND status = 'active'").get(t.id).n;
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    startDate: t.start_date,
    endDate: t.end_date,
    archived: Boolean(t.archived),
    approveJoins: Boolean(t.approve_joins),
    coverMediaId: cover,
    itemCount: stats.n,
    totalBytes: stats.bytes,
    memberCount: members,
    role,
    createdAt: t.created_at,
  };
}

// ---------- trips ----------

tripsRouter.get('/api/trips', (req, res) => {
  const rows = req.user.is_owner
    ? q("SELECT t.*, 'admin' role FROM trips t ORDER BY COALESCE(t.start_date, t.created_at) DESC").all()
    : q(
        "SELECT t.*, m.role FROM trips t JOIN members m ON m.trip_id = t.id AND m.user_id = ? AND m.status = 'active' ORDER BY COALESCE(t.start_date, t.created_at) DESC",
      ).all(req.user.id);
  const pending = req.user.is_owner
    ? []
    : q("SELECT t.id, t.name FROM trips t JOIN members m ON m.trip_id = t.id AND m.user_id = ? AND m.status = 'pending'").all(req.user.id);
  res.json({ trips: rows.map((t) => tripSummary(t, t.role)), pending });
});

tripsRouter.post('/api/trips', async (req, res) => {
  if (!canCreateTrips(req.user)) throw forbidden('Only the owner can create trips');
  const name = String(req.body?.name || '').trim();
  const { startDate = null, endDate = null } = req.body || {};
  const description = String(req.body?.description || '').trim().slice(0, 2000);
  if (name.length < 1 || name.length > 80) throw bad('Trip name must be 1 to 80 characters');
  if (!isDate(startDate) || !isDate(endDate)) throw bad('Dates must be YYYY-MM-DD');
  if (startDate && endDate && endDate < startDate) throw bad('End date is before start date');
  if (!storageConnected()) throw new HttpError(503, 'drive_disconnected', 'Google Drive is not connected yet. The owner must connect it in Settings.');

  const { rootId } = await ensureRoot();
  const id = tx(() => {
    const id = Number(
      q('INSERT INTO trips (name, description, start_date, end_date, created_by) VALUES (?, ?, ?, ?, ?)').run(
        name,
        description,
        startDate || null,
        endDate || null,
        req.user.id,
      ).lastInsertRowid,
    );
    q("INSERT INTO members (trip_id, user_id, role) VALUES (?, ?, 'admin')").run(id, req.user.id);
    return id;
  });
  try {
    const folder = await storage.createFolder(`${safeName(name)} (${id})`, rootId);
    q('UPDATE trips SET drive_folder_id = ? WHERE id = ?').run(folder, id);
  } catch (err) {
    q('DELETE FROM trips WHERE id = ?').run(id);
    throw err;
  }
  res.status(201).json({ trip: tripSummary(q('SELECT * FROM trips WHERE id = ?').get(id), 'admin') });
});

tripsRouter.get('/api/trips/:id', (req, res) => {
  const { trip, role } = requireTrip(req.user, int(req.params.id));
  const me = q('SELECT face_opt_out, claimed_person_id FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
  const uploaders = q(
    `SELECT u.id, u.name, COUNT(*) n FROM media m JOIN users u ON u.id = m.uploader_id
     WHERE m.trip_id = ? AND m.status IN ('ready','processing') GROUP BY u.id ORDER BY n DESC`,
  ).all(trip.id);
  res.json({
    trip: tripSummary(trip, role),
    me: { faceOptOut: Boolean(me?.face_opt_out), claimedPersonId: me?.claimed_person_id || null, isMember: Boolean(me) },
    uploaders,
  });
});

tripsRouter.patch('/api/trips/:id', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin');
  const b = req.body || {};
  const sets = {};
  if (b.name !== undefined) {
    const name = String(b.name).trim();
    if (name.length < 1 || name.length > 80) throw bad('Trip name must be 1 to 80 characters');
    sets.name = name;
  }
  if (b.description !== undefined) sets.description = String(b.description).slice(0, 2000);
  if (b.startDate !== undefined) {
    if (!isDate(b.startDate)) throw bad('Bad start date');
    sets.start_date = b.startDate || null;
  }
  if (b.endDate !== undefined) {
    if (!isDate(b.endDate)) throw bad('Bad end date');
    sets.end_date = b.endDate || null;
  }
  if (b.coverMediaId !== undefined) {
    if (b.coverMediaId !== null && !q('SELECT 1 FROM media WHERE id = ? AND trip_id = ?').get(b.coverMediaId, trip.id)) throw bad('Cover must be an item in this trip');
    sets.cover_media_id = b.coverMediaId;
  }
  if (b.archived !== undefined) sets.archived = b.archived ? 1 : 0;
  if (b.approveJoins !== undefined) sets.approve_joins = b.approveJoins ? 1 : 0;
  if (trip.archived && Object.keys(sets).some((k) => k !== 'archived')) throw new HttpError(403, 'archived', 'Unarchive the trip before editing it');
  const keys = Object.keys(sets);
  if (keys.length) q(`UPDATE trips SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => sets[k]), trip.id);
  if (sets.name && trip.drive_folder_id) storage.renameFolder(trip.drive_folder_id, `${safeName(sets.name)} (${trip.id})`).catch(() => {});
  res.json({ trip: tripSummary(q('SELECT * FROM trips WHERE id = ?').get(trip.id), 'admin') });
});

// Someone opened the album: whose turn is it? Shared by all members, so each opening shows the next animation.
tripsRouter.post('/api/trips/:id/open', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const { opens } = q('UPDATE trips SET opens = opens + 1 WHERE id = ? RETURNING opens').get(trip.id);
  const top = (await listPeople(trip.id))
    .filter((p) => p.with_thumb?.length)
    .sort((a, b) => b.n - a.n)
    .slice(0, 6);
  const people = await Promise.all(
    top.map(async (p) => ({ faceId: p.with_thumb.includes(p.cover_face_id) ? p.cover_face_id : p.with_thumb[0], photos: await mediaIdsForPerson(p.id) })),
  );
  res.json({ turn: opens - 1, people });
});

tripsRouter.delete('/api/trips/:id', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin');
  if (String(req.body?.confirm || '').trim() !== trip.name) throw bad('Type the trip name exactly to confirm');
  for (const u of q('SELECT u.* FROM uploads u JOIN media m ON m.id = u.media_id WHERE m.trip_id = ?').all(trip.id)) {
    await storage.cancelUpload(u.drive_session_uri).catch(() => {});
    await rm(u.tmp_path, { force: true });
  }
  if (trip.drive_folder_id) await storage.trash(trip.drive_folder_id); // originals go to Drive trash
  q('DELETE FROM trips WHERE id = ?').run(trip.id); // cascades media, members, invites
  await deleteTripFaces(trip.id);
  await rm(join(paths.thumbs, String(trip.id)), { recursive: true, force: true });
  await rm(join(paths.faces, String(trip.id)), { recursive: true, force: true });
  await rm(join(paths.play, String(trip.id)), { recursive: true, force: true });
  res.json({ ok: true });
});

// ---------- members ----------

tripsRouter.get('/api/trips/:id/members', (req, res) => {
  const { trip, role } = requireTrip(req.user, int(req.params.id));
  const rows = q(
    `SELECT u.id, u.name, u.email, u.avatar_url, u.is_owner, m.role, m.status, m.joined_at, m.claimed_person_id, m.face_opt_out,
       (SELECT COUNT(*) FROM media x WHERE x.trip_id = m.trip_id AND x.uploader_id = u.id AND x.status IN ('ready','processing')) uploads
     FROM members m JOIN users u ON u.id = m.user_id WHERE m.trip_id = ?
     ORDER BY CASE m.role WHEN 'admin' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.name`,
  ).all(trip.id);
  res.json({
    members: rows
      .filter((r) => r.status === 'active' || role === 'admin')
      .map((r) => ({
        id: r.id,
        name: r.name,
        email: role === 'admin' || r.id === req.user.id ? r.email : undefined,
        avatarUrl: r.avatar_url,
        isOwner: Boolean(r.is_owner),
        role: r.role,
        status: r.status,
        joinedAt: r.joined_at,
        uploads: r.uploads,
        claimedPersonId: r.claimed_person_id,
      })),
  });
});

function activeAdmins(tripId) {
  return q("SELECT COUNT(*) n FROM members WHERE trip_id = ? AND role = 'admin' AND status = 'active'").get(tripId).n;
}

tripsRouter.patch('/api/trips/:id/members/:userId', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin');
  const userId = int(req.params.userId);
  const m = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, userId);
  if (!m) throw notFound('Member not found');
  const { role, approve } = req.body || {};
  if (approve) q("UPDATE members SET status = 'active' WHERE trip_id = ? AND user_id = ?").run(trip.id, userId);
  if (role) {
    if (!['admin', 'editor', 'viewer'].includes(role)) throw bad('Unknown role');
    if (m.role === 'admin' && role !== 'admin' && activeAdmins(trip.id) <= 1) throw new HttpError(409, 'last_admin', 'A trip must keep at least one admin');
    q('UPDATE members SET role = ? WHERE trip_id = ? AND user_id = ?').run(role, trip.id, userId);
  }
  res.json({ ok: true });
});

tripsRouter.delete('/api/trips/:id/members/:userId', (req, res) => {
  const tripId = int(req.params.id);
  const userId = int(req.params.userId);
  const self = userId === req.user.id;
  const { trip } = requireTrip(req.user, tripId, self ? 'viewer' : 'admin');
  const m = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, userId);
  if (!m) throw notFound('Member not found');
  if (m.role === 'admin' && m.status === 'active' && activeAdmins(trip.id) <= 1) throw new HttpError(409, 'last_admin', 'A trip must keep at least one admin');
  q('DELETE FROM members WHERE trip_id = ? AND user_id = ?').run(trip.id, userId);
  res.json({ ok: true });
});

// ---------- invites ----------

function inviteJson(i) {
  return {
    id: i.id,
    role: i.role,
    email: i.email,
    expiresAt: i.expires_at,
    maxUses: i.max_uses,
    uses: i.uses,
    createdAt: i.created_at,
  };
}

function createInvite(tripId, userId, b) {
  const role = b.role === 'viewer' ? 'viewer' : 'editor';
  const days = Number(b.expiresInDays) || 0;
  const maxUses = Number(b.maxUses) > 0 ? Math.floor(Number(b.maxUses)) : null;
  const email = b.email ? String(b.email).trim().toLowerCase() : null;
  if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) throw bad('Enter a valid email');
  const token = randomToken(16); // 128-bit
  const expires = days > 0 ? new Date(Date.now() + days * 86400_000).toISOString() : null;
  const id = Number(
    q('INSERT INTO invites (trip_id, token_hash, role, email, expires_at, max_uses, created_by) VALUES (?,?,?,?,?,?,?)').run(
      tripId,
      sha256(token),
      role,
      email,
      expires,
      email ? 1 : maxUses,
      userId,
    ).lastInsertRowid,
  );
  return { invite: inviteJson(q('SELECT * FROM invites WHERE id = ?').get(id)), url: `${config.publicUrl}/join/${token}`, token };
}

tripsRouter.get('/api/trips/:id/invites', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin');
  const rows = q(
    "SELECT * FROM invites WHERE trip_id = ? AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR uses < max_uses) ORDER BY id DESC",
  ).all(trip.id, new Date().toISOString());
  res.json({ invites: rows.map(inviteJson) });
});

tripsRouter.post('/api/trips/:id/invites', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin', { write: true });
  res.status(201).json(createInvite(trip.id, req.user.id, req.body || {}));
});

// Reset: revoke every open link invite and issue a fresh one.
tripsRouter.post('/api/trips/:id/invites/reset', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin', { write: true });
  const out = tx(() => {
    q('UPDATE invites SET revoked = 1 WHERE trip_id = ? AND email IS NULL').run(trip.id);
    return createInvite(trip.id, req.user.id, { ...(req.body || {}), email: null });
  });
  res.status(201).json(out);
});

tripsRouter.delete('/api/trips/:id/invites/:inviteId', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin');
  q('UPDATE invites SET revoked = 1 WHERE id = ? AND trip_id = ?').run(int(req.params.inviteId), trip.id);
  res.json({ ok: true });
});

function findInvite(token, user) {
  const i = q('SELECT * FROM invites WHERE token_hash = ?').get(sha256(String(token)));
  if (!i || i.revoked) throw new HttpError(404, 'invite_invalid', 'This invite link is no longer valid. Ask the trip admin for a new one.');
  if (i.expires_at && i.expires_at < new Date().toISOString()) throw new HttpError(410, 'invite_expired', 'This invite link has expired.');
  if (i.max_uses != null && i.uses >= i.max_uses) throw new HttpError(410, 'invite_used', 'This invite link has been used the maximum number of times.');
  if (i.email && i.email !== user.email.toLowerCase())
    throw new HttpError(403, 'invite_wrong_account', `This invite is for ${i.email}. Sign in with that Google account.`);
  return i;
}

tripsRouter.get('/api/invites/:token', (req, res) => {
  const i = findInvite(req.params.token, req.user);
  const trip = q('SELECT * FROM trips WHERE id = ?').get(i.trip_id);
  const by = q('SELECT name FROM users WHERE id = ?').get(i.created_by);
  const member = q('SELECT role, status FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
  res.json({
    trip: { id: trip.id, name: trip.name, startDate: trip.start_date, endDate: trip.end_date, description: trip.description },
    role: i.role,
    invitedBy: by?.name,
    requiresApproval: Boolean(trip.approve_joins),
    membership: req.user.is_owner ? { role: 'admin', status: 'active' } : member || null,
    memberCount: q("SELECT COUNT(*) n FROM members WHERE trip_id = ? AND status = 'active'").get(trip.id).n,
  });
});

tripsRouter.post('/api/invites/:token/accept', (req, res) => {
  const result = tx(() => {
    const i = findInvite(req.params.token, req.user);
    const trip = q('SELECT * FROM trips WHERE id = ?').get(i.trip_id);
    const existing = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
    if (existing) return { tripId: trip.id, status: existing.status };
    const status = trip.approve_joins && !req.user.is_owner ? 'pending' : 'active';
    q('INSERT INTO members (trip_id, user_id, role, status) VALUES (?, ?, ?, ?)').run(trip.id, req.user.id, i.role, status);
    q('UPDATE invites SET uses = uses + 1 WHERE id = ?').run(i.id);
    return { tripId: trip.id, status };
  });
  res.json(result);
});
