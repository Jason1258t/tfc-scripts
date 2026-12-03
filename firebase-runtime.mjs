/**
 * Firebase CLI под Node. Пакет buffer-equal-constant-time (в дереве firebase-tools: jwa → jsonwebtoken) при загрузке
 * читает buffer.SlowBuffer, а в Node 26 его удалили — CLI падает с TypeError до вывода (dev #452). Поэтому:
 *   - в процесс CLI и в свой процесс возвращаем удалённый псевдоним (scripts/firebase-node26.cjs): SlowBuffer — это
 *     тот же Buffer, и пакету нужен только Buffer.prototype.equal;
 *   - если CLI всё равно не стартует (другая несовместимость), ищем совместимый Node (20–25) сами — TFC_FIREBASE_NODE,
 *     PATH, fnm, nvm, Homebrew, /usr/local — и запускаем CLI под ним;
 *   - если и такого Node нет — внятная ошибка.
 * Авторизация от Node не зависит: firebase login хранит учётные данные в ~/.config/configstore/firebase-tools.json,
 * поэтому смена runtime не требует нового входа.
 *
 * Пользовательские скрипты: scripts/firebase.mjs (обёртка CLI), scripts/firestore-rest.mjs (модуль авторизации
 * firebase-tools грузится в этом процессе — там нужен ensureFirebaseRuntime()).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** firebase-tools требует Node >= 20; Node 26 удалил buffer.SlowBuffer */
const NODE_MIN_MAJOR = 20;
const NODE_MAX_MAJOR = 25;
/** Преload, возвращающий buffer.SlowBuffer (в Node < 26 ничего не меняет) */
const SHIM = path.join(HERE, 'firebase-node26.cjs');

export function nodeMajor(version = process.versions.node) {
  return Number.parseInt(String(version).replace(/^v/, ''), 10);
}

/**
 * Каталог установленного firebase-tools. `npm root -g` бывает чужим (в Kimi Work — несуществующий префикс), поэтому
 * по порядку: TFC_FIREBASE_TOOLS (каталог пакета), реальный `firebase` из PATH, `npm root -g`, обычные префиксы.
 */
