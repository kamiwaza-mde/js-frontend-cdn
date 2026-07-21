// app.js — search-driven master/detail catalog UI over /catalog/index.json.
// Dependency-free; keeps the image fully self-contained offline.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let CATALOG = { libraries: [] };
// Base URL used to build copy-paste snippet + download links. Defaults to the browser's
// own origin; replaced by PUBLIC_ORIGIN (served at /config.json) so links point at the
// canonical hostname even when the page is reached via localhost or an IP.
let ORIGIN = location.origin;

// ---- minimal, safe markdown renderer (dependency-free) ----
function mdInline(s) {
  // s is already HTML-escaped.
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, alt, url) =>
      (url.startsWith('/') || url.startsWith('./')) ? `<img alt="${alt}" src="${url}">` : esc(alt))
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
}
function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n/g, '\n').split('\n');
  let html = '', i = 0;
  const isBlock = (l) => /^```|^#{1,6}\s|^>\s?|^\s*([-*+]|\d+\.)\s+|^\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {                                  // fenced code
      i++; let code = '';
      while (i < lines.length && !/^```/.test(lines[i].trim())) { code += lines[i] + '\n'; i++; }
      i++; html += `<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`; continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const n = h[1].length; html += `<h${n}>${mdInline(esc(h[2].trim()))}</h${n}>`; i++; continue; }
    if (/^([-*_])\1{2,}\s*$/.test(line.trim())) { html += '<hr>'; i++; continue; }
    if (/^>\s?/.test(line)) {                                        // blockquote
      let q = ''; while (i < lines.length && /^>\s?/.test(lines[i])) { q += lines[i].replace(/^>\s?/, '') + '\n'; i++; }
      html += `<blockquote>${renderMarkdown(q)}</blockquote>`; continue;
    }
    if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*$/.test(lines[i + 1])) { // GFM table
      const cells = (r) => r.replace(/^\s*\|?|\|?\s*$/g, '').split('|').map((c) => c.trim());
      const head = cells(line); i += 2; const body = [];
      while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim()) { body.push(cells(lines[i])); i++; }
      html += '<table><thead><tr>' + head.map((c) => `<th>${mdInline(esc(c))}</th>`).join('') + '</tr></thead><tbody>'
        + body.map((r) => '<tr>' + r.map((c) => `<td>${mdInline(esc(c))}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
      continue;
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {                          // list
      const ordered = /^\s*\d+\.\s+/.test(line); const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, '')); i++; }
      const tag = ordered ? 'ol' : 'ul';
      html += `<${tag}>` + items.map((it) => `<li>${mdInline(esc(it))}</li>`).join('') + `</${tag}>`; continue;
    }
    if (!line.trim()) { i++; continue; }
    const p = [];                                                    // paragraph
    while (i < lines.length && lines[i].trim() && !isBlock(lines[i])) { p.push(lines[i]); i++; }
    html += `<p>${mdInline(esc(p.join(' ')))}</p>`;
  }
  return html;
}

// ---- markdown modal ----
async function openModal(title, url) {
  const modal = $('#modal');
  $('#modal-title').textContent = title;
  $('#modal-dl').href = url;
  $('#modal-dl').setAttribute('download', url.split('/').pop() || 'document.md');
  $('#modal-body').innerHTML = '<p class="tmuted">loading…</p>';
  modal.hidden = false;
  try {
    const text = await (await fetch(url)).text();
    $('#modal-body').innerHTML = renderMarkdown(text);
    $('#modal-body').scrollTop = 0;
  } catch (e) {
    $('#modal-body').innerHTML = `<p>Could not load ${esc(url)}: ${esc(e.message)}</p>`;
  }
}
function closeModal() { $('#modal').hidden = true; }

// ---- screenshot gallery + lightbox carousel ----
// Small thumbnails on the detail page; clicking opens a 90%-viewport lightbox that
// becomes a carousel (prev/next, count, arrow keys) when a library has multiple images.
function screenshotGallery(lib) {
  if (!Array.isArray(lib.screenshots) || !lib.screenshots.length) return '';
  const thumbs = lib.screenshots.map((s, i) =>
    `<button class="shot-thumb" data-shot="${i}" title="${esc(s.caption || 'View screenshot')}">
       <img loading="lazy" src="${esc(s.src)}" alt="${esc(s.alt || s.caption || lib.name + ' screenshot')}">
     </button>`).join('');
  return `<div class="shots"><h3 class="shots-h">Screenshots</h3><div class="shots-row">${thumbs}</div></div>`;
}

let LB = { shots: [], i: 0 };
function lbRender() {
  const s = LB.shots[LB.i];
  if (!s) return;
  const img = $('#lb-img');
  img.src = s.src; img.alt = s.alt || '';
  const cap = $('#lb-cap');
  cap.textContent = s.caption || ''; cap.hidden = !s.caption;
  const multi = LB.shots.length > 1;
  const count = $('#lb-count');
  count.textContent = multi ? `${LB.i + 1} / ${LB.shots.length}` : '';
  count.hidden = !multi;
  document.querySelectorAll('.lb-nav').forEach((b) => (b.hidden = !multi));
}
function openLightbox(shots, i) {
  LB = { shots: shots || [], i: i || 0 };
  if (!LB.shots.length) return;
  $('#lightbox').hidden = false;
  lbRender();
}
function lbNav(d) {
  if (LB.shots.length < 2) return;
  LB.i = (LB.i + d + LB.shots.length) % LB.shots.length;
  lbRender();
}
function closeLightbox() { $('#lightbox').hidden = true; $('#lb-img').src = ''; }
let VISIBLE = [];        // currently listed libraries (after filter/toggle)
let selected = null;     // selected library name
let activeIdx = -1;      // keyboard cursor into VISIBLE

// ---- search ----
// Per-library searchable text split into weighted fields (cached). Precise fields
// (name, curated tags) outrank fuzzy ones (rolled-up dependency keywords) so, e.g.,
// searching "chart" ranks chart.js/recharts above a lib that merely depends on one.
const FIELD_WEIGHT = { name: 100, tags: 50, keywords: 30, related: 25, license: 20, summary: 12, desc: 12, dep: 8, meta: 5 };
function fields(lib) {
  if (lib._fields) return lib._fields;
  const lc = (s) => String(s == null ? '' : s).toLowerCase();
  let meta = '';
  for (const v of lib.versions) {
    meta += ` ${v.version} ${(v.publishDate || '').slice(0, 10)}`;
    const s = v.security;
    if (s && s.worst && s.worst !== 'none') {
      meta += ` vulnerable ${s.worst}`;
      for (const a of s.advisories || []) meta += ` ${a.id} ${a.severity}${a.source ? ' ' + a.source : ''}`;
    }
  }
  const f = {
    name: lc(lib.name),
    tags: lc((lib.tags || []).join(' ')),
    keywords: lc((lib.keywords || []).join(' ')),
    related: lc((lib.related || []).map((r) => r.name).join(' ')),
    license: lc(lib.license),
    summary: lc(lib.summary),
    desc: lc(lib.description),
    dep: lc((lib.depKeywords || []).join(' ')),
    meta: lc(meta),
  };
  f.all = Object.values(f).join(' ');
  return (lib._fields = f);
}
function scoreLib(f, terms) {
  let score = 0;
  for (const t of terms) {
    for (const k in FIELD_WEIGHT) if (f[k].includes(t)) score += FIELD_WEIGHT[k];
    if (f.name === t) score += 200;                 // exact name match floats to top
  }
  return score;
}
function filter(libs, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return libs;                   // preserve default ordering
  const matched = [];
  for (const lib of libs) {
    const f = fields(lib);
    if (terms.every((t) => f.all.includes(t))) matched.push(lib);
  }
  return matched.sort((a, b) => scoreLib(fields(b), terms) - scoreLib(fields(a), terms)
    || a.name.localeCompare(b.name));
}

// ---- filters ----
// Populate the license checkbox menu from the catalog (distinct values, most common
// first) and disable the security menu when no scan data is present.
function populateFilters() {
  const panel = $('#license-panel');
  if (panel) {
    const counts = new Map();
    for (const l of CATALOG.libraries) {
      const k = (l.license || '').trim();
      if (k) counts.set(k, (counts.get(k) || 0) + 1);
    }
    const opts = [...counts.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
    panel.innerHTML = opts.length
      ? opts.map(([name, n]) =>
          `<label><input type="checkbox" class="lic-cb" value="${esc(name)}" /> <span>${esc(name)}</span><span class="lic-count">${n}</span></label>`).join('')
      : '<p class="menu-empty">No license data.</p>';
  }
  // Disable the security menu when no vulnerability scan ran in this build.
  const scanned = !!(CATALOG.security && CATALOG.security.scanned);
  const vmenu = $('#vuln-menu');
  if (vmenu && !scanned) {
    vmenu.classList.add('disabled');
    const sum = vmenu.querySelector('summary');
    if (sum) { sum.title = 'No vulnerability scan data in this build'; sum.addEventListener('click', (e) => e.preventDefault()); }
    vmenu.querySelectorAll('.vuln-cb').forEach((cb) => (cb.disabled = true));
  }
}

// Reflect selected-filter counts on the menu buttons (badge + active border).
function updateFilterUI(vuln, lic) {
  const set = (menuId, countId, n) => {
    const menu = document.getElementById(menuId);
    const badge = document.getElementById(countId);
    if (menu) menu.classList.toggle('active', n > 0);
    if (badge) { badge.textContent = String(n); badge.hidden = n === 0; }
  };
  set('vuln-menu', 'vuln-count', vuln.size);
  set('license-menu', 'license-count', lic.size);
}

// Update per-license counts (and hide licenses absent from the current pool) so the
// numbers shown match what selecting a license actually returns. `pool` is the set of
// libraries matching every active filter EXCEPT the license selection.
function updateLicenseFacet(pool) {
  const panel = $('#license-panel');
  if (!panel) return;
  const counts = new Map();
  for (const l of pool) { const k = (l.license || '').trim(); if (k) counts.set(k, (counts.get(k) || 0) + 1); }
  panel.querySelectorAll('label').forEach((label) => {
    const cb = label.querySelector('.lic-cb');
    if (!cb) return;
    const n = counts.get(cb.value) || 0;
    const cspan = label.querySelector('.lic-count');
    if (cspan) cspan.textContent = String(n);
    // Keep a checked-but-now-empty license visible so it can still be unchecked.
    label.hidden = !(n > 0 || cb.checked);
  });
}

// Reset the search box and every filter (scope toggle, license, security) to defaults.
function clearAll() {
  $('#q').value = '';
  $('#deps').checked = false;
  document.querySelectorAll('.lic-cb, .vuln-cb').forEach((cb) => (cb.checked = false));
  document.querySelectorAll('.filtermenu[open]').forEach((m) => (m.open = false));
  renderList();
  if (selected) select(selected, false);   // keep the open detail in sync with the scope
}

// ---- rendering: sidebar list ----
function renderList() {
  const q = $('#q').value.trim();
  const showDeps = $('#deps').checked;
  const vuln = selectedVuln();       // Set of checked severities (+ optional 'clean')
  const lic = selectedLicenses();    // Set of checked license strings
  // A security filter is closure-wide by nature — a vulnerable dependency matters
  // even when deps are normally hidden — so it widens the scope to include deps.
  const withDeps = showDeps || vuln.size > 0;

  // Scope pool: roots by default; the whole closure when deps are shown or a security
  // filter is active.
  let base = withDeps ? CATALOG.libraries : CATALOG.libraries.filter((l) => l.root);
  const scopeCount = base.length;
  if (vuln.size) base = base.filter((l) => matchVuln(l, vuln));

  // The license facet counts reflect the current scope + security + query (everything
  // EXCEPT the license selection) so each count equals what picking that license yields.
  const facetBase = filter(base, q);
  updateLicenseFacet(facetBase);
  VISIBLE = lic.size ? facetBase.filter((l) => lic.has(l.license || '')) : facetBase;

  updateFilterUI(vuln, lic);
  // Enable "Clear" only when there's something to reset.
  const clearBtn = $('#clear-filters');
  if (clearBtn) clearBtn.disabled = !(q || showDeps || vuln.size || lic.size);

  const scope = withDeps ? 'libraries + dependencies' : 'libraries';
  const filtered = vuln.size > 0 || lic.size > 0;
  const active = q || filtered || showDeps;
  $('#stats').textContent = active
    ? `${VISIBLE.length} of ${scopeCount} ${scope}${q ? ` match “${q}”` : (filtered ? ' match filters' : '')}`
    : `${CATALOG.rootCount} libraries · ${CATALOG.packageCount} packages archived (full closure)`;

  const list = $('#list');
  if (!VISIBLE.length) { list.innerHTML = `<li class="row"><span class="rmeta">No matches.</span></li>`; return; }
  list.innerHTML = VISIBLE.map((l, i) => {
    const active = l.name === selected ? ' active' : '';
    const tag = l.plugin ? '<span class="plugin-dot">plugin</span>'
              : l.root ? `${l.versions.length} ver${l.versions.length > 1 ? 's' : ''}`
                       : '<span class="dep-dot">dep</span>';
    const worst = libWorstSev(l);
    const dot = worst ? `<span class="sevdot ${sevClass(worst)}" title="has a ${esc(worst)}-severity advisory">●</span>` : '';
    const upd = l.updateAvailable
      ? `<span class="upd-dot" title="newer version on npm (${esc(l.latest ? l.latest.version : '')}) — ask admin to update">⬆</span>` : '';
    return `<li class="row${active}" role="option" data-i="${i}" data-name="${esc(l.name)}">
      <span class="nm">${dot}${esc(l.name)}</span><span class="rmeta">${upd}${tag}</span></li>`;
  }).join('');
}

// ---- entry-point helpers ----
const MINIFIABLE = /\.(js|mjs|cjs|css)$/i;
const enc = encodeURIComponent;
const TIPS = {
  'Script (UMD)': 'UMD (Universal Module Definition): a single self-contained browser build you load with a <script> tag. It exposes the library as a global on window — no bundler or import map needed.',
  'ESM': 'ESM (ECMAScript Modules): the standard module build using import/export. Load it with <script type="module"> (via an import map) or import it in a bundler. Its own imports resolve from this archive.',
};
function minBadge(isMin) {
  return isMin ? '<span class="badge badge-min">minified</span>'
               : '<span class="badge badge-raw">not minified</span>';
}
// SRI attributes for a <script>/<link> tag. Empty when no per-file hash is available.
const attrSri = (sri) => (sri ? ` integrity="${esc(sri)}" crossorigin="anonymous"` : '');
function labelCell(label) {
  const tip = TIPS[label];
  return tip ? `<td><abbr title="${esc(tip)}">${label}</abbr></td>` : `<td>${label}</td>`;
}
function fileRow(label, path, isMin, base, sri) {
  if (!path) return '';
  const url = base + path;
  // For not-yet-minified JS/CSS, offer the on-demand ?min variant (server minifies + caches).
  const onDemand = (!isMin && MINIFIABLE.test(path))
    ? ` · <a href="${esc(url)}?min" title="minified on-the-fly by the server">minify ↧</a>` : '';
  // Per-file SRI: copy the integrity="…" hash for this exact file (baked at build time).
  const sriBtn = sri
    ? ` · <button class="copy-sri" data-sri="${esc(sri)}" title="copy Subresource Integrity hash for this file">SRI ⧉</button>` : '';
  return `<tr>${labelCell(label)}<td>
    <a class="path" href="${esc(url)}">${esc(path)}</a> ${minBadge(isMin)}${onDemand}${sriBtn}</td></tr>`;
}

// ---- in-panel file browser ----
function hsize(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
async function fetchDir(p) {
  try { const r = await fetch(p + '?json'); return (await r.json()).entries || []; }
  catch { return []; }
}
const ALREADY_MIN = /[.-]min\.(js|mjs|cjs|css)$/i;
function fileNode(e, base) {
  const url = base + enc(e.name);
  // Skip the on-demand ?min link for files that are already minified (e.g. d3.min.js).
  const min = (MINIFIABLE.test(e.name) && !ALREADY_MIN.test(e.name))
    ? ` <a class="mini" href="${esc(url)}?min" title="minified on the fly">min</a>` : '';
  // On-demand SRI for any JS/CSS file — fetches ?sri and copies the integrity hash.
  const sri = MINIFIABLE.test(e.name)
    ? ` <button class="sri-btn" data-url="${esc(url)}" title="fetch + copy Subresource Integrity hash">sri</button>` : '';
  return `<li class="fnode"><a class="fname" href="${esc(url)}" target="_blank" rel="noopener">${esc(e.name)}</a>
    <span class="fmeta"><span class="sz">${hsize(e.size)}</span>
    <button class="copy-url" data-url="${esc(url)}" title="copy URL">⧉</button>${min}${sri}</span></li>`;
}
function dirNode(e, base) {
  return `<li class="dnode"><div class="dir-row" data-path="${esc(base)}${enc(e.name)}/">
    <span class="tw">▸</span><span class="fname">${esc(e.name)}/</span></div>
    <ul class="children" hidden></ul></li>`;
}
function renderEntries(entries, base) {
  return entries.map((e) => (e.dir ? dirNode(e, base) : fileNode(e, base))).join('');
}
async function loadTree(details) {
  const tree = details.querySelector('.tree');
  if (tree.dataset.loaded) return;
  tree.dataset.loaded = '1';
  tree.innerHTML = '<p class="tmuted">loading…</p>';
  const entries = await fetchDir(tree.dataset.base);
  tree.innerHTML = entries.length
    ? `<ul class="filetree">${renderEntries(entries, tree.dataset.base)}</ul>`
    : '<p class="tmuted">empty</p>';
}

function snippet(label, code, id) {
  return `<div class="snip">
    <div class="snip-head"><span class="snip-label">${esc(label)}</span>
      <button class="copy" data-copy="${id}">Copy</button></div>
    <pre id="${id}">${esc(code)}</pre></div>`;
}

function scriptCode(lib, v) {
  const ep = v.entryPoints || {};
  if (!ep.umd) return null;
  const o = ORIGIN;
  let s = '';
  if (ep.css) s += `<link rel="stylesheet" href="${o}${v.base}${ep.css}"${attrSri(ep.cssSri)} />\n`;
  const g = ep.umdGlobal ? `  <!-- exposes window.${ep.umdGlobal} -->\n` : '';
  s += `<script src="${o}${v.base}${ep.umd}"${attrSri(ep.umdSri)}></scr` + `ipt>\n${g}`;
  return s.trimEnd();
}
function importMapCode(lib, v) {
  const ep = v.entryPoints || {};
  const o = ORIGIN;
  if (v.importMap) {
    return `<!-- 1) Paste the contents of ${o}${v.importMap} here -->\n`
      + `<script type="importmap"> … see importmap.json … </scr` + `ipt>\n\n`
      + `<!-- 2) Then import — deps resolve from this archive -->\n`
      + `<script type="module">\n  import * as lib from "${lib.name}";\n</scr` + `ipt>`;
  }
  if (ep.esm) {
    return `<script type="importmap">\n`
      + `{ "imports": { "${lib.name}": "${o}${v.base}${ep.esm}" } }\n</scr` + `ipt>\n`
      + `<script type="module">\n  import * as lib from "${lib.name}";\n</scr` + `ipt>`;
  }
  return null;
}

// ---- plugin helpers: load a plugin together with its runtime + required plugins ----
function findLib(name) { return CATALOG.libraries.find((l) => l.name === name) || null; }
function newestVersion(lib) {
  // versions are sorted ascending in the catalog; prefer the newest that has an
  // entry point, else just the newest.
  const vs = lib.versions || [];
  for (let i = vs.length - 1; i >= 0; i--) {
    const ep = vs[i].entryPoints || {};
    if (ep.umd || ep.esm) return vs[i];
  }
  return vs[vs.length - 1] || null;
}
const jsIdent = (name) => name.replace(/[^a-zA-Z0-9_$]/g, '_').replace(/^[0-9]/, '_$&');

// Ordered load list for a plugin: runtime first, then required plugins (deepest
// first), then the plugin itself. Each item resolves to a catalog library.
function pluginChain(lib) {
  const order = [];
  const seen = new Set();
  const add = (l) => {
    if (!l || seen.has(l.name)) return;
    const pl = l.plugin;
    if (pl) {
      if (pl.runtime) add(findLib(pl.runtime));
      for (const req of pl.requires || []) add(findLib(req));
    }
    if (!seen.has(l.name)) { seen.add(l.name); order.push(l); }
  };
  add(lib);
  return order;
}

// Per-part load info, honoring manifest `plugin` overrides (umd/esm/css) where the
// auto-detected entry point is wrong/missing for a plugin's odd filenames.
function partLoad(l) {
  const v = newestVersion(l);
  if (!v) return null;
  const ep = v.entryPoints || {};
  const pl = l.plugin || {};
  // SRI is only known for the auto-detected entry points; a manifest override (pl.umd/
  // pl.css) points at an arbitrary path with no baked hash, so its `sri` stays null.
  const cssPaths = (pl.css && pl.css.length) ? pl.css : (ep.css ? [ep.css] : []);
  const css = cssPaths.map((c) => ({ path: c, sri: c === ep.css ? ep.cssSri : null }));
  return {
    lib: l, v, base: v.base, css, umdGlobal: ep.umdGlobal,
    umd: pl.umd || ep.umd, umdSri: pl.umd ? null : ep.umdSri,
    esm: pl.esm || ep.esm,
  };
}

function combinedScriptCode(chain) {
  const parts = chain.map(partLoad);
  if (parts.some((p) => !p || !p.umd)) return null;   // every part must have a script build
  const o = ORIGIN;
  let s = '';
  for (const p of parts) for (const c of p.css) s += `<link rel="stylesheet" href="${o}${p.base}${c.path}"${attrSri(c.sri)} />\n`;
  for (const p of parts) {
    const g = p.umdGlobal ? `  <!-- window.${p.umdGlobal} -->` : '';
    s += `<script src="${o}${p.base}${p.umd}"${attrSri(p.umdSri)}></scr` + `ipt>${g}\n`;
  }
  return s.trimEnd();
}

function combinedImportMapCode(lib, chain) {
  const parts = chain.map(partLoad);
  if (parts.some((p) => !p || !p.esm)) return null;   // every part must have an ESM build
  const o = ORIGIN;
  const runtime = parts[0], self = parts[parts.length - 1];
  const head = lib.plugin && lib.plugin.importMap
    ? `<!-- 1) Paste the contents of ${o}${lib.plugin.importMap} here (covers the runtime + plugin) -->\n`
      + `<script type="importmap"> … see importmap.combined.json … </scr` + `ipt>\n\n`
    : `<script type="importmap">\n{ "imports": {\n`
      + parts.map((p) => `  "${p.lib.name}": "${o}${p.base}${p.esm}"`).join(',\n')
      + `\n} }\n</scr` + `ipt>\n\n`;
  let mod = `<!-- 2) Then import — the plugin registers itself with the runtime -->\n`;
  mod += `<script type="module">\n  import * as ${jsIdent(runtime.lib.name)} from "${runtime.lib.name}";\n`;
  for (const p of parts.slice(1)) mod += `  import "${p.lib.name}";   // extends ${runtime.lib.name}\n`;
  mod += `</scr` + `ipt>`;
  return head + mod;
}

