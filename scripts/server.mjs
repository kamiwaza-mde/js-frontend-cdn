#!/usr/bin/env node
// server.mjs — runtime static file server for the offline JS CDN, with on-demand
// minification. Fully offline: esbuild runs locally in the container, no network.
//
// Serves the extracted archive, the catalog, the search UI, and directory listings.
// Any JS/CSS file can be requested minified by appending ?min (or ?minify): the file
// is minified with esbuild on first request, cached to disk, and served thereafter.
// Any file's Subresource Integrity (SRI) hash is available via ?sri (combine with ?min
// for the minified variant's hash) — returned as JSON for <script integrity=…> use.
//
//   GET /npm/leaflet@1.9.4/dist/leaflet-src.esm.js        -> original
//   GET /npm/leaflet@1.9.4/dist/leaflet-src.esm.js?min    -> minified (cached)
//   GET /npm/leaflet@1.9.4/dist/leaflet.js?sri            -> {"integrity":"sha384-…", …}
//
// Env:
//   PORT          listen port (default 80, or 443 when TLS is enabled)
//   WEB_ROOT      served directory (/var/www)
//   MIN_CACHE     on-demand minify cache (/tmp/min-cache)
//   PUBLIC_ORIGIN canonical base URL the CDN is reachable at, e.g. https://cdn.example.com.
//                 Surfaced to the UI (via GET /config.json) so copy-paste snippets and
//                 file links point at the real host instead of whatever the browser used.
//   TLS_KEY       path to the private-key PEM (enables HTTPS when set with TLS_CERT)
//   TLS_CERT      path to the certificate PEM (may be a full chain: leaf + intermediates)
//   TLS_CA        optional path(s) to root/intermediate CA PEM bundle(s); comma- or
//                 colon-separated. Use when TLS_CERT holds only the leaf certificate.
//   HTTP_REDIRECT_PORT  when set in HTTPS mode, also listen here and 301 → https.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { transform } from 'esbuild';

const ROOT = path.resolve(process.env.WEB_ROOT || '/var/www');
const CACHE_DIR = process.env.MIN_CACHE || '/tmp/min-cache';
// Canonical public origin advertised to the UI; trailing slash trimmed. '' → UI falls
// back to the browser's own location.origin.
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || '').trim().replace(/\/+$/, '');

// Assemble TLS options from PEM files if both key and cert are provided. Missing/unreadable
// files fail loudly at startup (below) rather than silently falling back to plaintext.
function loadTlsOptions() {
  const keyPath = (process.env.TLS_KEY || '').trim();
  const certPath = (process.env.TLS_CERT || '').trim();
  if (!keyPath && !certPath) return null;                 // TLS not requested
  if (!keyPath || !certPath) {
    throw new Error('TLS requires both TLS_KEY and TLS_CERT to be set');
  }
  const opts = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  const caSpec = (process.env.TLS_CA || '').trim();
  if (caSpec) {
    const caPaths = caSpec.split(/[,:]/).map((s) => s.trim()).filter(Boolean);
    opts.ca = caPaths.map((p) => fs.readFileSync(p));     // root/intermediate chain
  }
  return { opts, keyPath, certPath, caCount: (opts.ca || []).length };
}

const TLS = loadTlsOptions();
const PORT = Number(process.env.PORT || (TLS ? 443 : 80));

const MIME = {
  '.js': 'application/javascript', '.mjs': 'application/javascript', '.cjs': 'application/javascript',
  '.json': 'application/json', '.map': 'application/json', '.css': 'text/css',
  '.html': 'text/html', '.htm': 'text/html', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.md': 'text/plain', '.txt': 'text/plain',
};
const TEXT = new Set(['.js', '.mjs', '.cjs', '.json', '.map', '.css', '.html', '.htm', '.svg', '.md', '.txt']);
const MINIFIABLE = { '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.css': 'css' };

