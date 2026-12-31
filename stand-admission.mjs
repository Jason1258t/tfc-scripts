/** Один неизменяемый inode на физическом узле. Удерживать описание файла до выхода процесса. */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const original = '/var/lib/stand-admission/home.lock';
const third = '/var/lib/stand-admission/home-03.lock';
const previous = '/var/lib/stand-admission/home-04.lock';
export const gate = '/var/lib/stand-admission/home-05.lock';
export const checksum = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const legacy = '04051d5b408e4fad9c8c396af001bbc5d81172706f77b10e810c5f856ae2d0ca';
export const history = 'e580481c2c24e8bea6729146ea9025331e970a8a2a339f28246ce76de54777ca';
export const pool = '62b914effa93959a909dbab5b74a6493a5ee61b6c10d5259251847dc5ca47d62';
export function demand(ok) {
  if (!ok) throw new Error('Приём закрыт или нет подтверждения свободного физического узла');
}

// flock привязан к открытому описанию файла. Дочерний процесс получает дубликат, а Node сохраняет исходный fd.
export function lock(file, exclusive, write = false, uid = 1000) {
  const c = fs.constants;
  const fd = fs.openSync(file, c.O_NOFOLLOW | c.O_NONBLOCK | (write ? c.O_RDWR | c.O_APPEND : c.O_RDONLY));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    demand(
      stat.isFile() &&
        stat.nlink === 1n &&
        stat.uid === BigInt(uid) &&
        (stat.mode & 0o777n) === 0o640n &&
        fs.realpathSync(file) === file,
    );
    const held = spawnSync(
      '/usr/bin/python3',
      ['-I', '-S', '-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_NB | fcntl.LOCK_' + (exclusive ? 'EX' : 'SH') + ')'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 },
    );
    demand(held.status === 0);
    function read() {
      const current = fs.lstatSync(file, { bigint: true });
      demand(
        current.ino === stat.ino &&
          current.dev === stat.dev &&
          current.nlink === 1n &&
          current.mode === stat.mode &&
          current.uid === stat.uid &&
          current.size > 0n &&
          current.size <= 65536n,
      );
      const data = Buffer.alloc(Number(current.size));
      demand(fs.readSync(fd, data, 0, data.length, 0) === data.length && data.at(-1) === 10);
      const rows = data.toString().trimEnd().split('\n');
      demand(rows[0] === 'stand-admission-v1' && rows.length <= 3 && data.toString() === rows.join('\n') + '\n');
      const ticket = rows[1] && JSON.parse(rows[1]);
      const release = rows[2] && JSON.parse(rows[2]);
      if (rows.length > 1) demand(ticket?.state === 'closed' && ticket.run && ticket.lease);
      if (rows.length === 3)
        demand(
          release?.state === 'released' &&
            release.run === ticket.run &&
            Number.isSafeInteger(release.at) &&
            release.at >= ticket.closedAt &&
            release.digest === checksum(rows[1]),
        );
      return { state: release ? 'released' : ticket ? 'closed' : 'open', ticket, release, digest: checksum(data) };
    }
    const before = read();
    return {
      fd,
      before,
      read,
      append(record) {
        demand(write && exclusive && read().digest === before.digest);
        const line = JSON.stringify(record) + '\n';
        demand(Buffer.byteLength(line) < 30000 && fs.writeSync(fd, line) === Buffer.byteLength(line));
        fs.fsyncSync(fd);
        return read();
      },
    };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

export function admit(file = gate, uid = 1000) {
  const guard = lock(file, false, false, uid);
  if (guard.before.state === 'closed') {
    fs.closeSync(guard.fd);
    demand(false);
  }
  return guard.fd;
}

export function verifyReceipt(receipt, boot, at) {
  demand(
    receipt.boot === boot &&
      receipt.legacy === legacy &&
      receipt.pool === pool &&
      [pool, history].includes(receipt.dispatcher) &&
      receipt.scripts === '0.2.2',
  );
  demand(Number.isSafeInteger(receipt.at) && receipt.at <= at && at - receipt.at <= 300000);
  demand(
    Array.isArray(receipt.participants) &&
      receipt.participants.length === 4 &&
      new Set(receipt.participants.map((p) => p.pid)).size === 4 &&
      receipt.participants.every(
        (p) =>
          p.boot === boot &&
          !p.exited &&
          !p.zombie &&
          Number.isSafeInteger(p.pid) &&
          p.pid > 1 &&
          typeof p.start === 'string' &&
          p.start.length > 0,
      ),
  );
  demand(
    Array.isArray(receipt.queues) &&
      receipt.queues.length === 4 &&
      receipt.queues.every(
        (q) => q.active === 0 && Number.isSafeInteger(q.jobs) && q.jobs >= 0 && /^[a-f0-9]{64}$/.test(q.digest),
      ),
  );
}

// Предыдущий журнал не изменяем. Перед выдачей всегда захватываем его первым.
// Эксклюзивное открытие выявляет даже оставшегося исполнителя с загрузчиком 0.4.0 или 0.4.1.
export function priorLock(exclusive, file = previous, pin = gate + '.previous.json', uid = 1000, admin = 0) {
  const prior = lock(file, exclusive, false, uid);
  try {
    const st = fs.lstatSync(pin);
    demand(
      st.isFile() &&
        st.uid === admin &&
        st.nlink === 1 &&
        !(st.mode & 0o022) &&
        st.size < 1024 &&
        fs.realpathSync(pin) === pin,
    );
    const expected = JSON.parse(fs.readFileSync(pin, 'utf8'));
    const actual = fs.fstatSync(prior.fd);
    demand(
      prior.before.state === 'released' &&
        prior.before.digest === expected.sha256 &&
        prior.before.ticket.run === expected.run &&
        actual.dev === expected.dev &&
        actual.ino === expected.inode,
    );
    return prior;
  } catch (e) {
    fs.closeSync(prior.fd);
    throw e;
  }
}

// Порядок одинаков для очередей, владельца и команд изменения состояния.
// Старые журналы открываются без права записи. Их inode сохраняются после освобождения.
export function priorLocks(exclusive, admin = 0) {
  const paths = [original, third, previous, gate];
  const held = [];
  try {
    for (let i = 0; i < paths.length - 1; i++)
      held.push(priorLock(exclusive, paths[i], paths[i + 1] + '.previous.json', 1000, admin));
    return held;
  } catch (error) {
    for (const entry of held) fs.closeSync(entry.fd);
    throw error;
  }
}
