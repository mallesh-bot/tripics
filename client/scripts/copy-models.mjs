// Copies the face-api model weights the app uses into public/models so Vite serves them.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'node_modules', '@vladmandic', 'face-api', 'model');
const dest = join(here, '..', 'public', 'models');
const wanted = ['ssd_mobilenetv1_model', 'face_landmark_68_model', 'face_recognition_model'];

if (!existsSync(src)) {
  console.warn('[copy-models] face-api models not found; face grouping will be disabled');
  process.exit(0);
}
mkdirSync(dest, { recursive: true });
for (const f of readdirSync(src)) {
  if (wanted.some((w) => f.startsWith(w))) cpSync(join(src, f), join(dest, f));
}
console.log('[copy-models] copied face-api models to public/models');
