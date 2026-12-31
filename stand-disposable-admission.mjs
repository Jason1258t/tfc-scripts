/** Владелец JVM не может записывать журнал допуска или снимать запрет очередей. */
import fs from 'node:fs';
import { networkInterfaces, userInfo } from 'node:os';
import { processIdentity } from '@tfc/minecraft-stand/process-identity';
import { demand, gate, priorLocks, lock, verifyReceipt } from './stand-admission.mjs';
import { seal } from './stand-frontier-guard.mjs';

export const stateRoot = '/var/lib/frontier-disposable-05/.local/state/tfc/frontier';
export function verifyAdmission(state, g, system) {
  const t = state.ticket;
  demand(
    state.state === 'closed' &&
      t.state === 'closed' &&
      t.actor === g.actor &&
      t.run === g.run &&
      t.lease === g.lease &&
      t.generation === g.generation &&
      t.ref === g.ref &&
      t.until === g.until,
  );
  demand(
    t.closedAt >= g.generation &&
      t.closedAt <= Date.now() &&
      g.until > Date.now() &&
      g.until - g.generation <= 14400000,
  );
  verifyReceipt(t.receipt, t.host.boot, t.closedAt);
  demand(
    system.uid > 0 &&
      system.uid !== 1000 &&
      system.user === 'frontier-disposable-05' &&
      system.cgroup === '0::/system.slice/frontier-disposable-05.service',
  );
  demand(
    t.host.boot === system.process.boot &&
      /^net:\[\d+\]$/.test(t.host.net) &&
      /^net:\[\d+\]$/.test(system.net) &&
      system.net !== t.host.net,
  );
  const links = system.interfaces;
  demand(
    Object.keys(links).length === 1 &&
      links.lo?.some((a) => a.address === '127.0.0.1') &&
      links.lo.every((a) => a.internal && ['127.0.0.1', '::1'].includes(a.address)),
  );
}
function observe() {
  return {
    uid: process.getuid(),
    user: userInfo().username,
    process: processIdentity(),
    net: fs.readlinkSync('/proc/self/ns/net'),
    interfaces: networkInterfaces(),
    cgroup: fs.readFileSync('/proc/self/cgroup', 'utf8').trim(),
  };
}
export function admitDisposable(root, g) {
  demand(root === stateRoot);
  const prior = priorLocks(true);
  const guard = lock(gate, true);
  const first = observe();
  verifyAdmission(guard.before, g, first);
  seal(root, g.run + '-admission.json', {
    at: Date.now(),
    digest: guard.before.digest,
    ticket: guard.before.ticket,
    system: first,
  });
  return () => {
    const state = guard.read(),
      system = observe();
    demand(
      prior.every((guard) => guard.read().digest === guard.before.digest) &&
        state.digest === guard.before.digest &&
        first.net === system.net &&
        first.process.start === system.process.start,
    );
    verifyAdmission(state, g, system);
    return true;
  };
}
