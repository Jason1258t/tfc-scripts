#!/usr/bin/env node
/**
 * Smoke-проверка защитного workflow Git hooks (dev #487): настоящие pre-commit/pre-push в изолированных
 * копиях — временный bare remote, клон репозитория и связанный ворктри. Без живого origin, без сети и без Firestore.
 *
 *   node scripts/git-hooks-smoke.mjs [--protocol <файл>] [--json] [--short] [--keep]
 *
 * Сценарии: отказ на синтаксической ошибке, отказ на неизвестном шаге --only, отказ push из-за форматной ошибки
 * в раннем коммите, успешные commit и push, общий core.hooksPath у клона и ворктри, очистка git-переменных
 * окружения (GIT_DIR/GIT_INDEX_FILE) — проверка не должна смотреть в чужой индекс.
 *
 * В клоне набор проверок ограничен (--only lint,format): полный набор (стенд, медиа, типы) проверяет CI.
 * Подмодули клонируются только из локальных исходников; их незакоммиченные правки фиксируются во временных копиях.
 * Протокол — в файл (--protocol) и в stdout; в dev-задачу его кладёт dev_file_put.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRoot, packageRoot } from './repo-root.mjs';
import { changedFilesWithSubmodules, readSubmodules } from './repo-submodules.mjs';

const ROOT = defaultRoot(import.meta.url);

/** Изолированные копии подмодулей без обращений к живым origin и без изменения исходных репозиториев. */
function localSubmodules(dest, source) {
  const config = path.join(source, '.gitmodules');
  if (fs.existsSync(config)) {
    fs.copyFileSync(config, path.join(dest, '.gitmodules'));
    // В исходном worktree список подмодулей может быть новее HEAD клона. Git rm требует согласованный индекс.
    git(dest, 'add', '--', '.gitmodules');
  }
  for (const sub of readSubmodules(source)) {
    const from = path.join(source, sub.path);
    const to = path.join(dest, sub.path);
    const sha = git(from, 'rev-parse', 'HEAD');
    // В исходном HEAD здесь ещё мог быть обычный каталог: в смоуке нужен текущий gitlink.
    if (!/^160000 /.test(git(dest, 'ls-files', '--stage', '--', sub.path)))
      git(dest, 'rm', '--quiet', '--cached', '-r', '--ignore-unmatch', '--', sub.path);
    fs.rmSync(to, { recursive: true, force: true });
    git(dest, 'update-index', '--add', '--cacheinfo', `160000,${sha},${sub.path}`);
    git(dest, 'config', `submodule.${sub.name}.url`, from);
    git(dest, 'config', `submodule.${sub.name}.active`, 'true');
    git(dest, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', sub.path);
    git(to, 'config', 'user.name', 'Проверка hooks');
    git(to, 'config', 'user.email', 'hooks-smoke@example.invalid');
    localSubmodules(to, from);
  }
}

function snapshotSubmodules(root) {
  for (const sub of readSubmodules(root)) {
    const dir = path.join(root, sub.path);
    snapshotSubmodules(dir);
    git(dir, 'add', '-A');
    if (git(dir, 'diff', '--cached', '--name-only'))
      git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Смоук: состояние подмодуля');
  }
}

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};
const keepTemp = argv.includes('--keep');
const asJson = argv.includes('--json');
const short = argv.includes('--short');
const childMode = argv.includes('--child');
const tempArg = flag('--temp');
const decoyArg = flag('--decoy');
const resultArg = flag('--result');

// Git hooks наследуют GIT_DIR/GIT_INDEX_FILE. Смоук создаёт свои репозитории: эти переменные не должны
// направлять их git add/commit в индекс вызывающего ворктри. Родительский процесс запускает смоук с
// такими переменными (см. ловушку ниже) — очистка обязательна.
for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], {
  encoding: 'utf8',
})
  .trim()
  .split('\n')) {
  delete process.env[name];
}

/** Среда для всех git-вызовов смоука: без переменных локального git. */
const CLEAN_ENV = { ...process.env };

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: CLEAN_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

/** git-вызов, который может не удаться: возвращает код и весь вывод. */
const gitTry = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: CLEAN_ENV,
  });
  return {
    ok: r.status === 0,
    status: r.status ?? -1,
    out: `${r.stdout ?? ''}${r.stderr ?? ''}`,
  };
};

const node = (file, args, options = {}) =>
  spawnSync(process.execPath, [file, ...args], {
    encoding: 'utf8',
    env: CLEAN_ENV,
    ...options,
  });

