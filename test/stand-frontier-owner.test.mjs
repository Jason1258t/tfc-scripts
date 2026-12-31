import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { gzipSync, deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { T, writeNbtRaw } from '@tfc/core/nbt';
import { acquireSlot, authority, claim, ownsSlot, checkLease, hash, seal } from '../stand-frontier-guard.mjs';
import { checkPeer } from '../stand-frontier-client-owner.mjs';
import { GUI } from '../stand-frontier-passport.mjs';
import { serverArgs, diskPins, verifyTree } from '../stand-frontier-disposable.mjs';
import { observeTime, inspectWorld, ready, waitLoaded, savedTime, emptyServer } from '../stand-frontier-observe.mjs';
import { ownerMain } from '../stand-frontier-owner.mjs';

function temp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owner-fixture-')));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const grant = () => ({
  kind: 'guiA',
  approved: true,
  actor: 'local',
  permit: 'only',
  lease: randomUUID(),
  run: randomUUID(),
  ref: 'a'.repeat(64),
  generation: Date.now() - 50,
  until: Date.now() + 30000,
  hostA: 'a',
  hostB: 'b',
  port: 24500,
});
test('Владелец не принимает путь, PID или произвольную команду', async () => {
  for (const args of [[], ['dispose', '42'], ['serve', '--worker', 'other'], ['/tmp', 'pid']])
    await assert.rejects(ownerMain(args));
});
test('Один физический слот, неподменяемый допуск, отзыв и защита от повторов', (t) => {
  const root = temp(t),
    g = grant();
  const free = acquireSlot(root, g.run);
  assert.ok(ownsSlot(root, g.run, process.pid));
  assert.throws(() => acquireSlot(root, 'other'));
  free();
  const other = acquireSlot(root, 'other');
  assert.throws(free);
  other();
  seal(root, 'window.json', { grant: g, token: 'b'.repeat(64) });
  const a = authority(root, 'guiA');
  assert.throws(() => authority(root, 'disposable'));
  const lease = {
    id: g.lease,
    job: g.run,
    ref: g.ref,
    since: g.generation,
    until: g.until,
    actor: g.actor,
    openedAt: Date.now(),
  };
  checkLease(lease, g);
  for (const change of [
    { actor: 'other' },
    { id: 'other' },
    { since: 1 },
    { closing: true },
    { openedAt: null },
    { job: 'other' },
  ])
    assert.throws(() => checkLease({ ...lease, ...change }, g));
  claim(root, g);
  assert.throws(() => claim(root, { ...g, run: randomUUID() }));
  fs.unlinkSync(path.join(root, 'window.json'));
  assert.throws(a.active);
});
test('Нет свежего подтверждения Dot — отказ до входа', () => {
  const g = grant(),
    now = Date.now();
  const peer = {
    ...g,
    observedAt: now,
    client: GUI.player,
    dotReady: true,
    guestActive: true,
    peerManifest: GUI.guiManifest,
    channelPrivate: true,
    channelUntil: g.until,
  };
  checkPeer(g, peer, now);
  for (const change of [
    { dotReady: false },
    { guestActive: false },
    { peerManifest: 'old' },
    { closed: true },
    { observedAt: now - 16000 },
    { port: 22 },
    { lease: 'other' },
    { channelUntil: g.until + 1 },
  ])
    assert.throws(() => checkPeer(g, { ...peer, ...change }, now));
  assert.throws(() => checkPeer(g, null), /Windows/);
});
test('Детальный перечень нового мира отклоняет остатки, ссылки и изменение байтов', async (t) => {
  const root = temp(t);
  fs.mkdirSync(root + '/game');
  fs.writeFileSync(root + '/game/a', 'one', { mode: 0o600 });
  const plan = { files: { 'game/a': hash('one') } };
  await verifyTree(root, plan, true);
  fs.mkdirSync(root + '/game/world');
  await assert.rejects(verifyTree(root, plan, true));
  fs.rmdirSync(root + '/game/world');
  fs.symlinkSync('a', root + '/game/b');
  await assert.rejects(verifyTree(root, plan, true));
  fs.unlinkSync(root + '/game/b');
  fs.writeFileSync(root + '/game/a', 'two');
  await assert.rejects(verifyTree(root, plan, true));
});
test('Свойство только в первой JVM. Отказ без принятого disk', () => {
  const first = serverArgs(7168, true),
    second = serverArgs(7168, false);
  assert.equal(first.length, second.length + 1);
  assert.deepEqual(
    first.filter((arg) => !arg.startsWith('-Dfrontier.visit18.disposable=')),
    second,
  );
  assert.throws(() => serverArgs(-1, true));
  assert.throws(() => diskPins(Buffer.from('{}')));
  if (process.env.TFC_TEST_DISK_PROOF)
    assert.equal(Object.keys(diskPins(fs.readFileSync(process.env.TFC_TEST_DISK_PROOF))).length, 5);
});
test('Загрузка чанка, тики, отсутствие игроков и сброс привязаны к ответам дочернего потока', async (t) => {
  const child = { stdout: new PassThrough(), stdin: new PassThrough() };
  function emit(text) {
    child.stdout.write('[10:02:03] [Server thread/INFO] [minecraft/MinecraftServer]: ' + text + '\n');
  }
  const pending = ready(child);
  emit('Done (1.2s)! For help, type "help"');
  await pending;
  const lines = [];
  child.stdin.on('data', (data) => {
    const command = data.toString().trim();
    lines.push(command);
    if (command === 'list') emit('There are 0 of a max of 20 players online: ');
    else if (command === 'save-all flush') emit('Saved the game');
    else if (command === 'execute if loaded 3202 200 3207') emit(lines.length === 2 ? 'Test failed' : 'Test passed');
    else assert.fail(command);
  });
  const dir = temp(t);
  fs.mkdirSync(dir + '/world');
  const saveTick = (tagValue) =>
    fs.writeFileSync(
      dir + '/world/level.dat',
      gzipSync(nbt({ Data: compound({ Time: tagValue, DayTime: tag(T.Long, 12000n) }) })),
    );
  saveTick(tag(T.Long, 500n));
  await emptyServer(child);
  assert.equal(await observeTime(() => savedTime(child, dir), 300), 500);
  assert.deepEqual(lines, [
    'list',
    'execute if loaded 3202 200 3207',
    'execute if loaded 3202 200 3207',
    'save-all flush',
  ]);
  saveTick(tag(T.String, '500'));
  await assert.rejects(savedTime(child, dir));
  child.stdin.removeAllListeners();
  child.stdin.on('data', () => emit('Incorrect argument for command'));
  await assert.rejects(waitLoaded(child));
  await assert.rejects(observeTime(async () => 99, 100));
});
function tag(type, value) {
  return { type, value };
}
const compound = (values) => tag(T.Compound, new Map(Object.entries(values)));
const list = (value) => ({ type: T.List, elemType: T.Compound, value });
function asUuid(id) {
  const buf = Buffer.from(id.replaceAll('-', ''), 'hex');
  return tag(
    T.IntArray,
    Int32Array.from([0, 4, 8, 12], (i) => buf.readInt32BE(i)),
  );
}
function nbt(values) {
  return writeNbtRaw({ name: '', value: compound(values).value });
}
function makeWorld(root, ids, actual = ids) {
  for (const dir of ['world/data', 'world/entities']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const rows = ids.map((id, i) =>
    compound({
      Npc: asUuid(id),
      Owner: asUuid('00000000-0000-04ae-0000-000000000001'),
      Dimension: tag(T.String, 'minecraft:overworld'),
      Retiring: tag(T.Byte, 0),
      Core: tag(T.Long, (3202n << 38n) | (3207n << 12n) | 200n),
      ...(i < ids.length - 3 ? { Stall: tag(T.Long, BigInt(i + 1)) } : {}),
    }),
  );
  fs.writeFileSync(
    root + '/world/data/frontier_visitor_recovery.dat',
    gzipSync(nbt({ data: compound({ Intents: list(rows) }) })),
  );
  const chunk = deflateSync(
    nbt({ Entities: list(actual.map((id) => compound({ UUID: asUuid(id), id: tag(T.String, 'easy_npc:humanoid') }))) }),
  );
  const region = Buffer.alloc(12288);
  region.writeUInt32BE(513, 4 * (8 + 8 * 32));
  region.writeUInt32BE(chunk.length + 1, 8192);
  region[8196] = 2;
  chunk.copy(region, 8197);
  fs.writeFileSync(root + '/world/entities/r.6.6.mca', region);
}
test('Диск NBT и Anvil: шесть исходных и пять оставшихся, отказ при подмене и дубле', async (t) => {
  const root = temp(t);
  const six = Array.from({ length: 6 }, () => randomUUID()),
    five = six.slice(1);
  makeWorld(root, six);
  assert.deepEqual((await inspectWorld(root, six)).entities, six);
  const empty = root + '/world/entities/r.0.-1.mca';
  fs.writeFileSync(empty, '');
  const snapshot = await inspectWorld(root, six);
  assert.equal(
    snapshot.files.find((f) => f.name === 'r.0.-1.mca').sha256,
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  const other = root + '/other';
  fs.linkSync(empty, other);
  await assert.rejects(inspectWorld(root, six));
  fs.unlinkSync(empty);
  fs.symlinkSync(other, empty);
  await assert.rejects(inspectWorld(root, six));
  fs.unlinkSync(empty);
  for (const size of [1, 4096, 8191]) {
    fs.writeFileSync(empty, Buffer.alloc(size));
    await assert.rejects(inspectWorld(root, six));
  }
  fs.unlinkSync(empty);
  makeWorld(root, five);
  assert.deepEqual((await inspectWorld(root, five)).intents, five);
  for (const bad of [six, [...five, five[0]], [randomUUID(), ...five.slice(1)]]) {
    makeWorld(root, five, bad);
    await assert.rejects(inspectWorld(root, five));
  }
});

test('Родитель с двумя потоковыми дублями JVM и тем же миром, без процессов и сигналов', async (t) => {
  const { registerHooks } = await import('node:module');
  if (!registerHooks) return t.skip('Нужны синхронные хуки Node');
  const { EventEmitter } = await import('node:events');
  const { SNAPSHOT } = await import('../stand-frontier-guard.mjs');
  const root = temp(t);
  const g = { ...grant(), kind: 'disposable', diskAccepted: true, permit: 'FR18-VISIT-8f55dc90-1198-05' };
  const base = path.join(root, g.run),
    game = base + '/game',
    files = {},
    mods = {};
  fs.mkdirSync(base, { mode: 0o700 });
  function put(name, text) {
    fs.mkdirSync(path.dirname(base + '/' + name), { recursive: true, mode: 0o700 });
    fs.writeFileSync(base + '/' + name, text, { mode: 0o600 });
    files[name] = hash(text);
  }
  for (const name of ['frontier-0.1.0-beta.1.jar', 'frontier-0.1.0-beta.1-devtest.jar', 'a.jar', 'b.jar', 'c.jar']) {
    put('game/mods/' + name, name);
    mods[name] = hash(name);
  }
  put('game/kubejs/test', 'fixture');
  put('java/bin/java', 'не программа');
  put('game/libraries/net/neoforged/neoforge/21.1.251/unix_args.txt', 'fixture');
  put('game/eula.txt', 'eula=true');
  put(
    'game/server.properties',
    'level-type=flat\nlevel-name=world\nserver-ip=127.0.0.1\nenable-status=false\nenable-command-block=false\nenable-query=false\nenable-rcon=false\n',
  );
  seal(root, 'disk.json', { manifest: SNAPSHOT, job: '20261230-180842-190e', verdict: 'passed', mods });
  seal(root, 'disposable.json', {
    run: g.run,
    files,
    memoryMiB: 6144,
    exclusive: true,
    legacyFenced: true,
    snapshot: SNAPSHOT,
  });
  g.ref = hash(fs.readFileSync(root + '/disposable.json'));
  const lease = {
    id: g.lease,
    job: g.run,
    ref: g.ref,
    since: g.generation,
    until: g.until,
    actor: g.actor,
    openedAt: Date.now(),
    client: 'disposable',
  };
  seal(root, 'window.json', { grant: g, lease, token: 'a'.repeat(64) });
  const ids = Array.from({ length: 6 }, () => randomUUID()),
    calls = [];
  let tick = 400;
  const mock = {
    spawn(java, args, { cwd }) {
      assert.equal(cwd, game);
      assert.equal(java, base + '/java/bin/java');
      calls.push(args);
      const child = Object.assign(new EventEmitter(), {
        pid: process.pid,
        exitCode: null,
        signalCode: null,
        stdout: new PassThrough(),
        stdin: new PassThrough(),
        stderr: new PassThrough(),
      });
      const line = (s) =>
        child.stdout.write('[10:02:03] [Server thread/INFO] [minecraft/MinecraftServer]: ' + s + '\n');
      child.stdin.on('data', (bytes) => {
        const text = bytes.toString().trim();
        if (text === 'list') line('There are 0 of a max of 20 players online: ');
        else if (text === 'save-all flush') {
          fs.writeFileSync(
            game + '/world/level.dat',
            gzipSync(nbt({ Data: compound({ Time: tag(T.Long, BigInt((tick += 201))) }) })),
          );
          line('Saved the game');
        } else if (text === 'execute if loaded 3202 200 3207') line('Test passed');
        else assert.fail(text);
      });
      setImmediate(() => {
        child.emit('spawn');
        makeWorld(game, calls.length === 1 ? ids : ids.slice(1));
        for (const name of ['level.dat', 'session.lock']) fs.writeFileSync(game + '/world/' + name, 'x');
        line('Done (1.0s)! For help, type "help"');
      });
      return child;
    },
    async supervise({ child, slot, preflight }) {
      assert.ok(slot.owned());
      if (preflight) return { supported: true };
      await slot.waitForChunk(200, 200);
      await slot.checkpoint(ids.map((id) => 'FRONTIER VISIT18 id=' + id + ' marker=fixture'));
      child.signalCode = 'SIGKILL';
      child.emit('close', null, child.signalCode);
      const next = await slot.restartSameWorldWithoutProperty();
      await slot.waitTicks(200);
      assert.ok(await slot.checkNpcFiles());
      assert.ok(slot.checkCohort());
      next.exitCode = 0;
      next.emit('close', 0, null);
      return async () => true;
    },
  };
  const entry = new URL('../stand-frontier-disposable.mjs?fixture', import.meta.url).href;
  const guard = new URL('../stand-frontier-guard.mjs', import.meta.url).href;
  const supervisor = new URL('../stand-frontier-supervisor.mjs', import.meta.url).href;
  const sources = {
    'node:child_process': 'export const spawn=globalThis.fixture1249.spawn;',
    './stand-disposable-admission.mjs': 'export const admitDisposable=()=>()=>true;',
    'node:fs':
      "import fs from 'node:fs';export default {...fs,readlinkSync:p=>p,readFileSync:(p,...a)=>p==='/proc/locks'?'':fs.readFileSync(p,...a)};",
    './stand-frontier-guard.mjs':
      'export * from ' +
      JSON.stringify(guard) +
      ';export const capacity=()=>()=>true,DISK=' +
      JSON.stringify(hash(fs.readFileSync(root + '/disk.json'))) +
      ';',
    './stand-frontier-supervisor.mjs':
      'export {checkServer} from ' +
      JSON.stringify(supervisor) +
      ';export const superviseDisposable=globalThis.fixture1249.supervise;',
  };
  globalThis.fixture1249 = mock;
  const hooks = registerHooks({
    resolve(spec, ctx, next) {
      if (ctx.parentURL === entry && Object.hasOwn(sources, spec))
        return { url: 'data:text/javascript,' + encodeURIComponent(sources[spec]), shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      const res = next(url, ctx);
      if (url === entry)
        return {
          ...res,
          source: "const process={platform:'linux',pid:globalThis.process.pid};\n" + res.source.toString(),
        };
      return res;
    },
  });
  try {
    const { startDisposable } = await import(entry);
    await startDisposable(root);
    assert.deepEqual(calls, [serverArgs(6144, true), serverArgs(6144, false)]);
    assert.equal(JSON.parse(fs.readFileSync(root + '/' + g.run + '-final-exit.json')).verified, true);
    await assert.rejects(startDisposable(root));
    assert.equal(calls.length, 2);
  } finally {
    hooks.deregister();
    delete globalThis.fixture1249;
  }
});

test('Anvil после flush до close: сохранён весь чанк, выравнивание последнего сектора отложено', async (t) => {
  const root = temp(t);
  const six = Array.from({ length: 6 }, () => randomUUID());
  for (const ids of [six, six.slice(1)]) {
    makeWorld(root, ids);
    const file = path.join(root, 'world/entities/r.6.6.mca');
    const closed = fs.readFileSync(file);
    const open = closed.subarray(0, 8196 + closed.readUInt32BE(8192));
    assert(open.length < closed.length);
    fs.writeFileSync(file, open);
    const record = await inspectWorld(root, ids);
    assert.deepEqual(record.entities, ids);
    assert.equal(record.files[0].sha256, hash(open));
    assert.deepEqual(fs.readFileSync(file), open);
    const short = Buffer.from(open.subarray(0, -1));
    const overlap = Buffer.from(open);
    overlap.writeUInt32BE(513, 0);
    const excess = Buffer.from(open);
    excess.writeUInt32BE(514, 4 * (8 + 8 * 32));
    const trailing = Buffer.from(open);
    trailing.writeUInt32BE(trailing.readUInt32BE(8192) - 1, 8192);
    for (const broken of [short, overlap, excess, trailing, open.subarray(0, 8194)]) {
      fs.writeFileSync(file, broken);
      await assert.rejects(inspectWorld(root, ids));
    }
  }
});
