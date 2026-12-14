#!/usr/bin/env node
/**
 * Аудит и безопасная очистка рабочего пространства: worktree, локальные и удалённые ветки.
 *
 * Что делает:
 * 1. Перечисляет worktree репозитория, локальные ветки и ветки origin.
 * 2. Сопоставляет ветки с задачами разработки (сервер сборки, /dev/tasks) по полю branch и по имени
 *    `feat/ocw-<id>-…`, которое создаёт воркер.
 * 3. Классифицирует: активная задача, закрытая (done/dropped), влита в main, грязная, осиротевшая.
 * 4. В режиме --apply удаляет только безопасное: worktree чистый и влит в main, ветка влита в main;
 *    ветки закрытых, но невлитых задач — только в отчёт, пока не передан --allow-unmerged.
 *    Перед каждым удалением — git bundle с манифестом в архив (~/.cache/tfc-plans/workspace-archive).
 *
 * По умолчанию — только чтение и отчёт. Ничего не удаляется без --apply.
 *
 * Отдельный режим `--repair-main` — служба гигиены основного клона: очередь воркера стоит, если в клоне остались
 * изменённые отслеживаемые файлы. Клон лечится только безопасное: старый снимок (содержимое уже есть в истории) —
 * восстановление из origin/main, незакоммиченные файлы — перенос в архив, подмодуль — update по указателю HEAD.
 * Уникальные правки не трогаются: код возврата 2 значит «нужен человек» (0 — клон чист или вылечен сам).
 *
 * Примеры:
 *   npm run workspaces                       # отчёт по репозиторию из текущего каталога
 *   npm run workspaces -- --apply            # удалить безопасное локально
 *   npm run workspaces -- --apply --remote   # ещё и влитые ветки origin (git push --delete)
 *   npm run workspaces -- --json             # машинный вывод для автоматизации
 *   npm run workspaces -- --repo /path/to/clone --apply
 *   npm run workspaces -- --repair-main --apply --json   # служба: вылечить основной клон (код 0/2)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packServer } from './pack-fetch.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Статусы задач трекера: открытые и закрытые. */
const OPEN = new Set(['backlog', 'todo', 'queued', 'doing', 'review']);
const CLOSED = new Set(['done', 'dropped']);

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(usage());
  process.exit(0);
}

main().catch((e) => {
  console.error(`Ошибка: ${e.message}`);
  process.exit(1);
});

