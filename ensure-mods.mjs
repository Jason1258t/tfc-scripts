// Перед dev/build: данные модов в public/ (items.json, recipes.json, icons/…). Jar не нужны: данные собирает сервер
// сборки, отсюда они только берутся.
//   1. В git worktree недостающие файлы public/ копируются из основной копии (быстро, без сети).
//   2. Есть TFC_PACK_URL и TFC_PACK_TOKEN (окружение, .env.local или вход в программу tfc) — данные модов и KubeJS текущего снимка с сервера сборки
//      (одинаковые файлы не качаются). Таймаут на всю загрузку — TFC_PACK_TIMEOUT_MS (60 с): сервер не ответил или
//      ответил ошибкой — остаются прежние данные, с предупреждением, дев-сервер стартует дальше.
// TFC_KEEP_MODS=1 — без сервера сборки: взять готовые данные (в worktree — свежие из основной копии); так же сохраняется
// свой разбор npm run kubejs — без этого dev заменит его разбором снимка.
// TFC_SITE_ONLY=1 (npm run deploy:site) — данные сборки не нужны вовсе: их на хостинге ставит сервер сборки.
// Собрать данные модов руками из jar — npm run mods (jar — npm run pack:fetch).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mainCheckoutRoot } from './pack-cache.mjs';
import { fetchData, packServer } from './pack-fetch.mjs';
import { DATA_ROOTS, MODS_OUTPUTS as MODS_LIST } from './data-roots.mjs';
import { defaultRoot } from './repo-root.mjs';

const ROOT = defaultRoot(import.meta.url, {
  envKeys: ['TFC_PACK_ROOT', 'TFC_SITE_ROOT'],
});
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const keepMods = !!process.env.TFC_KEEP_MODS;
const siteOnly = !!process.env.TFC_SITE_ONLY;
/** Что в public/ собирает npm run mods; остальное неотслеживаемое (kubejs, аддоны, ресурспаки) — из других мест */
const MODS_OUTPUTS = new Set(MODS_LIST);

/**
 * В git worktree файлов public/, которых нет в git, нет вовсе: без них деплой убрал бы с сайта аддоны, ресурспаки
 * и разбор KubeJS. Недостающее берём из основной копии; данные модов с TFC_KEEP_MODS — всегда (тогда свежие).
 */
const mainRoot = mainCheckoutRoot();
if (mainRoot) {
  const mainPublic = path.join(mainRoot, 'public');
  const entries = execFileSync(
    'git',
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', 'public'],
    {
      cwd: mainRoot,
      encoding: 'utf8',
    },
  )
    .split('\n')
    .filter(Boolean)
    .map((e) => e.replace(/^public\//, '').replace(/\/$/, ''));
  const copied = [];
  for (const name of entries) {
    const dst = path.join(PUBLIC, name);
    if (siteOnly && DATA_ROOTS.includes(name)) continue;
    if (fs.existsSync(dst) && !(keepMods && MODS_OUTPUTS.has(name))) continue;
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(path.join(mainPublic, name), dst, { recursive: true });
    copied.push(name);
  }
  // Настройки Firebase: без них сайт собирается в запасном режиме на localStorage, без общей базы
  const env = path.join(ROOT, '.env.local');
  if (!fs.existsSync(env) && fs.existsSync(path.join(mainRoot, '.env.local'))) {
    fs.copyFileSync(path.join(mainRoot, '.env.local'), env);
    copied.push('../.env.local');
  }
  if (copied.length) console.log(`[items] из основной копии (${mainPublic}): ${copied.join(', ')}`);
}
if (siteOnly) {
  console.log(
    '[items] TFC_SITE_ONLY: данные сборки не собираю и не проверяю — на сайте остаются выложенные сервером сборки',
  );
  process.exit(0);
}

// Сервер сборки: данные модов текущего снимка
const PACK_TIMEOUT_MS = Number(process.env.TFC_PACK_TIMEOUT_MS) || 60_000;
const packSrv = keepMods ? null : packServer();
if (packSrv) {
  // Жёсткий таймаут на всю загрузку: fetch без сигнала не прерывается, и в worktree дев-сервер висел минутами,
  // если сервер сборки недоступен или сеть медленная. Данные при отмене не трогаются (pack-fetch пишет их
  // в промежуточную папку и переносит на место только после удачной загрузки).
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, PACK_TIMEOUT_MS);
  try {
    await fetchData({ outDir: PUBLIC, srv: packSrv, signal: ac.signal });
  } catch (e) {
    const why = timedOut
      ? `нет ответа дольше ${PACK_TIMEOUT_MS / 1000} с (TFC_PACK_TIMEOUT_MS)`
      : (e.cause?.message ?? e.message);
    console.warn(
      `[items] сервер сборки ${packSrv.url}: ${why} — беру прежние данные модов, что уже лежат в public/. ` +
        'Полная загрузка без таймаута: npm run pack:fetch -- --data; совсем без сети: TFC_KEEP_MODS=1.',
    );
  } finally {
    clearTimeout(timer);
  }
} else if (!keepMods)
  console.log(
    '[items] нет адреса сервера сборки (TFC_PACK_URL / TFC_PACK_TOKEN или вход в tfc) — данные модов не обновляю',
  );

const missing = [
  ['items.json', 'библиотека предметов'],
  ['recipes.json', 'каталог рецептов'],
  ['reference.json', 'справочник'],
  ['pack-manifest.json', 'снимок сборки'],
  ['geo.json', 'география'],
  ['tags.json', 'теги'],
  ['botany.json', 'ботаника'],
  ['meals.json', 'сборные блюда'],
  ['power.json', 'данные по электричеству'],
  ['multiblocks.json', 'мультиблоки'],
].filter(([f]) => !fs.existsSync(path.join(PUBLIC, f)));
if (missing.length) {
  console.error(
    `[items] нет данных модов (${missing.map((m) => m[1]).join(', ')}). Возьмите их с сервера сборки: ` +
      'вход в программу tfc или TFC_PACK_URL и TFC_PACK_TOKEN (ключ игрока подходит) в .env.local, затем снова npm run dev. ' +
      'Или соберите из jar: npm run pack:fetch && npm run mods.',
  );
  process.exit(1);
}

// Скрипты KubeJS импортированы (instance/kubejs), а разбора нет — пересобрать public/kubejs.json
const kubejsJson = path.join(PUBLIC, 'kubejs.json');
const kubejsData = path.join(PUBLIC, 'kubejs-data.json');
if (fs.existsSync(path.join(ROOT, 'instance/kubejs')) && !(fs.existsSync(kubejsJson) && fs.existsSync(kubejsData))) {
  console.log('[kubejs] разбор скриптов не найден — собираю…');
  execFileSync(process.execPath, [path.join(PACKAGE_ROOT, 'kubejs.mjs')], {
    stdio: 'inherit',
  });
}
