// app.js — search-driven master/detail catalog UI over /catalog/index.json.
// Dependency-free; keeps the image fully self-contained offline.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let CATALOG = { libraries: [] };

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
let VISIBLE = [];        // currently listed libraries (after filter/toggle)
let selected = null;     // selected library name
let activeIdx = -1;      // keyboard cursor into VISIBLE

// ---- search ----
function haystack(lib) {
  const parts = [lib.name, lib.description, (lib.keywords || []).join(' ')];
  for (const v of lib.versions) {
    parts.push(v.version, (v.publishDate || '').slice(0, 10));
    const sec = v.security;
    if (sec && sec.worst && sec.worst !== 'none') {
      parts.push('vulnerable', sec.worst);
      for (const a of sec.advisories || []) parts.push(a.id, a.severity, ...(a.source ? [a.source] : []));
    }
  }
  return parts.join(' ').toLowerCase();
}
function filter(libs, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return libs;
  return libs.filter((lib) => {
    const h = lib._hay || (lib._hay = haystack(lib));
    return terms.every((t) => h.includes(t));
  });
}

// ---- rendering: sidebar list ----
function renderList() {
  const q = $('#q').value.trim();
  const showDeps = $('#deps').checked;
  let libs = CATALOG.libraries;
  if (!showDeps) libs = libs.filter((l) => l.root);
  VISIBLE = filter(libs, q);

  const scope = showDeps ? 'libraries + dependencies' : 'libraries';
  $('#stats').textContent = q
    ? `${VISIBLE.length} of ${libs.length} ${scope} match “${q}”`
    : `${CATALOG.rootCount} libraries · ${CATALOG.packageCount} packages archived (full closure)`;

  const list = $('#list');
  if (!VISIBLE.length) { list.innerHTML = `<li class="row"><span class="rmeta">No matches.</span></li>`; return; }
  list.innerHTML = VISIBLE.map((l, i) => {
    const active = l.name === selected ? ' active' : '';
    const tag = l.root ? `${l.versions.length} ver${l.versions.length > 1 ? 's' : ''}`
                       : '<span class="dep-dot">dep</span>';
    const worst = libWorstSev(l);
    const dot = worst ? `<span class="sevdot ${sevClass(worst)}" title="has a ${esc(worst)}-severity advisory">●</span>` : '';
    return `<li class="row${active}" role="option" data-i="${i}" data-name="${esc(l.name)}">
      <span class="nm">${dot}${esc(l.name)}</span><span class="rmeta">${tag}</span></li>`;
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
function labelCell(label) {
  const tip = TIPS[label];
  return tip ? `<td><abbr title="${esc(tip)}">${label}</abbr></td>` : `<td>${label}</td>`;
}
function fileRow(label, path, isMin, base) {
  if (!path) return '';
  const url = base + path;
  // For not-yet-minified JS/CSS, offer the on-demand ?min variant (server minifies + caches).
  const onDemand = (!isMin && MINIFIABLE.test(path))
    ? ` · <a href="${esc(url)}?min" title="minified on-the-fly by the server">minify ↧</a>` : '';
  return `<tr>${labelCell(label)}<td>
    <a class="path" href="${esc(url)}">${esc(path)}</a> ${minBadge(isMin)}${onDemand}</td></tr>`;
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
function fileNode(e, base) {
  const url = base + enc(e.name);
  const min = MINIFIABLE.test(e.name) ? ` <a class="mini" href="${esc(url)}?min" title="minified on the fly">min</a>` : '';
  return `<li class="fnode"><a class="fname" href="${esc(url)}" target="_blank" rel="noopener">${esc(e.name)}</a>
    <span class="fmeta"><span class="sz">${hsize(e.size)}</span>
    <button class="copy-url" data-url="${esc(url)}" title="copy URL">⧉</button>${min}</span></li>`;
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
  const o = location.origin;
  let s = '';
  if (ep.css) s += `<link rel="stylesheet" href="${o}${v.base}${ep.css}" />\n`;
  const g = ep.umdGlobal ? `  <!-- exposes window.${ep.umdGlobal} -->\n` : '';
  s += `<script src="${o}${v.base}${ep.umd}"></scr` + `ipt>\n${g}`;
  return s.trimEnd();
}
function importMapCode(lib, v) {
  const ep = v.entryPoints || {};
  const o = location.origin;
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

// ---- security helpers ----
const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };
const SEV_LIST = ['critical', 'high', 'medium', 'low', 'unknown'];
const sevClass = (s) => `sev-${SEV_RANK[s] != null ? s : 'unknown'}`;

// The worst *real* advisory severity across a library's versions (null if none / not scanned).
function libWorstSev(lib) {
  let worst = null;
  for (const v of lib.versions || []) {
    const s = v.security && v.security.worst;
    if (s && s !== 'none' && (worst === null || SEV_RANK[s] > SEV_RANK[worst])) worst = s;
  }
  return worst;
}

// Compact severity badge for a version header. Returns '' when not scanned.
function securityBadge(sec) {
  if (!sec) return '';                                   // version not scanned
  if (sec.worst === 'none') return '<span class="badge badge-clean" title="No known vulnerabilities at scan time">✓ no known CVEs</span>';
  const counts = sec.counts || {};
  const parts = SEV_LIST.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`);
  return `<span class="badge sev-badge ${sevClass(sec.worst)}" title="Known vulnerabilities — see advisories below">⚠ ${esc(parts.join(' · '))}</span>`;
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
  return `<div class="advisories">
    <p class="sec-caption">Known vulnerabilities (source: ${esc([...new Set(sec.advisories.map((a) => a.source))].join(', '))})</p>
    <table class="advtable"><thead><tr><th>severity</th><th>advisory</th><th>summary</th><th>fix</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

// Top-of-page security status bar, driven by catalog.security.
function renderSecBar() {
  const bar = $('#secbar');
  if (!bar) return;
  const s = CATALOG.security;
  if (!s) { bar.hidden = true; return; }               // scan step never ran
  bar.hidden = false;
  if (!s.scanned) {
    bar.className = 'secbar';
    bar.innerHTML = `<span class="sec-icon">🛡</span>
      <span>SBOM published; <strong>not scanned</strong> for vulnerabilities at build time.</span>
      <span class="sec-links">${s.sbomUrl ? `<a href="${esc(s.sbomUrl)}" target="_blank" rel="noopener">SBOM ↗</a>` : ''}</span>`;
    return;
  }
  const t = s.totals || {};
  const clean = !s.vulnerablePackages;
  const chips = SEV_LIST.filter((k) => t[k]).map((k) => `<span class="badge ${sevClass(k)}">${t[k]} ${k}</span>`).join(' ');
  const when = s.scannedAt ? ` · scanned ${esc(s.scannedAt.slice(0, 10))}` : '';
  bar.className = 'secbar' + (clean ? ' clean' : '');
  bar.innerHTML = `<span class="sec-icon">🛡</span>
    <span>${clean ? 'No known vulnerabilities' : `${s.vulnerablePackages} vulnerable package${s.vulnerablePackages > 1 ? 's' : ''}`}${when}</span>
    ${chips ? `<span class="sec-chips">${chips}</span>` : ''}
    <span class="sec-links">${s.reportUrl ? `<a href="${esc(s.reportUrl)}" target="_blank" rel="noopener">report ↗</a>` : ''}${s.sbomUrl ? `<a href="${esc(s.sbomUrl)}" target="_blank" rel="noopener">SBOM ↗</a>` : ''}</span>`;
}

function renderVersion(lib, v, idx) {
  const ep = v.entryPoints || {};
  const date = v.publishDate ? esc(v.publishDate.slice(0, 10)) : 'unknown date';
  const anyUnmin = [ep.umd && !ep.umdMinified, ep.esm && !ep.esmMinified].some(Boolean);

  let rows = '';
  rows += fileRow('Script (UMD)', ep.umd, ep.umdMinified, v.base);
  rows += fileRow('ESM', ep.esm, ep.esmMinified, v.base);
  rows += fileRow('Stylesheet', ep.css, ep.cssMinified, v.base);
  if (ep.umd && ep.umdGlobal) rows += `<tr><td>Global</td><td class="path">window.${esc(ep.umdGlobal)}</td></tr>`;

  const sc = scriptCode(lib, v), im = importMapCode(lib, v);
  const kbase = `${lib.name}-${v.version}`.replace(/[^\w-]/g, '_');
  let snips = '';
  if (sc) snips += snippet('Plain HTML — script tag', sc, `s-${kbase}`);
  if (im) snips += snippet('Plain HTML — ESM import map', im, `m-${kbase}`);
  if (!sc && !im) snips += snippet('Direct download', `curl -O ${location.origin}${v.base}package.json`, `c-${kbase}`);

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

function renderDetail(lib) {
  const kw = (lib.keywords || []).slice(0, 8).map((k) => `<span class="badge">${esc(k)}</span>`).join('');
  const kind = lib.root ? '<span class="badge badge-root">library</span>' : '<span class="badge">dependency</span>';
  const home = lib.homepage ? `<a href="${esc(lib.homepage)}" target="_blank" rel="noopener">homepage ↗</a>` : '';
  const meta = [lib.license && `license: ${esc(lib.license)}`, `${lib.versions.length} version${lib.versions.length > 1 ? 's' : ''} archived`, home]
    .filter(Boolean).join(' · ');
  const summary = (lib.summary && lib.summary !== lib.description)
    ? `<p class="summary">${esc(lib.summary)}</p>` : '';
  $('#detail').innerHTML = `
    <div class="dh"><h2>${esc(lib.name)}</h2>${kind}</div>
    <p class="desc">${esc(lib.description) || '<em>No npm description.</em>'}</p>
    ${summary}
    <p class="meta-line">${meta}</p>
    ${kw ? `<div class="badges">${kw}</div>` : ''}
    ${lib.versions.map((v, i) => renderVersion(lib, v, i)).join('')}`;
  $('#detail').scrollTop = 0;
  // Lazy-load a version's file tree when its "Browse files" section is opened.
  $('#detail').querySelectorAll('details.files').forEach((d) => {
    d.addEventListener('toggle', () => { if (d.open) loadTree(d); });
    if (d.open) loadTree(d); // eager-load the version opened by default
  });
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
  try {
    CATALOG = await (await fetch('/catalog/index.json')).json();
  } catch (e) {
    $('#detail').innerHTML = `<div class="placeholder"><p>Could not load catalog: ${esc(e.message)}</p></div>`;
    return;
  }
  renderSecBar();
  renderList();

  $('#q').addEventListener('input', onInput);
  $('#deps').addEventListener('change', () => { renderList(); if (selected) select(selected, false); });

  $('#list').addEventListener('click', (e) => {
    const row = e.target.closest('.row'); if (row && row.dataset.name) select(row.dataset.name);
  });

  $('#detail').addEventListener('click', async (e) => {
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
      navigator.clipboard.writeText(location.origin + cu.dataset.url).then(() => {
        const t = cu.textContent; cu.textContent = '✓'; setTimeout(() => (cu.textContent = t), 1000);
      }).catch(() => {});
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

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#modal').hidden) { closeModal(); return; }
    if (e.key === '/' && document.activeElement !== $('#q')) { e.preventDefault(); $('#q').focus(); return; }
    if (e.key === 'Escape' && document.activeElement === $('#q')) { $('#q').value = ''; renderList(); return; }
    if (document.activeElement === $('#q') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1);
    }
  });

  const initial = decodeURIComponent(location.hash.slice(1));
  if (initial) select(initial, false);

  // Deep-link: /?doc=/USAGE.md opens the rendered-markdown modal directly.
  const docParam = new URLSearchParams(location.search).get('doc');
  if (docParam) openModal(docParam.split('/').pop() || 'Document', docParam);
}

init();
