#!/usr/bin/env node
// fetch.mjs — builder pipeline for the offline pseudo-CDN (full-closure mode).
//
// Reads libraries.yaml, resolves each root library, then recursively resolves its
// entire runtime dependency closure (dependencies + non-optional peerDependencies)
// against registry.npmjs.org. Downloads every tarball, verifies its SRI integrity,
// extracts it into srv/npm/{name}@{version}/, maintains @latest aliases for the root
// libraries, writes a reproducible lockfile (with the dependency graph), and
// regenerates the catalog + per-library import maps.
//
// This is the ONLY step that needs internet. Runs in the Docker builder stage.
//
// Usage:
//   node scripts/fetch.mjs            # reproduce exactly from the lockfile if present
//   node scripts/fetch.mjs --update   # re-resolve the whole closure from the manifest
//
// Requires: js-yaml, semver, and the system `tar` binary.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import semver from 'semver';
import { buildCatalog } from './build-catalog.mjs';

const execFileP = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'libraries.yaml');
const LOCKFILE = path.join(ROOT, 'libraries.lock.json');
const SRV = path.join(ROOT, 'srv');
const NPM_DIR = path.join(SRV, 'npm');
const MEDIA_DIR = path.join(SRV, 'media');
// Persistent screenshot cache, keyed by source URL. Lives OUTSIDE srv/ (which is
// gitignored build output, wiped every rebuild) so downloaded images survive across
// builds — only cache misses hit the network. Commit it for fully offline/reproducible
// builds. See scripts/preload-media.mjs to seed it from an existing container.
const MEDIA_CACHE = path.join(ROOT, 'media-cache');
const CACHE_INDEX = path.join(MEDIA_CACHE, 'index.json');
// Cap per-screenshot download size so a stray large asset can't bloat the image.
const MAX_IMG_BYTES = Number(process.env.MAX_IMG_BYTES || 5_000_000);
// Descriptive User-Agent for screenshot downloads. Some hosts (e.g. Wikimedia) refuse or
// throttle requests without one; a blank/default UA gets 403/429.
const IMG_UA = process.env.IMG_UA || 'js-frontend-cdn/1.0 (offline library CDN build)';
const REGISTRY = process.env.NPM_REGISTRY || 'https://registry.npmjs.org';
const UPDATE = process.argv.includes('--update');
const DOWNLOAD_CONCURRENCY = Number(process.env.DOWNLOAD_CONCURRENCY || 8);
// Include non-optional peerDependencies in the closure (needed so ESM libs like
// @xyflow/react resolve react/react-dom without a bundler). Set PEERS=0 to skip.
const INCLUDE_PEERS = process.env.PEERS !== '0';

function log(...a) { console.log('[fetch]', ...a); }
function warn(...a) { console.warn('[fetch] warn:', ...a); }
function fail(msg) { console.error('[fetch] ERROR:', msg); process.exit(1); }

function pkgDir(name, version) { return path.join(NPM_DIR, `${name}@${version}`); }
function baseName(name) { return name.startsWith('@') ? name.split('/')[1] : name; }

function semverCmp(a, b) {
  const va = semver.coerce(a), vb = semver.coerce(b);
  if (va && vb) return semver.compare(va, vb);
  return a.localeCompare(b);
}

async function readJsonIfExists(p) {
  try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; }
}

// Cache packument PROMISES so concurrent callers share one request per package.
const packumentCache = new Map();
function getPackument(name) {
  if (packumentCache.has(name)) return packumentCache.get(name);
  const p = (async () => {
    // Full packument (not abbreviated) so we get the `time` map for publish dates.
    const res = await fetch(`${REGISTRY}/${name}`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`registry lookup failed for "${name}": HTTP ${res.status}`);
    return res.json();
  })();
  packumentCache.set(name, p);
  return p;
}