function pluginSection(lib) {
  if (!lib.plugin) return '';
  const chain = pluginChain(lib);
  const runtime = findLib(lib.plugin.runtime);
  const link = (name) => {
    const exists = !!findLib(name);
    return exists
      ? `<a class="rel-link" data-name="${esc(name)}" href="#${encodeURIComponent(name)}">${esc(name)}</a>`
      : `${esc(name)} <span class="tmuted">(not archived)</span>`;
  };
  const reqs = (lib.plugin.requires || []);
  const runtimeLine = `Required runtime: ${runtime ? link(runtime.name) : esc(lib.plugin.runtime)}`
    + (reqs.length ? ` · also needs ${reqs.map(link).join(', ')}` : '');

  const sc = combinedScriptCode(chain);
  const im = combinedImportMapCode(lib, chain);
  const kbase = `plug-${lib.name}`.replace(/[^\w-]/g, '_');
  let snips = '';
  if (sc) snips += snippet('Runtime + plugin — script tags', sc, `ps-${kbase}`);
  if (im) snips += snippet('Runtime + plugin — ESM import map', im, `pm-${kbase}`);
  const order = chain.map((l) => esc(l.name)).join(' → ');
  const note = (sc || im)
    ? `<p class="plugin-order">Load order: ${order}</p>`
    : `<p class="tmuted">No combined snippet — check the runtime and plugin entry points below.</p>`;

  return `<div class="plugin-box">
    <h3 class="plugin-h">🔌 Plugin — loads on top of a runtime</h3>
    <p class="plugin-runtime">${runtimeLine}</p>
    ${snips}${note}
  </div>`;
}