/** Короткая причина отказа из вывода hook. */
const refusal = (out) => {
  const lines = out.split('\n');
  const line =
    lines.find((l) => l.includes('Проверки остановлены:')) ??
    lines.find((l) => l.includes('Git остановлен:')) ??
    lines.find((l) => l.trim());
  return (line ?? '').trim().slice(0, 200);
};

// ------------------------------------------------------------------ протокол

const results = [];
async function step(group, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({
      group,
      name,
      ok: true,
      ms: Date.now() - started,
      detail: detail ?? '',
    });
  } catch (e) {
    results.push({
      group,
      name,
      ok: false,
      ms: Date.now() - started,
      detail: e?.message ?? String(e),
    });
  }
}

function protocol({ startedAt, commit, dirty, temp, remote, decoy, log }) {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  const lines = [
    '# Протокол проверки Git hooks — dev #487',
    '',
    `- Когда: ${startedAt}`,
    '- Инструмент: scripts/git-hooks-smoke.mjs',
    `- Код: ${commit ?? 'не в репозитории'}${dirty ? ' (плюс незакоммиченные изменения рабочей копии)' : ''}`,
    `- Окружение: Node ${process.version}, ${os.platform()}`,
    `- Временная папка: ${temp}`,
    `- Временный bare remote: ${remote}`,
    `- Ловушка (чужой индекс): ${decoy}`,
    '- Живой origin не использовался: push идёт только во временный bare remote. Сеть и Firestore не затронуты.',
    '- В клоне набор проверок ограничен: lint и формат (полный набор проверяет CI).',
    '',
    `## Итог: ${passed} из ${results.length} проверок пройдено, ошибок — ${failed.length}`,
    '',
    '| Группа | Проверка | Итог | Мс | Подробности |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of results) {
    const verdict = r.ok ? 'OK' : 'ОШИБКА';
    const detail = String(r.detail).replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(`| ${r.group} | ${r.name} | ${verdict} | ${r.ms} | ${detail} |`);
  }
  if (failed.length) {
    lines.push('', '## Не пройдено', '');
    for (const r of failed) lines.push(`- **${r.group} — ${r.name}**: ${r.detail}`);
  }
  if (log?.trim()) {
    lines.push('', '## Журнал смоука', '', '```', log.trim().slice(-4000), '```');
  }
  lines.push('');
  return lines.join('\n');
}

// ------------------------------------------------------------------ сценарии

/**
 * Сценарии в изолированных копиях. Возвращает сведения об окружении для протокола.
 * temp и decoy приходят от родителя: он же владеет уборкой и ловушкой.
 */
