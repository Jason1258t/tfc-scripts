#!/usr/bin/env node
/**
 * @tfc/scripts guard: пакет не должен вызывать `npm ci` / `npm install` из
 * `scripts.install` (npm lifecycle) — это повторный вход в npm ci, который
 * раздувает память.
 *
 * Статическая проверка: только читает package.json, не запускает npm и не
 * рекурсирует. Выход 0 — порядок, выход 1 — найден прямой повторный вызов.
 *
 * См. c53c4ea (ветка #902): «удалён рекурсивный scripts.install (npm lifecycle)».
 */
import { readFileSync } from 'node:fs';

const MANIFEST = 'package.json';
const NPM_CI_OR_INSTALL = /npm\s+(-i(nstall)?|ci)\b/;

function installScript(pkg) {
  const scripts = pkg && typeof pkg === 'object' && pkg.scripts;
  if (!scripts || typeof scripts !== 'object') return undefined;
  const install = scripts.install;
  return typeof install === 'string' ? install : undefined;
}

function main() {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  } catch (e) {
    console.error(`[guard-install] не удалось прочитать ${MANIFEST}: ${e.message}`);
    return 1;
  }
  const install = installScript(pkg);
  if (install && NPM_CI_OR_INSTALL.test(install)) {
    console.error(`[guard-install] scripts.install вызывает npm ci/install: ${install}`);
    console.error('[guard-install] это вызывает рекурсивный повторный вход npm ci и раздувает память.');
    console.error('[guard-install] удалите скрипт install из package.json (см. c53c4ea, ветка #902).');
    return 1;
  }
  console.log('[guard-install] OK: install-жизненный цикл не вызывает npm ci/install.');
  return 0;
}

process.exitCode = main();
