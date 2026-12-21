# scripts/mcp/ — pack MCP server

Reference — [docs/mcp.md](https://github.com/Jason1258t/tfc-plans/blob/main/docs/mcp.md): connection, data sources, the usual path, conventions and limits. What
the descriptions do not say about the tools — [docs/mcp-tools.md](https://github.com/Jason1258t/tfc-plans/blob/main/docs/mcp-tools.md), by section; formats of
single tools — [docs/mcp-tool-details.md](https://github.com/Jason1258t/tfc-plans/blob/main/docs/mcp-tool-details.md).

- Tools of a section — `tools/<section>.mjs` (`export const TOOLS`), shared helpers — `fmt.mjs`, server instructions —
  `INSTRUCTIONS` in `tools.mjs`.
- Tool and parameter descriptions are in English (agent-facing, fewer tokens); tool output is in Russian (the user
  reads it in transcripts).
- After editing code here the server must be restarted (Claude Code: `/mcp` or a new session; other agents — their
  MCP reload or a new session); data in `public/` is re-read automatically.
- Data merging repeats the site (`src/shared/pack-data/items.ts`, `recipes.ts`, `tags.ts`, `reference.ts`, `meals.ts`): changed the
  merge on the site — change `data.mjs` too.

## Code layout

```
scripts/mcp/
  server.mjs        MCP protocol over stdio; answers to stdout, log to stderr
  server-write.mjs  MCP-сервер только на действия и записи (stdio); handler'ы — код-mode-write.mjs
  code-mode-read.mjs  Code Mode версии read-инструментов: именованных async-функций
                      (item_get, class_find, jar_find и др.) над теми же handler-ами из tools.mjs;
                      ответы идентичны server.mjs, не зависят от транспорта; плюс инструмент `code` (CODE_TOOL)
  code-sandbox.mjs  role allowlist, limits and audit. code-engine.mjs runs QuickJS/WASM, code-handler.mjs
                    dispatches JSON to a separate worker. Keep the role boundary and ordinary handler output.
  code-mode-write.mjs Code Mode версии write-инструментов: 18 именованных async-функций
                      (guide_put, config_propose, task_create и др.) над теми же handler-ами из tools.mjs;
                      ответы идентичны server-write.mjs, не зависят от транспорта
  server-read.mjs   MCP-сервер только на чтение (stdio); handler'ы — код-mode-read.mjs
  tools.mjs         base tools, the combined TOOLS list, INSTRUCTIONS
  fmt.mjs           shared helpers: paging, clip, search words
  env.mjs           env var expansion, agent nick detection
  data.mjs          public/ data: merging mods and KubeJS as on the site; cache by file mtime
  jars.mjs          jar listing and reading without unzipping (nested, Minecraft + NeoForge), javap
  bytecode.mjs      .class parsing: annotations, line numbers, locals, instruction refs
  code-index.mjs    class index, mixin targets, neoforge.mods.toml (own mini-TOML), Maven/FML versions
  (candidates)      jars.mjs `candidate:` ids, code-index.mjs `candidateIndex`, tools/candidates.mjs `candidate_get`
  firestore.mjs     Firestore REST: api, listAll, cached; configs, config edits, guides
  site-datapacks.mjs  site datapacks as a recipe layer (recipes(site) in data.mjs)
  datapack-write.mjs  datapack_put and scripts' --upload: entries, checks, pinned-version notice, write with revision
  resources.mjs     client resource layers (resource packs, KubeJS, addons, jars, Minecraft), model with parent
  render.mjs        model rasteriser to PNG (model_render, texture_get) and CLI icon generator
  entityModels.mjs  entity model tools (ModelPart, pose); geoModels.mjs — GeckoLib models (.geo.json)
  renderer-runtime.mjs  TFC providers for mc-item-icons (renderer, drawn-by-code registry, fluids)
  tools/logs.mjs       log_analyze: TFC index adapter over @jason1258t/mc-log-analyzer (parser/diagnostics in the
                       library; jar/mod by stack, mixins, mod list — from the build index)
  ee/EeCircuit.java ee_circuit solver, run as `java <file>.java` (tools/ee.mjs wraps it)
  tools/<section>.mjs  section tools: code, disasm, logs, reports, pack, candidates, config, kubejs, books,
                      quests, blocks, blockstates, resources, site (tasks, groups, plan docs, datapacks with
                      writes; site scripts), datapack-pack, schematics, printcheck, addons, devserver (stands),
                      ee (ee_circuit), map (+map-climate, map-png)
```

Those site modules pull React and `fetch`; the import-free ones are imported from `@tfc/core` (`recipeFilter`,
`recipeRefs`, `projection`).

## Adding a tool

1. New section — file `scripts/mcp/tools/<section>.mjs` with `export const TOOLS = [{ name, description,
inputSchema, handler }]` and an import + a line in the `TOOLS` list at the end of `tools.mjs` (a commented-out
   line drops the tool from the server). A tool in an existing section — into its file. The tool must also land on the
   right side of the split — `READ_NAMES` in `tools-read.mjs` or `WRITE_NAMES` in `tools-write.mjs` (a fact tool left
   out of both is unreachable: agents get the split servers, not the combined one) and as a `code-mode-*.mjs` export;
   `npm run mcp:boundaries` checks the boundary and Code Mode coverage. A tool that belongs to one split server only
   (the combined list must not have it — like `code`) goes into `SERVER_LOCAL` in `scripts/mcp-boundaries.mjs`;
   otherwise the guard fails it as lost.
2. `handler(args)` returns text (may be `async`) or `{ text, images: [PNG Buffer] }` — images go out as MCP
   `image` content. Lists — via `page(list, args, fmt)`, item ids — via `named(id)`. Input error —
   `throw new Error('…')`: the server returns it as `isError`.
3. Tool and parameter descriptions in English (short: what it returns and where the data comes from); answer text
   in Russian. Keep Russian UI labels and values the tool matches («дальше», «ставить») verbatim.
4. Verify with a scratchpad node script that starts `server.mjs`, sends `initialize`, `tools/list` and calls, and
   compares answers with direct reads of files, jars or Firestore. Then `npx oxlint scripts/mcp` and
   `npx prettier --write` on your files.
5. Firestore writes from MCP (`guide_put`, `task_create`/`task_update`, `artifact_put`, `datapack_put`,
   `schematic_put` fields, `addon_version_put`, `config_propose` / `config_changes cancel=…`) all go through a
   revision precondition — `baseRevision` = the `updateTime` read before; `config_propose` uses its own
   `configChanges` collection. A new write needs the same protection against overwriting others.
6. The tool documents itself in its `description` — do not restate it in the docs. If it changes the agent's usual
   path (like `log_analyze` for crashes) — also update `INSTRUCTIONS` in `tools.mjs` and «Agent's usual path» in
   [docs/mcp.md](https://github.com/Jason1258t/tfc-plans/blob/main/docs/mcp.md), and add a one-line pointer in the matching section of
   [docs/mcp-tools.md](https://github.com/Jason1258t/tfc-plans/blob/main/docs/mcp-tools.md). A new tool grows `tools/list`, which has a budget —
   [measuring session overhead](https://github.com/Jason1258t/tfc-plans/blob/main/docs/mcp-tool-details.md#measuring-session-overhead).
