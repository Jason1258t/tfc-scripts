#!/usr/bin/env node
/** Установка локальных git hooks и проверка снимка, который коммитят/отправляют. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

export function installHooks(root = ROOT) {
  const exec = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  // npm ci в архиве без .git тоже поддерживается.
  if (!fs.existsSync(path.join(root, '.git'))) return;
  const current = exec('config', '--default', '', '--get', 'core.hooksPath');
  const common = exec('rev-parse', '--path-format=absolute', '--git-common-dir');
  const hooks = path.join(path.dirname(common), '.githooks');
  if (!fs.existsSync(hooks)) return; // Первая установка из ворктри: main ещё не содержит hooks.
  if (current && current !== '.githooks' && path.resolve(root, current) !== hooks) {
    throw new Error(`Уже установлен core.hooksPath=${current}; подключите проверки проекта в эти hooks.`);
  }
  exec('config', '--local', 'core.hooksPath', hooks);
}

function cleanSnapshot(commit) {
  const status = git('status', '--porcelain', '--untracked-files=normal');
  if (commit ? git('diff', '--name-only').length : status.length) {
    throw new Error(
      commit
        ? 'Есть незастейдженные изменения: добавьте их или уберите перед проверкой коммита (проверяется снимок индекса).'
        : 'Перед push рабочая копия должна быть чистой: проверяется именно отправляемый HEAD.',
    );
  }
  if (commit && git('ls-files', '--others', '--exclude-standard')) {
    throw new Error('Есть неотслеживаемые файлы: добавьте их или уберите перед коммитом.');
  }
}

function check(base, gate) {
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./quality-check.mjs', import.meta.url)), '--base', base, '--gate', gate],
    {
      cwd: ROOT,
      stdio: 'inherit',
    },
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2];
    if (mode === 'install') installHooks();
    else if (mode === 'pre-commit') {
      cleanSnapshot(true);
      check('HEAD', 'commit');
    } else if (mode === 'pre-push') {
      cleanSnapshot(false);
      const head = git('rev-parse', 'HEAD');
      for (const line of fs.readFileSync(0, 'utf8').trim().split('\n').filter(Boolean)) {
        const [ref, sha, remoteRef, remoteSha] = line.split(/\s+/);
        if (/^0+$/.test(sha) || !remoteRef.startsWith('refs/heads/')) continue;
        if (sha !== head) throw new Error(`Для проверки ${ref} переключитесь на её HEAD и повторите push.`);
        const base = /^0+$/.test(remoteSha) ? git('merge-base', 'HEAD', 'origin/main') : remoteSha;
        // Проверка всех указателей подмодулей — общий шаг quality-check, без отдельной логики для tools/.
        check(base, 'push');
      }
    } else throw new Error('Ожидалось install, pre-commit или pre-push');
  } catch (error) {
    console.error(`Git остановлен: ${error.message}`);
    process.exitCode = 1;
  }
}