async function scenarios({ temp, decoy }) {
  const remote = path.join(temp, 'remote.git');
  const clone = path.join(temp, 'clone');
  const worktree = path.join(temp, 'worktree');
  // Зависимости — из копии, где они установлены: в ворктри node_modules может быть только ссылки @tfc/* и кэш Vite
  let dependencies = ROOT;
  while (!fs.existsSync(path.join(dependencies, 'node_modules', 'oxlint', 'package.json'))) {
    const parent = path.dirname(dependencies);
    if (parent === dependencies) break;
    dependencies = parent;
  }
  const deps = path.join(dependencies, 'node_modules');
  const split = !fs.existsSync(path.join(ROOT, 'scripts', 'package.json'));
  const fixtureModules = path.join(clone, 'node_modules');
  const fixtureScripts = path.join(fixtureModules, '@tfc', 'scripts');
  const entry = (where, file) =>
    split ? path.join(where, 'node_modules/@tfc/scripts', file) : path.join(where, 'scripts', file);

  await step('Окружение', 'Временный bare remote и клон репозитория', () => {
    assert.ok(
      fs.existsSync(path.join(deps, 'oxlint', 'package.json')),
      'Нет node_modules с зависимостями репозитория — сначала npm ci',
    );
    execFileSync('git', ['init', '--bare', '--quiet', remote], {
      env: CLEAN_ENV,
    });
    execFileSync('git', ['clone', '--shared', '--quiet', ROOT, clone], {
      env: CLEAN_ENV,
      cwd: temp,
    });
    const sourceHead = git(ROOT, 'rev-parse', 'HEAD');
    if (git(clone, 'rev-parse', 'HEAD') !== sourceHead) {
      execFileSync('git', ['-C', clone, 'fetch', '--quiet', '--no-tags', ROOT, 'HEAD'], { env: CLEAN_ENV });
      execFileSync('git', ['-C', clone, 'reset', '--hard', '--quiet', 'FETCH_HEAD'], { env: CLEAN_ENV });
    }
    git(clone, 'remote', 'set-url', 'origin', remote);
    // CI/локальный shallow checkout: разрешаем принять границу истории только у этого временного bare remote.
    if (git(clone, 'rev-parse', '--is-shallow-repository') === 'true')
      git(remote, 'config', 'receive.shallowUpdate', 'true');
    git(clone, 'config', 'user.name', 'Проверка hooks');
    git(clone, 'config', 'user.email', 'hooks-smoke@example.invalid');
    localSubmodules(clone, ROOT);
    // Текущее состояние рабочей копии (включая незакоммиченное) — клон должен проверяться тем же кодом.
    for (const file of changedFilesWithSubmodules(ROOT, 'HEAD')) {
      const gitlink = /^160000 ([0-9a-f]+) 0\t/.exec(git(ROOT, 'ls-files', '--stage', '--', file));
      if (gitlink) continue;
      const from = path.join(ROOT, file);
      const to = path.join(clone, file);
      if (!fs.existsSync(from)) {
        fs.rmSync(to, { recursive: true, force: true });
        continue;
      }
      if (fs.statSync(from).isDirectory()) {
        // Замена старого gitlink на каталог шимов: снимок содержит удалённый gitlink
        // и отдельные файлы каталога. Удаляем запись только во временном клоне.
        if (/^160000 /.test(git(clone, 'ls-files', '--stage', '--', file))) {
          git(clone, 'rm', '--cached', '-f', '--', file);
          fs.rmSync(to, { recursive: true, force: true });
        }
        continue;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      fs.chmodSync(to, fs.statSync(from).mode & 0o777);
    }
    snapshotSubmodules(clone);
    git(clone, 'add', '-A');
    if (gitTry(clone, 'status', '--porcelain').out.trim())
      git(clone, '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Смоук: текущее состояние');
    // База для push: только временный bare remote, живой origin не участвует.
    git(clone, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
    if (split) {
      // Изолированный пакет: адаптер быстрых проверок не должен изменять установленный оригинал.
      fs.mkdirSync(path.join(fixtureModules, '@tfc'), { recursive: true });
      for (const name of fs.readdirSync(deps)) {
        if (name !== '@tfc') fs.symlinkSync(path.join(deps, name), path.join(fixtureModules, name));
      }
      for (const name of fs.readdirSync(path.join(deps, '@tfc'))) {
        if (name !== 'scripts') fs.symlinkSync(path.join(deps, '@tfc', name), path.join(fixtureModules, '@tfc', name));
      }
      const source = packageRoot(import.meta.url);
      fs.cpSync(source, fixtureScripts, {
        recursive: true,
        filter: (file) => !['node_modules', '.git'].includes(path.basename(file)),
      });
    } else fs.symlinkSync(deps, fixtureModules);
    return `remote ${path.basename(remote)}, клон на ${git(clone, 'rev-parse', '--short', 'HEAD')}`;
  });

  let hooksPath = '';
  await step('Окружение', 'Установка hooks и общий core.hooksPath', () => {
    execFileSync(process.execPath, [entry(clone, 'git-hooks.mjs'), 'install'], {
      cwd: clone,
      env: CLEAN_ENV,
    });
    hooksPath = git(clone, 'config', '--get', 'core.hooksPath');
    assert.equal(
      fs.realpathSync(hooksPath),
      fs.realpathSync(path.join(clone, '.githooks')),
      'hooksPath должен указывать на .githooks клона',
    );
    git(clone, 'worktree', 'add', '--quiet', worktree, '-b', 'smoke/hooks');
    localSubmodules(worktree, clone);
    fs.symlinkSync(split ? fixtureModules : deps, path.join(worktree, 'node_modules'));
    assert.equal(
      git(worktree, 'config', '--get', 'core.hooksPath'),
      hooksPath,
      'ворктри должен использовать те же hooks, что и клон',
    );
    assert.equal(
      fs.realpathSync(git(worktree, 'rev-parse', '--git-path', 'hooks')),
      fs.realpathSync(path.join(clone, '.githooks')),
      'путь hooks в ворктри должен вести в общий .githooks',
    );
    return hooksPath;
  });

  await step('Окружение', 'Проверки в клоне ограничены быстрым набором', () => {
    // Полный набор (стенд, медиа, типы) проверяет CI; смоуку нужны линт и формат.
    const real = entry(clone, 'quality-check.mjs');
    const full = entry(clone, 'quality-check-full.mjs');
    fs.renameSync(real, full);
    fs.writeFileSync(
      real,
      `#!/usr/bin/env node
/** Адаптер смоука Git hooks: полный набор проверок здесь не нужен — его проверяет CI. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const result = spawnSync(
  process.execPath,
  [path.join(here, 'quality-check-full.mjs'), '--only', 'lint,format', ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(result.status ?? 1);
`,
    );
    return 'в клоне: lint, формат';
  });

  await step('Окружение', 'Неизвестный шаг --only — ошибка, а не тихий пропуск', () => {
    // Бывший шаг `docs` в наборе отсутствует: опечатка в --only обязана останавливать проверку, а не проходить.
    const r = node(entry(worktree, 'quality-check.mjs'), ['--only', 'docs'], {
      cwd: worktree,
    });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    assert.notEqual(r.status, 0, 'неизвестный шаг должен останавливать проверку');
    assert.match(out, /неизвестный шаг «docs»/);
    return refusal(out);
  });

  const head = () => git(worktree, 'rev-parse', 'HEAD');
  const clean = () => {
    git(worktree, 'reset', '--hard', '--quiet', 'HEAD');
    git(worktree, 'clean', '-fdq');
  };

  await step('Отказ', 'Синтаксическая ошибка — коммит не проходит', () => {
    clean();
    fs.writeFileSync(path.join(worktree, 'src/__broken.ts'), 'const = ;\n');
    git(worktree, 'add', 'src/__broken.ts');
    const before = head();
    const r = gitTry(worktree, 'commit', '-m', 'Смоук: синтаксическая ошибка');
    assert.notEqual(r.status, 0, 'коммит с ошибочным синтаксисом должен быть отклонён');
    assert.match(r.out, /Линт: проверка не прошла/);
    assert.equal(head(), before, 'коммит не должен был появиться');
    return refusal(r.out);
  });

  await step('Отказ', 'Форматная ошибка в раннем коммите — push не проходит', () => {
    clean();
    fs.writeFileSync(path.join(worktree, 'src/__format.ts'), 'console.log(  "ошибка" )\n');
    git(worktree, 'add', '-A');
    // Ранний коммит с ошибкой мимо hooks — его пропустит только отправка.
    git(worktree, '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Смоук: ранний коммит с ошибкой');
    fs.writeFileSync(path.join(worktree, 'src/__good.ts'), "export const good = 'хорошо';\n");
    git(worktree, 'add', '-A');
    const ok = gitTry(worktree, 'commit', '-m', 'Смоук: следующий коммит');
    assert.ok(ok.ok, `чистый коммит должен проходить: ${ok.out}`);
    const remoteBefore = git(remote, 'rev-parse', 'refs/heads/main');
    const r = gitTry(worktree, 'push', 'origin', 'HEAD:main');
    assert.notEqual(r.status, 0, 'push с форматной ошибкой в истории должен быть отклонён');
    assert.match(r.out, /Формат изменённых файлов: проверка не прошла/);
    assert.equal(
      git(remote, 'rev-parse', 'refs/heads/main'),
      remoteBefore,
      'во временный remote не должно уйти ничего',
    );
    return refusal(r.out);
  });

  await step('Успех', 'Исправленный формат — commit и push проходят', () => {
    fs.writeFileSync(path.join(worktree, 'src/__format.ts'), "console.log('ошибка');\n");
    git(worktree, 'add', '-A');
    const r = gitTry(worktree, 'commit', '-m', 'Смоук: исправленный формат');
    assert.ok(r.ok, `коммит должен проходить: ${r.out}`);
    const p = gitTry(worktree, 'push', 'origin', 'HEAD:main');
    assert.ok(p.ok, `push должен проходить: ${p.out}`);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), head(), 'remote должен получить коммит');
    return `remote на ${head().slice(0, 8)}`;
  });

  await step('Окружение', 'Проверка не смотрит в чужой индекс (GIT_DIR/GIT_INDEX_FILE)', () => {
    clean();
    fs.writeFileSync(path.join(worktree, 'src/__broken.ts'), 'const = ;\n');
    const polluted = {
      ...CLEAN_ENV,
      GIT_DIR: path.join(decoy, '.git'),
      GIT_INDEX_FILE: path.join(decoy, '.git', 'index'),
    };
    const r = node(entry(worktree, 'quality-check.mjs'), ['--base', 'HEAD'], {
      cwd: worktree,
      env: polluted,
    });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    assert.notEqual(r.status, 0, 'проверка должна увидеть ошибочный файл в ворктри');
    assert.match(out, /Линт: проверка не прошла/);
    assert.match(out, /__broken\.ts/, 'проверка должна смотреть в ворктри, а не в чужой репозиторий');
    assert.equal(git(decoy, 'diff', '--cached', '--name-only'), '', 'индекс ловушки не должен быть затронут');
    return 'проверка посмотрела в ворктри, индекс ловушки пуст';
  });

  return { remote, clone, worktree };
}

