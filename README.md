<p align="center">
  <img src="docs/icon-512.png" alt="Offline JS CDN" width="120" height="120" />
</p>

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
   publish dates, the tarball provenance hash, **per-file SRI hashes** for the detected
   UMD/ESM/CSS entry points, **SPDX license** — string, object, or legacy `licenses[]`
   forms — root-vs-dependency marking, and an informational **latest-on-npm** hint per
   root) and, for each root, an `importmap.json` (with import-map `scopes` for diamond
   version conflicts) so no-bundler ESM resolves entirely from the archive.
4. `scripts/lock-to-sbom.mjs` emits a **CycloneDX SBOM** of the served closure, Trivy
   scans it for known vulnerabilities, and `scripts/scan-to-catalog.mjs` folds the findings
   into the catalog + `/security/*` endpoints — all at build time, baked into the image.
   See [Security](#security-sbom--vulnerability-scanning) and
   [`docs/SECURITY-PLAN.md`](docs/SECURITY-PLAN.md).
5. The runtime image is a tiny **Node server** (`scripts/server.mjs`) serving the archive +
   a search UI. The UI opens on a configurable intro page and lets you search by name,
   keyword, version, date, or **license**, and **filter** by license or by vulnerability
   status (only-vulnerable, a severity floor, or "no known CVEs"); a toggle switches
   between root libraries and the pulled-in closure. It also minifies any JS/CSS on demand:
   append `?min` to a file URL and it is minified with esbuild locally (offline) and cached.
   Append `?sri` to any file URL to get its **Subresource Integrity** hash (add `?min&sri`
   for the minified variant's hash) so consumers can pin files with `<script integrity>`.
   Everything runs with no network.

## Build

```bash
docker build --load -t js-cdn:1.0 .                       # uses the committed lockfile
docker build --load --build-arg FETCH_ARGS=--update -t js-cdn:1.0 .   # re-resolve latest
docker build --load --build-arg SKIP_SCAN=1 -t js-cdn:1.0 .           # SBOM only, no vuln scan
```

> **Use `--load`.** With the modern buildx *docker-container* driver (the default in many
> Docker/Podman setups), a plain `docker build` leaves the result in the build cache and does
> **not** put it in the image store — so `docker run js-cdn:1.0` would silently use the *old*
> image. `--load` forces it into the store. (`npm run rebuild` handles this for you.)

The default build downloads Trivy + its advisory DB in the (online) builder stage, so
allow a little extra time and bandwidth on the first build. Pin the scan time with
`--build-arg SCAN_TIMESTAMP="$(date -u +%FT%TZ)"` for an attributable "scanned as of"
stamp; override the scanner version with `--build-arg TRIVY_VERSION=…`.

Note `docker build` re-runs `fetch.mjs` inside the builder, so it resolves from the
**committed `libraries.lock.json`** — after editing `libraries.yaml`, either build with
`--build-arg FETCH_ARGS=--update` or (better, so the lockfile is committed) run
`node scripts/fetch.mjs --update` first. See [Add / update libraries](#add--update-libraries).

## Run the container

The container runs the Node server (`scripts/server.mjs`) and **listens on port 80
inside the container** (`EXPOSE 80`; configurable via the `PORT` env var). Publish it to
a host port to reach it:

```bash
docker run -d --name js-cdn -p 8080:80 js-cdn:1.0
```

Then open **`http://localhost:8080/`** for the searchable catalog. The `-p HOST:CONTAINER`
flag maps a host port to the container's port 80 — use any host port you like
(`-p 9000:80` → `http://localhost:9000/`). The running container makes **no outbound
internet calls**; it only needs the inbound port you publish.

Key endpoints (relative to the published base URL):

| Path | What |
|------|------|
| `/` | searchable catalog UI |
| `/INTRO.md` | intro/landing page shown in the UI |
| `/config.json` | runtime UI config (`publicOrigin`) |
| `/USAGE.md` | how consuming apps pull files |
| `/npm/{name}@{version}/{path}` | the archived library files |
| `/catalog/index.json` | machine-readable catalog |
| `/security/scan-meta.json`, `/security/report.json`, `/security/sbom-closure.cdx.json` | SBOM + scan results |
| `/openapi.json` | OpenAPI 3.1 spec of this HTTP API (for AI agents / tooling) |
| `/skill/SKILL.md` | installable Agent Skill teaching an AI agent how to use this CDN |
| `/AI.md` | guide: using this CDN from an AI agent (linked as **♥ AI** in the UI) |
| `/media/{lib}/…` | archived screenshots of UI components (declared per library in `libraries.yaml`) |

Change the **internal** port too if port 80 is inconvenient (e.g. running unprivileged):

```bash
docker run -d -e PORT=8080 -p 8080:8080 js-cdn:1.0
```

Manage it with the usual Docker commands — `docker logs js-cdn`, `docker stop js-cdn`,
`docker rm js-cdn`.

> **Verifying it's truly offline:** `--network none` proves the server needs no network,
> but it removes the container's network namespace entirely, which also **disables
> published ports** — so `-p` won't reach it in that mode. To confirm offline behavior,
> run with `--network none` and exercise it from *inside* the container
> (`docker exec js-cdn node -e 'fetch("http://localhost:80/").then(r=>console.log(r.status))'`).
> For normal serving, use the published-port command above (it still makes no outbound calls).

## Public hostname & HTTPS

By default the copy-paste snippets and file links in the UI use whatever origin the
browser loaded the page from (e.g. `http://localhost:8080`). To make them point at the
**canonical hostname** your CDN is reachable at, set `PUBLIC_ORIGIN`:

```bash
docker run -d --name js-cdn -p 8080:80 \
  -e PUBLIC_ORIGIN=https://cdn.example.com \
  js-cdn:1.0
```

The server advertises it at `GET /config.json` (`{"publicOrigin":"…"}`) and the UI builds
all absolute links from it. Leave it unset to fall back to the browser's origin.

**Serve over HTTPS** by providing PEM files. Certs are **not** baked into the image —
mount them read-only and point env vars at the paths:

```bash
docker run -d --name js-cdn -p 443:443 \
  -e PUBLIC_ORIGIN=https://cdn.example.com \
  -e TLS_KEY=/certs/privkey.pem \
  -e TLS_CERT=/certs/fullchain.pem \
  -v /host/path/to/certs:/certs:ro \
  js-cdn:1.0
```

- `TLS_KEY` + `TLS_CERT` enable HTTPS (the default port becomes **443**).
- `TLS_CERT` may be a **full chain** (leaf + intermediates). If it holds only the leaf
  certificate, supply the **root/intermediate** bundle separately with
  `TLS_CA=/certs/chain.pem` (comma- or colon-separated for multiple files).
- Set `HTTP_REDIRECT_PORT=80` (and publish `-p 80:80`) to run a plaintext listener that
  301-redirects to the HTTPS origin.

> Private keys and certs are git-ignored (`*.pem`, `*.key`, `*.crt`, `certs/`) — keep them
> out of the image and the repo.

## Introduction page

The landing view renders **`INTRO.md`** in the main panel (click the title in the
top-left to return to it anytime). A default ships in the image at `/var/www/INTRO.md`;
replace it at runtime by mounting your own:

```bash
docker run -d --name js-cdn -p 18080:80 \
  -v ./docs/INTRO.sample.md:/var/www/INTRO.md:ro \
  js-cdn:1.0
```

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

The catalog homepage shows a security status bar (**last scanned** date + severity totals +
links) and, per version, a severity badge and an advisory table. Because a result is only a
claim as of the scan, the **"as of &lt;date&gt;"** stamp is repeated on every version badge
(clean and vulnerable) and advisory table, with the precise UTC time on hover. The top-bar
**security filter** lets you list only vulnerable libraries, everything at/above a chosen
severity, or the scanned-clean set. Findings are a **point-in-time snapshot** — the image
records when it was scanned and with what tool version; rebuild to refresh. A `SKIP_SCAN=1`
build still generates and hosts the SBOM but marks packages *not scanned* (never a false
all-clear), and the security filter disables itself.

Run the security steps locally (needs Trivy on the host):

```bash
npm run sbom       # libraries.lock.json -> reports/sbom-closure.cdx.json
# trivy sbom reports/sbom-closure.cdx.json --format json --output reports/trivy-libs.json
npm run scan       # normalize reports/* -> srv/security/* + merge into the catalog
npm run security   # sbom + scan in sequence
```

## Transfer to an offline host

```bash
docker save js-cdn:1.0 -o js-cdn-1.0.tar   # self-contained: includes the Node runtime base layers
# copy js-cdn-1.0.tar to the air-gapped machine, then:
docker load -i js-cdn-1.0.tar
docker run -d --name js-cdn -p 8080:80 js-cdn:1.0
```

Open `http://localhost:8080/` for the searchable catalog, or
`http://localhost:8080/USAGE.md` for how consuming apps pull files. The container makes no
outbound calls, so it runs unchanged on an air-gapped host (see *Run the container* above
for confirming that with `--network none`).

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
versions of one library are supported side by side), then rebuild and commit the updated
`libraries.lock.json` for reproducible builds. Two helpers below make this routine:
[`check-updates`](#check-updates--find-drift-and-bump-the-pins) finds and applies version
bumps, and [`rebuild`](#rebuild--re-pin-rebuild-redeploy-in-one-step) re-pins, rebuilds, and
redeploys in one step. The typical loop is:

```bash
npm run check-updates            # see what's behind
npm run check-updates -- --apply # bump the pins in libraries.yaml
npm run rebuild                  # re-pin lockfile, rebuild image, redeploy, health-check
git add libraries.yaml libraries.lock.json && git commit -m "bump library versions"
```

### "Latest on npm" hints

At build time, `fetch.mjs` also records each root library's **latest published version and
its publish date** from the registry — purely informational; the newer package is **not**
downloaded or served. The catalog stores it per root (`latest`, `archivedLatest`,
`updateAvailable`) plus a catalog-level `latestCheckedAt`, and the UI shows, on each
library:

- **✓ current** — the archived version is the latest on npm, or
- **⬆ update available** — npm has a newer version (with its date); the sidebar marks these
  with a ⬆ so a CDN consumer can spot them and **ask the admin to re-pin `libraries.yaml`
  and rebuild**.

Because it's a point-in-time snapshot, the line is stamped *as of* the build date. The
check is best-effort — if the registry is unreachable during the build, the hint is simply
omitted (the build still succeeds). It is captured on every build, including reproducible
(lockfile) builds, so the "latest" reflects the moment the image was built even though the
pinned closure doesn't change.

### `check-updates` — find drift and bump the pins

The UI *shows* consumers what's behind; `scripts/check-updates.mjs` is the admin tool to
act on it. It compares every root in `libraries.yaml` against the registry and reports
drift, split by kind, then optionally rewrites the manifest:

```bash
npm run check-updates                       # report only (read-only)
npm run check-updates -- --all              # also list up-to-date libraries
npm run check-updates -- --json             # machine-readable
npm run check-updates -- --apply            # write in-major bumps to libraries.yaml
npm run check-updates -- --apply --major    # also add newly-released majors
npm run check-updates -- --only recharts,chart.js   # limit to some libraries
```

- **in-major bump** (e.g. `3.8.1 → 3.9.2`) — a safe patch/minor within a major line you
  already pin; `--apply` replaces that pin in place. For the major that holds npm's
  `latest` tag it targets that exact tag (avoiding stray out-of-band publishes).
- **new major** (e.g. `2.6.0 → 4.0.0`) — only acted on with `--major`, and it's **added**
  as an extra pin, never replacing an existing one (the manifest keeps multiple majors on
  purpose). Entries pinned to `"latest"` are always current and are skipped.

Edits are surgical (only the `versions:` array changes; comments and layout are preserved).
It's read-only unless you pass `--apply`. After applying, re-pin, rebuild, and redeploy —
either by hand or with the `rebuild` helper below.

### `rebuild` — re-pin, rebuild, redeploy in one step

`scripts/rebuild.sh` runs the whole deploy flow so an admin doesn't have to remember the
sequence. By default it re-pins the lockfile, builds the image, swaps the running
container, prunes the old image, and health-checks the result:

```bash
npm run rebuild                    # re-pin + build + redeploy + prune + health check
npm run rebuild -- --no-update     # build from the committed lockfile (code-only changes)
npm run rebuild -- --no-deploy     # build only; leave the running container as-is
npm run rebuild -- --no-prune      # keep the old image
```

The **re-pin step matters**: a plain `docker build` resolves from the *committed*
`libraries.lock.json`, so it would ignore fresh `libraries.yaml` edits (like those from
`check-updates --apply`) unless the lockfile is re-pinned first — which the script does by
default (skip with `--no-update`). Remember to **commit `libraries.lock.json`** afterward
for reproducible builds.

It's env-configurable (defaults match the current deployment) and understands the same
hostname/TLS options as a manual run:

```bash
PORT=8443 PUBLIC_ORIGIN=https://cdn.example.com \
  TLS_KEY=/certs/privkey.pem TLS_CERT=/certs/fullchain.pem CERTS_DIR=/host/certs \
  npm run rebuild
```

Equivalent manual steps, if you prefer:

```bash
node scripts/fetch.mjs --update             # re-resolve + re-pin libraries.lock.json
docker build --load -t js-cdn:1.0 .         # rebuild the image with the new files
# then stop/rm the old container and docker run the new one
```

## Local iteration without Docker

```bash
npm install
npm run fetch          # populate ./srv from the lockfile (needs internet)
```

The server serves a single root, but the UI (`web/`) and the archive (`srv/`) are separate
on disk (the Docker image copies both into `/var/www`). To preview the **full** UI locally,
point `WEB_ROOT` at a directory that contains both — e.g. symlink them into one:

```bash
mkdir -p .preview && ln -sf "$PWD"/web/* "$PWD"/srv/* .preview/
WEB_ROOT="$PWD/.preview" PORT=8099 node scripts/server.mjs   # → http://localhost:8099/
```

This runs the real server, so `?min` on-demand minification and directory listings behave
exactly as in the container. (Plain `npx serve srv` only previews the archive + catalog
JSON, not the search UI.) Add `npm run security` beforehand if you want the vulnerability
badges populated locally (needs Trivy on the host).

### Screenshot cache

Screenshots declared in `libraries.yaml` are downloaded by `scripts/fetch.mjs` and archived
under `/media`. Because `srv/` is regenerated on every build, downloads are kept in a
**persistent, URL-keyed cache at `media-cache/`** (outside `srv/`) so they survive rebuilds.
Only cache **misses** hit the network — a rebuild never re-pulls (and never re-`429`s on)
images already cached. Each image is keyed by a hash of its source URL, so identical URLs
shared by multiple libraries are stored once, and `media-cache/index.json` maps every URL to
its cached file. The cache is `.gitignore`d (only `.gitkeep` is tracked); it lives on your
host and is reused across builds.

**When the cache is created / updated.** Only the **host npm commands** write to
`media-cache/`. The Docker build is a **read-only consumer** — `media-cache/` is `COPY`ed
into the builder so image builds reuse it, but a build alone never adds to your on-disk
cache (its writes land in the throwaway builder layer).

| Command | Runs where | Effect on `media-cache/` |
| --- | --- | --- |
| `npm run fetch` / `npm run update` | host | **creates + updates** — downloads any missing images, then reuses them next time |
| `npm run preload-media` | host | **warms** — seeds the cache from an already-built container, no re-downloading |
| `npm run rebuild` / `docker build` | builder stage | **read-only** — reuses the host cache; misses download inside the (discarded) build layer |

**Creating / updating** (host, needs internet only for misses):

```bash
npm run fetch     # downloads any screenshots not yet cached; re-run is a no-op for cached ones
npm run update    # re-resolves the closure and does the same for screenshots
```

**Warming from an existing container** (no downloads — the container only needs to *exist*,
running or stopped). Use this to recover the cache after a fresh clone or when the source
hosts are rate-limiting:

```bash
npm run preload-media                 # seed from the `js-cdn` container
npm run preload-media -- my-container # seed from a differently-named container
```

Typical first-time flow: warm the cache once (`preload-media`, or a plain `fetch` with
internet), after which every `npm run rebuild` is fully offline for screenshots. Adding a new
screenshot URL to `libraries.yaml` is a cache miss, so the next host `fetch`/`update`
downloads just that one and caches it.

## Image size

Because the image contains the full dependency closure (currently ~43 roots → ~600
packages) and extracts the **whole** npm package per version (unpkg-compatible; every
published path reachable), the image is on the order of ~1 GB. Pinning several majors of a
library side by side (e.g. `recharts` 2 + 3) adds each major's whole closure, so the size
grows with how many versions you keep. Levers to shrink it:

- `prune: dist` on a `libraries.yaml` entry keeps only `dist/`/`umd/`/`lib/` for that
  package (drops source maps, type defs, tests).
- Build with `--build-arg FETCH_ARGS=` and env `PEERS=0` to exclude peer dependencies
  (e.g. don't archive `react`/`react-dom`) if consumers already provide them.
