import fs from 'node:fs';
import path from 'node:path';

/**
 * Workspace-ссылки @tfc/* в ворктри — на код ветки, а не основной копии: иначе скрипты ворктри берут
 * локальный пакет из основной копии и молча проверяют не тот код. @tfc/core — внешний пакет
 * (архив релиза tfc-core, dev #895), его npm ставит сам.
 */
export function linkWorkspaces(wt) {
  const pkgs = { scripts: 'scripts', cli: 'cli', 'pack-server': 'server/pack-server' };
  const dir = path.join(wt, 'node_modules', '@tfc');
  const made = [];
  fs.mkdirSync(dir, { recursive: true });
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(wt), 'node_modules', '@tfc'))
    throw new Error('node_modules/@tfc должен находиться внутри ворктри, а не в общей копии');
  for (const [name, rel] of Object.entries(pkgs)) {
    const target = path.join(wt, rel);
    if (!fs.existsSync(target)) continue;
    const link = path.join(dir, name);
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(path.relative(dir, target), link, 'dir');
    made.push(name);
  }
  return made.length ? `workspace-ссылки ворктри: @tfc/${made.join(', @tfc/')}` : '';
}
