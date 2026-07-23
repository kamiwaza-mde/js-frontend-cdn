# media-cache — third-party asset cache (NOT our content)

**We do not own, and claim no rights to, the image files in this directory.**

These are screenshots, diagrams, demo GIFs, and logos that belong to their
respective upstream authors and projects. They are stored here **solely as a
local build/CI cache** so that repeated container builds do not re-download the
same images from upstream hosts on every run — which both wastes bandwidth and
trips rate limits (HTTP 429) on services like Wikimedia and GitHub.

## What these files are

- Each file is named `<sha1-of-source-URL>.<ext>` — the filename is a content
  address derived from the **original URL it was fetched from**, nothing more.
- [`index.json`](index.json) maps every source URL to its cached filename. That
  file is the authoritative record of provenance.
- Upstream sources include (non-exhaustive): `upload.wikimedia.org`,
  `raw.githubusercontent.com`, `reactflow.dev`, `maplibre.org`,
  `vasturiano.github.io`, `visgl.github.io`, `www.jasondavies.com`,
  `quickchart.io`.

## Rights and licensing

All rights to these images remain with their original owners. Their inclusion
here is **not** a claim of authorship, ownership, or license by this project.
Each asset is governed by the license/terms of its upstream source. If you are a
rights holder and want an asset removed from this cache, delete its entry from
`index.json` and the corresponding file — the cache is fully regenerable and
nothing depends on any single file being present.

## How to regenerate

This directory is disposable. To rebuild it from scratch, empty it and re-run the
fetch (`node scripts/fetch.mjs`) or `npm run preload-media`; `fetch.mjs` will
re-download only the entries it can't find in the cache.

## Why this lives on its own branch

To keep binary churn out of `main`, this cache is maintained on the orphan
`media-cache` branch and pulled into the build context at CI time. Use
[`scripts/media-cache-branch.sh`](../scripts/media-cache-branch.sh) to keep the
branch and your working tree in sync — do not hand-edit the branch.
