#!/usr/bin/env node
/**
 * Смоук службы гигиены основного клона (`scripts/workspaces.mjs --repair-main`) на фикстурах:
 * старый снимок восстанавливается, чужая правка остаётся и останавливает службу, незакоммиченный файл
 * уходит в архив, подмодуль приводится к указателю HEAD, незавершённая операция Git и свежая правка
 * не трогаются. Только git во временном каталоге: без сети, трекера и живого воркера.
 *
 *   node scripts/workspaces-smoke.mjs
 *
 * Код возврата 1 — хотя бы одна проверка провалилась.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'workspaces.mjs');
const temp = [];

function git(cwd, argv) {
  return execFileSync('git', argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Пустой репозиторий main с двумя коммитами: docs/a.md (v1 → v2) и src/b.ts; origin/main = HEAD. */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-smoke-'));
  temp.push(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'smoke@example.invalid']);
  git(dir, ['config', 'user.name', 'smoke']);
  git(dir, ['config', 'protocol.file.allow', 'always']); // подмодуль из локального каталога в фикстуре
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/a.md'), 'версия 1\n');
  fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 1;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'первый']);
  const first = git(dir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(dir, 'docs/a.md'), 'версия 2\n');
  git(dir, ['commit', '-qam', 'второй']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-smoke-origin-'));
  temp.push(remote);
  git(remote, ['init', '-q', '--bare', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', remote]);
  git(dir, ['push', '-q', 'origin', 'main']);
  return { dir, first };
}

function service(dir, extra = []) {
  const archive = path.join(dir, '..', `${path.basename(dir)}-archive`);
  const args = [SCRIPT, '--repo', dir, '--repair-main', '--json', '--archive', archive, ...extra];
  try {
    return { code: 0, out: execFileSync(process.execPath, args, { encoding: 'utf8' }) };
  } catch (e) {
    return { code: e.status ?? -1, out: (e.stdout ?? '').toString(), err: (e.stderr ?? '').toString() };
  }
}

const status = (dir) => git(dir, ['status', '--porcelain']);
const verdict = (result, file) => {
  try {
    return JSON.parse(result.out).items.find((x) => x.path === file)?.verdict ?? null;
  } catch {
    return null;
  }
};

const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok, detail });

// 1. Старый снимок: содержимое из истории → восстановление из origin/main, клон чист.
{
  const { dir, first } = fixture();
  fs.writeFileSync(path.join(dir, 'docs/a.md'), git(dir, ['show', `${first}:docs/a.md`]) + '\n');
  git(dir, ['add', 'docs/a.md']);
  check('старый снимок виден как изменение', /^M /m.test(status(dir)));
  const r = service(dir, ['--apply', '--min-age-hours', '0']);
  check('старый снимок: код 0', r.code === 0, `код ${r.code} ${r.err ?? ''}`);
  check('старый снимок: вердикт restored', verdict(r, 'docs/a.md') === 'restored');
  check('старый снимок: клон чист', status(dir) === '', status(dir));
  check('старый снимок: содержимое вернулось', fs.readFileSync(path.join(dir, 'docs/a.md'), 'utf8') === 'версия 2\n');
}

// 2. Чужая правка: содержимого нет в истории → не трогаем, код 2.
{
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 42; // уникальная правка\n');
  const r = service(dir, ['--apply', '--min-age-hours', '0']);
  check('чужая правка: код 2', r.code === 2, `код ${r.code}`);
  check('чужая правка: вердикт kept', verdict(r, 'src/b.ts') === 'kept');
  check(
    'чужая правка: содержимое цело',
    fs.readFileSync(path.join(dir, 'src/b.ts'), 'utf8').includes('уникальная правка'),
  );
  check('чужая правка: изменение осталось в клоне', status(dir) !== '');
}

// 3. Незакоммиченный файл → перенос в архив, ничего не удалено.
{
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'черновик\n');
  const r = service(dir, ['--apply', '--min-age-hours', '0']);
  const archive = path.join(dir, '..', `${path.basename(dir)}-archive`);
  const stamped = fs.readdirSync(archive).map((x) => path.join(archive, x, 'main-clone', 'stray', 'notes.txt'));
  const moved = stamped.find((x) => fs.existsSync(x)) ?? stamped[0];
  check('незакоммиченный файл: код 0', r.code === 0, `код ${r.code}`);
  check('незакоммиченный файл: вердикт moved', verdict(r, 'notes.txt') === 'moved');
  check('незакоммиченный файл: клон чист', status(dir) === '', status(dir));
  check(
    'незакоммиченный файл: сохранён в архиве',
    fs.existsSync(moved) && fs.readFileSync(moved, 'utf8') === 'черновик\n',
  );
}

