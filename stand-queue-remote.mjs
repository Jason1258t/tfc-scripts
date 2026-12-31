#!/usr/bin/env node
/**
 * Очередь стенда на home-server с Mac (dev #310): поставить прогон серверного или клиентского стенда, дождаться итога одним
 * вызовом, прочитать журнал точечно, снять задание. Исполнитель на хосте — scripts/stand-queue.mjs (cron), он же
 * в простое гоняет проверку печати схем. Снимок хост подтягивает с сервера сборки сам; свои jar, оверлей и мир
 * задания заливаются отсюда по rsync.
 *
 * Отправителю без SSH к хосту (TFC_STAND_TARGET — мост отправителя) те же вызовы идут через мост: stand-bridge.mjs.
 *
 *   npm run stand-queue -- submit server [--cmd …]… [--mod <jar>]… [--overlay <папка>] [--until <re>] … [--note …]
 *   npm run stand-queue -- submit client [--world new] [--mod <jar>]… [--overlay <папка>] … [--note …]
 *   … submit server|client --after <id> [--world-job <id>] … — следующий шаг цепочки: идёт, только если <id> прошёл;
 *     --world-job — мир, сохранённый тем заданием (--save-world)
 *   npm run stand-queue -- wait <id> [--timeout 600] [--until <re>]  |  list  |  log <id> [--grep re] [--tail N]
 *   npm run stand-queue -- cancel <id>  |  runtime  |  update-runtime [--no-wait]
 *   update-runtime — одна безопасная команда обновления свободного runtime очереди (dev #429).
 *
 * Флаги прогона — как у pack-stand.mjs (server) и client-stand.mjs run (client). Код стенда на хосте — main
 * (клон ~/tfc-stand/print-worker/repo); проверить правку самого стенда — прямой прогон npm run client-stand.
 * Результаты — в ~/.cache/tfc-plans/stand-queue/<id> на Mac (TFC_STAND_RESULTS — другая папка). Библиотека для MCP
 * (stand_*): в stdout не пишет.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freezeCode } from './stand-code.mjs';
import { defaultRoot } from './repo-root.mjs';
import { requireCurrentRuntime } from './stand-runtime.mjs';
import { HOST, OPT, SSH, q, rsync, ssh, worldKeyword } from './client-stand-remote.mjs';

import {
  bridgeConnection,
  declarationId,
  waitDeclaration,
  cancelDeclaration,
  logDeclaration,
  declarationText,
} from './stand-declaration.mjs';
import * as bridge from './stand-bridge.mjs';
import { effectiveResultOptions, resultOptions, resultRsyncFilters, resultModeText } from './stand-result-cache.mjs';
import { planStandRetention, applyStandRetention, restoreStandRetention } from './stand-cache-retention.mjs';
const REPO = process.env.TFC_QUEUE_REPO ?? '~/tfc-stand/print-worker/repo';
/** Файл ключей хоста (TFC_PACK_URL/TFC_PACK_TOKEN) рядом с checkout или свой путь. */
const ENV_FILE = process.env.TFC_QUEUE_ENV ?? `${REPO}/../env`;
/** Точка входа очереди на хосте: scripts/stand-queue.mjs в композиции, stand-queue.mjs в самостоятельном выпуске. */
const ENTRY = process.env.TFC_QUEUE_SCRIPT ?? 'scripts/stand-queue.mjs';
/** Папка очереди на хосте относительно ~ (как TFC_STAND_QUEUE у stand-queue.mjs) */
const REMOTE_QUEUE = process.env.TFC_QUEUE_DIR ?? 'tfc-stand/queue';
/** Результаты заданий — сюда их забираем с хоста; под мостом (stand-bridge.mjs) здесь же и очередь отправителя */
const LOCAL = path.resolve(
  process.env.TFC_STAND_RESULTS ?? path.join(os.homedir(), '.cache', 'tfc-plans', 'stand-queue'),
);
const KIND_RU = { server: 'серверный', client: 'клиентский' };
const STATE_RU = {
  queued: 'в очереди',
  running: 'идёт',
  done: 'готово',
  error: 'сбой',
  cancelled: 'отменено',
};

