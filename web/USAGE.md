# Offline JS CDN — How to pull files

This server is a **self-hosted, version-pinned archive** of frontend JavaScript
libraries. It serves the exact files each library publishes to npm, at stable
CDN-style URLs, with **no internet access required**. Point your build process or
HTML pages at it the same way you would point at unpkg or jsDelivr.

Replace `HOST:PORT` below with wherever this container is reachable (e.g.
`localhost:8080` or an internal hostname).

---

## URL scheme

```
http://HOST:PORT/npm/{name}@{version}/{path}
```

- Unscoped:  `http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js`
- Scoped:    `http://HOST:PORT/npm/@xyflow/react@12.4.0/dist/umd/index.js`
- Newest pinned version alias: `http://HOST:PORT/npm/leaflet@latest/dist/leaflet.js`

`{path}` is any file the package ships — identical layout to unpkg/jsDelivr. Browse a
package's tree in the directory listing, e.g. `http://HOST:PORT/npm/leaflet@1.9.4/`.

> Prefer an **exact `@version`** in anything reproducible (CI, build scripts). Use
> `@latest` only for throwaway/dev — it points at the newest version that was pinned
> when the image was built, not a live "latest".

---

## Discover what's available (programmatic)

Fetch the catalog index and enumerate libraries, versions, publish dates, entry
points, and integrity hashes:

```bash
curl -s http://HOST:PORT/catalog/index.json | jq '.libraries[] | {name, versions: [.versions[].version]}'
```

Each version record includes:

```jsonc
{
  "version": "1.9.4",
  "publishDate": "2023-05-18T...",
  "tarballIntegrity": "sha512-...",   // hash of the whole npm .tgz — provenance only,
                                       // NOT usable as a per-file <script integrity=...>
  "fileCount": 42,
  "base": "/npm/leaflet@1.9.4/",
  "entryPoints": {
    "umd": "dist/leaflet.js",         // browser <script> build (if published)
    "umdGlobal": null,                 // exposed window global, when known
    "umdSri": "sha384-...",            // per-file SRI for the UMD build (paste into integrity=)
    "esm": "dist/leaflet-src.esm.js", // ESM entry (if published)
    "esmSri": "sha384-...",            // per-file SRI for the ESM build
    "css": "dist/leaflet.css",        // stylesheet entry (if published)
    "cssSri": "sha384-...",            // per-file SRI for the stylesheet
    "unresolvedBareImports": []        // ESM deps NOT in this archive (see caveat)
  }
}
```

> **`tarballIntegrity` vs. `*Sri`.** `tarballIntegrity` hashes the entire published npm
> tarball; it proves the archived package is the authentic npm release (verified at build
> time) but it is **not** the hash of any single served file, so it cannot go in a
> `<script integrity>` attribute. The `entryPoints.*Sri` values **are** per-file hashes —
> those are what you pin. For any other file, or for the minified (`?min`) variant, ask
> the server (see *Subresource Integrity* below).

A build script can resolve paths dynamically instead of hard-coding them:

```bash
BASE=$(curl -s http://HOST:PORT/catalog/index.json \
  | jq -r '.libraries[] | select(.name=="leaflet") | .versions[-1].base')
curl -O "http://HOST:PORT${BASE}dist/leaflet.js"
```

---

## Consume the files

### 1. Download in a build step (curl / wget)

```bash
curl -fO http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js
wget      http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.css
```

### 2. Plain HTML page — `<script>` (UMD build, exposes a global)

```html
<link rel="stylesheet" href="http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.css" />
<script src="http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
  const map = L.map('map'); // L is the global exposed by the UMD build
</script>
```

Pin the file with Subresource Integrity so the browser refuses to run it if the bytes
don't match. Use the per-file `entryPoints.umdSri` / `cssSri` from the catalog (the web
UI's copy-paste snippet includes it automatically):

```html
<script src="http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js"
        integrity="sha384-..." crossorigin="anonymous"></script>
```

> Use the `*Sri` field, **not** `tarballIntegrity` — the latter hashes the whole package
> archive, not this file, so the browser would reject it. See *Subresource Integrity*
> below for other files and the `?min` variant.

### 3. Plain HTML page — ESM via import map (transitive deps resolved)

This archive contains the **full dependency closure** of every library, and generates a
ready-made import map per library at `/npm/{name}@{version}/importmap.json` that maps the
library *and all its transitive dependencies* to their archived files. Paste its contents
inline (import maps must be inline, and one applies to the whole document):

```html
<!-- 1) Fetch /npm/@codemirror/lang-javascript@6.2.2/importmap.json and paste it here.
        It resolves @codemirror/*, @lezer/*, etc. entirely from this server. -->
<script type="importmap">
{ "imports": { "@codemirror/state": "http://HOST:PORT/npm/@codemirror/state@6.7.1/dist/index.js", ... } }
</script>

<!-- 2) Then import normally — no bundler, no internet. -->
<script type="module">
  import { EditorView } from "@codemirror/view";
  import { javascript } from "@codemirror/lang-javascript";
</script>
```

The import map includes `scopes` when two libraries need different versions of the same
dependency, so version conflicts resolve correctly. Prefix the URLs with your
`HOST:PORT` (the file uses site-root-relative paths by default).

### 4. Bundler apps (Vite/webpack/etc.)

The bundler still resolves imports from your local `node_modules`, so this archive is
**not** a replacement for `npm install`. Use it to fetch specific files (e.g. a UMD
build, a worker, a wasm asset, a stylesheet) at build time, or to serve assets your app
loads at runtime by URL.

