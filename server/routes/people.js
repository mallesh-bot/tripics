import { Router } from 'express';
import { faceWithAccess, personWithAccess, requireTrip } from '../access.js';
import { config } from '../config.js';
import { q, tx } from '../db.js';
import { deleteFaces, pruneEmptyPeople, recluster } from '../faces.js';
import { bad, HttpError, int, notFound } from '../util.js';

export const peopleRouter = Router();

function peopleList(tripId, userId, all) {
  const rows = q(
    `SELECT p.id, p.name, p.cover_face_id,
       COUNT(DISTINCT f.media_id) n,
       (SELECT f2.id FROM faces f2 WHERE f2.person_id = p.id AND f2.not_face = 0 AND f2.thumb_path IS NOT NULL ORDER BY f2.manual DESC, f2.score DESC LIMIT 1) best_face,
       m.user_id claimed_by, u.name claimed_name
     FROM people p
     JOIN faces f ON f.person_id = p.id AND f.not_face = 0
     LEFT JOIN members m ON m.trip_id = p.trip_id AND m.claimed_person_id = p.id
     LEFT JOIN users u ON u.id = m.user_id
     WHERE p.trip_id = ?
     GROUP BY p.id`,
  ).all(tripId);
  return rows
    .filter((r) => all || r.n >= config.faces.minFacesToShow || r.name || r.claimed_by)
    .map((r) => {
      const cover = r.cover_face_id && q('SELECT 1 FROM faces WHERE id = ? AND person_id = ? AND thumb_path IS NOT NULL').get(r.cover_face_id, r.id) ? r.cover_face_id : r.best_face;
      return {
        id: r.id,
        name: r.name,
        count: r.n,
        coverFaceId: cover || null,
        claimedBy: r.claimed_by ? { userId: r.claimed_by, name: r.claimed_name } : null,
        isMe: r.claimed_by === userId,
      };
    })
    .sort((a, b) => (b.isMe - a.isMe) || (!!b.name - !!a.name) || b.count - a.count);
}

peopleRouter.get('/api/trips/:id/people', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const hidden = q("SELECT COUNT(*) n FROM people WHERE trip_id = ?").get(trip.id).n;
  const people = peopleList(trip.id, req.user.id, req.query.all === '1');
  res.json({ people, hiddenCount: Math.max(0, hidden - people.length) });
});

peopleRouter.get('/api/people/:id', (req, res) => {
  const { person, role } = personWithAccess(req.user, int(req.params.id));
  const faces = q(
    `SELECT f.id, f.media_id mediaId, f.manual, f.score, f.thumb_path IS NOT NULL hasThumb FROM faces f
     JOIN media m ON m.id = f.media_id WHERE f.person_id = ? AND f.not_face = 0 ORDER BY m.sort_at DESC`,
  ).all(person.id);
  const claim = q('SELECT m.user_id, u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.trip_id = ? AND m.claimed_person_id = ?').get(
    person.trip_id,
    person.id,
  );
  res.json({
    id: person.id,
    tripId: person.trip_id,
    name: person.name,
    coverFaceId: person.cover_face_id,
    count: new Set(faces.map((f) => f.mediaId)).size,
    faces: faces.map((f) => ({ ...f, manual: Boolean(f.manual), hasThumb: Boolean(f.hasThumb) })),
    claimedBy: claim ? { userId: claim.user_id, name: claim.name } : null,
    isMe: claim?.user_id === req.user.id,
    role,
  });
});

peopleRouter.patch('/api/people/:id', (req, res) => {
  const { person } = personWithAccess(req.user, int(req.params.id), 'editor', { write: true });
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = String(b.name || '').trim().slice(0, 60) || null;
    q('UPDATE people SET name = ? WHERE id = ?').run(name, person.id);
  }
  if (b.coverFaceId !== undefined) {
    if (!q('SELECT 1 FROM faces WHERE id = ? AND person_id = ?').get(b.coverFaceId, person.id)) throw bad('Cover must be one of this person\'s faces');
    q('UPDATE people SET cover_face_id = ? WHERE id = ?').run(b.coverFaceId, person.id);
  }
  res.json({ ok: true });
});

