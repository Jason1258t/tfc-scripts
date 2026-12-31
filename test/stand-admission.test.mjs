import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { processIdentity } from '@tfc/minecraft-stand/process-identity';
import { lock, priorLock, admit, legacy, pool, history } from '../stand-admission.mjs';
import { idle, closeGate, releaseGate, checkHealth } from '../stand-admission-window.mjs';
import { verifyAdmission } from '../stand-disposable-admission.mjs';
import { relay } from '../stand-disposable-relay.mjs';

const uid = process.getuid();
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fence-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = dir + '/gate';
  fs.writeFileSync(file, 'stand-admission-v1\n');
  fs.chmodSync(file, 0o640);
  const paths = ['old', 'stand', 'pool', 'home'].map((n) => dir + '/' + n);
  const put = (name, data) => fs.writeFileSync(name, JSON.stringify(data));
  paths.forEach((root, i) => {
    fs.mkdirSync(root + '/jobs', { recursive: true });
    put(root + '/owner.json', { exited: true });
    if (i > 1) put(root + '/role.json', { role: i === 2 ? 'pool' : 'slot' });
  });
  put(paths[0] + '/current.json', null);
  put(paths[0] + '/worker.json', { scriptsRelease: { version: '0.2.2' } });
  const boot = processIdentity().boot,
    host = { boot, net: 'net:[99]' };
  const system = {
    uid: 987,
    user: 'frontier-disposable-05',
    net: 'net:[100]',
    process: processIdentity(),
    interfaces: { lo: [{ address: '127.0.0.1', internal: true }] },
    cgroup: '0::/system.slice/frontier-disposable-05.service',
  };
  const queues = idle(paths, true);
  const receipt = {
    at: Date.now(),
    boot,
    legacy,
    pool,
    scripts: '0.2.2',
    dispatcher: history,
    queues,
    participants: paths.map((_, i) => ({ boot, pid: 100 + i, start: '1' })),
  };
  const g = {
    actor: 'operator',
    run: randomUUID(),
    ref: 'a'.repeat(64),
    lease: randomUUID(),
    generation: Date.now() - 100,
    until: Date.now() + 60000,
    receipt,
  };
  return { file, dir, paths, put, host, system, g, queues, writer: () => lock(file, true, true, uid) };
}
test('Дочерние процессы удерживают общий flock до выхода, включая печать', async (t) => {
  const { file, writer } = fixture(t);
  const jobs = [];
  try {
    for (const role of ['add', 'serve', 'print-worker', 'standalone', 'dispatcher', 'home']) {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import {admit} from './stand-admission.mjs';admit(process.argv[1],process.getuid());console.log(process.argv[2]);process.stdin.resume()",
          file,
          role,
        ],
        { cwd: new URL('../', import.meta.url), stdio: ['pipe', 'pipe', 'inherit'] },
      );
      const done = once(child, 'exit');
      jobs.push({ child, done });
      assert.equal(String((await once(child.stdout, 'data'))[0]).trim(), role);
    }
    for (const { child, done } of jobs) {
      assert.throws(writer);
      child.stdin.end();
      assert.deepEqual(await done, [0, null]);
    }
    fs.closeSync(writer().fd);
  } finally {
    for (const { child } of jobs) child.stdin.end();
  }
});
test('Запрет переживает закрытие fd и истечение срока. Только адресное снятие, без повторного окна', (t) => {
  const { file, writer, queues, g, host, system } = fixture(t);
  const w = writer();
  assert.throws(() => admit(file, uid));
  for (const receipt of [
    { ...g.receipt, at: 0 },
    { ...g.receipt, participants: g.receipt.participants.map((p) => ({ ...p, exited: true })) },
    { ...g.receipt, pool: legacy },
    { ...g.receipt, participants: [processIdentity(), ...g.receipt.participants.slice(1)] },
  ])
    assert.throws(() => closeGate(w, { ...g, receipt }, queues, host));
  const closed = closeGate(w, g, queues, host);
  fs.closeSync(w.fd);
  assert.throws(() => admit(file, uid));
  const owner = lock(file, true, false, uid);
  assert.throws(writer);
  verifyAdmission(owner.read(), g, system);
  for (const bad of [
    { net: host.net },
    { uid: 1000 },
    { cgroup: '0::/' },
    { interfaces: {} },
    { interfaces: { ...system.interfaces, eth0: [] } },
  ])
    assert.throws(() => verifyAdmission(closed, g, { ...system, ...bad }));
  for (const bad of [
    { actor: 'other' },
    { run: randomUUID() },
    { ref: 'b'.repeat(64) },
    { lease: 'old' },
    { generation: 1 },
    { until: 0 },
  ])
    assert.throws(() => verifyAdmission(closed, { ...g, ...bad }, system));
  fs.closeSync(owner.fd);
  const original = Date.now;
  try {
    Date.now = () => g.until + 1;
    assert.throws(() => verifyAdmission(closed, g, system));
    assert.throws(() => admit(file, uid));
  } finally {
    Date.now = original;
  }
  const end = writer();
  assert.throws(() => releaseGate(end, randomUUID(), closed.digest));
  assert.throws(() => releaseGate(end, g.run, 'old'));
  assert.equal(releaseGate(end, g.run, closed.digest).state, 'released');
  fs.closeSync(end.fd);
  fs.closeSync(admit(file, uid));
  const again = writer();
  assert.throws(() => closeGate(again, g, queues, host));
  fs.closeSync(again.fd);
});
test('Закрытие запрещено при активной печати, занятой очереди, чужом процессе, lease или неполной истории', (t) => {
  const { paths, put } = fixture(t);
  put(paths[0] + '/current.json', { kind: 'print' });
  assert.throws(() => idle(paths, true));
  put(paths[0] + '/current.json', null);
  for (const [i, root] of paths.entries()) {
    const id = i ? 'stand-' + randomUUID() : '20261230-180842-190e';
    const dir = root + '/jobs/' + id;
    fs.mkdirSync(dir);
    assert.throws(() => idle(paths, true));
    for (const state of ['running', 'queued', 'unknown']) {
      put(dir + '/job.json', { id, state });
      assert.throws(() => idle(paths, true));
    }
    put(dir + '/job.json', { id, state: 'done' });
    if (i) {
      put(dir + '/runner.json', processIdentity());
      assert.throws(() => idle(paths, true));
      fs.unlinkSync(dir + '/runner.json');
      put(root + '/dispatch.json', { lease: { id: 'old' } });
      assert.throws(() => idle(paths, true));
      fs.unlinkSync(root + '/dispatch.json');
    }
    assert.equal(idle(paths, true)[i].jobs, 1);
  }
});
test('Нельзя заменить inode, подставить ссылку или обнулить журнал', (t) => {
  const { file, writer } = fixture(t);
  const w = writer();
  fs.renameSync(file, file + '.bak');
  fs.writeFileSync(file, '');
  assert.throws(w.read);
  fs.closeSync(w.fd);
  assert.throws(writer);
  fs.unlinkSync(file);
  fs.symlinkSync(file + '.bak', file);
  assert.throws(writer);
});
test('Через границу UID идёт только команда текущего окна. Нет доступа к PID или GUI', async (t) => {
  const { dir, g } = fixture(t);
  const socket = dir + '/control.sock';
  const command = { run: g.run, lease: g.lease, generation: g.generation, seq: 1, action: 'status' };
  const stream = (cmd) => Readable.from([Buffer.from(JSON.stringify({ token: 'a'.repeat(64), command: cmd }))]);
  const server = net.createServer({ allowHalfOpen: true }, async (client) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "(async()=>{let text='';for await(const part of process.stdin)text+=part;console.log(JSON.stringify(JSON.parse(text).command))})()",
      ],
      { stdio: [client, client, 'inherit'] },
    );
    await once(child, 'close');
    client.destroy();
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => server.close());
  fs.chmodSync(socket, 0o600);
  assert.deepEqual(await relay(stream(command), socket), command);
  for (const bad of [{ pid: 1 }, { action: 'frame' }, { action: 'shell' }])
    await assert.rejects(relay(stream({ ...command, ...bad }), socket));
});

