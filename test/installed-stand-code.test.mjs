import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { freezeCode, installCode, verifyCode } from '../stand-code.mjs';

test('stand freeze snapshots installed Scripts and not site shims after split', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-stand-'));
  let bundle;
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    const write = (rel, text) => {
      const p = path.join(root, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    };
    write('package.json', JSON.stringify({ name: 'site', dependencies: { '@tfc/scripts': 'release' } }));
    write(
      'package-lock.json',
      JSON.stringify({ packages: { 'node_modules/@tfc/scripts': { version: '0.2.1', integrity: 'sha512-fixture' } } }),
    );
    write('.gitignore', '/node_modules\n');
    write('scripts/client-stand.mjs', 'site shim');
    write('node_modules/@tfc/scripts/package.json', JSON.stringify({ name: '@tfc/scripts', version: '0.2.1' }));
    write('node_modules/@tfc/scripts/client-stand.mjs', 'package runtime');
    write('node_modules/@tfc/scripts/node_modules/ignored', 'nested dependency');
    for (const name of ['pack-server', 'core', 'cli', 'minecraft-stand'])
      write(`node_modules/@tfc/${name}/package.json`, '{}');
    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    git('add', '.');
    git('commit', '-m', 'fixture');
    bundle = freezeCode(root);
    assert.equal(fs.readFileSync(path.join(bundle.dir, 'scripts/client-stand.mjs'), 'utf8'), 'package runtime');
    assert.equal(fs.existsSync(path.join(bundle.dir, 'scripts/node_modules')), false);
    const dest = path.join(root, 'runtime');
    const receipt = installCode(bundle.dir, dest, root);
    verifyCode(dest, receipt, root);
    assert.equal(fs.readFileSync(path.join(dest, 'scripts/client-stand.mjs'), 'utf8'), 'package runtime');
    fs.writeFileSync(path.join(dest, 'scripts/client-stand.mjs'), 'changed');
    assert.throws(() => verifyCode(dest, receipt, root), /Изменён runtime/);
    write(
      'package-lock.json',
      JSON.stringify({ packages: { 'node_modules/@tfc/scripts': { version: '0.2.0', integrity: 'sha512-fixture' } } }),
    );
    assert.throws(() => freezeCode(root), /не закреплён/);
  } finally {
    if (bundle) fs.rmSync(bundle.dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
