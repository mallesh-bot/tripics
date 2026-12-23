// A database from when one owner's Drive held every trip opens with nothing lost.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'tripics-migrate-'));
Object.assign(process.env, { DATA_DIR: dir, DB_FILE: join(dir, 'old.db'), ENV_FILE: join(dir, 'none.env'), DEV_MODE: '1' });

test('single-owner database becomes multi-owner', async () => {
  // Build the old schema from the first three migrations in db.js.
  const src = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
  const all = Function(`return ${/const migrations = (\[[\s\S]*?\n\]);/.exec(src)[1]}`)();
  const old = new DatabaseSync(process.env.DB_FILE);
  for (const m of all.slice(0, 3)) old.exec(m);
  old.exec(`CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (3);
    INSERT INTO users (id, google_sub, email, name, is_owner) VALUES (1, 'x', 'friend@x', 'Friend', 0), (2, 'y', 'owner@x', 'Owner', 1);
    INSERT INTO owner_credentials VALUES (1, 'token', 'root', 'backups', '2026-12-23', 0);
    INSERT INTO trips (id, name, created_by) VALUES (1, 'Owner trip', 2), (2, 'Friend trip', 1);
    INSERT INTO members (trip_id, user_id, role) VALUES (1, 2, 'viewer'), (1, 1, 'editor'), (2, 1, 'admin');`);
  old.close();

  const { q, db } = await import('../server/db.js');
  const plain = (rows) => rows.map((r) => ({ ...r }));
  assert.deepEqual(plain(q('SELECT user_id, refresh_token_enc t, root_folder_id r, backups_folder_id b FROM drives').all()), [{ user_id: 2, t: 'token', r: 'root', b: 'backups' }]);
  // Both trips' files are in the old owner's Drive, so that is who owns them.
  assert.deepEqual(plain(q('SELECT id, owner_id, faces_on FROM trips').all()), [{ id: 1, owner_id: 2, faces_on: 1 }, { id: 2, owner_id: 2, faces_on: 1 }]);
  assert.deepEqual(
    plain(q('SELECT trip_id, user_id, role FROM members ORDER BY 1, 2').all()),
    [[1, 1, 'editor'], [1, 2, 'admin'], [2, 1, 'admin'], [2, 2, 'admin']].map(([trip_id, user_id, role]) => ({ trip_id, user_id, role })),
  );
  db.close();
});
after(() => rmSync(dir, { recursive: true, force: true }));