test('Диспетчеры 0.15 и 0.16 требуют одно и то же исполнение 0.15, Windows отключён', () => {
  const h = {
    root: '/pool',
    ready: true,
    stopping: false,
    current: null,
    identity: { version: '0.15.0', sha256: pool },
    pool: {
      dispatcher: { version: '0.16.0', sha256: history },
      nodes: ['home-server', 'mac', 'windows'].map((nodeId) => ({
        nodeId,
        configured: nodeId !== 'windows',
        current: null,
      })),
    },
  };
  assert.equal(checkHealth(h, h.root, 2), history);
  assert.throws(() => checkHealth({ ...h, identity: h.pool.dispatcher }, h.root, 2));
  h.pool.dispatcher.version = '0.15.0';
  assert.throws(() => checkHealth(h, h.root, 2));
  h.pool.dispatcher.sha256 = pool;
  assert.equal(checkHealth(h, h.root, 2), pool);
  h.pool.nodes[0].current = 'unknown';
  assert.throws(() => checkHealth(h, h.root, 2));
  h.pool.nodes[0].current = null;
  h.pool.nodes[2].configured = true;
  assert.throws(() => checkHealth(h, h.root, 2));
});

test('Явный режим JVM передаёт только stdin по фиксированному адресу, без источника 0.2.5', async (t) => {
  const { dir, g } = fixture(t);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  fs.mkdirSync(dir + '/.config/tfc', { recursive: true });
  fs.writeFileSync(
    dir + '/.config/tfc/minecraft-stand-target.json',
    JSON.stringify({ kind: 'ssh', host: 'fixture.invalid' }),
  );
  fs.writeFileSync(
    dir + '/ssh',
    `#!${process.execPath}
const fs=require('node:fs');
if(process.argv.at(-1)!=='exec /opt/frontier-1198-05/bin/node /opt/frontier-1198-05/node_modules/@tfc/scripts/stand-control-source.mjs disposable'||process.env.TFC_STAND_CONTROL_TOKEN||process.argv.join(' ').includes('b'.repeat(64)))process.exit(4);
const {token,command}=JSON.parse(fs.readFileSync(0,'utf8'));
if(token!=='b'.repeat(64))process.exit(5);
console.log(JSON.stringify(command));`,
    { mode: 0o700 },
  );
  const run = (command) =>
    promisify(execFile)(process.execPath, ['stand-control-only.mjs', '--disposable', JSON.stringify(command)], {
      cwd: new URL('../', import.meta.url),
      env: { HOME: dir, PATH: dir, TFC_STAND_CONTROL_TOKEN: 'b'.repeat(64) },
    });
  const cmd = { action: 'status', run: g.run, lease: g.lease, generation: g.generation, seq: 1 };
  assert.deepEqual(JSON.parse((await run(cmd)).stdout), cmd);
  await assert.rejects(run({ ...cmd, action: 'frame' }));
});

