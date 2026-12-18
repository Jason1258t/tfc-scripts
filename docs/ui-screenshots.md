# Быстрый старт: скриншоты сайта

Инструменты: `scripts/ui/shots.mjs` (скрипт съёмки и сравнения) и `scripts/ui/scenarios.json` (список сценариев: страницы, действия, вьюпорты, темы, фикстуры). Снимки делаются в headless Chrome через DevTools Protocol без установки зависимостей.

## Что такое scenarios.json и shots.mjs

- `scripts/ui/scenarios.json` — описание сценариев: `setup` (куки, localStorage, маски, фикстуры по умолчанию) и массив `scenarios`. Каждый сценарий: `name`, `path`, `theme` (`light`/`dark`), `viewports`, `waitFor`, `actions` (клик по тексту/роли, ввод, eval, ожидание), `firebaseClaims`, `intercept`, `localFixtures`, `fullPage`, `note`.
- `scripts/ui/shots.mjs` — CLI: `capture` делает снимки сценария × вьюпорт в PNG, `diff` сравнивает две метки пиксель-за-пикселем и рисует картинку разницы, `list` печатает сценарии.

## Как добавить новый сценарий

1. Откройте `scripts/ui/scenarios.json` (файл не правится кодом движка — правят только данные).
2. Добавьте объект в массив `scenarios`:

```json
{
  "name": "dev.nowy",
  "path": "/dev?section=nowy",
  "waitFor": "main",
  "theme": "light",
  "viewports": ["desktop", "v900", "v760", "v600", "v560", "mobile"],
  "firebaseClaims": { "player": true, "keyName": "shots-dev" },
  "note": "новый раздел центра ворка"
}
```

3. Проверьте JSON: `node --check scripts/ui/scenarios.json` не применим к JSON — используйте `node -e "JSON.parse(require('fs').readFileSync('scripts/ui/scenarios.json','utf8'))"` или `jsonlint`.
4. Проверьте, что сценарий появился в списке: `node scripts/ui/shots.mjs list`.

Селекторы в `actions` используйте `role`/`aria-label`/текст, **не CSS-классы** — классы css-modules собираются с хешами и меняются при каждой сборке (см. правило в AGENTS.md: «Селекторы в actions — role/aria-label/text, не классы»).

## Как сделать снимки до/после и diff

```bash
# 0. Запустить dev-сервер (из корня композиции tfc-plans)
npm run dev -- --port 5176 --strictPort

# 1. Снимки «до»
node scripts/ui/shots.mjs capture before --url http://localhost:5176

# 2. Внести изменения в стили, перезагрузить dev-сервер

# 3. Снимки «после»
node scripts/ui/shots.mjs capture after --url http://localhost:5176

# 4. Сравнить
node scripts/ui/shots.mjs diff before after [--threshold 0.1] [--tolerance 24]
```

- `--threshold 0.1` — порог доли отличающихся пикселей в процентах; превышение = отличие.
- Картинки разницы складываются в `DIFF/diff-before-after/<файл>.png`: исходник бледно-серый, изменения красным.
- Метки (`before`, `after`) — произвольные папки под `DIFF` (по умолчанию `$TMPDIR/tfc-shots/<ветка>`); можно `--out DIR`.

## Как убедиться, что нет production записей

Все сценарии центра ворка (`dev.*`) используют `firebaseClaims: { "player": true, "keyName": "shots-dev" }` — вход игрока без реального ключа `tfc_...` и без монкипатча `accessStore`. API/Firestore подменяются через `interact`/`localFixtures` (CDP Fetch, правила в `scenarios.json` и `setup`).

Проверка перед съёмкой:

1. В `scripts/ui/scenarios.json` нет живых production URL в `intercept`/`localFixtures` — только локальные JSON-фикстуры.
2. В dev-сценариях нет патча `accessStore` — только `firebaseClaims`.
3. При запуске `capture` скрипт пишет `✓ <сценарий>.<viewport>` для каждого снимка; ошибки — `✗`.
4. После съёмки сверьте список файлов: `ls DIFF/before DIFF/after` — все сценарии из `list` должны присутствовать в обеих метках.

## Полезные команды

```bash
node scripts/ui/shots.mjs list                                          # все сценарии
node scripts/ui/shots.mjs capture before --url http://localhost:5176    # снимки до
node scripts/ui/shots.mjs capture after --url http://localhost:5176     # снимки после
node scripts/ui/shots.mjs diff before after                             # сравнить
node scripts/ui/shots.mjs capture before --url http://localhost:5176 --only dev.overview,dev.catalog  # только некоторые
ls DIFF/before DIFF/after DIFF/diff-before-after                        # проверить файлы
```
