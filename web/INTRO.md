# Offline JS CDN

A **self-hosted, version-pinned archive** of frontend JavaScript libraries — a private
pseudo-CDN you can run entirely offline. Every library is stored with its full
dependency closure, so no-bundler ESM and `<script>` tags resolve without ever reaching
the public internet.

## What you can do here

- **Search** the catalog by name, description, keyword, version, or publish date.
- **Filter** by **license** or by **security status** (only vulnerable, a severity floor,
  or "no known CVEs") using the controls in the top bar.
- **Copy ready-to-paste snippets** — plain `<script>` tags, ESM import maps, or direct
  download commands — pointed at this host.
- **Browse every file** in a package and pull minified builds on demand (append `?min`
  to any JS/CSS URL).

## Supply-chain transparency

Each build publishes a CycloneDX **SBOM** and a point-in-time **vulnerability scan**. The
banner above shows when the archive was **last scanned**; per-version badges and advisory
tables carry the same "as of" date, because a clean result is only a claim as of that scan.

> Pick a library from the list on the left to see its versions, files, and snippets — or
> click the title in the top-left corner anytime to return to this page.

*This introduction is `INTRO.md`. It ships with the image and can be replaced at runtime
by mounting your own file over it — see the deployment notes in the README.*
