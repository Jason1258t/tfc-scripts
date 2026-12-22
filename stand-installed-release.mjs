/** Read-only identity of the installed queue frontend. Release comes from the operator's pinned npm consumer. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function installedStandRelease(root, scriptsDir) {
  const realRoot = fs.realpathSync(root);
  const expected = path.join(realRoot, 'node_modules/@tfc/scripts');
  if (fs.realpathSync(scriptsDir) !== expected || fs.realpathSync(expected) !== expected)
    throw new Error('Scripts runtime должен находиться в собственном установленном prefix');
  const pkg = json(path.join(expected, 'package.json'));
  const consumer = json(path.join(realRoot, 'package.json'));
  const lock = json(path.join(realRoot, 'package-lock.json'));
  const spec = `https://github.com/Jason1258t/tfc-scripts/releases/download/v${pkg.version}/tfc-scripts-${pkg.version}.tgz`;
  const pin = lock.packages?.['node_modules/@tfc/scripts'];
  if (
    pkg.name !== '@tfc/scripts' ||
    !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
    consumer.dependencies?.['@tfc/scripts'] !== spec ||
    lock.packages?.['']?.dependencies?.['@tfc/scripts'] !== spec ||
    pin?.resolved !== spec ||
    pin?.version !== pkg.version ||
    pin.link ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pin.integrity ?? '')
  )
    throw new Error('Scripts runtime не закреплён каноническим выпуском и целостностью consumer lock');
  return { version: pkg.version, integrity: pin.integrity };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2] && process.argv[3], 'stand-installed-release.mjs <prefix> <scripts-dir>');
  console.log(JSON.stringify(installedStandRelease(process.argv[2], process.argv[3])));
}
