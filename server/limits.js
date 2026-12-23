// Fair use: keeps one person, or a flood of requests, from using up the server for everyone.
import { config } from './config.js';
import { q } from './db.js';
import { HttpError, rateLimiter } from './util.js';

const GB = 1024 ** 3;
const today = () => new Date().toISOString().slice(0, 10);

/** One address can hold a whole IPv6 /64, so those count as one caller. */
export const ipKey = (ip = '') => (ip.includes(':') && !ip.startsWith('::ffff:') ? ip.split(':').slice(0, 4).join(':') : ip);

/** Route guard: at most `limit` calls per signed-in user in the window. */
export function perUser(limit, windowMs, message = 'Too many requests, slow down a little') {
  const ok = rateLimiter(limit, windowMs);
  return (req, _res, next) => {
    if (!ok(req.user.id)) throw new HttpError(429, 'rate_limited', message);
    next();
  };
}

/** Route guard: at most `each` running at once per user, and `total` for the whole server. */
export function atOnce(each, total = Infinity) {
  const running = new Map();
  let all = 0;
  return (req, res, next) => {
    const id = req.user.id;
    const n = running.get(id) || 0;
    if (n >= each) throw new HttpError(429, 'busy', 'Too many of these at once. Wait for one to finish.');
    if (all >= total) throw new HttpError(503, 'busy', 'The server is busy. Try again in a moment.');
    running.set(id, n + 1);
    all++;
    res.once('close', () => {
      all--;
      const left = running.get(id) - 1;
      if (left) running.set(id, left);
      else running.delete(id);
    });
    next();
  };
}

// ---------- data per day ----------

export function addUsage(userId, up, down) {
  q(`INSERT INTO usage (user_id, day, up, down) VALUES (?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET up = up + excluded.up, down = down + excluded.down`).run(userId, today(), up, down);
}

/** Throws when `bytes` more would pass today's limit. direction: 'up' or 'down'. */
export function checkUsage(user, direction, bytes = 0) {
  if (user.is_owner) return;
  const limit = (direction === 'up' ? config.limits.uploadGbPerDay : config.limits.downloadGbPerDay) * GB;
  const used = q('SELECT up, down FROM usage WHERE user_id = ? AND day = ?').get(user.id, today())?.[direction] || 0;
  if (used + bytes <= limit && used < limit) return;
  const what = direction === 'up' ? 'upload' : 'download';
  // 403, not 429: the uploader retries a 429, and this won't clear until tomorrow.
  throw new HttpError(403, 'daily_limit', `This goes over the ${what} limit of ${limit / GB} GB a day. Try fewer files, or continue tomorrow.`);
}

/** Counts every byte sent to a signed-in user. */
export function countDownloads(req, res, next) {
  const { socket, user } = req;
  if (user) {
    const before = socket.bytesWritten;
    res.once('close', () => {
      const sent = socket.bytesWritten - before;
      if (sent > 0 && q('SELECT 1 FROM users WHERE id = ?').get(user.id)) addUsage(user.id, 0, sent);
    });
  }
  next();
}

/** A queue that takes turns between people, so one huge upload can't hold up everyone else. */
export function fairQueue() {
  const jobs = [];
  const served = new Map(); // who -> when they last had a turn
  let turn = 0;
  const last = (job) => served.get(job.who) || 0;
  return {
    push: (job) => jobs.push(job),
    get length() {
      return jobs.length;
    },
    take(allowed = () => true) {
      let best = -1;
      for (let i = 0; i < jobs.length; i++) if (allowed(jobs[i]) && (best < 0 || last(jobs[i]) < last(jobs[best]))) best = i;
      if (best < 0) return undefined;
      const [job] = jobs.splice(best, 1);
      served.set(job.who, ++turn);
      return job;
    },
  };
}