// ------------------------------------------------------------------ родитель и ребёнок

/** Ловушка: пустой репозиторий, который не должен пострадать от смоука. */
function makeDecoy(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.name', 'Ловушка');
  git(dir, 'config', 'user.email', 'trap@example.invalid');
  fs.writeFileSync(path.join(dir, 'trap.txt'), 'не трогать\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'Ловушка');
  return {
    head: git(dir, 'rev-parse', 'HEAD'),
    files: fs.readdirSync(dir).sort(),
  };
}

/** Родитель запускает ребёнка с чужими GIT_DIR/GIT_INDEX_FILE: смоук обязан их очистить. */
function runChild({ temp, decoy, result }) {
  const r = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), '--child', '--temp', temp, '--decoy', decoy, '--result', result],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_DIR: path.join(decoy, '.git'),
        GIT_INDEX_FILE: path.join(decoy, '.git', 'index'),
      },
    },
  );
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

// ------------------------------------------------------------------ прогон

const startedAt = new Date().toISOString();
const commit = gitTry(ROOT, 'rev-parse', '--short', 'HEAD').ok ? git(ROOT, 'rev-parse', '--short', 'HEAD') : null;
const dirty = gitTry(ROOT, 'status', '--porcelain').out.trim() ? true : false;
const stamp = startedAt.replace(/[:.]/g, '-');
const protocolFile =
  flag('--protocol') ?? path.join(os.homedir(), '.cache', 'tfc-plans', 'git-hooks-smoke', `protocol-${stamp}.md`);