const sourceCmd = (args) => {
  if (args[0] === 'disposable')
    return 'exec /opt/frontier-1198-05/bin/node /opt/frontier-1198-05/node_modules/@tfc/scripts/stand-control-source.mjs disposable';
  const source = args[0] === 'control' ? 'stand-control-source.mjs' : 'stand-recipes18-source.mjs';
  // Обновление поиска не переключает уже принятые источники управления и отчётов.
  const version = args[0] === 'control' ? '0.2.5' : '0.2.3';
  return `exec "$HOME/.local/opt/tfc-stand/node/bin/node" "$HOME/.local/opt/tfc-scripts/${version}/node_modules/@tfc/scripts/${source}" ${args.map(q).join(' ')}`;
};

const hostCmd = (args) =>
  `set -a && . ${ENV_FILE} && set +a && export PATH=${OPT}/node/bin:$PATH && export TFC_STAND_QUEUE="\${TFC_STAND_QUEUE:-$HOME/${REMOTE_QUEUE}}" && if [ -n "\${TFC_QUEUE_SCRIPTS_DIR:-}" ]; then test -n "\${TFC_QUEUE_CODE_ROOT:-}" && test -n "\${TFC_STAND_PROFILE:-}" && cd "$TFC_QUEUE_CODE_ROOT" && entry=$(realpath "$TFC_QUEUE_SCRIPTS_DIR/stand-queue.mjs"); else cd ${REPO} && entry=${q(ENTRY)} && if [ ! -f "$entry" ]; then entry=stand-queue.mjs; fi; fi && exec node "$entry" ${args.map(q).join(' ')}`;

/** Команда stand-queue.mjs на хосте без блокировки процесса (MCP-сервер в это время отвечает другим) → JSON */
function hostAsync(args, { timeoutSec = 120, input } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TFC_STAND_CONTROL_TOKEN;
    const child = spawn(
      'ssh',
      [
        ...SSH,
        '-o',
        'ConnectTimeout=15',
        '-o',
        'ServerAliveInterval=30',
        HOST,
        ['control', 'recipes18', 'disposable'].includes(args[0]) ? sourceCmd(args) : hostCmd(args),
      ],
      {
        env,
        stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    const limited = args[0] === 'recipes18' || args[0] === 'control';
    if (input) {
      child.stdin.on('error', () => reject(new Error('Канал закрыт, сверьте квитанцию')));
      child.stdin.end(input);
    }
    let overflow = false;
    child.stdout.on('data', (d) => {
      if (limited && out.length + d.length > 2800000) overflow = true;
      if (!overflow) out += d;
    });
    child.stderr.on('data', (d) => {
      if (!limited || err.length < 2048) err += d;
    });
    const t = setTimeout(() => child.kill('SIGTERM'), timeoutSec * 1000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(t);
      if (limited && (overflow || code !== 0))
        return reject(new Error('unsupported или отказ источника. Сверьте допуск и квитанцию по тому же ID.'));

      if (code !== 0)
        return reject(new Error(`stand-queue ${args[0]} на ${HOST}: ${(err || out).trim() || `код ${code}`}`));
      try {
        resolve(JSON.parse(limited ? out : out.trim().split('\n').at(-1)));
      } catch {
        if (limited) return reject(new Error('Не получена квитанция. Сверьте тот же ID.'));
        reject(
          new Error(
            `stand-queue ${args[0]}: непонятный ответ хоста (${out.length} байт): ${out.slice(0, 200)} … ${out.slice(-200)}`,
          ),
        );
      }
    });
  });
}

/** Флаги, за которыми идёт локальный путь: заливаем в inputs/<метка> на хосте и подменяем путь */
function pathFlag(kind, argv, i) {
  const a = argv[i];
  if (a === '--mod' || a === '--overlay' || a === '--runtime-code') return true;
  return kind === 'client' && a === '--world' && !worldKeyword(argv[i + 1]);
}

