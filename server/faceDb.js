// Face data lives in Postgres + pgvector. Everything else stays in SQLite.
// DATABASE_URL points at a real Postgres (production). Without it, an embedded
// Postgres (PGlite) in DATA_DIR is used, so local runs and tests need no install.
import { join } from 'node:path';
import { config } from './config.js';

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS persons (
  id bigserial PRIMARY KEY,
  trip_id int NOT NULL,             -- people never cross trips
  name text,
  centroid_sum vector(512),         -- running SUM of embeddings; cosine distance ignores its length
  face_count int NOT NULL DEFAULT 0,
  cover_face_id bigint
);
CREATE INDEX IF NOT EXISTS persons_trip ON persons(trip_id);

CREATE TABLE IF NOT EXISTS faces (
  id bigserial PRIMARY KEY,
  trip_id int NOT NULL,
  photo_id int NOT NULL,            -- media.id in SQLite (photo or video)
  person_id bigint REFERENCES persons(id) ON DELETE SET NULL,
  bbox real[] NOT NULL,             -- x,y,w,h as fractions of the frame
  embedding vector(512) NOT NULL,   -- L2-normalised
  quality real NOT NULL,
  track_id int,                     -- video only
  start_ms int,
  end_ms int,
  thumbnail_path text,
  manual boolean NOT NULL DEFAULT false,
  not_face boolean NOT NULL DEFAULT false
);
ALTER TABLE faces ADD COLUMN IF NOT EXISTS anchor boolean NOT NULL DEFAULT true; -- clear enough to start a person
CREATE INDEX IF NOT EXISTS faces_trip ON faces(trip_id, person_id);
CREATE INDEX IF NOT EXISTS faces_photo ON faces(photo_id);
CREATE INDEX IF NOT EXISTS faces_ann ON faces USING hnsw (embedding vector_cosine_ops);

-- One table and one index for photo and video faces; this is the video-only slice of it.
CREATE OR REPLACE VIEW video_faces AS
  SELECT id, photo_id AS video_id, track_id, person_id, start_ms, end_ms, embedding, quality, thumbnail_path
  FROM faces WHERE track_id IS NOT NULL;

-- Human merges: these two faces are the same person, permanently.
CREATE TABLE IF NOT EXISTS must_link (
  face_a bigint NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
  face_b bigint NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
  PRIMARY KEY (face_a, face_b)
);
`;

const SESSION = 'SET hnsw.ef_search = 1000; SET hnsw.iterative_scan = strict_order;';

async function open() {
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
    pool.on('connect', (c) => c.query(SESSION).catch((e) => console.warn('[faceDb]', e.message)));
    await pool.query(SCHEMA);
    return {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn(async (sql, params) => (await client.query(sql, params)).rows);
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { vector } = await import('@electric-sql/pglite-pgvector');
  const db = await PGlite.create(join(config.dataDir, 'pgfaces'), { extensions: { vector } });
  await db.exec(SCHEMA);
  await db.exec(SESSION);
  return {
    query: async (sql, params) => (await db.query(sql, params)).rows,
    tx: (fn) => db.transaction((t) => fn(async (sql, params) => (await t.query(sql, params)).rows)),
    close: () => db.close(),
  };
}

let ready;
const db = () => (ready ??= open().catch((err) => ((ready = null), Promise.reject(err))));

export const query = async (sql, params) => (await db()).query(sql, params);
export const transaction = async (fn) => (await db()).tx(fn);
export const closeFaceDb = async () => {
  if (ready) await (await ready).close();
  ready = null;
};

export const toVector = (v) => `[${Array.from(v).join(',')}]`;
export const fromVector = (s) => Float32Array.from(JSON.parse(s));