// 4. Подмодуль: checkout не по указателю HEAD → возвращаем к указателю.
{
  const { dir } = fixture();
  const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-smoke-sub-'));
  temp.push(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  git(sub, ['config', 'user.email', 'smoke@example.invalid']);
  git(sub, ['config', 'user.name', 'smoke']);
  fs.writeFileSync(path.join(sub, 'sub.txt'), 'первый\n');
  git(sub, ['add', '-A']);
  git(sub, ['commit', '-qm', 'первый']);
  const pinned = git(sub, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(sub, 'sub.txt'), 'второй\n');
  git(sub, ['commit', '-qam', 'второй']);
  const newer = git(sub, ['rev-parse', 'HEAD']);
  git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub']);
  git(path.join(dir, 'sub'), ['checkout', '-q', pinned]);
  git(dir, ['add', 'sub']);
  git(dir, ['commit', '-qm', 'подмодуль на первом коммите']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(dir, ['push', '-q', 'origin', 'main']);
  git(path.join(dir, 'sub'), ['checkout', '-q', newer]);
  check('подмодуль: изменение видно', /sub/.test(status(dir)));
  const r = service(dir, ['--apply', '--min-age-hours', '0']);
  check('подмодуль: код 0', r.code === 0, `код ${r.code} ${r.err ?? ''}`);
  check('подмодуль: вердикт updated', verdict(r, 'sub') === 'updated');
  check('подмодуль: checkout по указателю', git(path.join(dir, 'sub'), ['rev-parse', 'HEAD']) === pinned);
  check('подмодуль: клон чист', status(dir) === '', status(dir));
}

// 5. Свежая правка при --min-age-hours 1 → не трогаем, код 2.
{
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 7;\n');
  const r = service(dir, ['--apply']);
  check('свежая правка: код 2', r.code === 2, `код ${r.code}`);
  check('свежая правка: вердикт skip', verdict(r, 'src/b.ts') === 'skip');
  check(
    'свежая правка: файл не тронут',
    fs.readFileSync(path.join(dir, 'src/b.ts'), 'utf8') === 'export const b = 7;\n',
  );
}

// 6. Незавершённая операция Git и чужой index.lock → служба не работает с клоном, код 2.
{
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, '.git/index.lock'), '');
  const r = service(dir, ['--apply', '--min-age-hours', '0']);
  check('index.lock: код 2', r.code === 2, `код ${r.code}`);
  check('index.lock: причина названа', /index\.lock/.test(r.out));
  fs.rmSync(path.join(dir, '.git/index.lock'));
  fs.writeFileSync(path.join(dir, '.git/MERGE_HEAD'), `${git(dir, ['rev-parse', 'HEAD'])}\n`);
  const merge = service(dir, ['--apply', '--min-age-hours', '0']);
  check('незавершённый merge: код 2', merge.code === 2, `код ${merge.code}`);
  check('незавершённый merge: причина названа', /MERGE_HEAD/.test(merge.out));
}

// 7. Чистый клон → ничего не делает, код 0.
{
  const { dir } = fixture();
  const r = service(dir, ['--apply', '--min-age-hours', '0']);
  check('чистый клон: код 0', r.code === 0, `код ${r.code}`);
  check('чистый клон: изменений нет', JSON.parse(r.out).items.length === 0);
}

// 8. Устаревший origin/main: fetch замечает отставание, dry-run не меняет HEAD, apply делает только FF.
{
  const { dir, first } = fixture();
  const target = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['reset', '--hard', first]);
  git(dir, ['update-ref', 'refs/remotes/origin/main', first]);
  const preview = service(dir);
  check('отставание: dry-run код 2', preview.code === 2);
  check('отставание: dry-run не готов', JSON.parse(preview.out).ready === false);
  check('отставание: fetch обновил ref', git(dir, ['rev-parse', 'origin/main']) === target);
  check('отставание: dry-run сохранил HEAD', git(dir, ['rev-parse', 'HEAD']) === first);
  const applied = service(dir, ['--apply']);
  check('отставание: apply код 0', applied.code === 0, applied.out);
  check('отставание: main обновлён', git(dir, ['rev-parse', 'HEAD']) === target);
  check('отставание: клон готов', JSON.parse(applied.out).ready === true);
  check('отставание: файлы обновлены', fs.readFileSync(path.join(dir, 'docs/a.md'), 'utf8') === 'версия 2\n');
}

