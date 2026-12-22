/**
 * Состояние checkout очереди и его безопасное обновление: никакого reset, локальные коммиты не теряются (dev #429).
 *
 *   node scripts/stand-runtime.mjs                 — статус (fast-forward с origin/main, ветка, изменения, index.lock)
 *   node scripts/stand-runtime.mjs --update        — одна команда обновления свободного runtime:
 *     проверяет, что не идёт задание или проверка печати и в checkout нет изменений/index.lock; останавливает
 *     свободного исполнителя, берёт flock очереди (cron не поднимет его посреди обновления), делает fast-forward,
 *     а дивергентный HEAD сохраняет в ветке archive/stand-before-update-<время> и возвращает main на origin/main;
 *     переустанавливает зависимости при смене package-lock.json; ждёт нового worker.head. --no-wait — не ждать.
 *   node scripts/stand-runtime.mjs --recover       — убрать старый пустой index.lock и догнать origin/main
 *   node scripts/stand-runtime.mjs --update-locked <repo> <queue> — внутреннее: та же работа под уже взятым flock.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const SELF = fileURLToPath(import.meta.url);

function git(repo, args, { timeout = 15_000 } = {}) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // Зомби (сигнал доставлен, родитель ещё не забрал) работой не считаем — иначе SIGKILL уже не поможет.
    return !execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8', timeout: 5000 })
      .trim()
      .startsWith('Z');
  } catch {
    return true;
  }
}

/** Аргументы ветки-архива: время до секунды, без двоеточий (как в docs/state/infra.md). */
const stamp = () =>
  new Date()
    .toISOString()
    .slice(0, 19)
    .replace(/[-:T]/g, '')
    .replace(/^(\d{8})(\d{6})$/, '$1-$2');

function refExists(repo, ref) {
  try {
    execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', ref], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export function runtimeStatus(repo, { refresh = false } = {}) {
  try {
    if (refresh) git(repo, ['fetch', '-q', 'origin', 'main']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    const upstream = git(repo, ['rev-parse', 'origin/main']);
    const branch = git(repo, ['branch', '--show-current']);
    const dirty = Boolean(git(repo, ['status', '--porcelain', '--untracked-files=normal']));
    const [ahead, behind] = git(repo, ['rev-list', '--left-right', '--count', 'HEAD...origin/main'])
      .split(/\s+/)
      .map(Number);
    const indexLock = indexLockStatus(repo);
    return {
      indexLock,
      ok: !indexLock && head === upstream && branch === 'main' && !dirty,
      head,
      upstream,
      branch,
      dirty,
      ahead,
      behind,
      checkedAt: new Date().toISOString(),
    };
  } catch (e) {
    return {
      ok: false,
      indexLock: indexLockStatus(repo),
      error: `Не удалось проверить runtime очереди: ${e.message}`,
      checkedAt: new Date().toISOString(),
    };
  }
}

export function requireCurrentRuntime(status) {
  if (status.standalone && !status.ok)
    throw new Error(
      `Самостоятельный выпуск недоступен: ${status.error}. Проверьте установленный worker и закреплённый профиль TFC_STAND_PROFILE.`,
    );
  if (!status.ok)
    throw new Error(
      `Runtime очереди не актуален: ${JSON.stringify(status)}. Обновление одной командой: MCP stand_runtime update=true или node scripts/stand-runtime.mjs --update (docs/state/infra.md, «Восстановление checkout очереди»).`,
    );
  return status;
}

/** Отсутствие владельца не доказывает безопасность: возраст, git-процессы и flock проверяются отдельно. */
export function indexLockStatus(repo) {
  try {
    const file = execFileSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock'], {
      encoding: 'utf8',
    }).trim();
    if (!fs.existsSync(file)) return null;
    const st = fs.lstatSync(file);
    // comm не содержит аргументов с ключами и работает на Linux и macOS.
    const gitProcesses = execFileSync('ps', ['-eo', 'pid=,comm='], { encoding: 'utf8', timeout: 5000 })
      .split('\n')
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        return match && path.basename(match[2]) === 'git' ? [{ pid: Number(match[1]), command: match[2] }] : [];
      });
    return {
      file,
      ageSeconds: Math.floor((Date.now() - st.mtimeMs) / 1000),
      uid: st.uid,
      size: st.size,
      regular: st.isFile(),
      gitProcesses,
      recovery:
        'Остановите свободного исполнителя; вызовите node scripts/stand-runtime.mjs --recover (сам берёт flock очереди). Файл будет сохранён, локальные изменения и коммиты не сбрасываются.',
    };
  } catch (e) {
    return { error: e.message };
  }
}

