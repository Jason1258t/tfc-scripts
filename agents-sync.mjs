#!/usr/bin/env node
/**
 * Субагенты проекта: один источник — `agents/<name>.md` — раскладывается в папки харнессов, которые их читают.
 * `npm run agents:sync` — проверка + копия; `--check` — только проверка (CI): файлы в папках должны совпадать с источником.
 *
 * Зачем: у каждого харнесса своя папка, а держать три копии одного текста — они разъедутся. Источник один; копии
 * генерируются и не правятся руками.
 *
 * Проверка каждого определения: обязательные `name` (совпадает с именем файла) и `description`; `tools` — список
 * точных имён инструментов: харнесс сравнивает имена без шаблонов, запись вида `task_*` не сработала бы молча;
 * инструменты `mcp__<server>__*` сверяются с живым списком этого сервера.
 *
 * Выход: 0 — в порядке; 1 — ошибка (определение или рассинхронизация).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRoot } from './repo-root.mjs';

const ROOT = defaultRoot(import.meta.url, {
  envKeys: ['TFC_PACK_ROOT', 'TFC_SITE_ROOT'],
});
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const CHECK = process.argv.includes('--check');
const SRC = path.join(ROOT, 'agents');

/** Харнесс → папка, где он ищет определения. Непроверенное не раскладывается */
const TARGETS = [
  {
    harness: 'ZCode',
    dir: '.zcode/agents',
    how: 'parseAgentProfileFromMarkdown в рантайме читает <проект>/.zcode/agents при старте сессии',
  },
  {
    harness: 'Claude Code',
    dir: '.claude/agents',
    how: 'общепринятое расположение; локально не проверялось',
  },
];
/** Имена встроенных инструментов харнессов — не MCP, списком не проверяются */
const BUILTIN =
  /^(Read|Grep|Glob|Bash|Write|Edit|MultiEdit|NotebookEdit|TodoWrite|WebFetch|WebSearch|Skill|Agent|Task|BashOutput|KillShell|SlashCommand)$/;

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const failures = [];
const notes = [];

function parseFront(text, file) {
  const m = FRONT.exec(text);
  if (!m) return { fail: `${file}: нет frontmatter (--- … ---) в начале файла` };
  const fm = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      fm[key] = kv[2];
    } else if (/^\s+#/.test(line))
      return {
        fail: `${file}: комментарий # внутри frontmatter (строка «${line.trim().slice(0, 40)}») — YAML примешает его к соседнему значению; пояснения — в тело файла`,
      };
    else if (key && /^\s+/.test(line)) fm[key] += ` ${line.trim()}`;
    else if (line.trim())
      return {
        fail: `${file}: не разобранная строка frontmatter «${line.slice(0, 50)}»`,
      };
  }
  return { fm, body: m[2].trim() };
}

const splitList = (v) =>
  v === undefined
    ? []
    : String(v)
        .split(/[,\s]+/u)
        .map((x) => x.trim())
        .filter(Boolean);

/** Живой список инструментов MCP-сервера из .mcp.json (один запуск сервера на все проверки) */
function liveTools(server) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8'));
  } catch {
    return null;
  }
  const cfg = config.mcpServers?.[server];
  if (!cfg) return null;
  const out = execFileSync(process.execPath, [path.join(PACKAGE_ROOT, 'mcp-call.mjs'), server], {
    cwd: ROOT,
    env: {
      ...process.env,
      TFC_AGENT_NICK: process.env.TFC_AGENT_NICK ?? 'agents-sync',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 120_000,
  });
  return new Set([...out.matchAll(/^([a-z0-9_]+) — /gm)].map((m) => m[1]));
}

const live = new Map();
const mcpTools = (server) => {
  if (!live.has(server)) live.set(server, liveTools(server));
  return live.get(server);
};

if (!fs.existsSync(SRC)) {
  console.error(`Нет папки agents/ в ${ROOT}`);
  process.exit(1);
}
const files = fs
  .readdirSync(SRC)
  .filter((f) => f.endsWith('.md') && f.toUpperCase() !== 'README.MD')
  .sort();
