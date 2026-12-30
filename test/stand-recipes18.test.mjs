import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { digest } from '@tfc/minecraft-stand/passport';
import { sourceRecipes, receiveRecipes } from '../stand-recipes18.mjs';

const runner = { version: '0.13.1', sha256: '04051d5b408e4fad9c8c396af001bbc5d81172706f77b10e810c5f856ae2d0ca' };
const id = '20300101-000000-abcd';
const supported = await import('@tfc/minecraft-stand/artifact-v1').then(
  () => true,
  () => false,
);
if (!supported)
  test('Старый SDK не разрешает экспорт', async () => {
    await assert.rejects(
      receiveRecipes('.', id, () => assert.fail()),
      /unsupported/,
    );
  });
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tfc-recipes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'jobs', id);
  const base = path.join(dir, 'standalone/legacy');
  const logs = path.join(base, 'logs');
  const local = path.join(root, 'sender');
  await fs.mkdir(logs, { recursive: true });
  await fs.mkdir(path.join(dir, 'standalone/results'));
  const file = path.join(logs, 'frontier-recipes18.jsonl.gz');
  const bytes = gzipSync(JSON.stringify({ kind: 'recipe', payload: randomBytes(120000).toString('hex') }) + '\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const marker =
    '[01Jan2030 00:01:00] [Server thread/INFO] [STDOUT/]: [frontier.devtest.MarketRecipes18:lambda$register$0:38]: FRONTIER RECIPES18 OBSERVED recipes=1 items=1 fluids=2 blocks=3 codecErrors=0 previewErrors=0 size=' +
    bytes.length +
    ' sha256=' +
    sha256 +
    '\n';
  const log = path.join(logs, 'latest.log');
  await fs.writeFile(log, marker);
  await fs.writeFile(file, bytes);
  const grant = {
    uid: process.getuid(),
    start: Date.now() - 2000,
    end: Date.now() + 60000,
    note: 'FR18-12345678 frontier-recipes18',
    jars: [1, 2, 3, 4, 5].map((n) => digest(n)),
  };
  const candidate = {
    schemaVersion: 1,
    type: 'tree',
    files: grant.jars.map((sha256, i) => ({ path: 'mods/' + i + '.jar', sha256, size: 12, executable: false })),
  };
  const step = {
    kind: 'server',
    id: 'server',
    backend: 'minecraft-server',
    artifacts: ['logs'],
    server: { properties: { 'level-type': 'minecraft\\:flat' } },
    adapters: [{ name: 'rcon', options: { commands: ['sleep 10', 'frontier-recipes18'] } }],
  };
  const spec = {
    runner,
    environment: { loader: { version: 'neoforge-21.1.251' } },
    steps: [step],
    candidate: { sha256: digest(candidate) },
  };
  const ref = { sha256: digest(spec) };
  const queue = {
    worker: runner,
    key: digest({ directory: path.join(dir, 'standalone'), ref }),
    id: 'stand-' + randomUUID(),
    ref,
    state: 'done',
    verdict: 'passed',
    runId: 'tfc-profile-' + randomUUID(),
  };
  const passport = { runner, worker: runner, runId: queue.runId, job: ref, candidate: spec.candidate };
  const result = {
    runId: queue.runId,
    job: ref,
    inputs: { sha256: digest(passport) },
    verdict: 'passed',
    steps: [{ step: 'server', result: { verdict: 'passed' } }],
  };
  const job = {
    id,
    kind: 'server',
    state: 'done',
    ok: true,
    code: 0,
    runtime: { standalone: true, identity: runner },
    snapshot: {
      id: '20261117-180033-6dff',
      sha256: '283e8d5ce472bfddc661acf3f578a41609c4e33fc132500b810df41dc1fe3029',
    },
    note: grant.note,
    createdAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    result: base,
    passport: result.inputs,
  };
  const save = (name, data) => fs.writeFile(path.join(dir, name), JSON.stringify(data));
  for (const [name, value] of Object.entries({
    'job.json': job,
    'result.json': { ...result, tfcJob: id },
    'standalone/declaration.json': spec,
    'standalone/legacy/candidate-manifest.json': candidate,
    'standalone/submitted.json': { job: queue },
    'standalone/results/queue-job.json': queue,
    'standalone/legacy/passport.json': passport,
    'standalone/legacy/result.json': result,
  }))
    await save(name, value);
  const request = async ([cmd, ...args]) => {
    assert.equal(cmd, 'recipes18');
    return sourceRecipes(root, args, grant);
  };
  return {
    root,
    grant,
    bytes,
    file,
    log,
    marker,
    local,
    job,
    spec,
    save,
    request,
    logs,
    dir,
    passport,
    result,
    candidate,
  };
}

