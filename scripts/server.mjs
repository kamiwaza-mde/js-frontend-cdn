#!/usr/bin/env node
// server.mjs — runtime static file server for the offline JS CDN, with on-demand
// minification. Fully offline: esbuild runs locally in the container, no network.
//
// Serves the extracted archive, the catalog, the search UI, and directory listings.
// Any JS/CSS file can be requested minified by appending ?min (or ?minify): the file
// is minified with esbuild on first request, cached to disk, and served thereafter.
//
//   GET /npm/leaflet@1.9.4/dist/leaflet-src.esm.js        -> original
//   GET /npm/leaflet@1.9.4/dist/leaflet-src.esm.js?min    -> minified (cached)
//
// Env: PORT (80), WEB_ROOT (/var/www), MIN_CACHE (/tmp/min-cache).

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { transform } from 'esbuild';

const ROOT = path.resolve(process.env.WEB_ROOT || '/var/www');
const CACHE_DIR = process.env.MIN_CACHE || '/tmp/min-cache';
const PORT = Number(process.env.PORT || 80);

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
  let rel = path.posix.normalize(decodeURIComponent(u.pathname));
  if (rel.includes('\0')) return send(res, 400, corsHeaders(), 'Bad Request');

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

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) send(res, 500, corsHeaders({ 'Content-Type': 'text/plain' }), 'Internal Error');
    console.error('[server] error:', e && e.message);
  });
}).listen(PORT, () => console.log(`[server] offline JS CDN on :${PORT} (root ${ROOT}, on-demand minify enabled)`));
