#!/usr/bin/env node
// check-updates.mjs — admin helper: find where the archive is behind npm, and
// (optionally) bump the pins in libraries.yaml so a rebuild picks up the newer files.
//
// The catalog already SHOWS "update available" to CDN consumers; this is the other
// half — the tool the admin runs to act on it. It queries the registry for each root
// in libraries.yaml, compares against the pinned version(s), and reports drift split
// into two kinds:
//
//   • in-major bump   e.g. 3.8.1 -> 3.9.2   (safe: same major line already pinned)
//   • new major       e.g. 2.6.0 -> 4.0.0   (needs review; only applied with --major)
//
// Because the manifest deliberately keeps several majors of some libraries side by
// side, editing is conservative: in-major bumps REPLACE the matching pin in place;
// a new major is ADDED as an extra pin (never dropping an existing one).
//
// Usage:
//   node scripts/check-updates.mjs                 # report drift (read-only)
//   node scripts/check-updates.mjs --all           # also list up-to-date libraries
//   node scripts/check-updates.mjs --json          # machine-readable report
//   node scripts/check-updates.mjs --apply         # write in-major bumps to libraries.yaml
//   node scripts/check-updates.mjs --apply --major # also add newly-released majors
//   node scripts/check-updates.mjs --only recharts,chart.js [...]   # limit to some libs
//
// Read-only by default; only --apply writes. After applying, re-pin + rebuild:
//   node scripts/fetch.mjs --update   (then rebuild the image)
//
// Requires: js-yaml, semver (already project deps).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import semver from 'semver';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'libraries.yaml');
const REGISTRY = process.env.NPM_REGISTRY || 'https://registry.npmjs.org';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const APPLY = has('--apply');
const MAJOR = has('--major');
const SHOW_ALL = has('--all');
const AS_JSON = has('--json');
const onlyArg = (() => {
  const i = argv.indexOf('--only');
  return i !== -1 && argv[i + 1] ? new Set(argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean)) : null;
})();

