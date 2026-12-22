# tfc-scripts — Сборщики данных и MCP TFC Studio

Самостоятельный пакет `@tfc/scripts`: разборщики данных сборки (jar, KubeJS, конфиги, мир), MCP-серверы
`tfc-pack` и `tfc-plans-dev` и утилиты сборки/деплоя. Репозиторий развивается в собственном клоне, без
родительского корня `tfc-plans` и без npm workspaces. Пока композиция сайта не переключена (#904), она может
подключать этот репозиторий как `scripts/`; после переключения потребители ставят закреплённый архив выпуска.

## Установка и запуск

```bash
git clone https://github.com/Jason1258t/tfc-scripts.git
cd tfc-scripts

# 1. Зависимости по собственному package-lock.json (все @tfc/* закреплены архивами GitHub Release)
npm ci

# 2. Проверка границ пакетов/MCP и синтаксиса всех .mjs
npm run check

# 3. Проверка границ (build)
npm run build

# 4. Сборка архива пакета (без публикации в npm)
npm run package   # -> tfc-scripts-0.2.0.tgz
```

Установка выпуска в другой проект или на машину-сборщик — из GitHub Release закреплённым архивом (например,
`npm pack`/`npm install` из `tfc-scripts-0.2.0.tgz` с проверкой SHA256). `npm publish` не используется:
пакет распространяется архивом GitHub Release; потребители фиксируют URL архива и целостность в своём
`package.json`/`package-lock.json`.

## Пути, кэш, вывод и профиль

Все пути — параметры команд или явно задаются окружением; скрытого родительского `ROOT` нет.

- **root** — корень клона/установленного пакета, где лежит `package.json`. Команды `npm run build` и
  `check` передают `repo-boundaries.mjs --root .`; для ручного запуска из другого каталога — `--root <каталог>`.
- **cache** — `~/.cache/tfc-plans/pack` (ENV `TFC_PACK_CACHE`) для снимков пака и jar; `TFC_MODS_DIR` —
  каталог с jar модами (вне репозитория). Изолированные кэши операций: `TFC_ADDON_STAND_CACHE`,
  `TFC_GIT_HOOKS_SMOKE_CACHE`, `TFC_OCW_EXPORT_CACHE`, `TFC_SCHEMATIC_CACHE`.
- **output** — результаты сборки пишутся в каталоги, переданные явно параметрами парсеров (`buildMods`,
  `buildKubejs`, `configDocs`, `worldDocs`, `packRelease`, `runPack`); нет hardcoded `public/` или
  родительского `ROOT`.
- **profile** — профиль стенда задаётся через `TFC_STAND_TARGET` (мост отправителя, kind:bridge); команды
  `addon_stand`, `stand_submit`, `pack_client`, `stand_wait`, `stand_log`, `stand_jobs`, `stand_runtime` идут
  через мост, без SSH к master. Для очереди на хосте `TFC_QUEUE_REPO`, `TFC_QUEUE_ENV` и `TFC_QUEUE_SCRIPT`
  задают checkout/выпуск, файл ключей и точку входа (`scripts/stand-queue.mjs` в композиции или
  `stand-queue.mjs` в самостоятельном выпуске — определяется автоматически).
- **Firebase** — командам и MCP-инструментам Firestore/Hosting нужен проект: `TFC_FIREBASE_PROJECT` или
  `.firebaserc` в корне проекта; без него вызов завершается понятной ошибкой до сетевого запроса.

## MCP и утилиты

- MCP-сервер чтения: `node mcp/server-read.mjs`; записи: `node mcp/server-write.mjs`; dev-трекер:
  `node mcp-dev/server.mjs` — запускать из корня установленного пакета (или передавать абсолютный путь к файлу).
- Проверка границ MCP: `node mcp-boundaries.mjs`.
- Отдельные утилиты (например, `node pack.mjs`, `node stand-runtime.mjs`, `node ui/classes.mjs`) запускаются
  с явными `--root`/входными/выходными путями и не требуют соседнего checkout сайта.

## Установка на VPS и откат

Сборщики на VPS устанавливаются закреплённым выпуском (`tfc-scripts-0.2.0.tgz` с проверкой SHA256) в отдельный
каталог и не читают код из checkout сайта. Обновление стендового/пакового сервера выполняется по его
собственному окну установки с резервной копией текущего каталога; откат — вернуть прежний каталог/указатель
и перезапустить службу. Публикация данных пака остаётся только на сервере сборки.

## Переход и совместимость

- Действующая композиция `tfc-plans` остаётся рабочей до host-публикации и переключения потребителей (#904).
- Зависимости `@tfc/core`, `@tfc/cli` и `@tfc/minecraft-stand` закреплены архивами GitHub Release точных версий;
  `@tfc/pack-server` — закреплённым архивом `vendor/pack-server-1.1.2.tgz` по неизменяемому commit-URL (без
  плавающей ветки), чтобы устанавливаться из архива пакета в чистый проект. При смене архива обновляются
  `package.json` и `package-lock.json`; откат — вернуть предыдущие версии/архивы из истории.
- Изменения коммитятся и отправляются в этот репозиторий; после слияния в `origin/main` обновляется
  потребитель (gitlink или закреплённый релиз).

Правила агентов — [AGENTS.md](AGENTS.md) и [общие инструкции](https://github.com/Jason1258t/tfc-plans/blob/main/AGENTS.md).

## Гигиена Git

`node workspaces.mjs --repair-main --apply --json` обновляет refs origin, проверяет историю основного клона и
подтягивает чистое отставание только через fast-forward. При локальных коммитах на main, divergence или ошибке
fetch возвращает код 2 и `ready: false`, сохраняя историю. Без `--apply` HEAD и файлы не меняются. Параметры —
`node workspaces.mjs --help`.

## Публичные библиотеки

Разбор JVM-классов выполняет [jvm-class-inspector](https://github.com/Jason1258t/jvm-class-inspector), аудит
стилей — [css-module-audit](https://github.com/Jason1258t/css-module-audit). Установленные версии закреплены в
`package.json` и `package-lock.json`; исходники и исправления библиотек ведутся только в их репозиториях.

Чтение ZIP и общих ресурсов Minecraft выполняет `@jason1258t/mc-resources@0.1.0`. В `mcp/resources.mjs`
остаются пути TFC и сборка слоёв; общий jar-слой разворачивается для атласов в отдельные слои, чтобы сохранить
все атласы с одинаковыми путями. `mcp/jars.mjs` сохраняет поиск jar и кеши, делегируя библиотеке ZIP IO.

Прежние входы `mods/classfile.mjs`, `mcp/bytecode.mjs` и `ui/css-index.mjs` — тонкие совместимые адаптеры, без
копий реализации. Команда `ui/classes.mjs` запускает официальный bin CSS-пакета, сохраняя `camelCaseOnly`,
принятый сайтом. Она работает из Git hooks без требования `node_modules/.bin` в `PATH`.

Рендер иконок, обработчики моделей, геометрия сущностей и PNG-кодек используются из
`@jason1258t/mc-item-icons@0.1.0`; сборка JSON моделей схем — из `@jason1258t/mc-block-models@0.1.0`.
`mcp/renderer-runtime.mjs` передаёт им ресурсы, jar, манифест и поздно задаваемые platformAssets текущей сборки.
Кеши контекста сбрасываются при замене jar или файлов платформы; временная подмена окружения не нужна.
