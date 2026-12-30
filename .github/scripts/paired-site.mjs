import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const action = process.argv[2];
const archive = path.resolve(process.argv[3]);
const candidate = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }));
assert.equal(candidate.name, '@tfc/scripts');
assert.equal(git('rev-parse', 'HEAD'), process.env.EXPECTED_SITE_HEAD);
assert.ok(!/^160000 /m.test(git('ls-files', '--stage', '--', 'scripts', 'server')), 'Legacy gitlink remains');
assert.ok(!fs.existsSync('scripts/package.json'), 'Scripts source checkout remains');
assert.ok(!fs.existsSync('server/pack-server/package.json'), 'Pack source checkout remains');
const manifest = json('package.json');
for (const name of ['@tfc/core', '@tfc/pack-server']) {
  assert.equal(manifest.dependencies[name], candidate.dependencies[name], `${name} pin differs from release`);
}
assert.ok(!manifest.workspaces?.includes('scripts') && !manifest.workspaces?.some((w) => w.startsWith('server/')));
// The pinned consumer snapshot predates the release candidate. Validate its
// exact original public pin independently of the candidate's new version.
const expectedScriptUrl = process.env.EXPECTED_SITE_SCRIPTS_URL;
assert.match(expectedScriptUrl ?? '', /^https:\/\/github\.com\/Jason1258t\/tfc-scripts\/releases\/download\/v(\d+\.\d+\.\d+)\/tfc-scripts-\1\.tgz$/);

if (action === 'prepare') {
  // До публикации выпуска CI ставит его реальные байты из локального архива,
  // меняя только ссылку Scripts в одноразовом checkout потребителя.
  assert.equal(manifest.dependencies['@tfc/scripts'], expectedScriptUrl);
  manifest.dependencies['@tfc/scripts'] = `file:${archive}`;
  fs.writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Checked exact consumer source; only Scripts URL replaced with candidate ${candidate.version}.`);
} else if (action === 'verify') {
  const lock = json('package-lock.json');
  const pkg = lock.packages['node_modules/@tfc/scripts'];
  assert.equal(pkg.version, candidate.version);
  assert.equal(pkg.integrity, `sha512-${createHash('sha512').update(fs.readFileSync(archive)).digest('base64')}`);
  const rootRequire = createRequire(path.resolve('package.json'));
  const scriptsRoot = path.dirname(fs.realpathSync(rootRequire.resolve('@tfc/scripts/repo-root')));
  const scriptsRequire = createRequire(path.join(scriptsRoot, 'package.json'));
  const real = (require, module) => fs.realpathSync(require.resolve(module));
  for (const [name, module] of Object.entries({
    '@tfc/core': '@tfc/core/fileCloud',
    '@tfc/pack-server': '@tfc/pack-server/datapacks',
  })) {
    assert.equal(
      real(rootRequire, module),
      real(scriptsRequire, module),
      `${name} must be the one pinned installed dependency`,
    );
    const entries = Object.entries(lock.packages).filter(
      ([key]) => key.endsWith(`/node_modules/${name}`) || key === `node_modules/${name}`,
    );
    assert.equal(entries.length, 1, `${name}: duplicate installations`);
    assert.equal(entries[0][1].resolved, candidate.dependencies[name]);
    assert.ok(entries[0][1].integrity && !entries[0][1].link);
  }
  const cliEntries = Object.entries(lock.packages).filter(
    ([key]) => key.endsWith('/node_modules/@tfc/cli') || key === 'node_modules/@tfc/cli',
  );
  assert.equal(cliEntries.length, 1, 'Expected one pinned CLI install');
  assert.equal(cliEntries[0][1].resolved, candidate.dependencies['@tfc/cli']);
  const cliRequire = createRequire(path.resolve(cliEntries[0][0], 'package.json'));
  for (const module of ['@tfc/core/fileCloud', '@tfc/pack-server/datapacks']) {
    assert.equal(real(cliRequire, module), real(rootRequire, module), `CLI shared resolution differs: ${module}`);
  }
  const refs = await import(pathToFileURL(rootRequire.resolve('@tfc/core/dev-refs')).href);
  for (const symbol of ['parseRef', 'parseRefs', 'docHeadings', 'matchSection'])
    assert.equal(typeof refs[symbol], 'function');
  console.log('Exact artifact integrity, canonical shared dependency resolution and no gitlinks verified.');
} else {
  throw new Error('Expected prepare or verify');
}
