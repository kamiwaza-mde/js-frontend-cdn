#!/usr/bin/env node
// scan-to-catalog.mjs — normalize scanner output and publish it in the archive.
//
// Consumes the closure-scan JSON from Trivy (`trivy sbom --format json`) and/or
// OSV-Scanner (`osv-scanner --format json`), merges/dedupes findings per
// {name}@{version}, and writes three things the container will host:
//
//   srv/security/report.json          full per-package advisory records
//   srv/security/scan-meta.json       scannedAt + tool versions + totals ("as of when")
//   srv/security/sbom-closure.cdx.json the hosted SBOM (copied in if given)
//
// It also merges a compact `security` block into every version record of
// srv/catalog/index.json so the UI renders badges + advisories from one fetch.
//
//   node scripts/scan-to-catalog.mjs \
//     [--trivy reports/trivy-libs.json] [--osv reports/osv-closure.json] \
//     [--sbom reports/sbom-closure.cdx.json] [--catalog srv/catalog/index.json] \
//     [--out-dir srv/security] [--tools reports/tool-versions.json]
//
// Missing inputs are skipped with a warning (not fatal), so it runs whether one
// or both scanners were available.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(flag, def) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

const TRIVY = path.resolve(arg('--trivy', path.join(ROOT, 'reports', 'trivy-libs.json')));
const OSV = path.resolve(arg('--osv', path.join(ROOT, 'reports', 'osv-closure.json')));
const SBOM = path.resolve(arg('--sbom', path.join(ROOT, 'reports', 'sbom-closure.cdx.json')));
const CATALOG = path.resolve(arg('--catalog', path.join(ROOT, 'srv', 'catalog', 'index.json')));
const OUT_DIR = path.resolve(arg('--out-dir', path.join(ROOT, 'srv', 'security')));
const TOOLS = path.resolve(arg('--tools', path.join(ROOT, 'reports', 'tool-versions.json')));

const SEV_ORDER = ['critical', 'high', 'medium', 'low', 'unknown'];
function normSev(s) {
  const v = String(s || '').toLowerCase();
  if (v === 'critical') return 'critical';
  if (v === 'high') return 'high';
  if (v === 'moderate' || v === 'medium') return 'medium';
  if (v === 'low') return 'low';
  return 'unknown';
}
function worstOf(sevs) {
  for (const s of SEV_ORDER) if (sevs.includes(s)) return s;
  return 'none';
}

// findings: Map<"name@version", Map<id, finding>>
const findings = new Map();
function bucket(key) {
  if (!findings.has(key)) findings.set(key, new Map());
  return findings.get(key);
}
// Add a finding, deduping by id or any known alias already recorded for the pkg.
function add(key, f) {
  const b = bucket(key);
  const ids = [f.id, ...(f.aliases || [])].filter(Boolean);
  for (const id of ids) if (b.has(id)) { // merge: keep richer severity / fixedVersion
    const cur = b.get(id);
    if (cur.severity === 'unknown' && f.severity !== 'unknown') cur.severity = f.severity;
    if (!cur.fixedVersion && f.fixedVersion) cur.fixedVersion = f.fixedVersion;
    if (!cur.summary && f.summary) cur.summary = f.summary;
    return;
  }
  b.set(f.id, {
    id: f.id, severity: f.severity, fixedVersion: f.fixedVersion || null,
    summary: f.summary || '', source: f.source, aliases: f.aliases || [],
  });
}

// ---- Trivy ----
function loadTrivy() {
  const t = readJson(TRIVY);
  if (!t) { console.warn(`[scan] no Trivy report at ${path.relative(ROOT, TRIVY)} (skipped)`); return false; }
  let n = 0;
  for (const r of t.Results || []) {
    for (const v of r.Vulnerabilities || []) {
      if (!v.PkgName || !v.InstalledVersion) continue;
      add(`${v.PkgName}@${v.InstalledVersion}`, {
        id: v.VulnerabilityID,
        severity: normSev(v.Severity),
        fixedVersion: v.FixedVersion || null,
        summary: v.Title || (v.Description || '').slice(0, 200),
        source: 'trivy',
        aliases: [],
      });
      n++;
    }
  }
  console.log(`[scan] Trivy: ${n} vulnerability rows`);
  return true;
}

