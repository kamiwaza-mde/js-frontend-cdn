# Security Plan — SBOM & Vulnerability Scanning

Companion to [`PLAN.md`](./PLAN.md). Adds a supply-chain security layer to the offline
pseudo-CDN: a standard SBOM of the served closure, a build-time vulnerability scan, and
the results published *inside* the image (JSON endpoints + catalog UI badges) so an
air-gapped consumer can see exactly what they're shipping and whether it has known CVEs.

## Goals & non-goals

**Goals**
- Emit a standard **CycloneDX SBOM** covering the *entire served closure* (roots +
  transitive deps), carrying each package's SRI integrity hash.
- Run a **vulnerability scan** at build time (online builder stage) and bake the results
  into the runtime image — no network needed to *read* the results offline.
- Surface findings where people already look: the **catalog UI** (per-version severity
  badges + advisory details) and machine-readable **`/security/*` endpoints**.
- Be explicit that results are a **point-in-time snapshot** — advisory databases change,
  so the image records *when* it was scanned and with *what tool versions*.

**Non-goals**
- Live/continuous scanning at runtime (the runtime image is offline by design).
- Blocking the build on findings by default (informational; a threshold gate is a
  possible later addition — see *Future*).
- Runtime-container CVE scanning (that's the base-image's concern, out of scope here).

## Why an SBOM is required first

The archive is served as `/npm/{name}@{version}/…` — it is **not** a `node_modules`
tree and there is **no `package-lock.json`**. Off-the-shelf scanners (Trivy, Grype,
OSV-Scanner) key off lockfiles or installed-package layouts, so pointed at `srv/` they'd
find nothing to scan. The custom [`libraries.lock.json`](../libraries.lock.json) *does*
hold the full resolved closure (`packages` map + `roots`), so we translate it into a
standard SBOM that every scanner understands, then scan that.

## Pipeline

```
libraries.lock.json ──(lock-to-sbom.mjs)──▶ reports/sbom-closure.cdx.json  (CycloneDX 1.5)
                                                     │
                                          (trivy sbom … --format json)
                                                     ▼
                                            reports/trivy-libs.json
                                                     │
srv/catalog/index.json  ──(scan-to-catalog.mjs)──────┤
reports/tool-versions.json ──────────────────────────┤
                                                     ▼
                             srv/security/report.json      (full advisory records)
                             srv/security/scan-meta.json    (scannedAt + tool versions + totals)
                             srv/security/sbom-closure.cdx.json (hosted SBOM)
                             srv/catalog/index.json          (security block merged in)
```

### 1. SBOM generation — [`scripts/lock-to-sbom.mjs`](../scripts/lock-to-sbom.mjs)
Deterministic, no network, no build. One `pkg:npm/…` component per locked package
(scoped names percent-encode the leading `@`), SRI integrity carried as CycloneDX
`hashes`, manifest roots tagged with a `jsfc:root` property. Output:
`reports/sbom-closure.cdx.json` (CycloneDX 1.5).

### 2. Scan — Trivy (chosen scanner)
`trivy sbom reports/sbom-closure.cdx.json --format json --output reports/trivy-libs.json`.
Trivy is a single self-contained Go binary that scans a CycloneDX SBOM directly and
bundles its own advisory DB — the simplest robust fit for the online builder stage.
(OSV-Scanner is also supported by the normalizer below and can be added later for extra
recall; the merge de-dupes by advisory id/alias.)

### 3. Normalize & publish — [`scripts/scan-to-catalog.mjs`](../scripts/scan-to-catalog.mjs)
Reads Trivy (and/or OSV) JSON, normalizes severities (`critical/high/medium/low/unknown`),
de-dupes advisories per `{name}@{version}` by id/alias, and writes:
- `srv/security/report.json` — full per-package advisory records + totals.
- `srv/security/scan-meta.json` — `scannedAt`, tool versions, severity totals,
  vulnerable-package count, and a "point-in-time" note.
- `srv/security/sbom-closure.cdx.json` — the hosted copy of the SBOM.
- merges a compact `security` block into **every version record** of
  `srv/catalog/index.json` (`{ worst, counts, advisories[] }`) plus a top-level
  `catalog.security` summary, so the UI needs only the one catalog fetch it already does.

Missing scanner inputs are skipped with a warning (non-fatal) so the build still succeeds
and simply reports "no findings / not scanned" rather than breaking.

## Docker integration (builder stage)

The builder stage is the only online stage, so the scan lives there and its output is
`COPY`d into the runtime image with the rest of `srv/`:

1. `node scripts/fetch.mjs` — resolve/download/extract closure + build catalog (existing).
2. `node scripts/lock-to-sbom.mjs` — SBOM from the lockfile.
3. install Trivy, capture `trivy --version` into `reports/tool-versions.json`.
4. `trivy sbom … --output reports/trivy-libs.json` — scan (downloads advisory DB).
5. `node scripts/scan-to-catalog.mjs` — normalize + publish into `srv/`.

`SCAN_TIMESTAMP` (a build ARG) is threaded into `scan-meta.json` so the "scanned as of"
time is reproducible/attributable rather than whatever the build clock happened to read.

The runtime `server.mjs` serves `/var/www` generically, so `/security/report.json`,
`/security/scan-meta.json`, and `/security/sbom-closure.cdx.json` are hosted with no
server changes.

## Catalog UI

- A **security status bar** below the header (only when scan data is present): scanned
  date, severity totals, and links to the report + SBOM.
- Per **version**: a severity badge on the version header (`3 high`, `clean`, …) and, when
  advisories exist, a table listing each advisory (id, severity, fixed-in version,
  summary, source). IDs deep-link nowhere external (offline) but are searchable.
- Sidebar rows for root libraries with any vulnerable version show a small severity dot.
- Search matches advisory ids and severity words (e.g. `critical`, a `CVE-…`/`GHSA-…` id).
- Absent scan data → the UI shows nothing security-related (graceful, not an error).

## npm scripts (local runs)

For host-side runs outside Docker (requires Trivy on the host):
- `npm run sbom` → `lock-to-sbom.mjs`
- `npm run scan` → `scan-to-catalog.mjs` (consumes whatever reports exist)
- `npm run security` → sbom + scan in sequence

## Verification

1. `node scripts/lock-to-sbom.mjs` → `reports/sbom-closure.cdx.json` has one component per
   locked package; `specVersion: "1.5"`; scoped names encode `%40`.
2. `docker build` completes online; builder logs show SBOM count, Trivy rows, and
   `[scan] N vulnerable package(s)`.
3. `docker run --network none -p 8080:80 js-cdn` — with networking disabled:
   - `curl -f localhost:8080/security/scan-meta.json` → `scannedAt` + tool versions.
   - `curl -f localhost:8080/security/report.json` → advisory records.
   - `curl -f localhost:8080/security/sbom-closure.cdx.json` → the SBOM.
   - open `/` → security bar renders; a known-vulnerable version shows its badge +
     advisories; a clean version shows no findings.
4. Negative/empty case: build with no scanner available → `scan-to-catalog` warns, catalog
   still builds, UI shows "not scanned"/no findings (no crash).

## Future (out of scope for now)

- Optional **fail-the-build threshold** (e.g. `--fail-on critical`) as a build ARG.
- Add **OSV-Scanner** alongside Trivy for higher recall (normalizer already merges both).
- **VEX**/suppressions for accepted or non-applicable advisories.
- Refresh cadence: re-run the build periodically so `scannedAt` stays current.
