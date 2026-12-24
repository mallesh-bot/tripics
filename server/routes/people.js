import express, { Router } from 'express';
import { faceWithAccess, personWithAccess, requireTrip } from '../access.js';
import { q } from '../db.js';
import { clusterTrips } from '../faceJobs.js';
import * as faces from '../faces.js';
import { atOnce, perUser } from '../limits.js';
import { bad, HttpError, int, notFound } from '../util.js';
import { modelsAvailable, selfieEmbedding } from '../vision/pipeline.js';

export const peopleRouter = Router();

const claims = (tripId) =>
  new Map(
    q('SELECT m.claimed_person_id pid, m.user_id, u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.trip_id = ? AND m.claimed_person_id IS NOT NULL')
      .all(tripId)
      .map((r) => [r.pid, { userId: r.user_id, name: r.name }]),
  );

async function peopleList(tripId, userId) {
  const claimed = claims(tripId);
  return (await faces.listPeople(tripId))
    .map((p) => {
      const thumbs = p.with_thumb || [];
      return {
        id: p.id,
        name: p.name,
        count: p.n,
        coverFaceId: (thumbs.includes(p.cover_face_id) ? p.cover_face_id : thumbs[0]) || null,
        claimedBy: claimed.get(p.id) || null,
        isMe: claimed.get(p.id)?.userId === userId,
      };
    })
    .sort((a, b) => b.isMe - a.isMe || !!b.name - !!a.name || b.count - a.count);
}

peopleRouter.get('/api/trips/:id/people', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  res.json({ people: await peopleList(trip.id, req.user.id) });
});

peopleRouter.get('/api/people/:id', async (req, res) => {
  const { person, role } = await personWithAccess(req.user, int(req.params.id));
  const list = await faces.personFaces(person.id);
  const claim = claims(person.trip_id).get(person.id);
  res.json({
    id: person.id,
    tripId: person.trip_id,
    name: person.name,
    coverFaceId: person.cover_face_id,
    count: new Set(list.map((f) => f.mediaId)).size,
    faces: list,
    claimedBy: claim || null,
    isMe: claim?.userId === req.user.id,
    role,
  });
});

peopleRouter.patch('/api/people/:id', async (req, res) => {
  const b = req.body || {};
  // Anyone in the trip may pick a person's photo; names need an editor.
  const { person } = await personWithAccess(req.user, int(req.params.id), b.name === undefined ? 'viewer' : 'editor', { write: true });
  if (b.name !== undefined) await faces.renamePerson(person.id, String(b.name || '').trim().slice(0, 60) || null);
  if (b.coverFaceId !== undefined && !(await faces.setCover(person.id, int(b.coverFaceId)))) throw bad("Pick one of this person's photos");
  res.json({ ok: true });
});

peopleRouter.post('/api/people/:id/merge', async (req, res) => {
  const { person } = await personWithAccess(req.user, int(req.params.id), 'editor', { write: true });
  const into = await faces.getPerson(int(req.body?.intoId));
  if (!into || into.trip_id !== person.trip_id) throw bad('Pick another person in this trip');
  if (into.id === person.id) throw bad('Cannot merge a person into themselves');
  await faces.mergePersons(person, into);
  const intoClaimed = q('SELECT 1 FROM members WHERE trip_id = ? AND claimed_person_id = ?').get(person.trip_id, into.id);
  q('UPDATE members SET claimed_person_id = ? WHERE trip_id = ? AND claimed_person_id = ?').run(intoClaimed ? null : into.id, person.trip_id, person.id);
  res.json({ ok: true, personId: into.id });
});

// Take people out of the People tab for good. Only their face data goes; the photos stay.
peopleRouter.post('/api/trips/:id/people/delete', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin', { write: true });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 1000);
  let deleted = 0;
  for (const id of ids) {
    const person = await faces.getPerson(id);
    if (person?.trip_id !== trip.id) continue;
    await faces.deletePerson(id);
    deleted++;
  }
  res.json({ deleted });
});

// Split: move a face to another person or a new one, or mark it "not a face".
peopleRouter.patch('/api/faces/:id', async (req, res) => {
  const { face } = await faceWithAccess(req.user, int(req.params.id), 'editor', { write: true });
  const b = req.body || {};
  let personId = null;
  if (!b.notFace && !b.newPerson) {
    const p = await faces.getPerson(int(b.personId));
    if (!p || p.trip_id !== face.trip_id) throw bad('Pick a person in this trip');
    personId = p.id;
    if (personId === face.person_id) return res.json({ ok: true, personId });
  }
  const target = await faces.moveFace(face, { notFace: b.notFace, newName: b.name ? String(b.name).slice(0, 60) : null, personId });
  res.json({ ok: true, personId: target });
});

// "Find photos of me": the selfie is embedded and thrown away; Postgres does the matching.
peopleRouter.post('/api/trips/:id/selfie', perUser(10, 60_000), atOnce(1, 3), express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  if (!trip.faces_on) throw new HttpError(409, 'faces_off', 'Face grouping is off for this trip');
  if (!modelsAvailable()) throw new HttpError(503, 'faces_unavailable', 'Face search is not set up on this server');
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad('Choose a photo of yourself');
  let embedding;
  try {
    embedding = await selfieEmbedding(req.body);
  } catch (err) {
    console.warn('[selfie]', err.message);
    throw bad('Could not read that image. Use a JPEG or PNG photo.');
  }
  if (!embedding) throw new HttpError(422, 'no_face', 'No face found. Hold the camera further away, face the camera, and use good light.');
  res.json({ matches: await faces.searchByEmbedding(trip.id, embedding) });
});

peopleRouter.post('/api/trips/:id/people/:personId/claim', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const pid = int(req.params.personId);
  const me = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
  if (!me) throw bad('Join the trip as a member to claim yourself');
  if (me.face_opt_out) throw bad('Turn face grouping back on to claim yourself');
  const person = await faces.getPerson(pid);
  if (!person || person.trip_id !== trip.id) throw notFound('Person not found');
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

// Face opt-out (FACE-6): deletes the member's person, its embeddings and face thumbnails.
peopleRouter.patch('/api/trips/:id/me', async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id));
  const me = q('SELECT * FROM members WHERE trip_id = ? AND user_id = ?').get(trip.id, req.user.id);
  if (!me) throw bad('Only members have trip settings');
  const b = req.body || {};
  let removed = 0;
  if (b.faceOptOut === true) {
    q('UPDATE members SET face_opt_out = 1 WHERE trip_id = ? AND user_id = ?').run(trip.id, req.user.id);
    const pid = Number(b.personId) || me.claimed_person_id;
    const person = pid ? await faces.getPerson(pid) : null;
    if (person?.trip_id === trip.id) removed = await faces.deletePerson(person.id);
    q('UPDATE members SET claimed_person_id = NULL WHERE trip_id = ? AND user_id = ?').run(trip.id, req.user.id);
  } else if (b.faceOptOut === false) {
    q('UPDATE members SET face_opt_out = 0 WHERE trip_id = ? AND user_id = ?').run(trip.id, req.user.id);
  }
  res.json({ ok: true, facesRemoved: removed });
});

// Cluster the faces that don't belong to anyone yet. Existing people are never re-split.
peopleRouter.post('/api/trips/:id/recluster', perUser(5, 60_000), atOnce(1, 2), async (req, res) => {
  const { trip } = requireTrip(req.user, int(req.params.id), 'admin', { write: true });
  await clusterTrips([trip.id]);
  const people = await peopleList(trip.id, req.user.id);
  res.json({ people: people.length, faces: (await Promise.all(people.map((p) => faces.personFaces(p.id)))).flat().length });
});
