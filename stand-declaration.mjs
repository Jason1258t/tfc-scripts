/** TFC-адаптер самостоятельного стенда: только пути настройки и оформление ответа MCP. */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ArtifactStore } from '@tfc/minecraft-stand/store';
import { freezeJob } from '@tfc/minecraft-stand/bundle';
import { submitTarget, waitTarget, requestTarget } from '@tfc/minecraft-stand/transport';
import { pullGraphResult } from './stand-result-transport.mjs';
import { effectiveResultOptions, resultModeText } from './stand-result-cache.mjs';
import { QUEUE_ID } from '@tfc/minecraft-stand/queue';
const states = { queued: 'в очереди', running: 'идёт', done: 'завершено', error: 'ошибка', cancelled: 'отменено' };
const verdicts = { passed: 'пройдена', failed: 'провалена', unknown: 'неизвестна' };
/** Кеш отправителя (TFC_STAND_CACHE): замороженные входы деклараций и их результаты */
const cacheDir = () =>
  path.resolve(process.env.TFC_STAND_CACHE ?? path.join(os.homedir(), '.cache', 'tfc-plans', 'stand-declarations'));
export const declarationId = (id) => QUEUE_ID.test(id);
/** Настройка отправителя — TFC_STAND_TARGET или ~/.config/tfc/minecraft-stand-target.json; null — не настроен. */
async function readTarget() {
  const file = process.env.TFC_STAND_TARGET ?? path.join(os.homedir(), '.config', 'tfc', 'minecraft-stand-target.json');
  if (!process.env.TFC_STAND_TARGET && !(await fs.stat(file).catch(() => null))) return null;
  return { file, target: JSON.parse(await fs.readFile(file, 'utf8')) };
}
async function target() {
  const read = await readTarget();
  if (!read)
    throw new Error(
      'Самостоятельный worker не настроен: задайте TFC_STAND_TARGET или ~/.config/tfc/minecraft-stand-target.json',
    );
  return read.target;
}

/**
 * Режим моста: target — мост отправителя (kind: bridge), → { socket, token | tokenFile, file }. null — обычный
 * маршрут: SSH к исполнителю очереди на home-server.
 */
export async function bridgeConnection() {
  const read = await readTarget();
  return read?.target?.kind === 'bridge' ? { ...read.target, file: read.file } : null;
}

/**
 * Мост отправителя — отдельный сокет с токеном: его недоступность не должна выглядеть как ошибка Node.
 * Прямой worker (`kind: local`) отдаёт понятные сообщения сам, там обёртка не нужна.
 */
