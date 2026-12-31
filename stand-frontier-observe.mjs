/** Наблюдения из stdout дочернего процесса и с диска нового мира. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants as flags } from 'node:fs';
import { gunzipSync, inflateSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { readNbt } from '@tfc/core/nbt';
import { readBounded } from '@tfc/minecraft-stand/artifact-v1';
import { requireOwner as check, hash } from './stand-frontier-guard.mjs';

const limit = 8 * 1024 * 1024;
const pos = (3202n << 38n) | (3207n << 12n) | 200n;
function uuid(row, key) {
  const data = row.get(key)?.value;
  check(data instanceof Int32Array && data.length === 4);
  const hex = Array.from(data, (n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
function same(ids, expected) {
  check(ids.length === expected.length && new Set(ids).size === ids.length && expected.every((id) => ids.includes(id)));
}
// У созданных Minecraft регионов без сохранённых сущностей может не быть даже заголовка.
// Исключение ограничено файлами Anvil. К общему чтению артефактов оно не применяется.
async function regionBytes(game, name) {
  check(/^r\.-?\d+\.-?\d+\.mca$/.test(name));
  const relative = 'world/entities/' + name;
  const file = path.resolve(game, relative);
  const before = await fs.lstat(file, { bigint: true });
  check(before.isFile() && before.nlink === 1n && (await fs.realpath(file)) === file);
  if (before.size !== 0n) return readBounded(game, relative, 64 * 1024 * 1024);
  const sameEmpty = (st) =>
    check(
      st.isFile() &&
        st.size === 0n &&
        st.nlink === 1n &&
        st.dev === before.dev &&
        st.ino === before.ino &&
        st.ctimeNs === before.ctimeNs,
    );
  const fd = await fs.open(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
  try {
    sameEmpty(await fd.stat({ bigint: true }));
    check((await fd.read(Buffer.alloc(1), 0, 1, 0)).bytesRead === 0);
    sameEmpty(await fd.stat({ bigint: true }));
    sameEmpty(await fs.lstat(file, { bigint: true }));
    check((await fs.realpath(file)) === file);
    return Buffer.alloc(0);
  } finally {
    await fd.close();
  }
}
export async function inspectWorld(game, expected) {
  check([5, 6].includes(expected.length) && new Set(expected).size === expected.length);
  const bytes = await readBounded(game, 'world/data/frontier_visitor_recovery.dat', limit);
  const data = (await readNbt(gunzipSync(bytes, { maxOutputLength: limit }))).root.value.get('data').value;
  const rows = data.get('Intents').value.map((t) => t.value);
  const intents = rows.map((row) => {
    check(
      uuid(row, 'Owner') === '00000000-0000-04ae-0000-000000000001' &&
        row.get('Core')?.value === pos &&
        row.get('Dimension')?.value === 'minecraft:overworld' &&
        row.get('Retiring')?.value === 0,
    );
    return uuid(row, 'Npc');
  });
  same(intents, expected);
  const traders = rows.filter((row) => row.has('Stall'));
  same(
    traders.map((row) => uuid(row, 'Npc')),
    expected.slice(0, expected.length - 3),
  );
  check(new Set(traders.map((row) => row.get('Stall').value)).size === traders.length);
  const entities = [],
    files = [];
  const directory = path.resolve(game, 'world/entities');
  check((await fs.realpath(directory)) === directory);
  const regions = await fs.readdir(directory);
  for (const name of regions) {
    const region = await regionBytes(game, name);
    files.push({ name, sha256: hash(region) });
    if (region.length === 0) continue;
    // RegionFile.flush() синхронизирует данные, но padToFullSector выполняется только при close().
    // Допускаем отсутствие хвостового выравнивания, никогда не дописываем байты в доказательство.
    check(region.length >= 8192);
    const sectors = Math.ceil(region.length / 4096);
    const used = new Set();
    for (let i = 0; i < 4096; i += 4) {
      const offset = region.readUIntBE(i, 3) * 4096,
        size = region[i + 3] * 4096;
      if (!offset && !size) continue;
      check(offset >= 8192 && size && offset + 5 <= region.length && offset + size <= sectors * 4096);
      for (let pos = offset; pos < offset + size; pos += 4096) {
        check(!used.has(pos));
        used.add(pos);
      }
      const n = region.readUInt32BE(offset);
      check(n > 1 && n + 4 <= size && offset + 4 + n <= region.length && region[offset + 4] === 2);
      const { buffer: chunk, engine } = inflateSync(region.subarray(offset + 5, offset + 4 + n), {
        maxOutputLength: limit,
        info: true,
      });
      check(engine.bytesWritten === n - 1);
      check(chunk[0] === 10);
      const list = (await readNbt(chunk)).root.value.get('Entities').value;
      for (const { value } of list)
        if (value.get('id')?.value?.startsWith('easy_npc:')) entities.push(uuid(value, 'UUID'));
    }
  }
  same(await fs.readdir(directory), regions);
  same(entities, expected);
  return { intents, entities, files, registry: hash(bytes) };
}

// Не использовать задержку по часам в качестве доказательства тиков.
export async function observeTime(query, start = null) {
  const until = performance.now() + 35000;
  let previous = start;
  while (performance.now() < until) {
    const tick = await query();
    if (tick !== null) {
      check(Number.isSafeInteger(tick) && tick >= 0 && (previous === null || tick >= previous));
      if (start === null || tick - start >= 200) return tick;
      previous = tick;
    }
    await delay(2000);
  }
  throw new Error('Не подтверждены загрузка чанка и ход игровых тиков');
}

function answer(child, text, pattern, timeout) {
  return new Promise((resolve, reject) => {
    let partial = '';
    const end = (result) => {
      clearTimeout(timer);
      child.stdout.off('data', read);
      child.stdout.off('end', fail);
      child.stdin.off('error', fail);
      if (!result) reject(new Error('Нет наблюдения от своей JVM'));
      else resolve(result);
    };
    const fail = () => end(null);
    const read = (data) => {
      partial += data.toString('utf8');
      if (partial.length > 262144) return fail();
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const line of lines) {
        if (
          line.includes('ASSERTFAIL') ||
          /Incorrect argument for command|Unknown or incomplete command|<--\[HERE\]/.test(line)
        )
          return fail();
        if (!/^\[[^\]]+\] \[Server thread\/INFO\]/.test(line)) continue;
        const match = pattern.exec(line.trimEnd());
        if (match) return end(match);
      }
    };
    const timer = setTimeout(fail, timeout);
    child.stdout.on('data', read);
    child.stdout.once('end', fail);
    child.stdin.once('error', fail);
    if (text) child.stdin.write(text + '\n');
  });
}
export const ready = (child) => answer(child, null, /: Done \([0-9.]+s\)! For help, type "help"$/, 600000);
// У отдельной проверки чанка есть явные ответы даже при отсутствии загрузки.
export async function waitLoaded(child) {
  const end = performance.now() + 35000;
  while (performance.now() < end) {
    const m = await answer(child, 'execute if loaded 3202 200 3207', /: Test (passed|failed)$/, 5000);
    if (m[1] === 'passed') return;
    await delay(250);
  }
  throw new Error('Чанк проверяемого мира не загружен');
}

// В сборке 6dff time query gametime отвергается. Читаем именно счётчик игровых тиков сохранённого мира.
export async function savedTime(child, game) {
  await waitLoaded(child);
  await flush(child);
  const bytes = await readBounded(game, 'world/level.dat', limit);
  const tick = (await readNbt(gunzipSync(bytes, { maxOutputLength: limit }))).root.value
    .get('Data')
    ?.value.get('Time')?.value;
  check(typeof tick === 'bigint' && tick >= 0n && tick <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(tick);
}
export const flush = (child) => answer(child, 'save-all flush', /: Saved the game$/, 30000);

export const emptyServer = (child) =>
  answer(child, 'list', /: There are 0 of a max of [0-9]+ players online:\s*$/, 5000);
