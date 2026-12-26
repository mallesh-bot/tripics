import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { paths } from './config.js';

export const DB_FILE = process.env.DB_FILE || join(paths.db, 'tripics.db');
export const db = new DatabaseSync(DB_FILE);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA synchronous = NORMAL');

// Each migration runs once, in order, inside a transaction. Append only.
const migrations = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    google_sub TEXT UNIQUE NOT NULL,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar_url TEXT,
    is_owner INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX users_email ON users(email);

  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    touched_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE owner_credentials (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    refresh_token_enc TEXT,
    drive_root_folder_id TEXT,
    backups_folder_id TEXT,
    connected_at TEXT,
    needs_reconnect INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE trips (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    start_date TEXT,
    end_date TEXT,
    drive_folder_id TEXT,
    cover_media_id INTEGER,
    created_by INTEGER NOT NULL REFERENCES users(id),
    archived INTEGER NOT NULL DEFAULT 0,
    approve_joins INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE members (
    trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('admin','editor','viewer')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending')),
    face_opt_out INTEGER NOT NULL DEFAULT 0,
    claimed_person_id INTEGER,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (trip_id, user_id)
  );

  CREATE TABLE invites (
    id INTEGER PRIMARY KEY,
    trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('editor','viewer')),
    email TEXT,
    expires_at TEXT,
    max_uses INTEGER,
    uses INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE media (
    id INTEGER PRIMARY KEY,
    trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    uploader_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('photo','video')),
    drive_file_id TEXT,
    drive_name TEXT,
    original_name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    md5 TEXT,
    width INTEGER,
    height INTEGER,
    duration_s REAL,
    taken_at TEXT,
    camera TEXT,
    lat REAL,
    lng REAL,
    thumb_path TEXT,
    preview_path TEXT,
    status TEXT NOT NULL CHECK (status IN ('uploading','processing','ready','failed')),
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%S','now','localtime')),
    sort_at TEXT GENERATED ALWAYS AS (COALESCE(taken_at, created_at)) VIRTUAL,
    UNIQUE (trip_id, sha256)
  );
  CREATE INDEX media_timeline ON media(trip_id, sort_at DESC, id DESC);
  CREATE INDEX media_uploader ON media(trip_id, uploader_id);

  CREATE TABLE uploads (
    id INTEGER PRIMARY KEY,
    media_id INTEGER NOT NULL UNIQUE REFERENCES media(id) ON DELETE CASCADE,
    drive_session_uri TEXT NOT NULL,
    bytes_confirmed INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL,
    tmp_path TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE people (
    id INTEGER PRIMARY KEY,
    trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    name TEXT,
    cover_face_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX people_trip ON people(trip_id);

  CREATE TABLE faces (
    id INTEGER PRIMARY KEY,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    box_x REAL NOT NULL, box_y REAL NOT NULL, box_w REAL NOT NULL, box_h REAL NOT NULL,
    score REAL NOT NULL,
    descriptor BLOB NOT NULL,
    thumb_path TEXT,
    manual INTEGER NOT NULL DEFAULT 0,
    not_face INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX faces_trip ON faces(trip_id, person_id);
  CREATE INDEX faces_media ON faces(media_id);

  CREATE TABLE backups (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    size INTEGER,
    ok INTEGER NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  // Face data moved to Postgres (faceDb.js). The old 128-d rows can't be converted; photos are re-indexed.
  `
  DROP TABLE faces;
  DROP TABLE people;
  UPDATE members SET claimed_person_id = NULL;
  ALTER TABLE media ADD COLUMN faces_scanned INTEGER NOT NULL DEFAULT 0;
  `,
  `ALTER TABLE trips ADD COLUMN opens INTEGER NOT NULL DEFAULT 0`, // album-opening animations take turns
  // Everyone can connect a Drive and own trips. Trips made before this all live in the site owner's Drive.
  `
  CREATE TABLE drives (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_enc TEXT,
    root_folder_id TEXT,
    backups_folder_id TEXT,
    connected_at TEXT,
    needs_reconnect INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO drives
    SELECT u.id, c.refresh_token_enc, c.drive_root_folder_id, c.backups_folder_id, c.connected_at, c.needs_reconnect
    FROM owner_credentials c, (SELECT id FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1) u;
  DROP TABLE owner_credentials;

  ALTER TABLE trips ADD COLUMN owner_id INTEGER REFERENCES users(id);
  UPDATE trips SET owner_id = COALESCE((SELECT id FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1), created_by);
  INSERT INTO members (trip_id, user_id, role) SELECT id, owner_id, 'admin' FROM trips WHERE true
    ON CONFLICT DO UPDATE SET role = 'admin', status = 'active';
  CREATE INDEX trips_owner ON trips(owner_id);

  ALTER TABLE trips ADD COLUMN faces_on INTEGER NOT NULL DEFAULT 0;
  UPDATE trips SET faces_on = 1;
  DELETE FROM settings WHERE key = 'tripCreation';

  ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE usage (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    up INTEGER NOT NULL DEFAULT 0,
    down INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );
  `,
  // Each person's own liked photos and videos.
  `
  CREATE TABLE likes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, media_id)
  );
  CREATE INDEX likes_media ON likes(media_id);
  `,
];

let depth = 0;

db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
const row = db.prepare('SELECT version FROM schema_version').get();
let version = row ? row.version : 0;
if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
for (; version < migrations.length; version++) {
  tx(() => {
    db.exec(migrations[version]);
    db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
  });
}

/** Run fn inside a transaction; nested calls join the outer one. */
export function tx(fn) {
  if (depth > 0) return fn();
  depth++;
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    depth--;
  }
}

const stmtCache = new Map();
/** Cached prepared statement. */
export function q(sql) {
  let s = stmtCache.get(sql);
  if (!s) {
    s = db.prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

export function getSetting(key, fallback) {
  const r = q('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? JSON.parse(r.value) : fallback;
}
export function setSetting(key, value) {
  q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}
