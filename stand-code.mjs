/** Доставка исходников стенда из текущего worktree без ручного git на удалённом хосте. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readSubmodules } from './repo-submodules.mjs';
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const CODE_PATHS = ['scripts', 'packages', 'server', 'package.json', 'package-lock.json'];

/** Раскладка исходников: композиция сайта (scripts/, server/, packages/) или самостоятельный пакет @tfc/scripts. */
function layoutOf(repo) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  } catch {
    pkg = null;
  }
  const standalone = pkg?.name === '@tfc/scripts' && !fs.existsSync(path.join(repo, 'scripts', 'package.json'));
  return { standalone };
}

const codePath = (name, standalone) =>
  standalone
    ? !name.startsWith('.git/') && name !== '.git' && name !== 'node_modules' && !name.startsWith('node_modules/')
    : CODE_PATHS.some((part) => name === part || name.startsWith(`${part}/`));

/** Подмодули исходников должны быть заполнены, иначе git ls-files пропустит их без ошибки. */
function codeRepositories(repo, standalone) {
  const found = [{ path: '', dir: repo }];
  if (standalone) return found;
  const walk = (root, prefix = '') => {
    for (const sub of readSubmodules(root)) {
      const rel = prefix ? `${prefix}/${sub.path}` : sub.path;
      if (!codePath(rel, false)) continue;
      const dir = path.join(root, sub.path);
      let actual;
      try {
        actual = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch {
        throw new Error(`Подмодуль ${rel} не заполнен; выполните git submodule update --init --recursive`);
      }
      if (fs.realpathSync(actual) !== fs.realpathSync(dir))
        throw new Error(`Подмодуль ${rel} не заполнен; выполните git submodule update --init --recursive`);
      found.push({ path: rel, dir });
      walk(dir, rel);
    }
  };
  walk(repo);
  return found;
}

const repositoryState = ({ path: rel, dir }, standalone) => ({
  path: rel,
  head: execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim(),
  status: execFileSync(
    'git',
    ['-C', dir, 'status', '--porcelain', '--untracked-files=all', '--', ...(!rel && !standalone ? CODE_PATHS : [])],
    {
      encoding: 'utf8',
    },
  ).trim(),
});

export function freezeCode(repo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-stand-code-'));
  try {
    const actual = execFileSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    if (fs.realpathSync(actual) !== fs.realpathSync(repo))
      throw new Error('Runtime должен замораживаться от Git-корня проекта');
    const { standalone } = layoutOf(repo);
    const repositories = codeRepositories(repo, standalone);
    const states = repositories.map((r) => repositoryState(r, standalone));
    // Tracked-файлы берём по каждому репозиторию кода: `ls-files --recurse-submodules` по составному репозиторию
    // с pathspec не разворачивает подмодули и выдаёт их gitlink-записи (scripts, server, …), которые не файлы.
    const subPaths = new Set(repositories.map(({ path: rel }) => rel).filter(Boolean));
    const tracked = repositories.flatMap(({ path: rel, dir: root }) =>
      execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', ...(!rel && !standalone ? CODE_PATHS : [])], {
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean)
        .map((name) => (rel ? `${rel}/${name}` : name))
        .filter((name) => codePath(name, standalone) && !subPaths.has(name)),
    );
    // --recurse-submodules нельзя совмещать с --others: незакоммиченные файлы читаем отдельно в каждом репозитории.
    const untracked = repositories.flatMap(({ path: rel, dir: root }) =>
      execFileSync('git', ['-C', root, 'ls-files', '-z', '--others', '--exclude-standard'], { encoding: 'utf8' })
        .split('\0')
        .filter(Boolean)
        .map((name) => (rel ? `${rel}/${name}` : name))
        .filter((name) => codePath(name, standalone)),
    );
    // После удаления gitlink используем точный установленный выпуск Scripts.
    // В runtime он сохраняется в прежней раскладке scripts/ вместе с хешами,
    // а lock потребителя фиксирует все зависимости. Никаких ссылок на старый checkout.
    const sources = new Map([...tracked, ...untracked].map((name) => [name, path.join(repo, name)]));
    const installedScripts = path.join(repo, 'node_modules', '@tfc', 'scripts');
    const legacyWorkspace = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).workspaces?.includes(
      'scripts',
    );
    if (!standalone && !legacyWorkspace && !fs.existsSync(path.join(repo, 'scripts', 'package.json'))) {
      const pkg = JSON.parse(fs.readFileSync(path.join(installedScripts, 'package.json'), 'utf8'));
      const lock = JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8'));
      const pin = lock.packages?.['node_modules/@tfc/scripts'];
      if (pkg.name !== '@tfc/scripts' || !pin?.integrity || pin.version !== pkg.version || pin.link)
        throw new Error('Выпуск Scripts не закреплён в lock потребителя');
      // Шимы сайта scripts/ не являются исходниками пакета.
      for (const name of sources.keys()) if (name.startsWith('scripts/')) sources.delete(name);
      const walk = (dir, prefix = '') => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '.git') continue;
          const rel = prefix ? prefix + '/' + entry.name : entry.name;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file, rel);
          else if (entry.isFile()) sources.set('scripts/' + rel, file);
          else throw new Error(`Недопустимый файл установленного Scripts: ${rel}`);
        }
      };
      walk(installedScripts);
    }
    const manifest = {
      layout: standalone ? 'standalone' : 'composition',
      head: states[0].head,
      repositories: states,
      files: [],
    };
    for (const [name, from] of [...sources].sort(([a], [b]) => a.localeCompare(b))) {
      if (!fs.existsSync(from)) continue;
      if (!fs.lstatSync(from).isFile()) throw new Error(`Исходник не обычный файл: ${name}`);
      const to = path.join(dir, name);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      manifest.files.push({ path: name, sha256: hash(to) });
    }
    for (const entry of manifest.files)
      if (hash(sources.get(entry.path)) !== entry.sha256)
        throw new Error('Исходники менялись при подготовке runtime; повторите постановку');
    if (JSON.stringify(repositories.map((r) => repositoryState(r, standalone))) !== JSON.stringify(states))
      throw new Error('Состояние репозиториев менялось при подготовке runtime; повторите постановку');
    fs.writeFileSync(path.join(dir, 'stand-code.json'), JSON.stringify(manifest));
    return { dir, manifest };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
