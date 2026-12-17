#!/usr/bin/env node
// Стабильная команда сайта: официальный bin пакета с прежним соглашением CSS Modules.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let dir = path.dirname(fileURLToPath(import.meta.resolve('css-module-audit')));
while (true) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (pkg?.name === 'css-module-audit') {
    const result = spawnSync(
      process.execPath,
      [
        path.resolve(dir, pkg.bin['css-module-audit']),
        '--locals-convention',
        'camelCaseOnly',
        ...process.argv.slice(2),
      ],
      { stdio: 'inherit' },
    );
    if (result.error) throw result.error;
    if (result.signal) process.kill(process.pid, result.signal);
    process.exit(result.status ?? 1);
  }
  const parent = path.dirname(dir);
  if (parent === dir) throw new Error('Не найдена команда css-module-audit в установленном пакете');
  dir = parent;
}