// Resolve a dependency range to a concrete published version. Returns null for specs
// we cannot mirror from the registry (git/url/workspace/file/npm-alias).
async function resolveVersion(name, range, pack) {
  const r = (range || '').trim();
  if (r === '' || r === '*' || r === 'latest' || r === 'x') {
    return pack['dist-tags'] && pack['dist-tags'].latest;
  }
  if (pack['dist-tags'] && pack['dist-tags'][r]) return pack['dist-tags'][r]; // named tag
  if (semver.valid(r)) return r;                                             // exact
  if (/^(npm:|git|github:|file:|link:|workspace:|https?:)/i.test(r)) return null;
  if (semver.validRange(r, { loose: true })) {
    const versions = Object.keys(pack.versions || {});
    const best = semver.maxSatisfying(versions, r, { loose: true, includePrerelease: false })
      || semver.maxSatisfying(versions, r, { loose: true, includePrerelease: true });
    return best || null;
  }
  return null;
}

// ---- Closure resolution -------------------------------------------------------
// nodes: key "name@version" -> { name, version, tarball, integrity, publishDate,
//                                dependencies: { depName: resolvedVersion } }
const nodes = new Map();
const versionCache = new Map(); // "name\x00range" -> resolved version | null

function childDeps(vmeta) {
  const deps = { ...(vmeta.dependencies || {}) };
  if (INCLUDE_PEERS && vmeta.peerDependencies) {
    const meta = vmeta.peerDependenciesMeta || {};
    for (const [n, r] of Object.entries(vmeta.peerDependencies)) {
      if (meta[n] && meta[n].optional) continue; // consumer-supplied optional peer
      if (!(n in deps)) deps[n] = r;
    }
  }
  return deps;
}

// Resolve (name, range) -> concrete version (cached). Read-only; safe to run
// concurrently. Returns null for specs we cannot mirror from the registry.
async function resolveCached(name, range) {
  const rk = `${name}\x00${range}`;
  if (versionCache.has(rk)) return versionCache.get(rk);
  let version = null;
  try {
    const pack = await getPackument(name);
    version = await resolveVersion(name, range, pack);
    if (!version) warn(`cannot resolve ${name}@${range} (unsupported spec) — skipped`);
  } catch (e) { warn(String(e.message || e)); }
  versionCache.set(rk, version);
  return version;
}

// Ensure a concrete package is in `nodes`, recursing into its dependency tree.
// Cycle-safe: the node is registered BEFORE recursion, and the guard is the
// resolved name@version key, so a cyclic dependency short-circuits immediately.
// Recursion is sequential (no in-flight promise sharing) to stay race-free.
async function ensurePackage(name, version) {
  const key = `${name}@${version}`;
  if (nodes.has(key)) return;
  let pack;
  try { pack = await getPackument(name); }
  catch (e) { warn(String(e.message || e)); return; }
  const vmeta = (pack.versions && pack.versions[version]) || {};
  const dist = vmeta.dist || {};
  if (!dist.tarball || !dist.integrity) { warn(`no tarball/integrity for ${key} — skipped`); return; }

  const node = {
    name, version, tarball: dist.tarball, integrity: dist.integrity,
    publishDate: (pack.time && pack.time[version]) || null, dependencies: {},
  };
  nodes.set(key, node); // register before recursing so cycles terminate

  // Resolve child versions (parallel, read-only), then recurse sequentially.
  const deps = childDeps(vmeta);
  const resolved = await Promise.all(
    Object.entries(deps).map(async ([dn, dr]) => [dn, await resolveCached(dn, dr)]),
  );
  for (const [dn, dv] of resolved) if (dv) node.dependencies[dn] = dv;
  for (const [dn, dv] of resolved) if (dv) await ensurePackage(dn, dv);
}

// ---- Download & extract -------------------------------------------------------
function verifyIntegrity(bytes, integrity, label) {
  const [algo, expected] = integrity.split('-', 2);
  if (!algo || !expected) fail(`malformed integrity for ${label}: "${integrity}"`);
  const actual = createHash(algo).update(bytes).digest('base64');
  if (actual !== expected) {
    fail(`integrity mismatch for ${label}\n  expected ${algo}-${expected}\n  actual   ${algo}-${actual}`);
  }
}

