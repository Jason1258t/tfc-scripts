#!/usr/bin/env node
/** Установка локальных git hooks и проверка снимка, который коммитят/отправляют. */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

/** SHA коммита сабмодуля tools, на который указывает gitlink в данном коммите. */
function toolsSubSha(commit) {
  const m = /^160000 commit ([0-9a-f]+) 0\ttools$/.exec(git('ls-tree', commit, '--', 'tools'));
  return m ? m[1] : null;
}

/** git-вызов, который может не удаться: возвращает статус и вывод, не кидая ошибку. */
function gitTry(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, status: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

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
        // Указатель tools: новый коммит сабмодуля должен быть в origin/main tfc-addons.
        const toolsChanged = git('diff', '--name-only', base, head, '--', 'tools');
        if (toolsChanged) {
          const subSha = toolsSubSha(head);
          if (!subSha) throw new Error('Не удалось прочитать указатель tools в отправляемом коммите.');
          const toolsDir = path.join(ROOT, 'tools');
          try {
            execFileSync('git', ['-C', toolsDir, 'fetch', '--quiet', 'origin'], {
              encoding: 'utf8',
              stdio: 'pipe',
            });
          } catch (error) {
            throw new Error(
              `Не удалось получить обновления сабмодуля tools: ${error.message}. Запушьте аддоны первыми.`,
            );
          }
          const isAncestor = gitTry(toolsDir, 'merge-base', '--is-ancestor', subSha, 'origin/main');
          if (!isAncestor.ok) {
            throw new Error(
              `Указатель tools ведет на коммит сабмодуля ${subSha.slice(0, 7)}, которого нет в origin/main tfc-addons. ` +
                'Сначала запушьте аддоны (tools/), а затем повторите push.',
            );
          }
        }
        check(base, 'push');
      }
    } else throw new Error('Ожидалось install, pre-commit или pre-push');
  } catch (error) {
    console.error(`Git остановлен: ${error.message}`);
    process.exitCode = 1;
  }
}
