#!/usr/bin/env node
/**
 * Границы пакетов репозитория (dev #138, план 23): сайт (корень: src/, vite.config.ts), @tfc/scripts,
 * @tfc/cli, @tfc/pack-server. @tfc/core — внешний пакет из архива релиза tfc-core (dev #895). Правила:
 *   - относительный импорт не выходит из папки своего пакета — чужой код только как `@tfc/<пакет>/<модуль>`;
 *   - внешний пакет (и `@tfc/*`) объявлен в package.json своего пакета (у сайта — корневой);
 *   - `@/…` — только сайт.
 * Исключение — комментарий `граница-ок: <почему>` на строке импорта или над ней. npm run boundaries; CI.
 */
import { builtinModules } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Каталог репозитория по умолчанию — родитель папки со скриптом (композиция tfc-plans).
 *  Для автономного запуска переопределяется параметром --root <каталог>. */
let ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' && args[i + 1]) {
    ROOT = path.resolve(args[++i]);
  }
}

/** Пакеты: папка → package.json; сайт — корень, его код — src/ и конфиги в корне.
 *  Оставляем только пакеты, чьи директории существуют под ROOT (автономный клон содержит
 *  только @tfc/scripts). @tfc/scripts с dirs ['.'] — catch-all для остальных файлов корня. */
const RAW_PACKAGES = [
  { name: 'сайт', dirs: ['src', 'vite.config.ts'], pkg: '.' },
  { name: '@tfc/scripts', dirs: ['.'], pkg: '.' },
  { name: '@tfc/cli', dirs: ['cli'], pkg: 'cli' },
  { name: '@tfc/pack-server', dirs: ['server/pack-server'], pkg: 'server/pack-server' },
];
const PACKAGES = RAW_PACKAGES.filter((p) =>
  p.dirs.some((d) => d === '.' || fs.existsSync(path.join(ROOT, d))),
);
const SKIP = new Set(['node_modules', 'dist', 'data', '.cache', 'build']);
const BUILTIN = new Set(builtinModules);

const ownerOf = (rel) => {
  for (const p of PACKAGES) {
    for (const d of p.dirs) {
      if (d === '.') continue; // catch-all — берём последним
      if (rel === d || rel.startsWith(`${d}/`)) return p;
    }
  }
  return PACKAGES.find((p) => p.dirs.includes('.')) || null;
};

function declared(p) {
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, p.pkg, 'package.json'), 'utf8'));
  return new Set(
    [j.dependencies, j.devDependencies, j.peerDependencies, j.optionalDependencies].flatMap((d) =>
      Object.keys(d ?? {}),
    ),
  );
}

function* files(abs) {
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isFile()) {
    if (/\.(mjs|cjs|js|ts|tsx)$/.test(abs)) yield abs;
    return;
  }
  for (const e of fs.readdirSync(abs, { withFileTypes: true }))
    if (!SKIP.has(e.name) && !e.name.startsWith('.')) yield* files(path.join(abs, e.name));
}

const IMPORT_RE =
  /(?:^|[\n;])\s*(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1|(?:^|[\n;])\s*import\s*(['"])([^'"]+)\3|\bimport\(\s*(['"])([^'"]+)\5\s*\)/g;

export function checkBoundaries(root = ROOT) {
  const problems = [];
  for (const p of PACKAGES) {
    const deps = declared(p);
    for (const d of p.dirs)
      for (const f of files(path.join(root, d))) {
        const rel = path.relative(root, f);
        const txt = fs.readFileSync(f, 'utf8');
        const lines = txt.split('\n');
        for (const m of txt.matchAll(IMPORT_RE)) {
          const spec = (m[2] ?? m[4] ?? m[6]).split('?')[0];
          const at = txt.slice(0, m.index + m[0].length).split('\n').length - 1;
          if (/^\s*(\*|\/\/|\/\*)/.test(lines[at] ?? '')) continue; // пример в комментарии
          if (/граница-ок/.test(lines[at] ?? '') || /граница-ок/.test(lines[at - 1] ?? '')) continue;
          const where = `${rel}:${at + 1}`;
          if (spec.startsWith('node:') || BUILTIN.has(spec) || spec.startsWith('/') || spec.startsWith('virtual:'))
            continue;
          if (spec.startsWith('.')) {
            const target = path.relative(root, path.resolve(path.dirname(f), spec));
            const o = ownerOf(target);
            if (o !== p)
              problems.push(`${where}: ${p.name} берёт чужой файл ${target}${o ? ` — импорт ${o.name}/…` : ''}`);
          } else if (spec.startsWith('@/')) {
            if (p.name !== 'сайт') problems.push(`${where}: '@/…' — алиас сайта, в ${p.name} его нет`);
          } else {
            const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
            if (!deps.has(name)) problems.push(`${where}: ${name} не объявлен в ${p.pkg}/package.json`);
          }
        }
      }
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkBoundaries();
  if (problems.length) {
    console.error(`Границы пакетов нарушены (${problems.length}):\n${problems.map((x) => `  ${x}`).join('\n')}`);
    process.exit(1);
  }
  console.log('Границы пакетов в порядке.');
}
