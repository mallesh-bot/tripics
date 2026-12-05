import { existsSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

// Load .env if present (Node's built-in loader; never overrides real env vars).
const envFile = resolve(process.env.ENV_FILE || '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const bool = (v, d = false) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const num = (v, d) => (v == null || v === '' ? d : Number(v));

const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

export const config = {
  port: num(env.PORT, 3000),
  publicUrl: (env.PUBLIC_URL || `http://localhost:${num(env.PORT, 3000)}`).replace(/\/$/, ''),
  ownerEmail: (env.OWNER_EMAIL || 'owner@example.com').trim().toLowerCase(),
  google: {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
  },
  // Dev mode: sign in with any email (no Google), files stored on local disk instead of Drive.
  // On by default only when Google credentials are missing. Never enable in production.
  devMode: bool(env.DEV_MODE, !googleConfigured),
  storage: env.STORAGE || (googleConfigured ? 'drive' : 'local'),
  sessionSecret: env.SESSION_SECRET || 'dev-session-secret-change-me',
  // 32-byte key for AES-256-GCM. Any string is accepted and stretched with SHA-256.
  tokenKey: createHash('sha256').update(env.TOKEN_KEY || 'dev-token-key-change-me').digest(),
  maxFileBytes: num(env.MAX_FILE_GB, 10) * 1024 ** 3,
  chunkBytes: 8 * 1024 * 1024,
  dataDir: resolve(env.DATA_DIR || './data'),
  driveRootName: env.DRIVE_ROOT_NAME || 'Tripics',
  backupKeep: num(env.BACKUP_KEEP, 14),
  sessionDays: 30,
  faces: {
    matchThreshold: num(env.FACE_MATCH_THRESHOLD, 0.5),
    neighbours: num(env.FACE_NEIGHBOURS, 3),
    minFacesToShow: num(env.FACE_MIN_TO_SHOW, 2),
    minScore: num(env.FACE_MIN_SCORE, 0.6),
    minBoxPx: num(env.FACE_MIN_BOX_PX, 60),
    detectSize: num(env.FACE_DETECT_SIZE, 1280),
  },
  rateLimit: {
    authPer10Min: num(env.RATE_AUTH_PER_10MIN, 20),
    apiPerMin: num(env.RATE_API_PER_MIN, 600),
  },
};

config.secureCookies = config.publicUrl.startsWith('https://');

// Dev sign-in lets anyone type any email (including the owner's). Never allow it on a public URL.
if (config.devMode && config.secureCookies && !bool(env.ALLOW_DEV_MODE_ON_HTTPS)) {
  throw new Error('DEV_MODE is on but PUBLIC_URL is https. Set GOOGLE_CLIENT_ID/SECRET and DEV_MODE=0 for production.');
}

export const paths = {
  db: join(config.dataDir, 'db'),
  thumbs: join(config.dataDir, 'thumbs'),
  faces: join(config.dataDir, 'faces'),
  tmp: join(config.dataDir, 'tmp'),
  localDrive: join(config.dataDir, 'local-drive'),
};
for (const p of Object.values(paths)) mkdirSync(p, { recursive: true });

if (!config.devMode && (config.sessionSecret.startsWith('dev-') || !env.TOKEN_KEY)) {
  console.warn('[config] SESSION_SECRET and TOKEN_KEY must be set to strong random values in production');
}
