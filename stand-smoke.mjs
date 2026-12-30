#!/usr/bin/env node
/** Автономный контракт стенда: без Minecraft, SSH, ключей и сетевых данных (dev #418). */
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import AdmZip from 'adm-zip';
import { createServer, request } from 'node:http';
import { defaultRoot, packageRoot } from './repo-root.mjs';
import { fetchPack } from './pack-fetch.mjs';
import { createHash } from 'node:crypto';
import { selectSnapshot, verifySnapshot, manifestHash } from './stand-snapshot.mjs';
import { transferArgs } from './client-stand-remote.mjs';
import { freezeCode, installCode, verifyCode } from './stand-code.mjs';
import { runtimeStatus, indexLockStatus, recoverIndexLock } from './stand-runtime.mjs';
import { selectMods } from './pack-stand.mjs';
import { addonChains, judge, judgeStep, freeze, freezeDir, addonStandRetry, chainResult } from './addon-stand.mjs';
import { buildProfile, badShotPrefixes, menuFrameReady } from './client-stand.mjs';
import * as remote from './stand-queue-remote.mjs';
import * as queue from './stand-queue.mjs';
import * as bridge from './stand-bridge.mjs';
import { buildManifest } from './stand-install.mjs';
import {
  cancelDeclaration,
  declarationsText,
  listDeclarations,
  logDeclaration,
  submitDeclaration,
  waitDeclaration,
} from './stand-declaration.mjs';
import { serveBridge } from '@tfc/minecraft-stand/bridge';
import { bridgeRequest } from '@tfc/minecraft-stand/bridge-client';
import { freezeJob } from '@tfc/minecraft-stand/bundle';
import * as provision from '@tfc/minecraft-stand/provision';
import { serveQueue } from '@tfc/minecraft-stand/queue';
import { workerRequest } from '@tfc/minecraft-stand/queue-client';
import { ArtifactStore } from '@tfc/minecraft-stand/store';

const root = defaultRoot(import.meta.url);
const scriptRoot = packageRoot(import.meta.url);
// Сокеты моста — путь до 100 байт (проверяет serveQueue); во временном каталоге macOS он длиннее — тогда /tmp
const socket = (dir) => path.join(dir, 'tfc-stand-smoke-XXXXXX', 'bridge-stack', 'worker.sock');
const tempRoots = [os.tmpdir(), '/tmp'];
const tempRoot = tempRoots.find((dir) => Buffer.byteLength(socket(fs.realpathSync(dir))) <= 100) ?? tempRoots[0];
const temp = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'tfc-stand-smoke-')));
/**
 * Заморозки — только во временном каталоге: смоук не должен ни читать, ни засорять домашний кэш. Нулевой
 * candidate.json в чужом кэше валил проверку и блокировал любой ship на машине (#812).
 */
