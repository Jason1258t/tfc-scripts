# Навык: Устойчивые локальные фикстуры для браузерных скриншотов

Повторяемая процедура скриншотов страниц сайта без записей в production: локальный snapshot через перехват CDP Fetch, подмена Firebase-claims, временный профиль и локальные JSON-фикстуры. Используется при проверке рефакторинга стилей (до/после + картинка разницы).

## Назначение

Скриншотный навык делает снимки страниц сайта (Vite dev-сервер, порт 5176) в 6 вьюпортах и двух темах, при этом:

- все сетевые ответы подменяются локальными фикстурами — **нет запросов к production API/Firestore**;
- Firebase-claims подменяются до навигации, поэтому пользователь заходит как `player`, а не `guest`;
- профиль Chrome изолирован между запусками — нет остатков кук/localStorage/IndexedDB от предыдущих сессий;
- результат воспроизводим: одинаковый набор снимков на `before` и `after`, сложимые в `diff`.

Навык опирается на уже приёмленные `scripts/ui/shots.mjs` и `scripts/ui/scenarios.json` — их не модифицировать.

## Проблема, которую решает (из #942/#945)

При скриншотах страниц центра воркера (`/dev`) без фикстур возникают три проблемы:

1. **Монкипатч `accessStore` после HMR** — разработчики временно патчили `accessStore`, чтобы обойти проверку прав; после HMR патч слетает или ломает страницу, а в коде остаётся хак.
2. **Firebase claims `guest` вместо `player`** — без подмены claims центр ворока показывает экран входа/гостя, а не панель игрока, и снимки не соответствую roles.
3. **Статистика вызывает живой endpoint** — страницы `/dev/…` и `/stats` стучатся в production Firestore/Functions: медленно, ненадёжно, и в логи попадают реальные записи.

## Решение

Четыре механизма, уже реализованные в `scripts/ui/shots.mjs`:

### `intercept` — CDP Fetch fixture loader

Перед навигацией включается `Fetch.enable`; каждое сообщение `Fetch.requestPaused` сверяется со списком правил. Совпавшее правило отдаёт локальное тело (`body` или содержимое `file` из JSON) с нужным статусом и заголовками, остальные запросы пропускаются через `Fetch.continueRequest`. Долгопросительные каналы (Firestore `/Listen|/Write`, Vite HMR `__vite_ping`, reCAPTCHA) пропускаются без изменений, чтобы страница не зависла.

Правила берутся из `setup.intercept` + `setup.localFixtures` + `scenario.intercept` + `scenario.localFixtures` (`buildInterceptRules`). Строка в `localFixtures` — путь к локальному JSON, подставляется по совпадению имени файла с URL.

### `firebaseClaims` — подмена claims до навигации

`firebaseClaimsScript` добавляется через `Page.addScriptToEvaluateOnNewDocument` — выполняется на каждый новый документ до загрузки `firebase/auth`. Переопределяет `getIdTokenResult` на прототипе auth, сливая `CLAIMS` с реальными claims. Страница не ломается, если firebase/auth не подключён. В сценариях центра ворка: `{ "player": true, "keyName": "shots-dev" }` — вход игрока без реального ключа `tfc_...` и без монкипатча `accessStore`.

### `isolate` — временный профиль

При `setup.isolate: true` Chrome запускается со свежим `mkdtemp` профилем вместо постоянного `shots-profile`. Нет production кук, `localStorage`, `IndexedDB` и кэша между запусками `before`/`after`. Подходит для параллельных агентов (каждый берёт свой слот `shots-profile-1…8` или `TFC_SHOTS_PROFILE`).

### `localFixtures` — локальные JSON

Тела ответов берутся из файлов в репозитории (`scripts/ui/…`), не из сети. Кэшируются в памяти на время запуска.

## Как запускать

Предварительно: установлен Chrome/Chromium (`CHROME_PATH` или стандартные пути), запущен dev-сервер сайта на `http://localhost:5176`.

```bash
# 1. Запустить dev-сервер сайта (из корня композиции tfc-plans, не из этого пакета)
npm run dev -- --port 5176 --strictPort

# 2. Снять снимки «до» (все сценарии, десктоп + мобильный)
node scripts/ui/shots.mjs capture before --url http://localhost:5176

# 3. Снять снимки «после» изменений
node scripts/ui/shots.mjs capture after --url http://localhost:5176

# 4. Только выбранные сценарии (подстрока имени)
node scripts/ui/shots.mjs capture before --url http://localhost:5176 --only dev.overview,dev.catalog

# 5. Сравнить до/после (порог отличий 0.1% пикселей)
node scripts/ui/shots.mjs diff before after [--threshold 0.1] [--tolerance 24]

# 6. Список сценариев из scripts/ui/scenarios.json
node scripts/ui/shots.mjs list

# 7. Свой каталог вывода
node scripts/ui/shots.mjs capture before --url http://localhost:5176 --out /tmp/shots-ci
```

