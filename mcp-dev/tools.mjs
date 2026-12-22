/**
 * Git/workflow tools для tfc-plans-dev: ворктри, ветки, коммит, сдача. Все операции — только в репозитории проекта
 * (корень основной копии, ворктри — .claude/worktrees/<name>). Без --force; перед мутацией — превью; ship — только
 * с confirm=true. Ответ — короткий русский текст.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import { cacheDirectory } from '../cache-directory.mjs';
import path from 'node:path';
import { DEV_TOOLS } from './devtasks.mjs';
import { forgetGonePreviews, previewHint } from './preview.mjs';
import { WORKER_TOOLS } from './worker.mjs';
import { linkWorkspaces } from '../worktree-workspaces.mjs';
import { readSubmodules } from '../repo-submodules.mjs';
import { defaultRoot } from '../repo-root.mjs';

/** База поиска репозитория: композиция, самостоятельный клон или git-корень cwd для установленного пакета. */
const BASE_ROOT = defaultRoot(import.meta.url);

/** Корень основной копии репозитория (там живут ворктри и main); TFC_PLANS_REPO переопределяет */
function repoRoot() {
  if (process.env.TFC_PLANS_REPO) return path.resolve(process.env.TFC_PLANS_REPO);
  try {
    const common = execFileSync('git', ['-C', BASE_ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.resolve(path.dirname(common));
  } catch {
    throw new Error('Не удалось определить основной репозиторий; задайте TFC_PLANS_REPO');
  }
}

/** Источник инструмента определяется манифестом и lock именно целевого checkout. */
function repoFile(root, name) {
  const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    const localRoot = fs.realpathSync(root);
    const manifestFile = path.join(localRoot, 'package.json');
    const manifest = json(manifestFile);
    const ws = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
    if (manifest.name === '@tfc/scripts') {
      const file = path.join(localRoot, name);
      return fs.existsSync(file) && fs.realpathSync(file) === file ? file : null;
    }
    if (ws.includes('scripts')) {
      const composed = path.join(localRoot, 'scripts', name);
      if (json(path.join(localRoot, 'scripts/package.json')).name !== '@tfc/scripts') return null;
      return fs.existsSync(composed) && fs.realpathSync(composed) === composed ? composed : null;
    }
    const spec = manifest.dependencies?.['@tfc/scripts'] ?? manifest.devDependencies?.['@tfc/scripts'];
    if (!spec) {
      const owned = path.join(localRoot, name);
      return fs.existsSync(owned) && fs.realpathSync(owned) === owned ? owned : null;
    }
    const lock = json(path.join(localRoot, 'package-lock.json'));
    const pkgDir = path.join(localRoot, 'node_modules/@tfc/scripts');
    // Не используем поиск в родительской папке и чужой node_modules; npm ci ставится в данном worktree.
    if (fs.realpathSync(pkgDir) !== pkgDir) return null;
    const pkg = json(path.join(pkgDir, 'package.json'));
    const pin = lock.packages?.['node_modules/@tfc/scripts'];
    const rootPin =
      lock.packages?.['']?.dependencies?.['@tfc/scripts'] ?? lock.packages?.['']?.devDependencies?.['@tfc/scripts'];
    if (rootPin !== spec || pkg.name !== '@tfc/scripts' || pin?.version !== pkg.version || !pin.integrity || pin.link)
      return null;
    const entry = fs.realpathSync(createRequire(manifestFile).resolve(`@tfc/scripts/${name.replace(/\.mjs$/, '')}`));
    return entry.startsWith(pkgDir + path.sep) ? entry : null;
  } catch {
    return null;
  }
}

function git(args, cwd) {
  try {
    return {
      ok: true,
      out: execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(),
    };
  } catch (e) {
    return {
      ok: false,
      out: (e.stdout ?? '').toString().trim(),
      err: (e.stderr ?? '').toString().trim(),
    };
  }
}

/** Запустить node-скрипт (bin) с аргументами и cwd; вернуть { ok, out, err } */
function runBin(node, args, cwd) {
  try {
    return {
      ok: true,
      out: execFileSync(node, args, { cwd, encoding: 'utf8' }).trim(),
    };
  } catch (e) {
    return {
      ok: false,
      out: (e.stdout ?? '').toString().trim(),
      err: (e.stderr ?? '').toString().trim(),
    };
  }
}

/** Изменённые веткой файлы (от merge-base main) */
function changedFiles(root, branch) {
  const base = git(['merge-base', 'main', branch], root);
  if (!base.ok) return [];
  return git(['diff', '--name-only', base.out, branch], root)
    .out.split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** Проверки шлюза (commit — быстрый статический, ci — полный набор CI) до коммита и слияния. */
function lintGate(root, wt, branch, gate) {
  const base = gate === 'commit' ? { ok: true, out: 'HEAD' } : git(['merge-base', 'main', branch], root);
  if (!base.ok) return ['Не удалось определить базу проверок'];
  const runner = repoFile(wt, 'quality-check.mjs');
  if (!runner) return ['Нет точного quality-check.mjs — выполните npm ci в данном ворктри или обновите ветку из main'];
  const r = runBin(process.execPath, [runner, '--base', base.out, '--gate', gate], wt);
  return r.ok ? [] : [`Проверки CI:\n${r.out}\n${r.err}`];
}

const BRANCH_TYPES = ['feat', 'refactor', 'fix'];
const validName = (n) => /^[a-z0-9][a-z0-9-]*$/.test(n);

const worktreeDir = (root, name) => path.join(root, '.claude', 'worktrees', name);

/** Все зарегистрированные worktree этого репозитория: {path, branch} (git worktree list --porcelain). */
function registeredWorktrees(root) {
  const r = git(['worktree', 'list', '--porcelain'], root);
  if (!r.ok) return [];
  const list = [];
  let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: line.slice('worktree '.length).trim() };
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line
        .slice('branch '.length)
        .replace(/^refs\/heads\//, '')
        .trim();
    } else if (cur && line === '') {
      list.push(cur);
      cur = null;
    }
  }
  if (cur) list.push(cur);
  return list;
}