async function main() {
  const root = repoRoot(args.repo);
  if (args.repairMain) {
    const repaired = repairMain(root);
    console.log(args.json ? JSON.stringify(repaired, null, 2) : renderRepair(repaired));
    process.exitCode = repaired.unresolved.length ? 2 : 0;
    return;
  }
  const main = root;
  const tasks = await loadTasks();
  const branchTasks = indexTasks(tasks);
  const now = Date.now();
  const report = {
    repo: root,
    mode: args.apply ? 'apply' : 'dry-run',
    remote: Boolean(args.remote),
    archive: null,
    removed: [],
    planned: [],
    archived: [],
    kept: [],
    review: [],
    failures: [],
  };

  const worktrees = listWorktrees(root);
  const mainPath = realpath(main);
  const checkedOut = new Set(worktrees.filter((w) => w.branch).map((w) => w.branch));
  const cwd = realpath(process.cwd());

  // 1. Worktree: снимаем только чистые и влитые; внешние каталоги (Codex, OpenCode) не трогаем автоматически.
  for (const wt of worktrees) {
    if (wt.path === mainPath || wt.bare) continue;
    const item = describeWorktree(root, wt, branchTasks, now);
    if (item.verdict === 'keep') {
      report.kept.push(item);
      continue;
    }
    if (item.verdict === 'review') {
      report.review.push(item);
      continue;
    }
    // verdict remove
    if (cwd === wt.path || cwd.startsWith(wt.path + path.sep)) {
      item.reason += '; сессия запущена из этого worktree — пропущено';
      report.kept.push(item);
      continue;
    }
    if (args.apply) {
      const archived = archiveBranch(root, item.branch, item);
      if (!archived.ok) {
        item.reason += `; архив не создан: ${archived.error}`;
        report.failures.push(item);
        continue;
      }
      report.archived.push(archived.entry);
      const removed = removeWorktree(root, wt.path, item.branch);
      if (!removed.ok) {
        item.reason += `; удаление не удалось: ${removed.error}`;
        report.failures.push(item);
        continue;
      }
      report.removed.push(item);
    } else {
      report.planned.push(item);
    }
  }

  // 2. Локальные ветки без worktree.
  for (const branch of listLocalBranches(root)) {
    if (branch === 'main' || checkedOut.has(branch)) continue;
    const item = describeBranch(root, branch, branchTasks, now);
    if (item.verdict === 'keep') {
      report.kept.push(item);
      continue;
    }
    if (item.verdict === 'review') {
      report.review.push(item);
      continue;
    }
    if (args.apply) {
      const archived = archiveBranch(root, branch, item);
      if (!archived.ok) {
        item.reason += `; архив не создан: ${archived.error}`;
        report.failures.push(item);
        continue;
      }
      report.archived.push(archived.entry);
      // Невлитая закрытая ветка удаляется только с --allow-unmerged, и к этому моменту она уже в архиве.
      const force = args.allowUnmerged && item.closed && !item.merged;
      const removed = git(root, ['branch', force ? '-D' : '-d', branch]);
      if (!removed.ok) {
        item.reason += `; ветка не удалена: ${removed.err || removed.out}`;
        report.failures.push(item);
        continue;
      }
      report.removed.push(item);
    } else {
      report.planned.push(item);
    }
  }

  // 3. Ветки origin: только с --remote; закрытые, но невлитые — с --allow-unmerged.
  if (args.remote) {
    const fetched = fetchOrigin(root);
    if (!fetched.ok) {
      console.warn(
        `Предупреждение: git fetch --prune origin не удался (${fetched.err || fetched.out}) — работаю по текущим локальным refs origin.`,
      );
    }
    for (const remote of listRemoteBranches(root)) {
      const item = describeBranch(root, remote.branch, branchTasks, now, remote.ref);
      item.remote = true;
      if (item.verdict === 'keep') {
        report.kept.push(item);
        continue;
      }
      if (item.verdict === 'review') {
        report.review.push(item);
        continue;
      }
      if (!args.apply) {
        report.planned.push(item);
        continue;
      }
      const archived = archiveBranch(root, remote.ref, item);
      if (!archived.ok) {
        item.reason += `; архив не создан: ${archived.error}`;
        report.failures.push(item);
        continue;
      }
      report.archived.push(archived.entry);
      const removed = git(root, ['push', 'origin', '--delete', remote.branch]);
      if (!removed.ok) {
        item.reason += `; origin не удалил: ${removed.err || removed.out}`;
        report.failures.push(item);
        continue;
      }
      report.removed.push(item);
    }
  }

  if (args.apply) git(root, ['worktree', 'prune']);

  report.archive = writeManifest(root, report);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else console.log(render(report));
}

/**
 * Служба гигиены основного клона (--repair-main). Очередь воркера стоит, если в клоне остались изменённые
 * отслеживаемые файлы, поэтому безопасные остатки лечатся здесь, а чужие правки остаются человеку.
 * Код возврата: 0 — клон чист (или вылечен), 2 — есть то, что трогать нельзя.
 */