Снимки лежат в `DIR/<метка>/<сценарий>.<viewport>.png`, `DIR` по умолчанию — `$TMPDIR/tfc-shots/<ветка git>`.

## Примеры сценариев из scenarios.json

Центр ворка (`/dev`) — все со `firebaseClaims: { player: true, keyName: "shots-dev" }`, темы `light`/`dark`:

| Сценарий                | Путь                                                          | Viewports                                   | Тема       | Назначение                               |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------- | ---------- | ---------------------------------------- |
| `dev.worker`            | `/dev?section=queue`                                          | дефолт (desktop, mobile)                    | light/dark | Панель ворка через фикстуру claims       |
| `dev.worker.dark`       | `/dev?section=queue`                                          | дефолт                                      | dark       | То же, тёмная тема                       |
| `dev.model`             | `/dev/models/nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`   | desktop, mobile                             | light      | Страница модели, обновление снимка ворка |
| `dev.model.mobile`      | как выше                                                      | mobile                                      | light      | Мобильная страница модели                |
| `dev.model.sub`         | `/dev/models/nvidia/_/nvidia/nemotron-3.5-super-vl-120b-a12b` | desktop, mobile                             | light      | Страница модели с `_` в пути             |
| `dev.model.sub.mobile`  | как выше                                                      | mobile                                      | light      | Мобильная страница модели с `_`          |
| `dev.model.2seg`        | `/dev/models/nvidia/nemotron-3.5-super-vl-120b-a12b`          | desktop, mobile                             | light      | Страница модели, 2 сегмента              |
| `dev.model.2seg.mobile` | как выше                                                      | mobile                                      | light      | Мобильная, 2 сегмента                    |
| `dev.overview`          | `/dev`                                                        | 6 (desktop, v900, v760, v600, v560, mobile) | light/dark | Центр ворка, главная                     |
| `dev.catalog`           | `/dev/models`                                                 | 6                                           | light/dark | Каталог моделей                          |
| `dev.providers`         | `/dev/providers`                                              | 6                                           | light/dark | Галерея шлюзов/провайдеров               |
| `dev.model-page`        | `/dev/models/nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`   | 6                                           | light/dark | Страница модели nemotron                 |
| `dev.executors`         | `/dev/executors`                                              | 6                                           | light/dark | Исполнители                              |
| `dev.provider-page`     | `/dev/providers/nvidia`                                       | 6                                           | light/dark | Страница шлюза nvidia                    |
| `dev.freellmapi`        | `/dev/freellmapi`                                             | 6                                           | light/dark | FreeLLMAPI шлюзы                         |

Дополнительные сценарии проверки (тоже light/dark, 6 вьюпортов там, где указано):

| Сценарий       | Путь                 | Viewports | Назначение                                   |
| -------------- | -------------------- | --------- | -------------------------------------------- |
| `stale`        | `/docs`              | 6         | Страница с устаревшим/кешированным контентом |
| `search-empty` | `/docs`              | 6         | Поиск без результатов                        |
| `settings`     | `/reference?tab=map` | 6         | Настройки (карта / профиль и масштаб мира)   |

Viewports (из `scripts/ui/shots.mjs`): `desktop` 1440×900, `v900` 900×900, `v760` 760×900, `v600` 600×900, `v560` 560×900, `mobile` 390×844.

## Требования

- Установлен Chrome/Chromium (переменная `CHROME_PATH` или один из стандартных путей).
- Запущен dev-сервер сайта на `http://localhost:5176` (`npm run dev -- --port 5176 --strictPort` из корня композиции tfc-plans).
- Нет production записей: все запросы API/Firestore проходят через `intercept`/`firebaseClaims`; живые endpoints не вызываются.
- Node 24+ (WebSocket из Node для DevTools Protocol).

## Критерии приёмки

- `node --check scripts/ui/shots.mjs` проходит без ошибок.
- `scripts/ui/scenarios.json` — валидный JSON.
- `node scripts/ui/shots.mjs list` выводит все сценарии, включая `dev.worker`, `dev.model*`, `dev.overview`, `dev.catalog`, `dev.providers`, `dev.model-page`, `dev.executors`, `dev.provider-page`, `dev.freellmapi`, `stale`, `search-empty`, `settings`.
- В dev-сценариях нет монкипатча `accessStore` — вход только через `firebaseClaims`.
- Скриншоты снимаются без сетевых записей в production (проверка через `intercept`/`localFixtures`).