/** Вызывается только под flock очереди; подозрительную или занятую блокировку не трогаем. */
export function recoverIndexLock(repo, queue) {
  if (process.env.TFC_QUEUE_SCRIPTS_DIR) throw new Error('Для установленного Scripts Git recovery не применяется');
  const status = runtimeStatus(repo, { refresh: true });
  const lock = status.indexLock;
  if (!lock || lock.error || !lock.regular || lock.size !== 0 || lock.ageSeconds < 3600 || lock.gitProcesses.length)
    throw new Error(`Блокировка не признана старой и свободной: ${JSON.stringify(lock)}`);
  if (status.dirty || status.branch !== 'main' || status.ahead !== 0 || !Number.isInteger(status.behind))
    throw new Error('Восстановление запрещено: checkout dirty, diverged или неизвестен');
  const current = JSON.parse(fs.readFileSync(path.join(queue, 'current.json'), 'utf8'));
  if (current) throw new Error('Очередь занята');
  try {
    const worker = JSON.parse(fs.readFileSync(path.join(queue, 'worker.json'), 'utf8'));
    let alive = false;
    try {
      process.kill(worker.pid, 0);
      alive = true;
    } catch {
      /* Уже вышел. */
    }
    if (alive) throw new Error('Исполнитель ещё работает');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const backup = path.join(queue, `stale-index-lock-${Date.now()}`);
  fs.renameSync(lock.file, backup);
  execFileSync('git', ['-C', repo, 'merge', '--ff-only', 'origin/main'], { encoding: 'utf8' });
  return { backup, runtime: requireCurrentRuntime(runtimeStatus(repo)) };
}

// ---------------------------------------------------------------- обновление свободного runtime (dev #429)

/** Командная строка процесса: /proc (Linux) или ps; пустая — процесс не виден. */
function cmdlineOf(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
  } catch {
    try {
      return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }).trim();
    } catch {
      return '';
    }
  }
}

/** Живой исполнитель из worker.json. Чужой pid за очередь не принимаем: остановка — только своего процесса. */
export function queueWorker(queue) {
  const worker = readJson(path.join(queue, 'worker.json'));
  if (!worker?.pid || !alive(worker.pid)) return null;
  const cmd = cmdlineOf(worker.pid);
  if (!cmd.includes('stand-queue.mjs') || !cmd.includes('serve'))
    throw new Error(
      `pid ${worker.pid} из worker.json — не исполнитель очереди (${cmd || 'командная строка не видна'}); ничего не трогаю`,
    );
  return { ...worker, cmd };
}

function queueJobs(queue) {
  const dir = path.join(queue, 'jobs');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => ID_RE.test(n))
    .map((n) => readJson(path.join(dir, n, 'job.json')))
    .filter(Boolean);
}

/**
 * Что мешает обновлению: активное задание/проверка печати или непонятное состояние очереди.
 * Маркер current.json без живого исполнителя и без задания running — остаток прошлого падения, его не считаем работой.
 */
function activeBlocker(queue, worker) {
  const current = readJson(path.join(queue, 'current.json'));
  const running = queueJobs(queue).filter((j) => j.state === 'running');
  if (worker && current) {
    const what = current.kind === 'print' ? 'фоновая проверка печати схем' : `задание ${current.id}`;
    return `Очередь занята: идёт ${what} с ${current.since ?? '?'} — дождитесь окончания`;
  }
  if (running.length) return `Очередь занята: задание ${running.map((j) => j.id).join(', ')} ещё выполняется`;
  if (current && current.kind !== 'job') return `Очередь занята: ${current.kind} с ${current.since ?? '?'}`;
  return null;
}

/** Остановить свободного исполнителя: SIGTERM, дождаться выхода; чужой процесс не трогаем. */
function stopIdleWorker(queue, timeoutSec = 15) {
  const worker = queueWorker(queue);
  if (!worker) return null;
  process.kill(worker.pid, 'SIGTERM');
  const t0 = Date.now();
  while (alive(worker.pid) && Date.now() - t0 < timeoutSec * 1000) sleepMs(200);
  if (!alive(worker.pid)) return worker;
  process.kill(worker.pid, 'SIGKILL');
  const t1 = Date.now();
  while (alive(worker.pid) && Date.now() - t1 < 5000) sleepMs(200);
  if (alive(worker.pid)) throw new Error(`исполнитель ${worker.pid} не вышел за ${timeoutSec + 5} с`);
  return worker;
}

