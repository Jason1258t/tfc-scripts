/** Состояние принадлежит локальной службе. Клиенту управления доступен только сокет. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { digest } from '@tfc/minecraft-stand/passport';
import { processIdentity, processAlive } from '@tfc/minecraft-stand/process-identity';

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const SNAPSHOT = '283e8d5ce472bfddc661acf3f578a41609c4e33fc132500b810df41dc1fe3029';
export const DISK = '4997f7d13c6752a26b27ab93d8253349b26fe2759a1d3b8722b22e19fe00e18a';
export function requireOwner(ok) {
  if (!ok) throw new Error('unsupported: нет подтверждения владельца физического слота');
}
export function privateRoot(root) {
  const st = fs.lstatSync(root);
  requireOwner(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077) && fs.realpathSync(root) === root);
}
export function readPrivate(root, name, max = 1048576) {
  privateRoot(root);
  requireOwner(path.basename(name) === name);
  const fd = fs.openSync(
    path.join(root, name),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const st = fs.fstatSync(fd);
    requireOwner(
      st.isFile() &&
        st.uid === process.getuid() &&
        !(st.mode & 0o077) &&
        st.nlink === 1 &&
        st.size > 0 &&
        st.size <= max,
    );
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export const readPlan = (root, name) => JSON.parse(readPrivate(root, name));
export function seal(root, name, data) {
  privateRoot(root);
  requireOwner(path.basename(name) === name);
  const fd = fs.openSync(path.join(root, name), 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
const lock = 'physical-slot.json';
export function ownsSlot(root, run, pid) {
  const owner = readPlan(root, lock);
  return owner.run === run && owner.process.pid === pid && processAlive(owner.process);
}
export function acquireSlot(root, run) {
  seal(root, lock, { run, process: processIdentity() });
  return () => {
    requireOwner(ownsSlot(root, run, process.pid));
    fs.unlinkSync(path.join(root, lock));
  };
}

// Контракт полностью готов до первого запуска. Перезапись или удаление файла отзывает окно.
export function authority(root, kind) {
  const bytes = readPrivate(root, 'window.json');
  const { grant, token, lease } = JSON.parse(bytes);
  requireOwner(
    grant?.kind === kind &&
      grant.approved === true &&
      /^[a-f0-9]{64}$/.test(grant.ref) &&
      /^[a-f0-9]{64}$/.test(token) &&
      ['actor', 'run', 'permit', 'lease'].every(
        (k) => typeof grant[k] === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(grant[k]),
      ) &&
      Number.isSafeInteger(grant.generation) &&
      grant.generation > 0 &&
      grant.generation <= Date.now() &&
      Number.isSafeInteger(grant.until) &&
      grant.until <= Date.now() + 14400000,
  );
  const deadline = performance.now() + grant.until - Date.now();
  function active() {
    requireOwner(
      performance.now() < deadline && Date.now() < grant.until && bytes.equals(readPrivate(root, 'window.json')),
    );
    return true;
  }
  active();
  return { grant, token, lease, active };
}
export function claim(root, grant) {
  for (const name of ['slot.lock', 'control.sock', 'permit-' + digest(grant.permit), 'run-' + digest(grant.run)])
    requireOwner(!fs.existsSync(path.join(root, name)));
  // При сбое либо неопределённом исходе повторно запускать процесс нельзя.
  for (const key of ['permit', 'run', 'ref'])
    seal(root, 'claimed-' + key + '-' + hash(grant[key]), { run: grant.run, ref: grant.ref, time: Date.now() });
}
export function checkLease(lease, g) {
  requireOwner(
    lease?.job === g.run &&
      lease.id === g.lease &&
      lease.actor === g.actor &&
      lease.ref === g.ref &&
      lease.since === g.generation &&
      Number.isSafeInteger(lease.openedAt) &&
      lease.openedAt >= lease.since &&
      lease.openedAt <= Date.now() &&
      !lease.closing &&
      lease.until >= g.until &&
      g.until > Date.now(),
  );
}
export function capacity(mib) {
  requireOwner(Number.isSafeInteger(mib) && mib >= 1024);
  const group = fs
    .readFileSync('/proc/self/cgroup', 'utf8')
    .trim()
    .match(/^0::(\/[^\n]+)$/)?.[1];
  requireOwner(group && !group.includes('..'));
  const dir = path.join('/sys/fs/cgroup', group);
  const limit = Number(fs.readFileSync(path.join(dir, 'memory.max'), 'utf8'));
  const used = Number(fs.readFileSync(path.join(dir, 'memory.current'), 'utf8'));
  const available = Number(fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)/m)?.[1]) * 1024;
  const bytes = mib * 1048576;
  requireOwner(Number.isSafeInteger(limit) && limit - used >= bytes && available > bytes + 512 * 1048576);
  return () =>
    fs.readFileSync('/proc/self/cgroup', 'utf8').trim() === '0::' + group &&
    Number(fs.readFileSync(path.join(dir, 'memory.max'), 'utf8')) === limit &&
    Number(fs.readFileSync(path.join(dir, 'memory.current'), 'utf8')) < limit;
}
