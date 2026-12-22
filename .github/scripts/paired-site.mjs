import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const core = 'https://github.com/Jason1258t/tfc-core/releases/download/v0.1.1/tfc-core-0.1.1.tgz';
const pack =
  'https://raw.githubusercontent.com/Jason1258t/tfc-scripts/0e2c0b0cac70a2f9ea45b1b1fa910c4bc0e1624a/vendor/pack-server-1.1.2.tgz';
const integrity = 'sha512-Iswh0HjEHG3QO1w/w2vZJr9A9oeuK9HR657bVnjHfm+8S1TW8lh3NgtQO8xFVc/8yAuAyAfihkYz9i5eAKbL8Q==';
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

assert.equal(git('rev-parse', 'HEAD'), '322b03fd525ed322376c9b8d2ead6cfb57c26914');
assert.equal(git('-C', 'server', 'rev-parse', 'HEAD'), 'ad53cc5d494b75d26ee1160d1e7f29cca05343e5');
assert.equal(git('-C', 'scripts', 'rev-parse', 'HEAD'), process.env.SCRIPTS_HEAD);
assert.equal(json('package.json').dependencies['@tfc/core'], core);
assert.equal(json('package.json').dependencies['@tfc/pack-server'], '1.1.2');
assert.equal(json('scripts/package.json').dependencies['@tfc/core'], core);
assert.equal(json('scripts/package.json').dependencies['@tfc/pack-server'], pack);

const lockPath = 'package-lock.json';
if (process.argv[2] === 'lock') {
  const prior = json(lockPath);
  const expected = structuredClone(prior);
  assert.equal(expected.packages.scripts.dependencies['@tfc/core'], core);
  assert.equal(expected.packages.scripts.dependencies['@tfc/pack-server'], pack);
  assert.deepEqual(expected.packages.scripts.engines, { node: '>=22' });
  assert.deepEqual(expected.packages['node_modules/@tfc/pack-server'], {
    resolved: 'server/pack-server',
    link: true,
  });
  assert.deepEqual(expected.packages['scripts/node_modules/@tfc/pack-server'], {
    version: '1.1.2',
    resolved: pack,
    integrity,
    engines: { node: '>=22' },
  });
  expected.packages.scripts.dependencies['@tfc/core'] = core;
  expected.packages.scripts.dependencies['@tfc/pack-server'] = pack;
  expected.packages.scripts.engines = { node: '>=22' };
  expected.packages.scripts.version = json('scripts/package.json').version;
  expected.packages['scripts/node_modules/@tfc/pack-server'] = {
    version: '1.1.2',
    resolved: pack,
    integrity,
    engines: { node: '>=22' },
  };
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
    stdio: 'inherit',
  });
  assert.deepEqual(json(lockPath), expected, 'Unexpected site lock change outside reviewed Scripts scope');
  console.log('Site lock differs only by the exact Scripts release version; reviewed Pack/Core pins retained.');
} else if (process.argv[2] === 'resolve') {
  const rootRequire = createRequire(path.resolve('package.json'));
  const scriptsRequire = createRequire(path.resolve('scripts/package.json'));
  const coreFromSite = fs.realpathSync(rootRequire.resolve('@tfc/core/fileCloud'));
  const coreFromScripts = fs.realpathSync(scriptsRequire.resolve('@tfc/core/fileCloud'));
  assert.equal(coreFromScripts, coreFromSite);
  for (const [module, symbols] of Object.entries({
    datapacks: ['inspectDatapack', 'isPackDatapackPath'],
    'schematic-nbt': ['inspectSchematic'],
    'dev-refs': ['parseRef', 'parseRefs', 'docHeadings', 'matchSection'],
  })) {
    const id = '@tfc/pack-server/' + module;
    const site = fs.realpathSync(rootRequire.resolve(id));
    const scripts = fs.realpathSync(scriptsRequire.resolve(id));
    assert.equal(site, path.resolve('server/pack-server/lib', module + '.mjs'));
    assert.equal(scripts, path.resolve('scripts/node_modules/@tfc/pack-server/lib', module + '.mjs'));
    assert.deepEqual(fs.readFileSync(scripts), fs.readFileSync(site));
    const actual = await import(scripts);
    for (const symbol of symbols) assert.equal(typeof actual[symbol], 'function');
  }
  const { loadConfigFromFile } = await import(rootRequire.resolve('vite'));
  const vite = await loadConfigFromFile({
    command: 'build',
    mode: 'production',
  });
  assert.equal(vite.config.resolve.alias['@tfc/pack-server'], path.resolve('server/pack-server/lib'));
  console.log('Shared Core path and canonical Pack pure exports/Vite alias verified.');
} else {
  throw new Error('Expected lock or resolve');
}