/**
 * Найти папку worktree по короткому имени или абсолютному пути.
 * - Абсолютный путь (worktreePath): проверить, что это зарегистрированный worktree этого репозитория.
 * - Имя (worktree): сначала .claude/worktrees/<name>, иначе поиск по git worktree list по basename пути
 *   или по ветке с любым префиксом feat/refactor/fix/<name>. Возвращает { dir, name }.
 */
function resolveWorktree(root, name, worktreePath) {
  const wt = registeredWorktrees(root);
  const byPath = new Map(
    wt.map((w) => {
      try {
        return [fs.realpathSync(w.path), w];
      } catch (error) {
        // Пропавшая чужая запись остаётся в Git; её путь не нужно разыменовывать.
        if (error.code !== 'ENOENT') throw error;
        return [path.resolve(w.path), w];
      }
    }),
  );
  const byBasename = new Map(wt.map((w) => [path.basename(w.path), w]));
  const byBranch = new Map(wt.map((w) => [w.branch, w]));

  if (worktreePath) {
    const requested = path.resolve(worktreePath);
    const abs = fs.existsSync(requested) ? fs.realpathSync(requested) : requested;
    if (!byPath.has(abs)) throw new Error(`путь ${abs} не является зарегистрированным worktree репозитория ${root}`);
    const w = byPath.get(abs);
    return { dir: abs, name: w.name ?? path.basename(abs) };
  }

  const standard = worktreeDir(root, name);
  if (fs.existsSync(standard) && byPath.has(fs.realpathSync(standard))) return { dir: standard, name };

  if (byBasename.has(name)) return { dir: byBasename.get(name).path, name: path.basename(name) };
  const branchName = [...BRANCH_TYPES, ''].map((t) => (t ? `${t}/${name}` : name)).find((b) => byBranch.has(b));
  if (branchName) return { dir: byBranch.get(branchName).path, name };

  throw new Error(
    `Ворктри ${name} не найден (ни .claude/worktrees/${name}, ни в git worktree list репозитория ${root})`,
  );
}

/** Текущая ветка worktree по его папке. */
function currentBranch(dir) {
  const r = git(['branch', '--show-current'], dir);
  return r.ok ? r.out : '';
}

/** Находится ли текущая рабочая папка процесса внутри указанного ворктри (включая сам ворктри). */
function cwdInsideWorktree(wtDir) {
  const cwd = fs.realpathSync(process.cwd());
  const wt = fs.realpathSync(wtDir);
  return cwd === wt || cwd.startsWith(wt + path.sep);
}

