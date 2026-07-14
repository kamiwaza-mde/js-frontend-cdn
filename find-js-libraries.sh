#!/usr/bin/env bash
#
# find-js-libraries.sh
#
# Scans all front-end projects under a root directory for the JavaScript
# libraries they declare in package.json, and reports which libraries are
# used and in how many projects.
#
# Usage:
#   ./find-js-libraries.sh [ROOT_DIR]
#
#   ROOT_DIR   Directory to scan (default: current directory)
#
# Options via environment variables:
#   DEPS=all|prod|dev   Which dependency sets to include (default: all)
#                       prod = dependencies + peerDependencies + optionalDependencies
#                       dev  = devDependencies
#                       all  = everything
#
#   ONLY=<regex>        Case-insensitive regex; keep only libraries whose name
#                       matches. Use the shortcut ONLY=frontend to filter to the
#                       curated set of client-side viz / graph / map / 3D / chart
#                       / editor / data-manipulation / in-browser-DB libraries
#                       (cytoscape, d3, plotly, leaflet, recharts, dexie, xlsx…).
#
# Output:
#   1. A per-project breakdown of declared libraries.
#   2. An aggregated, sorted table of every library and the number of
#      projects that use it (most-used first), with sample versions.
#
# Requires: jq
#
set -euo pipefail

ROOT_DIR="${1:-.}"
DEPS="${DEPS:-all}"
ONLY="${ONLY:-}"

# Curated regex of client-side viz / graph / map / 3D / chart / editor /
# data-manipulation / in-browser-DB libraries. Excludes framework & build
# tooling (react, typescript, eslint, vite, tailwind, etc.).
FRONTEND_RE='cytoscape|(^|[/-])d3([/-]|$)|three|@react-three|plotly|chart\.?js|recharts|victory|@?nivo|@?visx|echarts|highcharts|apexcharts|vega|sigma|graphology|vis-network|@xyflow|reactflow|elkjs|dagre|force-graph|konva|fabric|pixi|babylon|framer-motion|lottie|@antv|amcharts|uplot|dygraph|regl|codemirror|monaco-editor|excalidraw|tldraw|mermaid|markmap|pdfjs-dist|pdf-lib|react-pdf|dexie|pouchdb|lokijs|rxdb|sql\.js|alasql|duckdb|pglite|wa-sqlite|drizzle|kysely|knex|papaparse|xlsx|exceljs|arquero|danfo|crossfilter|lodash|underscore|ramda|remeda|immer|immutable|@tanstack/(react-)?table|ag-grid|mathjs|simple-statistics|fuse\.js|flexsearch|minisearch|lunr|jsonata|jmespath'

# Geospatial / mapping: renderers, tiling, projections, geometry & analysis.
GEO_RE='leaflet|mapbox-gl|maplibre-gl|react-map-gl|openlayers|^ol$|@?deck\.gl|globe\.gl|cesium|resium|@turf|^turf$|proj4|topojson|geojson|wellknown|^wkx$|terraformer|supercluster|h3-js|geolib|geohash|@arcgis|esri-leaflet|@mapbox|mapbox-gl-draw|terra-draw|@nebula\.gl|kepler\.gl|@math\.gl|geotiff|shapefile|geobuf|@placemarkio|geojson-vt|mgrs|utm|proj4leaflet'

# Fold the geospatial set into the frontend curated set.
FRONTEND_RE="$FRONTEND_RE|$GEO_RE"

# ONLY=frontend / ONLY=geo expand to the curated regexes above.
if [[ "$ONLY" == "frontend" ]]; then
  ONLY="$FRONTEND_RE"
elif [[ "$ONLY" == "geo" ]]; then
  ONLY="$GEO_RE"
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "error: this script requires 'jq' (https://jqlang.github.io/jq/)" >&2
  exit 1
fi

if [[ ! -d "$ROOT_DIR" ]]; then
  echo "error: '$ROOT_DIR' is not a directory" >&2
  exit 1
fi

# jq filter selecting the requested dependency sets from a package.json.
case "$DEPS" in
  prod) DEP_KEYS='["dependencies","peerDependencies","optionalDependencies"]' ;;
  dev)  DEP_KEYS='["devDependencies"]' ;;
  all)  DEP_KEYS='["dependencies","devDependencies","peerDependencies","optionalDependencies"]' ;;
  *)    echo "error: DEPS must be one of: all, prod, dev" >&2; exit 1 ;;
