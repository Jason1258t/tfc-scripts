import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { cacheDirectory } from '../cache-directory.mjs';

const home = path.resolve('synthetic-home');
const options = [
  ['stand', 'TFC_ADDON_STAND_CACHE', 'addon-stand'],
  ['hooks', 'TFC_GIT_HOOKS_SMOKE_CACHE', 'git-hooks-smoke'],
  ['workerExport', 'TFC_OCW_EXPORT_CACHE', 'ocw-exports'],
  ['schematics', 'TFC_SCHEMATIC_CACHE', 'schematics'],
];

for (const [kind, envKey, name] of options) {
  test(`кэш ${kind}: прежний путь по умолчанию и отдельное переопределение`, () => {
    const expected = path.join(home, '.cache', 'tfc-plans', name);
    assert.equal(cacheDirectory(kind, {}, home), expected);
    assert.equal(cacheDirectory(kind, { [envKey]: '' }, home), expected);
    assert.equal(cacheDirectory(kind, { [envKey]: '  ' }, home), expected);
    assert.equal(
      cacheDirectory(kind, { [envKey]: 'independent workspace/cache' }, home),
      path.resolve('independent workspace/cache'),
    );
    const absolute = path.join(home, 'absolute-path');
    assert.equal(cacheDirectory(kind, { [envKey]: absolute }, home), absolute);
  });
}

test('несвязанная настройка не меняет каталог и неизвестный тип отклоняется', () => {
  assert.equal(
    cacheDirectory('hooks', { TFC_SCHEMATIC_CACHE: '/other' }, home),
    path.join(home, '.cache', 'tfc-plans', 'git-hooks-smoke'),
  );
  assert.throws(() => cacheDirectory('__proto__', {}, home), /Неизвестный тип/);
});
