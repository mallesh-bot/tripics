import { config } from '../config.js';
import { q } from '../db.js';
import { drive } from './drive.js';
import { local } from './local.js';

export const storageKind = config.storage === 'drive' ? 'drive' : 'local';
/** One user's storage. Files always live in the trip owner's, whoever uploaded them. */
export const storageFor = storageKind === 'drive' ? drive : local;
export const tripStorage = (tripId) => storageFor(q('SELECT owner_id FROM trips WHERE id = ?').get(tripId)?.owner_id);

export const driveRow = (userId) => q('SELECT * FROM drives WHERE user_id = ?').get(userId);
export function storageConnected(userId) {
  const d = driveRow(userId);
  return Boolean(d?.refresh_token_enc && !d.needs_reconnect);
}

/** The user's "Tripics/" folder id, created on first use. */
export async function ensureRoot(userId) {
  const row = driveRow(userId);
  if (row.root_folder_id) return row.root_folder_id;
  const id = await storageFor(userId).createFolder(config.driveRootName, null);
  q('UPDATE drives SET root_folder_id = ? WHERE user_id = ?').run(id, userId);
  return id;
}

/** "Tripics/_backups", only in the site owner's storage. */
export async function ensureBackups(userId) {
  const row = driveRow(userId);
  if (row.backups_folder_id) return row.backups_folder_id;
  const id = await storageFor(userId).createFolder('_backups', await ensureRoot(userId));
  q('UPDATE drives SET backups_folder_id = ? WHERE user_id = ?').run(id, userId);
  return id;
}
