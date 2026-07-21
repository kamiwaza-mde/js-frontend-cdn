#!/usr/bin/env node
// build-catalog.mjs — generate srv/catalog/index.json + per-library import maps.
//
// The archive now contains the FULL dependency closure of every root library. This
// script:
//   * enumerates every extracted package (roots + dependencies),
//   * records description/keywords/homepage + per-version publishDate/tarballIntegrity/
//     fileCount and detected UMD/ESM/CSS entry points (each with a per-file SRI hash),
//   * marks which libraries are manifest "roots" vs pulled-in dependencies,
//   * for each root version, generates an import map (with `scopes` for diamond
//     version conflicts) so no-bundler ESM resolves entirely from this archive.
//
// Callable programmatically (buildCatalog) or standalone: node scripts/build-catalog.mjs

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'libraries.yaml');
const norm = (p) => String(p).replace(/^\.?\//, '');

// Subresource Integrity (SRI) for a single file's bytes. This is the per-FILE hash a
// consumer pastes into <script integrity=…>/<link integrity=…> — distinct from the
// tarball integrity (which hashes the whole .tgz and is provenance-only, useless as a
// per-file SRI). SHA-384 is the SRI spec's recommended default.
function sriOf(buf, algo = 'sha384') {
  return `${algo}-${createHash(algo).update(buf).digest('base64')}`;
}
async function fileSri(dir, rel) {
  if (!rel) return null;
  try { return sriOf(await fs.readFile(path.join(dir, rel))); } catch { return null; }
}

async function readJson(p) {
  try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; }
}
async function exists(p) { try { await fs.access(p); return true; } catch { return false; } }
async function countFiles(dir) {
  let n = 0;
  for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) n += await countFiles(path.join(dir, ent.name));
    else n += 1;
  }
  return n;
}

const KNOWN_GLOBALS = {
  leaflet: 'L', d3: 'd3', cytoscape: 'cytoscape', 'vis-network': 'vis',
  'chart.js': 'Chart', papaparse: 'Papa', xlsx: 'XLSX', exceljs: 'ExcelJS',
  dexie: 'Dexie', recharts: 'Recharts', 'maplibre-gl': 'maplibregl',
  'pdf-lib': 'PDFLib', 'pdfjs-dist': 'pdfjsLib', elkjs: 'ELK',
};

function baseName(name) { return name.startsWith('@') ? name.split('/')[1] : name; }

// Normalize a package's license to an SPDX-ish string. npm's canonical form is a
// string (`"MIT"`), but older packages use `license: { type }` or the deprecated
// `licenses: [{ type }, …]` array — read all three so nothing shows up unlicensed.
function licenseOf(pkg) {
  const one = (l) => (typeof l === 'string' ? l : (l && typeof l === 'object' && typeof l.type === 'string' ? l.type : ''));
  if (typeof pkg.license === 'string') return pkg.license;
  const s = one(pkg.license);
  if (s) return s;
  if (Array.isArray(pkg.licenses)) {
    const types = pkg.licenses.map(one).filter(Boolean);
    if (types.length) return types.length > 1 ? types.join(' OR ') : types[0];
  }
  return '';
}