// ---- tiny ANSI (auto-off when not a TTY or NO_COLOR is set) ----
const TTY = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (TTY ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = (s) => c('2', s), bold = (s) => c('1', s);
const green = (s) => c('32', s), yellow = (s) => c('33', s), red = (s) => c('31', s), cyan = (s) => c('36', s);

function log(...a) { console.log(...a); }
function warn(...a) { console.warn(dim('[check-updates] ' + a.join(' '))); }

const packumentCache = new Map();
async function getPackument(name) {
  if (packumentCache.has(name)) return packumentCache.get(name);
  const p = (async () => {
    const res = await fetch(`${REGISTRY}/${name}`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`registry lookup failed for "${name}": HTTP ${res.status}`);
    return res.json();
  })();
  packumentCache.set(name, p);
  return p;
}

// Newest NON-prerelease published version sharing `ver`'s major (null if none newer).
function newestInMajor(ver, allVersions) {
  const base = semver.coerce(ver);
  if (!base) return null;
  const major = base.major;
  let best = null;
  for (const v of allVersions) {
    if (semver.prerelease(v)) continue;
    if (semver.major(v) !== major) continue;
    if (!best || semver.gt(v, best)) best = v;
  }
  return best && semver.gt(best, base.version) ? best : null;
}

// Analyze one manifest entry against the registry.
async function analyze(lib) {
  const name = lib.name;
  const specs = (Array.isArray(lib.versions) ? lib.versions : []).map(String);
  const pins = specs.filter((s) => semver.valid(s));               // exact pins we can reason about
  const nonExact = specs.filter((s) => !semver.valid(s));          // "latest", ranges, etc.
  const rec = { name, specs, pins, nonExact, error: null, inMajor: [], newMajor: null, latest: null, latestDate: null };
  let pack;
  try { pack = await getPackument(name); }
  catch (e) { rec.error = String(e.message || e); return rec; }

  const allVersions = Object.keys(pack.versions || {});
  const latest = pack['dist-tags'] && pack['dist-tags'].latest;
  const latestMajor = (latest && semver.valid(latest)) ? semver.major(latest) : null;
  rec.latest = latest || null;
  rec.latestDate = (latest && pack.time && pack.time[latest]) || null;
  // Entries pinned to "latest"/"*"/"x" resolve to newest AT BUILD TIME — already current.
  const tracksLatest = rec.nonExact.some((s) => /^(latest|\*|x)$/i.test(s.trim()));

  // In-major bumps. For the major that holds the blessed `dist-tags.latest`, target that
  // exact tag (not the raw max in the major — some packages have stray higher publishes,
  // e.g. codemirror latest=6.0.2 but a rogue 6.65.7 exists). For older majors the
  // maintainer no longer tags, use the newest non-prerelease release in that line.
  const pinnedMajors = new Set(pins.map((p) => semver.coerce(p)?.major).filter((m) => m != null));
  for (const p of pins) {
    const pm = semver.coerce(p)?.major;
    let to = null;
    if (pm != null && pm === latestMajor) {
      if (semver.gt(latest, p)) to = latest;                       // blessed release for active major
    } else {
      to = newestInMajor(p, allVersions);                          // older major: newest in that line
    }
    if (to) rec.inMajor.push({ from: p, to, date: (pack.time && pack.time[to]) || null });
  }

  // New major: registry's latest is a major we don't pin at all (skip "latest"-tracking).
  if (!tracksLatest && latestMajor != null && !pinnedMajors.has(latestMajor)) {
    rec.newMajor = { version: latest, date: rec.latestDate, major: latestMajor };
  }
  return rec;
}

// Replace the inline `versions: [...]` array for a named entry, preserving any trailing
// comment and the rest of the file. Returns the new text, or null if the entry's
// versions line isn't the supported inline-array form (so we never corrupt the file).
function rewriteVersions(text, name, newVersions) {
  const lines = text.split('\n');
  const nameRe = new RegExp(`^(\\s*)-\\s+name:\\s*["']?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?\\s*(#.*)?$`);
  let i = lines.findIndex((l) => nameRe.test(l));
  if (i === -1) return null;
  for (let j = i + 1; j < lines.length; j++) {
    if (/^\s*-\s+name:\s*/.test(lines[j])) break;                  // next entry: give up
    const m = lines[j].match(/^(\s*versions:\s*)\[[^\]]*\](\s*(#.*)?)$/);
    if (m) {
      const arr = '[' + newVersions.map((v) => `"${v}"`).join(', ') + ']';
      lines[j] = `${m[1]}${arr}${m[2] || ''}`;
      return lines.join('\n');
    }
  }
  return null;
}

function planFor(rec) {
  // Desired version list after applying: in-major pins bumped in place; a new major
  // appended (only when --major). Preserves non-exact specs (e.g. "latest") and order.
  const bumpMap = new Map(rec.inMajor.map((b) => [b.from, b.to]));
  const out = rec.specs.map((s) => (bumpMap.has(s) ? bumpMap.get(s) : s));
  const added = [];
  if (MAJOR && rec.newMajor && !out.includes(rec.newMajor.version)) {
    out.push(rec.newMajor.version);
    added.push(rec.newMajor.version);
  }
  const changed = added.length > 0 || rec.inMajor.length > 0;
  return { newVersions: out, added, changed };
}

async function main() {
  const manifest = yaml.load(await fs.readFile(MANIFEST, 'utf8'));
  let libs = (manifest && manifest.libraries) || [];
  if (onlyArg) libs = libs.filter((l) => onlyArg.has(l.name));
  if (!libs.length) { console.error('No matching libraries in libraries.yaml'); process.exit(1); }

  if (!AS_JSON) log(dim(`Checking ${libs.length} libraries against ${REGISTRY}…\n`));
  const recs = await Promise.all(libs.map(analyze));

  const behind = recs.filter((r) => r.inMajor.length || r.newMajor);
  const current = recs.filter((r) => !r.inMajor.length && !r.newMajor && !r.error);
  const errored = recs.filter((r) => r.error);

  if (AS_JSON) {
    log(JSON.stringify({ checkedAt: new Date().toISOString(), behind, current: current.map((r) => r.name), errors: errored.map((r) => ({ name: r.name, error: r.error })) }, null, 2));
  } else {
    for (const r of behind) {
      const pins = r.pins.join(', ') + (r.nonExact.length ? ' ' + dim('(' + r.nonExact.join(', ') + ')') : '');
      log(`${yellow('⬆')} ${bold(r.name)}  ${dim('pinned:')} ${pins}`);
      for (const b of r.inMajor) {
        log(`    in-major   ${b.from} ${cyan('→')} ${green(b.to)}${b.date ? dim('  ' + b.date.slice(0, 10)) : ''}`);
      }
      if (r.newMajor) {
        log(`    new major  ${red('→ ' + r.newMajor.version)}${r.newMajor.date ? dim('  ' + r.newMajor.date.slice(0, 10)) : ''}  ${dim(MAJOR ? '(will be added)' : '(use --major to add)')}`);
      }
    }
    if (SHOW_ALL) for (const r of current) log(`${green('✓')} ${r.name}  ${dim('up to date @ ' + (r.latest || r.pins.join(',')))}`);
    for (const r of errored) log(`${red('✗')} ${r.name}  ${dim(r.error)}`);

    const nIn = behind.reduce((n, r) => n + r.inMajor.length, 0);
    const nMaj = behind.filter((r) => r.newMajor).length;
    log('');
    log(bold('Summary: ') + `${behind.length} behind (${nIn} in-major bump${nIn === 1 ? '' : 's'}, ${nMaj} new major${nMaj === 1 ? '' : 's'}) · ${current.length} current${errored.length ? ' · ' + errored.length + ' error(s)' : ''}`);
  }

  if (!APPLY) {
    if (!AS_JSON && behind.length) {
      log(dim('\nRe-run with ') + '--apply' + dim(' to bump in-major pins in libraries.yaml') + (nMajGlobal(behind) ? dim(' (add ') + '--major' + dim(' to also add new majors).') : dim('.')));
    }
    return;
  }

  // ---- apply ----
  let text = await fs.readFile(MANIFEST, 'utf8');
  const applied = [];
  const skipped = [];
  for (const r of behind) {
    const { newVersions, changed } = planFor(r);
    if (!changed) continue;
    const next = rewriteVersions(text, r.name, newVersions);
    if (next == null) { skipped.push(r.name); continue; }
    text = next;
    applied.push({ name: r.name, versions: newVersions });
  }
  if (applied.length) {
    await fs.writeFile(MANIFEST, text);
    log('\n' + bold(green(`Updated libraries.yaml — ${applied.length} entr${applied.length === 1 ? 'y' : 'ies'}:`)));
    for (const a of applied) log(`  ${a.name}: [${a.versions.join(', ')}]`);
    log(dim('\nNext: re-pin the lockfile and rebuild so the new files are archived:'));
    log('  node scripts/fetch.mjs --update');
    log(dim('  # then rebuild the image (docker build --load -t js-cdn:1.0 .)'));
  } else {
    log(dim('\nNothing applied.') + (MAJOR ? '' : dim(' (New majors need --major.)')));
  }
  if (skipped.length) warn(`skipped (versions line not an inline array — edit by hand): ${skipped.join(', ')}`);
}

function nMajGlobal(behind) { return behind.some((r) => r.newMajor); }

main().catch((e) => { console.error('[check-updates] ERROR:', e && e.stack ? e.stack : String(e)); process.exit(1); });