esac

# Temp files for aggregation (name<TAB>version<TAB>project).
WORK="$(mktemp)"
trap 'rm -f "$WORK"' EXIT

# Locate every package.json, skipping dependency/build output directories.
# (Read into an array via a while-loop for portability with bash 3.2, which
# ships on macOS and lacks `mapfile`.)
PKG_FILES=()
while IFS= read -r f; do
  PKG_FILES+=("$f")
done < <(
  find "$ROOT_DIR" \
    \( -name node_modules -o -name .next -o -name dist -o -name build \
       -o -name .git -o -name .cache -o -name vendor \) -prune -false \
    -o -name package.json -print \
  | sort
)

if [[ "${#PKG_FILES[@]}" -eq 0 ]]; then
  echo "No package.json files found under '$ROOT_DIR'."
  exit 0
fi

echo "======================================================================"
echo " Scanning ${#PKG_FILES[@]} package.json file(s) under: $ROOT_DIR"
echo " Dependency sets: $DEPS"
echo "======================================================================"
echo

# ---- Per-project breakdown -------------------------------------------------
for pkg in "${PKG_FILES[@]}"; do
  proj="$(dirname "$pkg")"

  # Extract "name<TAB>version" lines for the selected dependency sets.
  # Invalid JSON is skipped with a warning rather than aborting the run.
  if ! libs="$(jq -r --argjson keys "$DEP_KEYS" '
        [ $keys[] as $k | (.[$k] // {}) | to_entries[] | "\(.key)\t\(.value)" ]
        | unique | .[]
      ' "$pkg" 2>/dev/null)"; then
    echo "  [skipped: invalid JSON] $pkg" >&2
    continue
  fi

  # Optional name filter (e.g. ONLY=frontend or a custom regex).
  if [[ -n "$ONLY" ]]; then
    libs="$(printf '%s\n' "$libs" | grep -Ei "$ONLY" || true)"
  fi

  [[ -z "$libs" ]] && continue

  name="$(jq -r '.name // "(unnamed)"' "$pkg" 2>/dev/null || echo "(unnamed)")"
  count="$(printf '%s\n' "$libs" | grep -c '' || true)"

  echo "### $proj  —  $name  ($count libs)"
  printf '%s\n' "$libs" | sort | sed 's/^/    /'
  echo

  # Feed the aggregator: name<TAB>version<TAB>project
  while IFS=$'\t' read -r lib ver; do
    [[ -z "$lib" ]] && continue
    printf '%s\t%s\t%s\n' "$lib" "$ver" "$proj" >> "$WORK"
  done <<< "$libs"
done

# ---- Aggregated summary ----------------------------------------------------
echo "======================================================================"
echo " LIBRARY USAGE ACROSS ALL PROJECTS (most-used first)"
echo "======================================================================"
printf '%-40s %-8s %s\n' "LIBRARY" "PROJECTS" "SAMPLE VERSIONS"
printf '%-40s %-8s %s\n' "----------------------------------------" "--------" "---------------"

# For each library: count distinct projects, and list distinct versions seen.
awk -F'\t' '
  {
    lib=$1; ver=$2; proj=$3
    # distinct projects per library
    pk=lib SUBSEP proj
    if (!(pk in seenproj)) { seenproj[pk]=1; projcount[lib]++ }
    # distinct versions per library
    vk=lib SUBSEP ver
    if (!(vk in seenver)) { seenver[vk]=1; vers[lib]=(vers[lib]=="" ? ver : vers[lib]", "ver) }
  }
  END {
    for (lib in projcount)
      printf "%d\t%s\t%s\n", projcount[lib], lib, vers[lib]
  }
' "$WORK" \
| sort -t$'\t' -k1,1nr -k2,2 \
| while IFS=$'\t' read -r n lib vers; do
    printf '%-40s %-8s %s\n' "$lib" "$n" "$vers"
  done

echo
echo "======================================================================"
total_libs="$(cut -f1 "$WORK" | sort -u | wc -l | tr -d ' ')"
total_proj="$(cut -f3 "$WORK" | sort -u | wc -l | tr -d ' ')"
echo " $total_libs distinct libraries across $total_proj project(s)."
echo "======================================================================"