// Merge this person into another; human-confirmed faces become manual so clustering keeps them.
peopleRouter.post('/api/people/:id/merge', (req, res) => {
  const { person } = personWithAccess(req.user, int(req.params.id), 'editor', { write: true });
  const into = q('SELECT * FROM people WHERE id = ?').get(Number(req.body?.intoId));
  if (!into || into.trip_id !== person.trip_id) throw bad('Pick another person in this trip');
  if (into.id === person.id) throw bad('Cannot merge a person into themselves');
  tx(() => {
    q('UPDATE faces SET person_id = ?, manual = 1 WHERE person_id = ?').run(into.id, person.id);
    q('UPDATE faces SET manual = 1 WHERE person_id = ?').run(into.id);
    if (!into.name && person.name) q('UPDATE people SET name = ? WHERE id = ?').run(person.name, into.id);
    const intoClaimed = q('SELECT 1 FROM members WHERE trip_id = ? AND claimed_person_id = ?').get(person.trip_id, into.id);
    q('UPDATE members SET claimed_person_id = ? WHERE trip_id = ? AND claimed_person_id = ?').run(intoClaimed ? null : into.id, person.trip_id, person.id);
    q('DELETE FROM people WHERE id = ?').run(person.id);
  });
  res.json({ ok: true, personId: into.id });
});

// Move a face to another person, to a new person, or mark it "not a face".
peopleRouter.patch('/api/faces/:id', (req, res) => {
  const { face } = faceWithAccess(req.user, int(req.params.id), 'editor', { write: true });
  const b = req.body || {};
  let target = null;
  tx(() => {
    if (b.notFace) {
      q('UPDATE faces SET not_face = 1, manual = 1, person_id = NULL WHERE id = ?').run(face.id);
    } else if (b.newPerson) {
      target = Number(q('INSERT INTO people (trip_id, name) VALUES (?, ?)').run(face.trip_id, b.name ? String(b.name).slice(0, 60) : null).lastInsertRowid);
      q('UPDATE faces SET person_id = ?, manual = 1 WHERE id = ?').run(target, face.id);
    } else {
      const p = q('SELECT * FROM people WHERE id = ?').get(Number(b.personId));
      if (!p || p.trip_id !== face.trip_id) throw bad('Pick a person in this trip');
      target = p.id;
      q('UPDATE faces SET person_id = ?, manual = 1 WHERE id = ?').run(target, face.id);
    }
    q('UPDATE people SET cover_face_id = NULL WHERE cover_face_id = ?').run(face.id);
    pruneEmptyPeople(face.trip_id);
  });
  res.json({ ok: true, personId: target });
});

peopleRouter.post('/api/trips/:id/people/:personId/claim', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const pid = int(req.params.personId);
  const me = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
  if (!me) throw bad('Join the trip as a member to claim yourself');
  if (me.face_opt_out) throw bad('Turn face grouping back on to claim yourself');
  const person = q('SELECT * FROM people WHERE id = ? AND trip_id = ?').get(pid, trip.id);
  if (!person) throw notFound('Person not found');
  const other = q('SELECT user_id FROM members WHERE trip_id = ? AND claimed_person_id = ? AND user_id != ?').get(trip.id, pid, req.user.id);
  if (other) throw new HttpError(409, 'already_claimed', 'Someone else has already claimed this person');
  q('UPDATE members SET claimed_person_id = ? WHERE trip_id = ? AND user_id = ?').run(pid, trip.id, req.user.id);
  res.json({ ok: true });
});

peopleRouter.delete('/api/trips/:id/people/:personId/claim', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  q('UPDATE members SET claimed_person_id = NULL WHERE trip_id = ? AND user_id = ? AND claimed_person_id = ?').run(trip.id, req.user.id, int(req.params.personId));
  res.json({ ok: true });
});

// Face opt-out (FACE-6): deletes the member's person, its descriptors and face thumbnails.
peopleRouter.patch('/api/trips/:id/me', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const me = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
  if (!me) throw bad('Only members have trip settings');
  const b = req.body || {};
  let removed = 0;
  if (b.faceOptOut === true) {
    const pid = Number(b.personId) || me.claimed_person_id;
    if (pid) {
      const person = q('SELECT * FROM people WHERE id = ? AND trip_id = ?').get(pid, trip.id);
      if (person) {
        const faces = q('SELECT id, thumb_path FROM faces WHERE person_id = ?').all(pid);
        await deleteFaces(faces);
        removed = faces.length;
        q('UPDATE members SET claimed_person_id = NULL WHERE claimed_person_id = ?').run(pid);
        q('DELETE FROM people WHERE id = ?').run(pid);
      }
    }
    q('UPDATE members SET face_opt_out = 1, claimed_person_id = NULL WHERE trip_id = ? AND user_id = ?').run(trip.id, req.user.id);
  } else if (b.faceOptOut === false) {
    q('UPDATE members SET face_opt_out = 0 WHERE trip_id = ? AND user_id = ?').run(trip.id, req.user.id);
  }
  res.json({ ok: true, facesRemoved: removed });
});

peopleRouter.post('/api/trips/:id/recluster', (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin', { write: true });
  res.json(recluster(trip.id));
});