function pushInputs(kind, argv) {
  const tag = `${Date.now()}-${randomBytes(2).toString('hex')}`;
  const base = `${REMOTE_QUEUE}/inputs/${tag}`;
  let home = null;
  const out = [];
  let n = 0;
  for (let i = 0; i < argv.length; i++) {
    if (pathFlag(kind, argv, i) && argv[i + 1]) {
      const local = path.resolve(argv[++i]);
      if (!fs.existsSync(local)) throw new Error(`нет ${local}`);
      home ??= ssh(`mkdir -p ~/${base} && printf %s "$HOME"`);
      // Своя подпапка на каждый вход: имя jar остаётся прежним
      ssh(`mkdir -p ~/${base}/${n}`);
      const name = `${n++}/${path.basename(local)}`;
      rsync([fs.statSync(local).isDirectory() ? `${local}/` : local, `${HOST}:${base}/${name}`]);
      out.push(argv[i - 1], `${home}/${base}/${name}`);
    } else out.push(argv[i]);
  }
  return { args: out, inputs: home ? tag : null };
}

/**
 * Поставить прогон: kind server|client, argv — флаги стенда с локальными путями. → { id, position, current }
 * after — id задания, после которого идти (только если оно прошло), chain — метка цепочки; --world-job <id> в argv
 * хост заменит миром того задания (dev #356).
 */
export async function submit(
  kind,
  argv,
  {
    note = '',
    by = process.env.TFC_AGENT_NICK || os.userInfo().username,
    after = null,
    chain = null,
    retryOf = null,
    snapshot = null,
    runtime = 'main',
    env,
  } = {},
) {
  if (!KIND_RU[kind]) throw new Error('вид прогона: server | client');
  // Под мостом переводит аргументы сам отправитель: его код и есть исполнение runtime=worktree
  if (await bridgeConnection())
    return bridge.submitJob(kind, argv, {
      note,
      by,
      after,
      chain,
      retryOf,
      snapshot,
      env,
    });
  requireCurrentRuntime(await hostAsync(['runtime']));
  if (!['main', 'worktree'].includes(runtime)) throw new Error('runtime: main | worktree');
  const frozen =
    runtime === 'worktree' ? freezeCode(defaultRoot(import.meta.url, { envKeys: ['TFC_QUEUE_CODE_ROOT'] })) : null;
  let uploaded;
  try {
    uploaded = pushInputs(kind, [...argv, ...(frozen ? ['--runtime-code', frozen.dir] : [])]);
  } finally {
    if (frozen) fs.rmSync(frozen.dir, { recursive: true, force: true });
  }
  const { args, inputs } = uploaded;
  const index = args.indexOf('--runtime-code');
  const code = index >= 0 ? args.splice(index, 2)[1] : null;
  const spec = JSON.stringify({
    kind,
    args,
    by,
    note,
    inputs,
    after,
    chain,
    retryOf,
    snapshot,
    code,
    env,
  });
  const out = ssh(`${hostCmd(['add'])} <<'TFC_JOB_EOF'\n${spec}\nTFC_JOB_EOF\n`);
  return JSON.parse(out.trim().split('\n').at(-1));
}

/** Результаты задания (журналы, PNG) → ~/.cache/tfc-plans/stand-queue/<id> */
export function pull(view, options = {}, transfer = rsync, localRoot = LOCAL) {
  const { job } = view;
  if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(job.id)) throw new Error('Неверный id результата очереди');
  const mode = effectiveResultOptions(job, options);
  if (mode.resultMode === 'metadata') return { local: null, pngs: [], gameShots: [], resultMode: 'metadata' };
  // Урезанную в ответе сводку — целиком в ту же папку
  const summary = view.summaryCut && view.summaryFile ? path.join(localRoot, job.id, 'summary.txt') : null;
  const contractFiles = view.contractFiles ?? [];
  if (!job.result && !summary && !contractFiles.length) return { local: null, pngs: [], gameShots: [] };
  const local = path.join(localRoot, job.id);
  const previous = fs.lstatSync(local, { throwIfNoEntry: false });
  if (previous && !previous.isDirectory()) throw new Error('Каталог локального результата заменён');
  fs.mkdirSync(local, { recursive: true });
  if (job.result) transfer([...resultRsyncFilters(mode), `${HOST}:${job.result}/`, `${local}/`]);
  for (const file of contractFiles) transfer([`${HOST}:${file}`, `${local}/`]);
  if (summary) transfer([`${HOST}:${view.summaryFile}`, summary]);
  // Сводка серверного прогона лежит у задания, не в logs/: кладём рядом с журналами (приёмка читает её отсюда)
  else if (view.summary && !fs.existsSync(path.join(local, 'summary.txt')))
    fs.writeFileSync(path.join(local, 'summary.txt'), view.summary);
  const png = (dir) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.png'))
          .sort()
          .map((f) => path.join(dir, f))
      : [];
  return {
    local,
    pngs: mode.images ? png(local) : [],
    gameShots: mode.images ? png(path.join(local, 'screenshots')) : [],
    resultMode: mode.resultMode,
  };
}