function repairMain(root) {
  const report = {
    repo: root,
    mode: args.apply ? 'apply' : 'dry-run',
    main: {
      branch: git(root, ['branch', '--show-current']).out,
      head: git(root, ['rev-parse', '--short', 'HEAD']).out,
      originMain: git(root, ['rev-parse', '--short', 'origin/main']).out || null,
    },
    items: [],
    resolved: 0,
    unresolved: [],
    archive: null,
  };
  const ref = report.main.originMain ? 'origin/main' : 'HEAD';
  const blockers = mainCloneBlockers(root);
  if (blockers.length) {
    report.unresolved.push(...blockers);
    return report;
  }
  const entries = statusEntries(root);
  if (!entries.length) return report;

  const restore = [];
  const move = [];
  const update = [];
  const fail = (file, detail) => {
    const item = report.items.find((x) => x.path === file);
    if (item) Object.assign(item, { verdict: 'kept', detail });
    else report.items.push({ path: file, kind: 'modified', verdict: 'kept', detail });
  };

  for (const entry of entries) {
    const file = entry.path;
    if (entry.xy === '??') {
      if (tooFresh(root, file)) {
        report.items.push({
          path: file,
          kind: 'untracked',
          verdict: 'skip',
          detail: 'свежий файл — возможно, идёт работа',
        });
        continue;
      }
      report.items.push({ path: file, kind: 'untracked', verdict: 'moved', detail: 'переносится в архив' });
      move.push(file);
      continue;
    }
    if (isGitlink(root, file)) {
      const item = submodulePointerItem(root, file);
      report.items.push(item);
      if (item.verdict === 'updated') update.push(file);
      continue;
    }
    if (entry.xy.includes('D')) {
      report.items.push({
        path: file,
        kind: 'deleted',
        verdict: 'kept',
        detail: 'удаление без коммита — решает человек',
      });
      continue;
    }
    if (tooFresh(root, file)) {
      report.items.push({ path: file, kind: 'modified', verdict: 'skip', detail: 'свежая правка — не трогаю' });
      continue;
    }
    const blob = git(root, ['hash-object', '--', file]);
    const known =
      blob.ok && git(root, ['log', '--all', '--max-count=1', '--format=%H', `--find-object=${blob.out}`]).out;
    if (!blob.ok) report.items.push({ path: file, kind: 'modified', verdict: 'kept', detail: blob.err || blob.out });
    else if (known) {
      report.items.push({
        path: file,
        kind: 'stale',
        verdict: 'restored',
        detail: `содержимое уже в истории (${blob.out.slice(0, 8)}) — старый снимок`,
      });
      restore.push(file);
    } else {
      report.items.push({
        path: file,
        kind: 'modified',
        verdict: 'kept',
        detail: 'содержимого нет в истории — чужая правка',
      });
    }
  }

  if (args.apply && restore.length + move.length + update.length) {
    // Ничего не пропадает: патч изменённых путей и сами незакоммиченные файлы уходят в архив до лечения.
    const dir = path.join(archiveDir(), 'main-clone');
    fs.mkdirSync(dir, { recursive: true });
    report.archive = dir;
    const tracked = [...restore, ...update];
    fs.writeFileSync(
      path.join(dir, 'patch.diff'),
      tracked.length ? `${git(root, ['diff', 'HEAD', '--', ...tracked]).out}\n` : '',
    );
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ createdAt: new Date().toISOString(), ref, main: report.main, items: report.items }, null, 2),
    );
    for (const file of move) {
      try {
        const target = path.join(dir, 'stray', file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(path.join(root, file), target);
      } catch (e) {
        fail(file, `перенос в архив не удался: ${e.message}`);
      }
    }
    if (restore.length) {
      const done = git(root, ['restore', '--source', ref, '--staged', '--worktree', '--', ...restore]);
      if (!done.ok) for (const file of restore) fail(file, `восстановление не удалось: ${done.err || done.out}`);
    }
    for (const file of update) {
      git(root, ['reset', '-q', 'HEAD', '--', file]);
      const done = git(root, ['submodule', 'update', '--init', '--', file]);
      if (!done.ok) fail(file, `submodule update не удался: ${done.err || done.out}`);
    }
  }

  for (const item of report.items) {
    if (item.verdict === 'kept' || item.verdict === 'skip')
      report.unresolved.push({ path: item.path, detail: `${item.kind}: ${item.detail}` });
    else report.resolved += 1;
  }
  if (args.apply) {
    for (const entry of statusEntries(root)) {
      if (!report.unresolved.some((u) => u.path === entry.path))
        report.unresolved.push({ path: entry.path, detail: 'в клоне после лечения' });
    }
  }
  return report;
}