// 9. Локальные коммиты и divergence не переписываются даже с --apply; текст не обещает готовность.
for (const diverged of [false, true]) {
  const { dir, first } = fixture();
  if (diverged) git(dir, ['reset', '--hard', first]);
  fs.writeFileSync(path.join(dir, 'local.txt'), 'локальная работа\n');
  git(dir, ['add', 'local.txt']);
  git(dir, ['commit', '-qm', 'только локально']);
  const before = git(dir, ['rev-parse', 'HEAD']);
  const r = service(dir, ['--apply']);
  const parsed = JSON.parse(r.out);
  const name = diverged ? 'divergence' : 'локальные коммиты';
  check(`${name}: код 2`, r.code === 2, r.out);
  check(`${name}: состояние`, parsed.main.state === (diverged ? 'diverged' : 'ahead'));
  check(`${name}: не готов`, parsed.ready === false);
  check(`${name}: HEAD сохранён`, git(dir, ['rev-parse', 'HEAD']) === before);
  const human = spawnSync(process.execPath, [SCRIPT, '--repo', dir, '--repair-main'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  check(`${name}: нет ложной готовности`, human.status === 2 && !human.stdout.includes('очередь может работать'));
}

// 10. Удалённый main недоступен: устаревшие refs не позволяют вернуть успех.
{
  const { dir } = fixture();
  git(dir, ['remote', 'set-url', 'origin', path.join(dir, 'несуществующий-origin')]);
  const r = service(dir, ['--apply']);
  check('ошибка fetch: код 2', r.code === 2);
  check('ошибка fetch: не готов', JSON.parse(r.out).ready === false);
  check('ошибка fetch: причина видна', r.out.includes('origin не обновлён'));
}

// 11. Коммит только в reflog замечается, сохраняется; коммит активного detached worktree не теряется.
{
  const { dir } = fixture();
  const base = git(dir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(dir, 'orphan.txt'), 'работа без ветки\n');
  git(dir, ['add', 'orphan.txt']);
  git(dir, ['commit', '-qm', 'сохранить']);
  const orphan = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['reset', '--hard', base]);
  const r = service(dir, ['--apply']);
  check('коммит без refs: найден', JSON.parse(r.out).main.unreferenced.commits.includes(orphan));
  check('коммит без refs: объект цел', git(dir, ['cat-file', '-t', orphan]) === 'commit');
  git(dir, ['branch', 'recovery/saved', orphan]);
  const saved = service(dir);
  check('коммит с recovery-веткой: защищён', JSON.parse(saved.out).main.unreferenced.count === 0);
  const detached = path.join(dir, '..', `${path.basename(dir)}-detached`);
  temp.push(detached);
  git(dir, ['worktree', 'add', '--detach', detached, orphan]);
  git(dir, ['branch', '-D', 'recovery/saved']);
  const active = service(dir);
  check('detached worktree: коммит защищён', JSON.parse(active.out).main.unreferenced.count === 0);
  const tasks = path.join(dir, '..', `${path.basename(dir)}-tasks.json`);
  fs.writeFileSync(tasks, '[]');
  const audit = spawnSync(process.execPath, [SCRIPT, '--repo', dir, '--tasks', tasks, '--json'], { encoding: 'utf8' });
  check('аудит: история main присутствует', audit.status === 0 && JSON.parse(audit.stdout).main.state === 'synced');
  fs.rmSync(tasks);
}

// 12. Preview безопасного остатка не возвращает готовность; чужая правка не разрешает FF.
{
  const { dir, first } = fixture();
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'черновик\n');
  const preview = service(dir, ['--min-age-hours', '0']);
  check('preview остатка: код 2 и не готов', preview.code === 2 && !JSON.parse(preview.out).ready);
  check('preview остатка: файл цел', fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8') === 'черновик\n');
  fs.rmSync(path.join(dir, 'notes.txt'));
  git(dir, ['reset', '--hard', first]);
  fs.writeFileSync(path.join(dir, 'src/b.ts'), 'уникальная правка\n');
  const dirty = service(dir, ['--apply', '--min-age-hours', '0']);
  check('грязное отставание: код 2', dirty.code === 2 && !JSON.parse(dirty.out).ready);
  check('грязное отставание: HEAD сохранён', git(dir, ['rev-parse', 'HEAD']) === first);
  check(
    'грязное отставание: правка цела',
    fs.readFileSync(path.join(dir, 'src/b.ts'), 'utf8') === 'уникальная правка\n',
  );
}

// 13. Удалённая ветка main исчезла: оставшийся tracking ref не даёт ложный успех.
{
  const { dir } = fixture();
  const remote = git(dir, ['remote', 'get-url', 'origin']);
  git(remote, ['update-ref', '-d', 'refs/heads/main']);
  const missing = service(dir, ['--apply']);
  check('нет origin/main: код 2', missing.code === 2 && !JSON.parse(missing.out).ready);
  check('нет origin/main: причина названа', missing.out.includes('нет origin/main'));
}

for (const dir of temp) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(`${dir}-archive`, { recursive: true, force: true });
}

const failed = checks.filter((x) => !x.ok);
for (const x of checks) console.log(`${x.ok ? 'ok  ' : 'FAIL'} ${x.name}${x.detail && !x.ok ? ` — ${x.detail}` : ''}`);
console.log(`\nСмоук службы гигиены: ${checks.length - failed.length}/${checks.length} пройдено.`);
if (failed.length) process.exitCode = 1;
