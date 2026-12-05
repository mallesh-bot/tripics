import { config } from '../config.js';
import { q } from '../db.js';
import { drive } from './drive.js';
import { local } from './local.js';

export const storage = config.storage === 'drive' ? drive : local;

/** Root folder id ("Tripics/") and backups folder id, creating them on first use. */
export async function ensureRoot() {
  let c = q('SELECT * FROM owner_credentials WHERE id = 1').get();
  if (!c) {
    q('INSERT INTO owner_credentials (id) VALUES (1)').run();
    c = q('SELECT * FROM owner_credentials WHERE id = 1').get();
  }
  if (!c.drive_root_folder_id) {
    const id = await storage.createFolder(config.driveRootName, null);
    q('UPDATE owner_credentials SET drive_root_folder_id = ? WHERE id = 1').run(id);
    c.drive_root_folder_id = id;
  }
  if (!c.backups_folder_id) {
    const id = await storage.createFolder('_backups', c.drive_root_folder_id);
    q('UPDATE owner_credentials SET backups_folder_id = ? WHERE id = 1').run(id);
    c.backups_folder_id = id;
  }
  return { rootId: c.drive_root_folder_id, backupsId: c.backups_folder_id };
}

export function storageConnected() {
  return storage.isConnected();
}