/** Под flock очереди (тот же файл, что у cron): занято — { busy: true }, не бросаем. */
function withQueueLock(repo, queue) {
  fs.mkdirSync(queue, { recursive: true });
  try {
    const out = execFileSync(
      'flock',
      ['-n', path.join(queue, 'lock'), process.execPath, SELF, '--update-locked', repo, queue],
      { encoding: 'utf8', timeout: 15 * 60_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(out.trim().split('\n').at(-1));
  } catch (e) {
    // flock -n при занятой блокировке молчит и возвращает 1; ошибка самой команды — это непустой stderr.
    if (e.status === 1 && !String(e.stderr ?? '').trim()) return { busy: true };
    throw new Error((e.stderr ?? e.message ?? '').trim() || 'flock не сработал');
  }
}

/**
 * Обновление под уже взятым flock: checkout только догоняется, дивергентный HEAD сохраняется в ветке-архиве.
 * Ни одного reset --hard и ни одного удаления локальной работы.
 */
export function updateRuntimeLocked(repo, queue) {
  if (process.env.TFC_QUEUE_SCRIPTS_DIR) throw new Error('Для установленного Scripts Git update запрещён');
  const status = runtimeStatus(repo, { refresh: true });
  if (status.error) throw new Error(`Не удалось проверить checkout: ${status.error}`);
  if (status.indexLock)
    throw new Error(
      `В checkout лежит index.lock (${status.indexLock.file}) — сперва: node scripts/stand-runtime.mjs --recover`,
    );
  if (status.branch !== 'main') throw new Error(`Checkout на ветке «${status.branch || '—'}», нужна main`);
  if (status.dirty)
    throw new Error('В checkout есть незакоммиченные изменения — обновление отменено, ничего не тронуто');
  const running = queueJobs(queue).filter((j) => j.state === 'running');
  if (running.length) throw new Error(`Очередь занята: задание ${running.map((j) => j.id).join(', ')} ещё выполняется`);
  const current = readJson(path.join(queue, 'current.json'));
  if (current && current.kind !== 'job')
    throw new Error(
      `Очередь занята: ${current.kind === 'print' ? 'проверка печати схем' : current.kind} с ${current.since ?? '?'}`,
    );

  const from = status.head;
  if (status.ahead === 0 && status.behind === 0)
    return {
      ok: true,
      action: 'current',
      from,
      to: status.head,
      upstream: status.upstream,
      archive: null,
      npmCi: false,
      at: new Date().toISOString(),
    };

  let archive = null;
  if (status.ahead > 0) {
    // Дивергентный HEAD не теряем: ветка-архив, main — на origin/main (docs/state/infra.md).
    archive = `archive/stand-before-update-${stamp()}`;
    if (refExists(repo, `refs/heads/${archive}`)) throw new Error(`Ветка ${archive} уже существует — повторите`);
    git(repo, ['switch', '-q', '-c', archive]);
    git(repo, ['branch', '-f', 'main', 'origin/main']);
    git(repo, ['switch', '-q', 'main']);
  } else {
    git(repo, ['merge', '--ff-only', '-q', 'origin/main']);
  }
  const to = git(repo, ['rev-parse', 'HEAD']);
  const npmCi = git(repo, ['diff', '--name-only', from, to, '--', 'package-lock.json']) !== '';
  if (npmCi) {
    try {
      execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 10 * 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      throw new Error(
        `Зависимости не установились (npm ci): ${(e.stderr ?? e.message ?? '').trim().slice(-800)}. Checkout уже на ${to.slice(0, 8)}; исправьте и запустите обновление снова`,
      );
    }
  }
  const after = runtimeStatus(repo, { refresh: false });
  if (!after.ok) throw new Error(`После обновления checkout не актуален: ${JSON.stringify(after)}`);
  return {
    ok: true,
    action: status.ahead > 0 ? 'archived' : 'fast-forward',
    from,
    to,
    upstream: status.upstream,
    archive,
    npmCi,
    at: new Date().toISOString(),
  };
}

/** Ждать, пока cron поднимет исполнителя на новом коде: worker.json с живым pid и head = origin/main. */
function waitWorker(queue, upstream, sinceIso, waitSec) {
  const t0 = Date.now();
  for (;;) {
    let worker = null;
    try {
      worker = queueWorker(queue);
    } catch {
      worker = null;
    }
    if (
      worker &&
      worker.head === (process.env.TFC_STAND_PROFILE ? 'standalone' : upstream) &&
      (!worker.startedAt || worker.startedAt >= sinceIso)
    )
      return { pid: worker.pid, head: worker.head, startedAt: worker.startedAt };
    if (Date.now() - t0 >= waitSec * 1000) return null;
    sleepMs(2000);
  }
}

/**
 * Одна безопасная команда обновления свободного runtime. Шаги: не идёт ли работа → остановить свободного исполнителя →
 * взять flock (cron не поднимет его посреди обновления) → догнать origin/main с сохранением дивергентного HEAD →
 * дождаться нового worker.head. Если cron успел поднять исполнителя раньше нас — повторяем круг.
 */
export function updateRuntime(repo, queue, { waitSec = 180, attempts = 4, stopTimeoutSec = 15 } = {}) {
  if (process.env.TFC_QUEUE_SCRIPTS_DIR)
    throw new Error('Установленный Scripts обновляет только владелец, закреплённым релизом');
  fs.mkdirSync(queue, { recursive: true });
  const startedAt = new Date().toISOString();
  if (
    process.env.TFC_STAND_PROFILE &&
    queueJobs(queue).some((job) => job.state === 'queued' && !job.runtime?.standalone)
  )
    throw new Error('В очереди есть прежние задания: дождитесь их перед включением самостоятельного профиля');
  // Сначала — только чтение: актуальный или заведомо необновляемый checkout не должен трогать исполнителя.
  const pre = runtimeStatus(repo, { refresh: true });
  const blocker =
    pre.error ??
    (pre.indexLock
      ? `В checkout лежит index.lock (${pre.indexLock.file}) — сперва: node scripts/stand-runtime.mjs --recover`
      : pre.branch !== 'main'
        ? `Checkout на ветке «${pre.branch || '—'}», нужна main`
        : pre.dirty
          ? 'В checkout есть незакоммиченные изменения — обновление отменено, исполнитель не тронут'
          : null);
  if (blocker) throw new Error(`${blocker}. Обновление runtime не начато`);
  if (pre.ahead === 0 && pre.behind === 0) {
    let worker = null;
    try {
      worker = queueWorker(queue);
    } catch {
      worker = null;
    }
    if (!process.env.TFC_STAND_PROFILE || !worker || worker.head === 'standalone')
      return {
        ok: true,
        action: 'current',
        from: pre.head,
        to: pre.head,
        upstream: pre.upstream,
        archive: null,
        npmCi: false,
        at: startedAt,
        stopWorkerPid: null,
        worker: worker && { pid: worker.pid, head: worker.head, startedAt: worker.startedAt },
        waitedSec: 0,
      };
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const worker = queueWorker(queue);
    const blocker = activeBlocker(queue, worker);
    if (blocker) throw new Error(`${blocker}. Обновление runtime не начато`);
    const stopped = stopIdleWorker(queue, stopTimeoutSec);
    // Пока останавливали, исполнитель мог взять задание из очереди: тогда checkout не трогаем.
    const started = activeBlocker(queue, null);
    if (started) throw new Error(`${started}. Обновление runtime не начато; исполнитель поднимется по cron`);
    const res = withQueueLock(repo, queue);
    if (!res.busy) {
      const workerNow = waitSec > 0 ? waitWorker(queue, res.upstream, startedAt, waitSec) : null;
      return { ...res, stopWorkerPid: stopped?.pid ?? null, worker: workerNow, waitedSec: waitSec };
    }
    lastErr = 'блокировку очереди перехватил новый исполнитель';
    sleepMs(1000);
  }
  throw new Error(
    `Не удалось взять блокировку очереди: ${lastErr ?? 'cron снова поднимает исполнителя'}; остановите его вручную и повторите`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  if (SELF.includes('/node_modules/@tfc/scripts/'))
    throw new Error('Для установленного Scripts используйте stand-queue runtime; Git update/recovery запрещён');
  const repo = process.cwd();
  const queue = process.env.TFC_STAND_QUEUE ?? path.join(process.env.HOME, 'tfc-stand/queue');
  try {
    if (argv[0] === '--recover') {
      execFileSync(
        'flock',
        ['-n', path.join(queue, 'lock'), process.execPath, fileURLToPath(import.meta.url), '--recover-locked'],
        { stdio: 'inherit' },
      );
    } else if (argv[0] === '--recover-locked') {
      console.log(JSON.stringify(recoverIndexLock(repo, queue)));
    } else if (argv[0] === '--update') {
      console.log(JSON.stringify(updateRuntime(repo, queue, { waitSec: argv.includes('--no-wait') ? 0 : 180 })));
    } else if (argv[0] === '--update-locked') {
      console.log(JSON.stringify(updateRuntimeLocked(argv[1] ?? repo, argv[2] ?? queue)));
    } else console.log(JSON.stringify(runtimeStatus(repo, { refresh: true })));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
