// Local-disk stand-in for Google Drive, used in dev mode and tests. Same interface as drive.js.
// Folder and file ids are paths relative to data/local-drive.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { paths } from '../config.js';
import { HttpError } from '../util.js';

const root = paths.localDrive;
// Like Drive, one user's connection can't reach another user's files.
const abs = (userId, id) => {
  if (/^u\d+\//.test(id) && !id.startsWith(`u${userId}/`)) throw new HttpError(404, 'drive_not_found', 'File not found');
  const p = normalize(join(root, id));
  if (!p.startsWith(root)) throw new HttpError(400, 'bad_request', 'Bad id');
  return p;
};
const sessions = join(root, '.sessions');

async function md5File(p) {
  const h = createHash('md5');
  for await (const c of createReadStream(p)) h.update(c);
  return h.digest('hex');
}

export const local = (userId) => ({
  async createFolder(name, parentId) {
    const id = parentId ? `${parentId}/${name}` : `u${userId}/${name}`;
    await mkdir(abs(userId, id), { recursive: true });
    return id;
  },

  async renameFolder() {
    // Ids are paths; keep the folder where it is in dev.
  },

  async startUpload({ name, size, parentId }) {
    await mkdir(sessions, { recursive: true });
    const sid = randomBytes(8).toString('hex');
    await writeFile(join(sessions, sid + '.json'), JSON.stringify({ name, size, parentId }));
    await writeFile(join(sessions, sid + '.part'), '');
    return `local:${sid}`;
  },

  async putChunk(sessionUri, buf, start, total) {
    const sid = sessionUri.slice(6);
    const part = join(sessions, sid + '.part');
    const have = (await stat(part)).size;
    if (start !== have) return { confirmed: have, done: false };
    const fh = await open(part, 'r+');
    await fh.write(buf, 0, buf.length, start);
    await fh.close();
    const confirmed = start + buf.length;
    if (confirmed < total) return { confirmed, done: false };
    const info = JSON.parse(await readFile(join(sessions, sid + '.json'), 'utf8'));
    const id = `${info.parentId}/${info.name}`;
    await mkdir(abs(userId, info.parentId), { recursive: true });
    await rename(part, abs(userId, id));
    await rm(join(sessions, sid + '.json'), { force: true });
    return { confirmed, done: true, file: { id, size: confirmed, md5: await md5File(abs(userId, id)) } };
  },

  async queryUpload(sessionUri) {
    const part = join(sessions, sessionUri.slice(6) + '.part');
    return { confirmed: existsSync(part) ? (await stat(part)).size : 0, done: false };
  },

  async cancelUpload(sessionUri) {
    const sid = sessionUri.slice(6);
    await rm(join(sessions, sid + '.part'), { force: true });
    await rm(join(sessions, sid + '.json'), { force: true });
  },

  async meta(fileId) {
    const p = abs(userId, fileId);
    if (!existsSync(p)) throw new HttpError(404, 'drive_not_found', 'File not found');
    return { size: (await stat(p)).size, md5: await md5File(p) };
  },

  async download(fileId, range) {
    const p = abs(userId, fileId);
    if (!existsSync(p)) throw new HttpError(404, 'drive_not_found', 'File not found');
    const size = (await stat(p)).size;
    const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
      let end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      if (start < 0) start = 0;
      if (start >= size || start > end) return { status: 416, size: 0, contentRange: `bytes */${size}`, stream: null };
      return {
        status: 206,
        size: end - start + 1,
        contentRange: `bytes ${start}-${end}/${size}`,
        stream: createReadStream(p, { start, end }),
      };
    }
    return { status: 200, size, stream: createReadStream(p) };
  },

  async trash(fileId) {
    const p = abs(userId, fileId);
    if (!existsSync(p)) return;
    const trash = join(root, '.trash');
    await mkdir(trash, { recursive: true });
    await rename(p, join(trash, Date.now() + '_' + fileId.replace(/[\\/]/g, '__')));
  },

  async uploadSmall({ name, parentId, buffer }) {
    await mkdir(abs(userId, parentId), { recursive: true });
    const id = `${parentId}/${name}`;
    await writeFile(abs(userId, id), buffer);
    return id;
  },

  async list(parentId) {
    const dir = abs(userId, parentId);
    if (!existsSync(dir)) return [];
    const out = [];
    for (const name of (await readdir(dir)).sort()) {
      const s = await stat(join(dir, name));
      if (s.isFile()) out.push({ id: `${parentId}/${name}`, name, size: s.size });
    }
    return out;
  },

  async deleteFile(fileId) {
    await rm(abs(userId, fileId), { force: true });
  },

  async usage() {
    const s = await statfs(root);
    return { used: (s.blocks - s.bfree) * s.bsize, limit: s.blocks * s.bsize, account: 'local disk (dev mode)' };
  },
});