if (supported) {
  test('Фактическая раскладка finishStandalone и закреплённые версии runner', async (t) => {
    const f = await fixture(t);
    const { ArtifactStore } = await import('@tfc/minecraft-stand/store');
    const { finishStandalone } = await import('../stand-execute.mjs');
    const directory = path.join(f.dir, 'standalone');
    const output = path.join(directory, 'results');
    const storeRoot = path.join(f.root, 'store');
    const store = new ArtifactStore(storeRoot);
    await store.putJSON(f.candidate);
    await fs.mkdir(path.join(output, 'server'), { recursive: true });
    await fs.rename(f.logs, path.join(output, 'server', 'logs'));
    await fs.rename(f.job.result, f.job.result + '-old');
    await f.save('standalone/results/passport.json', f.passport);
    await f.save('standalone/results/result.json', f.result);
    const finished = await finishStandalone(
      {
        directory,
        profile: { storeRoot, identity: runner },
        frozen: { job: f.spec },
        metadata: { kind: 'server', mods: f.candidate.files.map((file) => path.basename(file.path)) },
      },
      { output, result: f.result },
      0,
    );
    assert.equal(finished.out, f.job.result);
    assert.equal(finished.ok, true);
    const got = await receiveRecipes(f.local, id, f.request);
    assert.deepEqual(await fs.readFile(got.local), f.bytes);
    await f.save('job.json', { ...f.job, runtime: { standalone: true, identity: { ...runner, version: '0.14.0' } } });
    await assert.rejects(f.request(['recipes18', id]));
  });
  test('Адресное чтение, потеря ответа, восстановление по тому же ID без повторной передачи', async (t) => {
    const { local, request, bytes } = await fixture(t);
    assert.equal((await receiveRecipes(local, undefined, request)).version, 1);
    await assert.rejects(
      receiveRecipes(local, id, async (a) => {
        const r = await request(a);
        if (r.data) throw Error('Разрыв');
        return r;
      }),
      /Разрыв/,
    );
    const got = await receiveRecipes(local, id, request);
    assert.deepEqual(await fs.readFile(got.local), bytes);
    assert.equal(
      (
        await receiveRecipes(local, id, async (a) => {
          assert.equal(a.length, 2);
          return request(a);
        })
      ).recovered,
      true,
    );
    assert.equal((await fs.readdir(local)).length, 1);
    await fs.writeFile(got.local, 'существующий файл');
    await assert.rejects(receiveRecipes(local, id, request));
    assert.equal(await fs.readFile(got.local, 'utf8'), 'существующий файл');
  });
  test('Отказ до передачи для другого сценария, ID, истёкших прав, подмены паспорта и незавершённого запуска', async (t) => {
    const { root, grant, job, spec, save, request } = await fixture(t);
    for (const patch of [
      { uid: -1 },
      { end: Date.now() - 1 },
      { note: 'FR18-87654321 frontier-recipes18' },
      { jars: [] },
    ])
      await assert.rejects(sourceRecipes(root, [id], { ...grant, ...patch }));
    for (const other of ['../' + id, 'stand-123', id + '/', id + '\n'])
      await assert.rejects(request(['recipes18', other]));
    for (const patch of [
      { id: 'other' },
      { state: 'running' },
      { after: 'parent' },
      { passport: { sha256: 'b'.repeat(64) } },
      { result: '/world' },
    ]) {
      await save('job.json', { ...job, ...patch });
      await assert.rejects(request(['recipes18', id]));
    }
    await save('job.json', job);
    spec.steps[0].adapters[0].options.commands = ['other'];
    await save('standalone/declaration.json', spec);
    await assert.rejects(request(['recipes18', id]));
  });
  test('Источник отклоняет неоднозначный OBSERVED, другой SHA, ссылки, лишние байты и превышение лимита', async (t) => {
    const { marker, log, file, bytes, request, logs } = await fixture(t);
    const deny = () => assert.rejects(request(['recipes18', id]));
    for (const bad of [
      'нет',
      marker + marker,
      marker + 'ASSERTFAIL',
      marker.replace('STDOUT', 'RCON'),
      marker.replace(/size=\d+/, 'size=2097153'),
      marker.replace(/sha256=\w+/, 'sha256=' + '0'.repeat(64)),
    ]) {
      await fs.writeFile(log, bad);
      await deny();
    }
    await fs.writeFile(log, marker);
    await fs.appendFile(file, 'x');
    await deny();
    await fs.writeFile(file, bytes);
    await fs.rename(file, file + '.bak');
    await fs.symlink(file + '.bak', file);
    await deny();
    await fs.unlink(file);
    await fs.rename(file + '.bak', file);
    await fs.rename(logs, logs + '.bak');
    await fs.symlink(logs + '.bak', logs);
    await deny();
  });
  test('Отправитель отвергает подмену ответа и чужой локальный файл', async (t) => {
    const { request, local } = await fixture(t);
    for (const patch of [
      { id: 'x' },
      { file: '../x' },
      { data: 'eA==' },
      { data: Buffer.alloc((await request(['recipes18', id])).size).toString('base64') },
    ]) {
      await assert.rejects(receiveRecipes(local, id, async (a) => ({ ...(await request(a)), ...patch })));
    }
    assert.deepEqual(await fs.readdir(local), []);
  });
  test('Отказ локального источника 0.2.5 и интеграция CLI и MCP при наличии 0.2.3', async (t) => {
    const { root, local, grant, bytes } = await fixture(t);
    const state = path.join(root, '.config/tfc/recipes18');
    await fs.mkdir(state, { recursive: true, mode: 0o700 });
    const grantFile = path.join(state, 'grant.json');
    await fs.writeFile(grantFile, JSON.stringify({ ...grant, queue: root }), { mode: 0o600 });
    const ssh = path.join(root, 'ssh');
    await fs.writeFile(
      ssh,
      `#!${process.execPath}
const m=process.argv.at(-1).match(/'recipes18'(?: '([0-9a-f-]+)')?(?: '([0-9a-f]+)')?$/);
if(!m || !process.argv.at(-1).includes('/0.2.3/node_modules/@tfc/scripts/stand-recipes18-source.mjs') || process.argv.at(-1).includes('stand-queue.mjs'))process.exit(3);
const r=require('node:child_process').spawnSync(process.execPath,[process.env.TFC_TEST_RECIPE_SOURCE || 'stand-recipes18-source.mjs','recipes18',...m.slice(1).filter(Boolean)],{stdio:'inherit'});
process.exit(r.status??4);`,
      { mode: 0o700 },
    );
    const env = {
      PATH: root,
      HOME: root,
      TFC_TEST_RECIPE_SOURCE: process.env.TFC_TEST_RECIPE_SOURCE,
      TFC_STAND_RESULTS: local,
    };
    const run = (args) => JSON.parse(execFileSync(process.execPath, args, { env, encoding: 'utf8' }));
    // Скрипт управления с SDK 0.15.0 не должен сам становиться вторым источником отчёта.
    assert.throws(() => run(['stand-recipes18-source.mjs', 'recipes18']));
    if (!env.TFC_TEST_RECIPE_SOURCE) {
      assert.throws(() => run(['stand-queue-remote.mjs', 'recipes18']));
      assert.deepEqual(await fs.readdir(state), ['grant.json']);
      return;
    }
    assert.equal(run(['stand-queue-remote.mjs', 'recipes18']).maxBytes, 2097152);
    assert.throws(() => run(['stand-recipes18-only.mjs', 'submit', 'server']));
    const got = run(['stand-recipes18-only.mjs', id]);
    assert.deepEqual(await fs.readFile(got.local), bytes);
    const mcp = run([
      '--input-type=module',
      '-e',
      `import {TOOLS} from './mcp/tools/devserver.mjs';console.log(await TOOLS.find(t=>t.name==='stand_wait').handler({id:'${id}',resultMode:'recipes18'}))`,
    ]);
    assert.equal(mcp.recovered, true);
    assert.equal(run(['stand-queue-remote.mjs', 'recipes18']).boundId, id);
    assert.equal(mcp.sha256, got.sha256);
    assert.deepEqual(
      (await fs.readdir(root)).filter((name) => name.startsWith('recipes18-')),
      [],
    );
    await fs.chmod(grantFile, 0o644);
    assert.throws(() => run(['stand-queue-remote.mjs', 'recipes18']));
    await fs.unlink(grantFile);
    assert.throws(() => run(['stand-queue-remote.mjs', 'recipes18', id]));
  });
}
