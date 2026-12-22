import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const fingerprint = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const remoteId = /^stand-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const marker = (directory) => path.join(directory, 'submission.json');

export function hasSubmission(directory) {
  try {
    fs.lstatSync(marker(directory));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function unknownSubmission(id) {
  return new Error(
    'Задание ' +
      id +
      ': постановка не подтверждена. Сверьте через stand_wait id=' +
      id +
      '. Не повторяйте отправку или отмену до сверки.',
  );
}

function decide(directory, decision) {
  fs.writeFileSync(marker(directory), JSON.stringify(decision), { flag: 'wx', mode: 0o600, flush: true });
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Блокировка подготовки может устареть. Только победитель общей записи вправе
// отправить запрос или зафиксировать окончательный отказ без отправки.
export function preventSubmission(directory, id, state) {
  if (!['cancelled', 'error'].includes(state)) throw new Error('Недопустимый статус до отправки');
  try {
    decide(directory, { schema: 1, id, prevented: state });
  } catch (error) {
    if (error.code === 'EEXIST') throw unknownSubmission(id);
    throw error;
  }
}

// Один файл на локальное задание. Повреждённая или неполная запись запрещает повтор так же, как целая.
export async function submitOnce({ directory, job, connection, ref, key, send, list }) {
  const fail = () => {
    throw unknownSubmission(job.id);
  };
  if (
    connection?.kind !== 'bridge' ||
    !connection.socket ||
    !connection.file ||
    !sha(key) ||
    !sha(ref?.sha256) ||
    !Number.isSafeInteger(ref.size) ||
    ref.size <= 0
  )
    fail();
  const expected = {
    schema: 1,
    id: job.id,
    key,
    sha256: ref.sha256,
    size: ref.size,
    scope: fingerprint([connection.file, connection.socket, job.by, job.note, job.createdAt]),
  };
  const file = marker(directory);
  let first = false;
  if (send) {
    try {
      decide(directory, expected);
      first = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096 || fs.readFileSync(file, 'utf8') !== JSON.stringify(expected)) fail();
  const matches = (remote) =>
    remote?.key === key &&
    typeof remote.id === 'string' &&
    remoteId.test(remote.id) &&
    ['queued', 'running', 'done', 'error', 'cancelled'].includes(remote.state) &&
    !remote.missing &&
    remote.ref?.sha256 === ref.sha256 &&
    remote.ref.size === ref.size &&
    remote.by === job.by &&
    remote.note === job.note &&
    remote.retryOf === null;
  if (first) {
    const submitted = await Promise.resolve()
      .then(send)
      .catch(() => null);
    if (matches(submitted?.job)) return submitted;
  }
  // Отсутствие записи у отправителя не исключает фиксацию у worker.
  const snapshot = await Promise.resolve()
    .then(list)
    .catch(() => null);
  if (!Array.isArray(snapshot?.jobs)) fail();
  const found = snapshot.jobs.filter((candidate) => candidate?.key === key);
  if (
    found.length !== 1 ||
    !matches(found[0]) ||
    snapshot.jobs.filter((candidate) => candidate?.id === found[0].id).length !== 1
  )
    fail();
  return { job: found[0] };
}
