// Per-trip role checks. Every trip, media, person and face route goes through these.
import { q } from './db.js';
import { getFace, getPerson } from './faces.js';
import { forbidden, HttpError, notFound } from './util.js';

const RANK = { viewer: 1, editor: 2, admin: 3 };

/** Effective role of user in trip, or null. The Owner is implicitly admin of every trip. */
export function roleIn(user, tripId) {
  if (!user) return null;
  const trip = q('SELECT id FROM trips WHERE id = ?').get(tripId);
  if (!trip) return null;
  if (user.is_owner) return 'admin';
  const m = q("SELECT role FROM members WHERE trip_id = ? AND user_id = ? AND status = 'active'").get(tripId, user.id);
  return m ? m.role : null;
}

/** Throws unless user has at least minRole in trip. Returns { trip, role }. */
export function requireTrip(user, tripId, minRole = 'viewer', { write = false } = {}) {
  if (!user) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  const trip = q('SELECT * FROM trips WHERE id = ?').get(tripId);
  // Non-members get 404 so trip ids can't be probed.
  const role = trip && roleIn(user, tripId);
  if (!trip || !role) throw notFound('Trip not found');
  if (RANK[role] < RANK[minRole]) throw forbidden();
  if (write && trip.archived) throw new HttpError(403, 'archived', 'This trip is archived (read-only)');
  return { trip, role };
}

export function mediaWithAccess(user, mediaId, minRole = 'viewer', opts) {
  const media = q('SELECT * FROM media WHERE id = ?').get(mediaId);
  if (!media) throw notFound('Item not found');
  const { trip, role } = requireTrip(user, media.trip_id, minRole, opts);
  return { media, trip, role };
}

export async function personWithAccess(user, personId, minRole = 'viewer', opts) {
  const person = await getPerson(personId);
  if (!person) throw notFound('Person not found');
  const { trip, role } = requireTrip(user, person.trip_id, minRole, opts);
  return { person, trip, role };
}

export async function faceWithAccess(user, faceId, minRole = 'viewer', opts) {
  const face = await getFace(faceId);
  if (!face) throw notFound('Face not found');
  const { trip, role } = requireTrip(user, face.trip_id, minRole, opts);
  return { face, trip, role };
}

export const atLeast = (role, min) => RANK[role] >= RANK[min];
