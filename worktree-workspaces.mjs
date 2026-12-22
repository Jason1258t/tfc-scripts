import fs from 'node:fs';
import path from 'node:path';

/**
 * Workspace-ссылки @tfc/* в ворктри — только на явно объявленные исходные пакеты этой ветки.
 * Выпуски в dependencies принадлежат npm; никогда не заменяем их каталогами шимов.
 */
export function linkWorkspaces(wt) {
  const manifestPath = path.join(wt, 'package.json');
  if (!fs.existsSync(manifestPath)) return '';
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const workspaces = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
  const pkgs = { scripts: 'scripts', 'pack-server': 'server/pack-server' };
  const planned = [];
  for (const [name, rel] of Object.entries(pkgs)) {
    if (!workspaces.includes(rel) && !workspaces.includes(path.posix.dirname(rel) + '/*')) continue;
    const spec = manifest.dependencies?.[`@tfc/${name}`] ?? manifest.devDependencies?.[`@tfc/${name}`];
    if (typeof spec === 'string' && /^(?:https?:|file:|git)/.test(spec))
      throw new Error(`@tfc/${name}: одновременно объявлен workspace и закреплённый выпуск`);
    const target = path.join(fs.realpathSync(wt), rel);
    const packageFile = path.join(target, 'package.json');
    if (!fs.existsSync(packageFile) || fs.realpathSync(target) !== target)
      throw new Error(`Workspace ${rel} не подготовлен в данном ворктри`);
    const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    if (pkg.name !== `@tfc/${name}`) throw new Error(`Workspace ${rel}: ожидался @tfc/${name}`);
    planned.push({ name, target });
  }
  if (!planned.length) return '';
  const dir = path.join(fs.realpathSync(wt), 'node_modules', '@tfc');
  for (const candidate of [path.join(wt, 'node_modules'), dir]) {
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory()))
      throw new Error('node_modules/@tfc должен находиться внутри ворктри, а не в общей копии');
  }
  fs.mkdirSync(dir, { recursive: true });
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(wt), 'node_modules', '@tfc'))
    throw new Error('node_modules/@tfc должен находиться внутри ворктри, а не в общей копии');
  for (const { name, target } of planned) {
    const link = path.join(dir, name);
    const exists = fs.lstatSync(link, { throwIfNoEntry: false });
    if (exists && (!exists.isSymbolicLink() || fs.realpathSync(link) !== target))
      throw new Error(`@tfc/${name} уже установлен иначе; сохраните его и выполните npm ci в данном ворктри`);
  }
  const made = [];
  for (const { name, target } of planned) {
    const link = path.join(dir, name);
    if (!fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(path.relative(dir, target), link, 'dir');
    made.push(name);
  }
  return `workspace-ссылки ворктри: @tfc/${made.join(', @tfc/')}`;
}
