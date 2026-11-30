// Maia 3's model (the CSSLab of the University of Toronto, AGPL-3.0): the ONNX file maiachess.com runs, from that site's
// repository (CSSLab/maia-platform-frontend, GPL-3.0) at a fixed commit, checked by its SHA-256. It is downloaded once
// into node_modules/.cache/plymentor (45.7 MB: not kept in this repository); scripts/build.mjs puts it into
// build/app/engine, and the unit tests run it from the cache.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const MAIA_MODEL = {
  repository: 'https://github.com/CSSLab/maia-platform-frontend',
  commit: '391ba4f25f25a2bd3f9ba253f24a1a1c33eee96d', // (2026-11-11: the file maiachess.com calls model version 3.1)
  path: 'public/maia3/maia3_simplified.onnx',
  bytes: 45_683_801,
  sha256: '47172964fecdc8ee8018e15059dc679baef550766bc7adacec227ada1288624b',
};
export const MAIA_MODEL_URL = `https://raw.githubusercontent.com/CSSLab/maia-platform-frontend/${MAIA_MODEL.commit}/${MAIA_MODEL.path}`;
export const maiaModelPath = join(root, 'node_modules', '.cache', 'plymentor', 'maia3_simplified.onnx');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Whether the right model file is in the cache already. */
export const haveMaiaModel = () => existsSync(maiaModelPath) && sha256(readFileSync(maiaModelPath)) === MAIA_MODEL.sha256;

/** The model file's path — downloaded first when it is not in the cache (or is not the right file). */
export async function maiaModel() {
  if (haveMaiaModel()) return maiaModelPath;
  console.log(`Downloading Maia 3's model (${(MAIA_MODEL.bytes / 1048576).toFixed(1)} MB) from ${MAIA_MODEL_URL}`);
  const res = await fetch(MAIA_MODEL_URL);
  if (!res.ok) throw new Error(`Maia 3's model could not be downloaded from ${MAIA_MODEL_URL} (HTTP ${res.status})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha256(bytes) !== MAIA_MODEL.sha256) throw new Error(`The file at ${MAIA_MODEL_URL} is not Maia 3's model (its SHA-256 is ${sha256(bytes)})`);
  mkdirSync(dirname(maiaModelPath), { recursive: true });
  writeFileSync(`${maiaModelPath}.part`, bytes);
  renameSync(`${maiaModelPath}.part`, maiaModelPath);
  return maiaModelPath;
}

// `node scripts/maia-model.mjs`: download it now.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(await maiaModel());
