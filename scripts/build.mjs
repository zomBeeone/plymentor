// Builds the desktop app into build/:
//   build/app/        the window: index.html, about.html, licenses.html, LICENSE.txt, css, assets (with the Studio Nox logo, cut out
//                     of branding/), data/openings, js/ (bundled screens and workers), engine/ (Stockfish WebAssembly,
//                     Maia 3's model), voice/ (onnxruntime for the natural voice and Maia)
//   build/desktop/    the main process (main.mjs), the window's preload (preload.cjs), the coaches' MCP server (mcp.cjs),
//                     the game database's processes (gigabase-job.mjs: unpacking and indexing; gigabase-query.mjs),
//                     Stockfish, the program (stockfish/: on Windows)
//   build/resources/  the icon electron-builder puts on the .exe, the portable .exe's splash
// `npm start` runs it with Electron; `npm run dist` packages it into release/ (portable .exe and installer).
import { build } from 'esbuild';
import { builtinModules } from 'node:module';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { APP_VERSION } from '../shared/protocol.js';
import { maiaModel, MAIA_MODEL } from './maia-model.mjs';
import { stockfishNative, STOCKFISH_NATIVE, STOCKFISH_NATIVE_URL } from './stockfish-native.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build');
const web = join(out, 'app');
const nm = join(root, 'node_modules');
const SOURCE_URL = 'https://github.com/zomBeeone/plymentor';

const t0 = Date.now();
rmSync(out, { recursive: true, force: true });
mkdirSync(web, { recursive: true });

// ---------------------------------------------------------------------------------------------
// The window's static files

const copy = (from, to) => cpSync(join(root, from), join(web, to), { recursive: true });
copy('app/index.html', 'index.html');
copy('app/licenses.html', 'licenses.html');
copy('app/css', 'css');
copy('app/assets', 'assets');
mkdirSync(join(web, 'vendor'), { recursive: true });
copy('app/vendor/chessground.base.css', 'vendor/chessground.base.css');
copy('app/vendor/xterm.css', 'vendor/xterm.css');
mkdirSync(join(web, 'data', 'openings'), { recursive: true });
for (const f of ['a.tsv', 'b.tsv', 'c.tsv', 'd.tsv', 'e.tsv', 'COPYING.txt']) copy(`data/openings/${f}`, `data/openings/${f}`);

// Stockfish 19 (WebAssembly, lite network): multi-threaded and single-threaded builds — the window's engines when
// Stockfish, the program, is not there or cannot start.
mkdirSync(join(web, 'engine'), { recursive: true });
for (const f of ['stockfish-19-lite.js', 'stockfish-19-lite.wasm', 'stockfish-19-lite-single.js', 'stockfish-19-lite-single.wasm'])
  cpSync(join(nm, 'stockfish', 'bin', f), join(web, 'engine', f));
cpSync(join(nm, 'stockfish', 'Copying.txt'), join(web, 'engine', 'COPYING.txt'));

// Stockfish 19, the official program for Windows with its full neural network, which the main process runs for the
// window's engines (desktop/engines.js): downloaded once (scripts/stockfish-native.mjs), with its licence, its authors
// and where its source is. (Built elsewhere than on Windows — the Linux branch —, the app has the WebAssembly only.)
if (process.platform === 'win32') {
  const sf = join(out, 'desktop', 'stockfish');
  const from = await stockfishNative();
  mkdirSync(sf, { recursive: true });
  for (const f of ['stockfish.exe', 'COPYING.txt', 'AUTHORS.txt']) cpSync(join(from, f), join(sf, f));
  writeFileSync(
    join(sf, 'README.txt'),
    `Stockfish ${STOCKFISH_NATIVE.version} — the official program of the Stockfish developers for Windows (x86-64, "universal": it runs
the fastest code the processor can), with its neural network inside: stockfish.exe is ${STOCKFISH_NATIVE.exe} of
${STOCKFISH_NATIVE_URL}
(SHA-256 of the zip ${STOCKFISH_NATIVE.zipSha256};
of the program ${STOCKFISH_NATIVE.exeSha256}).

Stockfish is free software under the GNU General Public License, version 3 (COPYING.txt); its authors are in
AUTHORS.txt. Its source code — the corresponding source of this program — is at
${STOCKFISH_NATIVE.source}
and in that release's zip (${STOCKFISH_NATIVE.release}).
Plymentor runs it as a separate program and talks to it in the UCI protocol.
`,
  );
}