export function installCode(source, dest, repo) {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'stand-code.json')));
  const standalone = manifest.layout === 'standalone';
  for (const file of manifest.files) {
    if (
      file.path.startsWith('/') ||
      file.path.startsWith('\\') ||
      file.path.split('/').some((part) => !part || part === '.' || part === '..') ||
      (!standalone && !/^(scripts|packages|server)\/|^package(?:-lock)?\.json$/.test(file.path))
    )
      throw new Error('Недопустимый путь исходника');
    const from = path.join(source, file.path);
    if (!fs.lstatSync(from).isFile() || hash(from) !== file.sha256)
      throw new Error(`Изменились исходники: ${file.path}`);
    const to = path.join(dest, file.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  if (hash(path.join(dest, 'package-lock.json')) !== hash(path.join(repo, 'package-lock.json')))
    throw new Error('Зависимости runtime отличаются: сначала ship с npm ci на стенде');
  fs.writeFileSync(path.join(dest, 'stand-code.json'), JSON.stringify(manifest));
  const modules = path.join(dest, 'node_modules');
  fs.mkdirSync(path.join(modules, '@tfc'), { recursive: true });
  let dependencies = repo;
  // Ищем node_modules с установленными зависимостями: в ворктри бывает свой (ссылки @tfc/* на код ветки)
  while (!fs.existsSync(path.join(dependencies, 'node_modules', '@tfc', 'minecraft-stand'))) {
    const parent = path.dirname(dependencies);
    if (parent === dependencies) throw new Error('Не найдены установленные зависимости runtime');
    dependencies = parent;
  }
  for (const name of fs.readdirSync(path.join(dependencies, 'node_modules'))) {
    if (name === '@tfc' || name === '.bin') continue;
    fs.symlinkSync(path.join(dependencies, 'node_modules', name), path.join(modules, name));
  }
  for (const [name, folder] of Object.entries({
    scripts: 'scripts',
    'pack-server': 'server/pack-server',
  })) {
    const local = standalone && name === 'scripts' ? dest : path.join(dest, folder);
    const source = fs.existsSync(local)
      ? local
      : fs.realpathSync(path.join(dependencies, 'node_modules', '@tfc', name));
    fs.symlinkSync(source, path.join(modules, '@tfc', name));
  }
  // @tfc/cli — внешний пакет из архива релиза: в рантайм идёт установленный выпуск из node_modules
  fs.symlinkSync(fs.realpathSync(path.join(dependencies, 'node_modules/@tfc/cli')), path.join(modules, '@tfc', 'cli'));
  // @tfc/core — внешний пакет (dev #895): в рантайм стенда идёт установленный выпуск из node_modules
  fs.symlinkSync(
    fs.realpathSync(path.join(dependencies, 'node_modules/@tfc/core')),
    path.join(modules, '@tfc', 'core'),
  );
  fs.symlinkSync(
    fs.realpathSync(path.join(dependencies, 'node_modules/@tfc/minecraft-stand')),
    path.join(modules, '@tfc', 'minecraft-stand'),
  );
  return {
    head: manifest.head,
    sha256: hash(path.join(dest, 'stand-code.json')),
    source: 'worktree',
  };
}

/** Полный список байтов пользовательских JAR, overlay и входного мира. */
export function describeInputs(args) {
  const files = [];
  const walk = (file) => {
    const st = fs.lstatSync(file);
    if (st.isDirectory()) for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name));
    else if (st.isFile()) files.push({ path: file, size: st.size, sha256: hash(file) });
    else throw new Error(`Вход не обычный файл/каталог: ${file}`);
  };
  for (let i = 0; i < args.length; i++) {
    if (
      ['--mod', '--overlay'].includes(args[i]) ||
      (args[i] === '--world' &&
        args[i + 1] !== 'flat' &&
        args[i + 1] !== 'new' &&
        !String(args[i + 1]).startsWith('new:'))
    )
      walk(path.resolve(args[++i]));
  }
  return files;
}

export function verifyCode(dir, expected, repo = null) {
  if (repo && hash(path.join(dir, 'package-lock.json')) !== hash(path.join(repo, 'package-lock.json')))
    throw new Error('Зависимости стенда изменились после постановки; нужен новый прогон');
  const file = path.join(dir, 'stand-code.json');
  if (hash(file) !== expected.sha256) throw new Error('Изменён manifest runtime');
  const manifest = JSON.parse(fs.readFileSync(file));
  for (const entry of manifest.files) {
    if (hash(path.join(dir, entry.path)) !== entry.sha256) throw new Error(`Изменён runtime: ${entry.path}`);
  }
}