/**
 * Ждать задание на хосте до конца (или до события по until) не дольше timeout с. → { view, local, pngs, gameShots }
 * view: { job, position, current, events, skipped, seq, summary, reason: final|until|timeout }
 */
export async function waitJob(id, { timeout = 600, since = 0, until = null, resultMode = 'compact', images } = {}) {
  const options = resultOptions({ resultMode, images });
  if (declarationId(id)) return waitDeclaration(id, { timeout, since, until, ...options });
  if (await bridgeConnection()) return bridge.waitJob(id, { timeout, since, until, ...options });
  const t = Math.min(3600, Math.max(0, Number(timeout) | 0));
  const view = await hostAsync(
    ['wait', id, '--timeout', String(t), '--since', String(since), ...(until ? ['--until', until] : [])],
    { timeoutSec: t + 120 },
  );
  const got = view.reason === 'final' ? pull(view, options) : { local: null, pngs: [], gameShots: [] };
  return { view, ...got };
}

/** Список заданий: очередь хоста или, под мостом, записи отправителя */
export const listJobs = async () => ((await bridgeConnection()) ? bridge.listJobs() : hostAsync(['list']));
/** Состояние checkout очереди на хосте; под мостом — состояние worker и совпадение с пакетом SDK отправителя */
export const runtimeStatusRemote = async () =>
  (await bridgeConnection()) ? bridge.workerState() : hostAsync(['runtime']);
/** Одна безопасная команда обновления свободного runtime (dev #429); wait — дождаться нового worker.head */
export const updateRuntimeRemote = async ({ wait = true } = {}) => {
  if (await bridgeConnection())
    throw new Error(
      'Под мостом обновлять нечего: checkout очереди ведёт владелец стенда (SSH к home-server), а аргументы переводит код этого checkout.',
    );
  return hostAsync(['update-runtime', ...(wait ? [] : ['--no-wait'])], {
    timeoutSec: wait ? 600 : 180,
  });
};
export async function controlRemote(command, { disposable = false } = {}) {
  const { controlCommand, requireControlSdk } = await import('./stand-control-channel.mjs');
  await requireControlSdk();
  const token = process.env.TFC_STAND_CONTROL_TOKEN;
  if (!/^[a-f0-9]{64}$/.test(token) || (await bridgeConnection()))
    throw new Error('unsupported: нет приватного маршрута окна');
  controlCommand(command);
  if (disposable && ['input', 'frame'].includes(command.action))
    throw new Error('Владелец JVM не принимает команды GUI');
  const result = await hostAsync([disposable ? 'disposable' : 'control'], {
    input: JSON.stringify({ token, command }),
  });
  if (
    result.run !== command.run ||
    result.seq !== command.seq ||
    (command.action !== 'status' && result.action !== command.action)
  )
    throw new Error('Неверная квитанция окна');
  return result;
}
export async function recipes18Remote(id) {
  if (await bridgeConnection()) throw new Error('unsupported: адресное чтение recipes18 требует маршрута очереди TFC');
  const { receiveRecipes } = await import('./stand-recipes18.mjs');
  return receiveRecipes(LOCAL, id, hostAsync);
}
export const jobLog = async (id, { grep = null, tail = 80, source = 'wrapper', step = null } = {}) =>
  declarationId(id)
    ? logDeclaration(id, { grep, tail, source, step })
    : (await bridgeConnection())
      ? bridge.jobLog(id, { grep, tail, source })
      : hostAsync(['log', id, '--source', source, ...(grep ? ['--grep', grep] : []), '--tail', String(tail)]);
export const cancelJob = async (id) =>
  declarationId(id)
    ? cancelDeclaration(id)
    : (await bridgeConnection())
      ? bridge.cancelJob(id)
      : hostAsync(['cancel', id]);