// Extract a readable summary from a package's README (npm's `description` field is
// often a terse one-liner; the real prose lives in the README). Returns the README's
// relative path and a plain-text first-paragraph summary.
async function readmeInfo(dir) {
  const rel = await probe(dir, ['.'], ['README.md', 'readme.md', 'README.markdown', 'Readme.md', 'README']);
  if (!rel) return { readme: null, summary: '' };
  let txt = '';
  try { txt = (await fs.readFile(path.join(dir, rel), 'utf8')).slice(0, 20000); }
  catch { return { readme: rel, summary: '' }; }
  txt = txt.replace(/```[\s\S]*?```/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ');
  const para = [];
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { if (para.length) break; else continue; }        // paragraph break
    if (/^#{1,6}\s/.test(line)) { if (para.length) break; continue; } // heading
    if (/^!\[|^\[!\[|^\[\s*!\[/.test(line)) continue;            // images / badges
    if (/^[-=*_]{3,}$/.test(line)) continue;                     // rule
    if (/^[|>]/.test(line)) continue;                            // table / quote
    para.push(line);
  }
  let s = para.join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')       // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')    // links -> text
    .replace(/[`*_#>]/g, '')                    // markdown marks
    .replace(/\s+/g, ' ').trim();
  if (s.length > 340) s = s.slice(0, 337).replace(/\s+\S*$/, '') + '…';
  return { readme: rel, summary: s };
}

// ESM entry from package.json fields / exports.
function esmEntry(pkg) {
  if (typeof pkg.module === 'string') return pkg.module;
  const exp = pkg.exports;
  if (exp && typeof exp === 'object') {
    const root = exp['.'] || exp;
    if (root && typeof root === 'object') {
      const im = root.import;
      if (typeof im === 'string') return im;
      if (im && typeof im === 'object' && typeof im.default === 'string') return im.default;
    }
  }
  return null;
}

// A best-effort "importable" entry for import maps: ESM if available, else main,
// else exports default, else index.js.
function importEntry(pkg) {
  const esm = esmEntry(pkg);
  if (esm) return norm(esm);
  if (typeof pkg.main === 'string') return norm(pkg.main);
  const exp = pkg.exports;
  if (exp && typeof exp === 'object') {
    const root = exp['.'] || exp;
    if (typeof root === 'string') return norm(root);
    if (root && typeof root === 'object') {
      const d = root.default || root.require || root.node;
      if (typeof d === 'string') return norm(d);
    }
  }
  return 'index.js';
}

function umdField(pkg) {
  if (typeof pkg.unpkg === 'string') return pkg.unpkg;
  if (typeof pkg.jsdelivr === 'string') return pkg.jsdelivr;
  if (typeof pkg.browser === 'string') return pkg.browser;
  return null;
}

async function probe(dir, subdirs, candidates) {
  const want = candidates.map((c) => c.toLowerCase());
  for (const sub of subdirs) {
    const abs = sub === '.' ? dir : path.join(dir, sub);
    let listing;
    try { listing = await fs.readdir(abs); } catch { continue; }
    const byLower = new Map(listing.map((f) => [f.toLowerCase(), f]));
    for (const w of want) {
      if (byLower.has(w)) return (sub === '.' ? '' : sub + '/') + byLower.get(w);
    }
  }
  return null;
}

const PKG_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
function bareImports(src) {
  const out = new Set();
  const re = /(?:import|export)\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const spec = m[1] || m[2];
    if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    // Validate it looks like a real package name — filters false positives from
    // scanning minified code (template literals, string fragments, etc.).
    if (PKG_NAME_RE.test(name)) out.add(name);
  }
  return [...out];
}

// Heuristic minified check: filename marker, or a large average line length
// (minified bundles pack everything onto one/few very long lines).
async function isMinified(dir, rel) {
  if (!rel) return false;
  if (/[.-]min\.(js|css|mjs)$/i.test(rel)) return true;
  try {
    const fd = await fs.open(path.join(dir, rel));
    try {
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
      const sample = buf.subarray(0, bytesRead);
      let lines = 1;
      for (let i = 0; i < sample.length; i++) if (sample[i] === 10) lines++;
      return bytesRead / lines > 200;
    } finally { await fd.close(); }
  } catch { return false; }
}

async function detectEntryPoints(dir, name, pkg, archivedNames) {
  const ep = {
    umd: null, umdGlobal: null, umdMinified: false, umdSri: null,
    esm: null, esmMinified: false, esmSri: null, css: null, cssMinified: false, cssSri: null,
    unresolvedBareImports: [],
  };
  const base = baseName(name);

  const field = umdField(pkg);
  if (field && (await exists(path.join(dir, norm(field))))) {
    ep.umd = norm(field);
  } else {
    ep.umd = await probe(dir, ['.', 'dist', 'umd', 'dist/umd', 'build'], [
      `${base}.min.js`, `${base}.production.min.js`, `${base}.umd.min.js`,
      `${base}.umd.js`, `${base}.js`, 'index.umd.js', 'index.min.js',
    ]);
  }
  if (ep.umd) {
    ep.umdGlobal = KNOWN_GLOBALS[name] || null;
    ep.umdMinified = await isMinified(dir, ep.umd);
    ep.umdSri = await fileSri(dir, ep.umd);
  }

  if (typeof pkg.style === 'string' && (await exists(path.join(dir, norm(pkg.style))))) {
    ep.css = norm(pkg.style);
  } else {
    ep.css = await probe(dir, ['.', 'dist'], [`${base}.css`, `${base}.min.css`, 'style.css', 'styles.css']);
  }
  if (ep.css) { ep.cssMinified = await isMinified(dir, ep.css); ep.cssSri = await fileSri(dir, ep.css); }

  let esm = esmEntry(pkg);
  if (!esm || !(await exists(path.join(dir, norm(esm))))) {
    esm = await probe(dir, ['.', 'dist', 'esm', 'dist/esm'], [
      `${base}.esm.js`, `${base}-src.esm.js`, `${base}.mjs`, `${base}.module.js`,
      'index.mjs', 'index.esm.js',
    ]);
  }
  if (esm && (await exists(path.join(dir, norm(esm))))) {
    ep.esm = norm(esm);
    ep.esmMinified = await isMinified(dir, ep.esm);
    ep.esmSri = await fileSri(dir, ep.esm);
    try {
      const stat = await fs.stat(path.join(dir, ep.esm));
      if (stat.size < 2_000_000) {
        const src = await fs.readFile(path.join(dir, ep.esm), 'utf8');
        ep.unresolvedBareImports = bareImports(src).filter((n) => !archivedNames.has(n));
      }
    } catch { /* ignore */ }
  }
  return ep;
}

// Build an import map for one or more roots, walking the dependency graph in
// `packages`. Uses `imports` for the default (highest) version of each name and
// `scopes` to pin the specific versions that individual packages require (diamond
// conflicts). Passing several roots (e.g. a plugin + its runtime + required plugins)
// yields a single map whose closure covers them all.
function buildImportMap(rootKeys, packages, entryByKey) {
  const roots = Array.isArray(rootKeys) ? rootKeys : [rootKeys];
  const url = (name, ver) => `/npm/${name}@${ver}/${entryByKey.get(`${name}@${ver}`) || 'index.js'}`;
  const dir = (name, ver) => `/npm/${name}@${ver}/`;

  // Collect the closure reachable from the roots.
  const closure = new Set();
  const stack = [...roots];
  while (stack.length) {
    const key = stack.pop();
    if (closure.has(key) || !packages[key]) continue;
    closure.add(key);
    for (const [dn, dv] of Object.entries(packages[key].dependencies || {})) {
      stack.push(`${dn}@${dv}`);
    }
  }

  // Default version per name = highest present in the closure.
  const defaultVer = new Map();
  for (const key of closure) {
    const { name, version } = packages[key];
    const cur = defaultVer.get(name);
    if (!cur || compareVer(version, cur) > 0) defaultVer.set(name, version);
  }

  const imports = {};
  for (const [name, ver] of defaultVer) {
    imports[name] = url(name, ver);
    imports[`${name}/`] = dir(name, ver);
  }

  // Scopes: when a package in the closure needs a non-default version of a dep.
  const scopes = {};
  for (const key of closure) {
    const { name, version, dependencies = {} } = packages[key];
    for (const [dn, dv] of Object.entries(dependencies)) {
      if (defaultVer.get(dn) === dv) continue;
      const scope = dir(name, version);
      (scopes[scope] ||= {})[dn] = url(dn, dv);
      scopes[scope][`${dn}/`] = dir(dn, dv);
    }
  }

  const map = { imports };
  if (Object.keys(scopes).length) map.scopes = scopes;
  return map;
}

function compareVer(a, b) {
  const pa = a.split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
}

// Every package key reachable from a root (the root included), via the lock graph.
function closureKeys(rootKey, packages) {
  const seen = new Set();
  const stack = [rootKey];
  while (stack.length) {
    const key = stack.pop();
    if (seen.has(key) || !packages[key]) continue;
    seen.add(key);
    for (const [dn, dv] of Object.entries(packages[key].dependencies || {})) stack.push(`${dn}@${dv}`);
  }
  return seen;
}

// Curated per-library metadata from the manifest, keyed by package name.
//   name -> { tags: string[], related: [{ name, kind }], plugin: {…}|null }
function curatedFromManifest(manifest) {
  const map = new Map();
  for (const lib of (manifest && manifest.libraries) || []) {
    if (!lib || !lib.name) continue;
    const tags = Array.isArray(lib.tags) ? lib.tags.filter((t) => typeof t === 'string') : [];
    const related = Array.isArray(lib.related)
      ? lib.related.filter((r) => r && typeof r.name === 'string')
        .map((r) => ({ name: r.name, kind: typeof r.kind === 'string' ? r.kind : 'companion' }))
      : [];
    let plugin = null;
    const p = lib.plugin;
    if (p && typeof p === 'object' && typeof p.runtime === 'string') {
      plugin = {
        runtime: p.runtime,
        requires: Array.isArray(p.requires) ? p.requires.filter((x) => typeof x === 'string') : [],
        css: Array.isArray(p.css) ? p.css.filter((x) => typeof x === 'string') : [],
        umd: typeof p.umd === 'string' ? p.umd : null,
        esm: typeof p.esm === 'string' ? p.esm : null,
      };
    }
    if (tags.length || related.length || plugin) map.set(lib.name, { tags, related, plugin });
  }
  return map;
}

// Add a related edge to `name` if not already present (by target name). Creates a
// bare curated record when the target has no manifest metadata of its own.
function addRelated(curated, name, rel) {
  let e = curated.get(name);
  if (!e) { e = { tags: [], related: [], plugin: null }; curated.set(name, e); }
  if (!e.related.some((r) => r.name === rel.name)) e.related.push(rel);
}

// Derive plugin<->runtime and plugin->requires related edges from `plugin` metadata
// so "Plugins & related" is maintained automatically in both directions.
function derivePluginRelations(curated) {
  for (const [name, meta] of [...curated]) {
    const pl = meta.plugin;
    if (!pl) continue;
    if (pl.runtime) {
      addRelated(curated, name, { name: pl.runtime, kind: 'base' });
      addRelated(curated, pl.runtime, { name, kind: 'plugin' });
    }
    for (const req of pl.requires) addRelated(curated, name, { name: req, kind: 'requires' });
  }
}

export async function buildCatalog({ srvDir, lock, manifest, latest, media }) {
  const NPM_DIR = path.join(srvDir, 'npm');
  const CATALOG_DIR = path.join(srvDir, 'catalog');
  lock = lock || (await readJson(path.join(ROOT, 'libraries.lock.json'))) || {};
  // Screenshots archived by fetch.mjs under srv/media (name -> [{src,caption,alt}]).
  // Prefer the map passed in; fall back to media.json on disk (standalone catalog runs).
  media = media || (await readJson(path.join(srvDir, 'media', 'media.json'))) || {};
  if (!manifest) {
    try { manifest = yaml.load(await fs.readFile(MANIFEST, 'utf8')); } catch { manifest = null; }
  }
  const curated = curatedFromManifest(manifest);
  derivePluginRelations(curated);
  const packages = lock.packages || {};
  const rootKeys = new Set(lock.roots || []);
  const rootNames = new Set([...rootKeys].map((k) => k.slice(0, k.lastIndexOf('@'))));

  // Enumerate real package dirs (skip @latest symlinks).
  const entries = await fs.readdir(NPM_DIR, { withFileTypes: true }).catch(() => []);
  const archivedNames = new Set();
  const dirs = []; // { name, version, dir }

  async function collect(prefix, dirents, base) {
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory() && d.name.startsWith('@') && !prefix) {
        const sub = await fs.readdir(path.join(base, d.name), { withFileTypes: true });
        await collect(d.name + '/', sub, path.join(base, d.name));
        continue;
      }
      if (!d.isDirectory()) continue;
      const at = d.name.lastIndexOf('@');
      if (at <= 0) continue;
      const name = prefix + d.name.slice(0, at);
      const version = d.name.slice(at + 1);
      if (version === 'latest') continue;
      archivedNames.add(name);
      dirs.push({ name, version, dir: path.join(base, d.name) });
    }
  }
  await collect('', entries, NPM_DIR);

  // Read every package.json once; compute import-map entry per package.
  const pkgByKey = new Map();
  const entryByKey = new Map();
  for (const { name, version, dir } of dirs) {
    const pkg = (await readJson(path.join(dir, 'package.json'))) || {};
    pkgByKey.set(`${name}@${version}`, { name, version, dir, pkg });
    entryByKey.set(`${name}@${version}`, importEntry(pkg));
  }

  // Roll up the npm keywords of each root's whole dependency closure into a
  // search-only bag, so capability terms carried by a dependency (e.g. "pie" on
  // d3-shape) surface the root (d3). Unioned across a root's versions, deduped.
  const depKeywordsByName = new Map();
  for (const rootKey of rootKeys) {
    const name = rootKey.slice(0, rootKey.lastIndexOf('@'));
    const bag = depKeywordsByName.get(name) || new Set();
    for (const key of closureKeys(rootKey, packages)) {
      if (key === rootKey) continue; // the root's own keywords are indexed directly
      const info = pkgByKey.get(key);
      const kws = info && Array.isArray(info.pkg.keywords) ? info.pkg.keywords : [];
      for (const kw of kws) if (typeof kw === 'string') bag.add(kw.toLowerCase());
    }
    depKeywordsByName.set(name, bag);
  }

  // Validate curated `related` targets exist in the archive (warn, don't fail).
  for (const [name, { related }] of curated) {
    for (const r of related) {
      if (!archivedNames.has(r.name)) {
        console.warn(`[catalog] warn: ${name} lists related "${r.name}" which is not archived`);
      }
    }
  }

  // Generate an import map per root version.
  const importMapUrlByKey = new Map();
  for (const key of rootKeys) {
    const info = pkgByKey.get(key);
    if (!info) continue;
    const map = buildImportMap(key, packages, entryByKey);
    await fs.writeFile(path.join(info.dir, 'importmap.json'), JSON.stringify(map, null, 2) + '\n');
    importMapUrlByKey.set(key, `/npm/${key}/importmap.json`);
  }

  // Newest archived root key per name (roots include all plugins + their runtimes).
  const newestRootKeyByName = new Map();
  for (const key of rootKeys) {
    const name = key.slice(0, key.lastIndexOf('@'));
    const ver = key.slice(key.lastIndexOf('@') + 1);
    const cur = newestRootKeyByName.get(name);
    if (!cur || compareVer(ver, cur.ver) > 0) newestRootKeyByName.set(name, { key, ver });
  }

  // For each plugin, generate a COMBINED import map covering its own closure plus
  // that of its runtime and any (transitively) required plugins, so a no-bundler
  // ESM page can resolve the runtime + plugin(s) from one map. Written next to the
  // plugin as importmap.combined.json.
  const pluginImportMapByName = new Map();
  for (const [name, meta] of curated) {
    if (!meta.plugin) continue;
    const self = newestRootKeyByName.get(name);
    if (!self) continue;                         // plugin not archived (e.g. commented out)
    const rootsForMap = [];
    const seen = new Set();
    const collect = (n) => {
      if (seen.has(n)) return;
      seen.add(n);
      const m = curated.get(n);
      if (m && m.plugin) {
        if (m.plugin.runtime) collect(m.plugin.runtime);
        for (const r of m.plugin.requires) collect(r);
      }
      const rk = newestRootKeyByName.get(n);
      if (rk) rootsForMap.push(rk.key);
    };
    collect(name);
    if (rootsForMap.length < 2) continue;        // needs runtime + self to be worth a combined map
    const map = buildImportMap(rootsForMap, packages, entryByKey);
    await fs.writeFile(path.join(pkgByKey.get(self.key).dir, 'importmap.combined.json'), JSON.stringify(map, null, 2) + '\n');
    pluginImportMapByName.set(name, `/npm/${self.key}/importmap.combined.json`);
  }

  // Assemble the catalog.
  const byName = new Map();
  for (const { name, version, dir } of dirs) {
    const key = `${name}@${version}`;
    const pkg = pkgByKey.get(key).pkg;
    const lockEntry = packages[key] || {};
    const entryPoints = await detectEntryPoints(dir, name, pkg, archivedNames);
    const rInfo = await readmeInfo(dir);
    const versionRec = {
      version,
      publishDate: lockEntry.publishDate || null,
      // Integrity of the whole npm tarball (.tgz) — provenance of the published
      // package, verified at fetch time. NOT a per-file SRI; for <script integrity=…>
      // use entryPoints.{umd,esm,css}Sri or the runtime GET …/{file}?sri endpoint.
      tarballIntegrity: lockEntry.integrity || null,
      fileCount: await countFiles(dir),
      base: `/npm/${name}@${version}/`,
      entryPoints,
      readme: rInfo.readme ? `/npm/${name}@${version}/${rInfo.readme}` : null,
    };
    if (importMapUrlByKey.has(key)) versionRec.importMap = importMapUrlByKey.get(key);

    if (!byName.has(name)) {
      const cur = curated.get(name) || { tags: [], related: [], plugin: null };
      // depKeywords minus terms already in name/own-keywords/tags, capped for size.
      const own = new Set([
        ...name.toLowerCase().split(/[@/\-.]+/).filter(Boolean),
        ...(Array.isArray(pkg.keywords) ? pkg.keywords : []).map((k) => String(k).toLowerCase()),
        ...cur.tags.map((t) => t.toLowerCase()),
      ]);
      const depKeywords = [...(depKeywordsByName.get(name) || [])]
        .filter((k) => !own.has(k)).sort().slice(0, 80);
      byName.set(name, {
        name,
        root: rootNames.has(name),
        description: pkg.description || '',
        summary: '',            // README-derived fallback prose (npm description is terse)
        keywords: Array.isArray(pkg.keywords) ? pkg.keywords : [],
        tags: cur.tags,
        related: cur.related,
        plugin: cur.plugin
          ? { runtime: cur.plugin.runtime, requires: cur.plugin.requires,
              css: cur.plugin.css, umd: cur.plugin.umd, esm: cur.plugin.esm,
              importMap: pluginImportMapByName.get(name) || null }
          : null,
        depKeywords,
        homepage: pkg.homepage || '',
        license: licenseOf(pkg),
        versions: [],
      });
    }
    const rec = byName.get(name);
    if (!rec.description && pkg.description) rec.description = pkg.description;
    if (!rec.summary && rInfo.summary) rec.summary = rInfo.summary;
    if (!rec.homepage && pkg.homepage) rec.homepage = pkg.homepage;
    if (!rec.license) rec.license = licenseOf(pkg);
    rec.versions.push(versionRec);
  }

  const libraries = [...byName.values()]
    .sort((a, b) => (b.root - a.root) || a.name.localeCompare(b.name))
    .map((l) => ({ ...l, versions: l.versions.sort((a, b) => a.version.localeCompare(b.version)) }));

  // Attach archived screenshots (if any) to each library.
  for (const lib of libraries) {
    if (Array.isArray(media[lib.name]) && media[lib.name].length) lib.screenshots = media[lib.name];
  }

  // Attach informational "latest on npm" to each root (captured at fetch/build time).
  // The newer package is NOT archived — this just flags that the pinned version is behind
  // so a consumer can ask the admin to re-pin + rebuild.
  if (latest && latest.byName) {
    for (const lib of libraries) {
      if (!lib.root) continue;
      const li = latest.byName[lib.name];
      if (!li || !li.version) continue;
      const archivedLatest = lib.versions.map((v) => v.version)
        .reduce((a, b) => (compareVer(b, a) > 0 ? b : a));
      lib.latest = { version: li.version, date: li.date || null };
      lib.archivedLatest = archivedLatest;
      lib.updateAvailable = compareVer(li.version, archivedLatest) > 0;
    }
  }

  const catalog = {
    generatedAt: null,
    latestCheckedAt: (latest && latest.checkedAt) || null,
    rootCount: rootNames.size,
    libraryCount: byName.size,
    packageCount: dirs.length,
    urlScheme: '/npm/{name}@{version}/{path}',
    libraries,
  };

  await fs.mkdir(CATALOG_DIR, { recursive: true });
  await fs.writeFile(path.join(CATALOG_DIR, 'index.json'), JSON.stringify(catalog, null, 2) + '\n');
  console.log(`[catalog] ${rootNames.size} roots · ${byName.size} distinct libraries · ${dirs.length} package versions`);
  return catalog;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildCatalog({ srvDir: path.join(ROOT, 'srv') }).catch((e) => {
    console.error('[catalog] ERROR:', e);
    process.exit(1);
  });
}
