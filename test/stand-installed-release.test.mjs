import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { installedStandRelease } from '../stand-installed-release.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const write = (file, data, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode });
};

test('installed launcher accepts exact consumer pin and reuses queue/env without checkout or Git', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stand-release-')));
  try {
    const home = path.join(base, 'home');
    const prefix = path.join(base, 'prefix');
    const scripts = path.join(prefix, 'node_modules/@tfc/scripts');
    const queue = path.join(home, 'existing-queue');
    const envFile = path.join(home, 'tfc-stand/print-worker/env');
    const bin = path.join(home, '.local/opt/tfc-stand/node/bin');
    const spec = 'https://github.com/Jason1258t/tfc-scripts/releases/download/v0.2.1/tfc-scripts-0.2.1.tgz';
    const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
    write(path.join(prefix, 'package.json'), JSON.stringify({ dependencies: { '@tfc/scripts': spec } }));
    const lockFile = path.join(prefix, 'package-lock.json');
    const lock = {
      packages: {
        '': { dependencies: { '@tfc/scripts': spec } },
        'node_modules/@tfc/scripts': { version: '0.2.1', resolved: spec, integrity },
      },
    };
    write(lockFile, JSON.stringify(lock));
    write(path.join(scripts, 'package.json'), JSON.stringify({ name: '@tfc/scripts', version: '0.2.1' }));
    write(
      envFile,
      `TFC_STAND_QUEUE=${queue}\nTFC_STAND_PROFILE=${home}/profile.json\nTFC_PACK_TOKEN=fixture-not-secret\n`,
    );
    write(path.join(queue, 'current.json'), 'preserve-current');
    write(path.join(bin, 'git'), '#!/bin/sh\necho git-called > "$HOME/git-called"\nexit 99\n', 0o755);
    // Linux CI uses real flock on the existing lock file. macOS fixture only records the requested flags.
    if (process.platform !== 'linux')
      write(path.join(bin, 'flock'), '#!/bin/sh\necho "$*" > "$HOME/flock-call"\nexit 0\n', 0o755);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    for (const file of ['stand-queue.sh', 'stand-installed-release.mjs'])
      fs.copyFileSync(path.join(source, file), path.join(scripts, file));
    write(
      path.join(scripts, 'stand-queue.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(process.env.HOME+'/receipt.json', JSON.stringify({cwd:process.cwd(), args:process.argv.slice(2), queue:process.env.TFC_STAND_QUEUE, profile:process.env.TFC_STAND_PROFILE, token:process.env.TFC_PACK_TOKEN==='fixture-not-secret'}));`,
    );
    assert.deepEqual(installedStandRelease(prefix, scripts), { version: '0.2.1', integrity });
    const env = { ...process.env, HOME: home };
    for (const key of [
      'TFC_QUEUE_ENV_FILE',
      'TFC_QUEUE_SCRIPTS_DIR',
      'TFC_QUEUE_CODE_ROOT',
      'TFC_STAND_QUEUE',
      'TFC_STAND_PROFILE',
    ])
      delete env[key];
    const run = () => spawnSync('bash', [path.join(scripts, 'stand-queue.sh')], { cwd: base, env, encoding: 'utf8' });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'receipt.json'))), {
      cwd: prefix,
      args: ['serve', '--no-pull'],
      queue,
      profile: `${home}/profile.json`,
      token: true,
    });
    assert.equal(fs.readFileSync(path.join(queue, 'current.json'), 'utf8'), 'preserve-current');
    assert.ok(fs.existsSync(path.join(queue, 'lock')));
    assert.equal(fs.existsSync(path.join(home, 'git-called')), false);
    if (process.platform !== 'linux')
      assert.equal(fs.readFileSync(path.join(home, 'flock-call'), 'utf8').trim(), '-n 9');
    fs.unlinkSync(path.join(home, 'receipt.json'));
    lock.packages['node_modules/@tfc/scripts'].integrity = 'sha512-invalid';
    write(lockFile, JSON.stringify(lock));
    assert.notEqual(run().status, 0);
    assert.equal(fs.existsSync(path.join(home, 'receipt.json')), false);
    assert.equal(fs.readFileSync(path.join(queue, 'current.json'), 'utf8'), 'preserve-current');
    assert.equal(fs.existsSync(path.join(home, 'git-called')), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