/** main должен быть чистым и на ветке main — иначе отказываемся (параллельные агенты) */
function requireMainClean(root) {
  const br = git(['branch', '--show-current'], root);
  if (!br.ok || br.out !== 'main') throw new Error(`основная копия не на main (${br.out || br.err}) — отказываюсь`);
  const st = git(['status', '--short'], root);
  if (!st.ok || st.out) throw new Error(`в основной копии есть незакоммиченное: ${st.out || st.err}`);
}

function gitState(a) {
  const root = repoRoot();
  const name = String(a.worktree ?? '').trim();
  if (!name) {
    const br = git(['branch', '--show-current'], root).out;
    const st = git(['status', '--short'], root).out || '(чисто)';
    const sync = git(['rev-list', '--left-right', '--count', 'main...origin/main'], root).out;
    const wl = git(['worktree', 'list'], root).out;
    return [
      `Репозиторий: ${root}`,
      `main: ветка ${br}; статус: ${st}`,
      `main vs origin/main (слева — только локально, справа — только origin): ${sync || '?'}`,
      `Ворктри:\n${wl}`,
    ].join('\n');
  }
  if (!validName(name)) throw new Error('worktree — kebab-case');
  const wt = worktreeDir(root, name);
  if (!fs.existsSync(wt)) return `Ворктри ${name} нет.\n${git(['worktree', 'list'], root).out}`;
  const br = git(['branch', '--show-current'], wt).out;
  const st = git(['status', '--short'], wt).out || '(чисто)';
  return `Ворктри ${name}: ветка ${br}; статус: ${st}`;
}

function worktreeAdd(a) {
  const root = repoRoot();
  const name = String(a.name ?? '').trim();
  const type = BRANCH_TYPES.includes(a.type) ? a.type : 'feat';
  if (!validName(name)) throw new Error('name — латиница, цифры, дефисы (kebab-case)');
  const branch = `${type}/${name}`;
  requireMainClean(root);
  if (fs.existsSync(worktreeDir(root, name))) throw new Error(`Ворктри ${name} уже есть`);
  const r = git(['worktree', 'add', `.claude/worktrees/${name}`, '-b', branch, 'main'], root);
  if (!r.ok) throw new Error(r.err || r.out);
  const sub = initSubmodules(root, worktreeDir(root, name));
  return [
    `Создано: ворктри .claude/worktrees/${name}, ветка ${branch}. Работай только в нём.`,
    previewHint(root, worktreeDir(root, name), name),
    sub,
    linkWorkspaces(worktreeDir(root, name)) ||
      'Workspace-ссылки не нужны: установите зависимости npm ci в данном ворктри.',
  ]
    .filter(Boolean)
    .join('\n');
}

function worktreePreview(a) {
  const root = repoRoot();
  const name = String(a.worktree ?? '').trim();
  if (!validName(name)) throw new Error('worktree — имя ворктри (kebab-case)');
  const wt = worktreeDir(root, name);
  if (!fs.existsSync(wt)) throw new Error(`Ворктри ${name} нет`);
  return previewHint(root, wt, name);
}

/** Подмодули ворктри: локальные объекты основной копии служат кешем для клонирования. */
function initSubmodules(root, wt) {
  const modules = readSubmodules(wt);
  for (const sub of modules) {
    const source = path.join(root, sub.path);
    const ref = fs.existsSync(path.join(source, '.git'))
      ? git(['rev-parse', '--path-format=absolute', '--git-common-dir'], source)
      : null;
    const args = [
      'submodule',
      'update',
      '--init',
      '--recursive',
      ...(ref?.ok ? ['--reference', ref.out] : []),
      '--',
      sub.path,
    ];
    const result = git(args, wt);
    if (!result.ok) throw new Error(`Подмодуль ${sub.path} не инициализирован: ${result.err || result.out}`);
  }
  return modules.length ? `Подмодули инициализированы: ${modules.map((sub) => sub.path).join(', ')}` : '';
}

/** Не теряем правки, локальные ветки и detached-коммиты при отключении подмодулей. */
function submodulesLocalProblem(wt, allowMissing = false) {
  for (const sub of readSubmodules(wt)) {
    const directory = path.join(wt, sub.path);
    if (!fs.existsSync(path.join(directory, '.git'))) {
      if (allowMissing) continue;
      return `Подмодуль ${sub.path} не инициализирован`;
    }
    const dirty = git(['status', '--short'], directory);
    if (!dirty.ok || dirty.out) return `В ${sub.path}/ есть незакоммиченное: ${dirty.out || dirty.err}`;
    const local = git(['log', '--branches', 'HEAD', '--not', '--remotes', '--oneline'], directory);
    if (!local.ok) return `Не удалось проверить локальные коммиты ${sub.path}: ${local.err || local.out}`;
    if (local.out) return `В ${sub.path}/ есть незапушенные коммиты:\n${local.out}`;
    const nested = submodulesLocalProblem(directory, allowMissing);
    if (nested) return `${sub.path}/${nested}`;
  }
  return '';
}

