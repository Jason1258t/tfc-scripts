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

assert.equal(git('rev-parse', 'HEAD'), '2b874455b43f34bf37d4032c0e3b1838cdffd637');
assert.equal(git('-C', 'server', 'rev-parse', 'HEAD'), 'c4f3d68b69e11571504c34b1cc07fd008a8e0c3c');
assert.equal(git('-C', 'scripts', 'rev-parse', 'HEAD'), process.env.SCRIPTS_HEAD);
assert.equal(json('package.json').dependencies['@tfc/core'], core);
assert.equal(json('package.json').dependencies['@tfc/pack-server'], '1.1.2');
assert.equal(json('scripts/package.json').dependencies['@tfc/core'], core);
assert.equal(json('scripts/package.json').dependencies['@tfc/pack-server'], pack);

const lockPath = 'package-lock.json';
if (process.argv[2] === 'lock') {
  const prior = json(lockPath);
  const expected = structuredClone(prior);
  assert.equal(expected.packages.scripts.dependencies['@tfc/core'], '0.1.0 || 0.1.1');
  assert.equal(expected.packages.scripts.dependencies['@tfc/pack-server'], '1.1.2');
  assert.equal(expected.packages.scripts.engines, undefined);
  assert.deepEqual(expected.packages['node_modules/@tfc/pack-server'], { resolved: 'server/pack-server', link: true });
  assert.equal(expected.packages['scripts/node_modules/@tfc/pack-server'], undefined);
  expected.packages.scripts.dependencies['@tfc/core'] = core;
  expected.packages.scripts.dependencies['@tfc/pack-server'] = pack;
  expected.packages.scripts.engines = { node: '>=22' };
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
  console.log('Site lock differs only by the two reviewed specs, Node engine metadata and canonical Pack resolution.');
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
  const vite = await loadConfigFromFile({ command: 'build', mode: 'production' });
  assert.equal(vite.config.resolve.alias['@tfc/pack-server'], path.resolve('server/pack-server/lib'));
  console.log('Shared Core path and canonical Pack pure exports/Vite alias verified.');
} else {
  throw new Error('Expected lock or resolve');
}
