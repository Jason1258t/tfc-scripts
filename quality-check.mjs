#!/usr/bin/env node
/**
 * Общие для CI, git, MCP и деплоя проверки. Формат — только для изменённых файлов.
 *
 *   node scripts/quality-check.mjs [--base <коммит>] [--only <шаги через запятую>]
 *
 * --only сужает набор до перечисленных шагов (см. STEPS): нужен смоуку Git hooks, которому важны
 * быстрые локальные проверки, а не стенд и типы. Обычный запуск (CI, hooks, MCP, деплой) — все шаги.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Git hooks наследуют GIT_DIR/GIT_INDEX_FILE. Smoke создают свои репозитории:
// эти переменные не должны направлять их git add/commit в индекс вызывающего ворктри.
for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n')) {
  delete process.env[name];
}

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const require = createRequire(import.meta.url);
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const args = process.argv.slice(2);

function run(title, file, argv = []) {
  console.log(`\n[проверка] ${title}`);
  const result = spawnSync(process.execPath, [file, ...argv], { cwd: ROOT, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${title}: проверка не прошла (${result.status})`);
}

/**
 * Шаги проверки: ключ — для --only, название — в отчёте, запуск — код. Порядок в отчёте не меняется.
 * Ключ без запуска невозможен: список шагов — единственный источник, `--only` принимает только его.
 */
const STEPS = [
  {
    key: 'lint',
    run: () =>
      run('Линт', path.join(path.dirname(require.resolve('oxlint/package.json')), 'bin/oxlint'), [
        'src',
        'scripts',
        'packages',
        'cli',
        'server',
      ]),
  },
  { key: 'stand', run: () => run('Стенд без Minecraft и SSH', path.join(ROOT, 'scripts/stand-smoke.mjs')) },
  { key: 'media', run: () => run('Файловый API', path.join(ROOT, 'scripts/media-smoke.mjs')) },
  {
    key: 'worker',
    run: () => {
      run('Воркер: выбор модели', path.join(ROOT, 'server/opencode-worker/smoke.mjs'));
      run('Воркер: контракты очереди', path.join(ROOT, 'server/opencode-worker/contracts.mjs'));
    },
  },
  { key: 'types', run: () => run('Типы', require.resolve('typescript/bin/tsc'), ['-b']) },
  { key: 'layers', run: () => run('Границы слоёв', path.join(ROOT, 'scripts/ui/boundaries.mjs')) },
  { key: 'packages', run: () => run('Границы пакетов', path.join(ROOT, 'scripts/repo-boundaries.mjs')) },
  {
    key: 'agents',
    run: () => run('Определения агентов', path.join(ROOT, 'scripts/agents-sync.mjs'), ['--check']),
  },
  {
    key: 'format',
    run: ({ files }) => {
      const format = [...files].filter(
        (f) => /\.(ts|tsx|js|jsx|mjs|cjs|css|json|md|yaml|yml)$/.test(f) && f !== 'package-lock.json',
      );
      if (format.length)
        run(
          'Формат изменённых файлов',
          path.join(path.dirname(require.resolve('prettier/package.json')), 'bin/prettier.cjs'),
          ['--check', '--', ...format],
        );
    },
  },
];
const STEP_KEYS = STEPS.map((step) => step.key);

try {
  let base = 'HEAD';
  let only = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--base' && args[i + 1]) base = args[++i];
    else if (args[i] === '--only' && args[i + 1]) {
      only = new Set(
        args[++i]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      for (const key of only)
        if (!STEP_KEYS.includes(key))
          throw new Error(`--only: неизвестный шаг «${key}». Доступны: ${STEP_KEYS.join(', ')}`);
    } else throw new Error('Использование: npm run check -- [--base <коммит>] [--only <шаги через запятую>]');
  }
  const want = (key) => !only || only.has(key);
  // --end-of-options не позволяет принять ref за аргумент git. Ошибка базы останавливает проверку.
  const sha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`);
  const files = new Set(
    [
      git('diff', '--name-only', '-z', '--diff-filter=ACMR', sha, '--'),
      git('ls-files', '--others', '--exclude-standard', '-z'),
    ]
      .flatMap((s) => s.split('\0'))
      .filter((f) => f && f !== 'tools' && !f.startsWith('tools/') && fs.existsSync(path.join(ROOT, f))),
  );
  for (const step of STEPS) if (want(step.key)) step.run({ files });
  console.log(only ? `\nПроверки пройдены: ${[...only].join(', ')}.` : '\nВсе проверки пройдены.');
} catch (error) {
  console.error(`\nПроверки остановлены: ${error.message}`);
  process.exitCode = 1;
}
