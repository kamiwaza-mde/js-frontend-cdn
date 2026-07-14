# js-frontend-cdn

A self-hosted, **offline pseudo-CDN** for frontend JavaScript libraries. It is a
versioned, searchable archive of the exact files libraries publish to npm, served at
CDN-style URLs (`/npm/{name}@{version}/{path}`) — so air-gapped environments can pull
library files without internet.

- **Build machine needs internet.** The running container does **not**.
- **Scope:** archives the **full runtime dependency closure** (dependencies +
  non-optional peers) of each library named in `libraries.yaml`, so every file needed to
  use them is present offline. It serves *files* over HTTP (not the npm registry
  protocol), so it is not a drop-in `npm install` mirror — but for `<script>` and
  import-map usage it is complete: a generated import map per library resolves all
  transitive ESM dependencies from this archive. (See `web/USAGE.md`, served at
  `/USAGE.md`.)

## How it works

1. `libraries.yaml` pins each root library + version(s). `latest` is allowed and
   resolves-and-pins into `libraries.lock.json` at build time.
2. `scripts/fetch.mjs` (builder stage) resolves each root against `registry.npmjs.org`,
   **recursively resolves its entire dependency closure** (semver-aware), downloads every
   tarball, **verifies each SRI integrity hash**, extracts to `srv/npm/{name}@{version}/`,
   maintains `@latest` aliases for the roots, and writes a lockfile that captures the
   resolved dependency graph.
3. `scripts/build-catalog.mjs` emits `srv/catalog/index.json` (descriptions, versions,
   publish dates, integrity hashes, detected UMD/ESM/CSS entry points, root-vs-dependency
   marking) and, for each root, an `importmap.json` (with import-map `scopes` for diamond
   version conflicts) so no-bundler ESM resolves entirely from the archive.
4. `scripts/lock-to-sbom.mjs` emits a **CycloneDX SBOM** of the served closure, Trivy
   scans it for known vulnerabilities, and `scripts/scan-to-catalog.mjs` folds the findings
   into the catalog + `/security/*` endpoints — all at build time, baked into the image.
   See [Security](#security-sbom--vulnerability-scanning) and
   [`docs/SECURITY-PLAN.md`](docs/SECURITY-PLAN.md).
5. The runtime image is a tiny **Node server** (`scripts/server.mjs`) serving the archive +
   a search UI (toggle between root libraries and the pulled-in closure). It also minifies
   any JS/CSS on demand: append `?min` to a file URL and it is minified with esbuild
   locally (offline) and cached. Everything runs with no network.

## Build

```bash
docker build -t js-cdn:1.0 .                       # uses the committed lockfile
docker build --build-arg FETCH_ARGS=--update -t js-cdn:1.0 .   # re-resolve latest
docker build --build-arg SKIP_SCAN=1 -t js-cdn:1.0 .           # SBOM only, no vuln scan
```

The default build downloads Trivy + its advisory DB in the (online) builder stage, so
allow a little extra time and bandwidth on the first build. Pin the scan time with
`--build-arg SCAN_TIMESTAMP="$(date -u +%FT%TZ)"` for an attributable "scanned as of"
stamp; override the scanner version with `--build-arg TRIVY_VERSION=…`.

## Security: SBOM & vulnerability scanning

The served archive is `/npm/{name}@{version}/…` — not a `node_modules` tree and with no
`package-lock.json` — so scanners have nothing to key off. The build bridges that gap:

1. **SBOM** — `lock-to-sbom.mjs` turns `libraries.lock.json` (the full resolved closure)
   into a standard **CycloneDX 1.5** SBOM, one `pkg:npm/…` component per package carrying
   its SRI hash.
2. **Scan** — **Trivy** scans that SBOM against its advisory DB (online builder stage only).
3. **Publish** — `scan-to-catalog.mjs` normalizes/de-dupes findings and bakes them into the
   image as JSON endpoints and catalog UI badges.

Results are hosted at (served offline, no network needed to read them):

| Endpoint | What |
|----------|------|
| `/security/scan-meta.json` | `scannedAt`, tool versions, severity totals, `scanned` flag |
| `/security/report.json` | full per-package advisory records |
| `/security/sbom-closure.cdx.json` | the CycloneDX SBOM |

The catalog homepage shows a security status bar (scan date + severity totals + links) and,
per version, a severity badge and an advisory table. Findings are a **point-in-time
snapshot** — the image records when it was scanned and with what tool version; rebuild to
refresh. A `SKIP_SCAN=1` build still generates and hosts the SBOM but marks packages
*not scanned* (never a false all-clear).

Run the security steps locally (needs Trivy on the host):

```bash
npm run sbom       # libraries.lock.json -> reports/sbom-closure.cdx.json
# trivy sbom reports/sbom-closure.cdx.json --format json --output reports/trivy-libs.json
npm run scan       # normalize reports/* -> srv/security/* + merge into the catalog
npm run security   # sbom + scan in sequence
```

## Transfer to an offline host

```bash
docker save js-cdn:1.0 -o js-cdn-1.0.tar   # self-contained: includes nginx base layers
# copy js-cdn-1.0.tar to the air-gapped machine, then:
docker load -i js-cdn-1.0.tar
docker run -d --network none -p 8080:80 js-cdn:1.0
```

`--network none` proves it serves with networking fully disabled. Open
`http://localhost:8080/` for the searchable catalog, or see `http://localhost:8080/USAGE.md`
for how consuming apps pull files.

### On-demand minify cache

Minified variants are **not** baked into the image — they are produced at runtime on the
first `?min` request and cached to `MIN_CACHE` (default `/tmp/min-cache`), so follow-up
requests are served from cache. The cache is ephemeral by default (lost on container
recreation, per-replica). To persist or share it across restarts, mount a volume:

```bash
docker run -d -p 8080:80 -v js-cdn-mincache:/tmp/min-cache js-cdn:1.0
```

## Add / update libraries

Edit `libraries.yaml` (add an entry, or add a version to an existing entry — multiple
versions of one library are supported side by side), then rebuild. Commit the updated
`libraries.lock.json` for reproducible builds.

## Local iteration without Docker

```bash
npm install
npm run fetch          # populate ./srv from the lockfile (needs internet)
npx serve srv          # or any static server, to preview
```

## Image size

Because the image contains the full dependency closure (currently ~30 roots → ~550
packages) and extracts the **whole** npm package per version (unpkg-compatible; every
published path reachable), the image is on the order of ~750 MB. Levers to shrink it:

- `prune: dist` on a `libraries.yaml` entry keeps only `dist/`/`umd/`/`lib/` for that
  package (drops source maps, type defs, tests).
- Build with `--build-arg FETCH_ARGS=` and env `PEERS=0` to exclude peer dependencies
  (e.g. don't archive `react`/`react-dom`) if consumers already provide them.
