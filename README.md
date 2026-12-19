# tfc-scripts — Сборщики данных и MCP TFC Studio

Этот репозиторий хранит код и историю пакета. В [tfc-plans](https://github.com/Jason1258t/tfc-plans)
он подключён как подмодуль `scripts/` с фиксированным коммитом.

## Автономная разработка (без родительского композиции tfc-plans)

Репозиторий `@tfc/scripts` теперь самостоятельный пакет: все команды install/build/check/package
выполняются внутри его клона, без `git clone --recurse-submodules tfc-plans` и без npm workspaces.
Только `@tfc/core` и `@tfc/minecraft-stand` подключены закреплёнными архивами GitHub-релизов;
`@tfc/cli` и `@tfc/pack-server` — закреплёнными архивами релиза (см. `package.json`).
Свой `package-lock.json` фиксирует дерево зависимостей.

### Пути и профиль

- **root** — калон репозитория (где лежит `package.json`); все пути считаются относительными к корню клона.
- **cache** — `~/.cache/tfc-plans/pack` (ENV `TFC_PACK_CACHE`) для снимков пака и jar;
  `TFC_MODS_DIR` — каталог с jar модами (вне репозитория).
- **output** — результаты сборки пишутся в каталоги, переданные явно как параметры парсерам
  (`buildMods`, `buildKubejs`, `configDocs`, `worldDocs`, `packRelease`, `runPack`); нет hardcoded
  `public/` или `ROOT` из родительского композиции.
- **profile** — профиль стенда задаётся через `TFC_STAND_TARGET` (мост отправителя, kind:bridge);
  команды `addon_stand`, `stand_submit`, `pack_client`, `stand_wait`, `stand_log`, `stand_jobs`,
  `stand_runtime` идут через мост, без SSH к master.

### Команды

```bash
# 1. Клон (самостоятельный, без recursive clone tfc-plans)
git clone https://github.com/Jason1258t/tfc-scripts.git
cd tfc-scripts
git switch feat/ocw-902-8fd0bd73-3   # ветка кандидата #902

# 2. Установка зависимостей (своё lockfile, закреплённые версии)
npm ci

# 3. Проверка границ пакетов/MCP и синтаксиса всех .mjs
npm run check

# 4. Проверка границ (build)
npm run build

# 5. Упаковка кандидата (архив npm, не publish)
npm run package   # -> tfc-scripts-0.2.0.tgz
```

### Установка на VPS

Сборщики на VPS устанавливаются закреплённым выпуском (архив `tfc-scripts-0.2.0.tgz` или
закреплённые GitHub SHA/архивы TFC-зависимостей) и не читают код из checkout сайта. Никаких изменений
в `/opt`, службах, ключах или production-конфигах. `npm publish` и `deploy:site` не выполняются в
рамках этой задачи.

### Переход и откат

- Действующая композиция `tfc-plans` остаётся рабочей до host-публикации и обратной интеграции
  (задача #903). Композиция не трогается из этого клона.
- Откат: вернуть указатель подмодуля `scripts/` в tfc-plans на предыдущий коммит; зависимости
  `@tfc/*` закреплены версиями, плавающей ветки не используется.

Изменения коммитятся и отправляются в этот репозиторий; после слияния в его `main` обновляется
указатель подмодуля в tfc-plans.

Правила агентов — [AGENTS.md](AGENTS.md) и
[общие инструкции](https://github.com/Jason1258t/tfc-plans/blob/main/AGENTS.md).

## Гигиена Git

`node scripts/workspaces.mjs --repair-main --apply --json` обновляет refs origin, проверяет историю основного
клона и подтягивает чистое отставание только через fast-forward. При локальных коммитах на main, divergence
или ошибке fetch возвращает код 2 и `ready: false`, сохраняя историю. Без `--apply` HEAD и файлы не меняются.
Коммиты вне refs и активных worktree, в том числе оставшиеся только в reflog, попадают в отчёт без удаления.
Параметры и режим аудита веток — `node scripts/workspaces.mjs --help`.

## Публичные библиотеки

Разбор JVM-классов выполняет [jvm-class-inspector](https://github.com/Jason1258t/jvm-class-inspector), аудит стилей —
[css-module-audit](https://github.com/Jason1258t/css-module-audit). Установленные версии закреплены в `package.json`
и lockfile композиции; исходники и исправления библиотек ведутся только в их репозиториях.

Чтение ZIP и общих ресурсов Minecraft выполняет `@jason1258t/mc-resources@0.1.0`. В `mcp/resources.mjs`
остаются пути TFC и сборка слоёв; общий jar-слой разворачивается для атласов в отдельные слои, чтобы сохранить
все атласы с одинаковыми путями. `mcp/jars.mjs` сохраняет поиск jar и кеши, делегируя библиотеке ZIP IO.

Прежние входы `mods/classfile.mjs`, `mcp/bytecode.mjs` и `ui/css-index.mjs` — тонкие совместимые адаптеры, без копий
реализации. Команда `ui/classes.mjs` запускает официальный bin CSS-пакета, сохраняя `camelCaseOnly`, принятый сайтом.
Она работает из Git hooks без требования `node_modules/.bin` в `PATH`. Сам пакет по умолчанию использует `asIs`.

> > > > > > > origin/main

Рендер иконок, обработчики моделей, геометрия сущностей и PNG-кодек используются из
`@jason1258t/mc-item-icons@0.1.0`; сборка JSON моделей схем — из
`@jason1258t/mc-block-models@0.1.0`. `mcp/renderer-runtime.mjs` передаёт им ресурсы,
jar, манифест и поздно задаваемые platformAssets текущей сборки. Кеши контекста
сбрасываются при замене jar или файлов платформы; временная подмена окружения не нужна.
