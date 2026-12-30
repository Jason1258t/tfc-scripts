/**
 * Режим моста (dev #704): отправитель без прав на каталоги worker и без SSH к владельцу очереди (автономный воркер
 * ocworker) сам делает то, что исполнитель очереди на home-server делает по SSH (scripts/stand-queue.mjs): закрепляет
 * снимок сборки, переводит флаги стенда в декларацию, замораживает входы у себя и ставит задание через мост
 * отправителя. Ждёт, читает журнал и снимает задание тоже через мост; результаты приводит к прежнему виду (summary.txt,
 * latest.log, rcon.txt, кадры, world/) в ~/.cache/tfc-plans/stand-queue/<id>.
 *
 * Включается сам, когда TFC_STAND_TARGET — мост (kind: bridge): stand_submit, pack_client, addon_stand и stand_wait
 * меняют транспорт, не ответы. Профиль владельца очереди — копия его standalone-profile.json рядом с target-файлом
 * моста (stand-bridge-profile.json): отправителю из неё нужны environment и networkIsolation, остальное он подставляет
 * своё.
 *
 *   ~/.cache/tfc-plans/stand-queue/
 *     jobs/<id>/job.json        — задание в прежнем формате очереди; standaloneId — id задания в worker
 *     jobs/<id>/submission.json — намерение до отправки, при потере ответа только сверка через GET /jobs
 *     jobs/<id>/events.jsonl    — ход: этапы worker
 *     jobs/<id>/standalone/     — declaration.json, prepared.json, submitted.json (как у исполнителя очереди)
 *     packs/<sha256 manifest>/  — закреплённый снимок сборки
 *     store/                    — свои байты входов; мост забирает недостающее и сам кладёт в CAS worker
 *     <id>/                     — результаты в прежнем виде
 *
 * С зависимостями (after, --world-job) задание уходит в worker не при постановке, а при первом ожидании — после
 * приёмки зависимостей: у SDK нет зависимостей между заданиями, а мир прошлого шага нужен до заморозки.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { requestTarget, submitTarget, waitTarget } from '@tfc/minecraft-stand/transport';
import { ArtifactStore } from '@tfc/minecraft-stand/store';
import { installedIdentity } from '@tfc/minecraft-stand/identity';
import { digest } from '@tfc/minecraft-stand/passport';
import { PACK_CACHE } from './pack-cache.mjs';
import { fetchPack } from './pack-fetch.mjs';
import { selectSnapshot, verifySnapshot } from './stand-snapshot.mjs';
import { describeInputs } from './stand-code.mjs';
import { finishStandalone, prepareStandalone } from './stand-execute.mjs';
import { preventSubmission, hasSubmission, submitOnce, unknownSubmission } from './stand-submit-receipt.mjs';
import { bridgeConnection, throughBridge } from './stand-declaration.mjs';
import { effectiveResultOptions, resultOptions, RESULT_MODES } from './stand-result-cache.mjs';
import { fetchBridgeResult } from './stand-result-transport.mjs';

/** Пакет SDK этого checkout: его identity — метка runner в декларации, и тот же выпуск должен стоять на worker. */
const SDK_ROOT = path.dirname(fileURLToPath(import.meta.resolve('@tfc/minecraft-stand/identity')));

/**
 * Корень очереди отправителя (TFC_STAND_RESULTS, по умолчанию ~/.cache/tfc-plans/stand-queue): результаты <id>/,
 * записи jobs/, снимки packs/, входы store/.
 */
const root = () =>
  path.resolve(process.env.TFC_STAND_RESULTS ?? path.join(os.homedir(), '.cache', 'tfc-plans', 'stand-queue'));
const currentFile = () => path.join(root(), 'current.json');
const FINAL = new Set(['done', 'error', 'cancelled']);
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const SUMMARY_MAX = 14_000;
const SUMMARY_HEAD = 4_000;
const PROFILE = 'stand-bridge-profile.json';
/** Постановку и забор результатов выполняет один процесс; блокировка старше — брошенная */
const CLAIM_MS = 30 * 60_000;
const VERDICTS = { passed: 'пройдена', failed: 'провалена', cancelled: 'отменена', unknown: 'неизвестна' };
const STAGES = {
  validate: 'проверка декларации',
  prepare: 'подготовка',
  execute: 'исполнение',
  check: 'проверка',
  archive: 'архивация',
  'step-finished': 'шаг завершён',
  cleanup: 'уборка',
  finished: 'конец прогона',
};

