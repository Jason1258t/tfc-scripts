import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { guiProfile, recoveryProfile, visitorMarker } from '../stand-frontier-control.mjs';
import { GUI, readPlayerList, verifyFiles } from '../stand-frontier-passport.mjs';
import { controlCommand } from '../stand-control-channel.mjs';

const sdk = await import('@tfc/minecraft-stand/scoped-control').catch(() => null);
const probe = process.env.TFC_TEST_DISK_PROOF;
const A = '9b912dab-b4c9-32d7-a2e8-6e6d9e13e189',
  B = '6b95ceaa-ced7-39c1-9d1a-0c1bc9fc0fb3';

function fixture(t, kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const grant = {
    kind,
    actor: 'operator',
    run: randomUUID(),
    ref: 'a'.repeat(64),
    generation: 3,
    lease: 'session',
    until: Date.now() + 30000,
    permit: randomUUID(),
    guiManifest: GUI.guiManifest,
    jar: GUI.jar,
    passport: GUI.passport,
    diskAccepted: true,
    approved: true,
  };
  const state = {
    run: grant.run,
    ref: grant.ref,
    actor: grant.actor,
    disposable: true,
    primary: false,
    exclusive: true,
    publicPort: false,
    verifiedFiles: true,
    memoryReserved: true,
    fresh: true,
    snapshot: '283e8d5ce472bfddc661acf3f578a41609c4e33fc132500b810df41dc1fe3029',
    mode: 'survival',
    op: false,
    commands: false,
    devtest: false,
    guide: 'GUIDE01',
    guiManifest: grant.guiManifest,
    peerManifest: grant.guiManifest,
    jar: grant.jar,
    a: A,
    b: B,
    hostA: 'linux',
    hostB: 'windows',
    dotReady: true,
    xvfbPrivate: true,
    gameOnly: true,
    aReady: true,
    channelPrivate: true,
    channelUntil: grant.until,
    allowed: [A, B],
    height: 720,
    width: 1280,
    displayId: 'fixture',
  };
  const events = [];
  const host = {
    currentLease: () => ({
      id: grant.lease,
      job: grant.run,
      actor: grant.actor,
      since: 3,
      ref: grant.ref,
      openedAt: Date.now(),
      until: grant.until,
    }),
    owned: () => true,
    context: () => state,
    stop: async () => {
      events.push('stop');
      return true;
    },
    input: async (op) => events.push(op.key),
    releaseKeys: () => events.push('release'),
    frame: () => Buffer.from('89504e470d0a1a0a', 'hex'),
    client: { current: () => true, identity: { pid: 123, boot: 'test', start: '10' } },
  };
  const command = (action, seq = 1, input) => ({
    action,
    run: grant.run,
    generation: 3,
    lease: grant.lease,
    seq,
    ...(input ? { input } : {}),
  });
  const profile = kind === 'guiA' ? guiProfile() : recoveryProfile();
  return { root, host, profile, state, events, command, grant };
}

test('Нет команд ОС или PID через интерфейс оператора', () => {
  for (const bad of [{ action: 'shell' }, { action: 'input', pid: 42 }, { action: 'stop', input: {} }])
    assert.throws(() => controlCommand({ run: 'r', lease: 'l', generation: 1, seq: 1, ...bad }));
});

test('Старый профиль и старый JAR отклоняются даже при совпадении с прежним допуском', { skip: !sdk }, (t) => {
  for (const patch of [
    { guiManifest: '46b0f2a8' + 'a'.repeat(56) },
    { jar: '966a4623849f29cce032150a860703e40c0690c19b1f53bcb1969011732b8794' },
  ]) {
    const f = fixture(t, 'guiA');
    Object.assign(f.grant, patch);
    Object.assign(f.state, patch, { peerManifest: f.grant.guiManifest });
    assert.throws(() => sdk.openControl({ ...f, preflight: true }));
    assert.deepEqual(fs.readdirSync(f.root), []);
  }
});

