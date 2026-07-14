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

  await buildCatalog({ srvDir: SRV, lock });
  log('done.');
}

main().catch((e) => fail(e && e.stack ? e.stack : String(e)));
