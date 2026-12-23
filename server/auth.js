import { Router } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { config } from './config.js';
import { q, tx } from './db.js';
import { ipKey } from './limits.js';
import { driveRow, ensureRoot, storageKind } from './storage/index.js';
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
      req.user = q('SELECT * FROM users WHERE id = ? AND NOT blocked').get(s.user_id) || null;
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
  if (!req.user.is_owner) throw forbidden('Only the site owner can do that');
  next();
}

function upsertUser({ sub, email, name, picture }) {
  email = email.toLowerCase();
  const isOwner = email === config.ownerEmail ? 1 : 0;
  return tx(() => {
    const existing = q('SELECT * FROM users WHERE google_sub = ?').get(sub);
    if (existing) {
      if (existing.blocked) throw forbidden('This account has been blocked');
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

/** Only paths on this site. Browsers read a backslash as a slash, so "/\\evil.com" is refused too. */
export const safeReturn = (p) => (typeof p === 'string' && /^\/(?!\/)[^\\\s\x00-\x1f]*$/.test(p) ? p : '/');

// ---------- routes ----------

export const authRouter = Router();
const authLimit = rateLimiter(config.rateLimit.authPer10Min, 10 * 60_000);
authRouter.use('/auth', (req, _res, next) => {
  if (!authLimit(ipKey(req.ip))) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Wait a few minutes.');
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

const saveDrive = (userId, tokenEnc) =>
  q(`INSERT INTO drives (user_id, refresh_token_enc, connected_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT DO UPDATE SET refresh_token_enc = excluded.refresh_token_enc, connected_at = excluded.connected_at, needs_reconnect = 0`).run(userId, tokenEnc);

const settingsError = (res, message) => res.redirect('/settings?error=' + encodeURIComponent(message));

// Connect your own Drive to own trips: drive.file with offline access, separate consent.
authRouter.get('/auth/drive', (req, res) => {
  if (!req.user) return res.redirect('/login?returnTo=/settings');
  const returnTo = req.query.returnTo ? safeReturn(req.query.returnTo) : '/settings?connected=1';
  if (storageKind === 'local') {
    saveDrive(req.user.id, 'local'); // dev mode: a folder on disk stands in for Drive
    return res.redirect(returnTo);
  }
  const state = randomToken(16);
  res.append('Set-Cookie', cookie(STATE_COOKIE, JSON.stringify({ state, mode: 'drive', returnTo, userId: req.user.id }), { maxAge: 600 }));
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
  if (req.query.error) {
    if (saved.mode === 'drive') return settingsError(res, 'Google Drive was not connected');
    return res.redirect('/login?error=' + encodeURIComponent('Sign-in was cancelled'));
  }

  const client = oauth();
  const { tokens } = await client.getToken(String(req.query.code));

  if (saved.mode === 'drive') {
    if (!req.user || req.user.id !== saved.userId) throw forbidden('Sign in again, then connect Google Drive');
    if (!tokens.refresh_token) {
      return settingsError(res, 'Google did not return a refresh token. Remove Tripics from your Google account permissions and try again.');
    }
    if (!String(tokens.scope || '').includes('drive.file')) {
      return settingsError(res, 'Drive permission was not granted. Tick the Google Drive box when Google asks.');
    }
    // A different Google account can't open the folder their trips are in.
    const root = driveRow(req.user.id)?.root_folder_id;
    if (root) {
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${root}?fields=id`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      if (r.status === 404) {
        if (q('SELECT 1 FROM trips WHERE owner_id = ?').get(req.user.id)) return settingsError(res, 'Your trips are in a different Google account. Choose the account you connected before.');
        q('UPDATE drives SET root_folder_id = NULL, backups_folder_id = NULL WHERE user_id = ?').run(req.user.id);
      } else if (!r.ok) return settingsError(res, 'Could not reach Google Drive. Try again.');
    }
    saveDrive(req.user.id, encrypt(tokens.refresh_token));
    await ensureRoot(req.user.id);
    return res.redirect(safeReturn(saved.returnTo));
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
