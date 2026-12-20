# tfc-scripts — Сборщики данных и MCP TFC Studio

Этот репозиторий хранит код и историю пакета. В [tfc-plans](https://github.com/Jason1258t/tfc-plans)
он подключён как подмодуль `scripts/` с фиксированным коммитом.

## Разработка и проверка

Пакеты устанавливаются и проверяются вместе с потребителями через корень композиции:

```bash
git clone --recurse-submodules https://github.com/Jason1258t/tfc-plans.git
cd tfc-plans
npm ci
git -C scripts switch -c fix/my-change
# Изменения кода — в scripts/
npm run check -- --base main --gate ci
```

Изменения коммитятся и отправляются в этот репозиторий; после слияния в его `main` обновляется
указатель подмодуля в tfc-plans. Установка npm-зависимостей выполняется только в корне композиции.
CI этого репозитория подставляет проверяемую версию пакета в свежую композицию и проверяет код и потребителей.
Локальные пакеты этой композиции подключены Git-подмодулями, а зависимости между ними связывает npm workspaces.
Общие внешние библиотеки и пакеты `@tfc/core`, `@tfc/cli`, `@tfc/minecraft-stand` устанавливаются из закреплённых
архивов GitHub Release.

Правила агентов — [AGENTS.md](AGENTS.md) и
[общие инструкции](https://github.com/Jason1258t/tfc-plans/blob/main/AGENTS.md).

## Кэши отдельных операций

При изолированном запуске назначайте каталог нужной команды через окружение. Пустое значение сохраняет
обычный каталог в `~/.cache/tfc-plans/`; ничего не переезжает автоматически.

| Переменная                  | Подкаталог по умолчанию                                      |
| --------------------------- | ------------------------------------------------------------ |
| `TFC_ADDON_STAND_CACHE`     | `addon-stand`                                                |
| `TFC_GIT_HOOKS_SMOKE_CACHE` | `git-hooks-smoke`                                            |
| `TFC_OCW_EXPORT_CACHE`      | `ocw-exports`                                                |
| `TFC_SCHEMATIC_CACHE`       | `schematics` (чтение схемы и рендер используют один каталог) |

Проверка пути без внешних зависимостей: `node --test test/cache-directory.test.mjs`.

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