const ago = (iso) => {
  if (!iso) return 'только что';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 90 ? `${s} с` : `${Math.round(s / 60)} мин`;
};

/** Что сейчас занимает стенд — строкой */
export function currentText(cur) {
  if (!cur) return 'стенд свободен';
  if (cur.kind === 'print') return `идёт фоновая проверка печати схем (${ago(cur.since)}), задания агентов — следом`;
  if (cur.kind === 'foreign')
    return `стенд занят заданием ${cur.id ?? 'другой стороны'} (владелец очереди или другой отправитель)`;
  return `идёт задание ${cur.id} (${KIND_RU[cur.jobKind] ?? cur.jobKind}, ${cur.by}, ${ago(cur.since)})`;
}

/** Ответ ожидания — текстом для агента */
export function viewText(r) {
  if (declarationId(r.view.job.id)) return declarationText(r);
  const { view } = r;
  const j = view.job;
  const head = `Задание ${j.id} (${KIND_RU[j.kind]} стенд, ${j.by}${j.note ? `: ${j.note}` : ''}) — ${STATE_RU[j.state] ?? j.state}`;
  const out = [head];
  if (j.snapshot) out.push(`Снимок: ${j.snapshot.id}; manifest SHA256 ${j.snapshot.sha256}`);
  if (j.chain || j.after) out.push(`цепочка ${j.chain ?? '—'}${j.after ? `, после задания ${j.after}` : ''}`);
  if (j.state === 'queued') out.push(`место в очереди: ${view.position}; ${currentText(view.current)}`);
  if (j.state === 'running') out.push(`идёт ${ago(j.startedAt)}; этап: ${j.stage ?? '—'}`);
  if (view.events.length && view.reason !== 'final') {
    out.push(`ход (новое${view.skipped ? `, ранние ${view.skipped} пропущены` : ''}):`);
    out.push(...view.events.map((e) => `  ${e.text}`));
  }
  if (view.reason === 'timeout') out.push('Ожидание вышло, задание ещё не кончилось.');
  if (view.reason === 'until') out.push('Дождался события по until.');
  if (view.reason !== 'final')
    out.push(`Ждать дальше: stand_wait id=${j.id} since=${view.seq}; журнал: stand_log id=${j.id}`);
  if (view.reason === 'final') {
    if (j.error) out.push(`причина: ${j.error}`);
    // «готово» — только что прогон кончился; приёмку даёт код выхода стенда
    if (j.state === 'done' && j.ok === false)
      out.push(`итог: не пройдено (код ${j.code}: сервер не поднялся, краш или провал сценария — см. сводку)`);
    if (j.startedAt && j.endedAt)
      out.push(`прогон ${Math.round((Date.parse(j.endedAt) - Date.parse(j.startedAt)) / 1000)} с`);
    if (view.summaryCut)
      out.push(
        '',
        `Сводка длинная, ниже — начало и конец; целиком: ${r.local ? path.join(r.local, 'summary.txt') : view.summaryFile}`,
      );
    if (view.summary?.trim()) out.push('', view.summary.trim());
    if (!r.local && r.resultMode === 'metadata') out.push(resultModeText(r.resultMode));
    if (j.remoteVerdict) out.push('Вердикт worker: ' + j.remoteVerdict + '; локальная приёмка не выполнялась.');
    if (r.local) {
      const all = [...r.pngs, ...r.gameShots];
      out.push(
        '',
        `Результаты: ${r.local}${all.length ? ` (PNG: ${r.pngs.length}${r.gameShots.length ? ` + игровых ${r.gameShots.length}` : ''})` : ''}`,
      );
      if (r.resultMode) out.push(resultModeText(r.resultMode));
      const latest = path.join(r.local, 'latest.log');
      if (fs.existsSync(latest)) out.push(`Журнал: log_analyze path=${latest}`);
      const scenario = path.join(r.local, 'scenario.json');
      if (fs.existsSync(scenario)) out.push(`Итог сценария: ${scenario}`);
      const rcon = path.join(r.local, 'rcon.txt');
      if (fs.existsSync(rcon)) out.push(`Полный протокол RCON: ${rcon}`);
      const world = path.join(r.local, 'world');
      if (fs.existsSync(path.join(world, 'level.dat'))) out.push(`Мир после прогона: ${world}`);
    }
    out.push(`Весь вывод прогона: stand_log id=${j.id}`);
  }
  return out.join('\n');
}

