/** Подмодули композиции: безопасные пути и изменения исходников внутри зафиксированных gitlink. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const git = (root, args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 ** 2,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** Конфигурация непосредственных подмодулей .gitmodules; отсутствие файла означает пустой список. */
export function readSubmodules(root) {
  const file = path.join(root, '.gitmodules');
  if (!fs.existsSync(file)) return [];
  let output;
  try {
    output = git(root, ['config', '--file', file, '--null', '--get-regexp', '^submodule\\..*\\.(path|url|branch)$']);
  } catch (error) {
    if (error.status === 1) return [];
    throw new Error(`Не удалось прочитать ${file}: ${error.stderr?.toString().trim() || error.message}`);
  }
  const sections = new Map();
  for (const entry of output.split('\0').filter(Boolean)) {
    const split = entry.indexOf('\n');
    const key = entry.slice(0, split);
    const value = entry.slice(split + 1);
    const [, name, field] = /^submodule\.(.+)\.(path|url|branch)$/.exec(key) ?? [];
    if (!name || split < 0) throw new Error(`Некорректная запись .gitmodules: ${key}`);
    const sub = sections.get(name) ?? { name, path: '', url: '', branch: 'main' };
    if (field === 'path' && sub.path) throw new Error(`Повторный путь подмодуля ${name}`);
    sub[field] = value;
    sections.set(name, sub);
  }
  const seen = new Set();
  for (const sub of sections.values()) {
    const parts = sub.path.split('/');
    if (
      !sub.path ||
      path.isAbsolute(sub.path) ||
      /^[A-Za-z]:/.test(sub.path) ||
      sub.path.includes('\\') ||
      /[\0\r\n]/.test(sub.path) ||
      parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
    )
      throw new Error(`Небезопасный путь подмодуля ${sub.name}: ${sub.path}`);
    if (!sub.url) throw new Error(`У подмодуля ${sub.name} не задан url`);
    if (seen.has(sub.path)) throw new Error(`Повторный путь подмодуля: ${sub.path}`);
    seen.add(sub.path);
  }
  return [...sections.values()];
}

/**
 * Изменённые и неотслеживаемые пути композиции относительно base, включая содержимое подмодулей.
 * Старый tree вместо gitlink означает первый вынос: проверяются все файлы нового подмодуля.
 */
export function changedFilesWithSubmodules(root, base) {
  const commit = git(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim();
  const changed = new Set();
  const collect = (directory, before, prefix = '') => {
    const paths = before
      ? git(directory, ['diff', '--name-only', '-z', before, '--'])
      : git(directory, ['ls-files', '--cached', '-z']);
    for (const rel of [paths, git(directory, ['ls-files', '--others', '--exclude-standard', '-z'])]
      .join('\0')
      .split('\0')
      .filter(Boolean))
      changed.add(`${prefix}${rel}`);
    for (const sub of readSubmodules(directory)) {
      const location = path.join(directory, sub.path);
      if (!fs.existsSync(path.join(location, '.git')))
        throw new Error(`Подмодуль ${prefix}${sub.path} не инициализирован: git submodule update --init --recursive`);
      const entry = before ? git(directory, ['ls-tree', '-z', before, '--', sub.path]) : '';
      const old = /^160000 commit ([a-f0-9]+)\t/.exec(entry)?.[1] ?? null;
      if (old) {
        try {
          git(location, ['cat-file', '-e', `${old}^{commit}`]);
        } catch {
          throw new Error(
            `Нет исходного коммита ${old} подмодуля ${prefix}${sub.path}; ` +
              `подтяните историю: git -C ${prefix}${sub.path} fetch origin ${old}`,
          );
        }
      }
      collect(location, old, `${prefix}${sub.path}/`);
    }
  };
  collect(path.resolve(root), commit);
  return [...changed].sort();
}
