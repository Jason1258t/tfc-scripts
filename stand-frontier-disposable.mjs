/** Единственный родитель #1198.2. Никаких путей, свойств JVM или PID из команд управления. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { processIdentity } from '@tfc/minecraft-stand/process-identity';
import { superviseDisposable, checkServer } from './stand-frontier-supervisor.mjs';
import { ready, inspectWorld, loadedTime, observeTime, flush, emptyServer } from './stand-frontier-observe.mjs';
import {
  acquireSlot,
  authority,
  capacity,
  checkLease,
  claim,
  DISK,
  hash,
  ownsSlot,
  privateRoot,
  readPrivate,
  requireOwner as check,
  seal,
  SNAPSHOT,
} from './stand-frontier-guard.mjs';

const argsFile = 'libraries/net/neoforged/neoforge/21.1.251/unix_args.txt';
const runKey = 'FR18-VISIT-8f55dc90-1198-02';
const disposableFlag = '-Dfrontier.visit18.disposable=true';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function isolated() {
  return (
    fs.readlinkSync('/proc/self/ns/net') !== fs.readlinkSync('/proc/1/ns/net') &&
    Object.values(networkInterfaces())
      .flat()
      .every((address) => address.internal)
  );
}
export function serverArgs(memory, first) {
  check(Number.isSafeInteger(memory) && memory >= 4096 && memory <= 32768 && typeof first === 'boolean');
  return [
    '-Xmx' + memory + 'M',
    '-Duser.language=en',
    '-Duser.country=US',
    ...(first ? [disposableFlag] : []),
    '@' + argsFile,
    'nogui',
  ];
}
export function diskPins(disk) {
  check(hash(disk) === DISK);
  const proof = JSON.parse(disk);
  check(proof.manifest === SNAPSHOT && proof.job === '20261230-180842-190e' && proof.verdict === 'passed');
  const mods = Object.entries(proof.mods).map(([name, value]) => ['mods/' + path.basename(name), value]);
  check(mods.length === 5);
  return Object.fromEntries(mods);
}
export async function verifyTree(base, plan, first) {
  privateRoot(base);
  const files = plan.files,
    seen = new Set();
  check(files && Object.getPrototypeOf(files) === Object.prototype);
  async function visit(dir) {
    const directory = path.join(base, dir);
    check(fs.realpathSync(directory) === directory && !(fs.statSync(directory).mode & 0o022));
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
      const name = path.posix.join(dir, entry.name);
      check(!entry.isSymbolicLink());
      if (first) check(!['game/world', 'game/logs', 'game/crash-reports'].includes(name));
      if (entry.isDirectory()) {
        await visit(name);
        continue;
      }
      check(entry.isFile());

      check(Object.hasOwn(files, name) && /^[a-f0-9]{64}$/.test(files[name]));
      const file = path.join(base, name);
      const before = fs.lstatSync(file, { bigint: true });
      check(before.nlink === 1n && !(before.mode & 0o022n) && fs.realpathSync(file) === file);
      const sum = createHash('sha256');
      for await (const bytes of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }))
        sum.update(bytes);
      const after = fs.lstatSync(file, { bigint: true });
      check(before.ino === after.ino && before.ctimeNs === after.ctimeNs && sum.digest('hex') === files[name]);
      seen.add(name);
    }
  }
  // При повторном входе обычные свойства сервера уже переписаны Minecraft.
  if (first) await visit('');
  else {
    await visit('java');
    for (const dir of ['game/libraries', 'game/mods', 'game/kubejs']) await visit(dir);
  }
  for (const name of Object.keys(files))
    if (first || /^(java|game\/(mods|libraries|kubejs))\//.test(name)) check(seen.has(name));
}
function released(child, game) {
  if (!child || (child.exitCode === null && child.signalCode === null)) return false;
  const file = path.join(game, 'world/session.lock');
  const st = fs.lstatSync(file, { bigint: true });
  check(st.isFile() && fs.realpathSync(file) === file);
  return !fs
    .readFileSync('/proc/locks', 'utf8')
    .split('\n')
    .some((line) => line.includes(':' + st.ino + ' '));
}
function properties(game) {
  const values = checkServer(game);
  check(
    ['flat', 'minecraft:flat', 'minecraft\\:flat'].includes(values.get('level-type')) &&
      values.get('enable-command-block') === 'false' &&
      values.get('enable-status') === 'false' &&
      fs.readFileSync(path.join(game, 'eula.txt'), 'utf8').split(/\r?\n/).includes('eula=true'),
  );
}
export async function startDisposable(root) {
  check(process.platform === 'linux' && isolated());
  const { grant: g, lease, active, token } = authority(root, 'disposable');
  checkLease(lease, g);
  check(g.diskAccepted === true && g.permit === runKey && uuid.test(g.run) && lease.client === 'disposable');
  const body = readPrivate(root, 'disposable.json', 8388608);
  check(hash(body) === g.ref);
  const plan = JSON.parse(body),
    disk = readPrivate(root, 'disk.json'),
    pins = diskPins(disk);
  check(plan.run === g.run && plan.snapshot === SNAPSHOT && plan.exclusive === true && plan.legacyFenced === true);
  for (const [name, value] of Object.entries(pins)) check(plan.files['game/' + name] === value);
  check(plan.files['java/bin/java'] && plan.files['game/' + argsFile]);
  const release = acquireSlot(root, g.run);
  const base = path.join(root, g.run),
    game = path.join(base, 'game'),
    java = path.join(base, 'java/bin/java');
  let current,
    close,
    exited,
    world,
    ids,
    verified = false,
    second = false,
    firstChild;
  try {
    const reserved = capacity(plan.memoryMiB + 1536);
    const owned = () => active() && ownsSlot(root, g.run, process.pid) && isolated() && reserved();
    const demand = () => check(owned());
    const audit = (event, value) => seal(root, g.run + '-' + event + '.json', { at: Date.now(), ...value });
    const start = async (first) => {
      const args = serverArgs(plan.memoryMiB, first);
      await verifyTree(base, plan, first);
      properties(game);
      demand();
      if (first) {
        check(!fs.existsSync(path.join(game, 'world')));
        claim(root, g);
      } else
        check(
          world === fs.realpathSync(path.join(game, 'world')) &&
            fs.existsSync(path.join(world, 'level.dat')) &&
            released(current, game),
        );
      const child = spawn(java, args, {
        cwd: game,
        env: { HOME: base, LANG: 'C.UTF-8', JAVA_HOME: path.join(base, 'java'), PATH: path.dirname(java) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      current = child;
      child.stderr.resume();
      child.stdin.on('error', () => {});
      const phase = first ? 'first' : 'second';
      exited = new Promise((resolve) =>
        child.once('close', (code, signal) => resolve({ code, signal, at: Date.now() })),
      );
      child.stdout.resume();
      const started = once(child, 'spawn');
      const boot = ready(child);
      const cancel = new AbortController();
      const revoked = (async () => {
        while (!cancel.signal.aborted) {
          await delay(500, undefined, { signal: cancel.signal });
          demand();
        }
      })();
      try {
        await Promise.race([Promise.all([started, boot]), revoked]);
        await emptyServer(child);
      } finally {
        cancel.abort();
      }
      demand();
      world = fs.realpathSync(path.join(game, 'world'));
      check(world === path.join(game, 'world'));
      const identity = processIdentity(child.pid);
      check(identity && !identity.zombie);
      audit(phase + '-started', { identity, disposable: first });
      return child;
    };
    const main = pins['mods/frontier-0.1.0-beta.1.jar'],
      devtest = pins['mods/frontier-0.1.0-beta.1-devtest.jar'];
    const query = () => {
      demand();
      return loadedTime(current);
    };
    const slot = {
      owned,
      currentLease: () => lease,
      context: () => {
        demand();
        return {
          run: g.run,
          actor: g.actor,
          ref: g.ref,
          snapshot: plan.snapshot,
          disposable: true,
          primary: false,
          exclusive: true,
          publicPort: false,
          verifiedFiles: true,
          memoryReserved: true,
          fresh: true,
          outsideQueue: true,
          privateNetwork: true,
          players: 0,
          main,
          devtest,
          recreated: false,
        };
      },
      filesReleased: () => released(current, game),
      restored: () => released(current, game),
      async waitForChunk(x, z) {
        check(x === 200 && z === 200);
        await observeTime(query);
        return true;
      },
      async checkpoint(rows) {
        ids = rows
          .filter((s) => s.startsWith('FRONTIER VISIT18 id='))
          .slice(-6)
          .map((s) => s.split('id=')[1].split(' ')[0]);
        check(ids.length === 6);
        audit('six', await inspectWorld(game, ids));
      },
      async restartSameWorldWithoutProperty() {
        check(!second && ids?.length === 6);
        const first = await exited;
        check(first.signal === 'SIGKILL' && first.code === null && released(current, game));
        audit('first-exit', first);
        second = true;
        return start(false);
      },
      async waitTicks(n) {
        check(n === 200 && second);
        const from = await observeTime(query);
        const to = await observeTime(query, from);
        audit('ticks', { from, to });
      },
      async checkNpcFiles() {
        demand();
        check(second && ids?.length === 6);
        await flush(current);
        const records = await inspectWorld(game, ids.slice(1));
        audit('five', records);
        verified = true;
        return true;
      },
      checkCohort: () => verified,
    };
    const child = await start(true);
    firstChild = child;
    const binding = { slot, child, game, disk, grant: g, token, root };
    await superviseDisposable({ ...binding, preflight: true });
    close = await superviseDisposable(binding);
    // Во время перехода между JVM канал остаётся у одного и того же родителя.
    while (fs.existsSync(path.join(root, 'slot.lock'))) {
      if (
        !owned() ||
        current.exitCode !== null ||
        (current.signalCode !== null && (current !== firstChild || current.signalCode !== 'SIGKILL'))
      )
        break;
      await delay(200);
    }
    await close();
    const last = await exited;
    audit('final-exit', { ...last, second, verified });
    check(verified && second && last.code === 0 && !last.signal);
  } finally {
    try {
      if (close) await close();
    } finally {
      if (current && current.exitCode === null && current.signalCode === null && current.stdin.writable)
        current.stdin.end('stop\n');
      if (exited) await exited;
      if (!current || released(current, game)) release();
    }
  }
}