// ---- security helpers ----
const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };
const SEV_LIST = ['critical', 'high', 'medium', 'low', 'unknown'];
const sevClass = (s) => `sev-${SEV_RANK[s] != null ? s : 'unknown'}`;

// Scan timestamp for "last scanned / as of" labels. `date` is YYYY-MM-DD for inline
// display; `full` is the precise UTC stamp for tooltips. Empty when never scanned.
function scanStamp() {
  const at = CATALOG.security && CATALOG.security.scanned && CATALOG.security.scannedAt;
  if (!at) return { date: '', full: '' };
  return { date: at.slice(0, 10), full: at.replace('T', ' ').replace(/(\.\d+)?Z$/, '') + ' UTC' };
}

// The worst *real* advisory severity across a library's versions (null if none / not scanned).
function libWorstSev(lib) {
  let worst = null;
  for (const v of lib.versions || []) {
    const s = v.security && v.security.worst;
    if (s && s !== 'none' && (worst === null || SEV_RANK[s] > SEV_RANK[worst])) worst = s;
  }
  return worst;
}

// Was this library covered by the scan? (any version carries a security block).
function libScanned(lib) { return (lib.versions || []).some((v) => v.security); }

// The set of advisory severities present anywhere in a library (across versions).
function libSeverities(lib) {
  const set = new Set();
  for (const v of lib.versions || []) {
    const c = v.security && v.security.counts;
    if (c) for (const k in c) if (c[k]) set.add(k);
  }
  return set;
}

