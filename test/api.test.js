// End-to-end API tests in dev mode (local storage, email sign-in).
// Covers roles (admin / editor / viewer / non-member), uploads, faces, downloads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'tripics-test-'));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  DEV_MODE: '1',
  STORAGE: 'local',
  OWNER_EMAIL: 'owner@test.dev',
  PUBLIC_URL: 'http://localhost',
  GOOGLE_CLIENT_ID: '',
  RATE_API_PER_MIN: '100000',
  RATE_AUTH_PER_10MIN: '100000',
  RATE_IP_PER_MIN: '100000',
  UPLOAD_GB_PER_DAY: '1',
  DOWNLOAD_GB_PER_DAY: '1',
  ENV_FILE: join(dataDir, 'none.env'),
  MODELS_DIR: join(dataDir, 'no-models'), // faces are injected below; faces.test.js covers the models
  DATABASE_URL: '',
});

const { createApp } = await import('../server/app.js');
const sharp = (await import('sharp')).default;
const { addFaces } = await import('../server/faces.js');
const { closeFaceDb } = await import('../server/faceDb.js');
const { q } = await import('../server/db.js');
const { addUsage, fairQueue, ipKey } = await import('../server/limits.js');
const { dateFromName, rateLimiter } = await import('../server/util.js');
const { safeReturn } = await import('../server/auth.js');
const { config } = await import('../server/config.js');
const { existsSync, readdirSync } = await import('node:fs');

let server;
let base;
before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.close();
  await closeFaceDb();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