const jobDir = (id) => path.join(root(), 'jobs', id);
const resultsDir = (id) => path.join(root(), id);
const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const worldJobs = (args) => args.flatMap((a, i) => (a === '--world-job' ? [args[i + 1]] : []));
const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
};
const readJob = (id) => (ID_RE.test(id) ? readJson(path.join(jobDir(id), 'job.json')) : null);
function updateJob(id, patch) {
  const job = { ...readJob(id), ...patch };
  writeJson(path.join(jobDir(id), 'job.json'), job);
  return job;
}
/** Оконеченное задание: место в очереди ему больше не нужно */
const finish = (id, patch) => updateJob(id, { ...patch, position: null, endedAt: now() });
function allJobs() {
  const jobs = path.join(root(), 'jobs');
  if (!fs.existsSync(jobs)) return [];
  return fs
    .readdirSync(jobs)
    .filter((name) => ID_RE.test(name))
    .map((name) => readJson(path.join(jobs, name, 'job.json')))
    .filter(Boolean)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

// ---------------------------------------------------------------- ход задания

const eventText = (e) =>
  `${STAGES[e.stage] ?? e.stage}${e.step ? ` (${e.step})` : ''}${
    e.verdict ? `: приёмка ${VERDICTS[e.verdict] ?? e.verdict}` : ''
  }`;

function event(id, text) {
  const seq = (readJob(id)?.seq ?? 0) + 1;
  fs.appendFileSync(path.join(jobDir(id), 'events.jsonl'), JSON.stringify({ seq, t: now(), text }) + '\n');
  updateJob(id, { seq, stage: text.slice(0, 200) });
}

function events(id, since) {
  return readText(path.join(jobDir(id), 'events.jsonl'))
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.seq > since);
}

/** События worker, которых ещё не было в ходе задания, — в events.jsonl */
function recordEvents(id, list = []) {
  const job = readJob(id);
  const seen = job.sdkSeq ?? 0;
  const fresh = list.filter((e) => (e.seq ?? 0) > seen);
  if (!fresh.length) return job;
  let seq = job.seq ?? 0;
  const lines = fresh.map((e) => JSON.stringify({ seq: ++seq, t: e.time ?? now(), text: eventText(e) }));
  fs.appendFileSync(path.join(jobDir(id), 'events.jsonl'), lines.join('\n') + '\n');
  return updateJob(id, {
    seq,
    sdkSeq: Math.max(seen, ...fresh.map((e) => Number(e.seq) || 0)),
    stage: eventText(fresh.at(-1)).slice(0, 200),
  });
}