const sources = [];
/** Определения с ошибкой: не раскладываются, пока их не починят */
const broken = [];

for (const f of files) {
  const file = `agents/${f}`;
  const p = parseFront(fs.readFileSync(path.join(SRC, f), 'utf8'), file);
  if (p.fail) {
    failures.push(p.fail);
    broken.push(f);
    continue;
  }
  const { fm, body } = p;
  const name = path.basename(f, '.md');
  if (fm.name !== name) failures.push(`${file}: name «${fm.name ?? ''}» должен совпадать с именем файла «${name}»`);
  if (!fm.description?.trim()) failures.push(`${file}: пустое description — харнесс отбрасывает определение`);
  if (!body) failures.push(`${file}: пустое тело — субагент без инструкции`);

  const tools = splitList(fm.tools);
  if (!tools.length) failures.push(`${file}: tools пуст — субагент без инструментов`);
  const dup = tools.filter((t, i) => tools.indexOf(t) !== i);
  if (dup.length) failures.push(`${file}: повторяются в tools: ${[...new Set(dup)].join(', ')}`);
  const wild = tools.filter((t) => /[*?]/.test(t));
  if (wild.length)
    failures.push(`${file}: шаблон в tools не работает (харнесс сравнивает имена точно): ${wild.join(', ')}`);
  for (const t of splitList(fm.disallowedTools))
    if (/[*?]/.test(t)) failures.push(`${file}: шаблон в disallowedTools не работает: ${t}`);

  for (const t of tools) {
    const m = /^mcp__([a-z0-9_-]+)__(.+)$/.exec(t);
    if (!m) {
      if (!BUILTIN.test(t))
        notes.push(
          `${file}: «${t}» — не встроенное имя и не mcp__<сервер>__<инструмент>; проверьте, что харнесс его знает`,
        );
      continue;
    }
    const known = mcpTools(m[1]);
    if (known === null) failures.push(`${file}: «${t}» — сервер «${m[1]}» не описан в .mcp.json`);
    else if (!known.has(m[2])) failures.push(`${file}: «${t}» — нет такого инструмента на сервере ${m[1]}`);
  }
  sources.push({
    file,
    name,
    bytes: Buffer.byteLength(body),
    tools: tools.length,
  });
}

console.log(`Субагенты: ${sources.length} в agents/`);
for (const s of sources)
  console.log(`  ${s.name.padEnd(16)} tools ${String(s.tools).padStart(2)}  инструкция ${s.bytes} Б`);

for (const t of TARGETS) {
  const dir = path.join(ROOT, t.dir);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    if (broken.includes(f)) continue;
    const from = path.join(SRC, f);
    const to = path.join(dir, f);
    const same = fs.existsSync(to) && fs.readFileSync(from, 'utf8') === fs.readFileSync(to, 'utf8');
    if (same) continue;
    if (CHECK) failures.push(`${t.dir}/${f}: отличается от agents/${f} — выполните npm run agents:sync`);
    else {
      fs.copyFileSync(from, to);
      console.log(`  → ${t.harness}: ${t.dir}/${f}`);
    }
  }
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md') && !files.includes(x))) {
    const stale = `${t.dir}/${f}: нет источника в agents/`;
    if (CHECK) failures.push(`${stale} — удалите`);
    else {
      fs.rmSync(path.join(dir, f));
      console.log(`  ← ${t.harness}: удалён ${t.dir}/${f} (нет источника)`);
    }
  }
}
console.log('Где ищет каждый харнесс:');
for (const t of TARGETS) console.log(`  ${t.harness.padEnd(12)} ${t.dir}  — ${t.how}`);
console.log(
  '  Codex, OpenCode, Gemini — папка субагентов не установлена (в их локальных справочниках не найдена); не раскладываются.',
);

for (const n of notes) console.warn(`  проверьте: ${n}`);
if (failures.length) {
  console.error(`Ошибки (${failures.length}):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(CHECK ? 'Субагенты в порядке, копии совпадают.' : 'Субагенты в порядке.');