export function firebaseToolsDir() {
  const ok = (dir) => dir && fs.existsSync(path.join(dir, 'lib/auth.js'));
  const tried = [];
  const check = (dir) => {
    if (!dir) return null;
    tried.push(dir);
    return ok(dir) ? dir : null;
  };
  if (process.env.TFC_FIREBASE_TOOLS) {
    if (check(process.env.TFC_FIREBASE_TOOLS)) return process.env.TFC_FIREBASE_TOOLS;
    throw new Error(`TFC_FIREBASE_TOOLS=${process.env.TFC_FIREBASE_TOOLS}: нет lib/auth.js`);
  }
  const win = process.platform === 'win32';
  for (const bin of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const name of win ? ['firebase.cmd', 'firebase'] : ['firebase']) {
      const file = path.join(bin, name);
      if (!bin || !fs.existsSync(file)) continue;
      // Симлинк (Homebrew, fnm, npm на Unix) ведёт внутрь пакета: …/firebase-tools/lib/bin/firebase.js
      let dir = path.dirname(fs.realpathSync(file));
      for (let i = 0; i < 4 && dir !== path.dirname(dir); i++, dir = path.dirname(dir))
        if (path.basename(dir) === 'firebase-tools' && check(dir)) return dir;
      // Шим (Windows firebase.cmd) лежит в префиксе npm рядом с node_modules
      const prefix = path.dirname(file);
      for (const d of [path.join(prefix, 'node_modules'), path.join(prefix, '../lib/node_modules')])
        if (check(path.join(d, 'firebase-tools'))) return path.join(d, 'firebase-tools');
    }
  }
  try {
    // На Windows npm — это npm.cmd: без shell execFile его не находит
    const root = execFileSync('npm', ['root', '-g'], {
      encoding: 'utf8',
      shell: win,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (check(path.join(root.trim(), 'firebase-tools'))) return path.join(root.trim(), 'firebase-tools');
  } catch {
    // npm нет в PATH — смотрим обычные места ниже
  }
  for (const d of ['/opt/homebrew/lib/node_modules', '/usr/local/lib/node_modules', '/usr/lib/node_modules'])
    if (check(path.join(d, 'firebase-tools'))) return path.join(d, 'firebase-tools');
  throw new Error(
    `Не найден firebase-tools (искал: ${tried.join(', ') || 'нигде'}). Установи firebase CLI или задай TFC_FIREBASE_TOOLS`,
  );
}

/** Точка входа CLI: …/firebase-tools/lib/bin/firebase.js */
export function firebaseCliEntry() {
  const file = path.join(firebaseToolsDir(), 'lib', 'bin', 'firebase.js');
  if (!fs.existsSync(file)) throw new Error(`firebase-tools: нет ${file}`);
  return file;
}

/** Вернуть удалённый в Node 26 псевдоним buffer.SlowBuffer — в этом процессе */
export function ensureSlowBuffer() {
  const buffer = require('buffer');
  if (!buffer.SlowBuffer) buffer.SlowBuffer = buffer.Buffer;
  return buffer.SlowBuffer;
}

/** Окружение для процесса CLI: preload возвращает buffer.SlowBuffer (в Node < 26 ничего не меняет) */
function withShim(env) {
  const opts = env.NODE_OPTIONS
    ? `${env.NODE_OPTIONS} --require ${JSON.stringify(SHIM)}`
    : `--require ${JSON.stringify(SHIM)}`;
  return { ...env, NODE_OPTIONS: opts };
}

/** Стартует ли CLI под этим Node — настоящий запуск, а не номер мажора */
function cliStarts(nodeBin, entry, env = process.env) {
  const r = spawnSync(nodeBin, [entry, '--version'], { encoding: 'utf8', timeout: 60_000, env: withShim(env) });
  return r.status === 0;
}

/** Каталоги с версиями (fnm, nvm) */
function versionDirs(base) {
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(base, e.name));
  } catch {
    return [];
  }
}

/**
 * Node, под которым firebase-tools заведомо работает (20–25), в порядке предпочтения (24 — версия репозитория).
 * Ищем сами, чтобы не искать руками при каждой выкладке: TFC_FIREBASE_NODE, PATH, fnm, nvm, Homebrew, /usr/local.
 */