// Does a library pass the security filter? `sevSet` is a set of checked severities
// ('critical'|'high'|'medium'|'low') plus optionally 'clean' (scanned, no known CVE).
// Empty set → no filter. Multiple checked → OR (matches any). Per-severity, not a floor:
// checking "high" matches libraries carrying a high advisory, not high-or-worse.
function matchVuln(lib, sevSet) {
  if (!sevSet.size) return true;
  const worst = libWorstSev(lib);              // null when no real advisory
  if (sevSet.has('clean') && libScanned(lib) && worst === null) return true;
  const present = libSeverities(lib);
  for (const s of sevSet) if (s !== 'clean' && present.has(s)) return true;
  return false;
}

// Selected filter sets (read from the checkbox menus).
function selectedVuln() { return new Set([...document.querySelectorAll('.vuln-cb:checked')].map((c) => c.value)); }
function selectedLicenses() { return new Set([...document.querySelectorAll('.lic-cb:checked')].map((c) => c.value)); }

// Compact severity badge for a version header. Returns '' when not scanned.
// A clean/vulnerable result is only a claim "as of" the scan date, so surface it.
function securityBadge(sec) {
  if (!sec) return '';                                   // version not scanned
  const { date, full } = scanStamp();
  const asOf = date ? `<span class="asof" title="Vulnerability data as of ${esc(full)}">as of ${esc(date)}</span>` : '';
  if (sec.worst === 'none') {
    return `<span class="badge badge-clean" title="No known vulnerabilities${full ? ' as of ' + esc(full) : ' at scan time'}">✓ no known CVEs</span>${asOf}`;
  }
  const counts = sec.counts || {};
  const parts = SEV_LIST.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`);
  return `<span class="badge sev-badge ${sevClass(sec.worst)}" title="Known vulnerabilities${full ? ' as of ' + esc(full) : ''} — see advisories below">⚠ ${esc(parts.join(' · '))}</span>${asOf}`;
}

// Full advisory table for a version body.
function advisoriesTable(sec) {
  if (!sec || !sec.advisories || !sec.advisories.length) return '';
  const rows = sec.advisories.map((a) => {
    const fix = a.fixedVersion
      ? `<td class="adv-fix">fixed in ${esc(a.fixedVersion)}</td>`
      : `<td class="adv-fix none">no fix</td>`;
    return `<tr>
      <td><span class="badge ${sevClass(a.severity)}">${esc(a.severity)}</span></td>
      <td class="adv-id">${esc(a.id)}</td>
      <td>${esc(a.summary || '')}</td>${fix}</tr>`;
  }).join('');
  const { date, full } = scanStamp();
  const asOf = date ? ` · <span title="Advisory databases change over time; re-scan for a current view.">as of ${esc(date)}</span>` : '';
  return `<div class="advisories">
    <p class="sec-caption">Known vulnerabilities (source: ${esc([...new Set(sec.advisories.map((a) => a.source))].join(', '))})${asOf}</p>
    <table class="advtable"><thead><tr><th>severity</th><th>advisory</th><th>summary</th><th>fix</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

// Traffic-light level for the security indicator, from the scan totals.
//   none = not scanned · green = scanned clean · yellow = medium/low/unknown ·
//   red = critical/high present.
function secLevel(s) {
  if (!s || !s.scanned) return 'none';
  const t = s.totals || {};
  if (t.critical || t.high) return 'red';
  if (t.medium || t.low || t.unknown) return 'yellow';
  return 'green';
}

// Top-bar security indicator (dot + label) with a hover/focus popover carrying the
// per-severity counts (clickable → filter the list at that level) and SBOM/report links.
function renderSecIndicator() {
  const ind = $('#secind');
  if (!ind) return;
  const s = CATALOG.security;
  if (!s) { ind.hidden = true; return; }               // scan step never ran
  ind.hidden = false;

  const level = secLevel(s);
  ind.classList.remove('lvl-none', 'lvl-green', 'lvl-yellow', 'lvl-red');
  ind.classList.add('lvl-' + level);

  const t = s.totals || {};
  const { date, full } = scanStamp();
  const label = !s.scanned ? 'not scanned'
    : !s.vulnerablePackages ? 'secure'
    : `${s.vulnerablePackages} vuln${s.vulnerablePackages > 1 ? 's' : ''}`;
  $('#sec-label').textContent = label;
  ind.title = s.scanned
    ? `Security${date ? ` — vulnerability data as of ${full}` : ''}`
    : 'SBOM published; not scanned for vulnerabilities';

  const links = `<div class="secpop-links">`
    + `${s.reportUrl ? `<a href="${esc(s.reportUrl)}" target="_blank" rel="noopener">report ↗</a>` : ''}`
    + `${s.sbomUrl ? `<a href="${esc(s.sbomUrl)}" target="_blank" rel="noopener">SBOM ↗</a>` : ''}</div>`;
  const asOf = date ? ` · as of ${esc(date)}` : '';
  const pop = $('#secpop');
  if (!s.scanned) {
    pop.innerHTML = `<p class="secpop-title">SBOM published; <strong>not scanned</strong> for vulnerabilities at build time.</p>${links}`;
  } else if (!s.vulnerablePackages) {
    pop.innerHTML = `<p class="secpop-title">Scanned${asOf}. Advisory databases change; re-scan for a current view.</p>`
      + `<p class="secpop-clean">✓ No known vulnerabilities</p>${links}`;
  } else {
    const chips = SEV_LIST.filter((k) => t[k]).map((k) =>
      `<button class="schip badge ${sevClass(k)}" data-sev="${esc(k)}" title="show libraries with a ${esc(k)}-severity advisory">${t[k]} ${esc(k)}</button>`).join('');
    pop.innerHTML = `<p class="secpop-title"><strong>${s.vulnerablePackages}</strong> vulnerable package${s.vulnerablePackages > 1 ? 's' : ''}${asOf}. Click a level to filter.</p>`
      + `<div class="secpop-chips">${chips}</div>${links}`;
  }
}

function renderVersion(lib, v, idx) {
  const ep = v.entryPoints || {};
  const date = v.publishDate ? esc(v.publishDate.slice(0, 10)) : 'unknown date';
  const anyUnmin = [ep.umd && !ep.umdMinified, ep.esm && !ep.esmMinified].some(Boolean);

  let rows = '';
  rows += fileRow('Script (UMD)', ep.umd, ep.umdMinified, v.base, ep.umdSri);
  rows += fileRow('ESM', ep.esm, ep.esmMinified, v.base, ep.esmSri);
  rows += fileRow('Stylesheet', ep.css, ep.cssMinified, v.base, ep.cssSri);
  if (ep.umd && ep.umdGlobal) rows += `<tr><td>Global</td><td class="path">window.${esc(ep.umdGlobal)}</td></tr>`;

  const sc = scriptCode(lib, v), im = importMapCode(lib, v);
  const kbase = `${lib.name}-${v.version}`.replace(/[^\w-]/g, '_');
  let snips = '';
  if (sc) snips += snippet('Plain HTML — script tag', sc, `s-${kbase}`);
  if (im) snips += snippet('Plain HTML — ESM import map', im, `m-${kbase}`);
  if (!sc && !im) snips += snippet('Direct download', `curl -O ${ORIGIN}${v.base}package.json`, `c-${kbase}`);

  const warn = (ep.unresolvedBareImports && ep.unresolvedBareImports.length)
    ? `<div class="warn">⚠ ESM entry imports ${ep.unresolvedBareImports.map(esc).join(', ')} — not in this archive.</div>`
    : '';
  const minNote = anyUnmin
    ? `<div class="warn">Some builds are not minified (npm ships ESM unminified). Append <code>?min</code> to any JS/CSS URL and the server minifies it on the fly (cached) — or use the “minify ↧” links above.</div>`
    : '';

  const imLink = v.importMap ? ` · <a href="${esc(v.importMap)}" target="_blank">import map</a>` : '';
  return `<details class="ver"${idx === 0 ? ' open' : ''}>
    <summary><span class="ver-num">${esc(v.version)}</span>
      <span class="ver-sub">published ${date} · ${v.fileCount} files</span>${securityBadge(v.security)}</summary>
    <div class="ver-body">
      ${advisoriesTable(v.security)}
      <table class="eptable"><tbody>${rows || '<tr><td colspan="2">No standard entry points detected.</td></tr>'}</tbody></table>
      ${warn}${minNote}${snips}
      <details class="files"${idx === 0 ? ' open' : ''}><summary>Browse files (${v.fileCount})</summary>
        <div class="tree" data-base="${esc(v.base)}"></div></details>
      <p class="links">${v.readme ? `<a href="${esc(v.readme)}" data-md="${esc(v.readme)}" data-title="${esc(lib.name)} — README">readme</a> · ` : ''}<a href="${esc(v.base)}package.json" target="_blank">package.json</a>${imLink}</p>
    </div>
  </details>`;
}

const REL_LABEL = { plugin: 'plugin', wrapper: 'React/wrapper', base: 'built on', companion: 'works with', requires: 'requires' };
function relatedSection(lib) {
  if (!lib.related || !lib.related.length) return '';
  const items = lib.related.map((r) => {
    const exists = CATALOG.libraries.some((l) => l.name === r.name);
    const label = REL_LABEL[r.kind] || r.kind || 'related';
    const inner = `${esc(r.name)} <span class="rel-kind">${esc(label)}</span>`;
    return exists
      ? `<li><a class="rel-link" data-name="${esc(r.name)}" href="#${encodeURIComponent(r.name)}">${inner}</a></li>`
      : `<li class="rel-missing">${inner} <span class="tmuted">(not archived)</span></li>`;
  }).join('');
  return `<div class="related"><h3 class="related-h">Plugins &amp; related</h3><ul class="related-list">${items}</ul></div>`;
}

// Informational "latest on npm" line (roots only). Shows the newest published version
// as of the container build; when it's ahead of what's archived, prompts an admin update.
// The newer package is not hosted — this is a hint, not a download.
function latestLine(lib) {
  if (!lib.latest || !lib.latest.version) return '';
  const pub = lib.latest.date ? ` <span class="tmuted">(published ${esc(lib.latest.date.slice(0, 10))})</span>` : '';
  const asOf = CATALOG.latestCheckedAt
    ? ` <span class="asof" title="Checked against npm when this container was built">as of ${esc(CATALOG.latestCheckedAt.slice(0, 10))}</span>` : '';
  if (lib.updateAvailable) {
    return `<p class="latest-line update"><span class="upd-badge">⬆ update available</span>
      Latest on npm is <strong>${esc(lib.latest.version)}</strong>${pub}; this archive pins
      <strong>${esc(lib.archivedLatest || '')}</strong>. Ask the admin to re-pin &amp; rebuild to add it.${asOf}</p>`;
  }
  return `<p class="latest-line current"><span class="ok-badge">✓ current</span>
    Archived version is the latest on npm (<strong>${esc(lib.latest.version)}</strong>${pub}).${asOf}</p>`;
}

function renderDetail(lib) {
  const tags = (lib.tags || []).map((t) => `<button class="tag" data-tag="${esc(t)}" title="search “${esc(t)}”">${esc(t)}</button>`).join('');
  const kw = (lib.keywords || []).slice(0, 8).map((k) => `<span class="badge">${esc(k)}</span>`).join('');
  const kind = lib.plugin ? '<span class="badge badge-plugin">plugin</span>'
    : lib.root ? '<span class="badge badge-root">library</span>' : '<span class="badge">dependency</span>';
  const home = lib.homepage ? `<a href="${esc(lib.homepage)}" target="_blank" rel="noopener">homepage ↗</a>` : '';
  const licenseChip = lib.license
    ? `license: <button class="lic-link" data-license="${esc(lib.license)}" title="filter by ${esc(lib.license)}">${esc(lib.license)}</button>`
    : 'license: <span class="tmuted">unspecified</span>';
  const meta = [licenseChip, `${lib.versions.length} version${lib.versions.length > 1 ? 's' : ''} archived`, home]
    .filter(Boolean).join(' · ');
  const summary = (lib.summary && lib.summary !== lib.description)
    ? `<p class="summary">${esc(lib.summary)}</p>` : '';
  $('#detail').innerHTML = `
    <div class="dh"><h2>${esc(lib.name)}</h2>${kind}</div>
    <p class="desc">${esc(lib.description) || '<em>No npm description.</em>'}</p>
    ${summary}
    <p class="meta-line">${meta}</p>
    ${latestLine(lib)}
    ${screenshotGallery(lib)}
    ${tags ? `<div class="tags">${tags}</div>` : ''}
    ${pluginSection(lib)}
    ${relatedSection(lib)}
    ${kw ? `<div class="badges" title="npm keywords">${kw}</div>` : ''}
    ${lib.versions.map((v, i) => renderVersion(lib, v, i)).join('')}`;
  $('#detail').scrollTop = 0;
  // Lazy-load a version's file tree when its "Browse files" section is opened.
  $('#detail').querySelectorAll('details.files').forEach((d) => {
    d.addEventListener('toggle', () => { if (d.open) loadTree(d); });
    if (d.open) loadTree(d); // eager-load the version opened by default
  });
}

// ---- home / intro ----
// The landing view: render INTRO.md (deployed with the image, overridable at runtime)
// into the main panel. Falls back to the static placeholder if no intro is present.
let INTRO_HTML = null;                                    // cached after first fetch
async function showHome(push = true) {
  selected = null;
  activeIdx = -1;
  document.querySelectorAll('.row').forEach((r) => r.classList.remove('active'));
  if (push && location.hash) history.replaceState(null, '', location.pathname + location.search);
  const detail = $('#detail');
  if (INTRO_HTML === null) {
    detail.innerHTML = '<div class="intro markdown"><p class="tmuted">loading…</p></div>';
    try {
      const res = await fetch('/INTRO.md');
      INTRO_HTML = res.ok ? renderMarkdown(await res.text()) : '';
    } catch (e) { INTRO_HTML = ''; }
  }
  detail.innerHTML = INTRO_HTML
    ? `<div class="intro markdown">${INTRO_HTML}</div>`
    : `<div class="placeholder"><span class="logo big">⬡</span>
        <p>Select a library to see its versions, files, and copy-paste snippets.</p></div>`;
  detail.scrollTop = 0;
}

// ---- selection ----
function select(name, push = true) {
  const lib = CATALOG.libraries.find((l) => l.name === name);
  if (!lib) return;
  selected = name;
  activeIdx = VISIBLE.findIndex((l) => l.name === name);
  renderDetail(lib);
  document.querySelectorAll('.row').forEach((r) => r.classList.toggle('active', r.dataset.name === name));
  if (push && location.hash.slice(1) !== name) history.replaceState(null, '', '#' + encodeURIComponent(name));
}

function move(delta) {
  if (!VISIBLE.length) return;
  activeIdx = Math.max(0, Math.min(VISIBLE.length - 1, activeIdx + delta));
  const lib = VISIBLE[activeIdx];
  select(lib.name);
  const row = document.querySelector(`.row[data-i="${activeIdx}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// ---- events ----
function onInput() { renderList(); }

function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  const btn = $('#theme');
  if (btn) { btn.textContent = t === 'dark' ? '☀️' : '🌙'; }
}

async function init() {
  // Theme toggle (the inline head script already set the initial theme; default dark).
  applyTheme(document.documentElement.getAttribute('data-theme') || 'dark');
  $('#theme').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('theme', next); } catch (e) {}
    applyTheme(next);
  });
  // Public origin for absolute links (optional; falls back to location.origin).
  try {
    const cfg = await (await fetch('/config.json')).json();
    if (cfg && cfg.publicOrigin) ORIGIN = String(cfg.publicOrigin).replace(/\/+$/, '');
  } catch (e) { /* keep location.origin */ }
  try {
    CATALOG = await (await fetch('/catalog/index.json')).json();
  } catch (e) {
    $('#detail').innerHTML = `<div class="placeholder"><p>Could not load catalog: ${esc(e.message)}</p></div>`;
    return;
  }
  renderSecIndicator();
  populateFilters();
  renderList();

  $('#q').addEventListener('input', onInput);
  $('#deps').addEventListener('change', () => { renderList(); if (selected) select(selected, false); });
  $('#vuln-panel').addEventListener('change', renderList);
  $('#license-panel').addEventListener('change', renderList);
  $('#clear-filters').addEventListener('click', clearAll);

  // Close an open filter menu when clicking outside it.
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.filtermenu[open]').forEach((m) => { if (!m.contains(e.target)) m.open = false; });
  });

  // Security popover: clicking a severity chip filters the list to that level.
  $('#secpop').addEventListener('click', (e) => {
    const chip = e.target.closest('.schip[data-sev]');
    if (!chip) return;
    const sev = chip.dataset.sev;
    let matched = false;
    document.querySelectorAll('.vuln-cb').forEach((cb) => { cb.checked = (cb.value === sev); if (cb.value === sev) matched = true; });
    if (!matched) return;                    // e.g. 'unknown' has no checkbox — leave as-is
    renderList();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });

  $('#list').addEventListener('click', (e) => {
    const row = e.target.closest('.row'); if (row && row.dataset.name) select(row.dataset.name);
  });

  // Clicking the brand (top-left) returns to the intro/home view. Links inside it
  // (e.g. the tagline "how to pull files" link) keep their normal behavior.
  $('#brand').addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    showHome();
  });
  $('#brand').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('a')) { e.preventDefault(); showHome(); }
  });

  $('#detail').addEventListener('click', async (e) => {
    // Tag chip -> run that search.
    const tagEl = e.target.closest('.tag[data-tag]');
    if (tagEl) {
      $('#q').value = tagEl.dataset.tag;
      renderList();
      $('#q').focus();
      return;
    }
    // License chip -> apply the license filter (check just that license).
    const licEl = e.target.closest('.lic-link[data-license]');
    if (licEl) {
      const want = licEl.dataset.license;
      document.querySelectorAll('.lic-cb').forEach((cb) => { cb.checked = (cb.value === want); });
      renderList();
      return;
    }
    // Screenshot thumbnail -> open the lightbox carousel at that image.
    const st = e.target.closest('.shot-thumb[data-shot]');
    if (st) {
      const lib = CATALOG.libraries.find((l) => l.name === selected);
      if (lib && lib.screenshots) openLightbox(lib.screenshots, Number(st.dataset.shot) || 0);
      return;
    }
    // "Plugins & related" link -> open that library.
    const rel = e.target.closest('.rel-link[data-name]');
    if (rel) { e.preventDefault(); select(rel.dataset.name); return; }
    // Folder expand/collapse in the file browser (lazy-fetch children).
    const dr = e.target.closest('.dir-row');
    if (dr) {
      const ul = dr.parentElement.querySelector(':scope > .children');
      if (!ul.dataset.loaded) {
        ul.dataset.loaded = '1'; ul.innerHTML = '<li class="tmuted">…</li>';
        ul.innerHTML = renderEntries(await fetchDir(dr.dataset.path), dr.dataset.path);
      }
      ul.hidden = !ul.hidden;
      dr.querySelector('.tw').textContent = ul.hidden ? '▸' : '▾';
      return;
    }
    // Copy a file URL.
    const cu = e.target.closest('.copy-url');
    if (cu) {
      navigator.clipboard.writeText(ORIGIN + cu.dataset.url).then(() => {
        const t = cu.textContent; cu.textContent = '✓'; setTimeout(() => (cu.textContent = t), 1000);
      }).catch(() => {});
      return;
    }
    // Copy a baked per-file SRI hash (entry-point rows).
    const cs = e.target.closest('.copy-sri');
    if (cs) {
      navigator.clipboard.writeText(cs.dataset.sri).then(() => {
        const t = cs.textContent; cs.textContent = 'copied ✓'; setTimeout(() => (cs.textContent = t), 1000);
      }).catch(() => {});
      return;
    }
    // Fetch an on-demand SRI hash (file browser) and copy it.
    const sb = e.target.closest('.sri-btn');
    if (sb) {
      const t = sb.textContent; sb.textContent = '…';
      try {
        const j = await (await fetch(sb.dataset.url + '?sri')).json();
        await navigator.clipboard.writeText(j.integrity);
        sb.textContent = '✓';
      } catch { sb.textContent = '✗'; }
      setTimeout(() => (sb.textContent = t), 1200);
      return;
    }
    // Copy a snippet.
    const btn = e.target.closest('.copy');
    if (btn) {
      const pre = document.getElementById(btn.dataset.copy); if (!pre) return;
      navigator.clipboard.writeText(pre.textContent).then(() => {
        const t = btn.textContent; btn.textContent = 'Copied ✓'; setTimeout(() => (btn.textContent = t), 1200);
      }).catch(() => {});
    }
  });

  // Markdown modal: open on any [data-md] link, close on [data-close]/backdrop.
  document.addEventListener('click', (e) => {
    const md = e.target.closest('[data-md]');
    if (md) { e.preventDefault(); openModal(md.dataset.title || 'Document', md.dataset.md); return; }
    if (e.target.closest('[data-close]')) closeModal();
  });

  // Lightbox carousel: close / prev / next.
  $('#lightbox').addEventListener('click', (e) => {
    if (e.target.closest('[data-lbclose]')) return closeLightbox();
    if (e.target.closest('[data-lbprev]')) return lbNav(-1);
    if (e.target.closest('[data-lbnext]')) return lbNav(1);
  });

  document.addEventListener('keydown', (e) => {
    if (!$('#lightbox').hidden) {
      if (e.key === 'Escape') { closeLightbox(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); lbNav(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); lbNav(1); return; }
    }
    if (e.key === 'Escape' && !$('#modal').hidden) { closeModal(); return; }
    if (e.key === '/' && document.activeElement !== $('#q')) { e.preventDefault(); $('#q').focus(); return; }
    if (e.key === 'Escape' && document.activeElement === $('#q')) { $('#q').value = ''; renderList(); return; }
    if (document.activeElement === $('#q') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1);
    }
  });

  const initial = decodeURIComponent(location.hash.slice(1));
  if (initial) select(initial, false);
  else showHome(false);                                  // landing view = intro/home

  // Deep-link: /?doc=/USAGE.md opens the rendered-markdown modal directly.
  const docParam = new URLSearchParams(location.search).get('doc');
  if (docParam) openModal(docParam.split('/').pop() || 'Document', docParam);
}

init();