let temp = tempArg;
let decoy = decoyArg;
let childLog = '';
let trap = null;

if (childMode) {
  const ownTemp = !tempArg;
  temp ??= fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-hooks-smoke-')));
  decoy ??= path.join(temp, 'decoy');
  if (!fs.existsSync(path.join(decoy, '.git'))) makeDecoy(decoy);
  const info = await scenarios({ temp, decoy });
  const text = protocol({
    startedAt,
    commit,
    dirty,
    temp,
    remote: info.remote,
    decoy,
    log: '',
  });
  if (resultArg) fs.writeFileSync(resultArg, JSON.stringify({ results }, null, 2));
  else console.log(text);
  if (ownTemp && !keepTemp) fs.rmSync(temp, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed ? 1 : 0);
}

// Родитель: временная папка, ловушка и ребёнок с чужими git-переменными.
temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-hooks-smoke-')));
decoy = path.join(temp, 'decoy');
trap = makeDecoy(decoy);
const resultFile = path.join(temp, 'result.json');
const child = runChild({ temp, decoy, result: resultFile });
childLog = child.out;

let childResults = [];
if (fs.existsSync(resultFile)) {
  const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  childResults = parsed.results ?? [];
}
results.push(...childResults);

await step('Ловушка', 'Чужой индекс не тронут', () => {
  const failedChild = childResults.filter((r) => !r.ok).map((r) => `${r.group} — ${r.name}: ${r.detail}`);
  assert.equal(child.status, 0, `смоук не прошёл:\n${failedChild.join('\n') || childLog.slice(-2000)}`);
  assert.equal(git(decoy, 'rev-parse', 'HEAD'), trap.head, 'коммиты ловушки не должны меняться');
  assert.equal(git(decoy, 'diff', '--cached', '--name-only'), '', 'индекс ловушки должен остаться пустым');
  assert.deepEqual(fs.readdirSync(decoy).sort(), trap.files, 'файлы ловушки не должны меняться');
  return 'GIT_DIR/GIT_INDEX_FILE очищены: ловушка цела';
});

await step('Уборка', 'Временные репозитории удалены', () => {
  if (keepTemp) return `оставлены по --keep: ${temp}`;
  fs.rmSync(temp, { recursive: true, force: true });
  assert.equal(fs.existsSync(temp), false, 'временная папка не удалена');
  return 'временная папка удалена';
});

const text = protocol({
  startedAt,
  commit,
  dirty,
  temp,
  remote: path.join(temp, 'remote.git'),
  decoy,
  log: childLog,
});
fs.mkdirSync(path.dirname(protocolFile), { recursive: true });
fs.writeFileSync(protocolFile, text);

const failed = results.filter((r) => !r.ok).length;
const passed = results.filter((r) => r.ok).length;
if (asJson) console.log(JSON.stringify({ startedAt, commit, protocol: protocolFile, results }, null, 2));
else {
  if (short) console.log(`Git hooks smoke: ${passed} из ${results.length} проверок пройдено, ошибок — ${failed}`);
  else console.log(text);
  console.log(`Протокол: ${protocolFile}`);
}
process.exit(failed ? 1 : 0);