export async function throughBridge(connection, action) {
  try {
    return await action();
  } catch (error) {
    if (connection?.kind !== 'bridge') throw error;
    if (error.code === 'ENOENT')
      throw new Error(`Мост отправителя недоступен: сокета нет ${connection.socket} — служба моста не запущена?`);
    if (error.code === 'EACCES')
      throw new Error(`Мост отправителя недоступен: нет прав на сокет ${connection.socket}.`);
    throw error;
  }
}
export async function submitDeclaration(file, { key, note = '', by = '' } = {}) {
  const spec = JSON.parse(await fs.readFile(file, 'utf8'));
  const store = new ArtifactStore(path.join(cacheDir(), 'inputs'));
  const frozen = await freezeJob(spec, store, { base: path.dirname(path.resolve(file)) });
  const connection = await target();
  const result = await throughBridge(connection, () =>
    submitTarget(frozen.ref, store, connection, { key: key ?? frozen.ref.sha256, note, by }),
  );
  return { id: result.job.id, position: result.position, ref: frozen.ref };
}
export async function retryDeclaration(id, key, { note = '', by = '' } = {}) {
  if (!declarationId(id)) throw new Error('retry требует id самостоятельного задания stand-…');
  if (!key) throw new Error('Для повтора нужен requestKey');
  const connection = await target();
  const result = await throughBridge(connection, () =>
    requestTarget(connection, {
      method: 'POST',
      path: `/jobs/${id}/retry`,
      body: { key, note, by },
    }),
  );
  return { id: result.job.id, position: result.position, ref: result.job.ref };
}
export async function waitDeclaration(id, options = {}) {
  const connection = await target(),
    view = await throughBridge(connection, () => waitTarget(connection, id, options));
  let local = null,
    resultMode;
  const pngs = [];
  if (view.reason === 'final') {
    const mode = effectiveResultOptions(view.job, options);
    resultMode = mode.resultMode;
    local = await throughBridge(connection, () =>
      pullGraphResult(connection, view.job, path.join(cacheDir(), 'results', id), mode, { signal: options.signal }),
    );
    if (local) {
      const walk = async (dir) => {
        for (const item of await fs.readdir(dir, { withFileTypes: true })) {
          const file = path.join(dir, item.name);
          if (item.isDirectory()) await walk(file);
          else if (item.isFile() && file.endsWith('.png')) pngs.push(file);
        }
      };
      if (mode.images) await walk(local);
      try {
        const result = JSON.parse(await fs.readFile(path.join(local, 'result.json'), 'utf8'));
        view.summary = result.steps
          .map(
            (s) =>
              `Шаг ${s.step}: приёмка ${verdicts[s.result.verdict]}${
                s.result.checks.some((c) => c.status === 'failed')
                  ? `; провалены: ${s.result.checks
                      .filter((c) => c.status === 'failed')
                      .map((c) => c.name)
                      .join(', ')}`
                  : ''
              }`,
          )
          .join('\n');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return { view, local, pngs: pngs.sort(), gameShots: [], resultMode };
}
export async function cancelDeclaration(id) {
  const connection = await target();
  const result = await throughBridge(connection, () =>
    requestTarget(connection, { method: 'POST', path: `/jobs/${id}/cancel` }),
  );
  return { state: result.job.cancelRequested && result.job.state === 'running' ? 'cancelling' : result.job.state };
}
// Поиск может читать отдельный диспетчер без переключения маршрута выдачи.
export async function declarationHistory(query) {
  const unknown = {
    outcome: 'unknown',
    coverage: 'partial',
    jobs: [],
    scopes: [],
    reason: 'Запрос отклонён или источник истории недоступен. Не повторяйте выдачу.',
  };
  try {
    const file = process.env.TFC_STAND_HISTORY_TARGET;
    const connection = file ? JSON.parse(await fs.readFile(file, 'utf8')) : await target();
    const result = await requestTarget(
      connection,
      { method: 'POST', path: '/history', body: query },
      { signal: AbortSignal.timeout(12000) },
    );
    if (
      result?.historyVersion !== 1 ||
      !Array.isArray(result.jobs) ||
      !Array.isArray(result.scopes) ||
      !['found', 'not_found_verified', 'unknown'].includes(result.outcome)
    )
      return unknown;
    if (
      result.outcome === 'not_found_verified' &&
      (result.coverage !== 'complete' ||
        !result.scopes.length ||
        result.total !== 0 ||
        result.jobs.length ||
        result.cursor ||
        result.scopes.some(
          (s) => s.coverage !== 'complete' || !s.epoch || !s.identity?.sha256 || !s.boot || s.total !== 0,
        ) ||
        query.sources?.some((name) => !result.scopes.some((s) => s.source === name)))
    )
      return unknown;
    // Даже при ответе более нового сервера не пропускаем поля вне контракта метаданных.
    const fields = (
      'historyVersion outcome coverage reason scopes from to total conflict jobs cursor ' +
      'source boot epoch identity version sha256 role nodeId peer legacy skipped observedAt ' +
      'id name state verdict createdAt dev ref submission remoteId uncertain'
    ).split(' ');
    return JSON.parse(JSON.stringify(result, fields));
  } catch {
    return unknown;
  }
}
export const listDeclarations = async () => {
  const connection = await target();
  return throughBridge(connection, () => requestTarget(connection, { path: '/jobs' }));
};
export async function logDeclaration(id, { step, source = 'wrapper', tail = 80, grep = null } = {}) {
  const query = new URLSearchParams({
    tail: String(tail),
    stream: source === 'latest' ? 'latest' : source === 'client' ? 'stdout' : step ? 'stdout' : 'events',
  });
  if (step) query.set('step', step);
  const connection = await target();
  const result = await throughBridge(connection, () => requestTarget(connection, { path: `/jobs/${id}/log?${query}` }));
  const lines = grep ? result.lines.filter((line) => new RegExp(grep, 'i').test(line)) : result.lines;
  return { ...result, source, total: lines.length, lines };
}
function assignment(job) {
  if (job.uncertain) return 'Узел ' + job.binding?.nodeId + ' · исход неизвестен, сверять тот же ID';
  if (job.binding) return 'Узел ' + job.binding.nodeId;
  return job.state === 'queued' ? job.waiting : '';
}

export function declarationText({ view, local, resultMode }) {
  const job = view.job;
  return [
    `Задание ${job.id}: ${states[job.state] ?? job.state}; приёмка: ${verdicts[job.verdict] ?? 'ещё не завершена'}.`,
    `Закреплённое задание: SHA256 ${job.ref.sha256}.`,
    ...(assignment(job) ? [assignment(job)] : []),
    ...(job.stage ? [`Этап: ${job.stage}.`] : []),
    ...(job.state === 'queued' ? [`Место в очереди: ${view.position}.`] : []),
    ...(job.error ? [`Причина: ${job.error}`] : []),
    ...(view.summary ? [view.summary] : []),
    ...view.events.map((event) => `  ${event.seq}: ${event.stage}${event.step ? ` (${event.step})` : ''}`),
    ...(view.reason !== 'final'
      ? [`Ожидание: ${view.reason}. Продолжить: stand_wait id=${job.id} since=${view.seq}.`]
      : []),
    ...(local ? [`Результаты по шагам и паспорт: ${local}`, ...(resultMode ? [resultModeText(resultMode)] : [])] : []),
    ...(!local && resultMode === 'metadata' ? [resultModeText(resultMode)] : []),
  ].join('\n');
}
export function declarationsText(result) {
  return [
    result.identity
      ? `Самостоятельный worker ${result.identity.version}; SHA256 ${result.identity.sha256}.`
      : 'Самостоятельный worker недоступен: мост не получает его состояние.',
    ...(result.pool?.version === 1
      ? [
          'Пул · ревизия ' + result.pool.revision + (result.pool.paused ? ' · выдача приостановлена' : ''),
          ...result.pool.nodes.map((n) =>
            [
              n.nodeId,
              n.reason ?? 'Свободен',
              n.current,
              n.online
                ? 'CPU ' +
                  (n.cpu ?? '—') +
                  '% · доступно ' +
                  n.freeMiB +
                  ' МиБ · резерв ' +
                  n.reserveMiB +
                  ' МиБ · JVM до ' +
                  n.memoryMiB +
                  ' МиБ · ' +
                  n.profiles.join(', ')
                : 'нет связи',
            ]
              .filter(Boolean)
              .join(' · '),
          ),
        ]
      : []),
    result.current
      ? `Идёт ${result.current}.`
      : result.busy
        ? 'Стенд занят другим заданием.'
        : result.pool
          ? 'Нет активного задания.'
          : 'Стенд свободен.',
    ...result.jobs.map(
      (job) =>
        `${job.id} ${states[job.state] ?? job.state} ${verdicts[job.verdict] ?? ''} — ${job.note ?? ''}${assignment(job) ? ' · ' + assignment(job) : ''}`,
    ),
  ].join('\n');
}