/** git отказывается удалять ворктри с активными подмодулями: сначала безопасный deinit. */
function releaseSubmodules(wt) {
  const modules = readSubmodules(wt);
  if (!modules.length) return;
  const problem = submodulesLocalProblem(wt, true);
  if (problem) throw new Error(problem);
  for (const sub of modules) {
    const result = git(['submodule', 'deinit', '--', sub.path], wt);
    if (!result.ok) throw new Error(`submodule deinit ${sub.path}: ${result.err || result.out}`);
  }
  const gd = git(['rev-parse', '--path-format=absolute', '--git-dir'], wt);
  if (!gd.ok) throw new Error(`Не удалось определить git-dir ворктри: ${gd.err || gd.out}`);
  fs.rmSync(path.join(gd.out, 'modules'), { recursive: true, force: true });
}

/** Каждый новый gitlink должен ссылаться на опубликованный коммит origin/main своего репозитория. */
function submodulesPointerProblem(root, wt, branch) {
  const changed = new Set(changedFiles(root, branch));
  for (const sub of readSubmodules(wt)) {
    if (!changed.has(sub.path)) continue;
    const entry = git(['ls-tree', branch, '--', sub.path], root);
    const sha = /^160000 commit ([a-f0-9]+)\t/.exec(entry.out)?.[1];
    if (!entry.ok || !sha) return `Не удалось прочитать указатель подмодуля ${sub.path}`;
    const directory = path.join(wt, sub.path);
    if (!fs.existsSync(path.join(directory, '.git'))) return `Подмодуль ${sub.path} не инициализирован`;
    const fetched = git(['fetch', '-q', 'origin', 'main:refs/remotes/origin/main'], directory);
    if (!fetched.ok)
      return `${sub.path}/: не удалось проверить ${sha.slice(0, 8)} в origin/main: ${fetched.err || fetched.out}`;
    const ancestor = git(['merge-base', '--is-ancestor', sha, 'origin/main'], directory);
    if (!ancestor.ok)
      return `${sub.path}/ указывает на ${sha.slice(0, 8)}, которого нет в origin/main — сначала влейте и запушьте изменение там`;
  }
  return '';
}

function commit(a) {
  const root = repoRoot();
  const name = String(a.worktree ?? '').trim();
  const message = String(a.message ?? '').trim();
  const worktreePath = String(a.worktreePath ?? '').trim();
  if (!validName(name)) throw new Error('worktree — имя ворктри (kebab-case)');
  if (!message) throw new Error('message — текст коммита (одна строка: Раздел: что сделано)');
  const { dir: wt, name: wtName } = resolveWorktree(root, name, worktreePath);
  if (!fs.existsSync(wt)) throw new Error(`Ворктри ${wtName} нет`);
  const br = currentBranch(wt);
  if (br === 'main') throw new Error('в main не коммитим');
  if (!git(['config', 'user.name'], wt).out) throw new Error('нет git identity (git config user.name) — задай');
  const submoduleProblem = submodulesLocalProblem(wt);
  if (submoduleProblem) throw new Error(submoduleProblem);
  const add = git(['add', '-A'], wt);
  if (!add.ok) throw new Error(add.err || add.out);
  const st = git(['status', '--short'], wt);
  if (!st.out) return `В ворктри ${wtName} нечего коммитить (чисто).`;
  const problems = lintGate(root, wt, br, 'commit');
  if (problems.length) throw new Error(problems.join('\n'));
  const r = git(['commit', '-m', message], wt);
  if (!r.ok) throw new Error(r.err || r.out);
  return `Закоммичено в ${br}: ${message}\n${r.out}`;
}

/** Новые gitlink заменяют обычные каталоги: их остатки нельзя ни удалять, ни смешивать с checkout подмодуля. */
function convertedSubmodulePaths(root, before, candidate, wt) {
  return readSubmodules(wt).flatMap((sub) => {
    const old = git(['ls-tree', '-z', before, '--', sub.path], root);
    const next = git(['ls-tree', '-z', candidate, '--', sub.path], root);
    if (!old.ok || !next.ok) throw new Error(`Не удалось проверить переход подмодуля ${sub.path}`);
    return /^160000 commit /.test(next.out) && !/^160000 commit /.test(old.out) ? [sub.path] : [];
  });
}

