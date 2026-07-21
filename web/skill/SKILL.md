---
name: offline-js-cdn
description: >-
  Fetch frontend JavaScript/CSS library files — and their versions, dependency
  closure, Subresource Integrity (SRI) hashes, and known-vulnerability status —
  from a self-hosted, offline pseudo-CDN over HTTP. Use when adding a JS/CSS
  library (e.g. leaflet, chart.js, d3, react) to a web page, resolving a
  library's file paths or available versions, generating a `<script>`/`<link>`
  or ESM import-map snippet with integrity hashes, or building a frontend
  without npm/registry/internet access — whenever a js-frontend-cdn host is
  reachable. Not a replacement for `npm install`; it serves files over HTTP.
license: MIT
---

# Offline JS CDN

A **js-frontend-cdn** host is an offline archive of frontend JS/CSS libraries. It
serves the exact files each library publishes to npm — plus their full runtime
dependency closure — at stable, unpkg-style URLs. It also exposes a
machine-readable catalog, per-file SRI hashes, on-demand minification, ESM import
maps, and build-time SBOM + vulnerability results. The running server makes no
outbound network calls.

## Base URL

Every path below is relative to the CDN's base URL (call it `$CDN`). Determine it
in this order:

1. Use a base URL the user gave you (e.g. `http://localhost:8080`,
   `https://cdn.internal`). If you loaded this skill from a URL, that origin **is**
   `$CDN`.
2. If unsure whether a canonical origin is configured, `GET $CDN/config.json` →
   `{ "publicOrigin": "…" }`. If `publicOrigin` is non-empty, prefer it for links
   you emit to users.
3. If you have no base URL, ask the user for the CDN host. Do not guess a public
   CDN — this is a private/offline host.

The full HTTP contract is described by an OpenAPI spec at `$CDN/openapi.json`.

## Core workflow

### 1. Discover what's available — the catalog

```
GET $CDN/catalog/index.json
```

This is the source of truth. Shape (trimmed):

```jsonc
{
  "rootCount": 43, "packageCount": 567,
  "urlScheme": "/npm/{name}@{version}/{path}",
  "security": { "scanned": true, "scannedAt": "…", "totals": {"high":2}, "vulnerablePackages": 2 },
  "libraries": [
    {
      "name": "leaflet", "root": true, "license": "BSD-2-Clause",
      "description": "…", "keywords": ["gis","map"],
      "versions": [
        {
          "version": "1.9.4",
          "base": "/npm/leaflet@1.9.4/",
          "publishDate": "2023-05-18T…",
          "tarballIntegrity": "sha512-…",      // provenance of the .tgz — NOT a per-file SRI
          "importMap": "/npm/leaflet@1.9.4/importmap.json",
          "entryPoints": {
            "umd": "dist/leaflet.js", "umdGlobal": "L", "umdSri": "sha384-…",
            "esm": "dist/leaflet-src.esm.js", "esmSri": "sha384-…",
            "css": "dist/leaflet.css", "cssSri": "sha384-…"
          },
          "security": { "worst": "none", "counts": {} }   // present only when scanned
        }
      ]
    }
  ]
}
```

- `root: true` = a library the operator pinned; `false` = pulled in as a dependency.
  Both are real, fetchable files.
- To find a library, match the user's request against `name`, `keywords`, `tags`,
  and `description`. Pick a `version` (prefer an exact one for anything
  reproducible; `@latest` is an alias to the newest pinned version, not a live one).

### 2. Build a file URL

```
$CDN/npm/{name}@{version}/{path}
```

Examples:
- `$CDN/npm/leaflet@1.9.4/dist/leaflet.js`
- `$CDN/npm/@codemirror/state@6.7.1/dist/index.js`  (scoped name keeps its slash)

Take `{path}` from `entryPoints` (for the main build) or from the directory
listing: `GET $CDN/npm/{name}@{version}/?json` → `{ entries: [{name, dir, size}] }`.

### 3. Emit a snippet

**Plain `<script>` (UMD, exposes a global)** — always pin with the per-file SRI:

```html
<link rel="stylesheet" href="$CDN/npm/leaflet@1.9.4/dist/leaflet.css"
      integrity="{cssSri}" crossorigin="anonymous" />
<script src="$CDN/npm/leaflet@1.9.4/dist/leaflet.js"
        integrity="{umdSri}" crossorigin="anonymous"></script>
<!-- window.{umdGlobal} is now available (e.g. L) -->
```

Use `entryPoints.umdSri` / `cssSri` for the `integrity` value. **Never** use
`tarballIntegrity` in a `<script integrity>` — it hashes the whole package archive,
not the file, and the browser will reject it.

**ESM via import map (resolves the whole dependency closure, no bundler):**

```html
<!-- 1) fetch $CDN/npm/{name}@{version}/importmap.json and paste its contents here -->
<script type="importmap"> …contents of importmap.json… </script>
<script type="module">
  import * as lib from "{name}";
</script>
```

The import map maps the library **and all its transitive deps** to archived files
(with `scopes` for version conflicts). Prefix the URLs inside it with `$CDN` if they
are site-root-relative.

## Handy modifiers

- **Minify on the fly:** append `?min` to any `.js`/`.css` URL → esbuild-minified,
  cached. Response carries `X-Minified: 1`, `X-Original-Bytes`, `X-Minified-Bytes`.
- **Get an SRI hash for any file:** append `?sri` →
  `{ "algorithm":"sha384", "bytes":…, "integrity":"sha384-…" }`. Combine `?min&sri`
  for the minified variant's hash (it differs from the original).
- **Directory listing:** append `?json` to a directory URL.

## Security / vulnerabilities

The catalog's per-version `security` block (when `security.scanned`) reports known
CVEs: `worst` severity, `counts`, and `advisories[]` (`id`, `severity`,
`fixedVersion`, `summary`). Aggregate results and downloads:

- `GET $CDN/security/scan-meta.json` — when scanned, tool, totals. `scanned:false`
  means the SBOM is hosted but packages were not scanned (not a clean bill).
- `GET $CDN/security/report.json` — full advisories keyed by `name@version`.
- `GET $CDN/security/sbom-closure.cdx.json` — CycloneDX SBOM to re-scan yourself.

When you recommend a version, check its `security.worst`; prefer a clean version or
one at/after a listed `fixedVersion`, and tell the user if only vulnerable versions
are archived. Findings are point-in-time (`scannedAt`).

## Rules of thumb

- Prefer exact `@version` over `@latest` in anything reproducible.
- Always add `integrity` + `crossorigin="anonymous"` to `<script>`/`<link>` tags,
  using the catalog's per-file `*Sri`.
- If `entryPoints.unresolvedBareImports` is non-empty for an ESM entry, that dep is
  not archived — warn the user to have the operator add it and rebuild.
- This host serves files, not the npm registry protocol; it is not an `npm install`
  mirror. For `<script>`/import-map usage it is complete.
