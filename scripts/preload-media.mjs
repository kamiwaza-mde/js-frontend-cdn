#!/usr/bin/env node
// preload-media.mjs — seed the persistent screenshot cache from an already-built
// container, so the next `npm run fetch` / Docker build is a 100% cache hit and never
// re-downloads (and re-429s) images the running image already has.
//
// The container serves archived screenshots under {WEB_ROOT}/media, and its media.json
// lists each library's images IN THE SAME ORDER as the valid screenshot URLs declared in
// libraries.yaml. We zip those two orderings back together to recover url -> bytes and
// write them into media-cache/ (URL-keyed, the same layout fetch.mjs reads).
//
// Usage:
//   node scripts/preload-media.mjs                 # container name defaults to js-cdn
//   node scripts/preload-media.mjs my-container
//   CONTAINER=js-cdn MEDIA_PATH=/var/www/media node scripts/preload-media.mjs
//
// The container only needs to EXIST (running or stopped) — `docker cp` works on both.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'libraries.yaml');
const MEDIA_CACHE = path.join(ROOT, 'media-cache');
const CACHE_INDEX = path.join(MEDIA_CACHE, 'index.json');

const CONTAINER = process.argv[2] || process.env.CONTAINER || 'js-cdn';
const MEDIA_PATH = process.env.MEDIA_PATH || '/var/www/media';

const log = (...a) => console.log('[preload-media]', ...a);
const warn = (...a) => console.warn('[preload-media] warn:', ...a);
function fail(msg) { console.error('[preload-media] ERROR:', msg); process.exit(1); }

const urlHash = (url) => createHash('sha1').update(url).digest('hex');
async function readJsonIfExists(p) { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; } }

async function docker(args) {
  try { return (await execFileP('docker', args, { maxBuffer: 64 * 1024 * 1024 })).stdout; }
  catch (e) { throw new Error(e.stderr?.trim() || e.message); }
}

async function main() {
  // Confirm the container exists (running OR stopped).
  let exists = false;
  try {
    const out = await docker(['ps', '-a', '--filter', `name=^/${CONTAINER}$`, '--format', '{{.Names}}']);
    exists = out.split('\n').map((s) => s.trim()).includes(CONTAINER);
  } catch (e) { fail(`docker not available: ${e.message}`); }
  if (!exists) fail(`no container named "${CONTAINER}" (run/build one first, or pass a name: npm run preload-media -- <name>)`);

  // Copy the served media tree out of the container.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'js-cdn-media-'));
  const localMedia = path.join(tmp, 'media');
  try {
    // `docker cp src/. dest` copies dir *contents* but needs dest to already exist.
    await fs.mkdir(localMedia, { recursive: true });
    await docker(['cp', `${CONTAINER}:${MEDIA_PATH}/.`, localMedia]);
  } catch (e) { fail(`docker cp from ${CONTAINER}:${MEDIA_PATH} failed: ${e.message}`); }

  const served = await readJsonIfExists(path.join(localMedia, 'media.json'));
  if (!served || !Object.keys(served).length) {
    await fs.rm(tmp, { recursive: true, force: true });
    fail(`no media.json (or it's empty) in ${CONTAINER}:${MEDIA_PATH} — nothing to preload`);
  }

  // Recover the declared source URLs per library, in manifest order (skipping invalid
  // ones exactly as fetch.mjs does, so the indexes line up with media.json).
  const manifest = yaml.load(await fs.readFile(MANIFEST, 'utf8'));
  const urlsByLib = {};
  for (const lib of manifest?.libraries || []) {
    if (!Array.isArray(lib.screenshots)) continue;
    urlsByLib[lib.name] = lib.screenshots
      .map((raw) => (typeof raw === 'string' ? raw : raw?.url || raw?.src))
      .filter((u) => u && /^https?:/i.test(u));
  }

  const index = (await readJsonIfExists(CACHE_INDEX)) || {};
  await fs.mkdir(MEDIA_CACHE, { recursive: true });
  let added = 0, skipped = 0, already = 0;

  for (const [libName, recs] of Object.entries(served)) {
    const urls = urlsByLib[libName];
    if (!urls) { warn(`${libName}: served but not declared in libraries.yaml — skipped`); skipped += recs.length; continue; }
    if (urls.length !== recs.length) {
      warn(`${libName}: manifest has ${urls.length} url(s) but container served ${recs.length} — order may not align, skipping to stay safe`);
      skipped += recs.length; continue;
    }
    for (let i = 0; i < recs.length; i++) {
      const url = urls[i];
      const rel = String(recs[i].src || '').replace(/^\/media\//, '');
      const srcFile = path.join(localMedia, rel);
      let buf;
      try { buf = await fs.readFile(srcFile); }
      catch { warn(`${libName}[${i}]: served file ${rel} not found in copy — skipped`); skipped++; continue; }
      if (index[url] && await fs.access(path.join(MEDIA_CACHE, index[url].file)).then(() => true, () => false)) {
        already++; continue;   // already cached
      }
      const ext = path.extname(rel) || '.png';
      const file = `${urlHash(url)}${ext}`;
      await fs.writeFile(path.join(MEDIA_CACHE, file), buf);
      index[url] = { file, ct: '' };
      added++;
    }
  }

  await fs.writeFile(CACHE_INDEX, JSON.stringify(index, null, 2) + '\n');
  await fs.rm(tmp, { recursive: true, force: true });
  log(`cache seeded from "${CONTAINER}": ${added} added, ${already} already cached, ${skipped} skipped → ${MEDIA_CACHE}`);
}

main().catch((e) => fail(e.stack || e.message || String(e)));
