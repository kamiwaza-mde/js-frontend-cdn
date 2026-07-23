# syntax=docker/dockerfile:1

# ---------- Builder stage (INTERNET REQUIRED) ----------
# Resolves the full dependency closure, downloads + integrity-verifies every tarball,
# extracts them, and generates the catalog + import maps under /build/srv. Everything
# it produces is baked into the runtime image, so the runtime needs no network.
FROM node:22-slim AS builder
WORKDIR /build

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY libraries.yaml ./
COPY libraries.lock.json* ./
COPY scripts ./scripts
# Persistent screenshot cache (URL-keyed). Seeded on the host via `npm run preload-media`
# and/or committed; only cache MISSES download during the build, so rebuilds don't re-pull
# (and re-429 on) images we already have. Empty/absent is fine — fetch.mjs downloads then.
COPY media-cache ./media-cache

ARG FETCH_ARGS=""
RUN node scripts/fetch.mjs ${FETCH_ARGS}

# ---- Supply-chain security: SBOM + vulnerability scan (see docs/SECURITY-PLAN.md) ----
# The served closure is not a node_modules tree, so scanners need a standard SBOM to
# work from. We generate a CycloneDX SBOM from the lockfile, scan it with Trivy, and
# fold the findings into the catalog + /security endpoints — all baked into the image.
# Set SKIP_SCAN=1 to build without the scan (SBOM still generated; UI shows "not scanned").
ARG SKIP_SCAN=""
# Reproducible "scanned as of" stamp; defaults to build time if unset.
ARG SCAN_TIMESTAMP=""
ENV SCAN_TIMESTAMP=${SCAN_TIMESTAMP}
# Trivy version to install in the builder (single self-contained binary).
# Asset naming: trivy_${VERSION}_Linux-{64bit,ARM64}.tar.gz on the vX.Y.Z release.
ARG TRIVY_VERSION="0.72.0"
RUN set -eu; \
    node scripts/lock-to-sbom.mjs; \
    if [ -z "${SKIP_SCAN}" ]; then \
      arch="$(dpkg --print-architecture)"; \
      case "$arch" in amd64) tarch=Linux-64bit ;; arm64) tarch=Linux-ARM64 ;; *) tarch=Linux-64bit ;; esac; \
      apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*; \
      curl -fsSL "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_${tarch}.tar.gz" \
        | tar -xz -C /usr/local/bin trivy; \
      trivy --version; \
      mkdir -p reports; \
      printf '{"trivy":"%s"}\n' "$(trivy --version | head -1 | sed 's/^Version: //')" > reports/tool-versions.json; \
      trivy sbom reports/sbom-closure.cdx.json --format json --output reports/trivy-libs.json --quiet; \
      node scripts/scan-to-catalog.mjs; \
    else \
      echo '[build] SKIP_SCAN set — SBOM generated, vulnerability scan skipped'; \
      node scripts/scan-to-catalog.mjs || true; \
    fi

# ---------- Runtime stage (OFFLINE) ----------
# A tiny Node server serves the archive + catalog + UI and minifies JS/CSS on demand
# (?min) using esbuild locally — no network at runtime.
FROM node:22-slim
WORKDIR /app
ENV WEB_ROOT=/var/www \
    MIN_CACHE=/tmp/min-cache \
    PORT=80 \
    NODE_ENV=production

# Only the runtime dependency (esbuild) is needed to serve.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund esbuild && npm cache clean --force
COPY scripts/server.mjs ./server.mjs

# Static assets: search UI + served usage guide, then the extracted archive + catalog.
COPY web/ /var/www/
COPY --from=builder /build/srv/ /var/www/

# 80 for plaintext; 443 for HTTPS when TLS_KEY/TLS_CERT are provided at runtime.
# Certs are NOT baked into the image — mount them read-only and point env at the paths:
#   docker run -d -p 443:443 \
#     -e PUBLIC_ORIGIN=https://cdn.example.com \
#     -e TLS_KEY=/certs/privkey.pem -e TLS_CERT=/certs/fullchain.pem \
#     -e TLS_CA=/certs/chain.pem \
#     -v /host/certs:/certs:ro js-cdn:1.0
EXPOSE 80 443
CMD ["node", "server.mjs"]