async function downloadAndExtract(node, prune) {
  const { name, version, tarball, integrity } = node;
  const dest = pkgDir(name, version);
  const label = `${name}@${version}`;

  const res = await fetch(tarball);
  if (!res.ok) fail(`tarball download failed for ${label}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  verifyIntegrity(bytes, integrity, label);

  await fs.rm(dest, { recursive: true, force: true });
  await fs.mkdir(dest, { recursive: true });
  const tmp = path.join(os.tmpdir(), `cdn-${name.replace(/[^\w]/g, '_')}-${version}.tgz`);
  await fs.writeFile(tmp, bytes);
  try {
    await execFileP('tar', ['-xzf', tmp, '-C', dest, '--strip-components=1']);
  } finally {
    await fs.rm(tmp, { force: true });
  }
  if (prune === 'dist') await pruneToDist(dest);
}

async function pruneToDist(dest) {
  const keep = new Set(['dist', 'umd', 'esm', 'lib', 'build', 'package.json', 'LICENSE', 'LICENSE.md', 'README.md']);
  for (const ent of await fs.readdir(dest)) {
    if (!keep.has(ent)) await fs.rm(path.join(dest, ent), { recursive: true, force: true });
  }
}

// ---- Screenshots ----------------------------------------------------------------
// Libraries can declare `screenshots` in the manifest (URLs to images on the project's
// site/repo showcasing the rendered component). The running server is offline, so we
// download them here (network stage) and archive them under srv/media/{slug}/, then
// record a name -> [{src, caption, alt}] map in srv/media/media.json for the catalog.
// Best-effort: an unreachable/oversized/non-image URL is warned and skipped, never fatal.
const IMG_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/svg+xml': '.svg',
};
function mediaSlug(name) { return name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, ''); }
function extFromUrl(u) {
  const m = u.split(/[?#]/)[0].match(/\.(png|jpe?g|webp|gif|svg)$/i);
  return m ? '.' + m[1].toLowerCase().replace('jpeg', 'jpg') : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Fetch an image with a descriptive UA, retrying with backoff on a transient throttle
// (429) / unavailable (503) — some hosts (e.g. Wikimedia) throttle bursts. Honors a
// numeric Retry-After when present.
async function fetchImage(url) {
  const opts = { redirect: 'follow', headers: { 'User-Agent': IMG_UA, Accept: 'image/*' } };
  const backoff = [1000, 2500, 5000, 9000];
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, opts);
    if ((res.status !== 429 && res.status !== 503) || attempt >= backoff.length) return res;
    const ra = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 15000) : backoff[attempt]);
  }
}

const urlHash = (url) => createHash('sha1').update(url).digest('hex');
async function fileExists(p) { try { await fs.access(p); return true; } catch { return false; } }

// Read a screenshot's bytes: from the persistent cache on a hit, otherwise download
// once (validating type/size) and populate the cache. Returns {buf, ext} or null on a
// miss that also failed to download. Mutates `index`/sets `stats` for reporting.
async function getScreenshot(url, index, stats) {
  const cached = index[url];
  if (cached) {
    const p = path.join(MEDIA_CACHE, cached.file);
    if (await fileExists(p)) {
      stats.hits++;
      return { buf: await fs.readFile(p), ext: path.extname(cached.file) || '.png' };
    }
    // Index entry with a missing file (cache pruned) — fall through and re-fetch.
  }
  await sleep(300);                       // be polite — avoid tripping host rate limits
  const res = await fetchImage(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ct && !ct.startsWith('image/')) throw new Error(`not an image (${ct})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMG_BYTES) throw new Error(`too large (${buf.length} bytes > ${MAX_IMG_BYTES})`);
  const ext = IMG_EXT[ct] || extFromUrl(url) || '.png';
  const file = `${urlHash(url)}${ext}`;
  await fs.mkdir(MEDIA_CACHE, { recursive: true });
  await fs.writeFile(path.join(MEDIA_CACHE, file), buf);
  index[url] = { file, ct: ct || '' };
  stats.fetched++;
  stats.dirty = true;
  return { buf, ext };
}

