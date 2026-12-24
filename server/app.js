import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { ipKey, countDownloads } from './limits.js';
import { accountRouter } from './routes/account.js';
import { authRouter, requireUser, sessionMiddleware } from './auth.js';
import { config } from './config.js';
import { q } from './db.js';
import { adminRouter } from './routes/admin.js';
import { mediaRouter } from './routes/media.js';
import { peopleRouter } from './routes/people.js';
import { canCreateTrips, tripsRouter } from './routes/trips.js';
import { storageConnected, storageKind } from './storage/index.js';
import { HttpError, rateLimiter } from './util.js';

const here = dirname(fileURLToPath(import.meta.url));
const clientDist = join(here, '..', 'client', 'dist');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback, uniquelocal'); // behind Caddy

  // Security headers (NFR-S1, NFR-S7).
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://*.googleusercontent.com",
        "media-src 'self' blob:",
        "worker-src 'self' blob:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self' https://accounts.google.com",
      ].join('; '),
    });
    if (config.secureCookies) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  app.get('/healthz', (req, res) => {
    q('SELECT 1').get();
    res.json({ ok: true });
  });

  // Limits come before any body is read (NFR-S6): per address for everything, then per user (or address) for the API.
  const ipLimit = rateLimiter(config.rateLimit.ipPerMin, 60_000);
  app.use((req, res, next) => {
    if (!ipLimit(ipKey(req.ip))) throw new HttpError(429, 'rate_limited', 'Too many requests, slow down a little');
    next();
  });
  app.use(sessionMiddleware);
  const apiLimit = rateLimiter(config.rateLimit.apiPerMin, 60_000);
  const imageLimit = rateLimiter(config.rateLimit.imagePerMin, 60_000);
  app.use('/api', (req, res, next) => {
    const image = req.user && req.method === 'GET' && /^\/(media|faces)\/\d+\/thumb$/.test(req.path);
    if (!(image ? imageLimit : apiLimit)(req.user ? `u${req.user.id}` : `ip${ipKey(req.ip)}`)) throw new HttpError(429, 'rate_limited', 'Too many requests, slow down a little');
    next();
  });
  app.use(countDownloads);
  app.use(express.json({ limit: '256kb' }));

  // CSRF (NFR-S5): state-changing requests must come from our own origin and, for the
  // JSON API, carry a custom header that cross-site forms cannot set.
  const allowedHosts = new Set([new URL(config.publicUrl).host]);
  app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (!req.path.startsWith('/api') && !req.path.startsWith('/auth')) return next();
    const origin = req.headers.origin || req.headers.referer;
    if (origin) {
      let host;
      try {
        host = new URL(origin).host;
      } catch {}
      if (!host || (!allowedHosts.has(host) && host !== req.headers.host)) throw new HttpError(403, 'csrf', 'Cross-site request blocked');
    }
    const isZipForm = req.method === 'POST' && /^\/api\/trips\/\d+\/download$/.test(req.path);
    if (!isZipForm && req.headers['x-tripics'] !== '1') throw new HttpError(403, 'csrf', 'Missing request header');
    next();
  });

  app.use(authRouter);

  app.get('/api/me', requireUser, (req, res) => {
    const driveConnected = storageConnected(req.user.id);
    res.json({
      user: { id: req.user.id, name: req.user.name, email: req.user.email, avatarUrl: req.user.avatar_url, isOwner: Boolean(req.user.is_owner) },
      canCreateTrips: canCreateTrips(req.user),
      driveConnected,
      driveNeedsReconnect: !driveConnected && Boolean(q('SELECT 1 FROM trips WHERE owner_id = ?').get(req.user.id)),
      storageKind,
      devMode: config.devMode,
      maxFileBytes: config.maxFileBytes,
      chunkBytes: config.chunkBytes,
    });
  });
  // Public: lets the login page know which sign-in to show.
  app.get('/api/config', (req, res) => res.json({ devMode: config.devMode, googleSignIn: Boolean(config.google.clientId) }));

  app.use(tripsRouter);
  app.use(mediaRouter);
  app.use(peopleRouter);
  app.use(accountRouter);
  app.use(adminRouter);

  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'not_found', message: 'No such endpoint' } }));

  // Built React app + SPA fallback.
  if (existsSync(clientDist)) {
    app.use(
      express.static(clientDist, {
        index: false,
        setHeaders: (res, p) => {
          if (/[\\/]assets[\\/]/.test(p)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
          else if (/[\\/]models[\\/]/.test(p)) res.set('Cache-Control', 'public, max-age=2592000');
          else res.set('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get('/{*splat}', (req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(join(clientDist, 'index.html'));
    });
  } else {
    app.get('/', (req, res) => res.type('text').send('Tripics API is running. Build the client (npm run build) or run the Vite dev server (npm run dev:client).'));
  }

  // Errors: { error: { code, message } }
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') err = new HttpError(413, 'too_large', 'Request too large');
    if (err instanceof SyntaxError && err.status === 400) err = new HttpError(400, 'bad_request', 'Malformed JSON');
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500 && !(err instanceof HttpError)) console.error(err);
    if (res.headersSent) return res.destroy();
    const message = status === 500 ? 'Something went wrong' : err.message;
    if (req.path.startsWith('/api') || req.method !== 'GET') {
      return res.status(status).json({ error: { code: err.code || 'server_error', message, ...(err.extra || {}) } });
    }
    if (status === 429) return res.status(429).type('text').send(message); // /login is limited too: a redirect would loop
    res.redirect('/login?error=' + encodeURIComponent(message));
  });

  return app;
}