export function candidateNodes() {
  const found = new Map();
  const add = (bin) => {
    if (!bin || found.has(bin)) return;
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 });
    if (r.status !== 0) return;
    const major = nodeMajor(r.stdout.trim());
    if (major < NODE_MIN_MAJOR || major > NODE_MAX_MAJOR) return;
    found.set(bin, major);
  };
  if (process.env.TFC_FIREBASE_NODE) add(process.env.TFC_FIREBASE_NODE);
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir) add(path.join(dir, 'node'));
  const home = os.homedir();
  for (const base of [path.join(home, '.local/share/fnm/node-versions'), path.join(home, '.fnm/node-versions')]) {
    for (const dir of versionDirs(base)) add(path.join(dir, 'installation', 'bin', 'node'));
    add(path.join(base, '..', 'aliases', 'default', 'bin', 'node'));
  }
  for (const dir of versionDirs(path.join(home, '.nvm/versions/node'))) add(path.join(dir, 'bin', 'node'));
  for (const bin of [
    '/opt/homebrew/opt/node@24/bin/node',
    '/opt/homebrew/opt/node@23/bin/node',
    '/opt/homebrew/opt/node/bin/node',
    '/usr/local/opt/node@24/bin/node',
    '/usr/local/opt/node@23/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ])
    add(bin);
  return [...found.entries()]
    .map(([bin, major]) => ({ bin, major }))
    .sort((a, b) => b.major - a.major || a.bin.localeCompare(b.bin));
}

/** Рантаймы для CLI: текущий Node (с шимом), затем совместимые Node, найденные сами */
export function cliRuntimes() {
  const entry = firebaseCliEntry();
  const list = [];
  const current = { bin: process.execPath, major: nodeMajor(), entry };
  if (cliStarts(current.bin, entry)) list.push(current);
  for (const cand of candidateNodes()) {
    if (list.some((x) => x.bin === cand.bin)) continue;
    if (cliStarts(cand.bin, entry)) list.push({ ...cand, entry });
  }
  if (!list.length)
    throw new Error(
      `Firebase CLI не запускается под Node ${process.version} и совместимый Node (${NODE_MIN_MAJOR}–${NODE_MAX_MAJOR}) ` +
        'не найден. Поставьте Node 24 (например, fnm install 24) или задайте TFC_FIREBASE_NODE=/путь/к/node.',
    );
  return list;
}

/** Падение из-за удалённого buffer.SlowBuffer — можно пробовать другой Node */
function isSlowBufferCrash(text) {
  return /SlowBuffer|buffer-equal-constant-time/.test(text) || /reading 'prototype'/.test(text);
}

/** Запуск CLI: stderr видно сразу и остаётся в хвосте — по нему узнаём падение SlowBuffer */
function spawnCli(runtime, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(runtime.bin, [runtime.entry, ...args], {
      cwd,
      env: withShim(env),
      stdio: ['inherit', 'inherit', 'pipe'],
    });
    let tail = '';
    child.stderr.on('data', (chunk) => {
      tail = (tail + chunk).slice(-8192);
      process.stderr.write(chunk);
    });
    child.on('error', (e) => {
      tail += String(e.message ?? e);
      resolve({ code: 1, tail });
    });
    child.on('close', (code) => resolve({ code: code ?? 1, tail }));
  });
}

/**
 * Запустить Firebase CLI под подходящим Node. Если CLI падает из-за удалённого buffer.SlowBuffer — пробуем другой
 * Node (совместимый ищется сам). Возвращает код возврата CLI.
 */
export async function runFirebase(args, { cwd = process.cwd(), env = process.env } = {}) {
  const runtimes = cliRuntimes();
  let last = null;
  for (const runtime of runtimes) {
    if (runtime.bin !== process.execPath)
      console.error(
        `[firebase] CLI не идёт под Node ${process.version} — запускаю под Node ${runtime.major} (${runtime.bin})`,
      );
    const { code, tail } = await spawnCli(runtime, args, { cwd, env });
    last = { runtime, code };
    if (code === 0) return 0;
    if (!isSlowBufferCrash(tail)) return code; // прочие ошибки — как есть
    console.error(`[firebase] под Node ${runtime.major} CLI упал на buffer.SlowBuffer — пробую другой Node`);
  }
  return last.code;
}

/**
 * Для скриптов, которые берут токен от `firebase login`: модуль авторизации firebase-tools грузится в этом процессе.
 * Под Node 26 его чинит шим; если CLI всё равно не стартует — перезапуск скрипта под совместимым Node.
 */
export function ensureFirebaseRuntime() {
  ensureSlowBuffer();
  const entry = firebaseCliEntry();
  if (cliStarts(process.execPath, entry)) return;
  const alt = candidateNodes().find((c) => cliStarts(c.bin, entry));
  if (!alt)
    throw new Error(
      `Firebase CLI не запускается под Node ${process.version}, и совместимый Node (${NODE_MIN_MAJOR}–${NODE_MAX_MAJOR}) ` +
        'не найден. Поставьте Node 24 (например, fnm install 24) или задайте TFC_FIREBASE_NODE=/путь/к/node.',
    );
  if (process.env.TFC_FIREBASE_RUNTIME === '1')
    throw new Error(
      `Firebase CLI не запускается даже под Node ${alt.major} (${alt.bin}). Обновите firebase-tools или укажите другой ` +
        'Node в TFC_FIREBASE_NODE.',
    );
  const r = spawnSync(alt.bin, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, TFC_FIREBASE_RUNTIME: '1' },
  });
  process.exit(r.status ?? 1);
}
