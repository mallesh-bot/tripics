import { Router } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { config } from './config.js';
import { q, tx } from './db.js';
import { ensureRoot } from './storage/index.js';
import { cookie, encrypt, forbidden, HttpError, parseCookies, randomToken, rateLimiter, sha256 } from './util.js';

const SESSION_COOKIE = 'tp_session';
const STATE_COOKIE = 'tp_oauth';
const DAY = 86400_000;

const oauth = () =>
  new OAuth2Client(config.google.clientId, config.google.clientSecret, `${config.publicUrl}/auth/google/callback`);

// ---------- sessions ----------

export function createSession(res, userId) {
  const token = randomToken(32);
  const now = Date.now();
  q('INSERT INTO sessions (id_hash, user_id, expires_at, touched_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    now + config.sessionDays * DAY,
    now,
  );
  res.append('Set-Cookie', cookie(SESSION_COOKIE, token, { maxAge: config.sessionDays * 86400 }));
  return token;
}

/** Attach req.user if the session cookie is valid; 30-day rolling expiry. */
export function sessionMiddleware(req, res, next) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  req.user = null;
  if (token) {
    const h = sha256(token);
    const s = q('SELECT * FROM sessions WHERE id_hash = ?').get(h);
    const now = Date.now();
    if (s && s.expires_at > now) {
      req.user = q('SELECT * FROM users WHERE id = ?').get(s.user_id) || null;
      if (req.user && now - s.touched_at > DAY) {
        q('UPDATE sessions SET expires_at = ?, touched_at = ? WHERE id_hash = ?').run(now + config.sessionDays * DAY, now, h);
        res.append('Set-Cookie', cookie(SESSION_COOKIE, token, { maxAge: config.sessionDays * 86400 }));
      }
    } else if (s) {
      q('DELETE FROM sessions WHERE id_hash = ?').run(h);
    }
  }
  next();
}

export function requireUser(req, _res, next) {
  if (!req.user) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  next();
}
export function requireOwner(req, _res, next) {
  if (!req.user) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  if (!req.user.is_owner) throw forbidden('Only the owner can do that');
  next();
}

function upsertUser({ sub, email, name, picture }) {
  email = email.toLowerCase();
  const isOwner = email === config.ownerEmail ? 1 : 0;
  return tx(() => {
    const existing = q('SELECT * FROM users WHERE google_sub = ?').get(sub);
    if (existing) {
      q('UPDATE users SET email = ?, name = ?, avatar_url = ?, is_owner = ? WHERE id = ?').run(
        email,
        name,
        picture || null,
        isOwner,
        existing.id,
      );
      return existing.id;
    }
    return Number(
      q('INSERT INTO users (google_sub, email, name, avatar_url, is_owner) VALUES (?, ?, ?, ?, ?)').run(
        sub,
        email,
        name,
        picture || null,
        isOwner,
      ).lastInsertRowid,
    );
  });
}

const safeReturn = (p) => (typeof p === 'string' && p.startsWith('/') && !p.startsWith('//') ? p : '/');

// ---------- routes ----------

export const authRouter = Router();
const authLimit = rateLimiter(config.rateLimit.authPer10Min, 10 * 60_000);
authRouter.use('/auth', (req, _res, next) => {
  if (!authLimit(req.ip)) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Wait a few minutes.');
  next();
});

// Member sign-in: openid email profile only. No tokens kept.
authRouter.get('/auth/google', (req, res) => {
  if (!config.google.clientId) return res.redirect(`/login?returnTo=${encodeURIComponent(safeReturn(req.query.returnTo))}`);
  const state = randomToken(16);
  res.append(
    'Set-Cookie',
    cookie(STATE_COOKIE, JSON.stringify({ state, mode: 'login', returnTo: safeReturn(req.query.returnTo) }), { maxAge: 600 }),
  );
  res.redirect(
    oauth().generateAuthUrl({ scope: ['openid', 'email', 'profile'], state, prompt: 'select_account' }),
  );
});

