# scripts/ — data builders

## Repository context

Это самостоятельный репозиторий пакета `@tfc/scripts`. Установка и проверки выполняются из корня его клона
(`npm ci`, `npm run build`, `npm run check`) без родительского корня tfc-plans и без npm workspaces. Пока
композиция сайта не переключена (#904), `tfc-plans` может подключать его как подмодуль `scripts/`. Общие
правила workflow и языка — [AGENTS.md](https://github.com/Jason1258t/tfc-plans/blob/main/AGENTS.md); изменения
пакета коммитятся в этот репозиторий, публикация выпуска — отдельный host-этап.

Pipeline overview — [docs/architecture.md](https://github.com/Jason1258t/tfc-plans/blob/main/docs/architecture.md). MCP server — `mcp/AGENTS.md`.

- Parsers are a library: input, output (instead of `public/`) and cache dirs are parameters (`buildMods`,
  `buildKubejs`, `configDocs`, `worldDocs`, `packRelease`, `runPack`); repo-root paths are only `npm run …` defaults.
  New paths — as parameters too, not `ROOT`.
- Автономность пакета `@tfc/scripts`: все команды (install/build/check/package) работают внутри своего
  клона без родительского корня `tfc-plans` и без npm workspaces. Новых ссылок на `../cli/…`,
  `../server/…`, `../packages/…` или родительский `ROOT` не добавлять. `@tfc/*` зависимости — только
  закреплённые архивы/GitHub SHA в `package.json` (не плавающая ветка). Свой `package-lock.json`
  фиксирует дерево; при смене формата кэша jar банка bump `.done-vN` в `mods.mjs`.
- В standalone-режиме `npm run build`/`check` передают `--root .`: корневой пакет — `@tfc/scripts` в текущем
  каталоге; исходников сайта, cli и pack-server рядом нет, их проверка границ пропускается. `npm run package`
  собирает архив без публикации.
- Code shared with the site (NBT, schematics, datapack files, addon versions, recipe filter/refs, liquid fuel, hash,
  freshness, map projection, files config) — `@tfc/core/<module>` (`packages/core`, rules in its `AGENTS.md`):
  `import { matchFilter } from '@tfc/core/recipeFilter'`. Never import `../src/…` from here.
- This folder is the package `@tfc/scripts`: external dependencies go into `scripts/package.json`; other packages —
  external `@tfc/cli/<module>`, `@tfc/core/<module>`, external `@tfc/pack-server/<module>`, never `../server/…`
  (`npm run boundaries`). Others take scripts as `@tfc/scripts/<file>` (`./*.mjs`).
- What a mod defines in code (enums, constants) — read via `scripts/mods/classfile.mjs`, don't hardcode: site data must
  rebuild from the current pack's jars. Example — `scripts/mods/botany.mjs`.
- Per-mod rules (icons drawn by code, hidden items) — one module per mod in a registry, soft failure, conditions from
  bytecode; no `if` on mod names in the engine.
- `kubejs/data` is a datapack: it overrides data too (`tfc/food` etc.). Anything the site shows from mod data needs a
  merge with `kubejs-data.json` or at least a warning in `kubejs.mjs` (`MOD_ONLY_DATA`).
- When the jar cache format changes, bump the `.done-vN` marker in `mods.mjs`, or the old cache won't rebuild.
- Pack jars live outside the repo — the snapshot cache (`scripts/pack-cache.mjs`: `~/.cache/tfc-plans/pack`,
  `TFC_PACK_CACHE`; jars `TFC_MODS_DIR`), filled by `npm run pack:fetch`. There is no `<repo>/mods/`; don't add one.
  Mod data reaches the site only via the pack server (see the `ship` skill).

## Дизайн и css-modules для скриншотов (`scripts/ui/shots.mjs`)

- CSS-классы модулей сайта собираются со сгенерированными хешами и меняются при каждой сборке.
- Селекторы в `actions` сценариев (`scripts/ui/scenarios.json`) — только `role`/`aria-label`/видимый текст, **не CSS-классы**.
- Уже закреплено в `scripts/ui/shots.mjs` (комментарий к `clickText`): `within` — тег/роль, не класс: классы модулей станут хэшами.
- Подробная процедура: `docs/ui-screenshots.md`; навык фикстур: `.claude/skills/shots-fixtures/SKILL.md`.