// Maia 3, the human-like engine beside Stockfish: its model (run by js/maia.js with onnxruntime-web), downloaded once
// (scripts/maia-model.mjs), and where it comes from.
cpSync(await maiaModel(), join(web, 'engine', 'maia3.onnx'));
writeFileSync(
  join(web, 'engine', 'MAIA-NOTICE.txt'),
  `Maia 3 — the human-like chess engine of the Computational Social Science Lab (CSSLab) of the University of Toronto
(https://www.maiachess.com). maia3.onnx is the model file maiachess.com runs (its model version 3.1):
${MAIA_MODEL.path} of ${MAIA_MODEL.repository} at commit ${MAIA_MODEL.commit}
(${MAIA_MODEL.bytes} bytes, SHA-256 ${MAIA_MODEL.sha256}).

Maia 3's code and models (https://github.com/CSSLab/maia3) are licensed under the GNU Affero General Public License,
version 3 — the licence of Plymentor itself, whose text is in LICENSE.txt; the repository of maiachess.com, which the
file comes from, is licensed under the GNU General Public License, version 3. Plymentor runs it with onnxruntime-web
(MIT, Microsoft).
`,
);

// SQLite (WebAssembly) for the games database.
mkdirSync(join(web, 'js'), { recursive: true });
cpSync(join(nm, '@sqlite.org', 'sqlite-wasm', 'dist', 'sqlite3.wasm'), join(web, 'js', 'sqlite3.wasm'));

// pdf.js for the Book reader's PDF books (loaded when a PDF is opened): the library and its worker next to the bundles,
// its image decoders (WebAssembly, with their fallbacks) and colour profile. (Not its CMaps and fonts: the system's
// fonts stand in for the few PDFs that do not embed theirs.)
const pdfjs = join(nm, 'pdfjs-dist');
cpSync(join(pdfjs, 'build', 'pdf.min.mjs'), join(web, 'js', 'pdf.mjs'));
cpSync(join(pdfjs, 'build', 'pdf.worker.min.mjs'), join(web, 'js', 'pdf.worker.mjs'));
mkdirSync(join(web, 'pdf', 'wasm'), { recursive: true });
for (const f of readdirSync(join(pdfjs, 'wasm')).filter(f => /^(jbig2|openjpeg|qcms)|^LICENSE/.test(f))) cpSync(join(pdfjs, 'wasm', f), join(web, 'pdf', 'wasm', f));
cpSync(join(pdfjs, 'iccs'), join(web, 'pdf', 'iccs'), { recursive: true });
cpSync(join(pdfjs, 'LICENSE'), join(web, 'pdf', 'LICENSE.txt'));

// Tesseract for the Book reader's scanned books (loaded the first time a book has a scanned page): Tesseract.js, its
// worker, its WebAssembly build of Tesseract (SIMD, the LSTM engine only: the script and its .wasm, which it fetches
// from its worker's folder — the build with the WebAssembly inside the script fetches it as a data: URL, which the
// window's security policy refuses) and the English model, with their licences.
const ocr = join(web, 'ocr');
mkdirSync(ocr, { recursive: true });
cpSync(join(nm, 'tesseract.js', 'dist', 'tesseract.esm.min.js'), join(ocr, 'tesseract.mjs'));
cpSync(join(nm, 'tesseract.js', 'dist', 'worker.min.js'), join(ocr, 'worker.min.js'));
for (const f of ['tesseract-core-simd-lstm.js', 'tesseract-core-simd-lstm.wasm']) cpSync(join(nm, 'tesseract.js-core', f), join(ocr, f));
cpSync(join(nm, '@tesseract.js-data', 'eng', '4.0.0_best_int', 'eng.traineddata.gz'), join(ocr, 'eng.traineddata.gz'));
const LEPTONICA = `Leptonica: Copyright (C) 2001-2024 Leptonica. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:
1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following
   disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
   disclaimer in the documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL ANY CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.`;
writeFileSync(
  join(ocr, 'LICENSE.txt'),
  [
    'Tesseract.js (tesseract.mjs, worker.min.js): Apache-2.0',
    readFileSync(join(nm, 'tesseract.js', 'LICENSE.md'), 'utf8'),
    'Bundled in tesseract.mjs and worker.min.js:',
    readFileSync(join(nm, 'tesseract.js', 'dist', 'worker.min.js.LICENSE.txt'), 'utf8'),
    'tesseract.js-core (tesseract-core-simd-lstm.js and .wasm: Tesseract, with Leptonica, libpng and zlib, in WebAssembly): Apache-2.0',
    readFileSync(join(nm, 'tesseract.js-core', 'LICENSE'), 'utf8'),
    LEPTONICA,
    'libpng: the PNG Reference Library License version 2 (http://www.libpng.org/pub/png/src/libpng-LICENSE.txt). zlib: the zlib licence (https://zlib.net/zlib_license.html).',
    'eng.traineddata.gz: the English model of Tesseract (tesseract-ocr/tessdata_best, Apache-2.0, as above), packaged by @tesseract.js-data/eng (MIT).',
  ].join('\n\n'),
);