// Owner-only Drive connect: drive.file with offline access, separate consent.
authRouter.get('/auth/drive', (req, res) => {
  if (!req.user) return res.redirect('/login?returnTo=/settings');
  if (!req.user.is_owner) throw forbidden('Only the owner can connect Google Drive');
  if (config.storage !== 'drive') return res.redirect('/settings');
  const state = randomToken(16);
  res.append('Set-Cookie', cookie(STATE_COOKIE, JSON.stringify({ state, mode: 'drive', returnTo: '/settings' }), { maxAge: 600 }));
  res.redirect(
    oauth().generateAuthUrl({
      scope: ['https://www.googleapis.com/auth/drive.file'],
      access_type: 'offline',
      prompt: 'consent',
      login_hint: req.user.email,
      state,
    }),
  );
});

authRouter.get('/auth/google/callback', async (req, res) => {
  let saved;
  try {
    saved = JSON.parse(parseCookies(req.headers.cookie)[STATE_COOKIE] || 'null');
  } catch {}
  res.append('Set-Cookie', cookie(STATE_COOKIE, '', { maxAge: 0 }));
  if (!saved || !req.query.state || saved.state !== req.query.state) {
    return res.redirect('/login?error=' + encodeURIComponent('Sign-in expired, please try again'));
  }
  if (req.query.error) return res.redirect('/login?error=' + encodeURIComponent(String(req.query.error)));

  const client = oauth();
  const { tokens } = await client.getToken(String(req.query.code));

  if (saved.mode === 'drive') {
    if (!req.user?.is_owner) throw forbidden('Only the owner can connect Google Drive');
    if (!tokens.refresh_token) {
      return res.redirect('/settings?error=' + encodeURIComponent('Google did not return a refresh token. Remove Tripics from your Google account permissions and try again.'));
    }
    if (!String(tokens.scope || '').includes('drive.file')) {
      return res.redirect('/settings?error=' + encodeURIComponent('Drive permission was not granted'));
    }
    q(`INSERT INTO owner_credentials (id, refresh_token_enc, connected_at, needs_reconnect)
       VALUES (1, ?, datetime('now'), 0)
       ON CONFLICT(id) DO UPDATE SET refresh_token_enc = excluded.refresh_token_enc,
         connected_at = excluded.connected_at, needs_reconnect = 0`).run(encrypt(tokens.refresh_token));
    await ensureRoot();
    return res.redirect('/settings?connected=1');
  }

  const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.google.clientId });
  const p = ticket.getPayload();
  if (!p.email_verified) return res.redirect('/login?error=' + encodeURIComponent('Your Google email is not verified'));
  const userId = upsertUser({ sub: p.sub, email: p.email, name: p.name || p.email, picture: p.picture });
  createSession(res, userId);
  res.redirect(safeReturn(saved.returnTo));
});

// Dev-mode sign-in: any email, no Google. Disabled unless DEV_MODE.
authRouter.post('/auth/dev', (req, res) => {
  if (!config.devMode) throw forbidden('Dev sign-in is disabled');
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim() || email.split('@')[0];
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(400, 'bad_request', 'Enter a valid email');
  const userId = upsertUser({ sub: 'dev:' + email, email, name, picture: null });
  createSession(res, userId);
  res.json({ ok: true });
});

authRouter.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) q('DELETE FROM sessions WHERE id_hash = ?').run(sha256(token));
  res.append('Set-Cookie', cookie(SESSION_COOKIE, '', { maxAge: 0 }));
  res.json({ ok: true });
});

authRouter.post('/api/auth/revoke-all', requireOwner, (req, res) => {
  q('DELETE FROM sessions').run();
  res.append('Set-Cookie', cookie(SESSION_COOKIE, '', { maxAge: 0 }));
  res.json({ ok: true });
});
