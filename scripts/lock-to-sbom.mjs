#!/usr/bin/env node
// lock-to-sbom.mjs — generate a CycloneDX 1.5 SBOM from libraries.lock.json.
//
// The served closure lives at /npm/{name}@{version}/… — NOT a node_modules
// layout, and there is no package-lock.json. So Trivy/Grype/OSV would find
// nothing to scan. This script turns the custom lockfile's `packages` map into a
// standard CycloneDX SBOM (one `pkg:npm/…` component per package, carrying the
// SRI integrity hash) that every scanner understands. Deterministic — needs no
// build and no network.
//
//   node scripts/lock-to-sbom.mjs [--lock libraries.lock.json] [--out reports/sbom-closure.cdx.json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(flag, def) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const LOCK = path.resolve(arg('--lock', path.join(ROOT, 'libraries.lock.json')));
const OUT = path.resolve(arg('--out', path.join(ROOT, 'reports', 'sbom-closure.cdx.json')));

// npm purl: scoped names keep the "/" but the leading "@" is percent-encoded.
//   @babel/runtime -> pkg:npm/%40babel/runtime@7.29.7
//   leaflet        -> pkg:npm/leaflet@1.9.4
function purlFor(name, version) {
  const enc = name.startsWith('@') ? '%40' + name.slice(1) : name;
  return `pkg:npm/${enc}@${version}`;
}

// SRI ("sha512-<base64>") -> CycloneDX hash entry ({ alg, content:<hex> }).
const SRI_ALG = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1' };
function hashesFor(integrity) {
  if (typeof integrity !== 'string') return undefined;
  const out = [];
  for (const token of integrity.trim().split(/\s+/)) {
    const dash = token.indexOf('-');
    if (dash < 0) continue;
    const alg = SRI_ALG[token.slice(0, dash).toLowerCase()];
    if (!alg) continue;
    try {
      const content = Buffer.from(token.slice(dash + 1), 'base64').toString('hex');
      if (content) out.push({ alg, content });
    } catch { /* skip malformed */ }
  }
  return out.length ? out : undefined;
}

function main() {
  const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  const packages = lock.packages || {};
  const roots = new Set(lock.roots || []);

  const components = Object.keys(packages).sort().map((key) => {
    const p = packages[key];
    const comp = {
      type: 'library',
      'bom-ref': key,
      name: p.name,
      version: p.version,
      purl: purlFor(p.name, p.version),
      scope: 'required',
    };
    const hashes = hashesFor(p.integrity);
    if (hashes) comp.hashes = hashes;
    // Mark manifest roots so downstream tooling / the UI can distinguish them.
    comp.properties = [
      { name: 'jsfc:root', value: String(roots.has(key)) },
      ...(p.publishDate ? [{ name: 'jsfc:publishDate', value: p.publishDate }] : []),
    ];
    return comp;
  });

  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [{ vendor: 'js-frontend-cdn', name: 'lock-to-sbom', version: '1.0.0' }],
      component: {
        type: 'application',
        name: 'js-frontend-cdn-archive',
        version: '1.0.0',
        description: 'Served npm library closure of the offline pseudo-CDN.',
      },
    },
    components,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(sbom, null, 2) + '\n');
  console.log(`[sbom] ${components.length} components -> ${path.relative(ROOT, OUT)}`);
}

main();