/** Причины не трогать основной клон: не main, незавершённая операция Git, чужой index.lock. */
function mainCloneBlockers(root) {
  const blockers = [];
  const branch = git(root, ['branch', '--show-current']).out;
  if (branch !== 'main')
    blockers.push({ path: '.', detail: `основной клон на ${branch || 'detached HEAD'}, а нужен main` });
  const gitDir = git(root, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const markers = {
    MERGE_HEAD: 'незавершённый merge',
    CHERRY_PICK_HEAD: 'незавершённый cherry-pick',
    REVERT_HEAD: 'незавершённый revert',
    'rebase-merge': 'незавершённый rebase',
    'rebase-apply': 'незавершённый rebase/am',
    BISECT_LOG: 'незавершённый bisect',
    'index.lock': 'git-процесс держит индекс',
  };
  if (gitDir.ok) {
    for (const [name, detail] of Object.entries(markers))
      if (fs.existsSync(path.join(gitDir.out, name))) blockers.push({ path: name, detail });
  }
  return blockers;
}

/** git без обрезки: у porcelain первый символ статуса — значимый пробел. */
function gitRaw(cwd, argv) {
  try {
    return execFileSync('git', argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return (e.stdout ?? '').toString();
  }
}

/** Записи git status: {xy, path}. Пробелы в именах и кириллица — обычное дело, поэтому без trim. */
function statusEntries(root) {
  const r = gitRaw(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const chunks = r.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < chunks.length; i++) {
    const record = chunks[i];
    entries.push({ xy: record.slice(0, 2), path: record.slice(3) });
    if (record[0] === 'R' || record[0] === 'C') i += 1; // источник переименования — следующий блок
  }
  return entries;
}

/** Путь — указатель подмодуля (gitlink), а не обычный файл. */
function isGitlink(root, file) {
  const r = git(root, ['ls-files', '-s', '-z', '--', file]);
  return r.ok && r.out.startsWith('160000 ');
}

/** Правка свежее --min-age-hours: человек или сессия могут ещё работать, не трогаем. */
function tooFresh(root, file) {
  if (args.minAgeHours <= 0) return false;
  try {
    return fs.statSync(path.join(root, file)).mtimeMs > Date.now() - args.minAgeHours * 3_600_000;
  } catch {
    return false;
  }
}

/** Подмодуль: указатель в индексе и checkout возвращаются к указателю HEAD, если это безопасно. */
function submodulePointerItem(root, file) {
  const target = git(root, ['rev-parse', `HEAD:${file}`]);
  if (!target.ok)
    return { path: file, kind: 'submodule', verdict: 'kept', detail: `указатель HEAD: ${target.err || target.out}` };
  const index = git(root, ['ls-files', '-s', '-z', '--', file]).out;
  const indexSha = /^160000 ([a-f0-9]+)/.exec(index)?.[1] ?? null;
  const dir = path.join(root, file);
  if (!fs.existsSync(path.join(dir, '.git')))
    return {
      path: file,
      kind: 'submodule',
      verdict: 'updated',
      detail: 'подмодуль не инициализирован — update по указателю HEAD',
    };
  const dirty = git(dir, ['status', '--porcelain']);
  if (!dirty.ok || dirty.out)
    return {
      path: file,
      kind: 'submodule',
      verdict: 'kept',
      detail: `в подмодуле есть незакоммиченное: ${dirty.out || dirty.err}`,
    };
  const checkout = git(dir, ['rev-parse', 'HEAD']).out;
  if (checkout !== target.out) {
    if (!git(dir, ['cat-file', '-e', `${target.out}^{commit}`]).ok)
      return {
        path: file,
        kind: 'submodule',
        verdict: 'kept',
        detail: `коммита ${target.out.slice(0, 8)} нет в подмодуле — нужен fetch`,
      };
    return {
      path: file,
      kind: 'submodule',
      verdict: 'updated',
      detail: `checkout ${checkout.slice(0, 8)} → указатель HEAD ${target.out.slice(0, 8)}`,
    };
  }
  if (indexSha && indexSha !== target.out)
    return {
      path: file,
      kind: 'submodule',
      verdict: 'updated',
      detail: `индекс ${indexSha.slice(0, 8)} → указатель HEAD ${target.out.slice(0, 8)}`,
    };
  return { path: file, kind: 'submodule', verdict: 'kept', detail: 'checkout и индекс совпадают с HEAD' };
}

function renderRepair(report) {
  const lines = [
    `Основной клон: ${report.repo}`,
    `Ветка: ${report.main.branch || '—'}; HEAD: ${report.main.head}; origin/main: ${report.main.originMain || '—'}`,
    `Режим: ${report.mode === 'apply' ? 'лечение' : 'только отчёт (--apply — вылечить безопасное)'}`,
    '',
  ];
  const titles = {
    restored: 'Восстановлено из origin/main (старый снимок)',
    moved: 'Перенесено в архив (незакоммиченное)',
    updated: 'Подмодуль приведён к указателю HEAD',
    kept: 'Не трогаю — нужен человек',
    skip: 'Пропущено — правка свежая',
  };
  for (const verdict of ['restored', 'moved', 'updated', 'kept', 'skip']) {
    const items = report.items.filter((x) => x.verdict === verdict);
    if (!items.length) continue;
    lines.push(`${titles[verdict]} (${items.length}):`);
    for (const x of items) lines.push(`  - ${x.path} — ${x.detail}`);
    lines.push('');
  }
  if (report.archive) lines.push(`Архив: ${report.archive}`, '');
  if (!report.items.length) lines.push('Клон чист: очередь может работать.');
  else if (!report.unresolved.length)
    lines.push(
      report.mode === 'apply'
        ? 'Клон вылечен: очередь может работать.'
        : 'Безопасное лечится этим же вызовом с --apply; чужого в клоне нет.',
    );
  else {
    lines.push(
      `Нужен человек (${report.unresolved.length}):`,
      ...report.unresolved.map((x) => `  - ${x.path} — ${x.detail}`),
    );
    lines.push('', 'Чужое не трогаем: верните эти правки в работу или уберите вручную, затем повторите.');
  }
  return lines.join('\n');
}

function usage() {
  return [
    'Аудит рабочего пространства: worktree и ветки против dev-задач.',
    '',
    'npm run workspaces -- [параметры]',
    '  --repo <path>          репозиторий (по умолчанию текущий)',
    '  --apply                удалять безопасное (без флага — только отчёт)',
    '  --remote               смотреть и чистить ветки origin (push --delete)',
    '  --allow-unmerged       удалять невлитые ветки закрытых задач (архив обязателен)',
    '  --all-paths            не ограничиваться .claude/worktrees для внешних worktree',
    '  --repair-main          служба гигиены: вылечить основной клон (код возврата 0 — чисто, 2 — нужен человек)',
    '  --min-age-hours <N>    не трогать изменения моложе N часов (по умолчанию 1)',
    '  --archive <dir>        каталог архива (по умолчанию ~/.cache/tfc-plans/workspace-archive)',
    '  --tasks <file>         JSON задач трекера вместо сервера сборки (офлайн, проверка)',
    '  --json                 машинный отчёт',
    '  --help                 эта справка',
    '',
    'Сервер сборки берётся из TFC_PACK_URL/TFC_PACK_TOKEN, .env.local или программы tfc.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    apply: false,
    remote: false,
    allowUnmerged: false,
    allPaths: false,
    repairMain: false,
    json: false,
    help: false,
    repo: '',
    archive: '',
    tasks: '',
    minAgeHours: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--remote') out.remote = true;
    else if (a === '--allow-unmerged') out.allowUnmerged = true;
    else if (a === '--all-paths') out.allPaths = true;
    else if (a === '--repair-main') out.repairMain = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--repo') out.repo = argv[++i] ?? '';
    else if (a === '--archive') out.archive = argv[++i] ?? '';
    else if (a === '--tasks') out.tasks = argv[++i] ?? '';
    else if (a === '--min-age-hours') out.minAgeHours = Number(argv[++i] ?? 1);
    else throw new Error(`неизвестный параметр ${a}`);
  }
  if (!Number.isFinite(out.minAgeHours) || out.minAgeHours < 0) throw new Error('--min-age-hours: число ≥ 0');
  return out;
}

function repoRoot(given) {
  const cwd = given ? path.resolve(given) : process.cwd();
  const r = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!r.ok) throw new Error(`не git-репозиторий: ${cwd}`);
  return path.resolve(path.dirname(r.out));
}

function git(cwd, argv, opts = {}) {
  try {
    const out = execFileSync('git', argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    return { ok: true, out: out.trim() };
  } catch (e) {
    return {
      ok: false,
      out: (e.stdout ?? '').toString().trim(),
      err: (e.stderr ?? '').toString().trim(),
      code: e.status,
    };
  }
}

const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Задачи трекера: сервер сборки или файл (офлайн). Недоступен — работаем без задач, только по влитости. */
async function loadTasks() {
  if (args.tasks) {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(args.tasks), 'utf8'));
    return Array.isArray(parsed) ? parsed : (parsed.tasks ?? []);
  }
  const srv = packServer();
  if (!srv) return [];
  try {
    const res = await fetch(`${srv.url}/dev/tasks`, {
      headers: { Authorization: `Bearer ${srv.token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return [];
    const body = await res.json();
    return Array.isArray(body) ? body : (body.tasks ?? []);
  } catch {
    return [];
  }
}

/** Ветка → задача: точное поле branch и имя воркера feat/ocw-<id>-<hash>-<attempt>. */
function indexTasks(tasks) {
  const byBranch = new Map();
  for (const t of tasks) {
    if (!t?.id) continue;
    if (t.branch) byBranch.set(t.branch, t);
  }
  return { byBranch, tasks };
}

function taskFor(branch, idx) {
  if (!branch) return null;
  if (idx.byBranch.has(branch)) return idx.byBranch.get(branch);
  const m = /^(?:feat|fix|refactor)\/ocw-(\d+)(?:-|$)/.exec(branch);
  if (!m) return null;
  return idx.tasks.find((t) => String(t.id) === m[1]) ?? null;
}

function statusOf(task) {
  if (!task) return 'none';
  if (OPEN.has(task.status)) return 'active';
  if (CLOSED.has(task.status)) return 'closed';
  return 'other';
}

/** Список worktree: {path, branch, head, detached, bare}. */
function listWorktrees(root) {
  const r = git(root, ['worktree', 'list', '--porcelain']);
  if (!r.ok) throw new Error(`git worktree list: ${r.err || r.out}`);
  const list = [];
  let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: line.slice('worktree '.length).trim() };
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
    else if (cur && line.startsWith('branch '))
      cur.branch = line
        .slice(7)
        .replace(/^refs\/heads\//, '')
        .trim();
    else if (cur && line === 'detached') cur.detached = true;
    else if (cur && line === 'bare') cur.bare = true;
    else if (cur && line === '') {
      list.push(cur);
      cur = null;
    }
  }
  if (cur) list.push(cur);
  return list;
}

function listLocalBranches(root) {
  const r = git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  return r.ok ? r.out.split('\n').filter(Boolean) : [];
}

function listRemoteBranches(root) {
  const r = git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']);
  if (!r.ok) return [];
  return r.out
    .split('\n')
    .filter(Boolean)
    .filter((ref) => ref !== 'origin/HEAD' && ref !== 'origin')
    .map((ref) => ({ ref, branch: ref.replace(/^origin\//, '') }))
    .filter(({ branch }) => branch !== 'main');
}

/** Best-effort обновление refs origin перед аудитом веток. Сеть недоступна — false, работаем по текущим refs. */
function fetchOrigin(root) {
  return git(root, ['fetch', '--prune', 'origin'], { timeout: 15_000 });
}

/** Описание worktree: вердикт remove|review|keep и причина. */
function describeWorktree(root, wt, idx, now) {
  const item = {
    kind: 'worktree',
    path: wt.path,
    branch: wt.branch ?? '(detached)',
    task: null,
    status: 'none',
    merged: false,
    dirty: false,
    reason: '',
    verdict: 'keep',
  };
  if (wt.bare) return { ...item, reason: 'bare-репозиторий', verdict: 'keep' };
  if (!fs.existsSync(wt.path)) {
    return { ...item, reason: 'каталог отсутствует — можно prune', verdict: 'review' };
  }
  if (wt.detached || !wt.branch) {
    return { ...item, reason: 'detached HEAD — удалять только вручную', verdict: 'review' };
  }
  item.task = taskFor(wt.branch, idx);
  if (item.task) {
    item.task = { id: item.task.id, title: item.task.title, status: item.task.status, branch: item.task.branch };
  }
  item.status = statusOf(item.task);
  item.merged = isMerged(root, wt.branch);
  item.dirty = !isClean(wt.path);
  if (item.status === 'active') {
    return { ...item, reason: `задача #${item.task.id} в работе (${item.task.status})`, verdict: 'keep' };
  }
  if (item.dirty) {
    const closed = item.status === 'closed';
    if (closed || item.merged) {
      const parts = ['есть незакоммиченное'];
      if (closed) parts.push(`задача #${item.task.id} закрыта`);
      if (item.merged) parts.push('ветка влита в main');
      return { ...item, reason: `${parts.join(', ')} — разобрать вручную`, verdict: 'review' };
    }
    return { ...item, reason: 'есть незакоммиченное', verdict: 'keep' };
  }
  if (!args.allPaths && !isStandardPath(root, wt.path)) {
    return { ...item, reason: 'внешний каталог worktree — проверьте вручную', verdict: 'review' };
  }
  if (item.merged) {
    if (!olderThan(wt, args.minAgeHours, now)) {
      return { ...item, reason: `изменён меньше ${args.minAgeHours} ч назад`, verdict: 'keep' };
    }
    return { ...item, reason: taskReason(item, 'влит в main'), verdict: 'remove' };
  }
  if (item.status === 'closed') {
    return { ...item, reason: taskReason(item, 'задача закрыта, но ветка не влита'), verdict: 'review' };
  }
  return { ...item, reason: 'ветка не влита и задачи не найдено', verdict: 'review' };
}

/** Описание локальной или удалённой ветки. */
function describeBranch(root, branch, idx, now, ref = branch) {
  const item = {
    kind: ref.startsWith('origin/') ? 'remote' : 'local',
    branch,
    task: null,
    status: 'none',
    merged: false,
    closed: false,
    reason: '',
    verdict: 'keep',
  };
  item.task = taskFor(branch, idx);
  if (item.task) {
    item.task = { id: item.task.id, title: item.task.title, status: item.task.status, branch: item.task.branch };
  }
  item.status = statusOf(item.task);
  item.closed = item.status === 'closed';
  item.merged = isMerged(root, ref);
  if (item.status === 'active') {
    return { ...item, reason: `задача #${item.task.id} в работе (${item.task.status})`, verdict: 'keep' };
  }
  if (item.merged) {
    if (!branchOlderThan(root, ref, args.minAgeHours, now)) {
      return { ...item, reason: `последний коммит моложе ${args.minAgeHours} ч`, verdict: 'keep' };
    }
    return { ...item, reason: taskReason(item, 'влита в main'), verdict: 'remove' };
  }
  if (item.closed && args.allowUnmerged) {
    return { ...item, reason: taskReason(item, 'задача закрыта, ветка не влита — с архивом'), verdict: 'remove' };
  }
  if (item.closed) {
    return { ...item, reason: taskReason(item, 'задача закрыта, но ветка не влита'), verdict: 'review' };
  }
  return { ...item, reason: 'не влита и задачи не найдено', verdict: 'review' };
}

const taskReason = (item, base) => (item.task ? `${base}; задача #${item.task.id} (${item.task.status})` : base);

function isMerged(root, ref) {
  return git(root, ['merge-base', '--is-ancestor', ref, 'main']).ok;
}

function isClean(dir) {
  const st = git(dir, ['status', '--porcelain', '--ignore-submodules=none']);
  if (!st.ok || st.out) return false;
  const sub = git(dir, ['submodule', 'foreach', '--quiet', '--recursive', 'git status --porcelain']);
  return sub.ok && !sub.out;
}

function isStandardPath(root, wtPath) {
  const standard = path.join(root, '.claude', 'worktrees');
  const real = realpath(wtPath);
  return real === standard || real.startsWith(standard + path.sep);
}

/** Возраст worktree — по последнему коммиту, каталогу и git-файлу (кто-то мог только что работать). */
function olderThan(wt, hours, now) {
  if (hours <= 0) return true;
  const limit = now - hours * 3_600_000;
  const times = [commitTime(wt.path)];
  for (const p of [wt.path, path.join(wt.path, '.git')]) {
    try {
      times.push(fs.statSync(p).mtimeMs);
    } catch {
      /* нет файла */
    }
  }
  return Math.max(...times) < limit;
}

function branchOlderThan(root, ref, hours, now) {
  if (hours <= 0) return true;
  return commitTime(root, ref) < now - hours * 3_600_000;
}

function commitTime(dir, ref = 'HEAD') {
  const r = git(dir, ['log', '-1', '--format=%ct', ref]);
  return r.ok && r.out ? Number(r.out) * 1000 : 0;
}

/** Архив ветки перед удалением: git bundle + запись в манифест. */
function archiveBranch(root, ref, item) {
  const dir = archiveDir();
  const safe = ref.replace(/^refs\/remotes\//, '').replace(/[^\w.-]+/g, '__');
  const file = path.join(dir, `${safe}.bundle`);
  const created = git(root, ['bundle', 'create', file, ref]);
  if (!created.ok) return { ok: false, error: created.err || created.out };
  const verified = git(root, ['bundle', 'verify', file]);
  if (!verified.ok) return { ok: false, error: `bundle не проверен: ${verified.err || verified.out}` };
  return {
    ok: true,
    entry: {
      ref,
      file,
      branch: item.branch,
      task: item.task?.id ?? null,
      reason: item.reason,
      head: git(root, ['rev-parse', ref]).out,
    },
  };
}

function archiveDir() {
  const base = args.archive
    ? path.resolve(args.archive)
    : path.join(os.homedir(), '.cache', 'tfc-plans', 'workspace-archive');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(base, stamp);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Манифест пишется рядом с bundle; без удалений архив не создаётся. */
function writeManifest(root, report) {
  if (!report.archived.length) return null;
  const dir = path.dirname(report.archived[0].file);
  const file = path.join(dir, 'manifest.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ repo: root, createdAt: new Date().toISOString(), archived: report.archived }, null, 2),
  );
  return dir;
}

/** Снятие worktree: подмодули deinit, затем git worktree remove (без --force). Ветка — только если влита. */
function removeWorktree(root, dir, branch) {
  if (fs.existsSync(path.join(dir, '.gitmodules'))) {
    const gitDir = worktreeGitDir(dir);
    const deinit = git(dir, ['submodule', 'deinit', '-f', '--all']);
    if (!deinit.ok) return { ok: false, error: `подмодули: ${deinit.err || deinit.out}` };
    if (gitDir) fs.rmSync(path.join(gitDir, 'modules'), { recursive: true, force: true });
  }
  const removed = git(root, ['worktree', 'remove', dir]);
  if (!removed.ok) return { ok: false, error: removed.err || removed.out };
  const branchRemoved = git(root, ['branch', '-d', branch]);
  // Ветка могла быть удалена другой операцией или оказаться невлитой — worktree уже снят, это не ошибка отчёта.
  return { ok: true, branchRemoved: branchRemoved.ok };
}

function worktreeGitDir(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, '.git'), 'utf8').trim();
    const m = /^gitdir:\s*(.+)$/.exec(text);
    return m ? path.resolve(dir, m[1]) : null;
  } catch {
    return null;
  }
}

function render(report) {
  const lines = [
    `Рабочее пространство: ${report.repo}`,
    `Режим: ${report.mode === 'apply' ? 'удаление' : 'только отчёт (--apply — удалить безопасное)'}${
      report.remote ? ', с ветками origin' : ''
    }`,
    '',
  ];
  if (report.removed.length) {
    lines.push(`Удалено (${report.removed.length}):`);
    for (const x of report.removed) lines.push(`  - ${label(x)} — ${x.reason}`);
    lines.push('');
  }
  if (report.planned.length) {
    lines.push(`Будет удалено при --apply (${report.planned.length}):`);
    for (const x of report.planned) lines.push(`  - ${label(x)} — ${x.reason}`);
    lines.push('');
  }
  if (report.archived.length) {
    lines.push(`Архив (${report.archived.length}): ${path.dirname(report.archived[0].file)}`);
    lines.push('');
  }
  if (report.review.length) {
    lines.push(`Требует решения (${report.review.length}):`);
    for (const x of report.review) lines.push(`  - ${label(x)} — ${x.reason}`);
    lines.push('');
  }
  if (report.failures.length) {
    lines.push(`Не удалось (${report.failures.length}):`);
    for (const x of report.failures) lines.push(`  - ${label(x)} — ${x.reason}`);
    lines.push('');
  }
  const kept = report.kept;
  if (kept.length) {
    lines.push(`Оставлено (${kept.length}):`);
    for (const x of kept) lines.push(`  - ${label(x)} — ${x.reason}`);
    lines.push('');
  }
  const total =
    report.removed.length + report.planned.length + report.review.length + report.failures.length + report.kept.length;
  lines.push(
    total
      ? `Итого: удалено ${report.removed.length}, будет удалено ${report.planned.length}, к решению ${report.review.length}, оставлено ${report.kept.length}, ошибок ${report.failures.length}.`
      : 'Мусора нет: все worktree и ветки в порядке.',
  );
  if (report.mode !== 'apply' && (report.planned.length || report.review.length)) {
    lines.push('Запустите с --apply, чтобы удалить безопасное; спорное останется в списке «требует решения».');
  }
  return lines.join('\n');
}

const label = (x) =>
  `${x.kind === 'remote' ? 'origin/' : ''}${x.kind === 'worktree' ? `worktree ${x.path}` : x.branch}`;
