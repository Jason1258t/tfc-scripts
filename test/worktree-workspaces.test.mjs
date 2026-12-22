import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { linkWorkspaces } from '../worktree-workspaces.mjs';
import { TOOLS } from '../mcp-dev/tools.mjs';

const write = (root, rel, content) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const json = (root, rel, value) => write(root, rel, JSON.stringify(value));
const spec = 'https://example.invalid/tfc-scripts-0.2.1.tgz';
function install(root, label) {
  json(root, 'node_modules/@tfc/scripts/package.json', {
    name: '@tfc/scripts',
    version: '0.2.1',
    exports: { './*': './*.mjs' },
  });
  write(
    root,
    'node_modules/@tfc/scripts/quality-check.mjs',
    `if (!process.argv.includes('--gate') || !process.cwd().includes(${JSON.stringify(label)})) process.exit(1);`,
  );
  write(
    root,
    'node_modules/@tfc/scripts/git-hooks-smoke.mjs',
    `import fs from 'node:fs'; fs.writeFileSync(process.argv[process.argv.indexOf('--protocol')+1], ${JSON.stringify(label)});`,
  );
}
function manifest(root) {
  json(root, 'package.json', { name: 'site', dependencies: { '@tfc/scripts': spec } });
  json(root, 'package-lock.json', {
    packages: {
      '': { dependencies: { '@tfc/scripts': spec } },
      'node_modules/@tfc/scripts': { version: '0.2.1', integrity: 'sha512-fixture', resolved: spec },
    },
  });
  write(root, '.gitignore', '/node_modules\n/.claude/worktrees\n');
  // If the previous resolution bug selects this shim instead of the release, fail.
  write(root, 'scripts/quality-check.mjs', 'process.exit(99);');
  write(root, 'scripts/git-hooks-smoke.mjs', 'process.exit(99);');
}

