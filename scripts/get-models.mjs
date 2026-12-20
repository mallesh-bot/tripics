// Downloads the InsightFace buffalo_l pack and keeps the two models Tripics uses.
// Licence: InsightFace's pretrained models are for non-commercial research use only.
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { faceConfig, modelPath } from '../server/faceConfig.js';

const URL = 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip';
const wanted = [faceConfig.detModel, faceConfig.recModel];

if (wanted.every((m) => existsSync(modelPath(m)))) {
  console.log('Models already present in', faceConfig.modelsDir);
  process.exit(0);
}
mkdirSync(faceConfig.modelsDir, { recursive: true });
const zip = join(faceConfig.modelsDir, 'buffalo_l.zip');
console.log('Downloading buffalo_l.zip (about 280 MB)...');
const res = await fetch(URL);
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
await pipeline(Readable.fromWeb(res.body), createWriteStream(zip));
// Windows ships a tar that reads zip files; Linux needs unzip.
if (process.platform === 'win32') execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', faceConfig.modelsDir, ...wanted]);
else execFileSync('unzip', ['-o', zip, ...wanted, '-d', faceConfig.modelsDir]);
rmSync(zip);
console.log('Saved', wanted.join(', '), 'to', faceConfig.modelsDir);
