/** Turn the verified local package install into an immutable host consumer lock, without re-resolving dependencies. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [archive, consumer, output] = process.argv.slice(2).map((value) => path.resolve(value));
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifest = json(path.join(consumer, 'package.json'));
const lock = json(path.join(consumer, 'package-lock.json'));
const installed = json(path.join(consumer, 'node_modules/@tfc/scripts/package.json'));
const pin = lock.packages['node_modules/@tfc/scripts'];
const checksum = createHash('sha512').update(fs.readFileSync(archive)).digest('base64');
assert.equal(installed.name, '@tfc/scripts');
assert.equal(installed.version, pin.version);
assert.equal(pin.integrity, `sha512-${checksum}`);
assert.ok(pin.resolved.startsWith('file:') && !pin.link);
assert.ok(manifest.dependencies['@tfc/scripts'].startsWith('file:'));
assert.equal(lock.packages[''].dependencies['@tfc/scripts'], manifest.dependencies['@tfc/scripts']);
const url = `https://github.com/Jason1258t/tfc-scripts/releases/download/v${installed.version}/tfc-scripts-${installed.version}.tgz`;
manifest.dependencies['@tfc/scripts'] = url;
lock.packages[''].dependencies['@tfc/scripts'] = url;
pin.resolved = url;
for (const [name, entry] of Object.entries(lock.packages)) {
  assert.ok(!entry.resolved?.startsWith('file:') && !entry.link, `${name}: unexpected local dependency`);
}
const write = (name, value) => fs.writeFileSync(path.join(output, name), JSON.stringify(value, null, 2) + '\n');
write('tfc-scripts-runtime-package.json', manifest);
write('tfc-scripts-runtime-package-lock.json', lock);
console.log(`Pinned host consumer lock uses the tested archive integrity ${pin.integrity}`);