process.env.TFC_ADDON_STAND_CACHE = path.join(temp, 'addon-stand');
let child;
let frozen;
try {
  assert.equal(typeof queue.QUEUE, 'string');
  for (const name of ['submit', 'waitJob', 'listJobs', 'cancelJob']) assert.equal(typeof remote[name], 'function');
  assert.equal(typeof badShotPrefixes, 'function');
  fs.writeFileSync(path.join(temp, 'items.json'), JSON.stringify([{ i: 'minecraft:stone', r: 'Камень', e: 'Stone' }]));
  child = spawn(process.execPath, [path.join(scriptRoot, 'mcp/server.mjs')], {
    cwd: root,
    env: { ...process.env, TFC_PUBLIC_DIR: temp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const pending = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  let seq = 0;
  const call = async (method, params = {}) => {
    const id = ++seq;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method}: тайм-аут\n${stderr}`));
      }, 15_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(msg);
      });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const msg = await response;
    assert.ok(!msg.error, JSON.stringify(msg));
    return msg.result;
  };
  assert.equal((await call('initialize')).serverInfo.name, 'tfc-pack');
  await call('ping');
  const { tools } = await call('tools/list');
  for (const name of ['item_get', 'addon_stand', 'stand_submit', 'stand_wait', 'stand_jobs'])
    assert.ok(
      tools.some((t) => t.name === name),
      `Нет инструмента ${name}`,
    );
  assert.ok(tools.find((t) => t.name === 'addon_stand').inputSchema.properties.retry);
  const item = await call('tools/call', {
    name: 'item_get',
    arguments: { id: 'minecraft:stone' },
  });
  assert.ok(!item.isError && item.content[0].text.includes('Камень'), JSON.stringify(item));
  child.kill();

  const declaration = {
    chains: {
      demo: {
        steps: [
          {
            name: 'build',
            kind: 'server',
            save: true,
            levelType: 'tfc:overworld',
          },
          { name: 'photo', kind: 'client', world: 'build', scene: 'demo' },
        ],
      },
    },
  };
  const writeSpec = () => fs.writeFileSync(path.join(temp, 'stand.json'), JSON.stringify(declaration));
  writeSpec();
  assert.equal(addonChains(temp).demo.steps[1].scene, 'demo');
  declaration.chains.demo.steps[0].levelType = 'minecraft:flat';
  writeSpec();
  assert.throws(() => addonChains(temp), /tfc:overworld/);
  declaration.chains.demo.steps[0].levelType = 'tfc:overworld';
  declaration.chains.demo.steps[0].save = false;
  writeSpec();
  assert.throws(() => addonChains(temp), /не сохраняет/);

  const candidate = {
    scene: 'demo',
    spec: { shots: [] },
    main: { file: 'main.jar' },
    devtest: { file: 'devtest.jar' },
  };
  fs.writeFileSync(path.join(temp, 'summary.txt'), 'свои: main.jar, devtest.jar\n');
  fs.writeFileSync(path.join(temp, 'latest.log'), 'SCENE END PASS demo\n');
  assert.equal(judge(temp, { state: 'done', ok: true }, candidate).ok, true);
  const savedCandidate = { ...candidate, worldJob: 'source-id' };
  assert.equal(judge(temp, { state: 'done', ok: true }, savedCandidate).ok, false);
  fs.appendFileSync(path.join(temp, 'summary.txt'), 'мир: копия /jobs/source-id/logs/world\n');
  assert.equal(judge(temp, { state: 'done', ok: true }, savedCandidate).ok, true);
  fs.appendFileSync(path.join(temp, 'latest.log'), 'SCENE FAIL неожиданная ошибка\n');
  assert.equal(judge(temp, { state: 'done', ok: true }, candidate).ok, false);
  assert.equal(judge(temp, { state: 'cancelled' }, candidate).ok, false);
  assert.equal(judgeStep({ name: 'build', kind: 'server' }, null, { state: 'error' }, candidate).ok, false);

  const cache = path.join(temp, 'cache');
  fs.mkdirSync(path.join(cache, 'mods'), { recursive: true });
  const opticore = 'Opticores-1.0.9 - Neoforge-1.21.1.jar';
  const sodium = 'sodium-neoforge-0.8.13-beta.1+mc1.21.1.jar';
  for (const f of [opticore, sodium, 'voxy-0.2.16-beta+1.21.11.jar'])
    fs.writeFileSync(path.join(cache, 'mods', f), 'fixture');
  fs.mkdirSync(path.join(cache, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(cache, 'config', 'voxy-config.json'),
    JSON.stringify({ enabled: true, section_render_distance: 32 }),
  );
  const game = path.join(temp, 'game');
  const profile = buildProfile({
    game,
    cache,
    mods: [],
    exclude: [],
    copyMods: true,
  });
  assert.deepEqual(profile.compatibility, [opticore]);
  assert.equal(profile.visualProfile.voxyEnabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(game, 'config', 'voxy-config.json'))).section_render_distance, 32);
  assert.match(profile.visualProfile.options, /renderDistance:4/);
  assert.match(profile.visualProfile.options, /simulationDistance:4/);
  assert.match(profile.visualProfile.options, /maxFps:30/);
  assert.ok(!fs.existsSync(path.join(game, 'mods', opticore)));
  assert.ok(fs.existsSync(path.join(game, 'mods', sodium)));
  const jarFile = path.join(temp, 'own.jar');
  const zip = new AdmZip();
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from('[[mods]]\nmodId="smoke"\nversion="1"\n'));
  zip.writeZip(jarFile);
  const emptyMods = path.join(temp, 'empty-mods');
  fs.mkdirSync(emptyMods);
  assert.equal(selectMods({ modsDir: emptyMods, extra: [jarFile] }).use.length, 1);
  assert.throws(() => selectMods({ modsDir: emptyMods, extra: [jarFile], exclude: ['own'] }), /Свой JAR/);

  frozen = freeze(temp, { main: jarFile, devtest: jarFile }, { chain: 'smoke', addon: 'smoke' });
  const c = frozen.candidate;
  // Прогоны разных ворктри используют общий кэш: идентификаторы заданий должны быть уникальны.
  const sourceJob = `source-${path.basename(temp)}`;
  const failedJob = `failed-${path.basename(temp)}`;
  const replacementJob = `replacement-${path.basename(temp)}`;
  c.jobs = [
    { step: 'build', kind: 'server', job: sourceJob, argv: [] },
    {
      step: 'restart',
      kind: 'server',
      job: failedJob,
      argv: ['--mod', c.main.path, '--world-job', sourceJob],
      worldJob: sourceJob,
    },
  ];
  c.steps = [
    { name: 'build', kind: 'server', save: true },
    { name: 'restart', kind: 'server', world: 'build' },
  ];
  c.job = failedJob;
  const saveCandidate = () => fs.writeFileSync(path.join(frozen.dir, 'candidate.json'), JSON.stringify(c));
  saveCandidate();
  fs.mkdirSync(path.join(temp, 'world'));
  fs.writeFileSync(path.join(temp, 'world', 'level.dat'), 'fixture');
  let state = 'running',
    submits = 0;
  const transport = {
    waitJob: async (id) => ({
      view: {
        reason: id === sourceJob || state !== 'running' ? 'final' : 'timeout',
        job: { state: id === sourceJob ? 'done' : state, ok: id === sourceJob },
      },
      local: temp,
    }),
    submit: async (kind, args, meta) => {
      submits++;
      assert.equal(kind, 'server');
      assert.equal(args[args.indexOf('--world-job') + 1], sourceJob);
      assert.equal(meta.retryOf, failedJob);
      return { id: replacementJob };
    },
  };
  // #812: нулевой candidate.json в кэше заморозок не валит поиск задания — путь повтора отвечает своим отказом,
  // а сам смоук работает в своём временном каталоге, не в домашнем кэше чужой машины.
  assert.equal(freezeDir(), path.join(temp, 'addon-stand'), 'смоук должен работать в своём кэше заморозок');
  const brokenFreeze = path.join(freezeDir(), 'broken-00000000-00000000');
  fs.mkdirSync(brokenFreeze, { recursive: true });
  fs.writeFileSync(path.join(brokenFreeze, 'candidate.json'), '');
  await assert.rejects(addonStandRetry(failedJob, 'restart', { transport }), /живо|неизвестно/);
  assert.equal(submits, 0);
  state = 'error';
  const frozenBytes = fs.readFileSync(c.main.path);
  fs.appendFileSync(c.main.path, 'changed');
  await assert.rejects(addonStandRetry(failedJob, 'restart', { transport }), /Изменён замороженный JAR/);
  fs.writeFileSync(c.main.path, frozenBytes);
  const retried = await addonStandRetry(failedJob, 'restart', { transport });
  assert.equal(retried.job, replacementJob);
  const updated = JSON.parse(fs.readFileSync(path.join(frozen.dir, 'candidate.json')));
  assert.equal(updated.jobs[1].attempts[0].job, failedJob);
  assert.equal(updated.jobs[1].worldJob, sourceJob);
  assert.equal(updated.runtimeChecked, false);

  const accepted = path.join(temp, 'accepted');
  fs.mkdirSync(path.join(accepted, 'world'), { recursive: true });
  fs.writeFileSync(path.join(accepted, 'world', 'level.dat'), 'saved world');
  fs.writeFileSync(
    path.join(accepted, 'summary.txt'),
    `сервер загрузился за 1 с\nмир: копия ${sourceJob}\nмир сохранён: world\nсвои: ${c.main.file} sha256 ${c.main.sha256}\n`,
  );
  fs.writeFileSync(path.join(accepted, 'latest.log'), 'No failures\n');
  const combined = await chainResult(
    { dir: frozen.dir, candidate: updated },
    {
      timeout: 0,
      wait: async (id) => ({
        view: {
          reason: 'final',
          job: {
            state: id === failedJob ? 'error' : 'done',
            ok: id !== failedJob,
          },
        },
        local: id === failedJob ? temp : accepted,
      }),
    },
  );
  assert.equal(combined.ok, true, combined.text);
  assert.equal(combined.verdict.steps[1].attempts[0].job, failedJob);
  assert.ok(fs.existsSync(path.join(combined.evidence, `attempts/restart/${failedJob}/attempt.json`)));
  assert.ok(fs.existsSync(path.join(combined.evidence, 'build/world/level.dat')));

  const git = (cwd, ...args) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const upstream = path.join(temp, 'upstream.git');
  const checkout = path.join(temp, 'checkout');
  git(temp, 'init', '--bare', upstream);
  git(temp, 'clone', upstream, checkout);
  git(checkout, 'checkout', '-b', 'main');
  git(checkout, 'config', 'user.email', 'smoke@localhost');
  git(checkout, 'config', 'user.name', 'Smoke');
  fs.mkdirSync(path.join(checkout, 'scripts'));
  for (const file of [
    'stand-queue.mjs',
    'stand-cache-retention.mjs',
    'cache-directory.mjs',
    'repo-root.mjs',
    'stand-runtime.mjs',
    'stand-installed-release.mjs',
    'stand-snapshot.mjs',
    'stand-code.mjs',
    'repo-submodules.mjs',
  ])
    fs.copyFileSync(path.join(scriptRoot, file), path.join(checkout, 'scripts', file));
  for (const file of ['package-lock.json', 'package.json', '.gitignore'])
    fs.copyFileSync(path.join(root, file), path.join(checkout, file));
  fs.appendFileSync(path.join(checkout, '.gitignore'), '\n/node_modules\n');
  // Установленные зависимости — из основной копии: в ворктри node_modules может быть свой (ссылки @tfc/*)
  let dependencies = root;
  while (!fs.existsSync(path.join(dependencies, 'node_modules', '@tfc', 'minecraft-stand'))) {
    const parent = path.dirname(dependencies);
    if (parent === dependencies) throw new Error('Не найдены установленные зависимости (@tfc/minecraft-stand)');
    dependencies = parent;
  }
  fs.symlinkSync(path.join(dependencies, 'node_modules'), path.join(checkout, 'node_modules'));
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-m', 'Начальное состояние');
  git(checkout, 'push', '-u', 'origin', 'main');
  assert.equal(runtimeStatus(checkout, { refresh: true }).ok, true);
  const queueDir = path.join(temp, 'queue');
  fs.mkdirSync(path.join(queueDir, 'jobs', '20260101-000000-abcd'), {
    recursive: true,
  });
  const bytes = Buffer.from('pack fixture');
  const manifest = {
    id: 'snapshot-A',
    files: [
      {
        path: 'mods/a.jar',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ],
  };
  const pinned = { id: manifest.id, manifest, sha256: manifestHash(manifest) };
  fs.writeFileSync(
    path.join(queueDir, 'jobs/20260101-000000-abcd/job.json'),
    JSON.stringify({
      id: '20260101-000000-abcd',
      state: 'done',
      ok: true,
      snapshot: pinned,
    }),
  );
  const queueCall = (cmd, data) =>
    spawnSync(process.execPath, [path.join(checkout, 'scripts/stand-queue.mjs'), cmd], {
      env: { ...process.env, TFC_STAND_QUEUE: queueDir, TFC_QUEUE_CODE_ROOT: checkout },
      input: JSON.stringify({ after: '20260101-000000-abcd', ...data }),
      encoding: 'utf8',
    });
  let response = queueCall('add', { kind: 'server', args: [] });
  assert.equal(response.status, 0, response.stderr);
  const first = JSON.parse(response.stdout);
  const jobFile = path.join(queueDir, 'jobs', first.id, 'job.json');
  const job = JSON.parse(fs.readFileSync(jobFile));
  assert.equal(job.snapshot.id, 'snapshot-A');
  response = queueCall('add', { kind: 'server', args: [], retryOf: first.id });
  assert.notEqual(response.status, 0);
  job.state = 'cancelled';
  fs.writeFileSync(jobFile, JSON.stringify(job));
  response = queueCall('add', { kind: 'server', args: [], retryOf: first.id });
  assert.equal(response.status, 0, response.stderr);
  const replacement = JSON.parse(response.stdout).id;
  response = queueCall('add', { kind: 'server', args: [], retryOf: first.id });
  assert.equal(JSON.parse(response.stdout).id, replacement, 'Повторная доставка не создаёт дубликат');
  fs.writeFileSync(path.join(checkout, 'local.txt'), 'Локальный коммит');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-m', 'Локальное изменение');
  const stale = runtimeStatus(checkout, { refresh: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.ahead, 1);
  assert.notEqual(queueCall('add', { kind: 'server', args: [] }).status, 0);

  // Старый lock диагностируется отдельно от dirty/ahead; восстановление не сбрасывает локальный коммит.
  const indexLock = path.join(checkout, '.git/index.lock');
  fs.writeFileSync(indexLock, '');
  const oldTime = new Date(Date.now() - 7210_000); // leave room for filesystem timestamp rounding
  fs.utimesSync(indexLock, oldTime, oldTime);
  assert.ok(indexLockStatus(checkout).ageSeconds >= 7200);
  fs.writeFileSync(path.join(queueDir, 'current.json'), 'null');
  // Другой Git может завершиться между диагностикой и recovery: проверяем причину из самого отказа.
  const blockedByGit = (error) => {
    const prefix = 'Блокировка не признана старой и свободной: ';
    if (!error.message.startsWith(prefix)) return false;
    const lock = JSON.parse(error.message.slice(prefix.length));
    return lock.gitProcesses.length > 0;
  };
  assert.throws(
    () => recoverIndexLock(checkout, queueDir),
    (error) => /dirty|diverged|неизвестен/.test(error.message) || blockedByGit(error),
  );
  assert.ok(fs.existsSync(indexLock));
  fs.rmSync(indexLock);
  const clean = path.join(temp, 'clean');
  git(temp, 'clone', '--branch', 'main', upstream, clean);
  fs.writeFileSync(path.join(clean, '.git/index.lock'), '');
  assert.throws(() => recoverIndexLock(clean, queueDir), /старой/);
  fs.utimesSync(path.join(clean, '.git/index.lock'), oldTime, oldTime);
  fs.writeFileSync(path.join(queueDir, 'current.json'), JSON.stringify({ id: 'busy' }));
  assert.throws(
    () => recoverIndexLock(clean, queueDir),
    (error) => /занята/.test(error.message) || blockedByGit(error),
  );
  fs.writeFileSync(path.join(queueDir, 'current.json'), 'null');
  const activeGit = spawn('git', ['-C', clean, 'hash-object', '--stdin'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(indexLockStatus(clean).gitProcesses.some((p) => p.pid === activeGit.pid));
    assert.throws(() => recoverIndexLock(clean, queueDir), /старой/);
  } finally {
    activeGit.stdin.end();
    await new Promise((resolve) => activeGit.once('close', resolve));
  }
  // В hooks родительский Git жив, в CI свободный checkout восстанавливается.
  try {
    const repaired = recoverIndexLock(clean, queueDir);
    assert.ok(fs.existsSync(repaired.backup));
    assert.equal(repaired.runtime.ok, true);
  } catch (error) {
    assert.ok(blockedByGit(error), error.message);
    assert.ok(fs.existsSync(path.join(clean, '.git/index.lock')));
  }

  const snapshots = {
    'snapshot-A': manifest,
    'snapshot-B': { ...manifest, id: 'snapshot-B' },
  };
  let currentSnapshot = 'snapshot-A';
  const apiServer = createServer((req, res) => {
    if (req.url.startsWith('/blobs/')) {
      res.end(bytes);
      return;
    }
    const value = req.url === '/pack/current' ? snapshots[currentSnapshot] : snapshots[req.url.split('/').at(-1)];
    res.writeHead(value ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value ?? { error: 'нет снимка' }));
  });
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  try {
    const srv = {
      url: `http://127.0.0.1:${apiServer.address().port}`,
      token: 'fixture',
    };
    const server = { TFC_PACK_URL: srv.url, TFC_PACK_TOKEN: srv.token };
    const atSubmit = await selectSnapshot([], null, server);
    currentSnapshot = 'snapshot-B';
    assert.equal((await selectSnapshot([], null, server)).id, 'snapshot-B');
    assert.equal((await selectSnapshot([{ snapshot: atSubmit }], null, server)).id, 'snapshot-A');
    const fetched = path.join(temp, 'fetched');
    await fetchPack({ into: fetched, snapshot: atSubmit.id, srv });
    assert.equal(verifySnapshot(fetched, atSubmit), true);
    const seeded = path.join(temp, 'seeded');
    await fetchPack({
      into: seeded,
      snapshot: atSubmit.id,
      manifest: atSubmit.manifest,
      srv: { url: 'http://127.0.0.1:1', token: 'offline' },
      seedRoot: fetched,
      copySeeds: true,
    });
    assert.equal(verifySnapshot(seeded, atSubmit), true);
    fs.writeFileSync(path.join(fetched, 'mods/a.jar'), 'изменён общий кеш');
    assert.equal(verifySnapshot(seeded, atSubmit), true);
    await assert.rejects(fetchPack({ into: path.join(temp, 'missing'), snapshot: 'missing', srv }), /404/);
  } finally {
    await new Promise((resolve) => apiServer.close(resolve));
  }
  const snapshotDir = path.join(temp, 'pinned-pack');
  fs.mkdirSync(path.join(snapshotDir, 'mods'), { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, 'mods/a.jar'), bytes);
  fs.writeFileSync(path.join(snapshotDir, '.tfc-fetch.json'), JSON.stringify({ snapshot: pinned.id }));
  fs.writeFileSync(path.join(snapshotDir, '.tfc-manifest.json'), JSON.stringify(pinned.manifest));
  assert.equal(verifySnapshot(snapshotDir, pinned), true);
  fs.writeFileSync(path.join(snapshotDir, 'mods/a.jar'), 'changed');
  assert.equal(verifySnapshot(snapshotDir, pinned), false);
  fs.writeFileSync(path.join(snapshotDir, 'mods/a.jar'), bytes);
  fs.mkdirSync(path.join(snapshotDir, 'config'));
  fs.writeFileSync(path.join(snapshotDir, 'config/stale'), 'old root');
  assert.equal(verifySnapshot(snapshotDir, pinned), false);
  assert.equal((await selectSnapshot([{ id: 'source', snapshot: pinned }], null)).id, 'snapshot-A');
  await assert.rejects(selectSnapshot([{ id: 'legacy' }], null), /нет закреплённого/);
  await assert.rejects(selectSnapshot([{ id: 'source', snapshot: pinned }], 'snapshot-B'), /разные снимки/);
  for (const host of [
    'master@100.109.147.20',
    'master@home-server',
    'master@fd7a:115c:a1e0::d31:9315',
    'master@[fd7a:115c:a1e0::d31:9315]',
  ]) {
    const args = transferArgs([`${host}:/remote/path with spaces/`, '/local path/'], host);
    assert.equal(args.at(-2), "tfc-stand-transfer:'/remote/path with spaces/'");
    assert.ok(args[2].includes('HostName='));
    assert.ok(args[2].includes('StrictHostKeyChecking=yes'));
  }
  assert.equal(menuFrameReady('ScreenCustomizationLayer registered: title_screen'), false);
  assert.equal(
    menuFrameReady('TFC MENU PROBE APPLIED render-return\nTFC MENU FRAME 9000\nTFC MENU FRAME 10000', 11000),
    true,
  );
  assert.equal(
    menuFrameReady('TFC MENU PROBE APPLIED render-return\nTFC MENU FRAME 9000\nTFC MENU FRAME 10000', 16000),
    false,
  );
  assert.equal(
    menuFrameReady('TFC MENU PROBE APPLIED render-return\nTFC MENU FRAME 9000\nTFC MENU BLOCKED 10000', 11000),
    false,
  );
  const codeBundle = freezeCode(root);
  try {
    const installed = path.join(temp, 'runtime');
    const info = installCode(codeBundle.dir, installed, root);
    assert.equal(info.source, 'worktree');
    verifyCode(installed, info, root);
    const deps = path.join(temp, 'changed-dependencies');
    fs.mkdirSync(deps);
    fs.writeFileSync(path.join(deps, 'package-lock.json'), 'changed');
    assert.throws(() => verifyCode(installed, info, deps), /Зависимости стенда изменились/);
    const codeFile = codeBundle.manifest.layout === 'standalone' ? 'client-stand.mjs' : 'scripts/client-stand.mjs';
    assert.ok(fs.existsSync(path.join(installed, codeFile)));
    fs.appendFileSync(path.join(codeBundle.dir, codeFile), '//changed');
    assert.throws(() => installCode(codeBundle.dir, path.join(temp, 'bad-runtime'), root), /Изменились исходники/);
  } finally {
    fs.rmSync(codeBundle.dir, { recursive: true, force: true });
  }
  git(checkout, 'remote', 'set-url', 'origin', path.join(temp, 'missing.git'));
  assert.equal(runtimeStatus(checkout, { refresh: true }).ok, false);

  // Манифест установки самостоятельного worker: профиль, target, очередь frontend и дистрибутивы.
  const home = path.join(temp, 'stand-home');
  const base = path.join(home, 'tfc-stand/base');
  fs.mkdirSync(path.join(home, 'tfc-stand/queue'), { recursive: true });
  fs.mkdirSync(path.join(base, 'queue'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config/tfc'), { recursive: true });
  fs.mkdirSync(path.join(temp, 'fake-java/bin'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'fake-java/bin/java'), 'java\n');
  const targetFile = path.join(home, '.config/tfc/minecraft-stand-target.json');
  const target = {
    kind: 'local',
    socket: path.join(base, 'queue/worker.sock'),
    storeRoot: path.join(base, 'queue/store'),
  };
  fs.writeFileSync(targetFile, JSON.stringify(target));
  const profileFile = path.join(home, 'tfc-stand/standalone-profile.json');
  fs.writeFileSync(
    profileFile,
    JSON.stringify({
      storeRoot: target.storeRoot,
      outputRoot: path.join(home, 'tfc-stand/queue/standalone'),
      environment: {
        java: { version: '21', distribution: { sha256: 'a'.repeat(64) } },
      },
      runnerRoot: '/old/release',
      identity: { version: '0.0.1', sha256: 'c'.repeat(64) },
    }),
  );
  const archive = path.join(temp, 'minecraft-stand-9.9.9.tar.gz');
  fs.writeFileSync(archive, 'fixture');
  const installOptions = {
    profile: profileFile,
    target: targetFile,
    archive,
    sha256: 'b'.repeat(64),
    java: false,
    distribution: [`java21=${path.join(temp, 'fake-java')}`],
    paths: {
      installRoot: path.join(temp, 'install'),
      unit: path.join(temp, 'unit.service'),
      service: 'minecraft-stand-test.service',
      legacyQueue: path.join(home, 'tfc-stand/queue'),
    },
  };
  const installManifest = await buildManifest(installOptions);
  assert.equal(installManifest.schemaVersion, 1);
  assert.equal(installManifest.service.root, path.join(base, 'queue'));
  assert.equal(installManifest.service.socket, target.socket);
  assert.equal(installManifest.service.unitPath, path.join(temp, 'unit.service'));
  assert.equal(installManifest.service.name, 'minecraft-stand-test.service');
  assert.equal(installManifest.service.activate, undefined);
  assert.equal(installManifest.worker.path, path.join(base, 'worker.json'));
  assert.deepEqual(
    installManifest.queues.map((item) => item.id),
    ['sdk', 'frontend'],
  );
  assert.equal(installManifest.queues[1].root, path.join(home, 'tfc-stand/queue'));
  assert.equal(installManifest.distributions.length, 1);
  assert.equal(installManifest.distributions[0].id, 'java21');
  // Профиль: значения сохраняются, runnerRoot и identity задаёт установка.
  assert.equal(installManifest.profile.values.runnerRoot, undefined);
  assert.equal(installManifest.profile.values.identity, undefined);
  assert.equal(installManifest.profile.values.environment.java.version, '21');
  assert.equal(installManifest.profile.runnerRoot, true);
  assert.equal(installManifest.profile.identity, true);
  assert.equal(installManifest.target.values.socket, target.socket);
  await assert.rejects(
    buildManifest({
      profile: profileFile,
      target: targetFile,
      archive,
      sha256: 'не-hex',
      java: false,
    }),
    /--sha256/,
  );

  // Drop-in сетевой изоляции: systemd перекрывает им ExecStart, поэтому установка ведёт его вместе с выпуском.
  // Ядро стенда должно уметь drop-in'ы: старое проигнорировало бы их молча и оставило службу на старом коде.
  assert.equal(typeof provision.dropInDirectory, 'function');
  assert.equal(installManifest.service.dropIns, undefined);
  const dropIn = path.join(temp, 'unit.service.d', 'network.conf');
  fs.mkdirSync(path.dirname(dropIn), { recursive: true });
  fs.writeFileSync(dropIn, '[Service]\nExecStart=\nExecStart=/bin/true\n');
  const withDropIn = await buildManifest(installOptions);
  assert.deepEqual(withDropIn.service.dropIns, [{ path: dropIn }]);
  // Без готового drop-in обёртка создаёт его: команда запуска под bwrap, {cli} — путь к коду выпуска.
  const freshUnit = path.join(temp, 'fresh', 'unit.service');
  const wrapper = path.join(temp, 'stand-netns.mjs');
  fs.writeFileSync(wrapper, '// фикстура\n');
  const withWrapper = await buildManifest({
    ...installOptions,
    netnsWrapper: wrapper,
    paths: { ...installOptions.paths, unit: freshUnit },
  });
  assert.equal(withWrapper.service.dropIns.length, 1);
  assert.equal(withWrapper.service.dropIns[0].path, path.join(temp, 'fresh', 'unit.service.d', 'network.conf'));
  assert.ok(withWrapper.service.dropIns[0].command.includes(wrapper));
  assert.ok(withWrapper.service.dropIns[0].command.includes('{cli}'));
  assert.ok(withWrapper.service.dropIns[0].command.includes(path.join(base, 'queue')));
  // Обёртка на хосте — признак изолированного worker: drop-in создаётся и без явного пути.
  const withHostWrapper = await buildManifest({
    ...installOptions,
    paths: {
      ...installOptions.paths,
      unit: freshUnit,
      netnsWrapper: wrapper,
    },
  });
  assert.equal(withHostWrapper.service.dropIns.length, 1);
  assert.ok(withHostWrapper.service.dropIns[0].command.includes(wrapper));

  // Ответ самостоятельного worker: свой job, чужое занятие стенда и недоступный worker (мост без worker).
  const workerIdentity = { version: '0.10.0', sha256: 'd'.repeat(64) };
  assert.match(declarationsText({ identity: workerIdentity, jobs: [] }), /Стенд свободен/);
  assert.match(
    declarationsText({
      identity: workerIdentity,
      current: 'stand-1',
      jobs: [],
    }),
    /Идёт stand-1/,
  );
  assert.match(declarationsText({ identity: workerIdentity, busy: true, jobs: [] }), /Стенд занят другим заданием/);
  assert.match(declarationsText({ identity: null, jobs: [] }), /недоступен/);

  // Мост отправителя: адаптер TFC через target kind=bridge — свои задания, чужие задания, недоступный мост.
  const bridgeToken = 'ocworker-token-0123456789abcdef0123456789abcdef';
  const otherBridgeToken = 'other-token-fedcba9876543210fedcba9876543210';
  const stack = path.join(temp, 'bridge-stack');
  const workerSocket = path.join(stack, 'worker.sock');
  const bridgeSocket = path.join(stack, 'bridge.sock');
  fs.mkdirSync(path.join(stack, 'worker'), { recursive: true });
  const services = [];
  const stopService = async (service) => {
    service.controller.abort(new Error('стоп службы'));
    await service.promise.catch(() => {});
    fs.rmSync(service.socket, { force: true });
  };
  const waitFor = async (probe) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      try {
        if (await probe()) return;
      } catch {
        /* Служба ещё слушает socket. */
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Служба моста не поднялась');
  };
  const savedTarget = process.env.TFC_STAND_TARGET;
  const savedCache = process.env.TFC_STAND_CACHE;
  try {
    const workerController = new AbortController();
    const workerPromise = serveQueue({
      root: path.join(stack, 'worker'),
      socket: workerSocket,
      worker: { memoryMiB: 128, capabilities: [] },
      signal: workerController.signal,
    });
    services.push({
      controller: workerController,
      promise: workerPromise,
      socket: workerSocket,
    });
    await waitFor(async () => (await workerRequest(workerSocket, { path: '/health' })).ready);
    const bridgeController = new AbortController();
    const bridgePromise = serveBridge({
      root: path.join(stack, 'bridge'),
      socket: bridgeSocket,
      workerSocket,
      peers: {
        ocworker: { token: bridgeToken },
        other: { token: otherBridgeToken },
      },
      signal: bridgeController.signal,
    });
    services.push({
      controller: bridgeController,
      promise: bridgePromise,
      socket: bridgeSocket,
    });
    await waitFor(
      async () =>
        (
          await bridgeRequest(bridgeSocket, {
            path: '/bridge/health',
            token: bridgeToken,
          })
        ).protocolVersion,
    );

    const targetFile = path.join(stack, 'target.json');
    fs.writeFileSync(
      targetFile,
      JSON.stringify({
        kind: 'bridge',
        socket: bridgeSocket,
        token: bridgeToken,
      }),
    );
    const otherTargetFile = path.join(stack, 'target-other.json');
    fs.writeFileSync(
      otherTargetFile,
      JSON.stringify({
        kind: 'bridge',
        socket: bridgeSocket,
        token: otherBridgeToken,
      }),
    );
    process.env.TFC_STAND_TARGET = targetFile;
    process.env.TFC_STAND_CACHE = path.join(stack, 'cache');

    // Фикстура задания: настоящий runner и очередь, вместо игры — shell-скрипт.
    const fixture = path.join(stack, 'fixture');
    fs.mkdirSync(path.join(fixture, 'java', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'pack'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'candidate'), { recursive: true });
    fs.writeFileSync(
      path.join(fixture, 'java', 'bin', 'java'),
      '#!/bin/sh\n/bin/mkdir -p logs\nprintf "BRIDGE LINE\\n" > logs/latest.log\n',
    );
    fs.chmodSync(path.join(fixture, 'java', 'bin', 'java'), 0o755);
    const tree = { directory: path.join(fixture, 'pack') };
    const specFile = path.join(fixture, 'stand.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        schemaVersion: 1,
        id: 'fixture-bridge',
        basePack: tree,
        candidate: { directory: path.join(fixture, 'candidate') },
        environment: {
          minecraft: { version: 'fixture', distribution: tree },
          loader: { version: 'fixture', distribution: tree },
          java: {
            version: 'fixture',
            distribution: { directory: path.join(fixture, 'java') },
          },
        },
        resources: { memoryMiB: 64, capabilities: [] },
        limits: { prepareSeconds: 30, totalSeconds: 60 },
        steps: [
          {
            id: 'server',
            kind: 'server',
            backend: 'jvm',
            after: [],
            timeoutSeconds: 20,
            launch: { args: [] },
            checks: [{ id: 'exit', type: 'process-exit' }],
            artifacts: ['logs'],
          },
        ],
      }),
    );

    const submitted = await submitDeclaration(specFile, {
      key: 'smoke-bridge',
      by: 'OpenCode',
    });
    assert.match(submitted.id, /^stand-/);
    const compact = await waitDeclaration(submitted.id, { timeout: 30 });
    assert.equal(compact.view.reason, 'final');
    assert.equal(compact.resultMode, 'compact');
    assert.ok(fs.existsSync(path.join(compact.local, 'result.json')));
    assert.ok(!fs.existsSync(path.join(compact.local, 'server', 'logs', 'latest.log')));
    const final = await waitDeclaration(submitted.id, {
      timeout: 0,
      resultMode: 'full',
    });
    assert.equal(final.view.reason, 'final');
    assert.equal(final.view.job.state, 'done');
    // Пути worker отправителю не раскрываются, результаты приходят файлами.
    assert.equal(final.view.job.output, undefined);
    assert.match(fs.readFileSync(path.join(final.local, 'server', 'logs', 'latest.log'), 'utf8'), /BRIDGE LINE/);
    const own = await listDeclarations();
    assert.equal(own.jobs.length, 1);
    assert.equal(own.jobs[0].id, submitted.id);
    assert.match(declarationsText(own), /Самостоятельный worker/);
    assert.match(
      (await logDeclaration(submitted.id, { source: 'latest', step: 'server' })).lines.join('\n'),
      /BRIDGE LINE/,
    );
    assert.equal((await cancelDeclaration(submitted.id)).state, 'done');

    // Режим моста (stand-bridge.mjs): обычные submit/wait/list/log/cancel без SSH — запись у отправителя, задание в
    // worker, результаты в прежнем виде; шаги с зависимостями уходят после приёмки прошлого шага.
    const saved = {};
    for (const name of ['TFC_STAND_RESULTS', 'TFC_PACK_URL', 'TFC_PACK_TOKEN']) saved[name] = process.env[name];
    const packBytes = Buffer.from('bridge mode pack fixture');
    const packApi = createServer((req, res) => {
      if (req.url.startsWith('/blobs/')) return res.end(packBytes);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'snapshot-bridge',
          files: [
            {
              path: 'mods/a.jar',
              size: packBytes.length,
              sha256: createHash('sha256').update(packBytes).digest('hex'),
            },
          ],
        }),
      );
    });
    await new Promise((resolve) => packApi.listen(0, '127.0.0.1', resolve));
    // Фикстуры вместо игры: пишут журнал и мир (как сервер с --save-world), долго работают либо падают
    const javaFixture = (name, script) => {
      const dir = path.join(stack, `fixture-${name}`, 'java', 'bin');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'java'), `#!/bin/sh\n${script}`);
      fs.chmodSync(path.join(dir, 'java'), 0o755);
      return path.join(stack, `fixture-${name}`, 'java');
    };
    const worldJava = javaFixture(
      'world',
      '/bin/mkdir -p logs world\nprintf "MODE LINE\\n" > logs/latest.log\nprintf "level\\n" > world/level.dat\n',
    );
    const failJava = javaFixture('fail', 'exit 3\n');
    const slowJava = javaFixture(
      'slow',
      '/bin/sleep 3\n/bin/mkdir -p logs world\nprintf "SLOW LINE\\n" > logs/latest.log\nprintf "level\\n" > world/level.dat\n',
    );
    const results = path.join(stack, 'queue');
    /** Замороженная декларация в записи задания — вместо prepareStandalone: здесь проверяем транспорт и записи */
    const freezeFixture = async (id, { worldSource = null, java = worldJava } = {}) => {
      const frozen = await freezeJob(
        {
          schemaVersion: 1,
          id: 'fixture-bridge-mode',
          basePack: tree,
          candidate: { directory: path.join(fixture, 'candidate') },
          environment: {
            minecraft: { version: 'fixture', distribution: tree },
            loader: { version: 'fixture', distribution: tree },
            java: { version: 'fixture', distribution: { directory: java } },
          },
          resources: { memoryMiB: 64, capabilities: [] },
          limits: { prepareSeconds: 30, totalSeconds: 60 },
          steps: [
            {
              id: 'server',
              kind: 'server',
              backend: 'jvm',
              after: [],
              timeoutSeconds: 20,
              launch: { args: [] },
              checks: [{ id: 'exit', type: 'process-exit' }],
              artifacts: ['logs', 'world'],
              ...(worldSource
                ? {
                    world: {
                      input: {
                        directory: path.join(results, worldSource, 'world'),
                      },
                    },
                  }
                : {}),
            },
          ],
        },
        new ArtifactStore(path.join(results, 'store')),
        { base: fixture },
      );
      const directory = path.join(results, 'jobs', id, 'standalone');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'prepared.json'),
        JSON.stringify({
          frozen,
          metadata: {
            kind: 'server',
            mods: [],
            world: null,
            scene: null,
            gameShots: [],
            worldSource,
            snapshot: 'snapshot-bridge',
          },
          directory,
          profile: await bridge.senderProfile(),
        }),
      );
    };
    try {
      process.env.TFC_STAND_RESULTS = results;
      process.env.TFC_PACK_URL = `http://127.0.0.1:${packApi.address().port}`;
      process.env.TFC_PACK_TOKEN = 'fixture';
      process.env.TFC_STAND_TARGET = targetFile;

      // Без профиля владельца рядом с target-файлом — отказ с путём к файлу; обновление очереди — не его дело
      await assert.rejects(() => remote.submit('server', []), /Стенд через мост недоступен: .*нужен профиль стенда/);
      const noProfile = await remote.runtimeStatusRemote();
      assert.equal(noProfile.ok, false);
      assert.match(remote.runtimeText(noProfile), /НЕДОСТУПЕН[\s\S]*нужен профиль стенда/);
      await assert.rejects(() => remote.updateRuntimeRemote(), /Под мостом обновлять нечего/);

      fs.writeFileSync(
        path.join(stack, 'stand-bridge-profile.json'),
        JSON.stringify({
          environment: {
            java: {
              version: 'fixture',
              distribution: { sha256: 'a'.repeat(64) },
            },
            minecraft: {
              version: 'fixture',
              distribution: { sha256: 'b'.repeat(64) },
            },
            loader: {
              version: 'fixture',
              distribution: { sha256: 'c'.repeat(64) },
            },
          },
        }),
      );
      const ready = await remote.runtimeStatusRemote();
      assert.equal(ready.ok, true, ready.error);
      assert.match(remote.runtimeText(ready), /Стенд через мост отправителя: worker .+: готов/);

      // Поставилось через мост, дождались, результаты — в прежнем виде
      const first = await bridge.recordJob('server', [], {
        note: 'режим моста',
        by: 'OpenCode',
      });
      await freezeFixture(first.id);
      const compact = await remote.waitJob(first.id, { timeout: 60 });
      assert.equal(compact.resultMode, 'compact');
      assert.ok(fs.existsSync(path.join(compact.local, 'result.json')));
      assert.ok(!fs.existsSync(path.join(compact.local, 'latest.log')));
      assert.ok(!fs.existsSync(path.join(compact.local, 'world', 'level.dat')));
      assert.match((await remote.jobLog(first.id, { source: 'latest' })).lines.join('\n'), /MODE LINE/);
      assert.ok(!fs.existsSync(path.join(compact.local, 'latest.log')), 'stand_log не скачивает полный результат');
      const done = await remote.waitJob(first.id, {
        timeout: 0,
        resultMode: 'acceptance',
      });
      assert.equal(done.view.reason, 'final');
      assert.equal(done.view.job.state, 'done');
      const summary = (r) => fs.readFileSync(path.join(r.local, 'summary.txt'), 'utf8');
      assert.equal(done.view.job.ok, true, summary(done));
      assert.match(fs.readFileSync(path.join(done.local, 'latest.log'), 'utf8'), /MODE LINE/);
      // Дерево world транспорт SDK не отдаёт: режим моста запрашивает его явно (--save-world → --world-job)
      assert.equal(fs.readFileSync(path.join(done.local, 'world', 'level.dat'), 'utf8'), 'level\n');
      assert.equal(done.view.job.world, path.join(done.local, 'world'));
      assert.match(remote.viewText(done), /Закреплённый снимок: snapshot-bridge[\s\S]*Приёмка: ПРОЙДЕНА/);
      assert.match(remote.viewText(done), /Результаты: /);
      assert.match(done.view.events.map((e) => e.text).join('\n'), /конец прогона/);
      assert.match((await remote.jobLog(first.id, { source: 'latest' })).lines.join('\n'), /MODE LINE/);
      const listed = remote.listText(await remote.listJobs());
      assert.match(listed, /Стенд через мост отправителя: worker .+: готов/);
      assert.match(listed, new RegExp(`${first.id}\\s+готово\\s+серверный\\s+OpenCode`));

      // Мост принял POST, ответ потерялся, а первая сверка не видит задания.
      // Второй wait обязан найти его по исходному ключу без новой отправки.
      const relaySocket = path.join(stack, 'relay.sock');
      const relayTarget = path.join(stack, 'relay.json');
      fs.writeFileSync(
        relayTarget,
        JSON.stringify({
          kind: 'bridge',
          socket: relaySocket,
          token: bridgeToken,
        }),
      );
      let onHealth;
      let posts = 0,
        hidden = true;
      const relay = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/bridge/jobs' && hidden) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"jobs":[]}');
          return;
        }
        const submit = req.method === 'POST' && req.url === '/bridge/jobs';
        if (submit) posts++;
        const forward = request(
          {
            socketPath: bridgeSocket,
            path: req.url,
            headers: req.headers,
            method: req.method,
            agent: false,
          },
          (up) => {
            if (submit) {
              up.resume();
              up.on('end', () => res.destroy());
            } else {
              if (req.url === '/bridge/health' && onHealth) {
                const release = onHealth;
                onHealth = null;
                release().then(
                  () => {
                    res.writeHead(up.statusCode, up.headers);
                    up.pipe(res);
                  },
                  () => res.destroy(),
                );
                return;
              }
              res.writeHead(up.statusCode, up.headers);
              up.pipe(res);
            }
          },
        );
        forward.on('error', () => res.destroy());
        req.pipe(forward);
      });
      await new Promise((resolve) => relay.listen(relaySocket, resolve));
      try {
        process.env.TFC_STAND_TARGET = relayTarget;
        const raced = await bridge.recordJob('server', [], {
          note: 'отмена во время подготовки',
          by: 'OpenCode',
        });
        await freezeFixture(raced.id);
        let cancellation;
        onHealth = async () => {
          fs.writeFileSync(path.join(results, 'jobs', raced.id, 'claim-launch', 'at'), String(Date.now() - 31 * 60000));
          cancellation = await bridge.cancelJob(raced.id);
        };
        const stopped = await bridge.waitJob(raced.id, { timeout: 0 });
        assert.equal(cancellation?.state, 'cancelled');
        assert.equal(stopped.view.job.state, 'cancelled');
        assert.equal(stopped.view.job.standaloneId, null);
        assert.equal(posts, 0);
        const lost = await bridge.recordJob('server', [], {
          note: 'потерянный ответ',
          by: 'OpenCode',
        });
        await freezeFixture(lost.id);
        await assert.rejects(bridge.waitJob(lost.id, { timeout: 0 }), /постановка не подтверждена/);
        assert.equal(posts, 1);
        await assert.rejects(bridge.cancelJob(lost.id), /постановка не подтверждена/);
        await assert.rejects(bridge.recordJob('server', [], { retryOf: lost.id }), /окончательно/);
        hidden = false;
        const recovered = await bridge.waitJob(lost.id, { timeout: 60 });
        assert.equal(recovered.view.job.ok, true);
        const owned = await bridgeRequest(bridgeSocket, {
          path: '/bridge/jobs',
          token: bridgeToken,
        });
        assert.deepEqual(
          owned.jobs.filter((j) => j.note === 'потерянный ответ').map((j) => j.id),
          [recovered.view.job.standaloneId],
        );
        assert.equal(posts, 1);
      } finally {
        process.env.TFC_STAND_TARGET = targetFile;
        await new Promise((resolve) => relay.close(resolve));
      }

      // Идущее задание: ожидание без итога отвечает ходом (результатов ещё нет), а шаг после него — держится
      const slow = await bridge.recordJob('server', [], {
        note: 'медленное',
        by: 'OpenCode',
      });
      await freezeFixture(slow.id, { java: slowJava });
      const running = await remote.waitJob(slow.id, { timeout: 0 });
      assert.equal(running.view.reason, 'timeout');
      assert.equal(running.local, null);
      assert.match(remote.viewText(running), /Ждать дальше: stand_wait id=/);
      const held = await bridge.recordJob('server', [], {
        after: slow.id,
        note: 'после медленного',
        by: 'OpenCode',
      });
      const waitingStep = await remote.waitJob(held.id, { timeout: 0 });
      assert.equal(waitingStep.view.reason, 'timeout');
      assert.equal(waitingStep.view.job.standaloneId, null);
      const slowDone = await remote.waitJob(slow.id, { timeout: 60 });
      assert.equal(slowDone.view.job.ok, true, remote.viewText(slowDone));

      // Шаг с --world-job не уходит в worker, пока мир прошлого шага не принят; затем — на его мире
      const step = await remote.submit('server', ['--world-job', first.id], {
        note: 'рестарт на мире',
        by: 'OpenCode',
      });
      assert.equal(step.position, null);
      assert.equal((await bridge.listJobs()).jobs.find((j) => j.id === step.id).standaloneId, null);
      await freezeFixture(step.id, { worldSource: first.id });
      const restarted = await remote.waitJob(step.id, { timeout: 60 });
      assert.equal(restarted.view.job.ok, true, summary(restarted));
      assert.match(summary(restarted), new RegExp(`мир: копия ${first.id}`));

      // Непринятое прошлое задание снимает следующий шаг без постановки в worker
      const failed = await bridge.recordJob('server', [], {
        note: 'провальный',
        by: 'OpenCode',
      });
      await freezeFixture(failed.id, { java: failJava });
      const bad = await remote.waitJob(failed.id, { timeout: 60 });
      assert.equal(bad.view.job.state, 'done');
      assert.equal(bad.view.job.ok, false);
      const next = await remote.submit('server', [], {
        after: failed.id,
        note: 'после провала',
        by: 'OpenCode',
      });
      const dropped = await remote.waitJob(next.id, { timeout: 30 });
      assert.equal(dropped.view.job.state, 'cancelled');
      assert.match(dropped.view.job.error, new RegExp(`предыдущее задание ${failed.id} не прошло \\(done, код 1\\)`));
      assert.equal(dropped.view.job.standaloneId, null);

      // Ждущий своего шага снимается до запуска; недоступный мост — причина текстом, а не ошибка Node
      assert.equal((await remote.cancelJob(held.id)).state, 'cancelled');
      assert.equal((await remote.jobLog(held.id, { source: 'latest' })).available, false);
      const unreachable = path.join(stack, 'target-unreachable.json');
      fs.writeFileSync(
        unreachable,
        JSON.stringify({
          kind: 'bridge',
          socket: path.join(stack, 'нет.sock'),
          token: bridgeToken,
        }),
      );
      process.env.TFC_STAND_TARGET = unreachable;
      const away = await remote.runtimeStatusRemote();
      assert.equal(away.ok, false);
      assert.match(remote.runtimeText(away), /Мост отправителя недоступен/);
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      await new Promise((resolve) => packApi.close(resolve));
    }

    // Чужой отправитель: своих заданий нет, чужое задание недоступно.
    process.env.TFC_STAND_TARGET = otherTargetFile;
    assert.equal((await listDeclarations()).jobs.length, 0);
    await assert.rejects(() => logDeclaration(submitted.id, {}), /не найдено или принадлежит/);
    await assert.rejects(() => cancelDeclaration(submitted.id), /не найдено или принадлежит/);

    // Мост не запущен: сообщение на русском, а не ошибка Node.
    const missingTarget = path.join(stack, 'target-missing.json');
    fs.writeFileSync(
      missingTarget,
      JSON.stringify({
        kind: 'bridge',
        socket: path.join(stack, 'нет.sock'),
        token: bridgeToken,
      }),
    );
    process.env.TFC_STAND_TARGET = missingTarget;
    await assert.rejects(() => listDeclarations(), /Мост отправителя недоступен/);
  } finally {
    if (savedTarget === undefined) delete process.env.TFC_STAND_TARGET;
    else process.env.TFC_STAND_TARGET = savedTarget;
    if (savedCache === undefined) delete process.env.TFC_STAND_CACHE;
    else process.env.TFC_STAND_CACHE = savedCache;
    while (services.length) await stopService(services.pop());
  }

  console.log(
    'Стенд smoke: MCP initialize/list/item_get, API очереди, scene+world, отрицательные вердикты, совместимость профиля, манифест установки worker, ответы самостоятельного worker, мост отправителя, режим моста — OK',
  );
} finally {
  child?.kill();
  if (frozen) fs.rmSync(frozen.dir, { recursive: true, force: true });
  fs.rmSync(temp, { recursive: true, force: true });
}
