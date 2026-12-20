import os from 'node:os';
import path from 'node:path';

const paths = {
  stand: ['TFC_ADDON_STAND_CACHE', 'addon-stand'],
  hooks: ['TFC_GIT_HOOKS_SMOKE_CACHE', 'git-hooks-smoke'],
  workerExport: ['TFC_OCW_EXPORT_CACHE', 'ocw-exports'],
  schematics: ['TFC_SCHEMATIC_CACHE', 'schematics'],
};

/** Путь к кэшу выбранной операции. Чтение настроек не создаёт каталогов. */
export function cacheDirectory(kind, env = process.env, home = os.homedir()) {
  if (!Object.hasOwn(paths, kind)) throw new TypeError('Неизвестный тип кэша TFC');
  const [key, leaf] = paths[kind];
  const override = env[key];
  return typeof override === 'string' && override.trim()
    ? path.resolve(override)
    : path.join(home, '.cache', 'tfc-plans', leaf);
}