test('GUI A ограничен двумя профилями и игрой, отпускание клавиш обязательно', { skip: !sdk }, async (t) => {
  const f = fixture(t, 'guiA');
  for (const patch of [
    { hostB: 'linux' },
    { peerManifest: 'a'.repeat(64) },
    { guiManifest: null },
    { jar: 'd'.repeat(64) },
    { op: true },
    { allowed: [A, B, randomUUID()] },
    { memoryReserved: false },
    { publicPort: true },
    { dotReady: false },
    { devtest: true },
    { primary: true },
    { mode: 'creative' },
  ]) {
    const original = { ...f.state };
    Object.assign(f.state, patch);
    assert.throws(() => sdk.openControl(f));
    Object.assign(f.state, original);
  }
  const c = sdk.openControl(f);
  const request = (...a) => c.request('operator', f.command(...a));
  for (const input of [
    { type: 'tap', key: 'T', ms: 200 },
    { type: 'tap', key: 'W', ms: 900 },
    { type: 'mouse', button: 'left', x: 1280, y: 0 },
    { type: 'clipboard' },
  ])
    await assert.rejects(request('input', 1, input));
  await request('input', 1, { type: 'tap', key: 'F9', ms: 200 });
  assert.equal((await request('frame', 2)).value.png, 'iVBORw0KGgo=');
  f.host.client.identity.start = '11';
  await assert.rejects(request('frame', 3));
  await request('stop', 3);
  assert.deepEqual(f.events, ['F9', 'release', 'stop']);
});
test('Отправитель, локальный SSH-дубль и закрытый сокет супервизора', { skip: !sdk }, async (t) => {
  const f = fixture(t, 'guiA');
  const c = sdk.openControl(f);
  const { serveControl } = await import('@tfc/minecraft-stand/scoped-socket');
  const token = randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(f.root, '.config/tfc'), { recursive: true });
  fs.writeFileSync(
    path.join(f.root, '.config/tfc/minecraft-stand-target.json'),
    JSON.stringify({ kind: 'ssh', host: 'fixture.invalid' }),
  );
  const socketRoot = path.join(f.root, '.local/state/tfc/frontier');
  fs.mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
  const stop = await serveControl(socketRoot, c, 'operator', token);
  try {
    fs.writeFileSync(
      path.join(f.root, 'ssh'),
      `#!${process.execPath}
if(!process.argv.at(-1).includes('/0.2.5/node_modules/@tfc/scripts/stand-control-source.mjs') || !process.argv.at(-1).endsWith("'control'") || process.env.TFC_STAND_CONTROL_TOKEN || process.argv.join(' ').includes('${token}'))process.exit(4);
const r=require('node:child_process').spawnSync(process.execPath,['stand-control-source.mjs','control'],{stdio:'inherit'});
process.exit(r.status??4);`,
      { mode: 0o700 },
    );
    const run = async (cmd) =>
      JSON.parse(
        (
          await promisify(execFile)(process.execPath, ['stand-control-only.mjs', JSON.stringify(cmd)], {
            env: { HOME: f.root, PATH: f.root, TFC_STAND_CONTROL_TOKEN: token },
          })
        ).stdout,
      );
    const accepted = await run(f.command('input', 1, { type: 'tap', key: 'W', ms: 90 }));
    assert.deepEqual(await run(f.command('status')), accepted);
    assert.deepEqual(f.events, ['W', 'release']);
  } finally {
    await stop();
  }
});