---

## On-demand minification (`?min`)

Many npm packages ship their `<script>`/UMD build already minified, but their ESM builds
(and some others) are shipped unminified. Append **`?min`** (or `?minify`) to any `.js`,
`.mjs`, `.cjs`, or `.css` URL and the server minifies it on the fly with esbuild — locally,
no internet — and caches the result so repeat requests are instant.

```bash
# original vs minified
curl -sI http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet-src.esm.js      | grep -i content-length
curl -sI http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet-src.esm.js?min  | grep -iE 'content-length|x-minified'
```

The minified response carries `X-Minified: 1` plus `X-Original-Bytes` / `X-Minified-Bytes`
headers. Use it anywhere a file URL is accepted:

```html
<script type="module">
  import * as L from "http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet-src.esm.js?min";
</script>
```

The catalog shows a **minified / not-minified** badge per build, and a **minify ↧** link on
any build that isn't already minified. Minification is per-file (it does not bundle in a
file's imported dependencies), so for a single self-contained payload prefer the package's
own UMD build or an import map covering the closure.

---

## Subresource Integrity (SRI)

[SRI](https://developer.mozilla.org/docs/Web/Security/Subresource_Integrity) lets the
browser verify a file's exact contents and refuse to run it if the bytes don't match the
hash you pinned — protection against a tampered or swapped file. You supply the hash via
the `integrity` attribute on a `<script>` or `<link>` tag.

There are **two** ways to get a hash here:

**1. Baked into the catalog (entry points).** Each version's `entryPoints` carries a
per-file `umdSri` / `esmSri` / `cssSri` (SHA-384). The web UI's copy-paste `<script>`
snippet already includes `integrity="…" crossorigin="anonymous"`; the entry-point table
also has a **SRI ⧉** button to copy just the hash.

```bash
curl -s http://HOST:PORT/catalog/index.json \
  | jq -r '.libraries[] | select(.name=="leaflet") | .versions[-1].entryPoints.umdSri'
# sha384-…
```

**2. On demand, for any file (`?sri`).** Append `?sri` to any file URL and the server
returns its SRI as JSON — works for every archived file, not just detected entry points:

```bash
curl -s http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js?sri
# {"file":"/npm/leaflet@1.9.4/dist/leaflet.js","minified":false,"algorithm":"sha384","bytes":147512,"integrity":"sha384-…"}
```

Combine it with `?min` to get the hash of the **minified** variant — the minified bytes
differ from the original, so you must pin the hash of whatever you actually load:

```bash
curl -s "http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet-src.esm.js?min&sri" | jq -r .integrity
```

> **Provenance vs. per-file SRI.** The version record's `tarballIntegrity` hashes the whole
> npm `.tgz` — it proves the package is the authentic npm publish (verified at build time)
> but is **not** a valid `<script integrity>` for any single file. Always pin with a `*Sri`
> value or a `?sri` response, never `tarballIntegrity`.

> Import maps: the stable `<script type="importmap">` form does not carry integrity in a
> cross-browser way, so the ESM snippets omit it. For ESM you can still pin by importing
> the file URL directly with an `integrity`-bearing `<script type="module">` where your
> target browsers support it, or rely on the immutable, offline origin.

---

## Security: SBOM & known vulnerabilities

This image ships a **CycloneDX SBOM** of everything it serves and the results of a
build-time vulnerability scan (Trivy). It's all hosted locally — no internet needed to
read it.

```bash
# What was scanned, when, and with what tool (severity totals included)
curl -s http://HOST:PORT/security/scan-meta.json | jq

# Full advisory records, keyed by name@version
curl -s http://HOST:PORT/security/report.json | jq '.findings'

# The SBOM (feed to your own Trivy/Grype/OSV for a fresh scan against a newer DB)
curl -sO http://HOST:PORT/security/sbom-closure.cdx.json
```

The catalog also carries the findings inline so the web UI can render them from one fetch —
each version record gains a `security` block:

```jsonc
{
  "version": "1.2.3",
  "security": {
    "worst": "high",
    "counts": { "high": 1, "low": 2 },
    "advisories": [
      { "id": "CVE-…", "severity": "high", "fixedVersion": "1.2.4", "summary": "…", "source": "trivy" }
    ]
  }
}
```

> Findings are a **point-in-time snapshot** taken when the image was built; advisory
> databases change. `scan-meta.json.scannedAt` tells you as-of when. Re-scan the hosted
> SBOM (or rebuild the image) for a current view. If a build sets `SKIP_SCAN=1`,
> `scanned` is `false` — the SBOM is present but packages were not scanned.

---

## Root libraries vs. dependencies

The catalog marks each package as a **library** (a root you listed in `libraries.yaml`)
or a **dependency** (pulled in to complete the closure). The web UI shows roots by
default; tick *"include pulled-in dependencies"* to browse everything. Both are served
identically at `/npm/{name}@{version}/…` — dependencies are real, fetchable files too.

If a rare ESM entry still can't be resolved from the archive, the catalog flags it under
`entryPoints.unresolvedBareImports` (this is normally empty now that the full closure is
archived). Add the missing package to `libraries.yaml` and rebuild if you hit one.

---

## Adding or updating libraries

Edit `libraries.yaml` in the source repo and rebuild the image (the build machine needs
internet; the resulting image does not). See the repo `README.md` for the build/transfer
workflow.