/** Снятие gitlink не должно смешивать новый каталог с прежней рабочей копией. */
function retiredSubmoduleProblem(root, candidate) {
  const tree = git(['ls-tree', '-r', '-z', 'HEAD'], root);
  if (!tree.ok) return 'Не удалось прочитать текущие gitlink перед слиянием';
  const paths = tree.out.split('\0').flatMap((entry) => {
    const match = /^160000 commit [a-f0-9]+\t(.+)$/s.exec(entry);
    return match ? [match[1]] : [];
  });
  for (const rel of paths) {
    const entry = git(['--literal-pathspecs', 'ls-tree', '-z', candidate, '--', rel], root);
    if (!entry.ok) return `Не удалось проверить снятие gitlink ${rel}`;
    if (/^160000 commit /.test(entry.out)) continue;
    const old = path.join(root, rel);
    const stat = fs.lstatSync(old, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || fs.readdirSync(old).length))
      return `${rel}: прежний checkout/данные ещё существуют. Сохраните их и используйте отдельную чистую копию для миграции gitlink.`;
  }
  return '';
}

/** Только rename: даже неизвестные файлы и .git не теряются при переходе и при неудачном init. */
function archiveConvertedFolders(root, converted, stage, backups) {
  let batch;
  for (const rel of converted) {
    const source = path.join(root, rel);
    if (!fs.lstatSync(source, { throwIfNoEntry: false })) continue;
    if (!batch) {
      const cache = path.join(os.homedir(), '.cache', 'tfc-plans', 'submodule-migrations');
      fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
      batch = fs.mkdtempSync(path.join(cache, `${stage}-`));
      fs.chmodSync(batch, 0o700);
    }
    const destination = path.join(batch, rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.renameSync(source, destination);
    backups.push({ path: rel, backup: destination });
  }
}

const migrationBackupReport = (backups) => backups.map((item) => `Резервная копия ${item.path}: ${item.backup}`);

function ship(a) {
  const root = repoRoot();
  const name = String(a.worktree ?? '').trim();
  const confirm = a.confirm === true;
  const worktreePath = String(a.worktreePath ?? '').trim();
  if (!validName(name)) throw new Error('worktree — имя ворктри (kebab-case)');
  const { dir: wt, name: wtName } = resolveWorktree(root, name, worktreePath);
  if (!fs.existsSync(wt)) throw new Error(`Ворктри ${wtName} нет`);
  const branch = currentBranch(wt);
  if (!branch) throw new Error(`Не вижу ветку ворктри ${wtName}`);
  if (branch === 'main') throw new Error('worktree — ветка main, нечего сливать');

  const subj = String(a.note ?? '').trim() || git(['log', '-1', '--format=%s', branch], root).out;
  const mainBr = git(['branch', '--show-current'], root).out;
  const mainSt = git(['status', '--short'], root).out;
  const wtSt = git(['status', '--short'], wt).out;
  const lint = lintGate(root, wt, branch, 'ci');
  if (!git(['merge-base', '--is-ancestor', 'main', branch], root).ok)
    lint.push('Ветка отстала от main — влейте main в ворктри и повторите проверки до сдачи');
  for (const p of [
    submodulesPointerProblem(root, wt, branch),
    submodulesLocalProblem(wt),
    retiredSubmoduleProblem(root, branch),
  ])
    if (p) lint.push(p);
  const plan = [
    `Сдача ворктри ${wtName} (ветка ${branch}):`,
    `  1) git merge --no-ff ${branch} -m "Слияние ${branch}: ${subj}"`,
    `  2) npm ci --no-audit --no-fund (основная копия)`,
    `  3) git push origin main`,
    `main: ветка ${mainBr}; статус: ${mainSt || '(чисто)'}`,
    `ворктри ${wtName}: ${wtSt ? 'незакоммиченное: ' + wtSt : '(чисто)'}`,
    `проверки CI: ${lint.length ? 'ЕСТЬ ПРОБЛЕМЫ' : 'ок'}`,
  ];
  if (!confirm)
    return [
      ...plan,
      ...(lint.length ? ['', ...lint.map((p) => `  ⚠ ${p}`)] : []),
      '',
      'Др-ран (превью). Для выполнения — confirm=true.',
    ].join('\n');

  if (mainBr !== 'main') throw new Error(`main не на ветке main (${mainBr}) — отказываюсь`);
  if (mainSt) throw new Error(`в main есть незакоммиченное: ${mainSt}`);
  if (wtSt) throw new Error(`в ворктри ${wtName} есть незакоммиченное: ${wtSt}`);
  if (lint.length) throw new Error(`проверки CI не прошли — почини и повтори:\n${lint.join('\n')}`);
  const before = git(['rev-parse', 'HEAD'], root);
  if (!before.ok) throw new Error(`не вижу текущий main: ${before.err || before.out}`);
  // Свежий origin/main: иначе push уйдёт поверх устаревшего main и будет отвергнут (non-fast-forward).
  const fetched = git(['fetch', 'origin', 'main'], root);
  if (!fetched.ok) throw new Error(`не удалось обновить origin/main: ${fetched.err || fetched.out}`);
  const remoteMain = git(['rev-parse', 'origin/main'], root);
  if (!remoteMain.ok) throw new Error(`не вижу origin/main: ${remoteMain.err || remoteMain.out}`);
  if (before.out !== remoteMain.out)
    throw new Error(
      `main (${before.out.slice(0, 8)}) не совпадает с origin/main (${remoteMain.out.slice(0, 8)}) — ` +
        `обновите main (git pull --ff-only) и повторите сдачу`,
    );
  const converted = convertedSubmodulePaths(root, before.out, branch, wt);
  const migrationBackups = [];
  const m = git(['merge', '--no-ff', branch, '-m', `Слияние ${branch}: ${subj}`], root);
  if (!m.ok) throw new Error(`merge не удался: ${m.err || m.out}`);
  /**
   * Сбой после слияния не оставляет main с локальным слиянием: иначе основная копия расходится с origin/main,
   * и следующая задача не стартует (`git merge --ff-only`). Ветка и ворктри целы — сдачу можно повторить.
   */
  const undoMerge = (why) => {
    // Reset обычных исходников поверх оставшегося .git смешает два репозитория — сначала сохраняем новый checkout.
    try {
      archiveConvertedFolders(root, converted, 'before-rollback', migrationBackups);
    } catch (error) {
      return new Error(
        [
          why,
          `main НЕ возвращён на ${before.out.slice(0, 8)}: не удалось сохранить каталоги до reset: ${error.message}`,
          ...migrationBackupReport(migrationBackups),
          `Ветка ${branch} и ворктри ${wtName} сохранены; сначала сохраните оставшиеся каталоги вручную.`,
        ].join('\n'),
      );
    }
    const r = git(['reset', '--hard', before.out], root);
    const restored = fs.existsSync(path.join(root, '.gitmodules'))
      ? git(['submodule', 'update', '--init', '--recursive'], root)
      : null;
    return new Error(
      `${why}\n` +
        (r.ok
          ? `main возвращён на ${before.out.slice(0, 8)} — локального слияния в нём нет.`
          : `откатить main не удалось (${r.err || r.out}) — вручную: git reset --hard ${before.out}`) +
        (restored && !restored.ok ? `\nНе удалось обновить прежние подмодули: ${restored.err || restored.out}` : '') +
        `\n${migrationBackupReport(migrationBackups).join('\n')}` +
        `\n(ветка ${branch} и ворктри ${wtName} сохранены — исправь причину и повтори)`,
    );
  };
  try {
    archiveConvertedFolders(root, converted, 'before-init', migrationBackups);
    if (fs.existsSync(path.join(root, '.gitmodules'))) {
      const synced = git(['submodule', 'sync', '--recursive'], root);
      if (!synced.ok) throw new Error(`URL подмодулей не обновлены: ${synced.err || synced.out}`);
    }
    // merge не трогает рабочую копию подмодулей: обновляем все до указателей main
    const sub = fs.existsSync(path.join(root, '.gitmodules'))
      ? git(['submodule', 'update', '--init', '--recursive'], root)
      : null;
    if (sub && !sub.ok) throw new Error(`Подмодули основной папки не обновлены: ${sub.err || sub.out}`);
    const deps = runBin('npm', ['ci', '--no-audit', '--no-fund'], root);
    if (!deps.ok) throw new Error(`npm ci в основной копии не удался: ${deps.err || deps.out}`);
    requireMainClean(root);
    const p = git(['push', 'origin', 'main'], root);
    if (!p.ok) {
      const text = `${p.err || ''}\n${p.out || ''}`.trim();
      throw new Error(
        /non-fast-forward|\[rejected\]|fetch first/i.test(text)
          ? `push отклонён: пока шли проверки, в origin/main появились новые слияния — повторите сдачу.\n${text}`
          : `push не удался: ${text}`,
      );
    }
    return [
      `Слито и запушено: ${branch} → main.`,
      m.out,
      p.out,
      ...migrationBackupReport(migrationBackups),
      `Ворктри ${wtName} не удалён. После переезда сессии в основную папку (session.move) удали его отдельным вызовом worktree_remove.`,
    ]
      .filter(Boolean)
      .join('\n');
  } catch (e) {
    throw undoMerge(e instanceof Error ? e.message : String(e));
  }
}

function worktreeRemove(a) {
  const root = repoRoot();
  const name = String(a.worktree ?? '').trim();
  const worktreePath = String(a.worktreePath ?? '').trim();
  if (!validName(name)) throw new Error('worktree — имя ворктри (kebab-case)');
  const { dir: wt, name: wtName } = resolveWorktree(root, name, worktreePath);
  if (!fs.existsSync(wt)) throw new Error(`Ворктри ${wtName} нет`);
  if (cwdInsideWorktree(wt))
    throw new Error(
      `Сессия работает из этого ворктри (${path.resolve(process.cwd())}) — нельзя удалить его. ` +
        `Сначала перенеси сессию в основную папку (session.move в ${root}), затем повтори worktree_remove.`,
    );
  const branch = currentBranch(wt);
  const status = git(['status', '--porcelain'], wt);
  if (!status.ok || status.out) throw new Error(`Ворктри ${wtName} содержит незакоммиченное`);
  if (!branch || !git(['merge-base', '--is-ancestor', 'HEAD', 'main'], wt).ok)
    throw new Error(`Ворктри ${wtName} не слит в main`);
  releaseSubmodules(wt);
  const r = git(['worktree', 'remove', wt], root);
  if (!r.ok) throw new Error(r.err || r.out);
  const d = git(['branch', '-d', branch], root);
  return [
    `Ворктри ${wtName} удалён.`,
    d.ok
      ? `Ветка ${branch} удалена.`
      : `Ветка ${branch} НЕ удалена (${d.err || d.out}) — git branch -D вручную, если уверен.`,
    forgetGonePreviews(root),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Smoke-проверка защитного workflow Git hooks: настоящие pre-commit/pre-push в изолированных копиях
 * (временный bare remote, клон и связанный ворктри). Без живого origin, без сети и без Firestore.
 * Протокол — файл: приложи его к задаче через dev_file_put.
 */
function hooksSmoke(a) {
  const root = repoRoot();
  const name = String(a.worktree ?? '').trim();
  const from = name ? worktreeDir(root, name) : root;
  if (name && !validName(name)) throw new Error('worktree — kebab-case');
  if (name && !fs.existsSync(from)) throw new Error(`Ворктри ${name} нет`);
  const runner = repoFile(from, 'git-hooks-smoke.mjs');
  if (!runner)
    throw new Error('Нет точного git-hooks-smoke.mjs — выполните npm ci в данном ворктри или обновите ветку из main');
  const dir = cacheDirectory('hooks');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `protocol-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
  const r = runBin(process.execPath, [runner, '--protocol', file, '--short'], from);
  if (!r.ok) throw new Error(`Смоук Git hooks не прошёл:\n${r.out}\n${r.err}\nПротокол: ${file}`);
  return [
    `Смоук Git hooks: OK (${name ? `ворктри ${name}` : 'основная копия'}).`,
    `Протокол: ${file}`,
    'Приложи к задаче: dev_file_put task=<id> path=<файл>.',
  ].join('\n');
}

const str = (description) => ({ type: 'string', description });

export const TOOLS = [
  {
    name: 'git_state',
    description:
      'Repo state: main branch/cleanliness, main vs origin ahead-behind, worktree list; with worktree — that worktree branch/status.',
    inputSchema: {
      type: 'object',
      properties: { worktree: str('worktree short name (optional)') },
    },
    handler: gitState,
  },
  {
    name: 'worktree_add',
    description:
      'Create a worktree .claude/worktrees/<name> + branch <type>/<name> from main (refuses if main is dirty or not on main). Links only declared source workspaces; released packages require npm ci in that worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('short name, kebab-case'),
        type: {
          type: 'string',
          enum: BRANCH_TYPES,
          description: 'branch prefix (default feat)',
        },
      },
      required: ['name'],
    },
    handler: worktreeAdd,
  },
  {
    name: 'worktree_preview',
    description:
      'Claude app preview entry for a worktree in the main .claude/launch.json (own port, --prefix): returns the preview_start name. worktree_add does this itself; dead worktree entries are pruned.',
    inputSchema: {
      type: 'object',
      properties: { worktree: str('worktree short name') },
      required: ['worktree'],
    },
    handler: worktreePreview,
  },
  {
    name: 'commit',
    description:
      'Stage all, run shared CI checks and commit in a worktree (refuses on main; message one line «Раздел: что сделано»).',
    inputSchema: {
      type: 'object',
      properties: {
        worktree: str('worktree short name'),
        worktreePath: str(
          'absolute path to a registered worktree of this repository (alternative to the worktree name)',
        ),
        message: str('commit message'),
      },
      required: ['worktree', 'message'],
    },
    handler: commit,
  },
  {
    name: 'ship',
    description:
      'Merge the worktree branch into main (--no-ff) and push origin/main. Worktree cleanup is a separate worktree_remove call after moving the session out. Dry-run preview unless confirm=true.',
    inputSchema: {
      type: 'object',
      properties: {
        worktree: str('worktree short name'),
        worktreePath: str(
          'absolute path to a registered worktree of this repository (alternative to the worktree name)',
        ),
        note: str('merge-commit summary (default — last commit subject)'),
        confirm: {
          type: 'boolean',
          description: 'execute (default false = preview only)',
        },
      },
      required: ['worktree'],
    },
    handler: ship,
  },
  {
    name: 'hooks_smoke',
    description:
      'Run the git-hooks smoke (isolated clone + linked worktree + temp bare remote): refusals and successful commit/push, shared hooksPath, git env cleanup. worktree — whose code to check (default: main checkout). Returns the protocol file path for dev_file_put.',
    inputSchema: {
      type: 'object',
      properties: {
        worktree: str('worktree short name (optional; default — main checkout)'),
      },
    },
    handler: hooksSmoke,
  },
  {
    name: 'worktree_remove',
    description:
      'Remove a worktree and delete its branch (branch only if merged). Refuses while the caller session runs from that worktree; move the session to the main checkout first.',
    inputSchema: {
      type: 'object',
      properties: {
        worktree: str('worktree short name'),
        worktreePath: str(
          'absolute path to a registered worktree of this repository (alternative to the worktree name)',
        ),
      },
      required: ['worktree'],
    },
    handler: worktreeRemove,
  },
  ...DEV_TOOLS,
  ...WORKER_TOOLS,
];

export const INSTRUCTIONS = `Git/workflow for the «TFC Studio» repo (main checkout auto-detected via git common dir; TFC_PLANS_REPO overrides). Use instead of hand-running git for the session workflow: git_state (branch/dirty/worktrees/ahead-behind), worktree_add (create .claude/worktrees/<name> + branch feat|refactor|fix/<name> from a clean main), commit (stage+commit in a worktree, refuses on main), ship (merge --no-ff into main → push origin/main; runs all shared CI checks and refuses on failure; dry-run unless confirm=true), worktree_remove (remove a worktree and merged branch as a separate step after moving the session to the main checkout; refuses if the caller cwd is inside that worktree), hooks_smoke (проверка Git hooks в изолированных копиях; отдаёт файл протокола). No --force; refuses on a dirty/non-main main. Dev tasks and the work log (pack server SQLite, zero Firestore reads): dev_list, dev_get → dev_update with baseRev (status, assignee, branch, report), dev_create, dev_note, dev_log (log pages), dev_find (search tasks, log, docs), dev_doc_list/dev_doc_get/dev_doc_edit/dev_doc_append/dev_doc_put (plan docs), dev_file_get/dev_file_put (attachments: screenshots, logs, stand evidence; report=true names an evidence archive *.report.zip for the site report viewer). Worker queue (автономный OpenCode Worker): worker_diagnose (все попытки, причины, полезный шаг, активная команда, артефакты, состояние dev-задачи), worker_logs (журнал с курсором: offset/limit/filter, потоки output|journal|tools|system), worker_control (show|cancel|retry|retry-resume|restore|export). Players' site tasks stay in tfc-pack. Tool output in Russian.`;
