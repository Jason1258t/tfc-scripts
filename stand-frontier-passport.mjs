/** Сверка физического каталога до первого запуска. Список поступает только от владельца. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export const GUI = Object.freeze({
  guiManifest: 'e954313a02986cd1b19bf713e092e9943ccabba4cb1e9a51eb5cb411066f24d1',
  jar: '5d5f57016028046a8920e465c9b88a0ad7fd6c8f2b92f185b503ada8138268e4',
  passport: 'db7989782e6c8c3ec2f0a5e9aae678c875b5fc13d14f2ac0cd8e226355ba89b5',
  version: 'neoforge-21.1.251',
  player: 'FrontierA',
  uuid: '9b912dabb4c932d7a2e86e6d9e13e189',
});
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function check(valid) {
  if (!valid) throw new Error('Не подтверждён полный профиль GUI A');
}

export function readPlayerList(bytes) {
  check(Buffer.isBuffer(bytes) && sha(bytes) === GUI.guiManifest);
  const rows = bytes.toString('utf8').split('\n');
  check(rows.pop() === '' && rows.length === 2644);
  const list = new Map(rows.map((line) => [line.slice(66), line.slice(0, 64)]));
  check(
    list.size === 2644 &&
      list.get('mods/frontier-0.1.0-beta.1.jar') === GUI.jar &&
      ![...list.keys()].some((name) => name.toLowerCase().includes('devtest')),
  );
  return list;
}

// Вспомогательная проверка для локальных файлов. Только readPlayerList выбирает допустимый перечень GUI.
export async function verifyFiles(root, list, signal) {
  check(path.isAbsolute(root) && (await fs.realpath(root)) === root);
  for (const [name, hash] of list) {
    signal?.throwIfAborted();
    check(name.split('/').every((part) => part && part !== '.' && part !== '..' && !part.includes('\\')));
    const full = path.join(root, name);
    check((await fs.realpath(full)) === full);
    const file = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const first = await file.stat({ bigint: true });
      check(first.isFile());
      const sum = createHash('sha256');
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) sum.update(chunk);
      const last = await fs.lstat(full, { bigint: true });
      check(
        first.dev === last.dev &&
          first.ino === last.ino &&
          first.ctimeNs === last.ctimeNs &&
          sum.digest('hex') === hash,
      );
    } finally {
      await file.close();
    }
  }
  const pending = ['mods', 'kubejs', 'config/ftbquests/quests'];
  while (pending.length) {
    signal?.throwIfAborted();
    const folder = pending.pop();
    const full = path.join(root, folder);
    check((await fs.realpath(full)) === full);
    for (const entry of await fs.readdir(full, { withFileTypes: true })) {
      const name = folder + '/' + entry.name;
      if (entry.isDirectory()) pending.push(name);
      else check(entry.isFile() && list.has(name));
    }
  }
}

export async function verifyPlayerDirectory(game, bytes, signal) {
  await verifyFiles(game, readPlayerList(bytes), signal);
  return { guiManifest: GUI.guiManifest, jar: GUI.jar, files: 2644 };
}