function recovery(t) {
  const f = fixture(t, 'disposable');
  Object.assign(f.state, {
    worldIdentity: randomUUID(),
    outsideQueue: true,
    privateNetwork: true,
    property: true,
    players: 0,
    main: '6f4fc86bc01ea028d1e330d925afafdc383ac7c8c206068298c0dfe91e291f41',
    devtest: '646704418f804f9ee1ba90a38389efb7e55cd38ef2e0be4b67f0047dc48aa1bd',
  });
  const proc = randomUUID(),
    after = randomUUID(),
    trader = randomUUID(),
    marker = visitorMarker(trader);
  const cohort = Array.from({ length: 6 }, (_, i) => {
    const id = i ? randomUUID() : trader;
    return `id=${id} marker=${visitorMarker(id)} stall=${i < 3 ? 'BlockPos{x=' + i + ', y=1, z=2}' : 'null'} leave=32000`;
  });
  const out = (rows) => rows.map((x) => 'FRONTIER VISIT18 ' + x);
  const steps = {
    load: ['load fixtureTickets=1 tick=1'],
    baseline: ['baseline npc=0 tick=200'],
    six: [...cohort, 'six npc=6 traders=3 guests=3 claims=3 players=0 tick=300'],
    checkpoint: [
      ...cohort,
      `disk rows=6 retiring=0 process=${proc} target=none`,
      `checkpoint flushed=6 process=${proc} target=${trader} tick=301`,
    ],
    interrupt: [
      ...cohort,
      `disk rows=6 retiring=1 process=${proc} target=${trader}`,
      `CRASH_READY process=${proc} trader=${trader} marker=${marker}`,
    ],
  };
  Object.assign(f.host, {
    disk: probe ? fs.readFileSync(probe) : Buffer.alloc(0),
    child: {
      identity: { pid: 42, boot: 'test', start: '7' },
      current: () => true,
      interruptOnce: () => f.events.push('fixture'),
      interrupted: () => f.events.includes('fixture'),
    },
    probe: async (action) => out(steps[action]),
    filesReleased: () => true,
    restart: async () => {
      Object.assign(f.state, { property: false, recreated: false });
      return (f.host.child = { identity: { pid: 43, boot: 'test', start: '9' }, current: () => true });
    },
    recoveries: async () => ({
      rows: out(
        [500, 700].map((n) => `recovered removed=${trader} kept=5 claims=2 private=kept process=${after} tick=${n}`),
      ),
      otherFiveVerified: true,
      filesVerified: true,
    }),
  });
  return { ...f, steps };
}
test('Запрет чужой JVM и отсутствие предварительного допуска', { skip: !sdk }, (t) => {
  const f = recovery(t);
  for (const run of ['FR18-VISIT-8a95ac2e-1198-01', '20261230-163334-075d']) {
    assert.throws(() => sdk.openControl({ ...f, grant: { ...f.grant, run } }));
  }
  f.host.disk = Buffer.alloc(0);
  assert.throws(() => sdk.openControl(f));
  assert.deepEqual(fs.readdirSync(f.root), []);
});
test('Маркер сохранённого билета 075d совпадает с паспортом', () => {
  assert.equal(
    visitorMarker('752d1e6b-1f0e-4ecc-894e-4e26fe889273'),
    'frontier:visitor/88fead8f-977c-33ce-8c5c-2966a3903cc3',
  );
});
if (sdk && probe) {
  for (const bad of ['marker', 'tick', 'stall', 'seed'])
    test('Отклонение до checkpoint · ' + bad, async (t) => {
      const f = recovery(t),
        c = sdk.openControl(f);
      if (bad === 'tick') f.steps.baseline[0] = 'baseline npc=0 tick=1';
      if (bad === 'stall') f.steps.six[1] = f.steps.six[1].replace('x=1', 'x=0');
      if (bad === 'marker')
        f.steps.six[0] = f.steps.six[0].replace(/marker=\S+/, 'marker=' + visitorMarker(randomUUID()));
      if (bad === 'seed') {
        const id = '752d1e6b-1f0e-4ecc-894e-4e26fe889273';
        f.steps.six[0] = f.steps.six[0].replace(/^id=\S+ marker=\S+/, 'id=' + id + ' marker=' + visitorMarker(id));
      }
      f.steps.checkpoint.splice(0, 6, ...f.steps.six.slice(0, 6));
      f.steps.checkpoint[7] = f.steps.checkpoint[7].replace(
        /target=\S+/,
        'target=' + f.steps.six[0].split(' ')[0].slice(3),
      );
      await assert.rejects(c.request('operator', f.command('prepare')));
      await c.close();
      assert.deepEqual(f.events, ['stop']);
    });

  test('Шесть NPC, одна точка вмешательства, восстановление и 200 тиков на синтетике', async (t) => {
    const f = recovery(t),
      c = sdk.openControl(f);
    const call = (action, n) => c.request('operator', f.command(action, n));
    await assert.rejects(call('interrupt', 1));
    await call('prepare', 1);
    f.host.child.identity.start = '8';
    await assert.rejects(call('interrupt', 2));
    f.host.child.identity.start = '7';
    await call('interrupt', 2);
    await assert.rejects(call('interrupt', 2));
    await assert.rejects(call('interrupt', 3));
    assert.equal((await call('recover', 3)).value.rows.length, 2);
    await call('stop', 4);
    assert.deepEqual(f.events, ['fixture', 'stop']);
  });
  for (const bad of ['target', 'timeout', 'duplicate', 'assert', 'retiring', 'world', 'sameProcess', 'ticks']) {
    test('Отказ в сценарии восстановления · ' + bad, async (t) => {
      const f = recovery(t),
        c = sdk.openControl(f);
      const call = (action, n) => c.request('operator', f.command(action, n));
      await call('prepare', 1);
      const rows = f.steps.interrupt;
      if (bad === 'target') rows[7] += ' extra';
      if (bad === 'duplicate') rows.push(rows[7]);
      if (bad === 'assert') rows[7] = 'ASSERTFAIL';
      if (bad === 'retiring') rows[6] = rows[6].replace('retiring=1', 'retiring=0');
      if (bad === 'timeout') {
        const original = f.host.probe;
        f.host.probe = async (action) => {
          const time = performance.now();
          t.mock.method(performance, 'now', () => time + 8001);
          return original(action);
        };
      }
      if (['world', 'sameProcess', 'ticks'].includes(bad)) {
        await call('interrupt', 2);
        if (bad === 'world') f.state.worldIdentity = randomUUID();
        if (bad === 'sameProcess') f.host.restart = async () => f.host.child;
        if (bad === 'ticks') {
          const original = f.host.recoveries;
          f.host.recoveries = async () => {
            const r = await original();
            r.rows[1] = r.rows[1].replace('700', '699');
            return r;
          };
        }
        await assert.rejects(call('recover', 3));
      } else {
        await assert.rejects(call('interrupt', 2));
        assert.deepEqual(f.events, ['stop']);
      }
      await c.close();
    });
  }
}