/** Этап выполняет один процесс: mkdir атомарен. Брошенная блокировка старше CLAIM_MS снимается. */
async function claim(id, stage) {
  const dir = path.join(jobDir(id), `claim-${stage}`);
  for (;;) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'at'), String(Date.now()));
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const at = Number(readText(path.join(dir, 'at')));
    if (!(at > 0 && Date.now() - at > CLAIM_MS)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const unclaim = (id, stage) => fs.rmSync(path.join(jobDir(id), `claim-${stage}`), { recursive: true, force: true });

// ---------------------------------------------------------------- профиль и состояние worker

/**
 * Профиль отправителя: environment и networkIsolation — из копии профиля владельца очереди, остальное своё — пакет SDK
 * этого checkout (метка runner), свой магазин входов, свой каталог заданий и target-файл моста.
 */
export async function senderProfile(connection = null) {
  connection ??= await bridgeConnection();
  const file = path.join(path.dirname(connection.file), PROFILE);
  const owner = await fsp.readFile(file, 'utf8').then(
    (text) => JSON.parse(text),
    () => null,
  );
  for (const name of ['java', 'minecraft', 'loader']) {
    const part = owner?.environment?.[name];
    if (typeof part?.version !== 'string' || !part.version || !/^[a-f0-9]{64}$/.test(part.distribution?.sha256 ?? ''))
      throw new Error(
        `Отправителю под мостом нужен профиль стенда: в ${file} нет дистрибутива ${name} — положите туда копию профиля владельца очереди (docs/stand-operations.md#sender-configuration)`,
      );
  }
  return {
    ...owner,
    runnerRoot: SDK_ROOT,
    identity: await installedIdentity(SDK_ROOT),
    storeRoot: path.join(root(), 'store'),
    outputRoot: path.join(root(), 'jobs'),
    target: connection,
  };
}

/** Состояние worker через мост и совпадение его выпуска с пакетом SDK отправителя; отказы — текстом в error. */
export async function workerState(connection = null) {
  connection ??= await bridgeConnection();
  const state = { bridge: true, ok: false, identity: null, sdk: null, error: null };
  const errors = [];
  try {
    const health = await throughBridge(connection, () => requestTarget(connection, { path: '/health' }));
    state.identity = health.identity ?? null;
    if (!health.ready || health.stopping) errors.push(health.error ?? 'worker не готов');
  } catch (error) {
    errors.push(error.message);
  }
  try {
    const sdk = (await senderProfile(connection)).identity;
    state.sdk = sdk;
    if (sdk.sha256 !== state.identity?.sha256 || sdk.version !== state.identity?.version)
      errors.push(
        `пакет SDK отправителя (${sdk.version} ${sdk.sha256.slice(0, 8)}) не совпадает с выпуском worker (${
          state.identity?.version ?? '—'
        } ${state.identity?.sha256.slice(0, 8) ?? '—'}): обновите зависимости checkout (npm ci)`,
      );
  } catch (error) {
    errors.push(error.message);
  }
  state.ok = !errors.length;
  state.error = errors.join('; ') || null;
  return state;
}

// ---------------------------------------------------------------- постановка

/** Кеш только для этого manifest; переиспользуем его лишь после полной проверки байтов — как исполнитель очереди. */
async function ensurePack(snapshot) {
  const packs = path.join(root(), 'packs');
  const dir = path.join(packs, snapshot.sha256);
  if (verifySnapshot(dir, snapshot)) return dir;
  fs.mkdirSync(packs, { recursive: true });
  const staging = fs.mkdtempSync(path.join(packs, '.fetch-'));
  try {
    await fetchPack({
      into: staging,
      snapshot: snapshot.id,
      manifest: snapshot.manifest,
      seedRoot: PACK_CACHE,
      copySeeds: true,
      onLog: () => {},
    });
    if (!verifySnapshot(staging, snapshot)) throw new Error('Байты сборки не совпали с закреплённым manifest');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    return dir;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** --world-job <id> → --world <мир того задания из его результатов> */
function resolveWorld(args) {
  const out = [];
  for (let i = 0; i < args.length; i++)
    if (args[i] === '--world-job') out.push('--world', path.join(resultsDir(args[++i]), 'world'));
    else out.push(args[i]);
  return out;
}

/** Что занимает стенд сейчас: своё задание или чужое (владелец очереди, другой отправитель) */
async function markCurrent(connection, list = null) {
  list ??= await throughBridge(connection, () => requestTarget(connection, { path: '/jobs' }));
  const own = list.current ? allJobs().find((j) => j.standaloneId === list.current) : null;
  writeJson(
    currentFile(),
    own
      ? { kind: 'job', id: own.id, jobKind: own.kind, by: own.by, since: own.startedAt ?? null }
      : list.busy
        ? { kind: 'foreign' }
        : null,
  );
}

/**
 * Зависимости задания (after, --world-job) окончены и приняты?
 * null — можно ставить; { waiting } — ждём дальше; иначе — причина снять задание.
 */
async function dependencies(job, deadline) {
  for (const source of [job.after, ...worldJobs(job.args)].filter(Boolean)) {
    const { view } = await waitJob(source, {
      timeout: Math.max(0, Math.ceil((deadline - Date.now()) / 1000)),
      resultMode: worldJobs(job.args).includes(source) ? 'acceptance' : 'compact',
    });
    const prev = view.job;
    if (!FINAL.has(prev.state)) return { waiting: true };
    if (prev.state !== 'done' || prev.ok === false)
      return {
        why: `предыдущее задание ${source} не прошло (${prev.state}${
          prev.ok === false ? `, код ${prev.code}` : ''
        }${prev.error ? `: ${prev.error}` : ''})`,
      };
    if (worldJobs(job.args).includes(source) && !fs.existsSync(path.join(resultsDir(source), 'world', 'level.dat')))
      return { why: `у задания ${source} нет сохранённого мира (нужен --save-world)` };
  }
  return null;
}

function finishBeforeSubmit(id, patch) {
  preventSubmission(jobDir(id), id, patch.state);
  return finish(id, patch);
}

/**
 * Отдать записанное задание в worker: дождаться зависимостей, закрепить снимок, заморозить входы, поставить через мост.
 * deadline ограничивает только ожидание зависимостей: не дождались — задание ждёт до следующего вызова.
 */
async function launch(id, deadline) {
  let job = readJob(id);
  if (job.standaloneId || FINAL.has(job.state)) return job;
  const pending = hasSubmission(jobDir(id));
  const blocked = pending ? null : await dependencies(job, deadline);
  if (blocked?.waiting || !(await claim(id, 'launch'))) return job;
  try {
    job = readJob(id);
    if (job.standaloneId || FINAL.has(job.state)) return job;
    const directory = path.join(jobDir(id), 'standalone');
    if (hasSubmission(jobDir(id))) {
      const prepared = readJson(path.join(directory, 'prepared.json'));
      return await submitPrepared(job, await bridgeConnection(), prepared, false);
    }
    if (pending) throw unknownSubmission(id);
    if (blocked?.why) return finishBeforeSubmit(id, { state: 'cancelled', error: blocked.why });
    if (JSON.stringify(describeInputs(job.args)) !== JSON.stringify(job.inputFiles))
      throw new Error('Входы задания изменились после постановки');
    const connection = await bridgeConnection();
    const worker = await workerState(connection);
    if (!worker.ok) throw new Error(worker.error);
    if (hasSubmission(jobDir(id))) throw unknownSubmission(id);
    event(id, 'закрепляю снимок и входы');
    // Уже замороженное задание ставится как есть: повтор берёт заморозку и входы исходного — те же байты, новый прогон
    const frozen =
      readJson(path.join(directory, 'prepared.json')) ??
      (job.retryOf ? readJson(path.join(jobDir(job.retryOf), 'standalone', 'prepared.json')) : null);
    let prepared;
    if (frozen?.frozen) {
      fs.mkdirSync(directory, { recursive: true });
      prepared = { ...frozen, directory };
      writeJson(path.join(directory, 'prepared.json'), prepared);
    } else
      prepared = await prepareStandalone({
        kind: job.kind,
        report: {
          name: job.note?.slice(0, 200) || `Проверка ${job.kind}`,
          decision: job.note?.slice(0, 8000) || '',
        },
        args: resolveWorld(job.args),
        cache: await ensurePack(job.snapshot),
        profile: await senderProfile(connection),
        directory,
        worldSource: worldJobs(job.args)[0] ?? null,
      });
    return await submitPrepared(job, connection, prepared, true);
  } catch (error) {
    const current = readJob(id);
    if (current && FINAL.has(current.state)) return current;
    if (hasSubmission(jobDir(id)) || pending) throw unknownSubmission(id);
    return finishBeforeSubmit(id, { state: 'error', error: error.message });
  } finally {
    unclaim(id, 'launch');
  }
}

async function submitPrepared(job, connection, prepared, first) {
  const id = job.id;
  const directory = path.join(jobDir(id), 'standalone');
  const ref = prepared.frozen.ref;
  const key = digest({ directory, ref });
  const submitted = await submitOnce({
    directory: jobDir(id),
    job,
    connection,
    ref,
    key,
    send: first
      ? () =>
          throughBridge(connection, () =>
            submitTarget(ref, new ArtifactStore(prepared.profile.storeRoot), connection, {
              key,
              note: job.note,
              by: job.by,
            }),
          )
      : null,
    list: () =>
      throughBridge(connection, () =>
        requestTarget(connection, { path: '/jobs' }, { signal: AbortSignal.timeout(15000) }),
      ),
  });
  const current = readJob(id);
  if (
    !current ||
    current.id !== id ||
    current.createdAt !== job.createdAt ||
    (current.standaloneId && current.standaloneId !== submitted.job.id)
  )
    throw unknownSubmission(id);
  if (current.standaloneId) return current;
  const saved = updateJob(id, { standaloneId: submitted.job.id, position: submitted.position ?? null });
  if (Array.isArray(submitted.events)) recordEvents(id, submitted.events);
  // Подтверждённое задание остаётся активным при сбое обновления локального снимка.
  await markCurrent(connection).catch(() => {});
  return saved;
}

/** Запись задания в прежнем формате очереди: id, закреплённый снимок, входы. Само задание ещё не поставлено. */
export async function recordJob(kind, argv, options = {}) {
  if (!['server', 'client'].includes(kind)) throw new Error('вид прогона: server | client');
  const args = argv.map(String);
  const refs = [options.after, options.retryOf, ...worldJobs(args)].filter(Boolean).map((id) => {
    const job = readJob(String(id));
    if (!job) throw new Error(`Нет исходного задания ${id}`);
    return job;
  });
  const snapshot = await selectSnapshot(refs, options.snapshot);
  if (options.retryOf) {
    const old = readJob(String(options.retryOf));
    if (!(old.state === 'error' || old.state === 'cancelled' || (old.state === 'done' && old.ok === false)))
      throw new Error('Повтор: исходное задание не является окончательно проваленным/отменённым');
  }
  const connection = await bridgeConnection();
  const t = now().slice(0, 19).replace(/\D/g, '');
  const id = `${t.slice(0, 8)}-${t.slice(8)}-${randomBytes(2).toString('hex')}`;
  const job = updateJob(id, {
    id,
    snapshot,
    runtime: {
      standalone: true,
      head: 'standalone',
      source: 'sender',
      identity: (await senderProfile(connection)).identity,
    },
    kind,
    args,
    inputFiles: describeInputs(args),
    by: String(options.by ?? os.userInfo().username).slice(0, 60),
    note: String(options.note ?? '').slice(0, 300),
    after: options.after ? String(options.after) : null,
    retryOf: options.retryOf ?? null,
    chain: options.chain ? String(options.chain).slice(0, 120) : null,
    env: options.env ?? null,
    standaloneId: null,
    state: 'queued',
    createdAt: now(),
    seq: 0,
    sdkSeq: 0,
  });
  writeJson(path.join(jobDir(id), 'run-inputs.json'), { snapshot, args });
  return job;
}

/**
 * Поставить прогон: kind server|client, argv — флаги стенда с локальными путями. → { id, position, current }
 * after — id задания, после которого идти (только если оно прошло), chain — метка цепочки.
 */
export async function submitJob(kind, argv, options = {}) {
  const connection = await bridgeConnection();
  const worker = await workerState(connection);
  if (!worker.ok) throw new Error(`Стенд через мост недоступен: ${worker.error}`);
  const { id, after } = await recordJob(kind, argv, options);
  // Без зависимостей задание уходит в worker сразу; с ними — при первом ожидании (launch)
  if (!after && !worldJobs(argv.map(String)).length) await launch(id, Date.now());
  const job = readJob(id);
  return { id, position: job.position ?? null, current: readJson(currentFile()) };
}

// ---------------------------------------------------------------- ожидание, результаты

/** Metadata is a view, not a local completion receipt. Do not mark the sender's record terminal
 * before an explicit collection has validated the result and network proof. Dependencies use waitJob.
 */
export function remoteJobView(job, remote) {
  if (!job || !remote || remote.id !== job.standaloneId || FINAL.has(job.state)) return job;
  const final = FINAL.has(remote.state);
  return {
    ...job,
    state: remote.state,
    startedAt: remote.startedAt ?? job.startedAt ?? null,
    ...(final ? {
      resultMode: 'metadata',
      remoteVerdict: remote.verdict,
      endedAt: remote.endedAt ?? null,
      // This is the worker's verdict, not the sender's later validation.
      ok: remote.state === 'done' && remote.verdict === 'passed' ? undefined : false,
      error: remote.error?.message ?? remote.error ?? job.error,
      position: null,
    } : {}),
  };
}

/** Новые события задания в worker — в ход задания; окончено — забрать результаты. */
async function observe(connection, job, timeout, options = {}) {
  const view = await throughBridge(connection, () =>
    waitTarget(connection, job.standaloneId, { timeout, since: job.sdkSeq ?? 0 }),
  );
  job = recordEvents(job.id, view.events ?? []);
  if (FINAL.has(view.job.state)) {
    if (options.resultMode === 'metadata') return view.job;
    await collect(job.id, view.job, options);
    return view.job;
  }
  updateJob(job.id, {
    position: view.job.state === 'queued' ? view.position || null : null,
    state: view.job.state === 'running' ? 'running' : job.state,
    startedAt: view.job.startedAt ?? job.startedAt ?? null,
  });
  return view.job;
}

/** Оконченное задание: забрать результаты, привести к прежнему виду и закрыть запись. */
async function collect(id, remote, options = {}) {
  let job = readJob(id);
  if (FINAL.has(job.state)) return job;
  if (!(await claim(id, 'collect'))) {
    // Результаты забирает другой вызов: даём ему закончить и перечитываем запись
    for (let i = 0; i < 60 && !FINAL.has(readJob(id).state); i++) await sleep(1000);
    job = readJob(id);
    if (!FINAL.has(job.state)) throw new Error(`задание ${id}: результаты забирает другой вызов`);
    return job;
  }
  try {
    const connection = await bridgeConnection();
    const directory = path.join(jobDir(id), 'standalone');
    const prepared = readJson(path.join(directory, 'prepared.json'));
    const mode = effectiveResultOptions({ ...remote, args: job.args }, options);
    const output = await fetchBridgeResult(connection, remote.id, path.join(directory, 'results'), mode, {
      maxBytes: Infinity,
    });
    const result = readJson(path.join(output, 'result.json'));
    if (!prepared?.frozen || !result) {
      // Не дошло до прогона (проверка декларации, подготовка) — паспорта результата нет
      fs.rmSync(output, { recursive: true, force: true });
      return finish(id, {
        state: 'error',
        error: remote.error ?? 'worker не вернул паспорт результата',
        startedAt: remote.startedAt ?? null,
      });
    }
    const cancelled = remote.state === 'cancelled';
    const r = await finishStandalone(prepared, { output, result }, cancelled || result.verdict !== 'passed' ? 1 : 0);
    fs.rmSync(output, { recursive: true, force: true });
    const out = resultsDir(id);
    if (fs.existsSync(out)) throw new Error('Локальный результат уже существует; прежние байты сохранены');
    fs.renameSync(r.result, out);
    const summary = `Закреплённый снимок: ${job.snapshot.id}; manifest SHA256 ${
      job.snapshot.sha256
    }; runtime standalone (отправитель, SHA256 ${job.runtime.identity.sha256})\n${r.summary.trim()}`;
    for (const dir of [jobDir(id), out]) fs.writeFileSync(path.join(dir, 'summary.txt'), `${summary}\n`);
    fs.copyFileSync(path.join(jobDir(id), 'run-inputs.json'), path.join(out, 'run-inputs.json'));
    return finish(id, {
      state: cancelled ? 'cancelled' : r.summary.trim() ? 'done' : 'error',
      code: cancelled ? 'cancelled' : r.code,
      ok: !cancelled && r.code === 0,
      result: out,
      resultMode: mode.resultMode,
      resultImages: mode.images,
      world: fs.existsSync(path.join(out, 'world', 'level.dat')) ? path.join(out, 'world') : null,
      startedAt: remote.startedAt ?? null,
    });
  } finally {
    unclaim(id, 'collect');
  }
}

/** A final job may have been collected compactly. Rehydrate only the exact existing remote result,
 * without resubmitting or replacing the old receipt. No automatic deletion of completed records: an
 * old world/candidate may be needed for retry, and remote retention is not archival proof. */
async function rehydrate(id, options) {
  const job = readJob(id);
  if (options.resultMode === 'metadata' || !job.result || !job.standaloneId || !job.resultMode) return job;
  const wanted = effectiveResultOptions(job, options);
  if (
    RESULT_MODES.indexOf(wanted.resultMode) <= RESULT_MODES.indexOf(job.resultMode) &&
    (!wanted.images || job.resultImages)
  )
    return job;
  if (!(await claim(id, 'collect'))) throw new Error(`задание ${id}: результаты забирает другой вызов`);
  let staging;
  try {
    const connection = await bridgeConnection();
    const { job: remote } = await throughBridge(connection, () =>
      requestTarget(connection, {
        path: `/jobs/${encodeURIComponent(job.standaloneId)}`,
      }),
    );
    if (!remote || remote.id !== job.standaloneId || !FINAL.has(remote.state))
      throw new Error('Исходный результат не подтверждён worker');
    const prepared = readJson(path.join(jobDir(id), 'standalone', 'prepared.json'));
    if (!prepared?.frozen) throw new Error('Исходная декларация не сохранилась');
    staging = await fsp.mkdtemp(path.join(jobDir(id), 'hydrate-'));
    const currentMode =
      RESULT_MODES.indexOf(wanted.resultMode) < RESULT_MODES.indexOf(job.resultMode)
        ? job.resultMode
        : wanted.resultMode;
    const mode = {
      resultMode: currentMode,
      images: wanted.images || job.resultImages,
    };
    const output = await fetchBridgeResult(connection, remote.id, path.join(staging, 'results'), mode, {
      maxBytes: Infinity,
    });
    const result = readJson(path.join(output, 'result.json'));
    const previous = readJson(path.join(resultsDir(id), 'result.json'));
    if (!result || !previous || result.runId !== previous.runId || digest(result) !== digest(previous))
      throw new Error('Паспорт результата worker не совпал с прежним');
    const r = await finishStandalone({ ...prepared, directory: staging }, { output, result }, job.ok ? 0 : 1);
    // Existing evidence/receipts are immutable. Rehydration adds missing paths, not new bytes over old paths.
    fs.cpSync(r.result, resultsDir(id), {
      recursive: true,
      force: false,
      errorOnExist: false,
      verbatimSymlinks: true,
    });
    // The compact summary could not establish that a world was downloaded. A later explicit
    // hydration has checked the exact passport and world; keep the original and update the
    // derived legacy view, so addon acceptance sees the real preserved world location.
    if (fs.existsSync(path.join(resultsDir(id), 'world', 'level.dat'))) {
      for (const dir of [jobDir(id), resultsDir(id)]) {
        const summaryFile = path.join(dir, 'summary.txt');
        const prior = readText(summaryFile);
        if (prior && !/^мир сохранён: /m.test(prior)) {
          const saved = path.join(dir, 'summary.before-world.txt');
          if (!fs.existsSync(saved)) fs.writeFileSync(saved, prior, { flag: 'wx' });
          fs.writeFileSync(summaryFile, prior.trimEnd() + '\nмир сохранён: ' + path.join(resultsDir(id), 'world') + '\n');
        }
      }
    }
    return updateJob(id, {
      resultMode: mode.resultMode,
      resultImages: Boolean(mode.images),
      world: fs.existsSync(path.join(resultsDir(id), 'world', 'level.dat')) ? path.join(resultsDir(id), 'world') : null,
    });
  } finally {
    if (staging) await fsp.rm(staging, { recursive: true, force: true });
    unclaim(id, 'collect');
  }
}

const pngs = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.png'))
        .sort()
        .map((f) => path.join(dir, f))
    : [];

/** Что отдать ожидающему: задание, место, что идёт сейчас, новые события и сводка по окончании */
function viewOf(id, since, reason, options = {}, remote = null) {
  const stored = readJob(id);
  const job = remoteJobView(stored, remote);
  if (!job) throw new Error(`нет задания ${id}`);
  const all = events(id, since);
  // Длинную сводку (сотни команд) — началом и концом; целиком лежит в summary.txt
  const full = FINAL.has(job.state) ? readText(path.join(jobDir(id), 'summary.txt')) : null;
  const cut = full && full.length > SUMMARY_MAX;
  // Идущему заданию и снятому до запуска результатов ещё нет
  const results = FINAL.has(job.state) ? resultsDir(id) : null;
  const local = options.resultMode !== 'metadata' && results && fs.existsSync(results) ? results : null;
  const showImages = effectiveResultOptions(job, options).images;
  return {
    view: {
      job,
      position: job.position ?? null,
      current: job.state === 'queued' ? readJson(currentFile()) : null,
      events: all.slice(-25),
      skipped: Math.max(0, all.length - 25),
      seq: job.seq ?? 0,
      summary: cut
        ? `${full.slice(0, SUMMARY_HEAD)}\n… пропущено ${full.length - SUMMARY_MAX} симв. …\n${full.slice(-(SUMMARY_MAX - SUMMARY_HEAD))}`
        : full,
      summaryCut: Boolean(cut),
      summaryFile: full ? path.join(jobDir(id), 'summary.txt') : null,
      reason,
    },
    local,
    pngs: local && showImages ? pngs(local) : [],
    gameShots: local && showImages ? pngs(path.join(local, 'screenshots')) : [],
    resultMode: options.resultMode === 'metadata' ? 'metadata' : job.resultMode ?? (local ? 'full' : undefined),
  };
}

/**
 * Ждать задание до конца (или до события по until) не дольше timeout с. → { view, local, pngs, gameShots }
 * view: { job, position, current, events, skipped, seq, summary, reason: final|until|timeout }
 */
export async function waitJob(id, { timeout = 600, since = 0, until = null, resultMode = 'compact', images } = {}) {
  const options = resultOptions({ resultMode, images });
  if (!readJob(id)) throw new Error(`нет задания ${id}`);
  const t = Math.min(3600, Math.max(0, Number(timeout) | 0));
  const deadline = Date.now() + t * 1000;
  const re = until ? new RegExp(until) : null;
  const connection = await bridgeConnection();
  for (;;) {
    const job = await launch(id, deadline);
    let remote;
    if (job.standaloneId && !FINAL.has(job.state))
      remote = await observe(connection, job, Math.max(0, Math.ceil((deadline - Date.now()) / 1000)), options);
    if (options.resultMode === 'metadata' && remote && FINAL.has(remote.state))
      return viewOf(id, since, 'final', options, remote);
    const current = readJob(id);
    if (FINAL.has(current.state)) {
      await rehydrate(id, options);
      return viewOf(id, since, 'final', options);
    }
    if (re && events(id, since).some((e) => re.test(e.text))) return viewOf(id, since, 'until');
    if (Date.now() >= deadline) return viewOf(id, since, 'timeout');
    await sleep(1000);
  }
}

// ---------------------------------------------------------------- список, журнал, отмена

export async function listJobs() {
  const connection = await bridgeConnection();
  const list = await throughBridge(connection, () => requestTarget(connection, { path: '/jobs' }));
  const byId = new Map((list.jobs ?? []).map((j) => [j.id, j]));
  await markCurrent(connection, list);
  return {
    current: readJson(currentFile()),
    runtime: await workerState(connection),
    jobs: allJobs().map((job) => remoteJobView(job, byId.get(job.standaloneId))),
  };
}

/** Ограниченный хвост журнала: не многогигабайтный файл целиком */
function readTail(file) {
  const fd = fs.openSync(file, 'r');
  let text, truncated;
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - 2 * 1024 * 1024);
    const buf = Buffer.alloc(size - start);
    const bytes = fs.readSync(fd, buf, 0, buf.length, start);
    text = buf.subarray(0, bytes).toString('utf8');
    truncated = start > 0;
    if (truncated) text = text.slice(text.indexOf('\n') + 1);
  } finally {
    fs.closeSync(fd);
  }
  const rows = text.split('\n');
  if (rows.at(-1) === '') rows.pop();
  return { available: true, truncated, lines: rows };
}

export async function jobLog(id, { grep = null, tail = 80, source = 'wrapper' } = {}) {
  const job = readJob(id);
  if (!job) throw new Error(`нет задания ${id}`);
  if (!['wrapper', 'client', 'latest'].includes(source)) throw new Error('источник: wrapper | client | latest');
  if (!Number.isFinite(tail)) throw new Error('tail должен быть числом');
  if (grep && grep.length > 300) throw new Error('grep: не больше 300 символов');
  if (job.kind !== 'client' && source === 'client') throw new Error('client.log доступен только клиентскому заданию');
  const n = Math.min(400, Math.max(1, Math.trunc(tail)));
  let result;
  if (source === 'wrapper')
    result = {
      available: true,
      truncated: false,
      lines: events(id, 0).map((e) => e.text),
    };
  else {
    const file =
      FINAL.has(job.state) && job.result
        ? path.join(job.result, source === 'client' ? 'client.log' : 'latest.log')
        : null;
    if (file && fs.existsSync(file)) result = readTail(file);
    else if (!job.standaloneId) return { source, available: false, lines: [] };
    else {
      // Compact terminal results intentionally have no local logs. Read the exact same job from worker,
      // without re-running it or downloading its whole result. Transport errors are not hidden.
      const connection = await bridgeConnection();
      const query = new URLSearchParams({
        step: job.kind,
        stream: source === 'latest' ? 'latest' : 'stdout',
        tail: String(n),
      });
      result = await throughBridge(connection, () =>
        requestTarget(connection, {
          path: `/jobs/${job.standaloneId}/log?${query}`,
        }),
      );
    }
  }
  const lines = grep ? result.lines.filter((line) => new RegExp(grep, 'i').test(line)) : result.lines;
  return { ...result, source, total: lines.length, lines: lines.slice(-n).map((l) => l.slice(0, 400)) };
}

export async function cancelJob(id) {
  const job = readJob(id);
  if (!job) throw new Error(`нет задания ${id}`);
  if (FINAL.has(job.state)) return { state: job.state };
  if (!job.standaloneId) {
    if (!(await claim(id, 'launch'))) throw unknownSubmission(id);
    try {
      const latest = readJob(id);
      if (!latest || latest.standaloneId || hasSubmission(jobDir(id))) throw unknownSubmission(id);
      if (FINAL.has(latest.state)) return { state: latest.state };
      return { state: finishBeforeSubmit(id, { state: 'cancelled', error: 'отменено до запуска' }).state };
    } finally {
      unclaim(id, 'launch');
    }
  }
  const connection = await bridgeConnection();
  const result = await throughBridge(connection, () =>
    requestTarget(connection, { method: 'POST', path: `/jobs/${job.standaloneId}/cancel` }),
  );
  return { state: FINAL.has(result.job.state) ? result.job.state : 'cancelling' };
}