// onnxruntime-web (used by the natural voice), served by the app itself.
mkdirSync(join(web, 'voice'), { recursive: true });
const ortDir = join(nm, '@huggingface', 'transformers', 'dist');
for (const f of readdirSync(ortDir).filter(f => /^ort-wasm-simd-threaded\.jsep\.(wasm|mjs)$/.test(f))) cpSync(join(ortDir, f), join(web, 'voice', f));

// The about page, with the version, and Plymentor's licence (shown from the about and licences pages).
writeFileSync(join(web, 'about.html'), readFileSync(join(root, 'app', 'about.html'), 'utf8').replaceAll('{{version}}', APP_VERSION));
cpSync(join(root, 'LICENSE'), join(web, 'LICENSE.txt'));

// Plymentor's icon: the window's (PNG) and the one electron-builder turns into the .exe's icon.
const svg = join(root, 'app', 'assets', 'icon.svg');
mkdirSync(join(out, 'resources'), { recursive: true });
await sharp(svg, { density: 1200 }).resize(256, 256).png().toFile(join(web, 'assets', 'icon.png'));
await sharp(svg, { density: 2400 }).resize(512, 512).png().toFile(join(out, 'resources', 'icon.png'));

// The studio's logo (Studio Nox, branding/): cut out of the white-on-black original — brightness becomes opacity —
// in the app's text colour, for the dark window, the about page and the splash.
const studioLogo = await cutOut(join(root, 'branding', 'studio-nox-dark.png'), [232, 228, 220], 720);
mkdirSync(join(web, 'assets', 'brand'), { recursive: true });
writeFileSync(join(web, 'assets', 'brand', 'studio-nox.png'), studioLogo);

async function cutOut(file, [r, g, b], width) {
  const { data, info } = await sharp(file).trim({ threshold: 30 }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const pixels = info.width * info.height;
  const rgba = Buffer.alloc(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(((data[i * info.channels] - 10) * 255) / 235))); // near-black = clear
  }
  return sharp(rgba, { raw: { width: info.width, height: info.height, channels: 4 } }).resize(width).png().toBuffer();
}

// The splash the portable .exe shows while it unpacks itself (a few seconds at every start): a 24-bit BMP.
const iconShapes = readFileSync(svg, 'utf8').replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, '');
const splash = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">
  <rect width="480" height="270" fill="#161512"/>
  <g transform="translate(208 26)">${iconShapes}</g>
  <text x="240" y="130" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="28" font-weight="700" fill="#e8e4dc">Plymentor</text>
  <text x="240" y="156" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="13" fill="#9a958e">Starting…</text>
