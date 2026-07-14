# Offline Pseudo-CDN for Frontend JS Libraries

## Context

We build frontend apps (30 React/bundler projects under `~/github`) in environments
with **no internet access**. We need a self-hosted, Docker-packaged archive of the
JavaScript libraries those apps use, so builds and pages can pull library files
locally instead of from unpkg/jsDelivr/npm.

The library inventory has already been gathered (`find-js-libraries.sh`, `FINDINGS.md`,
`*-report.txt`): 39 distinct front-end libraries, with several deliberate multi-version
cases (recharts v2/v3, react-leaflet v4/v5, react-pdf v9/v10).

**Decided scope (per discussion):**
- **Raw file archive** consumption model — store and serve each *named* library's files,
  version-keyed, with a searchable catalog. **Non-goal:** transitive dependency
  resolution, an npm registry protocol, or making bundler `npm install` work offline.
  Consumers reference specific files by URL (script tags, import maps, or manual fetch).
- **Pinned manifest + lockfile** — reproducible, verifiable builds. `latest` is allowed
  in the manifest but resolves-and-pins into the lockfile at build time.
- **Static generated catalog** — build-time HTML + JSON index with client-side search;
  no live backend at runtime.

Intended outcome: `docker build` (online) produces an image that, run offline, serves
every pinned library file at stable CDN-style URLs plus a searchable web catalog.

**Consumers are mixed:** some projects are bundler-based React apps, but others are
plain single-page HTML files using `<script src>` / import maps. The static file archive
serves both. Plain HTML pages are in fact the ideal fit — they reference files by URL
directly. Two consequences the catalog must address:
- **Entry points:** HTML authors need the right build. Surface, per version, the UMD/
  global build (+ the exposed `window` global name) and the ESM entry path, and generate
  copy-paste `<script>` and import-map snippets for each.
- **ESM-only caveat:** a few libs ship only ESM with bare `import 'x'` statements, which
  a no-bundler HTML page can't resolve unless `x` is also archived. Since transitive
  resolution is de-scoped, the fix is explicit: add `x` as its own `libraries.yaml` entry
  and map it in the import map. The catalog flags libs whose ESM entry has unresolved
  bare imports so it's clear when this applies.

## Architecture

Multi-stage Docker build:

1. **Builder stage (internet-connected):** a Node script reads the manifest, resolves
   versions against `registry.npmjs.org`, downloads the exact npm tarball for each
   `name@version`, verifies its SRI integrity hash, extracts the package contents into a
   version-keyed directory, and generates the catalog index + static search UI.
2. **Runtime stage (offline):** `nginx` serves the extracted files and the catalog.
   No network access required.

### URL scheme (jsDelivr-compatible)

```
/npm/{name}@{version}/{path...}          # e.g. /npm/recharts@2.15.2/umd/Recharts.js
/npm/@{scope}/{name}@{version}/{path...} # scoped, e.g. /npm/@xyflow/react@12.4.0/dist/...
/npm/{name}@latest/{path...}             # alias -> newest pinned version (build-time symlink)
```

We extract the **whole** npm package (identical to what unpkg/jsDelivr expose), so any
file the package publishes is reachable and any build process can grab exactly the path
it needs. Apps can migrate by repointing an existing jsDelivr/unpkg base URL at our host.

### Catalog & search

- `/catalog/index.json` — array of `{ name, description, keywords, homepage, versions:
  [{ version, publishDate, integrity, fileCount, entryPoints }] }`, where `entryPoints`
  captures `{ umd, umdGlobal, esm, unresolvedBareImports[] }` derived from the package's
  `package.json` (`main`/`module`/`browser`/`unpkg`/`jsdelivr` fields, `exports`) plus a
  light scan of the ESM entry for bare `import` specifiers. Publish dates come from
  registry `time` metadata.
- `/` (index.html) — static SPA using **minisearch** (already in-fleet) over
  `index.json`; searchable by name, description, date, and version. Each result links to
  its files and shows copy-paste `<script>` (UMD) and import-map (ESM) snippets, and
  warns when an ESM entry has unresolved bare imports.

## Repository layout (to create)

```
js-frontend-cdn/
  libraries.yaml            # the manifest (hand-edited): packages + version specs
  libraries.lock.json       # generated lockfile: resolved versions + tarball + integrity
  scripts/
    fetch.mjs               # builder: resolve -> download -> verify -> extract -> catalog
    build-catalog.mjs       # generate catalog/index.json (called by fetch.mjs)
  web/
    index.html              # static catalog SPA shell
    app.js                  # minisearch-backed search over /catalog/index.json
    style.css
    USAGE.md                # served usage guide (baked into image) - see below
  nginx.conf                # runtime static-serving config
  Dockerfile                # multi-stage: builder (online) -> nginx (offline)
  README.md                 # repo README (how to build/update the image)
  # existing inventory files (find-js-libraries.sh, FINDINGS.md, *-report.txt) kept as-is
```

### Served usage guide (`web/USAGE.md`, baked into the image)