async function downloadScreenshots(libs) {
  await fs.rm(MEDIA_DIR, { recursive: true, force: true });
  const withShots = libs.filter((l) => Array.isArray(l.screenshots) && l.screenshots.length);
  if (!withShots.length) return {};
  // URL-keyed cache: only misses touch the network, so a rebuild won't re-pull (and
  // re-429) images we already have.
  const index = (await readJsonIfExists(CACHE_INDEX)) || {};
  const stats = { hits: 0, fetched: 0, failed: 0, dirty: false };
  log(`resolving screenshots for ${withShots.length} librar${withShots.length === 1 ? 'y' : 'ies'} (cache: ${MEDIA_CACHE})…`);
  const media = {};
  for (const lib of withShots) {
    const slug = mediaSlug(lib.name);
    const dir = path.join(MEDIA_DIR, slug);
    const recs = [];
    for (const raw of lib.screenshots) {
      const entry = typeof raw === 'string' ? { url: raw } : (raw || {});
      const url = entry.url || entry.src;
      if (!url || !/^https?:/i.test(url)) { warn(`screenshot for ${lib.name}: missing/invalid url — skipped`); continue; }
      let img;
      try {
        img = await getScreenshot(url, index, stats);
      } catch (e) { warn(`screenshot for ${lib.name} (${url}): ${e.message || e} — skipped`); stats.failed++; continue; }
      await fs.mkdir(dir, { recursive: true });
      const file = `${recs.length}${img.ext}`;
      await fs.writeFile(path.join(dir, file), img.buf);
      recs.push({
        src: `/media/${slug}/${file}`,
        caption: entry.caption || entry.alt || '',
        alt: entry.alt || entry.caption || `${lib.name} screenshot`,
      });
    }
    if (recs.length) media[lib.name] = recs;
  }
  if (stats.dirty) { await fs.mkdir(MEDIA_CACHE, { recursive: true }); await fs.writeFile(CACHE_INDEX, JSON.stringify(index, null, 2) + '\n'); }
  await fs.mkdir(MEDIA_DIR, { recursive: true });
  await fs.writeFile(path.join(MEDIA_DIR, 'media.json'), JSON.stringify(media, null, 2) + '\n');
  const n = Object.values(media).reduce((a, r) => a + r.length, 0);
  log(`screenshots: ${n} image(s) under /media — ${stats.hits} from cache, ${stats.fetched} downloaded, ${stats.failed} failed`);
  return media;
}