function mimeFor(p) {
  const ext = path.extname(p).toLowerCase();
  const base = MIME[ext] || 'application/octet-stream';
  return TEXT.has(ext) ? `${base}; charset=utf-8` : base;
}
function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    ...extra,
  };
}
function cacheHeaderFor(rel) {
  if (rel.startsWith('/npm/')) return 'public, max-age=31536000, immutable';
  if (rel.startsWith('/catalog/')) return 'no-cache';
  return 'public, max-age=300';
}

// In-flight minify dedupe so concurrent requests for the same file minify once.
const inflight = new Map();

async function minified(absPath, ext, stat) {
  const loader = MINIFIABLE[ext];
  const key = createHash('sha1').update(`${absPath}:${stat.size}:${stat.mtimeMs}:${loader}`).digest('hex');
  const cachePath = path.join(CACHE_DIR, key + (loader === 'css' ? '.css' : '.js'));
  try { return await fsp.readFile(cachePath); } catch { /* miss */ }
  if (inflight.has(key)) return inflight.get(key);

  const promise = (async () => {
    const src = await fsp.readFile(absPath, 'utf8');
    const out = await transform(src, { loader, minify: true, legalComments: 'none' });
    const buf = Buffer.from(out.code, 'utf8');
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    await fsp.writeFile(cachePath, buf).catch(() => {});
    return buf;
  })();
  inflight.set(key, promise);
  try { return await promise; } finally { inflight.delete(key); }
}

async function directoryListing(absDir, relDir) {
  const entries = await fsp.readdir(absDir, { withFileTypes: true });
  entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
  const rows = entries.map((e) => {
    const name = e.name + (e.isDirectory() ? '/' : '');
    return `<li><a href="${encodeURIComponent(e.name)}${e.isDirectory() ? '/' : ''}">${name}</a></li>`;
  }).join('\n');
  const up = relDir === '/' ? '' : '<li><a href="../">../</a></li>';
  return `<!doctype html><meta charset="utf-8"><title>Index of ${relDir}</title>`
    + `<style>body{font:14px/1.6 ui-monospace,Menlo,monospace;max-width:900px;margin:2rem auto;padding:0 1rem}`
    + `h1{font-size:15px}a{text-decoration:none}ul{list-style:none;padding:0}</style>`
    + `<h1>Index of ${relDir}</h1><ul>${up}${rows}</ul>`;
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  if (body === undefined || body === null) res.end();
  else res.end(body);
}

