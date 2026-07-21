# Using this CDN from an AI agent

This offline CDN is **self-describing** so any AI agent or tool-using assistant can
pull frontend library files without guessing paths — regardless of which model or
framework it runs on. Three things are hosted here:

| Resource | URL | What it's for |
|----------|-----|---------------|
| **Agent Skill** | [`/skill/SKILL.md`](/skill/SKILL.md) | Drop-in instructions that teach an agent how to use this CDN. |
| **OpenAPI spec** | [`/openapi.json`](/openapi.json) | Machine-readable description of every endpoint. |
| **Catalog** | [`/catalog/index.json`](/catalog/index.json) | The live index of libraries, versions, files, SRI hashes, and vulnerabilities. |

Replace `HOST:PORT` below with wherever this container is reachable (e.g.
`localhost:8080` or an internal hostname). If a canonical origin is configured, the
server returns it at `GET /config.json` as `publicOrigin`.

---

## What the Skill provides

Once installed, the Skill teaches the agent to do all of the following against this
CDN — no internet, no `npm install`:

- **Find the right library + version** — search the catalog by name, keyword, tag, or
  description; distinguish libraries you pinned (`root`) from pulled-in dependencies;
  and prefer exact, reproducible versions over the `@latest` alias.
- **Build correct file URLs** — the unpkg-style `/npm/{name}@{version}/{path}` scheme,
  including scoped names (`@scope/name@1.2.3`) and directory listings (`?json`).
- **Emit ready-to-paste snippets** — `<script>`/`<link>` tags for the UMD/CSS build,
  each with the correct **per-file SRI** `integrity` (and `crossorigin`), so the
  browser verifies the bytes.
- **Wire up no-bundler ESM** — locate a library's `importmap.json` and use it to
  resolve the library **and its entire transitive dependency closure** from this
  archive (with `scopes` for version conflicts).
- **Fetch minified or hashed variants on demand** — `?min` (esbuild, cached) and
  `?sri` (Subresource Integrity for any file, including the minified variant).
- **Choose versions safely** — read each version's vulnerability status, prefer a
  clean version or one at/after a listed `fixedVersion`, and surface known CVEs (with
  the point-in-time scan date) instead of silently recommending a vulnerable build.
- **Stay within the CDN's limits** — it warns when an ESM entry needs a package that
  isn't archived (`unresolvedBareImports`), and it knows this host serves *files*, not
  the npm registry protocol (so it's not an `npm install` mirror).

It carries no hard-coded host: the agent uses the base URL you give it (or the origin
it fetched the skill/catalog from).

---

These work with **any** agent — the OpenAPI spec suits any tool-using framework, and
the `SKILL.md` is plain Markdown instructions you can hand to any LLM agent. Pick
whichever fits your stack (they're complementary).

## 1. Give the agent the OpenAPI spec (any framework)

Any agent or framework that ingests OpenAPI can load [`/openapi.json`](/openapi.json).
Its `servers` entry is relative (`/`), so calls resolve against whatever host serves
the spec. Key operations: `getCatalog`, `getFile` (with `?min` / `?sri`),
`getImportMap`, `getScanMeta`, `getSecurityReport`, `getSbom`.

## 2. Use the Skill as instructions (any agent)

[`/skill/SKILL.md`](/skill/SKILL.md) is a portable instructions file — Markdown with a
small metadata header. Provide it to your agent however it accepts guidance: a system
prompt, a rules/instructions file, a retrieved document, or a native "skill". It tells
the agent to read the catalog, pick a version, and emit a `<script>`/`<link>` snippet
with the correct per-file **integrity** hash — or an ESM import map covering the whole
dependency closure.

## 3. Auto-load it as a Skill (agents that support the convention)

Some agents follow the [Agent Skills](https://code.claude.com/docs/en/skills)
convention and load a `SKILL.md` automatically when a task matches its `description`.
Place the file where your agent discovers skills. For example, with **Claude Code**:

```bash
# one project
mkdir -p .claude/skills/offline-js-cdn
curl -fsSL http://HOST:PORT/skill/SKILL.md -o .claude/skills/offline-js-cdn/SKILL.md

# or for all projects (personal)
mkdir -p ~/.claude/skills/offline-js-cdn
curl -fsSL http://HOST:PORT/skill/SKILL.md -o ~/.claude/skills/offline-js-cdn/SKILL.md
```

Other agents: consult your tool's docs for where skills/instructions live and drop the
same file there. Then ask, e.g. *"add Leaflet to index.html from our offline CDN at
HOST:PORT"*.

> The skill has no host baked in — give the agent this CDN's base URL (or it uses the
> origin it fetched the skill/catalog from).

---

## Quickstart (raw HTTP — what the skill automates)

```bash
# 1) Discover: find a library + version + entry points
curl -s http://HOST:PORT/catalog/index.json \
  | jq '.libraries[] | select(.name=="leaflet") | {name, versions: [.versions[] | {version, umd: .entryPoints.umd, umdSri: .entryPoints.umdSri}]}'

# 2) Fetch a file
curl -fO http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js

# 3) Get an integrity hash for any file (add ?min&sri for the minified variant)
curl -s "http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js?sri"
#   -> {"algorithm":"sha384","bytes":147552,"integrity":"sha384-…"}

# 4) Check known vulnerabilities before recommending a version
curl -s http://HOST:PORT/security/report.json | jq '.findings["xlsx@0.18.5"]'
```

Resulting HTML the agent would emit:

```html
<link rel="stylesheet" href="http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.css"
      integrity="sha384-…" crossorigin="anonymous" />
<script src="http://HOST:PORT/npm/leaflet@1.9.4/dist/leaflet.js"
        integrity="sha384-…" crossorigin="anonymous"></script>
```

For no-bundler ESM, fetch `/npm/{name}@{version}/importmap.json` and paste it into a
`<script type="importmap">` — it resolves the library and its whole transitive
dependency closure from this archive.

See [`/USAGE.md`](/USAGE.md) for the full human-facing usage guide.