// Run async tasks with a fixed concurrency limit.
async function pool(items, limit, worker) {
  let i = 0, done = 0;
  const total = items.length;
  async function run() {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx], idx);
      done++;
      if (done % 25 === 0 || done === total) log(`  …extracted ${done}/${total}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

async function writeLatestAlias(name, versions) {
  const newest = [...versions].sort(semverCmp).at(-1);
  const aliasPath = pkgDir(name, 'latest');
  await fs.rm(aliasPath, { recursive: true, force: true });
  await fs.mkdir(path.dirname(aliasPath), { recursive: true });
  await fs.symlink(`${baseName(name)}@${newest}`, aliasPath, 'dir');
  log(`alias ${name}@latest -> ${name}@${newest}`);
}

// Record each root's latest published version + its publish date, as of build time.
// Purely INFORMATIONAL — the newer package is not downloaded or archived — so a CDN
// consumer can see the pinned version is behind and ask the admin to re-pin + rebuild.
// Best-effort: a registry hiccup just omits the info; it never fails the build.
async function collectLatest(rootNames) {
  const byName = {};
  await Promise.all([...rootNames].map(async (name) => {
    try {
      const pack = await getPackument(name);              // cached; reused from resolution
      const version = pack['dist-tags'] && pack['dist-tags'].latest;
      if (!version) return;
      byName[name] = { version, date: (pack.time && pack.time[version]) || null };
    } catch (e) { warn(`latest-version check failed for ${name}: ${e.message || e}`); }
  }));
  return byName;
}

async function main() {
  const manifestRaw = await fs.readFile(MANIFEST, 'utf8').catch(() => fail(`cannot read ${MANIFEST}`));
  const manifest = yaml.load(manifestRaw);
  const libs = (manifest && manifest.libraries) || [];
  if (!libs.length) fail('no libraries in manifest');

  await fs.mkdir(NPM_DIR, { recursive: true });
  const pruneByName = new Map(libs.filter((l) => l.prune).map((l) => [l.name, l.prune]));

  const prevLock = (await readJsonIfExists(LOCKFILE)) || {};
  const haveLock = prevLock.packages && Object.keys(prevLock.packages).length;

  let lockPackages, roots;
  if (!UPDATE && haveLock) {
    // Reproducible path: download exactly the locked closure, no re-resolution.
    log(`using lockfile (${Object.keys(prevLock.packages).length} packages) — pass --update to re-resolve`);
    lockPackages = prevLock.packages;
    roots = prevLock.roots || [];
    for (const [key, n] of Object.entries(lockPackages)) nodes.set(key, n);
  } else {
    // Resolve the full closure from the manifest roots.
    log(`resolving dependency closure for ${libs.length} root libraries (peers ${INCLUDE_PEERS ? 'included' : 'excluded'})…`);
    roots = [];
    for (const lib of libs) {
      const { name, versions = [] } = lib;
      if (!name || !versions.length) fail(`invalid manifest entry: ${JSON.stringify(lib)}`);
      for (const spec of versions) {
        const version = await resolveCached(name, spec);
        if (!version) fail(`cannot resolve root ${name}@${spec}`);
        await ensurePackage(name, version);
        roots.push(`${name}@${version}`);
      }
    }
    lockPackages = Object.fromEntries([...nodes.entries()].sort((a, b) => a[0].localeCompare(b[0])));
    log(`closure resolved: ${Object.keys(lockPackages).length} packages from ${roots.length} roots`);
  }

  // Download + extract everything (root prune flags applied by name).
  const all = [...nodes.values()];
  log(`downloading + extracting ${all.length} packages (concurrency ${DOWNLOAD_CONCURRENCY})…`);
  await pool(all, DOWNLOAD_CONCURRENCY, (node) => downloadAndExtract(node, pruneByName.get(node.name)));

  // @latest aliases for the root libraries only.
  const rootVersionsByName = new Map();
  for (const key of roots) {
    const n = nodes.get(key); if (!n) continue;
    if (!rootVersionsByName.has(n.name)) rootVersionsByName.set(n.name, []);
    rootVersionsByName.get(n.name).push(n.version);
  }
  for (const [name, versions] of rootVersionsByName) await writeLatestAlias(name, versions);

  // Write the lockfile (graph included so import maps regenerate offline).
  const lock = { roots: [...roots].sort(), packages: lockPackages };
  await fs.writeFile(LOCKFILE, JSON.stringify(lock, null, 2) + '\n');
  log(`wrote lockfile: ${roots.length} roots / ${Object.keys(lockPackages).length} packages`);

  // Informational "latest on npm" per root, captured now (build time).
  const rootNames = new Set(roots.map((k) => k.slice(0, k.lastIndexOf('@'))));
  log(`checking latest published version for ${rootNames.size} roots…`);
  const latest = {
    checkedAt: process.env.BUILD_TIMESTAMP || process.env.SCAN_TIMESTAMP || new Date().toISOString(),
    byName: await collectLatest(rootNames),
  };
  log(`latest-version info captured for ${Object.keys(latest.byName).length}/${rootNames.size} roots`);

  // Screenshots: download + archive under /media (best-effort), for the catalog + UI.
  const media = await downloadScreenshots(libs);

  await buildCatalog({ srvDir: SRV, lock, latest, media });
  log('done.');
}

main().catch((e) => fail(e && e.stack ? e.stack : String(e)));