</svg>`;
const splashLogo = await sharp(studioLogo).resize(130).toBuffer();
const splashLogoHeight = (await sharp(splashLogo).metadata()).height;
const { data: rgb, info } = await sharp(Buffer.from(splash))
  .composite([{ input: splashLogo, left: 175, top: 270 - 24 - splashLogoHeight }])
  .removeAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true });
writeFileSync(join(out, 'resources', 'splash.bmp'), bmp24(rgb, info.width, info.height));

/** A 24-bit Windows bitmap from RGB pixels (rows bottom-up, in BGR order, padded to 4 bytes). */
function bmp24(pixels, width, height) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const b = Buffer.alloc(54 + row * height);
  b.write('BM', 0, 'ascii');
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10); // where the pixels start
  b.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  b.writeInt32LE(width, 18);
  b.writeInt32LE(height, 22);
  b.writeUInt16LE(1, 26); // planes
  b.writeUInt16LE(24, 28); // bits per pixel
  b.writeUInt32LE(row * height, 34);
  b.writeInt32LE(2835, 38); // 72 dpi
  b.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = ((height - 1 - y) * width + x) * 3;
      const o = 54 + y * row + x * 3;
      b[o] = pixels[i + 2];
      b[o + 1] = pixels[i + 1];
      b[o + 2] = pixels[i];
    }
  return b;
}

// ---------------------------------------------------------------------------------------------
// Bundles

const define = {
  __SOURCE_URL__: JSON.stringify(SOURCE_URL),
  __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
};
const common = { bundle: true, minify: true, sourcemap: 'linked', legalComments: 'linked', logLevel: 'warning', define };
const browser = { ...common, format: 'esm', target: 'es2022', platform: 'browser', outdir: join(web, 'js') };
// The main process: bundled CommonJS packages (ws, xterm) may call require(), and node-pty (native) is loaded from
// node_modules at run time.
const node = { ...common, platform: 'node', target: 'node22', minify: false, sourcemap: false, legalComments: 'inline' };
const requireShim = "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);";
// Packages that bundled code only tries to load, in a try/catch (debug, in electron-updater, asks for supports-color):
// nothing, in the app.
const optionalPackages = {
  name: 'optional-packages',
  setup(b) {
    b.onResolve({ filter: /^supports-color$/ }, a => ({ path: a.path, namespace: 'optional' }));
    b.onLoad({ filter: /.*/, namespace: 'optional' }, () => ({ contents: 'module.exports = null;', loader: 'js' }));
  },
};
await Promise.all([
  build({ ...browser, entryPoints: { main: join(root, 'app/js/main.js') } }),
  build({ ...browser, entryPoints: { backend: join(root, 'app/js/backend/worker.js') } }),
  // the ONNX runtime's wasm files are copied to /voice/ above
  build({ ...browser, entryPoints: { voice: join(root, 'app/js/voice/worker.js') }, external: ['onnxruntime-node', 'sharp'] }),
  // Maia's worker: onnxruntime-web's build that loads its WebAssembly (the voice's, in /voice/) instead of carrying it
  build({ ...browser, entryPoints: { maia: join(root, 'app/js/maia/worker.js') }, conditions: ['onnxruntime-web-use-extern-wasm'] }),
  // the Book reader's worker for the diagrams of scanned pages
  build({ ...browser, entryPoints: { bookscan: join(root, 'app/js/books/worker.js') } }),
  build({ ...node, format: 'esm', entryPoints: [join(root, 'desktop/main.js')], outfile: join(out, 'desktop', 'main.mjs'), external: ['electron', 'node-pty'], banner: { js: requireShim }, plugins: [optionalPackages] }),
  build({ ...node, format: 'cjs', entryPoints: [join(root, 'desktop/mcp.js')], outfile: join(out, 'desktop', 'mcp.cjs') }),
  // the game database's utility processes: unpacking and indexing, and reading it
  build({ ...node, format: 'esm', entryPoints: [join(root, 'desktop/gigabase/job.js')], outfile: join(out, 'desktop', 'gigabase-job.mjs'), banner: { js: requireShim } }),
  build({ ...node, format: 'esm', entryPoints: [join(root, 'desktop/gigabase/query.js')], outfile: join(out, 'desktop', 'gigabase-query.mjs'), banner: { js: requireShim } }),
]);
cpSync(join(root, 'desktop', 'preload.cjs'), join(out, 'desktop', 'preload.cjs'));

// The packaged app has only node-pty in node_modules: everything else the main process and the MCP server load must
// be in their bundles. (A require() that esbuild could not follow — e.g. through createRequire — would only fail in
// the packaged app.)
const shipped = name => name === 'electron' || name === 'node-pty' || name.startsWith('node-pty/') || builtinModules.includes(name.replace(/^node:/, ''));
for (const file of ['main.mjs', 'mcp.cjs', 'gigabase-job.mjs', 'gigabase-query.mjs']) {
  const code = readFileSync(join(out, 'desktop', file), 'utf8');
  const missing = [...code.matchAll(/\b(?:__)?require\d*\(\s*["']([^"'./][^"']*)["']\s*\)/g)].map(m => m[1]).filter(n => !shipped(n));
  const imports = [...code.matchAll(/^import\s.*?from\s+["']([^"'./][^"']*)["'];?$/gm)].map(m => m[1]).filter(n => !shipped(n));
  if (missing.length || imports.length) throw new Error(`build/desktop/${file} loads packages that are not in the packaged app: ${[...new Set([...missing, ...imports])].join(', ')}`);
}

const walk = dir => readdirSync(dir).flatMap(n => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const files = walk(out);
const size = files.reduce((n, f) => n + statSync(f).size, 0);
console.log(`Built ${relative(root, out)}/ in ${((Date.now() - t0) / 1000).toFixed(1)} s — ${files.length} files, ${(size / 1048576).toFixed(1)} MB.`);