export function listText(r) {
  const rows = [currentText(r.current)];
  if (r.runtime?.bridge) rows.push(runtimeText(r.runtime));
  else if (r.runtime)
    rows.push(`Runtime очереди: ${r.runtime.ok ? 'актуален' : 'ТРЕБУЕТ ОБНОВЛЕНИЯ'} — ${JSON.stringify(r.runtime)}`);
  else rows.push('Runtime очереди: версия неизвестна; обновите код очереди.');
  const jobs = r.jobs.slice().reverse();
  if (!jobs.length) rows.push('заданий нет');
  for (const j of jobs)
    rows.push(
      `${j.id}  ${STATE_RU[j.state] ?? j.state}${j.position ? ` #${j.position}` : ''}  ${KIND_RU[j.kind]}  ${j.by}` +
        `${j.after ? ` (после ${j.after})` : ''}` +
        `${j.note ? ` — ${j.note}` : ''}${j.state === 'running' && j.stage ? `  [${j.stage}]` : ''}` +
        (j.remoteVerdict ? ` [worker: ${j.remoteVerdict}, без скачивания]` : ''),
    );
  return rows.join('\n');
}

/** Состояние закреплённого выпуска или checkout очереди — строкой */
export function runtimeText(r) {
  if (!r) return 'Runtime очереди: версия неизвестна; проверьте связь с home-server.';
  if (r.bridge) {
    const short = (s) => String(s ?? '?').slice(0, 8);
    return [
      `Стенд через мост отправителя: worker ${r.identity?.version ?? '—'}: ${r.ok ? 'готов' : 'НЕДОСТУПЕН'}.`,
      ...(r.identity?.sha256 ? [`SHA256 выпуска: ${r.identity.sha256}.`] : []),
      ...(r.sdk ? [`Пакет SDK отправителя: ${r.sdk.version} (${short(r.sdk.sha256)}).`] : []),
      ...(r.error ? [`Причина: ${r.error}`] : []),
    ].join('\n');
  }
  if (r.standalone) {
    const rows = [
      `Самостоятельный стенд ${r.identity?.version ?? '—'}: ${r.ok ? 'готов' : 'НЕДОСТУПЕН'}.`,
      ...(r.identity?.sha256 ? [`SHA256 выпуска: ${r.identity.sha256}.`] : []),
      ...(r.error ? [`Причина: ${r.error}`] : []),
    ];
    rows.push(r.worker ? `Исполнитель TFC: ${r.worker.pid}.` : 'Исполнитель TFC не запущен.');
    if (!r.ok) rows.push('Проверьте установленный worker и закреплённый профиль TFC_STAND_PROFILE.');
    return rows.join('\n');
  }
  const short = (v) => String(v ?? '?').slice(0, 8);
  const rows = [
    `Runtime очереди: ${r.ok ? 'актуален' : 'ТРЕБУЕТ ОБНОВЛЕНИЯ'} — HEAD ${short(r.head)}, origin/main ${short(r.upstream)}, ветка ${r.branch || '—'}, впереди ${r.ahead ?? '?'}, позади ${r.behind ?? '?'}, изменения ${r.dirty ? 'есть' : 'нет'}`,
  ];
  if (r.worker) rows.push(`Исполнитель ${r.worker.pid} загрузил ${short(r.worker.head)}.`);
  else rows.push('Исполнитель не запущен.');
  if (r.indexLock) rows.push(`В checkout лежит index.lock (${r.indexLock.file ?? '?'}).`);
  if (!r.ok)
    rows.push(
      'Обновить одной командой: stand_runtime update=true (MCP) или npm run stand-queue -- update-runtime; --recover — только для старого index.lock.',
    );
  return rows.join('\n');
}

