#!/usr/bin/env node
/**
 * Границы MCP: объединённый список инструментов = чтение ∪ запись без пересечений, и Code Mode модуль экспортирует
 * функцию для каждого имени сервера (сервер строит byName с `handler: cm[t.name]` — без функции вызов падает).
 * Ловит инструмент, потерянный при разделении tfc-pack на серверы чтения и записи.
 *
 * Быстро и офлайн: без сети, пака и Firestore — только импорт списков и модулей.
 *
 *   node scripts/mcp-boundaries.mjs        (npm run mcp:boundaries)
 */
import assert from 'node:assert/strict';
import { TOOLS } from './mcp/tools.mjs';
import { INSTRUCTIONS_READ, TOOLS_READ } from './mcp/tools-read.mjs';
import { INSTRUCTIONS_WRITE, TOOLS_WRITE } from './mcp/tools-write.mjs';
import * as cmRead from './mcp/code-mode-read.mjs';
import * as cmWrite from './mcp/code-mode-write.mjs';
import { TOOLS as DEV_TOOLS } from './mcp-dev/tools.mjs';
import * as cmDev from './mcp-dev/code-mode-dev.mjs';
import { TOOLS as OCW_TOOLS } from './mcp-ocw/tools.mjs';
import * as cmOcw from './mcp-ocw/code-mode-ocw.mjs';

const names = (list) => list.map((t) => t.name);
const fnExports = (mod) => new Set(Object.keys(mod).filter((k) => typeof mod[k] === 'function'));

/**
 * Инструменты, живущие только на split-сервере и отсутствующие в объединённом: объявляются здесь явно, чтобы
 * расхождение с tools.mjs было намеренным, а не потерянным инструментом. `code` — песочница read-сервера (Code Mode).
 */
const SERVER_LOCAL = { read: ['code'], write: [] };

/** Каждый инструмент сервера обязан иметь одноимённую функцию в своём Code Mode модуле. Лишние (хелперы) — норма. */
function checkHandlers(label, list, mod) {
  const fns = fnExports(mod);
  const missing = names(list).filter((n) => !fns.has(n));
  assert.equal(missing.length, 0, `${label}: нет функции для ${missing.join(', ')}`);
}

const all = names(TOOLS);
const read = names(TOOLS_READ);
const write = names(TOOLS_WRITE);
const readServer = [...read, ...SERVER_LOCAL.read];
const writeServer = [...write, ...SERVER_LOCAL.write];

// 1. Внутри каждого сервера имя не повторяется.
for (const [label, list] of [
  ['объединённый tools.mjs', all],
  ['tfc-pack-read', readServer],
  ['tfc-pack-write', writeServer],
]) {
  const seen = new Set();
  const dup = list.filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
  assert.equal(dup.length, 0, `${label}: повтор имени — ${dup.join(', ')}`);
}

// 2. Границы: чтение и запись не пересекаются, вместе покрывают объединённый список.
const overlap = readServer.filter((n) => writeServer.includes(n));
assert.equal(overlap.length, 0, `чтение ∩ запись не пусто: ${overlap.join(', ')}`);
const lost = all.filter((n) => !readServer.includes(n) && !writeServer.includes(n));
assert.equal(
  lost.length,
  0,
  `недоступен агентам (нет ни в чтении, ни в записи): ${lost.join(', ')} — добавьте в tools-read.mjs или tools-write.mjs`,
);
const declared = new Set([...SERVER_LOCAL.read, ...SERVER_LOCAL.write]);
const alien = [...readServer, ...writeServer].filter((n) => !all.includes(n) && !declared.has(n));
assert.equal(
  alien.length,
  0,
  `имя есть у split-сервера, но нет ни в tools.mjs, ни в SERVER_LOCAL: ${alien.join(', ')}`,
);

// 3. Code Mode покрывает каждый инструмент каждого split-сервера.
checkHandlers('code-mode-read', TOOLS_READ, cmRead);
for (const n of SERVER_LOCAL.read) assert.equal(typeof cmRead[n], 'function', `code-mode-read: нет функции для ${n}`);
checkHandlers('code-mode-write', TOOLS_WRITE, cmWrite);
checkHandlers('code-mode-dev', DEV_TOOLS, cmDev);
checkHandlers('code-mode-ocw', OCW_TOOLS, cmOcw);

// 4. Инструкции split-серверов не пустые — агент узнаёт границу из initialize.
assert.ok(INSTRUCTIONS_READ.trim().length > 0, 'INSTRUCTIONS_READ пуст');
assert.ok(INSTRUCTIONS_WRITE.trim().length > 0, 'INSTRUCTIONS_WRITE пуст');

const covered = readServer.length + writeServer.length + DEV_TOOLS.length + OCW_TOOLS.length;
const local = declared.size ? ` (+${[...declared].join(', ')} только на split-серверах)` : '';
console.log(
  `Границы MCP в порядке: объединённый список ${all.length} = чтение ${read.length} + запись ${write.length} ` +
    `(без пересечений); Code Mode покрывает ${covered} инструментов split-серверов${local}.`,
);
