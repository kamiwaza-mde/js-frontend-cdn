# Welcome to the Offline JS CDN

A **self-hosted, version-pinned archive** of frontend JavaScript libraries — a private
pseudo-CDN that runs entirely **offline**. Every library is stored with its *full
dependency closure*, so `<script>` tags and no-bundler ESM resolve without ever reaching
the public internet.

> This is a **sample** `INTRO.md`. Copy it to `web/INTRO.md` to ship it in the image, or
> mount it at `/var/www/INTRO.md` to override the intro at runtime. Markdown is rendered
> in the main panel; click the title in the top-left corner to return here anytime.

## What's in the archive

- **Root libraries** you pinned in `libraries.yaml`, each at one or more versions.
- Their **entire transitive dependency closure**, resolved semver-aware at build time.
- For every package: detected **UMD / ESM / CSS** entry points, an **SRI integrity**
  hash, publish date, **SPDX license**, and a generated **import map** (with `scopes`
  for diamond version conflicts).

## What you can do here

| Capability | How |
|------------|-----|
| **Search** | By name, description, keyword, version, publish date, or license |
| **Filter by license** | Pick a license (e.g. `MIT`, `Apache-2.0`) from the top-bar dropdown |
| **Filter by security** | Only-vulnerable, a severity floor, or "no known CVEs" |
| **Copy snippets** | Ready-to-paste `<script>` tags, ESM import maps, or `curl` commands |
| **Browse files** | Expand any package to see every file; pull minified builds on demand |
| **Include dependencies** | Toggle between root libraries and the full pulled-in closure |

### Searching

The search box matches across weighted fields, so precise hits (an exact **name** or a
curated **tag**) rank above fuzzy ones (a keyword carried by a dependency). Examples:

- `chart` — charting libraries first, then things that merely depend on one
- `apache-2.0` — everything under that license
- `2.x` or a date like `2024` — narrow by version or publish year
- Press `/` to jump to the box; `↑`/`↓` to move through results

### Pulling files

Each library page gives you copy-paste snippets pointed at **this host**. For a plain
page:

```html
<script src="https://your-cdn.example.com/npm/leaflet@1.9.4/dist/leaflet.js"></script>
```

Or resolve bare ESM imports from the archive with the generated import map:

```html
<script type="importmap"> … see importmap.json … </script>
<script type="module">
  import * as L from "leaflet";
</script>
```

Append `?min` to any JS/CSS URL to have the server minify it on the fly (cached
thereafter) — handy for the unminified ESM builds npm ships.

## Supply-chain transparency

Every build publishes a CycloneDX **SBOM** and a point-in-time **vulnerability scan**.
The banner at the top shows when the archive was **last scanned**; per-version badges and
advisory tables carry the same **"as of" date**, because a clean result is only a claim as
of that scan. Machine-readable results live under `/security/`:

- `/security/scan-meta.json` — scan time, tool versions, severity totals
- `/security/report.json` — full per-package advisory records
- `/security/sbom-closure.cdx.json` — the CycloneDX SBOM

## Fully offline

The running server makes **no outbound calls**. It only needs the inbound port you
publish, minifies locally with esbuild, and serves everything — catalog, files, SBOM, and
scan results — from inside the image.

---

*Pick a library from the list on the left to get started.*
