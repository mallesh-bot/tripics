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
  rateLimit: {
    authPer10Min: num(env.RATE_AUTH_PER_10MIN, 60), // friends on one mobile network can share an address
    apiPerMin: num(env.RATE_API_PER_MIN, 600),
    imagePerMin: num(env.RATE_IMAGE_PER_MIN, 6000), // previews: a fast scroll through a big trip asks for thousands
    ipPerMin: num(env.RATE_IP_PER_MIN, 15000), // several friends can share one address
  },
  // Per person; the site owner has no daily data limit.
  limits: {
    uploadGbPerDay: num(env.UPLOAD_GB_PER_DAY, 25),
    downloadGbPerDay: num(env.DOWNLOAD_GB_PER_DAY, 25),
    trips: num(env.MAX_TRIPS_PER_USER, 50),
    members: num(env.MAX_MEMBERS_PER_TRIP, 200),
    openUploads: num(env.MAX_OPEN_UPLOADS, 100),
    freeDiskGb: num(env.MIN_FREE_DISK_GB, 2),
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
  play: join(config.dataDir, 'play'), // small video copies for instant playback
  tmp: join(config.dataDir, 'tmp'),
  localDrive: join(config.dataDir, 'local-drive'),
};
for (const p of Object.values(paths)) mkdirSync(p, { recursive: true });

// TOKEN_KEY protects everyone's Google Drive connection, so a public site must not start with the default.
if (!config.devMode && (env.TOKEN_KEY || '').length < 32) {
  if (config.secureCookies) throw new Error('Set TOKEN_KEY in .env to a strong random value (see .env.example).');
  console.warn('[config] TOKEN_KEY must be set to a strong random value in production');
}
