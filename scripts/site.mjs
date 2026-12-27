// The website's download buttons (docs/index.html, served by GitHub Pages at plymentor.com): the version in package.json,
// the size of its installer in release/ and of its AppImage in release/linux. Run it after publishing a release on both
// repositories (the buttons link straight to the releases' files), then commit and push docs/. Without this version's
// Linux files the Linux links stay at the version they have.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupName } from '../desktop/update-manifest.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const { size } = statSync(join(root, 'release', setupName(version))); // (fails when this version's installer is not built)
const mb = bytes => `${Math.round(bytes / 1048576)} MB`;
const fields = { version, size: mb(size) };
const appImage = join(root, 'release', 'linux', `Plymentor-${version}-x86_64.AppImage`);
const linux = existsSync(appImage);
if (linux) fields['linux-size'] = mb(statSync(appImage).size);

const page = join(root, 'docs', 'index.html');
let html = readFileSync(page, 'utf8');
html = html.replace(/releases\/download\/v[\d.]+\/Plymentor-[\d.]+-setup\.exe/g, `releases/download/v${version}/${setupName(version)}`);
if (linux)
  html = html.replace(/(plymentor-linux\/releases\/download\/)v[\d.]+\/(Plymentor-|plymentor_|plymentor-)\d+\.\d+\.\d+/g, (_m, path, name) => `${path}v${version}/${name}${version}`);
for (const [field, value] of Object.entries(fields)) html = html.replace(new RegExp(`(data-release="${field}"[^>]*>)[^<]*`, 'g'), `$1${value}`);
writeFileSync(page, html);
console.log(`docs/index.html: Plymentor ${version}, ${fields.size}${linux ? `; Linux ${fields['linux-size']}` : '; no Linux files in release/linux: its links are as they were'}`);
