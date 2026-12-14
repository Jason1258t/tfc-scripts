#!/usr/bin/env node
/**
 * Общие для CI, git, MCP и деплоя проверки. Формат — только для изменённых файлов.
 *
 *   node scripts/quality-check.mjs [--base <коммит>] [--gate <шлюз>] [--only <шаги через запятую>]
 *
 * --gate — набор проверок шлюза: commit (секундные статические), push и ci (статические, инфраструктурные smoke и
 * сборка), deploy (статические и сборка — без стендов), full (всё, без пропусков). Шаг вне набора или без изменений
 * в его путях пропускается, причина — в отчёте. --only — точный список шагов: смоуку Git hooks нужны быстрые
 * локальные проверки, а не стенд и типы. Запуск без --gate — полный набор, как раньше.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { changedFilesWithSubmodules, readSubmodules } from './repo-submodules.mjs';

// Git hooks наследуют GIT_DIR/GIT_INDEX_FILE. Smoke создают свои репозитории:
// эти переменные не должны направлять их git add/commit в индекс вызывающего ворктри.
for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n')) {
  delete process.env[name];
}

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const require = createRequire(import.meta.url);
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
let gateBase = 'HEAD';

function run(title, file, argv = [], env) {
  console.log(`\n[проверка] ${title}`);
  const result = spawnSync(process.execPath, [file, ...argv], {
    cwd: ROOT,
    stdio: 'inherit',
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${title}: проверка не прошла (${result.status})`);
}

/**
 * Шаги проверки: ключ — для --only, класс (static/build/infra) — для шлюзов, paths — какие изменения требуют шаг
 * (каталог с «/» на конце или точное имя файла; null — всегда). Список шагов — единственный источник: ключ без
 * запуска невозможен, `--only` и `--gate` берут только его.
 */