test('Отсутствие интеграции хоста возвращает unsupported до расхода допуска', async () => {
  const { attachFrontierControl } = await import('../stand-frontier-host.mjs');
  await assert.rejects(attachFrontierControl({ owner: {}, preflight: true }), /unsupported/);
});

test(
  'Дочерняя Java без игры, обмен до checkpoint и штатный выход',
  { skip: !sdk || !probe || !process.env.TFC_TEST_JAVA },
  async (t) => {
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { visitResponse } = await import('../stand-frontier-host.mjs');
    const { superviseDisposable } = await import('../stand-frontier-supervisor.mjs');
    const { requestControl } = await import('@tfc/minecraft-stand/scoped-socket');
    const f = recovery(t);
    const game = fs.realpathSync(f.root);
    fs.mkdirSync(path.join(game, 'world'));
    fs.writeFileSync(
      path.join(game, 'server.properties'),
      'server-ip=127.0.0.1\nlevel-name=world\nenable-query=false\nenable-rcon=false\n',
    );
    const actions = ['load', 'baseline', 'six', 'checkpoint'];
    for (const name of actions) fs.writeFileSync(path.join(game, name), f.steps[name].join('\n'));
    fs.writeFileSync(
      path.join(game, 'Fixture.java'),
      `
import java.io.*;
import java.nio.file.*;
class Fixture {
  public static void main(String[] args) throws Exception {
    Files.createDirectory(Path.of("logs"));
    BufferedReader input = new BufferedReader(new InputStreamReader(System.in));
    for (String action : new String[]{"load","baseline","six","checkpoint"}) {
      String command = input.readLine();
      if ("stop".equals(command)) return;
      if (!("frontier-visits18 "+action).equals(command)) throw new IOException();
      for (String row : Files.readAllLines(Path.of(action))) {
        String line="[test] [Server thread/INFO] [STDOUT/]: [frontier.devtest.VisitProbe18:fixture:1]: FRONTIER VISIT18 "+row;
        Files.writeString(Path.of("logs/latest.log"),line+System.lineSeparator(),StandardOpenOption.CREATE,StandardOpenOption.APPEND);
        System.out.println(line);
        if (row.startsWith(action+" ")) {
          Thread.sleep(25);
          System.out.println("[test] [Server thread/INFO] [minecraft/MinecraftServer]: FRONTIER VISIT18 "+row);
        }
      }
    }
    if (!"stop".equals(input.readLine())) throw new IOException();
  }
}`,
    );
    const child = spawn(
      process.env.TFC_TEST_JAVA,
      ['-Djava.awt.headless=true', '-Dfrontier.visit18.disposable=true', 'Fixture.java'],
      { cwd: game, env: { LANG: 'C', HOME: game }, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const ended = once(child, 'close');
    await once(child, 'spawn');
    try {
      const handle = sdk.ownedJvm(child);
      assert.ok(handle.current());
      const slot = {
        ...f.host,
        filesReleased: () => !handle.current(),
        restored: () => true,
        waitTicks: assert.fail,
        waitForChunk: (x, z) => x === 200 && z === 200,
        checkCohort: assert.fail,
        checkNpcFiles: assert.fail,
        restartSameWorldWithoutProperty: assert.fail,
      };
      const token = randomBytes(32).toString('hex');
      const config = { slot, child, game, disk: f.host.disk, grant: f.grant, token, root: game };
      if (process.platform === 'linux') {
        const pre = () => superviseDisposable({ ...config, preflight: true });
        await assert.rejects(superviseDisposable({ ...config, preflight: true, game: path.join(game, 'world') }));
        assert.equal((await pre()).supported, true);
        assert.equal(fs.existsSync(path.join(game, 'slot.lock')), false);
        const close = await superviseDisposable(config);
        try {
          await assert.rejects(requestControl(game, f.command('interrupt'), token));
          const first = await requestControl(game, f.command('prepare'), token);
          assert.equal(first.value.identity.pid, child.pid);
          const checkpoint = fs.readFileSync(path.join(game, f.grant.run + '-checkpoint-latest.txt'), 'utf8');
          assert.equal(checkpoint.trim().split('\n').length, 17);
          assert.equal(checkpoint.match(/VISIT18 id=/g).length, 12);
          assert.equal(first.value.cohort.length, 6);
          assert.deepEqual(await requestControl(game, f.command('status'), token), first);
          await assert.rejects(requestControl(game, f.command('prepare'), token));
          await requestControl(game, f.command('stop', 2), token);
        } finally {
          await close();
        }
      } else {
        await assert.rejects(superviseDisposable(config), /unsupported/);
        await assert.rejects(visitResponse(child, handle, 'shell'));
        for (const action of actions)
          assert.deepEqual(
            await visitResponse(child, handle, action),
            f.steps[action].map((row) => 'FRONTIER VISIT18 ' + row),
          );
        child.stdin.end('stop\n');
      }
      assert.deepEqual(await ended, [0, null]);
      assert.equal(handle.current(), false);
    } finally {
      if (child.stdin.writable) child.stdin.end('stop\n');
      await ended;
    }
  },
);

test('Две полные выборки latest, все 18 id и отказ при ASSERTFAIL или повторной записи', { skip: !sdk }, async (t) => {
  const { saveVisitLog } = await import('../stand-frontier-host.mjs');
  const f = recovery(t),
    run = f.grant.run;
  const logs = path.join(f.root, 'logs');
  fs.mkdirSync(logs);
  const records = Object.values(f.steps)
    .flat()
    .map((x) => 'FRONTIER VISIT18 ' + x);
  const write = (rows) =>
    fs.writeFileSync(
      path.join(logs, 'latest.log'),
      rows
        .map((x) => '[test] [Server thread/INFO] [STDOUT/]: [frontier.devtest.VisitProbe18:fixture:1]: ' + x)
        .join('\n') + '\n',
    );
  write(records);
  const save = (phase, rows) => saveVisitLog(f.root, f.root, run, phase, rows);
  await save('first', records);
  const primary = fs.readFileSync(path.join(f.root, run + '-first-latest.txt'), 'utf8');
  assert.equal(primary.match(/VISIT18 id=/g).length, 18);
  assert.equal(primary.trim().split('\n').length, 25);
  await assert.rejects(save('first', records));
  const after = (await f.host.recoveries()).rows;
  write(after);
  await save('second', after);
  write([...after, 'ASSERTFAIL']);
  await assert.rejects(save('failed', after));
  assert.match(fs.readFileSync(path.join(f.root, run + '-failed-raw.txt'), 'utf8'), /ASSERTFAIL/);
});

test('Профиль A требует паспорт и полный перечень ae80caf6', async (t) => {
  const { verifyGuiGrant } = await import('../stand-frontier-control.mjs');
  const { clientSupervisor } = await import('../stand-frontier-supervisor.mjs');
  const f = fixture(t, 'guiA');
  verifyGuiGrant(f.grant, f.state);
  for (const field of ['guiManifest', 'jar', 'passport'])
    assert.throws(() => verifyGuiGrant({ ...f.grant, [field]: 'e'.repeat(64) }, f.state));
  const owner = clientSupervisor({
    ...f,
    slot: { ...f.host, revokeChannel: assert.fail, restored: assert.fail },
    stepId: 'client',
  });
  await assert.rejects(owner.onClientReady({ game: f.root }));
  assert.throws(() => readPlayerList(Buffer.from('неполный список')));
  if (process.env.TFC_TEST_PLAYER_LIST) {
    const bytes = fs.readFileSync(process.env.TFC_TEST_PLAYER_LIST);
    assert.equal(readPlayerList(bytes).size, 2644);
    bytes[0] ^= 1;
    assert.throws(() => readPlayerList(bytes));
  }
});

test('До запуска отклоняются другие байты, ссылки и лишние файлы', async (t) => {
  const root = fs.realpathSync(fixture(t, 'guiA').root);
  for (const dir of ['mods', 'kubejs', 'config/ftbquests/quests'])
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  const file = path.join(root, 'mods/a.jar');
  fs.writeFileSync(file, 'abc');
  const list = new Map([['mods/a.jar', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad']]);
  await verifyFiles(root, list);
  fs.writeFileSync(path.join(root, 'mods/devtest.jar'), 'abc');
  await assert.rejects(verifyFiles(root, list));
  fs.unlinkSync(path.join(root, 'mods/devtest.jar'));
  fs.writeFileSync(file, 'changed');
  await assert.rejects(verifyFiles(root, list));
  fs.renameSync(file, path.join(root, 'target'));
  fs.writeFileSync(path.join(root, 'target'), 'abc');
  fs.symlinkSync(path.join(root, 'target'), file);
  await assert.rejects(verifyFiles(root, list));
});

test('Два источника одного ответа load, только VisitProbe18 доказывает событие', async (t) => {
  const { visitResponse, saveVisitLog } = await import('../stand-frontier-host.mjs');
  const { PassThrough } = await import('node:stream');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visit-pair-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prefix = '[31Dec2026 09:08:26.903] [Server thread/INFO] ';
  const event = 'FRONTIER VISIT18 load fixtureTickets=1 tick=276';
  const first = prefix + '[STDOUT/]: [frontier.devtest.VisitProbe18:lambda$register$2:45]: ' + event;
  const echo = prefix + '[net.minecraft.server.MinecraftServer/]: ' + event;
  const pair = first + '\n' + echo + '\n';
  const read = (raw) => {
    const current = { stdin: new PassThrough(), stdout: new PassThrough() };
    const result = visitResponse(current, { current: () => true }, 'load');
    current.stdout.end(raw);
    return result;
  };
  assert.deepEqual(await read(pair), [event]);
  await assert.rejects(read(first + '\n'));
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  const handle = { current: () => true };
  const query = visitResponse(child, handle, 'baseline');
  const baseline = (s) => s.replace('load fixtureTickets=1', 'baseline npc=0');
  child.stdout.write(baseline(first) + '\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.stdout.listenerCount('data'), 1);
  for (const c of baseline(echo) + '\n') child.stdout.write(c);
  assert.deepEqual(await query, [baseline(event)]);
  const interrupt = visitResponse(child, handle, 'interrupt');
  const marker = first.replace('load fixtureTickets=1 tick=276', 'CRASH_READY fixture');
  child.stdout.write(marker + '\n');
  assert.deepEqual(await interrupt, ['FRONTIER VISIT18 CRASH_READY fixture']);
  assert.deepEqual(await read(pair.replace('net.minecraft.server.MinecraftServer/', 'minecraft/MinecraftServer')), [
    event,
  ]);
  fs.mkdirSync(root + '/logs');
  const save = (raw, run = randomUUID()) => {
    fs.writeFileSync(root + '/logs/latest.log', raw);
    return saveVisitLog(root, root, run, 'checkpoint', [event]);
  };
  const id = randomUUID();
  fs.writeFileSync(root + '/logs/latest.log', 'начало\n');
  const late = saveVisitLog(root, root, randomUUID(), 'first', [event]);
  setTimeout(() => fs.appendFileSync(root + '/logs/latest.log', pair), 50);
  await late;
  await save(pair, id);
  assert.equal(fs.readFileSync(root + '/' + id + '-checkpoint-latest.txt', 'utf8'), first + '\n');
  assert.equal(fs.readFileSync(root + '/' + id + '-checkpoint-raw.txt', 'utf8'), pair);
  for (const raw of [
    echo + '\n',
    pair + echo + '\n',
    pair.replace(/276\n$/, '999\n'),
    pair.replace('net.minecraft.server.MinecraftServer', 'other'),
    first + '\n' + first + '\n',
    pair + 'ASSERTFAIL\n',
  ]) {
    await assert.rejects(read(raw));
    await assert.rejects(save(raw));
  }
});
