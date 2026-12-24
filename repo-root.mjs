/**
 * Корень проекта для утилит `@tfc/scripts` без скрытого родительского каталога.
 *
 * - самостоятельный клон/выпуск `@tfc/scripts`: корень — каталог пакета;
 * - композиция `tfc-plans` (пока scripts/ — подмодуль): корень — родитель пакета с workspaces;
 * - установленная зависимость в `node_modules`: корень проекта — git-корень текущего cwd;
 *   если его нет — каталог пакета. Явные переменные окружения всегда важнее.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** Каталог пакета `@tfc/scripts` (вверх от модуля до его package.json). */
export function packageRoot(metaUrl = import.meta.url) {
  const start = path.dirname(fileURLToPath(metaUrl));
  let dir = start;
  while (true) {
    if (readJson(path.join(dir, 'package.json'))?.name === '@tfc/scripts') return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/** Родительский корень композиции, если пакет лежит в её workspaces (`scripts/`); иначе null. */
export function compositionRoot(root = packageRoot()) {
  const parent = path.dirname(root);
  const manifest = readJson(path.join(parent, 'package.json'));
  return path.basename(root) === 'scripts' && Array.isArray(manifest?.workspaces) && manifest.workspaces.includes('scripts') ? parent : null;
}

/** Ближайший git-корень от каталога вверх (без запуска git). */
export function gitRoot(dir = process.cwd()) {
  let cur = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Корень по умолчанию. envKeys — переменные окружения, которые переопределяют корень
 * (например TFC_PACK_ROOT); пустое значение игнорируется.
 */
export function defaultRoot(metaUrl = import.meta.url, { env = process.env, envKeys = [], cwd = process.cwd() } = {}) {
  for (const key of envKeys) {
    const value = env[key]?.trim();
    if (value) return path.resolve(value);
  }
  const pkg = packageRoot(metaUrl);
  const composed = compositionRoot(pkg);
  if (composed) return composed;
  if (pkg.split(path.sep).includes('node_modules')) return gitRoot(cwd) ?? path.resolve(cwd);
  return pkg;
}
