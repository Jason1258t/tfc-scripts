// Opt-in objective acceptance for #1182. This deliberately fails on the unfixed baseline.
// Run separately: node --test test/fixtures/acceptance/composition-root.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { compositionRoot, defaultRoot } from '../../../repo-root.mjs';

test('соседний other-scripts не является workspaces scripts/', (t) => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-workspaces-acceptance-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  fs.writeFileSync(path.join(parent, 'package.json'), JSON.stringify({ workspaces: ['scripts'] }));
  for (const name of ['scripts', 'other-scripts']) {
    const child = path.join(parent, name);
    fs.mkdirSync(child);
    fs.writeFileSync(path.join(child, 'package.json'), JSON.stringify({ name: '@tfc/scripts' }));
  }
  const sibling = path.join(parent, 'other-scripts');
  const actual = path.join(parent, 'scripts');
  assert.equal(compositionRoot(sibling), null);
  assert.equal(defaultRoot(pathToFileURL(path.join(sibling, 'index.mjs')), { env: {}, cwd: parent }), sibling);
  assert.equal(compositionRoot(actual), parent);
  assert.equal(defaultRoot(pathToFileURL(path.join(actual, 'index.mjs')), { env: {}, cwd: parent }), parent);
});
