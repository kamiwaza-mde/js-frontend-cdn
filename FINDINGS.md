# Front-End JavaScript Libraries — Findings

Inventory of client-side JS libraries used across the projects under `~/github`,
gathered as the starting point for the `js-frontend-cdn` project.

- Scanned: **95** `package.json` files (excluding `node_modules`, `.next`, `dist`, `build`, `.git`)
- Scope: viz / graph / chart / geospatial / editor / data-manipulation / in-browser-DB libraries (framework & build tooling excluded)
- Generated: 2026-07-06

Regenerate any time with:

```bash
ONLY=frontend ./find-js-libraries.sh    # curated front-end set (this report)
ONLY=geo      ./find-js-libraries.sh    # geospatial only
ONLY='cytoscape|d3' ./find-js-libraries.sh   # custom regex
```

## Files in this directory

| File | What it is |
|------|------------|
| `find-js-libraries.sh` | The scanner script (portable to macOS bash 3.2; requires `jq`) |
| `frontend-libraries-report.txt` | Full `ONLY=frontend` run: per-project breakdown + aggregated table |
| `all-libraries-report.txt` | Full unfiltered run (every declared dependency, all 95 package.json) |
| `FINDINGS.md` | This summary |

## Libraries by category

### Graph / network visualization
| Library | Projects | Version(s) |
|---------|---------|-----------|
| cytoscape + cytoscape-fcose | kamiwaza-extensions-kaizen, aftc-ndge/…kaizen-main (kaizenv3 frontends) | ^3.33.2 / ^2.2.0 |
| vis-network | graphiti-explore (overwatch + sales-demo frontends) | ^10.0.2 |
| @xyflow/react | kz-architecture-viewer | ^12.4.0 |
| elkjs | kz-architecture-viewer | ^0.11.1 |
| react-force-graph-2d | ontology-appgardern-app-graphrag/frontend | ^1.29.0 |
| d3 | kz-architecture-viewer, link16/apps/link16/frontend | (see report) |

### Charts / plotting
| Library | Projects | Version(s) |
|---------|---------|-----------|
| recharts | spire, kz-spire, ostraca, marlog logistics (5 projects) | ^2.15.2, ^3.7.0, ^3.8.1 ⚠️ v2/v3 mix |
| plotly.js / react-plotly.js | aftc-ndge/…/aftc-analytics/frontend | ^2.35.2 / ^2.6.0 |
| chart.js / react-chartjs-2 | assessment-path/frontend | ^4.4.8 / ^5.3.0 |

### Geospatial / mapping
| Library | Projects | Version(s) |
|---------|---------|-----------|
| leaflet + react-leaflet | Palantir-Leech-Demo/frontend, link16/apps/link16/frontend | ^1.9.4 / ^4.2.1, ^5.0.0 ⚠️ v4/v5 mix |
| maplibre-gl + react-map-gl | spire/frontend, kz-spire/frontend | ^5.24.0 / ^8.1.1 |

> No geospatial analysis/projection libs present (no turf, proj4, topojson, deck.gl, cesium, openlayers). The scanner pattern will catch them if added later.

### Data manipulation / spreadsheets
| Library | Projects | Version(s) |
|---------|---------|-----------|
| papaparse (CSV) | ai-chatbot apps, tool-logistics-analysis | ^5.4.1, ^5.5.2 |
| xlsx | kaizenv3 frontends | ^0.18.5 |
| exceljs | kaizenv3 frontends | ^4.4.0 |

> No general utility libs (lodash, ramda, arquero, danfo) anywhere in the fleet.

### Document / code editors
| Library | Projects | Version(s) |
|---------|---------|-----------|
| @codemirror/* suite | ai-chatbot apps | ^6.x |
| pdfjs-dist | kamiwaza/llamacpp/…/webui | ^5.4.54 |
| pdf-lib | kamiwaza-docs | ^1.17.1 |
| react-pdf | kaizenv3 frontends, genai-asia-platform/document-viewer | ^9.1.0, ^10.2.0 |

### Animation
| Library | Projects | Version(s) |
|---------|---------|-----------|
| framer-motion | ai-chatbot apps, marlog logistics | ^11.3.19, catalog: |

### Client-side data / DB
| Library | Projects | Notes |
|---------|---------|-------|
| dexie | kamiwaza/llamacpp/…/webui | IndexedDB wrapper (closest thing to "SQL in the browser") |
| drizzle-orm / -kit / -zod | marlog (lib/db, api-server, scripts), ai-chatbot apps | SQL ORM — used **server/edge-side**, not in the browser |

> **No in-browser SQL engine** in the fleet (no sql.js, alasql, duckdb-wasm, pglite, wa-sqlite).

## Notable version conflicts (candidates to standardize)

- **recharts** — v2 and v3 both in use (breaking chart API changes)
- **react-leaflet** — v4 and v5 both in use
- **react-pdf** — v9 and v10 both in use
