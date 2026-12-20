// Face pipeline. The unit tests always run; the model tests need `npm run models` and
// FACE_SAMPLES=<dir> holding one folder of photos per person (at least 2 people, one with 2 photos).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createTracker } from '../server/vision/bytetrack.js';
import { align, detect, embed, loadImage, modelsAvailable, photoFaces, selfieEmbedding, similarity } from '../server/vision/pipeline.js';
import { stitch, videoFaces } from '../server/vision/video.js';

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const det = (x, score = 0.9) => ({ box: [x, 100, x + 80, 200], score });

describe('face pipeline units', () => {
  test('similarity transform recovers scale, rotation and shift', () => {
    const src = [[0, 0], [10, 0], [5, 5], [0, 10], [10, 10]];
    const dst = src.map(([x, y]) => [2 * -y + 30, 2 * x + 7]); // rotate 90 degrees, scale 2, shift
    const [a, b, tx, ty] = similarity(src, dst);
    for (const [got, want] of [[a, 0], [b, 2], [tx, 30], [ty, 7]]) assert.ok(Math.abs(got - want) < 1e-9, `${got} != ${want}`);
  });

  test('ByteTrack keeps ids through weak and missed detections', () => {
    const track = createTracker();
    const ids = (dets) => track(dets).map((t) => t.trackId).sort();
    assert.deepEqual(ids([det(0), det(400)]), [1, 2]);
    assert.deepEqual(ids([det(10), det(390)]), [1, 2]);
    assert.deepEqual(ids([det(20, 0.2), det(380)]), [1, 2]); // weak detection still extends track 1
    assert.deepEqual(ids([det(370)]), [2]); // track 1 missed once
    assert.deepEqual(ids([det(40), det(360)]), [1, 2]); // and comes back with the same id
    assert.deepEqual(ids([det(50), det(350), det(900, 0.2)]), [1, 2]); // weak boxes never start tracks
  });
});

describe('video tracks', () => {
  test('a split track is joined, but two faces on screen together never are', () => {
    const t = (trackId, frames, e = [1, 0]) => ({ trackId, frames: new Set(frames), startMs: frames[0], endMs: frames.at(-1), quality: 0.9, anchor: true, embedding: Float32Array.from(e) });
    assert.equal(stitch([t(1, [0, 500]), t(2, [1000, 1500])]).length, 1);
    assert.equal(stitch([t(1, [0, 500]), t(2, [500, 1000], [0.6, 0.8])]).length, 2); // alike, but both on screen
    assert.equal(stitch([t(1, [0, 500]), t(2, [500, 1000])]).length, 1); // near-identical
  });
});

const samples = process.env.FACE_SAMPLES;
const skip = !modelsAvailable() ? 'models missing: run `npm run models`' : !samples || !existsSync(samples) ? 'set FACE_SAMPLES' : false;

describe('face pipeline with models', { skip }, () => {
  const people = () =>
    readdirSync(samples, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => readdirSync(join(samples, d.name)).map((f) => join(samples, d.name, f)));

  test('embeddings are 512-d, unit length, and same person beats different people', async () => {
    const embedded = [];
    for (const files of people()) embedded.push(await Promise.all(files.map(selfieEmbedding)));
    for (const e of embedded.flat()) {
      assert.ok(e, 'a face was found in every sample');
      assert.equal(e.length, 512);
      assert.ok(Math.abs(Math.hypot(...e) - 1) < 1e-4);
    }
    const same = [];
    const different = [];
    embedded.forEach((mine, p) => {
      mine.forEach((a, i) => {
        for (const b of mine.slice(i + 1)) same.push(dot(a, b));
        for (const other of embedded.slice(p + 1)) for (const b of other) different.push(dot(a, b));
      });
    });
    assert.ok(same.length && different.length, 'need 2+ people and 2+ photos of one of them');
    console.log(`  same person min ${Math.min(...same).toFixed(3)}, different people max ${Math.max(...different).toFixed(3)}`);
    assert.ok(Math.min(...same) > Math.max(...different));
  });

  test('video of one photo yields one track per face, matching the photo', async (t) => {
    const photo = people()[0][0];
    const dir = mkdtempSync(join(tmpdir(), 'tripics-video-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const video = join(dir, 'clip.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-loop', '1', '-i', photo, '-t', '4', '-r', '10', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p', video]);
    if (made.status !== 0) return t.skip('ffmpeg not available');
    const faces = await photoFaces(photo);
    const tracks = await videoFaces(video);
    assert.equal(tracks.length, faces.length);
    for (const tr of tracks) {
      assert.equal(tr.embedding.length, 512);
      assert.ok(tr.endMs - tr.startMs >= 3000);
      assert.ok(Math.max(...faces.map((f) => dot(f.embedding, tr.embedding))) > 0.7);
    }
  });
});