class Client {
  constructor() {
    this.cookie = '';
  }
  async req(method, path, body, headers = {}) {
    const h = { 'x-tripics': '1', ...headers };
    if (this.cookie) h.cookie = this.cookie;
    let payload = body;
    if (body && !(body instanceof Uint8Array) && typeof body !== 'string') {
      h['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + path, { method, headers: h, body: payload, redirect: 'manual' });
    const sc = res.headers.getSetCookie?.() || [];
    for (const c of sc) if (c.startsWith('tp_session=')) this.cookie = c.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
  get = (p, h) => this.req('GET', p, undefined, h);
  post = (p, b, h) => this.req('POST', p, b ?? {}, h);
  patch = (p, b) => this.req('PATCH', p, b);
  del = (p, b) => this.req('DELETE', p, b);
  async login(email, name) {
    const r = await this.post('/auth/dev', { email, name });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return this;
  }
}

const owner = new Client();
const editor = new Client();
const viewer = new Client();
const outsider = new Client();
let tripId;
let ids = {};

async function makeJpeg(seed, w = 640, h = 480, noisy = false) {
  const create = { width: w, height: h, channels: 3, background: { r: seed * 40 % 255, g: 120, b: 200 } };
  if (noisy) create.noise = { type: 'gaussian', mean: 128, sigma: 40 };
  return sharp({ create })
    .composite([{ input: Buffer.from(`<svg width="${w}" height="${h}"><text x="20" y="200" font-size="80">Pic ${seed}</text></svg>`) }])
    .jpeg()
    .withMetadata({ exif: { IFD0: { Make: 'TestCam', Model: 'X' + seed } } })
    .toBuffer();
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function upload(client, buf, name, mime = 'image/jpeg', trip = tripId) {
  const start = await client.post(`/api/trips/${trip}/uploads`, {
    name,
    size: buf.length,
    mime,
    sha256: sha(buf),
    lastModified: Date.UTC(2026, 10, 2, 10, 0, 0),
    tzOffset: -330,
  });
  if (start.status !== 201 && start.status !== 200) return start;
  const { uploadId, chunkSize } = start.data;
  let offset = 0;
  let last;
  while (offset < buf.length) {
    const end = Math.min(offset + chunkSize, buf.length);
    last = await client.req('PUT', `/api/uploads/${uploadId}`, buf.subarray(offset, end), {
      'content-range': `bytes ${offset}-${end - 1}/${buf.length}`,
      'content-type': 'application/octet-stream',
    });
    assert.equal(last.status, 200, JSON.stringify(last.data));
    offset = last.data.bytesConfirmed;
  }
  return { status: 201, data: { ...start.data, ...last.data } };
}

async function waitReady(client, mediaId) {
  for (let i = 0; i < 100; i++) {
    const r = await client.get(`/api/media/${mediaId}`);
    if (r.data.status === 'ready' || r.data.status === 'failed') return r.data;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('timeout waiting for processing');
}

// Deterministic unit 512-d vector per seed; a little noise keeps "same person" close.
function embedding(seed, noise = 0) {
  let x = seed * 9973;
  const v = Array.from({ length: 512 }, (_, i) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648 - 0.5 + (noise ? Math.sin(i * noise) * 0.08 : 0);
  });
  const len = Math.hypot(...v);
  return v.map((n) => n / len);
}
const face = (x, seed, noise) => ({ bbox: [x, 0.1, 0.2, 0.25], quality: 0.9, embedding: embedding(seed, noise) });
const index = (mediaId, faces) => addFaces(q('SELECT id, trip_id FROM media WHERE id = ?').get(mediaId), faces);

describe('accounts and trips', () => {
  test('sign in, /api/me, owner flag', async () => {
    await owner.login('owner@test.dev', 'Owner');
    await editor.login('eddie@test.dev', 'Eddie Editor');
    await viewer.login('vera@test.dev', 'Vera Viewer');
    await outsider.login('olly@test.dev', 'Olly Outsider');
    const me = await owner.get('/api/me');
    assert.equal(me.data.user.isOwner, true);
    assert.equal((await editor.get('/api/me')).data.user.isOwner, false);
    assert.equal((await new Client().get('/api/me')).status, 401);
  });

  test('CSRF: state-changing request without header is rejected', async () => {
    const r = await fetch(base + '/api/trips', { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: '{"name":"x"}' });
    assert.equal(r.status, 403);
    const r2 = await fetch(base + '/api/trips', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json', 'x-tripics': '1', origin: 'https://evil.example' },
      body: '{"name":"x"}',
    });
    assert.equal(r2.status, 403);
  });

  test('a trip needs its own creator\'s Drive', async () => {
    const no = await editor.post('/api/trips', { name: 'Nope' });
    assert.equal(no.status, 409);
    assert.equal(no.data.error.code, 'drive_disconnected');
    assert.equal((await owner.get('/auth/drive?returnTo=/?new=1')).headers.get('location'), '/?new=1');
    assert.equal((await editor.get('/api/me')).data.driveConnected, false); // one person's Drive is not everyone's
    assert.equal((await owner.post('/api/trips', { name: '' })).status, 400);
    const r = await owner.post('/api/trips', { name: 'Goa 2026', startDate: '2026-11-01', endDate: '2026-11-05' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    tripId = r.data.trip.id;
    assert.equal(r.data.trip.role, 'admin');
  });

  test('ADM-2: anyone can create trips, unless the site owner turns it off', async () => {
    await outsider.get('/auth/drive');
    const r = await outsider.post('/api/trips', { name: 'Olly trip' });
    assert.equal(r.status, 201);
    ids.ollyTrip = r.data.trip.id;
    assert.equal((await owner.patch('/api/admin/settings', { tripCreation: 'owner' })).status, 200);
    assert.equal((await outsider.post('/api/trips', { name: 'Again' })).status, 403);
    await owner.patch('/api/admin/settings', { tripCreation: 'anyone' });
    // Private from everyone, the site owner included.
    assert.equal((await owner.get('/api/trips')).data.trips.length, 1);
    assert.equal((await owner.get(`/api/trips/${ids.ollyTrip}`)).status, 404);
    assert.equal((await owner.del(`/api/trips/${ids.ollyTrip}`, { confirm: 'Olly trip' })).status, 404);
  });
});

describe('invites and roles', () => {
  let editorLink;
  test('admin creates invite links; others cannot', async () => {
    const r = await owner.post(`/api/trips/${tripId}/invites`, { role: 'editor', expiresInDays: 7, maxUses: 10 });
    assert.equal(r.status, 201);
    editorLink = r.data.token;
    assert.equal(editorLink.length, 22); // 128-bit base64url
    const v = await owner.post(`/api/trips/${tripId}/invites`, { role: 'viewer' });
    ids.viewerToken = v.data.token;
    assert.equal((await outsider.post(`/api/trips/${tripId}/invites`, { role: 'editor' })).status, 404);
  });

  test('join via link', async () => {
    const p = await editor.get(`/api/invites/${editorLink}`);
    assert.equal(p.status, 200);
    assert.equal(p.data.trip.name, 'Goa 2026');
    assert.equal(p.data.role, 'editor');
    assert.equal((await editor.post(`/api/invites/${editorLink}/accept`)).data.status, 'active');
    assert.equal((await viewer.post(`/api/invites/${ids.viewerToken}/accept`)).data.status, 'active');
    assert.equal((await outsider.get('/api/invites/not-a-real-token')).status, 404);
  });

  test('an email invite joins on sign-in, once, and not after being removed', async () => {
    const invite = () => owner.post(`/api/trips/${tripId}/invites`, { role: 'viewer', email: 'Mailed@test.dev' });
    const trips = async (c) => (await c.get('/api/trips')).data.trips.map((t) => t.id);
    await invite();
    await invite(); // a spare one must not bring a removed friend back
    const mailed = await new Client().login('mailed@test.dev', 'Mailed');
    assert.ok((await trips(mailed)).includes(tripId));
    assert.ok(!(await trips(outsider)).includes(tripId));
    const { id } = (await mailed.get('/api/me')).data.user;
    assert.equal((await owner.del(`/api/trips/${tripId}/members/${id}`)).status, 200);
    assert.ok(!(await trips(mailed)).includes(tripId));
    const revoked = (await invite()).data.invite.id;
    await owner.del(`/api/trips/${tripId}/invites/${revoked}`);
    assert.ok(!(await trips(mailed)).includes(tripId));
  });

  test('email invite only works for that account', async () => {
    const r = await owner.post(`/api/trips/${tripId}/invites`, { role: 'viewer', email: 'someone@test.dev' });
    assert.equal((await outsider.get(`/api/invites/${r.data.token}`)).status, 403);
  });

  test('reset link invalidates old one', async () => {
    const r = await owner.post(`/api/trips/${tripId}/invites/reset`, { role: 'editor' });
    assert.equal(r.status, 201);
    assert.equal((await outsider.get(`/api/invites/${editorLink}`)).status, 404);
    ids.freshToken = r.data.token;
  });

  test('max uses enforced', async () => {
    const r = await owner.post(`/api/trips/${tripId}/invites`, { role: 'viewer', maxUses: 1 });
    const tmp = await new Client().login('tmp1@test.dev', 'Tmp');
    assert.equal((await tmp.post(`/api/invites/${r.data.token}/accept`)).status, 200);
    assert.equal((await outsider.get(`/api/invites/${r.data.token}`)).status, 410);
  });

  test('non-members get 404 on trip routes', async () => {
    for (const p of [`/api/trips/${tripId}`, `/api/trips/${tripId}/media`, `/api/trips/${tripId}/people`, `/api/trips/${tripId}/members`]) {
      assert.equal((await outsider.get(p)).status, 404, p);
    }
  });

  test('members list visible to all roles; role changes admin-only', async () => {
    for (const c of [owner, editor, viewer]) assert.equal((await c.get(`/api/trips/${tripId}/members`)).status, 200);
    const members = (await owner.get(`/api/trips/${tripId}/members`)).data.members;
    ids.viewerUserId = members.find((m) => m.name === 'Vera Viewer').id;
    ids.editorUserId = members.find((m) => m.name === 'Eddie Editor').id;
    ids.ownerUserId = members.find((m) => m.isOwner).id;
    assert.equal((await editor.patch(`/api/trips/${tripId}/members/${ids.viewerUserId}`, { role: 'editor' })).status, 403);
    assert.equal((await viewer.patch(`/api/trips/${tripId}/members/${ids.viewerUserId}`, { role: 'admin' })).status, 403);
    assert.equal((await owner.patch(`/api/trips/${tripId}/members/${ids.viewerUserId}`, { role: 'viewer' })).status, 200);
  });

  test('MEM-5: the trip owner cannot be demoted or removed', async () => {
    const r = await owner.patch(`/api/trips/${tripId}/members/${ids.ownerUserId}`, { role: 'editor' });
    assert.equal(r.status, 409);
    assert.equal((await owner.del(`/api/trips/${tripId}/members/${ids.ownerUserId}`)).status, 409);
  });

  test('trip edit admin-only', async () => {
    assert.equal((await editor.patch(`/api/trips/${tripId}`, { name: 'Hacked' })).status, 403);
    assert.equal((await viewer.patch(`/api/trips/${tripId}`, { name: 'Hacked' })).status, 403);
    assert.equal((await owner.patch(`/api/trips/${tripId}`, { description: 'Beach week' })).status, 200);
  });
});

describe('uploads, gallery, downloads', () => {
  let photo1;
  let photo2;
  test('editor uploads a photo; viewer cannot', async () => {
    photo1 = await makeJpeg(1);
    const v = await viewer.post(`/api/trips/${tripId}/uploads`, { name: 'a.jpg', size: photo1.length, mime: 'image/jpeg', sha256: sha(photo1) });
    assert.equal(v.status, 403);
    const r = await upload(editor, photo1, 'beach.jpg');
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.done, true);
    ids.m1 = r.data.mediaId;
    const m = await waitReady(editor, ids.m1);
    assert.equal(m.status, 'ready', m.error);
    assert.equal(m.camera, 'TestCam X1');
    assert.equal(m.hasThumb, true);
  });

  test('duplicates are skipped (409)', async () => {
    const r = await owner.post(`/api/trips/${tripId}/uploads`, { name: 'copy.jpg', size: photo1.length, mime: 'image/jpeg', sha256: sha(photo1) });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, 'duplicate');
  });

  test('a duplicate can be uploaded again when asked, and still counts as one later', async () => {
    const body = { name: 'copy.jpg', size: photo1.length, mime: 'image/jpeg', sha256: sha(photo1) };
    const s = await owner.post(`/api/trips/${tripId}/uploads`, { ...body, again: true });
    assert.equal(s.status, 201);
    const resumed = await owner.post(`/api/trips/${tripId}/uploads`, { ...body, again: true });
    assert.equal(resumed.data.mediaId, s.data.mediaId); // a reload resumes the copy instead of starting another
    await owner.req('PUT', `/api/uploads/${s.data.uploadId}`, photo1, { 'content-range': `bytes 0-${photo1.length - 1}/${photo1.length}` });
    const m = await waitReady(owner, s.data.mediaId);
    assert.equal(m.status, 'ready');
    assert.equal(m.sha256, sha(photo1));
    assert.equal((await owner.post(`/api/trips/${tripId}/uploads`, body)).status, 409);
    assert.equal((await owner.del(`/api/media/${s.data.mediaId}`)).status, 200);
  });

  test('bytes are sniffed: a text file named .jpg is rejected', async () => {
    const fake = Buffer.from('hello this is not an image at all');
    const s = await editor.post(`/api/trips/${tripId}/uploads`, { name: 'evil.jpg', size: fake.length, mime: 'image/jpeg', sha256: sha(fake) });
    assert.equal(s.status, 201);
    const r = await editor.req('PUT', `/api/uploads/${s.data.uploadId}`, fake, { 'content-range': `bytes 0-${fake.length - 1}/${fake.length}` });
    assert.equal(r.status, 415);
  });

  test('a declared SHA-256 that does not match the bytes fails verification', async () => {
    const buf = await makeJpeg(9);
    const s = await editor.post(`/api/trips/${tripId}/uploads`, { name: 'bad.jpg', size: buf.length, mime: 'image/jpeg', sha256: 'a'.repeat(64) });
    const r = await editor.req('PUT', `/api/uploads/${s.data.uploadId}`, buf, { 'content-range': `bytes 0-${buf.length - 1}/${buf.length}` });
    assert.equal(r.status, 200);
    const m = await waitReady(editor, s.data.mediaId);
    assert.equal(m.status, 'failed');
    assert.match(m.error, /SHA-256/);
  });

  test('resumable: wrong offset gets 409 with confirmed bytes, then resume works', async () => {
    photo2 = await makeJpeg(2, 1600, 1200, true);
    assert.ok(photo2.length > 600 * 1024, 'test photo should span several 256 KB blocks');
    const s = await editor.post(`/api/trips/${tripId}/uploads`, { name: 'sunset.jpg', size: photo2.length, mime: 'image/jpeg', sha256: sha(photo2) });
    const half = 256 * 1024;
    {
      const r1 = await editor.req('PUT', `/api/uploads/${s.data.uploadId}`, photo2.subarray(0, half), { 'content-range': `bytes 0-${half - 1}/${photo2.length}` });
      assert.equal(r1.data.bytesConfirmed, half);
    }
    const bad = await editor.req('PUT', `/api/uploads/${s.data.uploadId}`, photo2.subarray(0, half), { 'content-range': `bytes ${half * 2}-${half * 3 - 1}/${photo2.length}` });
    assert.equal(bad.status, 409);
    assert.equal(bad.data.error.bytesConfirmed, half);
    // "Page reload": start again with the same file returns the same upload, resumed.
    const again = await editor.post(`/api/trips/${tripId}/uploads`, { name: 'sunset.jpg', size: photo2.length, mime: 'image/jpeg', sha256: sha(photo2) });
    assert.equal(again.data.uploadId, s.data.uploadId);
    assert.equal(again.data.bytesConfirmed, half);
    const r2 = await editor.req('PUT', `/api/uploads/${s.data.uploadId}`, photo2.subarray(half), { 'content-range': `bytes ${half}-${photo2.length - 1}/${photo2.length}` });
    assert.equal(r2.data.done, true);
    ids.m2 = s.data.mediaId;
    assert.equal((await waitReady(editor, ids.m2)).status, 'ready');
  });

  test('timeline lists items for every role, with filters', async () => {
    for (const c of [owner, editor, viewer]) {
      const r = await c.get(`/api/trips/${tripId}/media`);
      assert.equal(r.status, 200);
      assert.equal(r.data.items.length, 2);
    }
    const f = await viewer.get(`/api/trips/${tripId}/media?uploader=${ids.ownerUserId}`);
    assert.equal(f.data.items.length, 0);
    const d = await viewer.get(`/api/trips/${tripId}/days`);
    assert.equal(d.data.total, 2);
    const byShape = async (kind) => (await viewer.get(`/api/trips/${tripId}/media?kind=${kind}`)).data.items.map((i) => i.id);
    q('UPDATE media SET width = 30, height = 40 WHERE id = ?').run(ids.m1);
    assert.deepEqual(await byShape('photo-vertical'), [ids.m1]);
    assert.deepEqual(await byShape('photo-horizontal'), [ids.m2]);
    assert.deepEqual(await byShape('video-vertical'), []);
    assert.equal((await byShape('photo')).length, 2);
    const p = await viewer.get(`/api/trips/${tripId}/media?limit=1`);
    assert.ok(p.data.nextCursor);
    const p2 = await viewer.get(`/api/trips/${tripId}/media?limit=1&cursor=${p.data.nextCursor}`);
    assert.equal(p2.data.items.length, 1);
    assert.notEqual(p2.data.items[0].id, p.data.items[0].id);
  });

  test('likes are private to each person, and viewers can like', async () => {
    const liked = async (c, path = 'media') => (await c.get(`/api/trips/${tripId}/${path}?liked=1`)).data;
    for (let i = 0; i < 2; i++) assert.equal((await viewer.post(`/api/media/${ids.m1}/like`)).status, 200);
    assert.deepEqual((await liked(viewer)).items.map((i) => [i.id, i.liked]), [[ids.m1, true]]);
    assert.equal((await liked(viewer, 'days')).total, 1);
    assert.equal((await liked(editor)).items.length, 0);
    assert.ok((await editor.get(`/api/trips/${tripId}/media`)).data.items.every((i) => i.liked === false));
    const day = (await liked(viewer)).items[0].day;
    assert.equal((await editor.get(`/api/trips/${tripId}/download?day=${day}&liked=1`)).status, 404, 'a day download follows the filters');
    const stranger = new Client();
    await stranger.login('likes-stranger@test.dev', 'Stranger');
    assert.equal((await stranger.post(`/api/media/${ids.m1}/like`)).status, 404);
    assert.equal((await viewer.del(`/api/media/${ids.m1}/like`)).status, 200);
    assert.equal((await liked(viewer)).items.length, 0);
  });

  test('thumbnails and originals: exact bytes, Range support', async () => {
    const t = await viewer.get(`/api/media/${ids.m1}/thumb?size=400`);
    assert.equal(t.status, 200);
    assert.equal(t.headers.get('content-type'), 'image/webp');
    const o = await viewer.get(`/api/media/${ids.m1}/original?download=1`);
    assert.equal(o.status, 200);
    assert.equal(sha(o.data), sha(photo1));
    assert.match(o.headers.get('content-disposition'), /attachment; filename="beach.jpg"/);
    const r = await viewer.get(`/api/media/${ids.m1}/original`, { range: 'bytes=10-19' });
    assert.equal(r.status, 206);
    assert.equal(r.data.length, 10);
    assert.deepEqual(r.data, photo1.subarray(10, 20));
    assert.equal((await outsider.get(`/api/media/${ids.m1}/original`)).status, 404);
  });

  test('zip download of whole trip streams both originals', async () => {
    const z = await viewer.get(`/api/trips/${tripId}/download?all=1`);
    assert.equal(z.status, 200);
    assert.equal(z.headers.get('content-type'), 'application/zip');
    assert.equal(z.data.subarray(0, 2).toString(), 'PK');
    assert.ok(z.data.indexOf(photo1.subarray(0, 64)) > 0);
  });
});

describe('video playback', () => {
  test('members play a small copy with seeking; outsiders cannot', async (t) => {
    const file = join(dataDir, 'clip.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', file]);
    if (made.status !== 0) return t.skip('ffmpeg not available');
    const up = await upload(editor, readFileSync(file), 'clip.mp4', 'video/mp4');
    await waitReady(editor, up.data.mediaId);
    let r;
    for (let i = 0; i < 100; i++) {
      r = await viewer.get(`/api/media/${up.data.mediaId}/play`, { range: 'bytes=0-99' });
      if (r.status === 206) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-type'), 'video/mp4');
    assert.equal(r.data.length, 100);
    assert.equal((await outsider.get(`/api/media/${up.data.mediaId}/play`)).status, 404);
    assert.equal((await editor.del(`/api/media/${up.data.mediaId}`)).status, 200);
  });
});

describe('faces and people', () => {
  test('a person needs two photos; later faces join by centroid', async () => {
    await index(ids.m1, [face(0.1, 1), face(0.5, 2)]);
    await index(ids.m2, [face(0.3, 1, 3)]);
    assert.equal((await viewer.get(`/api/trips/${tripId}/people`)).data.people.length, 0);
    assert.equal((await owner.post(`/api/trips/${tripId}/recluster`)).status, 200);
    const people = (await viewer.get(`/api/trips/${tripId}/people`)).data.people;
    assert.equal(people.length, 1, 'the face seen in one photo stays unassigned');
    assert.equal(people[0].count, 2);
    ids.p1 = people[0].id;
    const extra = await upload(editor, await makeJpeg(11), 'extra.jpg');
    await waitReady(editor, extra.data.mediaId);
    await index(extra.data.mediaId, [face(0.2, 1, 5)]);
    const byPerson = await viewer.get(`/api/trips/${tripId}/media?person=${ids.p1}`);
    assert.equal(byPerson.data.items.length, 3);
    // A weak face (mirror, tiny, soft) never starts a person, even when it shows up in two photos.
    const weak = [await upload(editor, await makeJpeg(12), 'w1.jpg'), await upload(editor, await makeJpeg(13), 'w2.jpg')];
    for (const [i, w] of weak.entries()) {
      await waitReady(editor, w.data.mediaId);
      await index(w.data.mediaId, [{ ...face(0.4, 7, i), anchor: false }]);
    }
    await owner.post(`/api/trips/${tripId}/recluster`);
    assert.equal((await viewer.get(`/api/trips/${tripId}/people`)).data.people.length, 1);
    for (const w of weak) assert.equal((await editor.del(`/api/media/${w.data.mediaId}`)).status, 200);
    assert.equal((await editor.del(`/api/media/${extra.data.mediaId}`)).status, 200);
    assert.equal((await viewer.get(`/api/people/${ids.p1}`)).data.count, 2);
  });

  test('album openings take turns across members', async () => {
    const a = await viewer.post(`/api/trips/${tripId}/open`);
    const b = await editor.post(`/api/trips/${tripId}/open`);
    assert.equal(b.data.turn, a.data.turn + 1);
    assert.ok(Array.isArray(a.data.people));
    assert.equal((await outsider.post(`/api/trips/${tripId}/open`)).status, 404);
  });

  test('rename is editor+; viewers cannot', async () => {
    assert.equal((await viewer.patch(`/api/people/${ids.p1}`, { name: 'Rahul' })).status, 403);
    assert.equal((await editor.patch(`/api/people/${ids.p1}`, { name: 'Rahul' })).status, 200);
    assert.equal((await viewer.get(`/api/people/${ids.p1}`)).data.name, 'Rahul');
  });

  test('anyone in the trip can pick a person\'s photo, but only from that person', async () => {
    const own = (await viewer.get(`/api/people/${ids.p1}`)).data.faces.at(-1).id;
    const other = (await editor.get(`/api/media/${ids.m1}`)).data.faces.find((f) => !f.personId).id;
    assert.equal((await viewer.patch(`/api/people/${ids.p1}`, { coverFaceId: own })).status, 200);
    assert.equal((await viewer.get(`/api/people/${ids.p1}`)).data.coverFaceId, own);
    assert.equal((await viewer.patch(`/api/people/${ids.p1}`, { coverFaceId: other })).status, 400);
    assert.equal((await viewer.patch(`/api/people/${ids.p1}`, { coverFaceId: own, name: 'X' })).status, 403);
    assert.equal((await outsider.patch(`/api/people/${ids.p1}`, { coverFaceId: own })).status, 404);
  });

  test('scrolling through many previews does not use up the request limit', async () => {
    const old = { ...config.rateLimit };
    Object.assign(config.rateLimit, { apiPerMin: 5, imagePerMin: 12 });
    const app = createApp().listen(0);
    Object.assign(config.rateLimit, old);
    await new Promise((r) => app.once('listening', r));
    const get = async (p) => {
      const res = await fetch(`http://127.0.0.1:${app.address().port}${p}`, { headers: { cookie: viewer.cookie } });
      await res.arrayBuffer();
      return res.status;
    };
    for (let i = 0; i < 12; i++) assert.equal(await get(`/api/media/${ids.m1}/thumb`), 200);
    assert.equal(await get(`/api/media/${ids.m1}/thumb`), 429, 'previews have their own, higher limit');
    for (let i = 0; i < 5; i++) assert.equal(await get('/api/trips'), 200);
    assert.equal(await get('/api/trips'), 429);
    app.closeAllConnections();
    app.close();
  });

  test('claim "This is me" and download photos of me', async () => {
    assert.equal((await viewer.post(`/api/trips/${tripId}/people/${ids.p1}/claim`)).status, 200);
    assert.equal((await editor.post(`/api/trips/${tripId}/people/${ids.p1}/claim`)).status, 409);
    const z = await viewer.get(`/api/trips/${tripId}/download?me=1`);
    assert.equal(z.status, 200);
    assert.equal(z.data.subarray(0, 2).toString(), 'PK');
  });

  test('split a face to a new person, merge it back, mark not-a-face', async () => {
    const faceId = (await editor.get(`/api/media/${ids.m1}`)).data.faces.find((f) => !f.personId).id;
    const mv = await editor.patch(`/api/faces/${faceId}`, { newPerson: true });
    assert.equal(mv.status, 200, JSON.stringify(mv.data));
    const newPid = mv.data.personId;
    assert.equal((await viewer.patch(`/api/faces/${faceId}`, { notFace: true })).status, 403);
    assert.equal((await editor.post(`/api/people/${newPid}/merge`, { intoId: ids.p1 })).status, 200);
    assert.equal((await editor.get(`/api/people/${newPid}`)).status, 404);
    const rahul = (await editor.get(`/api/people/${ids.p1}`)).data;
    assert.equal(rahul.faces.length, 3);
    assert.ok(rahul.faces.every((f) => f.manual));
    assert.equal((await editor.patch(`/api/faces/${faceId}`, { notFace: true })).status, 200);
    assert.equal((await editor.get(`/api/people/${ids.p1}`)).data.faces.length, 2);
  });

  test('recluster is admin-only and leaves named people alone', async () => {
    assert.equal((await editor.post(`/api/trips/${tripId}/recluster`)).status, 403);
    const r = await owner.post(`/api/trips/${tripId}/recluster`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await editor.get(`/api/people/${ids.p1}`)).data.name, 'Rahul');
  });

  test('admins remove people from the People tab; the photos stay and they do not come back', async () => {
    const before = (await editor.get(`/api/people/${ids.p1}`)).data.faces.length;
    const a = await upload(editor, await makeJpeg(14), 's1.jpg');
    const b = await upload(editor, await makeJpeg(15), 's2.jpg');
    for (const [i, u] of [a, b].entries()) {
      await waitReady(editor, u.data.mediaId);
      await index(u.data.mediaId, [face(0.6, 9, i)]);
    }
    await owner.post(`/api/trips/${tripId}/recluster`);
    const list = async () => (await owner.get(`/api/trips/${tripId}/people`)).data.people.map((p) => p.id);
    const stranger = (await list()).find((id) => id !== ids.p1);
    assert.ok(stranger);
    const path = `/api/trips/${tripId}/people/delete`;
    assert.equal((await editor.post(path, { ids: [stranger] })).status, 403);
    assert.equal((await outsider.post(path, { ids: [stranger] })).status, 404);
    assert.equal((await owner.post(path, { ids: [stranger, 999999, 'x'] })).data.deleted, 1);
    await owner.post(`/api/trips/${tripId}/recluster`);
    assert.deepEqual(await list(), [ids.p1]);
    assert.equal((await owner.get(`/api/people/${ids.p1}`)).data.faces.length, before, 'other people are untouched');
    for (const u of [a, b]) {
      assert.equal((await owner.get(`/api/media/${u.data.mediaId}`)).status, 200);
      assert.equal((await editor.del(`/api/media/${u.data.mediaId}`)).status, 200);
    }
  });

  test('FACE-6 opt-out deletes the claimed person and descriptors', async () => {
    const r = await viewer.patch(`/api/trips/${tripId}/me`, { faceOptOut: true });
    assert.equal(r.status, 200);
    assert.equal(r.data.facesRemoved, 2);
    assert.equal((await viewer.get(`/api/people/${ids.p1}`)).status, 404);
    assert.equal((await viewer.get(`/api/trips/${tripId}/media?person=${ids.p1}`)).data.items.length, 0);
    assert.equal((await viewer.get(`/api/trips/${tripId}`)).data.me.faceOptOut, true);
  });
});

describe('every owner has their own Drive', () => {
  const bob = new Client(); // owns a trip
  const guest = new Client(); // only joins
  let trip;
  let mediaId;
  before(async () => {
    await bob.login('bob@test.dev', 'Bob');
    await guest.login('guest@test.dev', 'Guest');
    await bob.get('/auth/drive');
    trip = (await bob.post('/api/trips', { name: 'Bob trip' })).data.trip.id;
    const token = (await bob.post(`/api/trips/${trip}/invites`, { role: 'editor' })).data.token;
    await guest.post(`/api/invites/${token}/accept`);
  });

  test('a guest\'s upload lands in the trip owner\'s storage', async () => {
    const buf = await makeJpeg(21);
    const up = await upload(guest, buf, 'guest.jpg', 'image/jpeg', trip);
    mediaId = up.data.mediaId;
    assert.equal((await waitReady(bob, mediaId)).status, 'ready');
    const bobId = (await bob.get('/api/me')).data.user.id;
    assert.match(q('SELECT drive_file_id f FROM media WHERE id = ?').get(mediaId).f, new RegExp(`^u${bobId}/`));
    assert.equal(sha((await guest.get(`/api/media/${mediaId}/original`)).data), sha(buf));
  });

  test('disconnecting one Drive pauses only that owner\'s trips', async () => {
    await bob.post('/api/drive/disconnect');
    assert.equal((await bob.get('/api/me')).data.driveNeedsReconnect, true);
    const buf = await makeJpeg(22);
    const blocked = await guest.post(`/api/trips/${trip}/uploads`, { name: 'x.jpg', size: buf.length, mime: 'image/jpeg', sha256: sha(buf) });
    assert.equal(blocked.data.error.code, 'drive_disconnected');
    assert.equal((await guest.get(`/api/media/${mediaId}/original`)).status, 503);
    assert.equal((await guest.get(`/api/media/${mediaId}/thumb`)).status, 200);
    const other = await upload(owner, await makeJpeg(23), 'fine.jpg');
    assert.equal((await waitReady(owner, other.data.mediaId)).status, 'ready');
    await owner.del(`/api/media/${other.data.mediaId}`);
    await bob.get('/auth/drive');
    assert.equal((await guest.get(`/api/media/${mediaId}/original`)).status, 200);
  });

  test('helpers manage a trip but only its owner deletes it or switches faces', async () => {
    const gid = (await guest.get('/api/me')).data.user.id;
    await bob.patch(`/api/trips/${trip}/members/${gid}`, { role: 'admin' });
    assert.equal((await guest.patch(`/api/trips/${trip}`, { description: 'hi' })).status, 200);
    assert.equal((await guest.patch(`/api/trips/${trip}`, { facesOn: true })).status, 403);
    assert.equal((await guest.del(`/api/trips/${trip}`, { confirm: 'Bob trip' })).status, 403);
    const bobId = (await bob.get('/api/me')).data.user.id;
    assert.equal((await guest.del(`/api/trips/${trip}/members/${bobId}`)).status, 409);
  });

  test('faces are off until the owner turns them on; off deletes them', async () => {
    assert.equal((await bob.get(`/api/trips/${trip}`)).data.trip.facesOn, false);
    assert.equal((await guest.post(`/api/trips/${trip}/selfie`, new Uint8Array([1]))).data.error.code, 'faces_off');
    assert.equal((await bob.patch(`/api/trips/${trip}`, { facesOn: true })).data.trip.facesOn, true);
    const second = await upload(bob, await makeJpeg(24), 'two.jpg', 'image/jpeg', trip);
    await waitReady(bob, second.data.mediaId);
    await index(mediaId, [face(0.1, 90)]);
    await index(second.data.mediaId, [face(0.1, 90, 0.3)]);
    await bob.post(`/api/trips/${trip}/recluster`);
    assert.equal((await guest.get(`/api/trips/${trip}/people`)).data.people.length, 1);
    await bob.patch(`/api/trips/${trip}`, { facesOn: false });
    assert.equal((await guest.get(`/api/trips/${trip}/people`)).data.people.length, 0);
    assert.equal((await guest.get(`/api/media/${mediaId}`)).data.faces.length, 0);
  });

  test('deleting an account removes its trips but leaves its Drive files', async () => {
    const file = q('SELECT drive_file_id f FROM media WHERE id = ?').get(mediaId).f;
    assert.equal((await bob.del('/api/me', { confirm: 'wrong@test.dev' })).status, 400);
    assert.equal((await bob.del('/api/me', { confirm: 'bob@test.dev' })).status, 200);
    assert.equal((await bob.get('/api/me')).status, 401);
    assert.equal((await guest.get(`/api/trips/${trip}`)).status, 404);
    assert.ok(existsSync(join(dataDir, 'local-drive', file)));
    assert.equal(q("SELECT COUNT(*) n FROM users WHERE email = 'bob@test.dev'").get().n, 0);
    assert.equal((await owner.del('/api/me', { confirm: 'owner@test.dev' })).status, 403);
  });
});

describe('abuse protection', () => {
  const spammer = new Client();
  let sid;
  before(async () => {
    await spammer.login('spam@test.dev', 'Spammer');
    const token = (await owner.post(`/api/trips/${tripId}/invites`, { role: 'editor' })).data.token;
    await spammer.post(`/api/invites/${token}/accept`);
    sid = (await spammer.get('/api/me')).data.user.id;
  });
  const ask = (size, n = 1) => spammer.post(`/api/trips/${tripId}/uploads`, { name: 'x.jpg', size, mime: 'image/jpeg', sha256: sha(Buffer.from('x' + n)) });

  test('daily upload limit counts what is asked for, before any bytes arrive', async () => {
    assert.equal((await ask(2 * 1024 ** 3)).data.error.code, 'daily_limit');
    const ok = await ask(600 * 1024 ** 2, 1);
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    await spammer.del(`/api/uploads/${ok.data.uploadId}`); // cancelling does not win the allowance back
    assert.equal((await ask(600 * 1024 ** 2, 2)).data.error.code, 'daily_limit');
  });

  test('daily download limit stops originals, but browsing still works; served bytes are counted', async () => {
    const own = await upload(owner, await makeJpeg(31), 'dl.jpg');
    const id = own.data.mediaId;
    await waitReady(owner, id);
    const down = () => q('SELECT COALESCE(SUM(down), 0) n FROM usage WHERE user_id = ?').get(sid).n;
    const before = down();
    const size = (await spammer.get(`/api/media/${id}/original`)).data.length;
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(down() - before >= size, 'counted');
    addUsage(sid, 0, 1024 ** 3);
    assert.equal((await spammer.get(`/api/media/${id}/original`)).data.error.code, 'daily_limit');
    assert.equal((await spammer.get(`/api/trips/${tripId}/download?all=1`)).data.error.code, 'daily_limit');
    assert.equal((await spammer.get(`/api/media/${id}/thumb`)).status, 200);
    assert.equal((await editor.get(`/api/media/${id}/original`)).status, 200); // others are unaffected
    await owner.del(`/api/media/${id}`);
  });

  test('only the site owner can block, and a block ends every session at once', async () => {
    assert.equal((await editor.get('/api/admin/users')).status, 403);
    assert.equal((await editor.patch(`/api/admin/users/${sid}`, { blocked: true })).status, 403);
    const row = (await owner.get('/api/admin/users')).data.users.find((u) => u.id === sid);
    assert.ok(row.down >= 1024 ** 3);
    assert.equal((await owner.patch(`/api/admin/users/${sid}`, { blocked: true })).status, 200);
    assert.equal((await spammer.get('/api/me')).status, 401);
    assert.equal((await spammer.post('/auth/dev', { email: 'spam@test.dev' })).status, 403);
    assert.equal((await owner.patch(`/api/admin/users/${ids.ownerUserId}`, { blocked: true })).status, 400);
    await owner.patch(`/api/admin/users/${sid}`, { blocked: false });
    await spammer.login('spam@test.dev', 'Spammer');
  });

  test('new trips are rate limited per person', async () => {
    await spammer.get('/auth/drive');
    const codes = [];
    for (let i = 0; i < 21; i++) codes.push((await spammer.post('/api/trips', { name: '' })).status);
    assert.equal(codes.at(-1), 429);
    assert.equal((await outsider.post('/api/trips', { name: '' })).status, 400);
  });

  test('a flood is blocked for longer than the window', () => {
    const ok = rateLimiter(2, 1); // 1 ms window
    const t = Date.now;
    let now = t();
    Date.now = () => now;
    try {
      assert.deepEqual([ok('a'), ok('a'), ok('a')], [true, true, false]);
      now += 5;
      assert.equal(ok('a'), true); // a small overshoot clears with the window
      for (let i = 0; i < 9; i++) ok('a');
      now += 60_000;
      assert.equal(ok('a'), false);
      assert.equal(ok('b'), true);
      now += 15 * 60_000;
      assert.equal(ok('a'), true);
    } finally {
      Date.now = t;
    }
  });

  test('IPv6 callers count per /64; queues take turns between people', () => {
    assert.equal(ipKey('2001:db8:1:2:aaaa::1'), ipKey('2001:db8:1:2:bbbb::9'));
    assert.equal(ipKey('10.1.2.3'), '10.1.2.3');
    const fq = fairQueue();
    for (const [who, id] of [['a', 1], ['a', 2], ['a', 3], ['b', 4], ['c', 5]]) fq.push({ who, id });
    assert.deepEqual([1, 2, 3, 4, 5].map(() => fq.take().id), [1, 4, 5, 2, 3]);
    assert.equal(fq.take(), undefined);
  });

  test('sign-in never redirects to another site', () => {
    for (const p of ['//evil.com', '/\\evil.com', '/\t/evil.com', 'https://evil.com', '/a\nb', undefined, ['/x']]) assert.equal(safeReturn(p), '/');
    for (const p of ['/join/abc', '/?new=1', '/settings?connected=1']) assert.equal(safeReturn(p), p);
  });

  test('a page over the limit answers 429 instead of redirecting in circles', async () => {
    config.rateLimit.ipPerMin = 1; // read when an app is created
    const small = createApp().listen(0);
    config.rateLimit.ipPerMin = 100_000;
    await new Promise((r) => small.once('listening', r));
    const page = () => fetch(`http://127.0.0.1:${small.address().port}/login`, { redirect: 'manual' }).then((r) => r.status);
    assert.notEqual(await page(), 429);
    assert.equal(await page(), 429);
    small.close();
  });

  test('huge JSON bodies are refused', async () => {
    assert.equal((await editor.post('/api/trips', { name: 'x'.repeat(300_000) })).status, 413);
  });

  test('no temporary files are left behind', () => {
    assert.deepEqual(readdirSync(join(dataDir, 'tmp')).filter((f) => f.startsWith('up_')), []);
  });
});

describe('deletes and admin', () => {
  test('editors delete only their own uploads; admins delete anyone', async () => {
    const own = await upload(owner, await makeJpeg(5), 'owner.jpg');
    await waitReady(owner, own.data.mediaId);
    assert.equal((await editor.del(`/api/media/${own.data.mediaId}`)).status, 403);
    assert.equal((await viewer.del(`/api/media/${ids.m2}`)).status, 403);
    assert.equal((await editor.del(`/api/media/${ids.m2}`)).status, 200);
    assert.equal((await owner.del(`/api/media/${own.data.mediaId}`)).status, 200);
  });

  test('archive makes trip read-only', async () => {
    assert.equal((await owner.patch(`/api/trips/${tripId}`, { archived: true })).status, 200);
    const buf = await makeJpeg(7);
    const r = await editor.post(`/api/trips/${tripId}/uploads`, { name: 'x.jpg', size: buf.length, mime: 'image/jpeg', sha256: sha(buf) });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, 'archived');
    assert.equal((await owner.patch(`/api/trips/${tripId}`, { archived: false })).status, 200);
  });

  test('owner-only admin status and backup', async () => {
    assert.equal((await editor.get('/api/admin/status')).status, 403);
    const s = await owner.get('/api/admin/status');
    assert.equal(s.status, 200);
    assert.equal((await owner.get('/api/drive')).data.connected, true);
    const b = await owner.post('/api/admin/backup');
    assert.equal(b.data.ok, true, JSON.stringify(b.data));
  });

  test('delete trip needs typed confirmation; editor cannot', async () => {
    assert.equal((await editor.del(`/api/trips/${tripId}`, { confirm: 'Goa 2026' })).status, 403);
    assert.equal((await owner.del(`/api/trips/${tripId}`, { confirm: 'goa' })).status, 400);
    assert.equal((await owner.del(`/api/trips/${tripId}`, { confirm: 'Goa 2026' })).status, 200);
    assert.equal((await owner.get(`/api/trips/${tripId}`)).status, 404);
  });

  test('sign out ends the session', async () => {
    assert.equal((await outsider.post('/api/auth/logout')).status, 200);
    assert.equal((await outsider.get('/api/me')).status, 401);
  });
});

test('a date in the file name is used, other numbers are not', () => {
  assert.equal(dateFromName('VID_20261026_134643366.mp4'), '2026-10-26T13:46:43');
  assert.equal(dateFromName('IMG-20261027-WA0016.jpg'), '2026-10-27T12:00:00');
  assert.equal(dateFromName('Screenshot_2026-10-25-08-30-16.png'), '2026-10-25T08:30:16');
  for (const n of ['Snapchat-2026102514.jpg', 'IMG_1225.JPG', '20261340.jpg', '20260230.jpg', '20990101.jpg']) assert.equal(dateFromName(n), null);
});