async function handle(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, corsHeaders(), null);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, corsHeaders(), 'Method Not Allowed');

  const u = new URL(req.url, 'http://localhost');
  const wantMin = u.searchParams.has('min') || u.searchParams.has('minify');
  const wantJson = u.searchParams.has('json');
  const wantSri = u.searchParams.has('sri');
  let rel = path.posix.normalize(decodeURIComponent(u.pathname));
  if (rel.includes('\0')) return send(res, 400, corsHeaders(), 'Bad Request');

  // Runtime UI config (tiny, dynamic): advertises the canonical public origin so the
  // browser can build absolute snippet/download links for the real host, not localhost.
  if (rel === '/config.json') {
    const body = JSON.stringify({ publicOrigin: PUBLIC_ORIGIN });
    const h = corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    return send(res, 200, h, req.method === 'HEAD' ? null : body);
  }

  let abs = path.join(ROOT, rel);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return send(res, 403, corsHeaders(), 'Forbidden');

  let stat;
  try { stat = await fsp.stat(abs); }
  catch { return send(res, 404, corsHeaders({ 'Content-Type': 'text/plain' }), 'Not Found'); }

  // Directory: JSON listing (?json, for the in-app browser), else index.html, else autoindex.
  if (stat.isDirectory()) {
    if (!rel.endsWith('/')) return send(res, 301, corsHeaders({ Location: rel + '/' }), null);
    if (wantJson) {
      const dirents = await fsp.readdir(abs, { withFileTypes: true });
      const entries = [];
      for (const d of dirents) {
        try {
          const st = await fsp.stat(path.join(abs, d.name)); // follows symlinks (@latest)
          entries.push(st.isDirectory() ? { name: d.name, dir: true } : { name: d.name, dir: false, size: st.size });
        } catch { /* skip unreadable */ }
      }
      entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
      const body = JSON.stringify({ path: rel, entries });
      const h = corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      return send(res, 200, h, req.method === 'HEAD' ? null : body);
    }
    const idx = path.join(abs, 'index.html');
    if (fs.existsSync(idx)) { abs = idx; stat = await fsp.stat(abs); rel += 'index.html'; }
    else {
      const html = await directoryListing(abs, rel);
      const h = corsHeaders({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return send(res, 200, h, req.method === 'HEAD' ? null : html);
    }
  }

  const ext = path.extname(abs).toLowerCase();

  // Per-file Subresource Integrity: GET …/file.js?sri returns the SRI hash a consumer
  // pastes into <script integrity=…>/<link integrity=…>. With ?min&sri the hash is
  // computed over the MINIFIED bytes (which differ from the original) so it matches
  // exactly what a ?min request serves. SHA-384 per the SRI spec's recommended default.
  if (wantSri) {
    let buf, wasMin = false;
    if (wantMin && MINIFIABLE[ext]) {
      try { buf = await minified(abs, ext, stat); wasMin = true; }
      catch { buf = await fsp.readFile(abs); }
    } else {
      buf = await fsp.readFile(abs);
    }
    const algo = 'sha384';
    const integrity = `${algo}-${createHash(algo).update(buf).digest('base64')}`;
    const body = JSON.stringify({ file: rel, minified: wasMin, algorithm: algo, bytes: buf.length, integrity });
    const h = corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheHeaderFor(rel) });
    return send(res, 200, h, req.method === 'HEAD' ? null : body);
  }

  const headers = corsHeaders({ 'Content-Type': mimeFor(abs), 'Cache-Control': cacheHeaderFor(rel) });

  if (wantMin && MINIFIABLE[ext]) {
    try {
      const buf = await minified(abs, ext, stat);
      headers['X-Minified'] = '1';
      headers['X-Original-Bytes'] = String(stat.size);
      headers['X-Minified-Bytes'] = String(buf.length);
      headers['Content-Length'] = String(buf.length);
      return send(res, 200, headers, req.method === 'HEAD' ? null : buf);
    } catch (e) {
      // Fall through to serving the original if minification fails.
      headers['X-Minify-Error'] = String(e.message || e).slice(0, 120).replace(/[\r\n]/g, ' ');
    }
  }

  headers['Content-Length'] = String(stat.size);
  headers['Last-Modified'] = stat.mtime.toUTCString();
  if (req.method === 'HEAD') return send(res, 200, headers, null);
  const stream = fs.createReadStream(abs);
  res.writeHead(200, headers);
  stream.pipe(res);
  stream.on('error', () => res.destroyed || res.end());
}

const onRequest = (req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) send(res, 500, corsHeaders({ 'Content-Type': 'text/plain' }), 'Internal Error');
    console.error('[server] error:', e && e.message);
  });
};

const scheme = TLS ? 'https' : 'http';
const server = TLS ? https.createServer(TLS.opts, onRequest) : http.createServer(onRequest);
server.listen(PORT, () => {
  const tlsNote = TLS ? ` · TLS on (${TLS.caCount} CA cert${TLS.caCount === 1 ? '' : 's'} loaded)` : '';
  const originNote = PUBLIC_ORIGIN ? ` · public origin ${PUBLIC_ORIGIN}` : '';
  console.log(`[server] offline JS CDN on ${scheme}://:${PORT} (root ${ROOT}, on-demand minify enabled)${tlsNote}${originNote}`);
});

// In HTTPS mode, optionally run a plaintext listener that redirects to the canonical
// https origin (or the same host if PUBLIC_ORIGIN is unset).
const redirectPort = Number(process.env.HTTP_REDIRECT_PORT || 0);
if (TLS && redirectPort) {
  http.createServer((req, res) => {
    const host = PUBLIC_ORIGIN || `https://${(req.headers.host || '').replace(/:\d+$/, '')}`;
    res.writeHead(301, { Location: host.replace(/\/+$/, '') + req.url });
    res.end();
  }).listen(redirectPort, () => console.log(`[server] http→https redirect on :${redirectPort}`));
}