const STEPS = [
  {
    key: 'lint',
    title: 'Линт',
    kind: 'static',
    paths: null,
    run: (step) => {
      const oxlint = path.join(path.dirname(require.resolve('oxlint/package.json')), 'bin/oxlint');
      const argv = ['src', 'scripts', 'packages', 'cli', 'server', '--max-warnings', '41'];
      // Тихий прогон: важен только код выхода, предупреждения не засоряют протокол успешной проверки.
      const quiet = spawnSync(process.execPath, [oxlint, ...argv, '--quiet'], { cwd: ROOT, stdio: 'inherit' });
      if (quiet.error) throw quiet.error;
      if (quiet.status === 0) return;
      // Провалился — повтор без --quiet, чтобы в протоколе была причина (какие предупреждения перешли лимит).
      const loud = spawnSync(process.execPath, [oxlint, ...argv], { cwd: ROOT, stdio: 'inherit' });
      if (loud.error) throw loud.error;
      throw new Error(`${step.title}: проверка не прошла (${loud.status})`);
    },
  },
  {
    key: 'classes',
    title: 'CSS-классы и модули',
    kind: 'static',
    paths: ['src/'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/ui/classes.mjs'), ['--check']),
  },
  {
    key: 'tests',
    title: 'Юнит-тесты @tfc/core (node --test)',
    kind: 'static',
    paths: ['packages/core/test/', 'packages/core/src/'],
    run: (step) => {
      const result = spawnSync(process.execPath, ['--test', 'packages/core/test/*.test.ts'], {
        cwd: ROOT,
        stdio: 'inherit',
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`${step.title}: проверка не прошла (${result.status})`);
    },
  },
  {
    key: 'rules',
    title: 'Правила Firestore из конфига',
    kind: 'static',
    paths: ['firestore.rules', 'packages/core/src/files.config.ts'],
    // Сверяет блок firestore-files с files.config.ts: правили конфиг, а файл не пересобрали — ошибка
    run: (step) =>
      run(step.title, path.join(path.dirname(require.resolve('firestore-files/rules')), '../bin/cli.mjs'), [
        'rules',
        '--config',
        'packages/core/src/files.config.ts',
        '--write',
        'firestore.rules',
        '--check',
      ]),
  },
  {
    key: 'stand',
    title: 'Стенд без Minecraft и SSH',
    kind: 'infra',
    paths: ['scripts/', 'server/pack-server/', 'packages/core/', 'package.json', 'package-lock.json'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/stand-smoke.mjs')),
  },
  {
    key: 'workspaces',
    title: 'Служба гигиены основного клона',
    kind: 'infra',
    paths: ['scripts/workspaces.mjs', 'scripts/workspaces-smoke.mjs'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/workspaces-smoke.mjs')),
  },
  {
    key: 'media',
    title: 'Файловый API',
    kind: 'infra',
    paths: ['server/pack-server/', 'packages/core/', 'scripts/media-smoke.mjs'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/media-smoke.mjs')),
  },
  {
    key: 'types',
    title: 'Типы',
    kind: 'build',
    paths: [
      'src/',
      'packages/',
      'scripts/',
      'cli/',
      'server/',
      'tsconfig.json',
      'tsconfig.app.json',
      'tsconfig.core.json',
      'tsconfig.node.json',
      'package.json',
      'package-lock.json',
    ],
    run: (step) => run(step.title, require.resolve('typescript/bin/tsc'), ['-b']),
  },
  {
    key: 'bundle',
    title: 'Сборка сайта',
    kind: 'build',
    paths: [
      'src/',
      'packages/core/',
      'server/pack-server/',
      'index.html',
      'vite.config.ts',
      'tsconfig.json',
      'tsconfig.app.json',
      'package.json',
      'package-lock.json',
    ],
    // Без данных сборки и без tsc: типы проверяет шаг выше, здесь важны алиасы, ассеты и клиентский бандл
    run: (step) => {
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-build-'));
      try {
        run(
          step.title,
          path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
          ['build', '--outDir', out, '--emptyOutDir'],
          { TFC_SITE_ONLY: '1' },
        );
      } finally {
        fs.rmSync(out, { recursive: true, force: true });
      }
    },
  },
  {
    key: 'layers',
    title: 'Границы слоёв',
    kind: 'static',
    paths: ['src/', 'scripts/ui/boundaries.mjs'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/ui/boundaries.mjs')),
  },
  {
    key: 'packages',
    title: 'Границы пакетов',
    kind: 'static',
    paths: ['src/', 'packages/', 'scripts/', 'cli/', 'server/', 'package.json', 'package-lock.json'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/repo-boundaries.mjs')),
  },
  {
    key: 'agents',
    title: 'Определения агентов',
    kind: 'static',
    paths: [
      'agents/',
      '.zcode/agents/',
      '.claude/agents/',
      'scripts/agents-sync.mjs',
      'scripts/mcp/',
      'scripts/mcp-dev/',
    ],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/agents-sync.mjs'), ['--check']),
  },
  {
    key: 'mcp-boundaries',
    title: 'Границы MCP (чтение / запись / Code Mode)',
    kind: 'static',
    paths: ['scripts/mcp/', 'scripts/mcp-dev/', 'scripts/mcp-ocw/'],
    run: (step) => run(step.title, path.join(ROOT, 'scripts/mcp-boundaries.mjs')),
  },
  {
    key: 'format',
    title: 'Формат изменённых файлов',
    kind: 'static',
    paths: null,
    run: (step, files) => {
      const format = [...files].filter(
        (f) =>
          /\.(ts|tsx|js|jsx|mjs|cjs|css|json|md|yaml|yml)$/.test(f) &&
          f !== 'package-lock.json' &&
          fs.statSync(path.join(ROOT, f), { throwIfNoEntry: false })?.isFile(),
      );
      if (format.length)
        run(step.title, path.join(path.dirname(require.resolve('prettier/package.json')), 'bin/prettier.cjs'), [
          '--check',
          '--',
          ...format,
        ]);
    },
  },
  {
    key: 'tools-submodule',
    title: 'Указатели подмодулей',
    kind: 'static',
    paths: null,
    run: (step) => {
      for (const sub of readSubmodules(ROOT)) {
        if (!git('diff', '--name-only', gateBase, '--', sub.path)) continue;
        const subSha = /^160000 ([0-9a-f]+) 0\t/.exec(git('ls-files', '--stage', '--', sub.path))?.[1];
        if (!subSha) throw new Error(`${step.title}: не удалось прочитать указатель ${sub.path} в индексе.`);
        const dir = path.join(ROOT, sub.path);
        try {
          execFileSync('git', ['-C', dir, 'fetch', '--quiet', 'origin'], { encoding: 'utf8', stdio: 'pipe' });
        } catch (error) {
          throw new Error(
            `${step.title}: не удалось обновить ${sub.path}: ${error.message}. Сначала запушьте этот подмодуль.`,
          );
        }
        const remote = `origin/${sub.branch || 'main'}`;
        const result = spawnSync('git', ['-C', dir, 'merge-base', '--is-ancestor', subSha, remote], {
          encoding: 'utf8',
        });
        if (result.status !== 0)
          throw new Error(
            `${step.title}: коммита ${subSha.slice(0, 7)} подмодуля ${sub.path} нет в ${remote}. ` +
              'Сначала влейте и запушьте подмодуль, затем повторите проверку.',
          );
      }
    },
  },
];
const STEP_KEYS = STEPS.map((step) => step.key);

/** Шлюз → классы шагов. full — всё и без учёта paths: явный полный прогон. */
const GATES = {
  commit: ['static'],
  push: ['static', 'infra', 'build'],
  ci: ['static', 'infra', 'build'],
  deploy: ['static', 'build'],
  full: null,
};

/** Требуют ли изменённые файлы шага: paths — каталоги с «/» на конце или точные имена. */
const touched = (paths, files) => {
  for (const file of files) if (paths.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p))) return true;
  return false;
};

try {
  let base = 'HEAD';
  let gate = 'full';
  let only = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--base' && args[i + 1]) base = args[++i];
    else if (args[i] === '--gate' && args[i + 1]) {
      gate = args[++i];
      if (!(gate in GATES))
        throw new Error(`--gate: неизвестный шлюз «${gate}». Доступны: ${Object.keys(GATES).join(', ')}`);
    } else if (args[i] === '--only' && args[i + 1]) {
      only = new Set(
        args[++i]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      for (const key of only)
        if (!STEP_KEYS.includes(key))
          throw new Error(`--only: неизвестный шаг «${key}». Доступны: ${STEP_KEYS.join(', ')}`);
    } else
      throw new Error(
        'Использование: npm run check -- [--base <коммит>] [--gate commit|push|ci|deploy|full] [--only <шаги через запятую>]',
      );
  }
  gateBase = base;
  // --end-of-options не позволяет принять ref за аргумент git. Ошибка базы останавливает проверку.
  const sha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`);
  const files = new Set(
    changedFilesWithSubmodules(ROOT, sha).filter((f) => f && f !== 'tools' && !f.startsWith('tools/')),
  );
  const skipped = [];
  for (const step of STEPS) {
    if (only) {
      if (only.has(step.key)) step.run(step, files);
      continue;
    }
    const kinds = GATES[gate];
    if (kinds && !kinds.includes(step.kind)) {
      skipped.push([step.title, `класс ${step.kind} не входит в набор «${gate}»`]);
      continue;
    }
    if (kinds && step.paths && !touched(step.paths, files)) {
      skipped.push([step.title, `нет изменений в ${step.paths.join(', ')}`]);
      continue;
    }
    step.run(step, files);
  }
  for (const [title, reason] of skipped) console.log(`\n[пропуск] ${title} — ${reason}`);
  if (only) console.log(`\nПроверки пройдены: ${[...only].join(', ')}.`);
  else if (gate === 'full') console.log('\nВсе проверки пройдены.');
  else
    console.log(`\nПроверки шлюза «${gate}» пройдены${skipped.length ? `, пропущено шагов: ${skipped.length}` : ''}.`);
} catch (error) {
  console.error(`\nПроверки остановлены: ${error.message}`);
  process.exitCode = 1;
}
