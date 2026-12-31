/** Локально у единственного оператора. Команд запуска и остановки служб здесь нет. */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { workerRequest } from '@tfc/minecraft-stand/queue-client';
import { processAlive, processIdentity } from '@tfc/minecraft-stand/process-identity';
import { gate, priorLocks, demand, checksum, legacy, pool, history, lock, verifyReceipt } from './stand-admission.mjs';

const home = '/home/master';
export const roots = [
  home + '/tfc-stand/queue',
  home + '/tfc-stand/standalone-430/v061/queue',
  home + '/.local/state/stand-pool/queue',
  home + '/.local/state/stand-pool/home',
];
const units = ['minecraft-stand', 'minecraft-stand-pool-queue', 'minecraft-stand-pool-home'];
const read = (file) => {
  const st = fs.lstatSync(file);
  demand(st.isFile() && st.size <= 16777216 && fs.realpathSync(file) === file);
  return JSON.parse(fs.readFileSync(file));
};
function missing(file) {
  try {
    fs.lstatSync(file);
    return false;
  } catch (e) {
    if (e.code === 'ENOENT') return true;
    throw e;
  }
}
export function idle(paths, offline) {
  demand(paths.length === 4 && new Set(paths).size === 4);
  return paths.map((root, i) => {
    const dir = root + '/jobs';
    demand(fs.realpathSync(dir) === dir);
    if (i === 0) {
      demand(read(root + '/current.json') === null && read(root + '/worker.json').scriptsRelease?.version === '0.2.2');
    } else {
      if (i >= 2) demand(read(root + '/role.json').role === (i === 2 ? 'pool' : 'slot'));
      if (offline) {
        demand(['worker.sock', 'startup.lock', 'recovery.lock'].every((name) => missing(root + '/' + name)));
        demand(!processAlive(read(root + '/owner.json')));
      }
      const dispatch = root + '/dispatch.json';
      if (!missing(dispatch)) demand(!read(dispatch).lease);
    }
    const ids = fs.readdirSync(dir).sort();
    const rows = ids.map((id) => {
      demand((i === 0 ? /^\d{8}-\d{6}-[a-f0-9]{4}$/ : /^stand-[0-9a-f-]{36}$/).test(id));
      const path = dir + '/' + id;
      const j = read(path + '/job.json');
      demand(j.id === id && ['done', 'error', 'cancelled'].includes(j.state) && !j.uncertain);
      if (offline && i > 0 && !missing(path + '/runner.json')) demand(!processAlive(read(path + '/runner.json')));
      return [id, j.state, j.seq];
    });
    return { jobs: ids.length, active: 0, digest: checksum(JSON.stringify(rows)) };
  });
}
function inactive(unit, user) {
  const output = execFileSync(
    '/usr/bin/systemctl',
    [...(user ? ['--user'] : []), 'show', unit + '.service', '-p', 'LoadState,ActiveState,MainPID,ControlGroup,Job'],
    { encoding: 'utf8', timeout: 5000 },
  );
  const data = Object.fromEntries(
    output
      .trim()
      .split('\n')
      .map((s) => s.split('=')),
  );
  demand(data.LoadState === 'loaded' && data.ActiveState === 'inactive' && data.MainPID === '0' && !data.Job);
  if (data.ControlGroup)
    demand(/^populated 0$/m.test(fs.readFileSync('/sys/fs/cgroup' + data.ControlGroup + '/cgroup.events', 'utf8')));
}
function noWorkers() {
  for (const name of units) inactive(name, true);
  for (const pid of fs.readdirSync('/proc').filter((s) => /^\d+$/.test(s))) {
    try {
      if (fs.statSync('/proc/' + pid).uid !== process.getuid()) continue;
      const argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
      demand(!argv.some((x) => /(^|\/)(stand-queue|print-worker)\.mjs$/.test(x)) && !/(^|\/)java$/.test(argv[0]));
    } catch (e) {
      if (!['ESRCH', 'ENOENT'].includes(e.code)) throw e;
    }
  }
}
function participant(p) {
  demand(processAlive(p));
  const dir = '/proc/' + p.pid + '/fd/';
  demand(
    fs.readdirSync(dir).some((f) => {
      try {
        return fs.readlinkSync(dir + f) === gate;
      } catch (e) {
        if (e.code === 'ENOENT') return false;
        throw e;
      }
    }),
  );
  return p;
}
export function checkHealth(h, root, i) {
  demand(
    h.root === root &&
      h.ready === true &&
      h.stopping === false &&
      h.current === null &&
      h.identity.version === (i === 1 ? '0.13.1' : '0.15.0') &&
      h.identity.sha256 === (i === 1 ? legacy : pool),
  );
  if (i !== 2) return;
  const { dispatcher, nodes } = h.pool;
  demand(
    ((dispatcher.version === '0.15.0' && dispatcher.sha256 === pool) ||
      (dispatcher.version === '0.16.0' && dispatcher.sha256 === history)) &&
      nodes.length === 3 &&
      nodes.every((n) => n.current === null) &&
      ['home-server', 'mac', 'windows'].every((id) =>
        nodes.some((n) => n.nodeId === id && n.configured === (id !== 'windows')),
      ),
  );
  return dispatcher.sha256;
}
async function inspect() {
  let dispatcher;
  const worker = read(roots[0] + '/worker.json');
  demand(
    worker.scriptsRelease?.integrity ===
      'sha512-1qKclkkWJmy+NMV8B9YYiAeb7mVTym/PacQcI1oF3DLzatn/hAPyAIyL/WD0amNARGiCvWcCHKddtieQL1cDXQ==',
  );
  const participants = [participant(processIdentity(worker.pid))];
  for (const [i, root] of roots.entries()) {
    if (!i) continue;
    const h = await workerRequest(root + '/worker.sock', { timeoutSeconds: 4 });
    dispatcher = checkHealth(h, root, i) ?? dispatcher;
    participants.push(participant(h.process));
  }
  demand(new Set(participants.map((p) => p.pid)).size === 4);
  return {
    at: Date.now(),
    boot: processIdentity().boot,
    legacy,
    pool,
    scripts: '0.2.2',
    dispatcher,
    participants,
    queues: idle(roots, false),
  };
}
export function closeGate(guard, request, after, host) {
  const { run, lease, generation, until, ref, actor, receipt } = request;
  const now = Date.now();
  demand(guard.before.state === 'open' && typeof actor === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(actor));
  verifyReceipt(receipt, host.boot, now);
  demand(receipt.participants.every((p) => !processAlive(p)));
  demand(
    after.length === 4 &&
      after.every((q) => q.active === 0) &&
      JSON.stringify(after) === JSON.stringify(receipt.queues),
  );
  demand(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(run) &&
      /^[a-zA-Z0-9_.-]{1,100}$/.test(lease) &&
      /^[a-f0-9]{64}$/.test(ref),
  );
  demand(
    Number.isSafeInteger(generation) &&
      Number.isSafeInteger(until) &&
      generation <= now &&
      now < until &&
      until - generation <= 14400000,
  );
  return guard.append({ state: 'closed', run, lease, actor, generation, until, ref, receipt, host, closedAt: now });
}
export function releaseGate(guard, run, digest) {
  const { before } = guard;
  demand(before.state === 'closed' && before.ticket.run === run && digest === before.digest);
  return guard.append({ state: 'released', run, at: Date.now(), digest: checksum(JSON.stringify(before.ticket)) });
}
async function main([action, run, digest, ...extra]) {
  demand(process.platform === 'linux' && hostname() === 'home-server' && process.getuid() === 1000 && !extra.length);
  const write = action === 'close' || action === 'release';
  priorLocks(write);
  const guard = lock(gate, write, write);
  if (action === 'release') {
    inactive('frontier-disposable', false);
    inactive('frontier-disposable-03', false);
    inactive('frontier-disposable-04', false);
    inactive('frontier-disposable-05', false);
    noWorkers();
    idle(roots, true);
    return releaseGate(guard, run, digest);
  }
  demand(!run && !digest);
  if (action === 'status') return guard.before;
  demand(guard.before.state === 'open');
  if (action === 'inspect') return inspect();
  demand(action === 'close');
  inactive('frontier-disposable', false);
  inactive('frontier-disposable-03', false);
  inactive('frontier-disposable-04', false);
  inactive('frontier-disposable-05', false);
  noWorkers();
  const input = fs.fstatSync(0);
  demand(input.isFile() && input.size <= 16384 && input.uid === process.getuid() && !(input.mode & 0o077));
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  return closeGate(guard, request, idle(roots, true), {
    boot: processIdentity().boot,
    net: fs.readlinkSync('/proc/self/ns/net'),
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
}