A README that ships **inside the container** and is served at `/USAGE.md` (and linked
from / rendered on the catalog homepage), so any build process or developer at the
destination can learn how to pull files without external docs. It documents:
- **Base URL & URL scheme** — `http://<host>:<port>/npm/{name}@{version}/{path}`,
  including scoped packages and the `@latest` alias.
- **Programmatic discovery** — how to fetch `/catalog/index.json` to enumerate available
  libraries, versions, publish dates, and entry points (so a build script can resolve
  paths dynamically instead of hard-coding them).
- **Copy-paste examples per consumer type:** `curl`/`wget` download, plain-HTML
  `<script src>` (UMD + global name), ESM `<script type="module">` + import map, and a
  note on the ESM bare-import caveat.
- **Version pinning guidance** — prefer exact `@version` paths in build processes; use
  `@latest` only for throwaway/dev.
- **Integrity** — the SRI hash for each file is available in `/catalog/index.json` for
  consumers that want `<script integrity=...>` / subresource verification.

### Manifest format (`libraries.yaml`)

```yaml
# Each entry pins one or more versions. `latest` resolves at build time and is
# written into libraries.lock.json for reproducibility.
libraries:
  - name: recharts
    versions: ["2.15.2", "3.8.1"]      # multi-version by design
  - name: "@xyflow/react"
    versions: ["12.4.0"]
  - name: leaflet
    versions: ["latest"]
```

### Lockfile (`libraries.lock.json`, generated)

Per resolved `name@version`: exact version, `dist.tarball` URL, `dist.integrity` (SRI),
resolved publish date. Committed to the repo. `fetch.mjs` prefers the lockfile when
present (fully reproducible) and only hits the registry for entries missing/changed or
when `--update` is passed.

## Build pipeline (`scripts/fetch.mjs`)

Node built-ins where possible (`fetch`, `crypto`, `zlib`); minimal deps (`js-yaml` for
the manifest, system `tar` for extraction). Steps:

1. Parse `libraries.yaml`.
2. For each `name@spec`: resolve to a concrete version via the registry `packument`
   (`latest` -> dist-tags.latest; explicit -> as-is). Skip resolution if already locked
   and not `--update`.
3. Download `dist.tarball`; verify bytes against `dist.integrity` (fail build on
   mismatch). Write/refresh the lockfile entry.
4. Extract into `srv/npm/{name}@{version}/` (strip the `package/` prefix).
5. Create/refresh the `@latest` alias for the newest pinned version of each name.
6. Emit `srv/catalog/index.json` via `build-catalog.mjs`.

Fail-fast on any download/integrity error so a broken image is never produced.

## Docker

- **Builder:** `node:22` (or `node:22-slim` + `tar`). Runs `npm ci` for the two script
  deps, then `node scripts/fetch.mjs`. This is the only stage needing internet.
- **Runtime:** `nginx:alpine`. Copies `srv/` -> `/usr/share/nginx/html/`, plus
  `web/` -> catalog root and `nginx.conf`. `autoindex on` for directory browsing;
  long-lived immutable cache headers on `/npm/*` (version-keyed = safe); CORS
  `Access-Control-Allow-Origin: *` so any app can fetch cross-origin.

All library files are baked into the runtime image at build time (a `COPY`, not a
volume/bind-mount), so the image is self-contained and portable.

### Transfer to the offline environment

```bash
# Online build machine:
docker build -t js-cdn:1.0 .
docker save js-cdn:1.0 -o js-cdn-1.0.tar   # one tarball; includes the nginx base layers

# Move js-cdn-1.0.tar to the destination, then on the air-gapped machine:
docker load -i js-cdn-1.0.tar
docker run --network none -p 8080:80 js-cdn:1.0
```

**Image size:** the plan extracts the *whole* npm package per version (unpkg-compatible,
most robust — every published path reachable), which also bundles READMEs, source maps,
TS type defs, and all build variants. For 39 libs across multiple versions expect roughly
tens-to-low-hundreds of MB in the `docker save` tarball (fine to transfer). If a leaner
image is needed later, `fetch.mjs` can optionally prune to `dist/`/`umd/` at extract time
via a manifest flag — trading some path coverage for size. Default: whole package.

## Verification

1. `docker build -t js-cdn .` completes online; lockfile is written/updated.
2. `docker run --network none -p 8080:80 js-cdn` — confirm it serves **with networking
   disabled** (proves true offline self-hosting).
3. `curl -f http://localhost:8080/npm/recharts@2.15.2/package.json` returns 200; fetch a
   known dist file (e.g. a UMD build) and confirm bytes are non-empty.
4. Confirm a second, side-by-side version resolves independently
   (`/npm/recharts@3.8.1/...`) and `/npm/recharts@latest/...` maps to the newest pinned.
5. Open `http://localhost:8080/` — search "chart"/"leaflet"/a date/version and confirm
   the catalog filters and links resolve to real files.
6. Integrity negative test: corrupt a lockfile hash, rebuild, confirm the build fails.
7. Portability: `docker save` -> `docker load` on a clean host, run with `--network none`,
   and confirm files + `/USAGE.md` + catalog all serve without any external pull.
```