test('Профиль 03 требует исходный освобождённый inode 02 и не обходит старого читателя', (t) => {
  const { file, writer, g, queues, host } = fixture(t);
  const pin = file + '.previous.json';
  const open = (exclusive = true) => priorLock(exclusive, file, pin, uid, uid);
  const save = (value) => fs.writeFileSync(pin, JSON.stringify(value), { mode: 0o600 });
  const st = fs.statSync(file);
  const meta = { run: g.run, dev: st.dev, inode: st.ino };
  save(meta);
  assert.throws(open);
  const w = writer();
  const closed = closeGate(w, g, queues, host);
  fs.closeSync(w.fd);
  save({ ...meta, sha256: closed.digest });
  assert.throws(open);
  const end = writer();
  const released = releaseGate(end, g.run, closed.digest);
  fs.closeSync(end.fd);
  const expected = { ...meta, sha256: released.digest };
  for (const wrong of [{ inode: 0 }, { dev: -1 }, { run: randomUUID() }, { sha256: 'f'.repeat(64) }]) {
    save({ ...expected, ...wrong });
    assert.throws(open);
  }
  save(expected);
  const fd = admit(file, uid);
  assert.throws(open);
  fs.closeSync(open(false).fd);
  fs.closeSync(fd);
  const owner = open();
  assert.throws(() => admit(file, uid));
  fs.closeSync(owner.fd);
  fs.rmSync(pin);
  assert.throws(open);
});