test('linkWorkspaces never overwrites a pinned package or links a site shim', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspaces-release-'));
  try {
    manifest(root);
    install(root, 'root');
    const installed = path.join(root, 'node_modules/@tfc/scripts');
    assert.equal(linkWorkspaces(root), '');
    assert.equal(fs.lstatSync(installed).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(installed, 'quality-check.mjs')), true);
    const empty = path.join(root, 'fresh');
    manifest(empty);
    assert.equal(linkWorkspaces(empty), '');
    assert.equal(fs.existsSync(path.join(empty, 'node_modules')), false);
    const legacy = path.join(root, 'legacy');
    json(legacy, 'package.json', { workspaces: ['scripts', 'server/pack-server'] });
    json(legacy, 'scripts/package.json', { name: '@tfc/scripts' });
    json(legacy, 'server/pack-server/package.json', { name: '@tfc/pack-server' });
    assert.match(linkWorkspaces(legacy), /@tfc\/scripts, @tfc\/pack-server/);
    assert.equal(
      fs.realpathSync(path.join(legacy, 'node_modules/@tfc/scripts')),
      fs.realpathSync(path.join(legacy, 'scripts')),
    );
    assert.match(linkWorkspaces(legacy), /@tfc\/scripts/);
    const wrong = path.join(root, 'wrong');
    json(wrong, 'package.json', { workspaces: ['scripts'] });
    json(wrong, 'scripts/package.json', { name: 'a-shim' });
    assert.throws(() => linkWorkspaces(wrong), /ожидался/);
    const linked = path.join(root, 'linked');
    json(linked, 'package.json', { workspaces: ['scripts'] });
    json(linked, 'scripts/package.json', { name: '@tfc/scripts' });
    const foreign = path.join(root, 'foreign');
    fs.mkdirSync(foreign);
    fs.symlinkSync(foreign, path.join(linked, 'node_modules'));
    assert.throws(() => linkWorkspaces(linked), /общей копии/);
    assert.deepEqual(fs.readdirSync(foreign), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('actual MCP commit and hooks dispatch to the target checkout pinned release, not shims or main', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-release-'));
  const prev = process.env.TFC_PLANS_REPO;
  const prevCache = process.env.TFC_GIT_HOOKS_SMOKE_CACHE;
  try {
    manifest(root);
    install(root, 'main-do-not-use');
    const git = (cwd, ...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'fixture@example.invalid');
    git(root, 'config', 'user.name', 'Fixture');
    git(root, 'config', 'core.hooksPath', '/dev/null');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'fixture');
    const wt = path.join(root, '.claude/worktrees/target');
    git(root, 'worktree', 'add', '-b', 'fix/target', wt);
    process.env.TFC_PLANS_REPO = root;
    process.env.TFC_GIT_HOOKS_SMOKE_CACHE = path.join(root, '.cache-fixture');
    const tool = (name) => TOOLS.find((t) => t.name === name).handler;
    assert.match(tool('git_state')({ worktree: 'target' }), /fix\/target/);
    const before = git(wt, 'rev-parse', 'HEAD');
    write(wt, 'changed.txt', 'change');
    assert.throws(() => tool('commit')({ worktree: 'target', message: 'check' }), /точного quality-check/);
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(wt, 'node_modules'));
    assert.throws(() => tool('commit')({ worktree: 'target', message: 'check' }), /точного quality-check/);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), before);
    fs.unlinkSync(path.join(wt, 'node_modules'));
    install(wt, 'target');
    assert.match(tool('commit')({ worktree: 'target', message: 'checked' }), /Закоммичено/);
    assert.notEqual(git(wt, 'rev-parse', 'HEAD'), before);
    assert.match(tool('hooks_smoke')({ worktree: 'target' }), /OK/);
    const reports = fs.readdirSync(process.env.TFC_GIT_HOOKS_SMOKE_CACHE);
    assert.equal(fs.readFileSync(path.join(process.env.TFC_GIT_HOOKS_SMOKE_CACHE, reports[0]), 'utf8'), 'target');
  } finally {
    if (prev === undefined) delete process.env.TFC_PLANS_REPO;
    else process.env.TFC_PLANS_REPO = prev;
    if (prevCache === undefined) delete process.env.TFC_GIT_HOOKS_SMOKE_CACHE;
    else process.env.TFC_GIT_HOOKS_SMOKE_CACHE = prevCache;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ship refuses reverse gitlink migration over initialized checkout', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-gitlink-'));
  const root = path.join(base, 'root');
  const source = path.join(base, 'old-scripts');
  const prev = process.env.TFC_PLANS_REPO;
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    for (const dir of [root, source]) {
      fs.mkdirSync(dir);
      git(dir, 'init', '-b', 'main');
      git(dir, 'config', 'user.email', 'fixture@example.invalid');
      git(dir, 'config', 'user.name', 'Fixture');
      git(dir, 'config', 'core.hooksPath', '/dev/null');
    }
    write(source, 'old.txt', 'preserve');
    git(source, 'add', '.');
    git(source, 'commit', '-m', 'old scripts');
    write(root, '.gitignore', '/node_modules\n/.claude/worktrees\n');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'scripts');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'legacy composition');
    const before = git(root, 'rev-parse', 'HEAD');
    const wt = path.join(root, '.claude/worktrees/remove-gitlink');
    git(root, 'worktree', 'add', '-b', 'fix/remove-gitlink', wt);
    git(wt, 'rm', '-f', 'scripts');
    if (fs.existsSync(path.join(wt, '.gitmodules'))) fs.unlinkSync(path.join(wt, '.gitmodules'));
    manifest(wt);
    install(wt, 'remove-gitlink');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-m', 'new source');
    process.env.TFC_PLANS_REPO = root;
    const ship = TOOLS.find((t) => t.name === 'ship').handler;
    assert.match(ship({ worktree: 'remove-gitlink' }), /прежний checkout\/данные ещё существуют/);
    assert.throws(() => ship({ worktree: 'remove-gitlink', confirm: true }), /прежний checkout\/данные ещё существуют/);
    assert.equal(git(root, 'rev-parse', 'HEAD'), before);
    assert.equal(fs.readFileSync(path.join(root, 'scripts/old.txt'), 'utf8'), 'preserve');
  } finally {
    if (prev === undefined) delete process.env.TFC_PLANS_REPO;
    else process.env.TFC_PLANS_REPO = prev;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