// ---- OSV-Scanner ----
function osvSeverity(v) {
  const ds = v.database_specific && v.database_specific.severity;
  if (ds) return normSev(ds);
  for (const a of v.affected || []) {
    const es = a.ecosystem_specific && a.ecosystem_specific.severity;
    if (es) return normSev(es);
  }
  return 'unknown';
}
function osvFixedFor(v, name) {
  for (const a of v.affected || []) {
    if (a.package && a.package.name && a.package.name !== name) continue;
    for (const rng of a.ranges || []) {
      for (const ev of rng.events || []) if (ev.fixed) return ev.fixed;
    }
  }
  return null;
}
function loadOsv() {
  const o = readJson(OSV);
  if (!o) { console.warn(`[scan] no OSV report at ${path.relative(ROOT, OSV)} (skipped)`); return false; }
  let n = 0;
  for (const res of o.results || []) {
    for (const pkg of res.packages || []) {
      const name = pkg.package && pkg.package.name;
      const version = pkg.package && pkg.package.version;
      if (!name || !version) continue;
      for (const v of pkg.vulnerabilities || []) {
        add(`${name}@${version}`, {
          id: v.id,
          severity: osvSeverity(v),
          fixedVersion: osvFixedFor(v, name),
          summary: v.summary || (v.details || '').slice(0, 200),
          source: 'osv',
          aliases: v.aliases || [],
        });
        n++;
      }
    }
  }
  console.log(`[scan] OSV: ${n} vulnerability rows`);
  return true;
}

function toolVersions() {
  return readJson(TOOLS) || {};
}

function main() {
  // A scan is only "performed" if at least one scanner report was present. Without one
  // we still host the SBOM, but we must NOT mark packages "clean" — not-scanned and
  // scanned-clean are different claims.
  const scanPerformed = [loadTrivy(), loadOsv()].some(Boolean);

  // Build per-package records + totals.
  const totals = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  const report = {};
  let vulnerablePackages = 0;
  for (const [key, b] of findings) {
    const advisories = [...b.values()].sort(
      (a, c) => SEV_ORDER.indexOf(a.severity) - SEV_ORDER.indexOf(c.severity));
    if (!advisories.length) continue;
    vulnerablePackages++;
    report[key] = advisories;
    for (const adv of advisories) totals[adv.severity] = (totals[adv.severity] || 0) + 1;
  }

  const scannedAt = scanPerformed ? (process.env.SCAN_TIMESTAMP || new Date().toISOString()) : null;
  const meta = {
    scanned: scanPerformed,
    scannedAt,
    tools: toolVersions(),
    totals,
    vulnerablePackages,
    note: scanPerformed
      ? 'Point-in-time snapshot. Advisory databases change; re-scan for a current view.'
      : 'No scanner output was present at build time; the SBOM is hosted but packages were not scanned for vulnerabilities.',
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'),
    JSON.stringify({ scanned: scanPerformed, scannedAt, totals, vulnerablePackages, findings: report }, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, 'scan-meta.json'), JSON.stringify(meta, null, 2) + '\n');

  // Host the SBOM alongside the report.
  if (fs.existsSync(SBOM)) {
    fs.copyFileSync(SBOM, path.join(OUT_DIR, 'sbom-closure.cdx.json'));
  } else {
    console.warn(`[scan] no SBOM at ${path.relative(ROOT, SBOM)} (not hosted)`);
  }

  // Merge compact security blocks into the catalog (one fetch for the UI).
  const catalog = readJson(CATALOG);
  if (catalog && Array.isArray(catalog.libraries)) {
    let tagged = 0;
    for (const lib of catalog.libraries) {
      for (const ver of lib.versions || []) {
        const advisories = report[`${lib.name}@${ver.version}`];
        if (!advisories || !advisories.length) {
          // Only claim "clean" when a scan actually ran; otherwise leave security
          // undefined so the UI shows nothing (not a false all-clear).
          if (scanPerformed) ver.security = { worst: 'none', counts: {} };
          continue;
        }
        const counts = {};
        for (const a of advisories) counts[a.severity] = (counts[a.severity] || 0) + 1;
        ver.security = {
          worst: worstOf(advisories.map((a) => a.severity)),
          counts,
          advisories: advisories.map((a) => ({
            id: a.id, severity: a.severity, fixedVersion: a.fixedVersion, summary: a.summary, source: a.source,
          })),
        };
        tagged++;
      }
    }
    catalog.security = { scanned: scanPerformed, scannedAt, totals, vulnerablePackages,
      reportUrl: '/security/report.json', sbomUrl: '/security/sbom-closure.cdx.json',
      metaUrl: '/security/scan-meta.json' };
    fs.writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
    console.log(`[scan] catalog: security block added to ${tagged} affected version(s)`);
  } else {
    console.warn(`[scan] no catalog at ${path.relative(ROOT, CATALOG)} (UI not merged)`);
  }

  console.log(`[scan] scanned=${scanPerformed} · ${vulnerablePackages} vulnerable package(s) · totals`, totals);
}

main();
