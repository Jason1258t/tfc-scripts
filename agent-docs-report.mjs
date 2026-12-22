#!/usr/bin/env node
/**
 * Отчёт по агентским файлам (AGENTS.md, skills, docs/, docs/state/): размер каждого файла, бюджет на класс файла,
 * датированные записи и журнал там, где их быть не должно. npm run agent:docs; CI — только бюджеты (флаг --ci).
 *
 * Зачем: правила и справочники агентов читаются в контекст модели. Журнал в них рос с каждой задачей — «по требованию»
 * дошло до 154 тыс. токенов (dev #432). Журнал ведётся в dev-трекере, здесь — только текущее состояние. Как файл вырос
 * и сколько это стоило — задача оптимизации в трекере.
 *
 * Выход: 0 — бюджеты в порядке; 1 — бюджет превышен (или, вне --ci, в state/ найден журнал). Предупреждения код не меняют.
 */
import fs from 'node:fs';
import path from 'node:path';
import { measureTools } from './mcp-tools-size.mjs';
import { defaultRoot, packageRoot } from './repo-root.mjs';

const ROOT = defaultRoot(import.meta.url, {
  envKeys: ['TFC_PACK_ROOT', 'TFC_SITE_ROOT'],
});
const PACKAGE_ROOT = packageRoot(import.meta.url);
const installedScripts = !fs.existsSync(path.join(ROOT, 'scripts', 'package.json')) && ROOT !== PACKAGE_ROOT;
const CI = process.argv.includes('--ci');
const UPDATE = process.argv.includes('--update-baseline');
/** Файл сверх бюджета, но уже разбитый по смыслу: порог для CI — его зафиксированный размер (храповик: только не расти) */
const BASELINE_FILE = path.join(ROOT, 'docs', 'agent-docs.baseline.json');
const baseline = fs.existsSync(BASELINE_FILE) ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) : {};
const KB = 1024;
const TOKEN = 3.5; // байт на токен, как в плане #28: ориентир, не замер

/**
 * Класс файла → бюджет. Файл вне классов в отчёт не попадает.
 * Бюджет — потолок, а не цель: он останавливает рост, когда содержимое уже выжато. Поднимать его можно только с
 * записью в трекере: что добавилось в файл, почему это нельзя вынести, и почему прежний потолок был неверен.
 */
const CLASSES = [
  // tools/list — отдельный расход каждой сессии, не сумма исходных файлов.
  {
    name: 'MCP tools/list',
    budget: 80 * KB,
    metric: 'bytes',
    files: ['mcp:tfc-pack/tools/list'],
  },
  {
    name: 'MCP instructions',
    budget: 4 * KB,
    metric: 'instructions',
    files: ['mcp:tfc-pack/instructions'],
  },
  // 13 КБ: корневой AGENTS.md после чистки #432 — 12,6 КБ обязательных правил, которые больше нигде не лежат
  // (пакеты, workflow, документация, команды). 12 КБ не влезали на 0,6 КБ; дальше — уже вынос, не сжатие
  {
    name: 'правила',
    budget: 13 * KB,
    files: [
      'AGENTS.md',
      'CLAUDE.md',
      'src/AGENTS.md',
      'scripts/AGENTS.md',
      'scripts/mcp/AGENTS.md',
      'server/AGENTS.md',
    ],
  },
  { name: 'стартовый индекс', budget: 6 * KB, files: ['docs/STATE.md'] },
  {
    name: 'скилл',
    budget: 12 * KB,
    dir: '.claude/skills',
    deep: true,
    ends: '/SKILL.md',
  },
  {
    name: 'справочник',
    budget: 40 * KB,
    dir: 'docs',
    ends: '.md',
    skip: [
      'docs/STATE.md',
      // Инструкции для людей (игроков, хоста): агент их не грузит в контекст, бюджет токенов к ним не относится
      'docs/tfc-app.md',
      'docs/pack-server.md',
    ],
  },
  { name: 'состояние темы', budget: 30 * KB, dir: 'docs/state', ends: '.md' },
  // Инструкции для людей и планы прошлых задач: только размер, без бюджета
  {
    name: 'для людей',
    budget: Infinity,
    files: ['docs/tfc-app.md', 'docs/pack-server.md'],
  },
  { name: 'план', budget: Infinity, dir: 'docs/plans', ends: '.md' },
];

