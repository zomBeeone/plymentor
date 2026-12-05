// Stockfish 19, the official program for Windows (x86-64, "universal": it picks the fastest code the processor can
// run), with its full neural network inside — GPL-3.0, the Stockfish developers. Taken from the official release's zip
// (checked by its SHA-256) and downloaded once into node_modules/.cache/plymentor (81 MB: not kept in this repository);
// scripts/build.mjs puts it into build/desktop/stockfish, where the main process runs it (desktop/engines.js), and the
// unit tests run it from the cache.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const STOCKFISH_NATIVE = {
  version: '19',
  tag: 'sf_19', // (published 2026-09-05)
  release: 'https://github.com/official-stockfish/Stockfish/releases/tag/sf_19',
  source: 'https://github.com/official-stockfish/Stockfish/tree/sf_19',
  zip: 'stockfish-windows-x86-64-universal.zip',
  zipBytes: 81_431_614,
  zipSha256: '3c8bf1f9ea66a09350a40df4f632288285ac206d99f33ab5842c408fc30b48a7',
  exe: 'stockfish-windows-x86-64-universal.exe', // (its name in the zip; stockfish.exe in the app)
  exeSha256: '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0', // (103,046,300 bytes)
};
export const STOCKFISH_NATIVE_URL = `https://github.com/official-stockfish/Stockfish/releases/download/${STOCKFISH_NATIVE.tag}/${STOCKFISH_NATIVE.zip}`;
/** The folder with stockfish.exe, COPYING.txt (the GPL) and AUTHORS.txt. */
export const stockfishNativeDir = join(root, 'node_modules', '.cache', 'plymentor', `stockfish-${STOCKFISH_NATIVE.version}`);
const FILES = { [STOCKFISH_NATIVE.exe]: 'stockfish.exe', 'Copying.txt': 'COPYING.txt', AUTHORS: 'AUTHORS.txt' };

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Whether the right program (and its licence and authors) is in the cache already. */
export const haveStockfishNative = () =>
  Object.values(FILES).every(f => existsSync(join(stockfishNativeDir, f))) && sha256(readFileSync(join(stockfishNativeDir, 'stockfish.exe'))) === STOCKFISH_NATIVE.exeSha256;

/** The folder of the program — downloaded first when it is not in the cache (or is not the right file). */
export async function stockfishNative() {
  if (haveStockfishNative()) return stockfishNativeDir;
  console.log(`Downloading Stockfish ${STOCKFISH_NATIVE.version} (${(STOCKFISH_NATIVE.zipBytes / 1048576).toFixed(1)} MB) from ${STOCKFISH_NATIVE_URL}`);
  const res = await fetch(STOCKFISH_NATIVE_URL);
  if (!res.ok) throw new Error(`Stockfish could not be downloaded from ${STOCKFISH_NATIVE_URL} (HTTP ${res.status})`);
  const zip = Buffer.from(await res.arrayBuffer());
  if (sha256(zip) !== STOCKFISH_NATIVE.zipSha256) throw new Error(`The file at ${STOCKFISH_NATIVE_URL} is not the official Stockfish ${STOCKFISH_NATIVE.version} (its SHA-256 is ${sha256(zip)})`);
  const found = unzip(zip, Object.keys(FILES));
  for (const name of Object.keys(FILES)) if (!found.has(name)) throw new Error(`${STOCKFISH_NATIVE.zip} has no ${name}`);
  const exe = found.get(STOCKFISH_NATIVE.exe);
  if (sha256(exe) !== STOCKFISH_NATIVE.exeSha256) throw new Error(`${STOCKFISH_NATIVE.exe} in ${STOCKFISH_NATIVE.zip} is not the expected program (its SHA-256 is ${sha256(exe)})`);
  const part = `${stockfishNativeDir}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  for (const [name, file] of Object.entries(FILES)) writeFileSync(join(part, file), found.get(name));
  rmSync(stockfishNativeDir, { recursive: true, force: true });
  renameSync(part, stockfishNativeDir);
  return stockfishNativeDir;
}

/**
 * The files of a zip archive whose names (the last part of their path) are in `names`: Map name → bytes. Only what this
 * needs: stored and deflated files, zip64 sizes and offsets, each file checked against its CRC-32.
 */
export function unzip(zip, names) {
  const u16 = o => zip.readUInt16LE(o);
  const u32 = o => zip.readUInt32LE(o);
  const u64 = o => Number(zip.readBigUInt64LE(o));
  let eocd = -1;
  for (let o = zip.length - 22; o >= Math.max(0, zip.length - 22 - 65535); o--)
    if (u32(o) === 0x06054b50) {
      eocd = o;
      break;
    }
  if (eocd < 0) throw new Error('Not a zip archive');
  let count = u16(eocd + 10);
  let dir = u32(eocd + 16);
  if (dir === 0xffffffff || count === 0xffff) {
    const locator = eocd - 20;
    if (u32(locator) !== 0x07064b50) throw new Error('A zip64 archive without its locator');
    const z64 = u64(locator + 8);
    if (u32(z64) !== 0x06064b50) throw new Error('A zip64 archive without its directory record');
    count = u64(z64 + 32);
    dir = u64(z64 + 48);
  }
  const out = new Map();
  for (let i = 0, o = dir; i < count; i++) {
    if (u32(o) !== 0x02014b50) throw new Error('A broken zip directory');
    const method = u16(o + 10);
    const crc = u32(o + 16);
    let compressed = u32(o + 20);
    let size = u32(o + 24);
    const nameLength = u16(o + 28);
    const extraLength = u16(o + 30);
    const commentLength = u16(o + 32);
    let local = u32(o + 42);
    const name = zip.toString('utf8', o + 46, o + 46 + nameLength);
    // (zip64: the sizes and the offset that did not fit are in the extra field 0x0001, in this order)
    for (let e = o + 46 + nameLength; e < o + 46 + nameLength + extraLength; e += 4 + u16(e + 2)) {
      if (u16(e) !== 0x0001) continue;
      let p = e + 4;
      if (size === 0xffffffff) (size = u64(p)), (p += 8);
      if (compressed === 0xffffffff) (compressed = u64(p)), (p += 8);
      if (local === 0xffffffff) local = u64(p);
    }
    o += 46 + nameLength + extraLength + commentLength;
    const base = name.split('/').pop();
    if (!names.includes(base) || name.endsWith('/')) continue;
    if (u32(local) !== 0x04034b50) throw new Error(`A broken zip entry: ${name}`);
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    const raw = zip.subarray(start, start + compressed);
    const bytes = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : null;
    if (!bytes) throw new Error(`${name}: compression method ${method} is not supported`);
    if (bytes.length !== size || crc32(bytes) !== crc) throw new Error(`${name}: the unpacked file is not right (size or CRC-32)`);
    out.set(base, bytes);
  }
  return out;
}

// `node scripts/stockfish-native.mjs`: download it now.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(await stockfishNative());