/** Итог обновления runtime — строкой */
export function updateText(r) {
  const short = (v) => String(v ?? '?').slice(0, 8);
  if (r.action === 'current') return `Runtime уже актуален: ${short(r.to)} (origin/main ${short(r.upstream)}).`;
  const rows = [
    `Runtime обновлён: ${short(r.from)} → ${short(r.to)} (${
      r.action === 'archived' ? `прежний HEAD сохранён в ветке ${r.archive}` : 'fast-forward'
    })${r.npmCi ? ', зависимости переустановлены (npm ci)' : ''}.`,
  ];
  if (r.stopWorkerPid) rows.push(`Свободный исполнитель ${r.stopWorkerPid} остановлен; блокировка очереди была взята.`);
  if (r.worker) rows.push(`Новый исполнитель ${r.worker.pid} поднялся на ${short(r.worker.head)}.`);
  else rows.push('Исполнитель ещё не поднялся — cron запустит его в течение минуты; проверьте stand_jobs.');
  return rows.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, ...argv] = process.argv.slice(2);
  const one = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  const without = (list, flags) => list.filter((a, i) => !flags.includes(a) && !flags.includes(list[i - 1]));
  const run = async () => {
    if (cmd === 'control' && argv.length === 1) return JSON.stringify(await controlRemote(JSON.parse(argv[0])));
    if (cmd === 'recipes18' && argv.length <= 1) return JSON.stringify(await recipes18Remote(argv[0]));
    if (cmd === 'submit') {
      const [kind, ...rest] = argv;
      const r = await submit(kind, without(rest, ['--note', '--after', '--snapshot', '--runtime']), {
        note: one('--note') ?? '',
        after: one('--after') ?? null,
        snapshot: one('--snapshot') ?? null,
        runtime: one('--runtime') ?? 'main',
      });
      return `Задание ${r.id} в очереди, место ${r.position}; ${currentText(r.current)}\nЖдать: npm run stand-queue -- wait ${r.id}`;
    }
    if (cmd === 'wait')
      return viewText(
        await waitJob(argv[0], {
          timeout: Number(one('--timeout') ?? 600),
          since: Number(one('--since') ?? 0),
          until: one('--until') ?? null,
          resultMode: one('--result-mode') ?? (argv.includes('--full') ? 'full' : 'metadata'),
          images: argv.includes('--no-images') ? 0 : undefined,
        }),
      );
    if (cmd === 'cache-prune') {
      if (await bridgeConnection())
        throw new Error('cache-prune предназначен для SSH-кэша; мост хранит записи отдельно');
      const archive = one('--archive');
      if (!archive) throw new Error('Нужен --archive <каталог подтверждённого архива>');
      const fresh = await listJobs();
      const options = {
        root: LOCAL,
        archive,
        jobs: fresh.jobs,
        days: Number(one('--days') ?? 7),
        keep: Number(one('--keep') ?? 3),
      };
      return JSON.stringify(
        argv.includes('--apply')
          ? await applyStandRetention({
              ...options,
              refreshJobs: async () => (await listJobs()).jobs,
            })
          : planStandRetention(options),
        null,
        2,
      );
    }
    if (cmd === 'cache-restore') {
      const archive = one('--archive');
      if (!archive) throw new Error('Нужен --archive <каталог из квитанции>');
      return JSON.stringify(restoreStandRetention({ root: LOCAL, archive, id: argv[0] }), null, 2);
    }
    if (cmd === 'list') return listText(await listJobs());
    if (cmd === 'runtime') return runtimeText(await runtimeStatusRemote());
    if (cmd === 'update-runtime') return updateText(await updateRuntimeRemote({ wait: !argv.includes('--no-wait') }));
    if (cmd === 'log') {
      const r = await jobLog(argv[0], {
        grep: one('--grep') ?? null,
        tail: Number(one('--tail') ?? 80),
        source: one('--source') ?? 'wrapper',
      });
      return [`строк: ${r.total}`, ...r.lines].join('\n');
    }
    if (cmd === 'cancel') return JSON.stringify(await cancelJob(argv[0]));
    throw new Error(
      'команда: submit server|client … | wait <id> [--result-mode metadata|compact|acceptance|full] [--no-images] | recipes18 [id] | list | log <id> | cancel <id> | runtime | update-runtime [--no-wait] | cache-prune --archive <dir> [--apply] | cache-restore <id> --archive <dir>',
    );
  };
  run().then(
    (t) => console.log(t),
    (e) => {
      console.error(e.message);
      process.exitCode = 1;
    },
  );
}
