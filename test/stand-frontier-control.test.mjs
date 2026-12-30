import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { guiProfile, recoveryProfile } from '../stand-frontier-control.mjs';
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
    jar: '966a4623849f29cce032150a860703e40c0690c19b1f53bcb1969011732b8794',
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
      generation: 3,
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

test('GUI A ограничен двумя профилями и игрой, отпускание клавиш обязательно', { skip: !sdk }, async (t) => {
  const f = fixture(t, 'guiA');
  for (const patch of [
    { hostB: 'linux' },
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
  await request('input', 1, { type: 'tap', key: 'W', ms: 200 });
  assert.equal((await request('frame', 2)).value.png, 'iVBORw0KGgo=');
  f.host.client.identity.start = '11';
  await assert.rejects(request('frame', 3));
  await request('stop', 3);
  assert.deepEqual(f.events, ['W', 'release', 'stop']);
});
test('Отправитель, локальный SSH-дубль и закрытый сокет супервизора', { skip: !sdk }, async (t) => {
  const f = fixture(t, 'guiA');
  const c = sdk.openControl(f);
  const { serveControl } = await import('@tfc/minecraft-stand/scoped-socket');
  const token = randomBytes(32).toString('hex');
  const stop = await serveControl(f.root, c, 'operator', token);
  try {
    fs.writeFileSync(
      path.join(f.root, 'ssh'),
      `#!${process.execPath}
if(!process.argv.at(-1).endsWith("'control'") || process.argv.join(' ').includes(process.env.TFC_STAND_CONTROL_TOKEN))process.exit(4);
const r=require('node:child_process').spawnSync(process.execPath,['stand-queue.mjs','control'],{stdio:'inherit'});
process.exit(r.status??4);`,
      { mode: 0o700 },
    );
    const run = async (cmd) =>
      JSON.parse(
        (
          await promisify(execFile)(process.execPath, ['stand-queue-remote.mjs', 'control', JSON.stringify(cmd)], {
            env: { HOME: f.root, PATH: f.root, TFC_STAND_CONTROL_ROOT: f.root, TFC_STAND_CONTROL_TOKEN: token },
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
    marker = 'frontier:visitor/' + randomUUID();
  const cohort = Array.from(
    { length: 6 },
    (_, i) =>
      `id=${i ? randomUUID() : trader} marker=${i ? 'frontier:visitor/' + randomUUID() : marker} stall=${i < 3 ? 'BlockPos{x=' + i + ', y=1, z=2}' : 'null'} leave=32000`,
  );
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
if (sdk && probe) {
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