/** Где журнал запрещён: даты и `dev #N` — запись о событии, не состояние */
const NO_JOURNAL_DIR = 'docs/state/';
/** Ссылка на задачу в скобках-пояснениях допустима и в состоянии — не журнал */
const JOURNAL = [
  { what: 'дата', re: /\b20\d\d-\d\d-\d\d\b/ },
  { what: 'dev #N', re: /\(dev #\d+/ },
];
/**
 * Подсказка, не ошибка: строка похожа на запись журнала, а не на состояние. Только характерные формы — «Added …» в начале
 * строки, «was removed», «теперь»; present tense (adds, removes) и причастие-прилагательное (fixed names) — нормальные
 * правила, по ним подсказка не срабатывает.
 */
const PAST = 'added|fixed|removed|introduced|renamed|deleted|moved|replaced';
const HINT = [
  {
    what: 'прошедшее время',
    re: new RegExp(
      `^\\s*(?:[-*|]\\s*|\\*\\*)?(?:${PAST})\\s+(?:a|an|the|new|support|own|two|three|four|\\d)\\b|\\b(?:was|were|has been|have been|is now|are now)\\s+(?:${PAST})\\b|\\bnow (?:supports|provides|reads|uses)\\b`,
      'i',
    ),
  },
  {
    what: 'прошедшее время',
    re: /\b(добавил|исправил|устранил|реализовал|выпущен|теперь|больше не)\b/i,
  },
  {
    what: 'отчёт о проверке',
    re: /не провер(ено|ял(а)?\b|ялась)|\bnot (?:checked|verified|tested)\b|\bwas not run\b/i,
  },
];
/**
 * Классы, где подсказка имеет смысл: состояние и справочники. В правилах и скиллах «не проверено» — часть процедуры;
 * планы и инструкции для людей — рассказ о работе, прошедшее время там нормально.
 */
const HINTED = new Set(['стартовый индекс', 'справочник', 'состояние темы']);
/** Ограничение с владельцем — номер задачи, «accepted» или метка интерфейса в кавычках — не подсказка */
const OWNED = /#\d+|\baccepted\b|«[^»]*не провер[^»]*»/i;

const walk = (dir, out = [], deep = true) => {
  if (!fs.existsSync(dir)) return out;
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (fs.statSync(p).isDirectory()) {
      if (deep) walk(p, out);
    } else out.push(p);
  }
  return out;
};

const expand = (c) =>
  c.files
    ? c.files
        .map((f) => {
          if (installedScripts && f.startsWith('scripts/')) return path.join(PACKAGE_ROOT, f.slice('scripts/'.length));
          if (f === 'server/AGENTS.md' && !fs.existsSync(path.join(ROOT, f))) return null;
          return path.join(ROOT, f);
        })
        .filter(Boolean)
    : walk(path.join(ROOT, c.dir), [], c.deep ?? false).filter(
        (p) => p.endsWith(c.ends) && !(c.skip ?? []).some((s) => p === path.join(ROOT, s)),
      );

const size = (f) => (fs.existsSync(f) ? fs.statSync(f).size : null);
const fmt = (n) => (n >= KB ? `${(n / KB).toFixed(1)} КБ` : `${n} Б`);
/** ~4 105 ток. или ~40,2 тыс. ток. */
const fmtTok = (tok) => (tok >= 1000 ? `~${(tok / 1000).toFixed(1)} тыс. ток.` : `~${tok} ток.`);

const rows = [];
const over = [];
const journal = [];
const hints = [];

const mcp = await measureTools(); // Ошибка запуска/протокола останавливает и локальный отчёт, и CI.

for (const c of CLASSES) {
  for (const f of c.metric ? c.files : expand(c)) {
    const rel = c.metric
      ? f
      : installedScripts && f.startsWith(PACKAGE_ROOT + path.sep)
        ? 'scripts/' + path.relative(PACKAGE_ROOT, f)
        : path.relative(ROOT, f);
    const bytes = c.metric ? mcp[c.metric] : size(f);
    if (bytes === null) {
      if (c.files) over.push(`${rel}: нет файла`);
      continue;
    }
    const tok = Math.round(bytes / TOKEN);
    const pct = Math.round((bytes * 100) / c.budget);
    const allowed = Number.isFinite(c.budget) ? Math.max(c.budget, baseline[rel] ?? 0) : Infinity;
    rows.push({
      cls: c.name,
      rel,
      bytes,
      tok,
      pct,
      over: bytes > allowed,
      allowed,
    });
    if (bytes > allowed)
      over.push(
        `${rel}: ${fmt(bytes)} > ${fmt(allowed)} (${pct} % бюджета) — класс «${c.name}»${baseline[rel] ? ' (порог из docs/agent-docs.baseline.json)' : ''}`,
      );
    if (Number.isFinite(c.budget) && bytes > c.budget) rows.at(-1).note = 'над бюджетом';

    if (c.metric) continue;
    const text = fs.readFileSync(f, 'utf8');
    if (!CI) {
      const lines = text.split('\n');
      if (rel.startsWith(NO_JOURNAL_DIR)) {
        lines.forEach((l, i) => {
          for (const j of JOURNAL) {
            const m = l.match(j.re);
            if (m) journal.push(`${rel}:${i + 1}: ${j.what} «${m[0].trim()}» — ${l.trim().slice(0, 90)}…`);
          }
        });
      }
      // абзац или пункт списка целиком: перенос строки не разрывает «tracked as #N … not verified»
      const blocks = [];
      lines.forEach((l, i) => {
        const cont = /^\s+\S/.test(l) && blocks.length && !/^(\s*[-*]\s|#{1,6}\s|\||```)/.test(l);
        if (cont) blocks.at(-1).text += ` ${l.trim()}`;
        else blocks.push({ at: i + 1, text: l });
      });
      const h = new Map(); // что найдено → первые три номера строк
      if (HINTED.has(c.name))
        for (const b of blocks) {
          if (/^#/.test(b.text) || OWNED.test(b.text)) continue; // заголовок и ограничение с владельком — не подсказка
          for (const p of HINT) {
            if (!p.re.test(b.text) || (h.get(p.what)?.length ?? 0) >= 3) continue;
            h.set(p.what, [...(h.get(p.what) ?? []), b.at]);
          }
        }
      for (const [what, at] of h) hints.push(`${rel}:${at.join(', ')} — ${what}`);
    }
  }
}

if (UPDATE) {
  const next = {};
  for (const r of rows) {
    const c = CLASSES.find((x) => x.name === r.cls);
    if (Number.isFinite(c.budget) && r.bytes > c.budget) next[r.rel] = r.bytes;
  }
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`);
  console.log(
    `Базовый уровень записан: ${BASELINE_FILE} (${Object.keys(next).length} файлов сверх бюджета — им разрешено не расти).`,
  );
}

rows.sort((a, b) => b.bytes - a.bytes);
const totB = rows.reduce((s, r) => s + r.bytes, 0);
const totT = rows.reduce((s, r) => s + r.tok, 0);

console.log(`MCP tfc-pack: ${mcp.count} инструментов; tools/list ${mcp.bytes} Б; инструкции ${mcp.instructions} Б.`);
console.log(
  `Агентские файлы и MCP: ${rows.length}, ${fmt(totB)} ≈ ${fmtTok(totT).replace('~', '')} (байты / ${TOKEN})`,
);
if (rows.some((r) => r.note && !r.over))
  console.log(
    '~ — над бюджетом, но в пределах зафиксированного уровня (храповик): расти нельзя, уменьшать — можно и нужно',
  );
console.log('');
const w = Math.max(...rows.map((r) => r.rel.length));
for (const c of CLASSES) {
  const rs = rows.filter((r) => r.cls === c.name);
  if (!rs.length) continue;
  const sum = rs.reduce((s, r) => s + r.bytes, 0);
  const head = Number.isFinite(c.budget) ? `бюджет ${fmt(c.budget)} на файл` : 'без бюджета';
  console.log(`${c.name} (${head}) — ${fmt(sum)}:`);
  for (const r of rs)
    console.log(
      `  ${r.over ? '✗' : r.note ? '~' : ' '} ${r.rel.padEnd(w)}  ${fmt(r.bytes).padStart(9)}  ${fmtTok(r.tok).padStart(16)}  ${Number.isFinite(c.budget) ? `${String(r.pct).padStart(3)} %` : ''}`,
    );
  console.log('');
}

if (over.length) {
  console.error(`Бюджет превышен (${over.length}):`);
  for (const o of over) console.error(`  ${o}`);
  console.error(
    'Файл разросся — заведите задачу оптимизации: что в нём накопилось, почему и сколько это стоит в токенах, что вынести в трекер или в отдельный файл.',
  );
}
if (!CI) {
  if (journal.length) {
    console.error(`Журнал в состоянии (${journal.length}):`);
    for (const j of journal) console.error(`  ${j}`);
    console.error('Состояние — как работает сейчас, без дат. Даты и ход работы — в dev-трекере (dev_note).');
  }
  if (hints.length) {
    console.warn(`Проверить глазами — похоже на отчёт о прошлой задаче (${hints.length}):`);
    for (const h of hints) console.warn(`  ${h}`);
  }
}
if (!over.length && (CI || !journal.length)) console.log('Агентские файлы в порядке.');

process.exit(over.length || (!CI && journal.length) ? 1 : 0); // CI: только порог; локально — ещё журнал в state/
