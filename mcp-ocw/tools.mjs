/**
 * Удалённый доступ к данным автономного OpenCode Worker (dev #517, ocw-mcp сервер).
 *
 * Источники данных — переиспользуем существующее:
 *   • прямой API воркера (OCW_URL/OCW_TOKEN или ~/.config/ocw/client.json) — живой ответ;
 *   • сервер сборки (TFC_PACK_URL/TFC_PACK_TOKEN) — трекер задач, сессии, вложения, снимок воркера —
 *     сохранённый результат, доступен даже когда воркер выключен;
 *   • опубликованный снимок воркера (GET /dev/worker) — сокращённый снимок, честно помечается.
 *
 * Поток «воркер → сервер сборки» (SessionChannel, /dev/worker/stream, /dev/worker/session) даёт
 * живые данные без входящего адреса у воркера и без публикации 127.0.0.1:8790 в интернет.
 */
import fs from 'node:fs';
import os from 'node:os';
import { cacheDirectory } from '../cache-directory.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { NICK } from '../mcp/env.mjs';
import { readSnapshot, readServer, readTasks, readDirectRecords } from '../ocw-read.mjs';
import { packServer } from '../pack-fetch.mjs';

const DEFAULT_OCW_URL = 'http://127.0.0.1:8790';
const OCW_CLIENT_CONFIG = process.env.OCW_CLIENT_CONFIG ?? path.join(os.homedir(), '.config/ocw/client.json');

/** Раскрыть секрет в ответах: токены и ключи не попадают к агенту. */
const SECRET = /(?:nvapi-|gh[pousr]_)[A-Za-z0-9_-]+/;
const TOKEN_PATTERN = /(?:OCW_TOKEN|TFC_PACK_TOKEN)=[A-Za-z0-9_-]+/g;
const maskSecret = (text) => {
  const t = String(text ?? '');
  // Сначала маскируем Known секретные префиксы
  let result = t.replace(SECRET, '[скрыто]');
  // Затем маскируем явные переменные окружения токенов
  result = result.replace(TOKEN_PATTERN, (match) => {
    const eqIdx = match.indexOf('=');
    if (eqIdx >= 0) {
      const prefix = match.slice(0, eqIdx + 1);
      return prefix + '[скрыто]';
    }
    return match;
  });
  return result;
};
const maskSecretsIn = (value) => {
  if (typeof value === 'string') return maskSecret(value);
  if (Array.isArray(value)) return value.map(maskSecretsIn);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskSecretsIn(v);
    return out;
  }
  return value;
};

/** Адрес и ключ API воркера: переменные окружения, клиентский файл, значение по умолчанию. */
function ocwClient() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(OCW_CLIENT_CONFIG, 'utf8'));
  } catch {
    saved = {};
  }
  return {
    url: (process.env.OCW_URL ?? saved.url ?? DEFAULT_OCW_URL).replace(/\/$/, ''),
    token: process.env.OCW_TOKEN ?? saved.token ?? null,
  };
}

/** Прямой запрос к API воркера: null — worker недостижим или нет ключа. */
async function callOcw(method, route, body) {
  const { url, token } = ocwClient();
  if (!token) return { error: 'Нет ключа worker: задай OCW_TOKEN или ~/.config/ocw/client.json', kind: 'no-key' };
  let response;
  try {
    response = await fetch(`${url}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return { error: `Worker недостижим (${url}): ${e.message}`, kind: 'unreachable' };
  }
  const out = await response.json().catch(() => ({}));
  if (!response.ok) {
    const status = response.status;
    // Различаем типы HTTP ошибок для чёткого сообщения
    if (status === 401 || status === 403) {
      return { error: `Отказ доступа к API воркера (HTTP ${status})`, kind: 'http', status };
    }
    if (status === 404) {
      return { error: `Запись очереди не найдена (HTTP 404)`, kind: 'http', status };
    }
    return { error: `HTTP ${status}`, kind: 'http', status };
  }
  return { data: out, kind: 'live' };
}

/** Запрос к серверу сборки (авторизованный, TFC_PACK_URL/TFC_PACK_TOKEN). */
async function readPublished(method, pathname, body) {
  const srv = readServer(packServer);
  if (!srv) throw new Error('нет адреса сервера сборки: TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc');
  if (srv.direct && pathname.startsWith('tasks')) return readTasks(srv, pathname);
  const res = await fetch(`${srv.url}/dev/${pathname}`, {
    redirect: 'error',
    method,
    headers: { Authorization: `Bearer ${srv.token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `${res.status} ${res.statusText}`);
  return out;
}

/** Снимок воркера с сервера публикации: сокращённый, честно помечается как снимок. */
function workerSnapshot() {
  return readSnapshot(packServer);
}

const ago = (t) => {
  if (!t) return '—';
  const m = Math.round((Date.now() - t) / 60_000);
  if (m < 60) return `${m} мин назад`;
  if (m < 48 * 60) return `${Math.round(m / 60)} ч назад`;
  return `${Math.round(m / 1440)} дн назад`;
};
const day = (t) => new Date(t).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });

const int = (description) => ({ type: 'integer', description });
const str = (description) => ({ type: 'string', description });
const flag = (description) => ({ type: 'boolean', description });

/** Преобразует результат callOcw в понятное текстовое сообщение. */
function callErrorKind(result) {
  if (!result) return 'worker и сервер сборки недоступны';
  const { error, kind, status } = result;
  if (kind === 'no-key') return `Нет ключа worker: задай OCW_TOKEN или ~/.config/ocw/client.json (${error})`;
  if (kind === 'unreachable') return `Worker недостижим: ${error}`;
  if (kind === 'http') {
    if (status === 401 || status === 403) return `Отказ доступа к API воркера (HTTP ${status})`;
    if (status === 404) return `Запись очереди не найдена (HTTP 404)`;
    return `Worker ответил ошибкой HTTP ${status}: ${error ?? '—'}`;
  }
  return error ?? 'неизвестная ошибка';
}

/** Свежесть снимка: когда опубликован и vivos ли данные. */
function snapshotFreshness(data) {
  const published = data?.publishedAt;
  const updated = data?.updatedAt;
  const now = Date.now();
  const ageMs = published ? now - published : null;
  const stale = ageMs !== null && ageMs > 90_000; // старше 90 с (1,5 мин)
  const ageText = ageMs !== null ? ago(published) : '—';
  return { publishedAt: published, publishedBy: data?.publishedBy, updatedAt: updated, age: ageText, stale };
}

/** Имя из источника — метаданные, а не идентичность машины MCP-клиента. */
function sourceHost(value) {
  const name = typeof value === 'string' ? maskSecret(value) : '';
  return /^[a-z0-9._-]{1,253}$/i.test(name) ? name : 'неизвестен (источник не передал корректное имя)';
}

/** Общее состояние воркера: живой ответ → снимок → честный отказ. */
async function directState() {
  const snap = maskSecretsIn(await workerSnapshot());
  if (!snap) throw Error('Снимок OCW недоступен или не опубликован. Локальная диагностика недоступна в этом режиме.');
  const fresh = snapshotFreshness(snap);
  return [
    'Источник: опубликованный снимок OCW (прямое чтение).',
    'Хост воркера: ' + sourceHost(snap.host),
    'Свежесть: ' + fresh.age + (fresh.stale ? ', снимок устарел' : ''),
    'Пауза: ' + (snap.paused === true ? 'включена' : snap.paused === false ? 'выключена' : 'неизвестна'),
    'Текущая запись снимка: ' + (snap.current ? JSON.stringify(snap.current) : 'не указана'),
    'Полные локальные попытки и диагностика демона здесь недоступны. Отсутствие current не подтверждает свободный слот.',
  ].join('\n');
}
async function directQueue(args) {
  const srv = readServer(packServer);
  const [tasksResult, snapshot] = await Promise.all([
    readTasks(srv, 'tasks?status=queued&order=queue').then(
      (x) => ({ data: x }),
      (error) => ({ error }),
    ),
    workerSnapshot(),
  ]);
  const sections = ['Источник: TaskService и опубликованный снимок OCW. Локальный демон не запрашивается.'];
  if (tasksResult.error)
    sections.push('Очередь TaskService недоступна: ' + flat(maskSecret(tasksResult.error.message)));
  else {
    const rows = maskSecretsIn(tasksResult.data.tasks);
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : rows.length;
    sections.push(
      'Очередь TaskService (полученная страница, полнота очереди не подтверждена): ' +
        rows
          .slice(offset, offset + limit)
          .map(
            (t) =>
              'taskRef=' +
              JSON.stringify(t.taskRef) +
              ' project=' +
              flat(t.project ?? '—') +
              ' devId=' +
              t.id +
              ' status=' +
              flat(t.status) +
              ' «' +
              flat(t.title ?? '') +
              '»',
          )
          .join('; '),
    );
  }
  if (!snapshot) sections.push('Снимок OCW недоступен. Назначения Worker неизвестны.');
  else {
    const snap = maskSecretsIn(snapshot),
      fresh = snapshotFreshness(snap);
    sections.push(
      'Снимок Worker (' +
        fresh.age +
        (fresh.stale ? ', устарел' : '') +
        '): current=' +
        JSON.stringify(snap.current ?? null) +
        '; waiting=' +
        JSON.stringify(snap.waiting ?? []),
    );
  }
  sections.push(
    'TaskRef обозначает карточку сервиса задач. QueueId обозначает запись Worker. Соответствие между ними и расхождения не определены без точной привязки проекта и постановки.',
  );
  return sections.join(' | ');
}
async function ocwState() {
  if (readServer(packServer)?.direct) return directState();
  const live = await callOcw('GET', '/status');
  if (live.kind === 'live') {
    const data = maskSecretsIn(live.data);
    const running = data.running;
    const lines = [
      'Воркер доступен (живой ответ API).',
      `Хост воркера (API): ${sourceHost(data.host)}`,
      `Хост MCP-клиента: ${sourceHost(os.hostname())}`,
      `Связь: живая, обновлена ${day(Date.now())}.`,
      `Пауза: ${data.paused ? 'да' : 'нет'}${data.stopping ? ' (останавливается)' : ''}.`,
      `Ошибка API: ${data.error ?? 'нет'}.`,
      `Ресурсы: ${data.resources?.mode ?? '—'} — ${data.resources?.reason ?? '—'}${
        data.resources?.availableMiB !== undefined ? `, свободно ${data.resources.availableMiB} MiB` : ''
      }`,
      `Модель: ${data.model?.model ?? '—'}${
        data.model?.selection ? ` (тир ${data.model.selection?.tier ?? '—'})` : ''
      }, готова: ${data.model?.modelReady === true ? 'да' : 'нет'}.`,
    ];
    if (running) {
      const attempt = running.attempts?.at(-1) ?? {};
      lines.push(
        '',
        `Текущая задача: dev #${running.devId} (очередь ${running.id}, статус ${running.status})`,
        `  ветка: ${running.branch ?? '—'}, попытка ${attempt.number ?? '—'}`,
        `  запущена: ${day(running.startedAt)}${attempt.startedAt ? `, попытка с ${day(attempt.startedAt)}` : ''}`,
        `  активная команда: ${data.current?.command ? data.current.command.command : '—'}`,
      );
    } else {
      lines.push('', 'Текущая задачи нет — воркер свободен (или между задачами).');
    }
    const waiting = (data.waiting ?? []).length;
    lines.push(`Ожидают в очереди: ${typeof data.waiting === 'number' ? data.waiting : waiting}.`);
    return lines.join('\n');
  }
  // Живой ответ недоступен — снимок на сервере публикации.
  const snap = await workerSnapshot();
  if (snap) {
    const fresh = snapshotFreshness(snap);
    const cur = snap.current;
    const lines = [
      'Воркер не отвечает напрямую — показан опубликованный снимок состояния (сокращённый).',
      `Хост воркера (снимок): ${sourceHost(snap.host)}`,
      `Хост MCP-клиента: ${sourceHost(os.hostname())}`,
      `Опубликовано: ${fresh.age}${fresh.stale ? ' — снимок устарел, данные могут быть неточными' : ''}.`,
      `Пауза: ${snap.paused ? 'да' : 'нет'}.`,
      `Ошибка синхронизации снимка: ${snap.syncError ?? 'нет'}.`,
      `Ресурсы: ${snap.resources?.mode ?? '—'} — ${snap.resources?.reason ?? '—'}`,
      `Модель: ${snap.model ?? '—'}, готова: ${snap.modelReady === true ? 'да' : 'нет'}.`,
    ];
    if (cur) {
      lines.push(
        '',
        `Текущая в снимке: dev #${cur.devId} (очередь ${cur.queueId}, попытка ${cur.attempt?.number}, статус ${cur.status})`,
        `  ветка: ${cur.attempt?.branch ?? '—'}, запущена: ${day(cur.startedAt)}`,
      );
    } else {
      lines.push('', 'Текущей задачи в снимке нет — воркер свободен или снимок не publikовался.');
    }
    lines.push(
      '',
      'Недоступный или устаревший воркер не считается свободным: полные попытки и живые команды недоступны без связи с API.',
    );
    return lines.join('\n');
  }
  throw new Error(callErrorKind(live) + '. Снимок на сервере публикации тоже не опубликован.');
}

/** Нормализовать номер dev-задачи из разных форм ответа. */
function devIdOf(value) {
  const id = Number(value?.devId ?? value?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Плоская строка для однострочного ответа. */
const flat = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/** Записи воркера из живого API: активные задачи по devId. */
function liveTaskMap(data) {
  const map = new Map();
  if (!Array.isArray(data)) return map;
  for (const task of data) {
    const devId = devIdOf(task);
    if (!devId) continue;
    const current = map.get(devId);
    if (!current || (task.createdAt ?? 0) > (current.createdAt ?? 0)) map.set(devId, task);
  }
  return map;
}

/** Записи снимка по devId: текущая и ожидающие. */
function snapshotTaskMap(snapshot) {
  const map = new Map();
  for (const task of [snapshot?.current, ...(snapshot?.waiting ?? [])]) {
    const devId = devIdOf(task);
    if (devId && !map.has(devId)) map.set(devId, task);
  }
  return map;
}

/** Короткое представление записи очереди воркера. */
function workerEntry(task, liveTasks) {
  const devId = devIdOf(task);
  const live = liveTasks.get(devId);
  const queueId = task?.queueId ?? task?.id ?? live?.id ?? '—';
  const project = task?.project ?? live?.project ?? '—';
  const status = task?.status ?? live?.status ?? '—';
  const reason = task?.reason ?? task?.error ?? live?.reason ?? live?.error;
  return `queueId=${queueId} devId=${devId ?? '—'} project=${project} status=${status}${
    reason ? ` reason=${flat(reason)}` : ''
  }`;
}

/**
 * Очередь воркера из dev-трекера и её сверка со снимком воркера.
 * Порядок и позиции всегда берутся из GET /dev/tasks?order=queue.
 */
async function ocwQueue(args = {}) {
  if (readServer(packServer)?.direct) return directQueue(args);
  const [trackerResult, liveStatus, liveTasksResult, snapshot] = await Promise.all([
    readPublished('GET', 'tasks?status=queued&order=queue').then(
      (data) => ({ ok: true, data }),
      (error) => ({
        ok: false,
        error:
          error?.name === 'TypeError'
            ? `сервер публикации недоступен (${error?.message ?? 'сетевая ошибка'})`
            : (error?.message ?? String(error)),
      }),
    ),
    callOcw('GET', '/status'),
    callOcw('GET', '/tasks?status=pending,blocked,running'),
    workerSnapshot(),
  ]);

  const trackerTasks = trackerResult.ok ? (trackerResult.data?.tasks ?? []) : [];
  const safeTrackerTasks = maskSecretsIn(trackerTasks);
  const safeLiveStatus = maskSecretsIn(liveStatus?.data);
  const liveTasks = liveTaskMap(maskSecretsIn(liveTasksResult?.data));
  const safeSnapshot = maskSecretsIn(snapshot);
  const snapshotTasks = snapshotTaskMap(safeSnapshot);

  const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : trackerTasks.length;
  const page = safeTrackerTasks.slice(offset, offset + limit);
  const sections = [];

  if (!trackerResult.ok) {
    sections.push(`Очередь трекера недоступна: ${flat(trackerResult.error)}`);
  } else {
    const items = page.map((task, index) => {
      const devId = devIdOf(task);
      const live = liveTasks.get(devId);
      const snap = snapshotTasks.get(devId);
      const queueId = task.queueId ?? task.queue_id ?? live?.id ?? snap?.queueId ?? '—';
      const project = task.project ?? live?.project ?? '—';
      const queuedAt = task.queuedAt ?? task.queued_at;
      return `position=${offset + index + 1} project=${flat(project)} devId=${devId ?? '—'} queueId=${flat(
        queueId,
      )} status=${flat(task.status ?? live?.status ?? '—')} «${flat(task.title ?? 'без названия')}» queuedAt=${
        queuedAt ? `${day(queuedAt)} (${ago(queuedAt)})` : '—'
      }`;
    });
    sections.push(
      `Очередь трекера (сохранённый результат сервиса задач, порядок очереди): всего=${safeTrackerTasks.length}${
        offset || limit !== safeTrackerTasks.length ? ` показано=${page.length} offset=${offset}` : ''
      }${items.length ? `; ${items.join('; ')}` : safeTrackerTasks.length ? '; в запрошенном диапазоне задач нет' : '; очередь пуста'}`,
    );
  }

  const liveRunning = safeLiveStatus?.running;
  const liveActive = liveStatus?.kind === 'live' && liveTasksResult?.kind === 'live';
  if (liveActive) {
    const current = liveRunning ? workerEntry(liveRunning, liveTasks) : 'current отсутствует';
    const liveWaiting = [...liveTasks.values()].filter((task) => ['pending', 'blocked'].includes(task.status));
    const liveWaitingCount = Number.isInteger(safeLiveStatus?.waiting) ? safeLiveStatus.waiting : liveWaiting.length;
    sections.push(
      `Живой ответ API воркера: current=${current}; waiting=${liveWaitingCount}${
        liveWaiting.length ? `: ${liveWaiting.map((task) => workerEntry(task, liveTasks)).join('; ')}` : ''
      }`,
    );
  } else {
    const reason = liveStatus?.kind !== 'live' ? callErrorKind(liveStatus) : callErrorKind(liveTasksResult);
    sections.push(`Живой ответ API воркера недоступен: ${flat(reason)}`);
  }

  if (safeSnapshot) {
    const fresh = snapshotFreshness(safeSnapshot);
    const current = safeSnapshot.current ? workerEntry(safeSnapshot.current, liveTasks) : 'current отсутствует';
    const waiting = (safeSnapshot.waiting ?? []).map((task) => workerEntry(task, liveTasks));
    sections.push(
      `Снимок воркера (опубликован ${fresh.age}${fresh.stale ? ', снимок устарел' : ''}): current=${current}${
        waiting.length ? `; waiting=${waiting.join('; ')}` : '; waiting отсутствуют'
      }`,
    );
  } else {
    sections.push('Снимок воркера недоступен или не опубликован');
  }

  if (trackerResult.ok && safeSnapshot) {
    const trackerIds = new Set(safeTrackerTasks.map(devIdOf).filter(Boolean));
    const waitingIds = new Set((safeSnapshot.waiting ?? []).map(devIdOf).filter(Boolean));
    const currentId = devIdOf(safeSnapshot.current);
    const trackerMissing = safeTrackerTasks.filter((task) => {
      const devId = devIdOf(task);
      return devId && !waitingIds.has(devId) && devId !== currentId;
    });
    const snapshotMissing = (safeSnapshot.waiting ?? []).filter((task) => !trackerIds.has(devIdOf(task)));
    const currentMissing = currentId && !trackerIds.has(currentId) ? [safeSnapshot.current] : [];
    const names = (tasks) =>
      tasks.map((task) => `devId=${devIdOf(task) ?? '—'} queueId=${task.queueId ?? '—'}`).join(', ') || 'нет';
    sections.push(
      `Расхождения со снимком: в трекере, но не в снимке (воркер ещё не забрал)=${names(
        trackerMissing,
      )}; в ожидании снимка, но не в трекере=${names(snapshotMissing)}; current снимка вне queued трекера=${names(
        currentMissing,
      )}`,
    );
  } else if (trackerResult.ok) {
    sections.push('Расхождения со снимком не определены: снимок воркера недоступен');
  }

  return sections.join(' | ');
}

/** Попытка записи воркера в общем виде: номер, исход, причина, длительность, ошибка, даты. */
function attemptOf(raw) {
  const startedAt = raw?.startedAt ?? null;
  const finishedAt = raw?.finishedAt ?? null;
  const durationMs = Number.isFinite(raw?.durationMs)
    ? raw.durationMs
    : startedAt && finishedAt
      ? finishedAt - startedAt
      : null;
  return {
    number: Number.isInteger(raw?.number) ? raw.number : null,
    outcome: raw?.outcome ?? null,
    reason: raw?.reason ?? null,
    durationMs,
    error: raw?.error ?? null,
    startedAt,
    finishedAt,
  };
}

/** Запись очереди воркера в общем виде: поля пустыми не затираются при слиянии источников. */
function queueRecord(queueId, order) {
  return {
    queueId,
    order,
    devId: null,
    project: null,
    status: null,
    createdAt: null,
    error: null,
    attempts: new Map(),
    live: false,
    snapshot: false,
  };
}

/** Дописать пустые поля записи или попытки: живые данные приоритетнее снимка. */
function fillEmpty(target, patch) {
  for (const [k, v] of Object.entries(patch)) if (target[k] === null || target[k] === undefined) target[k] = v;
}

/**
 * Поиск и история записей воркера: по номеру dev-задачи и/или проекту.
 *
 * Источники (по приоритету достоверности):
 *   • живой ответ API воркера — GET /tasks без параметра status: все записи со всеми попытками,
 *     полная история записей воркера (не ограничена снимком);
 *   • снимок воркера — завершённые попытки, которых нет в живом ответе, и честный запасной
 *     вариант, когда воркер выключен (ограничение — последние ~30 попыток);
 *   • dev-трекер на сервере публикации — связанная dev-задача (название, статус, исполнитель, ветка).
 */
async function ocwFind(args = {}) {
  if (readServer(packServer)?.direct) return readDirectRecords(packServer, args, false);
  const devId = Number.isInteger(args.devId) && args.devId > 0 ? args.devId : null;
  const project = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : null;
  const status = typeof args.status === 'string' && args.status.trim() ? args.status.trim().toLowerCase() : null;
  const outcome = typeof args.outcome === 'string' && args.outcome.trim() ? args.outcome.trim().toLowerCase() : null;
  const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : 50;

  const [live, snapshot] = await Promise.all([callOcw('GET', '/tasks'), workerSnapshot()]);

  const records = new Map();
  const get = (queueId, order = Infinity) => {
    if (!queueId) return null;
    let rec = records.get(queueId);
    if (!rec) {
      rec = queueRecord(queueId, order);
      records.set(queueId, rec);
    }
    return rec;
  };
  const addAttempt = (rec, attempt) => {
    const key = attempt.number ?? `без-номера-${rec.attempts.size}`;
    const prev = rec.attempts.get(key);
    if (prev) fillEmpty(prev, attempt);
    else rec.attempts.set(key, attempt);
  };

  // Живой ответ API воркера — полная история записей со всеми попытками (порядок — очередь трекера)
  const liveTasks = live?.kind === 'live' && Array.isArray(live.data) ? maskSecretsIn(live.data) : [];
  liveTasks.forEach((task, index) => {
    const rec = get(task?.id, index);
    if (!rec) return;
    rec.live = true;
    fillEmpty(rec, {
      devId: devIdOf(task),
      project: task?.project ?? null,
      status: task?.status ?? null,
      createdAt: task?.createdAt ?? null,
      error: task?.error ?? null,
    });
    for (const raw of Array.isArray(task?.attempts) ? task.attempts : []) addAttempt(rec, attemptOf(raw));
  });

  // Снимок воркера — завершённые попытки (в том числе отсутствующие в живом ответе) и текущая запись
  const snap = maskSecretsIn(snapshot);
  let snapshotAttempts = 0;
  const snapshotOnly = new Set();
  if (snap) {
    for (const entry of Array.isArray(snap.history) ? snap.history : []) {
      const rec = get(entry?.queueId);
      if (!rec) continue;
      if (!rec.live) snapshotOnly.add(rec.queueId);
      rec.snapshot = true;
      fillEmpty(rec, { devId: devIdOf(entry) });
      const before = rec.attempts.size;
      addAttempt(rec, attemptOf(entry));
      if (rec.attempts.size > before) snapshotAttempts += 1;
    }
    for (const entry of [snap.current, ...(Array.isArray(snap.waiting) ? snap.waiting : [])]) {
      if (!entry) continue;
      const rec = get(entry.queueId);
      if (!rec) continue;
      rec.snapshot = true;
      if (!rec.live) snapshotOnly.add(rec.queueId);
      fillEmpty(rec, {
        devId: devIdOf(entry),
        status: entry.status ?? null,
        createdAt: entry.createdAt ?? null,
      });
      if (Number.isInteger(entry.attempt?.number))
        addAttempt(rec, attemptOf({ number: entry.attempt.number, startedAt: entry.attempt.startedAt ?? null }));
    }
  }

  // Фильтры: devId — точно, project — вхождение без учёта регистра, status и outcome — по значению
  const found = [];
  for (const rec of records.values()) {
    if (devId && rec.devId !== devId) continue;
    if (
      project &&
      !String(rec.project ?? '')
        .toLowerCase()
        .includes(project.toLowerCase())
    )
      continue;
    if (status && String(rec.status ?? '').toLowerCase() !== status) continue;
    const all = [...rec.attempts.values()].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    const attempts = outcome ? all.filter((a) => String(a.outcome ?? '').toLowerCase() === outcome) : all;
    if (outcome && !attempts.length) continue;
    found.push({ rec, attempts, total: all.length });
  }
  // Порядок — очередь трекера (живой ответ /tasks уже отсортирован по queue_at из трекера),
  // записи только из снимка — после них, по свежести последней попытки
  const stamp = ({ rec, attempts }) =>
    rec.createdAt ?? Math.max(0, ...attempts.map((a) => a.finishedAt ?? a.startedAt ?? 0));
  found.sort((a, b) => {
    if (a.rec.live !== b.rec.live) return a.rec.live ? -1 : 1;
    if (a.rec.live) return a.rec.order - b.rec.order;
    return stamp(b) - stamp(a) || (a.rec.queueId < b.rec.queueId ? -1 : 1);
  });

  const page = found.slice(offset, offset + limit);

  // Связанные dev-задачи из трекера (сохранённый результат сервера сборки) — точечно по номерам
  const devIds = [...new Set(page.map(({ rec }) => rec.devId).filter(Boolean))];
  const devTasks = new Map();
  const devErrors = [];
  if (!readServer(packServer)) {
    devErrors.push('нет адреса сервера сборки: нужны TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc');
  } else {
    await Promise.all(
      devIds.map(async (id) => {
        try {
          const data = await readPublished('GET', `tasks/${id}?notes=1`);
          if (data?.task) devTasks.set(Number(data.task.id), data.task);
        } catch (e) {
          const message = flat(e?.message ?? String(e));
          // Отсутствующая задача — не сбой доступа: её просто нет в трекере
          if (!/нет задачи/i.test(message)) devErrors.push(`dev#${id}: ${message}`);
        }
      }),
    );
  }

  const short = (value, max = 240) => {
    const text = flat(value);
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };
  const attemptText = (a) =>
    `#${a.number ?? '—'} outcome=${a.outcome ?? (a.finishedAt ? 'незавершена' : 'выполняется')} reason=${short(a.reason) || '—'} durationMs=${
      a.durationMs ?? '—'
    } error=${short(a.error) || '—'} startedAt=${a.startedAt ? day(a.startedAt) : '—'} finishedAt=${
      a.finishedAt ? day(a.finishedAt) : '—'
    }`;

  const sections = [];
  sections.push(
    live?.kind === 'live'
      ? `Живой ответ API воркера (GET /tasks, все статусы): записей=${liveTasks.length} — полная история записей воркера`
      : `Живой ответ API воркера недоступен: ${flat(callErrorKind(live))} — полная история недоступна, показан только снимок воркера (неполная история: последние ~30 попыток)`,
  );
  if (snap) {
    const fresh = snapshotFreshness(snap);
    sections.push(
      `Снимок воркера (${fresh.age}${fresh.stale ? ', снимок устарел' : ''}): попыток добавлено=${snapshotAttempts}, записей только из снимка=${snapshotOnly.size} — снимок хранит только попытки, поэтому у таких записей статус и проект неизвестны`,
    );
  } else {
    sections.push('Снимок воркера недоступен: сервер публикации без адреса/ключа или снимок не опубликован');
  }
  sections.push(
    devErrors.length
      ? `Сохранённый результат сервиса задач: ошибки чтения — ${devErrors.join('; ')}`
      : `Сохранённый результат сервиса задач: связанных dev-задач прочитано=${devTasks.size}`,
  );

  if (!page.length) {
    sections.push(
      `Записей воркера по фильтру (devId=${devId ?? 'любой'} project=${project ?? 'любой'} status=${status ?? 'любой'} outcome=${
        outcome ?? 'любой'
      }) не найдено; всего по фильтру=${found.length}`,
    );
    return sections.join(' | ');
  }

  let linked = 0;
  for (const { rec, attempts, total } of page) {
    const dev = rec.devId ? devTasks.get(rec.devId) : null;
    if (dev) linked += 1;
    const devText = dev
      ? `dev#${dev.id} «${short(dev.title, 120) || 'без названия'}» devStatus=${dev.status ?? '—'} assignee=${dev.assignee ?? '—'} branch=${dev.branch ?? '—'}`
      : rec.devId
        ? `dev#${rec.devId} (в трекере не найдена)`
        : 'dev-задача неизвестна';
    const source = rec.live ? 'живой ответ API' : 'снимок воркера';
    sections.push(
      `Запись queueId=${rec.queueId} devId=${rec.devId ?? '—'} project=${rec.project ?? '—'} status=${
        rec.status ?? 'неизвестно'
      } createdAt=${rec.createdAt ? `${day(rec.createdAt)} (${ago(rec.createdAt)})` : '—'} источник=${source}${
        rec.error ? ` error=${short(rec.error)}` : ''
      } | ${devText} | Попытки (${attempts.length}${attempts.length !== total ? ` из ${total}` : ''}): ${attempts
        .map(attemptText)
        .join('; ')}`,
    );
  }
  sections.push(
    `Найдено записей=${found.length}, показано=${page.length} (offset=${offset}, limit=${limit})${
      found.length > offset + limit ? `; ещё ${found.length - offset - limit} — offset=${offset + limit}` : ''
    }; связанных dev-задач найдено=${linked}`,
  );
  return sections.join(' | ');
}

// ------------------------------------------------------------------ диагностика и ошибки

/** Текст в одну строку, обрезанный до нужной длины. */
const clip = (value, max = 240) => {
  const text = flat(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** Пустое значение — «—», иначе само значение. */
const dash = (value) => (value === null || value === undefined || value === '' ? '—' : value);

/** Попытка неуспешна: всё, кроме успешного завершения и текущего выполнения. */
const isUnsuccessful = (outcome, reason) => {
  const o = String(outcome ?? '')
    .trim()
    .toLowerCase();
  const r = String(reason ?? '')
    .trim()
    .toLowerCase();
  if (!o && !r) return false;
  if (o === 'running' && !r) return false;
  if (o === 'completed' && (!r || r === 'completed')) return false;
  return true;
};

/** Дата и время события; пусто — «—». */
const when = (t) => (t ? `${day(t)} (${ago(t)})` : '—');

/** Компактный дамп объекта: все поля на месте, длинные значения обрезаны. */
const dump = (value, max = 200) => {
  if (value === null || value === undefined) return '—';
  if (typeof value !== 'object') return clip(value, max) || '—';
  if (Array.isArray(value)) return value.length ? `[${value.map((v) => dump(v, 80)).join(', ')}]` : '[]';
  const keys = Object.keys(value);
  if (!keys.length) return '{}';
  return keys.map((key) => `${key}=${dump(value[key], max)}`).join(' ');
};

/** Сетевая ошибка попытки: операция, адрес, статус, код и сообщение причины. */
const networkText = (network) => {
  if (!network || typeof network !== 'object') return 'нет';
  const cause = network.cause ?? {};
  return [
    `operation=${dash(network.operation)}`,
    `endpoint=${dash(network.endpoint)}`,
    `status=${dash(network.status)}`,
    `durationMs=${dash(network.durationMs)}`,
    `at=${when(network.at)}`,
    `cause.code=${dash(cause.code)}`,
    `cause.message=${clip(cause.message, 200) || '—'}`,
  ].join(' ');
};

/** Восстановление: продолжение сессии в следующей попытке. */
const recoveryText = (recovery) => {
  if (!recovery || typeof recovery !== 'object') return 'нет';
  return [
    `sessionId=${dash(recovery.sessionId)}`,
    `worktree=${dash(recovery.worktree)}`,
    `branch=${dash(recovery.branch)}`,
    `base=${dash(recovery.base)}`,
    `from=${dash(recovery.from)}`,
  ].join(' ');
};

/** Очистка: архив отменённой попытки, HEAD и ref. */
const cleanupText = (cleanup) => {
  if (!cleanup || typeof cleanup !== 'object') return 'нет';
  return [
    `removed=${dash(cleanup.removed)}`,
    `alreadyRemoved=${dash(cleanup.alreadyRemoved)}`,
    `archive=${dash(cleanup.archive)}`,
    `head=${dash(cleanup.head)}`,
    `ref=${dash(cleanup.ref)}`,
  ].join(' ');
};

/** Артефакты попытки: имя, размер, время. */
const artifactsText = (artifacts) =>
  Array.isArray(artifacts) && artifacts.length
    ? artifacts.map((a) => `${dash(a?.name)}(${dash(a?.bytes)} Б, ${when(a?.at)})`).join(', ')
    : 'нет';

/** Последний полезный шаг: стадия, событие, статус, инструмент, подробность. */
const usefulText = (step) => {
  if (!step || typeof step !== 'object') return 'нет';
  return [
    `at=${when(step.at)}`,
    `stage=${dash(step.stage)}`,
    `event=${dash(step.event)}`,
    `status=${dash(step.status)}`,
    `tool=${dash(step.tool)}`,
    `detail=${clip(step.detail, 240) || '—'}`,
  ].join(' ');
};

/** Последний вызов инструмента. */
const toolText = (tool) => {
  if (!tool || typeof tool !== 'object') return 'нет';
  return [
    `at=${when(tool.at)}`,
    `name=${dash(tool.name)}`,
    `status=${dash(tool.status)}`,
    `title=${clip(tool.title, 200) || '—'}`,
  ].join(' ');
};

/** Признаки зацикливания: подпись, повторы, причина, этап. */
const loopText = (loop) => {
  if (!loop || typeof loop !== 'object') return 'нет';
  const parts = [`detected=${dash(loop.detected)}`, `repeats=${dash(loop.repeats)}`];
  if (loop.signature) parts.push(`signature=${clip(loop.signature, 200)}`);
  if (loop.reason) parts.push(`reason=${clip(loop.reason, 300)}`);
  if (loop.stage) parts.push(`stage=${dash(loop.stage)}`);
  if (loop.detail) parts.push(`detail=${clip(loop.detail, 200)}`);
  if (Array.isArray(loop.attempts) && loop.attempts.length) parts.push(`attempts=${loop.attempts.join(',')}`);
  if (loop.endpoint) parts.push(`endpoint=${dash(loop.endpoint)}`);
  if (loop.status !== undefined && loop.status !== null) parts.push(`status=${dash(loop.status)}`);
  if (loop.cause) parts.push(`cause=${dump(loop.cause, 160)}`);
  if (loop.firstAt) parts.push(`firstAt=${when(loop.firstAt)}`);
  if (loop.lastAt) parts.push(`lastAt=${when(loop.lastAt)}`);
  return parts.join(' ');
};

/** Попытка целиком: все поля ответа API диагностики. */
const attemptText = (attempt) => {
  const a = attempt ?? {};
  const journal = Array.isArray(a.journal) ? a.journal : [];
  const lastError = journal.filter((e) => e?.status === 'error').at(-1);
  return [
    `#${dash(a.number)}`,
    `unit=${dash(a.unit)}`,
    `branch=${dash(a.branch)}`,
    `worktree=${dash(a.worktree)}`,
    `startedAt=${when(a.startedAt)}`,
    `finishedAt=${when(a.finishedAt)}`,
    `durationMs=${dash(a.durationMs)}`,
    `activeMs=${dash(a.activeMs)}`,
    `outcome=${dash(a.outcome)}`,
    `reason=${dash(a.reason)}`,
    `error=${clip(a.error, 300) || '—'}`,
    `result=${dump(a.result, 240)}`,
    `steps=${dash(a.steps)}`,
    `toolCalls=${dash(a.toolCalls)}`,
    `sessionId=${dash(a.sessionId)}`,
    `lastUsefulStep=${usefulText(a.lastUsefulStep)}`,
    `lastTool=${toolText(a.lastTool)}`,
    `network=${networkText(a.network)}`,
    `artifacts=${artifactsText(a.artifacts)}`,
    `recovery=${recoveryText(a.recovery)}`,
    `cleanup=${cleanupText(a.cleanup)}`,
    `journal=${journal.length}${lastError ? `, последняя ошибка: ${clip(lastError.detail ?? lastError.error?.message, 200)}` : ''}`,
  ].join(' ');
};

/** Активная команда текущей попытки. */
const currentText = (current) => {
  if (!current) return 'нет';
  const command = current.command ?? {};
  return [
    `attempt=${dash(current.number)}`,
    `unit=${dash(current.unit)}`,
    `branch=${dash(current.branch)}`,
    `worktree=${dash(current.worktree)}`,
    `startedAt=${when(current.startedAt)}`,
    `pid=${dash(command.pid)}`,
    `command=${clip(command.command, 300) || '—'}`,
    `state=${dash(command.state)}`,
    `subState=${dash(command.subState)}`,
  ].join(' ');
};

/** Связанные worktree всех проектов воркера. */
const worktreesText = (worktrees) =>
  Array.isArray(worktrees) && worktrees.length
    ? worktrees
        .map(
          (w) =>
            `${dash(w?.project)}:${dash(w?.path)} branch=${dash(w?.branch)} head=${dash(w?.head)} repo=${dash(w?.repo)}`,
        )
        .join('; ')
    : 'нет';

/** Задача очереди: статус, итог, зацикливание, даты. */
const taskText = (task) => {
  const t = task ?? {};
  return [
    `id=${dash(t.id)}`,
    `devId=${dash(t.devId)}`,
    `project=${dash(t.project)}`,
    `status=${dash(t.status)}`,
    `error=${clip(t.error, 300) || '—'}`,
    `result=${dump(t.result, 240)}`,
    `loop=${loopText(t.loop)}`,
    `createdAt=${when(t.createdAt)}`,
    `startedAt=${when(t.startedAt)}`,
    `finishedAt=${when(t.finishedAt)}`,
    `cleanupError=${clip(t.cleanupError, 200) || '—'}`,
  ].join(' ');
};

/** Связанная dev-задача: статус, исполнитель, ветка, чек-лист, адрес. */
const devText = (dev) => {
  if (!dev) return 'нет';
  if (dev.error) return `id=${dash(dev.id)} error=${clip(dev.error, 200)}`;
  const checklist = dev.checklist ? `${dash(dev.checklist.done)}/${dash(dev.checklist.total)}` : '—';
  return [
    `id=${dash(dev.id)}`,
    `status=${dash(dev.status)}`,
    `assignee=${dash(dev.assignee)}`,
    `branch=${dash(dev.branch)}`,
    `checklist=${checklist}`,
    `title=${clip(dev.title, 120) || '—'}`,
    `url=${dash(dev.url)}`,
  ].join(' ');
};

/** Номера dev-задач, упомянутые в тексте: #123 и task=123. */
const taskRefs = (text) => {
  const out = new Set();
  const source = String(text ?? '');
  for (const match of source.matchAll(/#(\d{2,4})\b/g)) out.add(Number(match[1]));
  for (const match of source.matchAll(/task=(\d{2,4})\b/g)) out.add(Number(match[1]));
  return out;
};

/** Фрагмент текста вокруг упоминания задачи. */
const refContext = (text, id) => {
  const source = String(text ?? '');
  const index = source.search(new RegExp(`(?:#|task=)${id}\\b`));
  if (index < 0) return '';
  return clip(source.slice(Math.max(0, index - 80), index + 120), 240);
};

/** Похоже на сбой: в названии задачи или в упоминании есть слова про ошибку. */
const ERROR_WORDS = /ошиб|error|сбой|пад|oom|таймаут|крэш|crash|не состоял|не запуст/i;

/**
 * Связанные dev-задачи: упоминания в журнале трекера и в результате попытки.
 * Задача об ошибке помечается, если в её названии или в самом упоминании есть слова про сбой.
 */
async function relatedTasks(devId, diagnosis) {
  const found = new Map();
  const site = 'https://tfc-plans-fd2c.web.app/dev';
  let notes = [];
  let links = [];
  let trackerError = null;
  try {
    const data = await readPublished('GET', `tasks/${devId}?notes=20`);
    notes = Array.isArray(data?.notes) ? data.notes : [];
    links = Array.isArray(data?.links) ? data.links : [];
  } catch (e) {
    trackerError = flat(e?.message ?? String(e));
  }
  for (const link of links) {
    const target = link?.target ?? {};
    if (target.type !== 'task' || !Number.isInteger(target.task) || target.task === devId) continue;
    const snippet = clip(link?.source?.label ?? '', 200);
    found.set(target.task, {
      id: target.task,
      label: target.label ?? '—',
      status: target.status ?? '—',
      snippet,
      errorish: ERROR_WORDS.test(`${target.label ?? ''} ${snippet}`),
    });
  }
  const texts = [
    ...notes.map((n) => n?.text ?? ''),
    diagnosis?.task?.result?.result ?? '',
    ...(diagnosis?.attempts ?? []).map((a) => `${a?.result?.result ?? ''} ${a?.error ?? ''}`),
  ];
  for (const text of texts) {
    for (const id of taskRefs(text)) {
      if (id === devId || found.has(id)) continue;
      found.set(id, {
        id,
        label: '—',
        status: '—',
        snippet: refContext(text, id),
        errorish: ERROR_WORDS.test(text),
      });
    }
  }
  const list = [...found.values()];
  const text = list.length
    ? list
        .map(
          (t) =>
            `dev#${t.id} «${clip(t.label, 120)}» status=${t.status} url=${site}?task=${t.id}${
              t.errorish ? ' — задача об ошибке' : ''
            }${t.snippet ? ` — упоминание: ${t.snippet}` : ''}`,
        )
        .join('; ')
    : 'нет';
  return { text, trackerError, count: list.length };
}

/**
 * Диагностика выбранной записи очереди: все поля живого ответа API воркера.
 * Без связи с API — сокращённый снимок воркера и честное предупреждение о неполноте.
 */
async function ocwDiagnose(args = {}) {
  if (readServer(packServer)?.direct) return readDirectRecords(packServer, args);
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('Нужен id — идентификатор записи очереди воркера');
  const live = await callOcw('GET', `/tasks/${encodeURIComponent(id)}/diagnose`);
  if (live.kind === 'live') {
    const data = maskSecretsIn(live.data);
    const devId = Number.isInteger(Number(data?.task?.devId)) ? Number(data.task.devId) : null;
    const related = devId ? await relatedTasks(devId, data) : { text: 'нет', trackerError: null };
    // Запись целиком: в diagnose нет повторов, ожидания сети и восстановления — берём из GET /tasks/:id
    const record = await callOcw('GET', `/tasks/${encodeURIComponent(id)}`);
    const rec = record?.kind === 'live' ? maskSecretsIn(record.data) : null;
    const sections = [
      'Живой ответ API воркера (GET /tasks/:id/diagnose)',
      `Задача: ${taskText(data?.task)}`,
      `Dev-задача: ${devText(data?.dev)}`,
      `Попыток: ${Array.isArray(data?.attempts) ? data.attempts.length : 0}`,
      ...(Array.isArray(data?.attempts) ? data.attempts.map((a) => `Попытка: ${attemptText(a)}`) : []),
      `Активная команда: ${currentText(data?.current)}`,
      `Зацикливание: ${loopText(data?.loop)}`,
      `Связанные worktree: ${worktreesText(data?.worktrees)}`,
      `Связанные задачи: ${related.text}`,
    ];
    if (rec) {
      sections.push(
        `Состояние записи: status=${dash(rec.status)} retryCount=${dash(rec.retryCount)} waitNetwork=${dash(
          rec.waitNetwork,
        )} notBefore=${when(rec.notBefore)} cancelRequested=${dash(rec.cancelRequested)} trackerOutcome=${dash(
          rec.trackerOutcome,
        )} recovery=${recoveryText(rec.recovery)} cleanupError=${clip(rec.cleanupError, 200) || '—'} notice=${
          clip(rec.notice, 200) || '—'
        }`,
      );
    }
    if (related.trackerError) sections.push(`Журнал трекера недоступен: ${related.trackerError}`);
    return sections.join(' | ');
  }
  // Живой ответ недоступен — сокращённый снимок воркера с сервера сборки.
  const snap = maskSecretsIn(await workerSnapshot());
  const sections = [`Живой ответ API воркера недоступен: ${flat(callErrorKind(live))}`];
  if (!snap) {
    sections.push('Полная диагностика недоступна без связи с API воркера; снимок воркера тоже не опубликован.');
    return sections.join(' | ');
  }
  const fresh = snapshotFreshness(snap);
  const history = (Array.isArray(snap.history) ? snap.history : []).filter((h) => h?.queueId === id);
  const current = snap.current?.queueId === id ? snap.current : null;
  const waiting = (Array.isArray(snap.waiting) ? snap.waiting : []).find((w) => w?.queueId === id) ?? null;
  sections.push(
    `Снимок воркера (опубликован ${fresh.age}${fresh.stale ? ', снимок устарел' : ''})`,
    'Полная диагностика недоступна без связи с API воркера: показаны только сокращённые данные снимка',
  );
  if (history.length) {
    sections.push(
      `Попытки в снимке: ${history
        .map(
          (h) =>
            `dev#${dash(h.devId)} очередь=${dash(h.queueId)} #${dash(h.number)} outcome=${dash(h.outcome)} reason=${dash(
              h.reason,
            )} durationMs=${dash(h.durationMs)} error=${clip(h.error, 240) || '—'}`,
        )
        .join('; ')}`,
    );
  }
  if (current) {
    sections.push(
      `Текущая в снимке: dev#${dash(current.devId)} очередь=${dash(current.queueId)} попытка=${dash(
        current.attempt?.number,
      )} статус=${dash(current.status)} branch=${dash(current.attempt?.branch)} запущена=${when(current.startedAt)}`,
    );
  }
  if (waiting) {
    sections.push(
      `В ожидании снимка: dev#${dash(waiting.devId)} очередь=${dash(waiting.queueId)} статус=${dash(waiting.status)}${
        waiting.reason ? ` причина=${clip(waiting.reason, 200)}` : ''
      }`,
    );
  }
  if (!history.length && !current && !waiting) sections.push(`Записи ${id} в снимке нет`);
  return sections.join(' | ');
}

/**
 * Неуспешные и заблокированные запуски воркера: живой ответ API и снимок.
 * Живой ответ — полный список записей, снимок — только последние ~30 попыток.
 */
async function ocwErrors(args = {}) {
  if (readServer(packServer)?.direct) return readDirectRecords(packServer, args, true);
  const status = typeof args.status === 'string' && args.status.trim() ? args.status.trim().toLowerCase() : null;
  const outcome = typeof args.outcome === 'string' && args.outcome.trim() ? args.outcome.trim().toLowerCase() : null;
  const devId = Number.isInteger(args.devId) && args.devId > 0 ? args.devId : null;
  const project = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : null;
  const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : 50;

  const [live, snapshot] = await Promise.all([callOcw('GET', '/tasks'), workerSnapshot()]);
  const records = new Map();
  const get = (queueId, order = Infinity) => {
    if (!queueId) return null;
    let rec = records.get(queueId);
    if (!rec) {
      rec = queueRecord(queueId, order);
      records.set(queueId, rec);
    }
    return rec;
  };
  const addAttempt = (rec, attempt) => {
    const key = attempt.number ?? `без-номера-${rec.attempts.size}`;
    const prev = rec.attempts.get(key);
    if (prev) fillEmpty(prev, attempt);
    else rec.attempts.set(key, attempt);
  };

  // Живой ответ API воркера — все записи со всеми попытками.
  const liveTasks = live?.kind === 'live' && Array.isArray(live.data) ? maskSecretsIn(live.data) : [];
  liveTasks.forEach((task, index) => {
    const rec = get(task?.id, index);
    if (!rec) return;
    rec.live = true;
    fillEmpty(rec, {
      devId: devIdOf(task),
      project: task?.project ?? null,
      status: task?.status ?? null,
      createdAt: task?.createdAt ?? null,
      finishedAt: task?.finishedAt ?? null,
      error: task?.error ?? null,
      retryCount: task?.retryCount ?? null,
      waitNetwork: task?.waitNetwork ?? null,
      notBefore: task?.notBefore ?? null,
      recovery: task?.recovery ?? null,
      cleanupError: task?.cleanupError ?? null,
      notice: task?.notice ?? null,
      trackerOutcome: task?.trackerOutcome ?? null,
    });
    for (const raw of Array.isArray(task?.attempts) ? task.attempts : []) {
      addAttempt(rec, { ...attemptOf(raw), source: 'живой ответ API' });
    }
  });

  // Снимок воркера — попытки, которых нет в живом ответе, и запасной вариант без связи с API.
  const snap = maskSecretsIn(snapshot);
  let snapshotAttempts = 0;
  if (snap) {
    for (const entry of Array.isArray(snap.history) ? snap.history : []) {
      const rec = get(entry?.queueId);
      if (!rec) continue;
      rec.snapshot = true;
      fillEmpty(rec, { devId: devIdOf(entry), createdAt: entry?.startedAt ?? null });
      const before = rec.attempts.size;
      addAttempt(rec, { ...attemptOf(entry), source: 'снимок воркера' });
      if (rec.attempts.size > before) snapshotAttempts += 1;
    }
  }

  // Фильтры: запись не completed и в ней есть неуспешная попытка.
  const found = [];
  for (const rec of records.values()) {
    if (String(rec.status ?? '').toLowerCase() === 'completed') continue;
    const all = [...rec.attempts.values()].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    const bad = all.filter((a) => isUnsuccessful(a.outcome, a.reason));
    const blocked = ['failed', 'cancelled', 'blocked'].includes(String(rec.status ?? '').toLowerCase());
    if (!bad.length && !blocked) continue;
    if (status && String(rec.status ?? '').toLowerCase() !== status) continue;
    if (devId && rec.devId !== devId) continue;
    if (
      project &&
      !String(rec.project ?? '')
        .toLowerCase()
        .includes(project.toLowerCase())
    )
      continue;
    let attempts = bad;
    if (outcome) {
      attempts = all.filter((a) => {
        const o = String(a.outcome ?? '').toLowerCase();
        const r = String(a.reason ?? '').toLowerCase();
        if (o === outcome || r === outcome) return true;
        return outcome === String(rec.status ?? '').toLowerCase() && isUnsuccessful(a.outcome, a.reason);
      });
      if (!attempts.length) continue;
    }
    found.push({ rec, attempts, total: all.length });
  }
  const stamp = ({ rec, attempts }) =>
    Math.max(0, rec.finishedAt ?? 0, rec.createdAt ?? 0, ...attempts.map((a) => a.finishedAt ?? a.startedAt ?? 0));
  found.sort((a, b) => stamp(b) - stamp(a) || String(a.rec.queueId).localeCompare(String(b.rec.queueId)));
  const page = found.slice(offset, offset + limit);

  // Связанные dev-задачи для показанных записей — из трекера (сохранённый результат сервера сборки).
  const devTasks = new Map();
  const devErrors = [];
  const devIds = [...new Set(page.map(({ rec }) => rec.devId).filter(Boolean))];
  if (devIds.length) {
    if (!readServer(packServer)) {
      devErrors.push('нет адреса сервера сборки: нужны TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc');
    } else {
      await Promise.all(
        devIds.map(async (id) => {
          try {
            const data = await readPublished('GET', `tasks/${id}`);
            if (data?.task) devTasks.set(Number(data.task.id), data.task);
          } catch (e) {
            const message = flat(e?.message ?? String(e));
            if (!/нет задачи/i.test(message)) devErrors.push(`dev#${id}: ${message}`);
          }
        }),
      );
    }
  }

  const sections = [];
  if (live?.kind === 'live') {
    sections.push(`Источник: Живой ответ API воркера (GET /tasks, все статусы): записей=${liveTasks.length}`);
  } else {
    sections.push(
      `Источник: Живой ответ API воркера недоступен: ${flat(callErrorKind(live))} — показан только снимок воркера (последние ~30 попыток), список неполный`,
    );
  }
  if (snap) {
    const fresh = snapshotFreshness(snap);
    sections.push(
      `Снимок воркера (${fresh.age}${fresh.stale ? ', устарел' : ''}): попыток добавлено=${snapshotAttempts}`,
    );
  } else {
    sections.push('Снимок воркера недоступен: сервер публикации без адреса/ключа или снимок не опубликован');
  }
  sections.push(
    `Фильтры: status=${status ?? 'любой'} outcome=${outcome ?? 'любой'} devId=${devId ?? 'любой'} project=${
      project ?? 'любой'
    }`,
  );
  if (devErrors.length) sections.push(`Dev-трекер: ошибки чтения — ${devErrors.join('; ')}`);

  if (!page.length) {
    sections.push(`Неуспешных и заблокированных записей по фильтру не найдено; всего по фильтру=${found.length}`);
    return sections.join(' | ');
  }
  for (const { rec, attempts, total } of page) {
    const dev = rec.devId ? devTasks.get(rec.devId) : null;
    const devText = dev
      ? `dev#${dev.id} «${clip(dev.title, 100) || 'без названия'}» devStatus=${dev.status ?? '—'} assignee=${
          dev.assignee ?? '—'
        } branch=${dev.branch ?? '—'}`
      : rec.devId
        ? `dev#${rec.devId} (в трекере не найдена)`
        : 'dev-задача неизвестна';
    const attemptText = (a) =>
      `#${dash(a.number)} outcome=${dash(a.outcome)} reason=${dash(a.reason)} durationMs=${dash(
        a.durationMs,
      )} error=${clip(a.error, 240) || '—'} startedAt=${a.startedAt ? day(a.startedAt) : '—'} finishedAt=${
        a.finishedAt ? day(a.finishedAt) : '—'
      } источник=${a.source ?? '—'}`;
    sections.push(
      `Запись queueId=${rec.queueId} devId=${dash(rec.devId)} project=${dash(rec.project)} status=${dash(
        rec.status,
      )} createdAt=${when(rec.createdAt)} finishedAt=${when(rec.finishedAt)} retryCount=${dash(
        rec.retryCount,
      )} waitNetwork=${dash(rec.waitNetwork)} notBefore=${when(rec.notBefore)} error=${clip(rec.error, 200) || '—'} | ${devText} | Попытки (${attempts.length}${
        attempts.length !== total ? ` из ${total}` : ''
      }): ${attempts.map(attemptText).join('; ')}`,
    );
  }
  sections.push(
    `Найдено записей=${found.length}, показано=${page.length} (offset=${offset}, limit=${limit})${
      found.length > offset + limit ? `; ещё ${found.length - offset - limit} — offset=${offset + limit}` : ''
    }`,
  );
  return sections.join(' | ');
}

// ------------------------------------------------------------------ журналы попытки

/** Потоки журнала воркера: журнал агента, стадии, вызовы инструментов, журнал systemd. */
const LOG_STREAMS = ['output', 'journal', 'tools', 'system'];

/** Поток по умолчанию — журнал агента. */
const DEFAULT_LOG_STREAM = 'output';

/** Сколько байт отдавать по умолчанию — 256 КБ. */
const DEFAULT_LOG_LIMIT = 262144;

/** Текст в одну строку: переносы строк показываем как \n, содержимое не теряется. */
const oneLine = (text) =>
  String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\n');

/** Понятное сообщение об отказе API воркера при чтении журнала. */
function logsCallError(result) {
  const { kind, status, error } = result ?? {};
  if (kind === 'no-key') return `воркер недостижим, журнал не прочитать: нет ключа worker (${error})`;
  if (kind === 'unreachable') return `воркер недостижим, журнал не прочитать: ${error}`;
  if (kind === 'http' && (status === 401 || status === 403))
    return `отказ доступа к журналу: HTTP ${status} (${error})`;
  if (kind === 'http' && status === 404)
    return `файл журнала не найден: запись очереди не найдена воркером (HTTP 404: ${error})`;
  if (kind === 'http') return `журнал не прочитать: HTTP ${status} (${error})`;
  return `журнал не прочитать: ${error ?? 'неизвестная ошибка'}`;
}

/**
 * Журнал попытки воркера с курсором: offset — с какого байта читать, limit — сколько байт,
 * filter — подстрока или /регулярное выражение/, stream — поток (output|journal|tools|system).
 *
 * Источник — только живой ответ API воркера: снимок воркера содержит состояние, но не журналы,
 * поэтому без связи с API журнал прочитать нельзя. Курсор next всегда на границе строки,
 * поэтому длинный журнал читается частями без потери данных.
 */
async function ocwLogs(args = {}) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('Нужен id — идентификатор записи очереди воркера');

  const attempt = args.attempt === undefined || args.attempt === null ? null : Number(args.attempt);
  if (attempt !== null && (!Number.isInteger(attempt) || attempt < 1))
    throw new Error('attempt — номер попытки (целое положительное число)');

  const offset = args.offset === undefined || args.offset === null ? 0 : Number(args.offset);
  if (!Number.isInteger(offset) || offset < 0)
    throw new Error('offset — байт начала чтения (целое неотрицательное число)');

  const limit = args.limit === undefined || args.limit === null ? DEFAULT_LOG_LIMIT : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('limit — сколько байт отдать (целое положительное число)');

  const stream = typeof args.stream === 'string' && args.stream.trim() ? args.stream.trim() : DEFAULT_LOG_STREAM;
  if (!LOG_STREAMS.includes(stream))
    throw new Error(`stream — один из: ${LOG_STREAMS.join(' | ')} (по умолчанию ${DEFAULT_LOG_STREAM})`);

  const filter = typeof args.filter === 'string' && args.filter.trim() ? args.filter : null;

  const query = new URLSearchParams();
  if (attempt !== null) query.set('attempt', String(attempt));
  query.set('offset', String(offset));
  query.set('limit', String(limit));
  if (filter) query.set('filter', filter);
  query.set('stream', stream);

  const live = await callOcw('GET', `/tasks/${encodeURIComponent(id)}/logs?${query.toString()}`);
  const source = 'Источник: Живой ответ API воркера (GET /tasks/:id/logs)';

  if (live.kind !== 'live') {
    // Воркер не отвечает — снимок с состоянием журналов не содержит, читать нечего.
    const tail =
      live.kind === 'no-key' || live.kind === 'unreachable'
        ? ' | журналы только через живое API: снимок воркера не содержит содержимого журналов'
        : '';
    return `${source} | запись=${id} | ${logsCallError(live)}${tail}`;
  }

  const data = maskSecretsIn(live.data) ?? {};
  const gotAttempt = Number.isInteger(data.attempt) ? data.attempt : null;
  const gotStream = typeof data.stream === 'string' && data.stream ? data.stream : stream;
  const gotOffset = Number.isInteger(data.offset) ? data.offset : offset;
  const gotNext = Number.isInteger(data.next) ? data.next : null;
  const gotSize = Number.isInteger(data.size) ? data.size : 0;
  const gotComplete = data.complete === true;
  const gotLines = Number.isInteger(data.lines) ? data.lines : 0;
  const text = typeof data.text === 'string' ? data.text : '';

  const cursor = `attempt=${gotAttempt ?? '—'} stream=${gotStream} offset=${gotOffset} next=${
    gotNext ?? '—'
  } size=${gotSize} complete=${gotComplete} lines=${gotLines}`;

  // Файла потока нет: воркер отдал пустую выдачу без курсора (next=null), у записи нет попыток
  // либо размер файла нулевой (журнал пуст или отсутствует).
  if (gotNext === null || gotAttempt === null || (gotSize === 0 && !text)) {
    const reason =
      gotAttempt === null
        ? 'у записи нет попыток (или номер попытки неверный)'
        : gotNext === null
          ? `воркер не отдал курсор чтения — файла потока ${gotStream} у попытки ${gotAttempt} нет`
          : `файл потока ${gotStream} у попытки ${gotAttempt} имеет размер 0 байт (журнал пуст или отсутствует)`;
    return `${source} | запись=${id} | файл журнала не найден: ${reason} | ${cursor}${
      filter ? ` | фильтр=${filter}` : ''
    }`;
  }

  const status = gotComplete ? 'прочитан целиком' : `есть продолжение, читайте со смещения next=${gotNext}`;
  const body = text ? oneLine(text) : '(пусто)';

  return `${source} | запись=${id} | ${cursor} | ${status}${filter ? ` | фильтр=${filter}` : ''} | текст: ${body}`;
}

// ------------------------------------------------------------------ сохранённые сессии

/** Сколько событий транскрипта показывать, если событий много. */
const SESSION_EVENTS_SHOWN = 12;

/** Порог, до которого транскрипт считается небольшим и показывается целиком. */
const SESSION_EVENTS_SMALL = 20;

/** Событие транскрипта: краткая строка — вид, время и главное содержимое. */
const sessionEventText = (event, max = 240) => {
  const e = event ?? {};
  const at = e.t ? day(e.t) : '—';
  if (e.k === 'session')
    return `${at} сессия agent=${dash(e.agent)} model=${dash(e.model)}${e.tierNotice ? ` (${clip(e.tierNotice, 120)})` : ''}`;
  if (e.k === 'step') return `${at} шаг status=${dash(e.status)} ${clip(e.title, 120) || '—'}`;
  if (e.k === 'reasoning') return `${at} рассуждение: ${clip(e.text, max) || '—'}`;
  if (e.k === 'text') return `${at} текст: ${clip(e.text, max) || '—'}`;
  if (e.k === 'tool')
    return `${at} инструмент ${dash(e.name)} status=${dash(e.status)} ${clip(e.title, 120) || '—'}${
      e.error ? ` ошибка=${clip(e.error, 160)}` : ''
    }`;
  if (e.k === 'activity') return `${at} активность status=${dash(e.status)}`;
  if (e.k === 'end') return `${at} итог outcome=${dash(e.outcome)}`;
  return `${at} событие ${dash(e.k)}`;
};

/** Одна сохранённая попытка: исход, время, идентификатор, обрезка и число событий. */
const sessionLine = (session, devId) => {
  const s = session ?? {};
  const key = typeof s.attempt === 'string' ? s.attempt : '—';
  const queueId = key.includes('#') ? key.slice(0, key.lastIndexOf('#')) : null;
  const number = Number.isInteger(s.number) ? s.number : null;
  const events = Number.isInteger(s.events) ? s.events : null;
  const truncated = Number.isInteger(s.truncated) ? s.truncated : 0;
  return [
    `попытка=${number ?? '—'}`,
    `идентификатор=${devId ?? '—'}#${number ?? '—'}`,
    `серверный ключ=${flat(key)}`,
    queueId ? `очередь=${flat(queueId)}` : null,
    `исход=${dash(s.outcome)}`,
    `начало=${s.startedAt ? day(s.startedAt) : '—'}`,
    `конец=${s.finishedAt ? day(s.finishedAt) : '—'}`,
    `обрезка=${truncated > 0 ? `есть (отброшено ${truncated})` : 'нет'}`,
    `событий=${events ?? '—'}`,
    events === 0 ? 'транскрипта нет' : null,
  ]
    .filter((part) => part !== null)
    .join(' ');
};

/**
 * Сохранённые сессии воркера по dev-задаче: список попыток или транскрипт одной попытки.
 *
 * Источник — только сервер сборки (сохранённый итог попытки): доступен даже когда воркер выключен.
 * Ключ сессии на сервере — «запись очереди#номер попытки», поэтому номер попытки ищется в списке,
 * а транскрипт читается по найденному ключу.
 */
async function ocwSessions(args = {}) {
  const devId = Number(args.devId);
  if (!Number.isInteger(devId) || devId < 1) throw new Error('devId — номер dev-задачи (целое положительное число)');

  const attempt = args.attempt === undefined || args.attempt === null ? null : Number(args.attempt);
  if (attempt !== null && (!Number.isInteger(attempt) || attempt < 1))
    throw new Error('attempt — номер попытки (целое положительное число)');

  const source = 'Источник: Архив сессий';
  const failure = (reason) => `${source} | dev #${devId} | сессии прочитать не удалось: ${flat(reason)}`;

  let list;
  try {
    const data = await readPublished('GET', `sessions/${devId}`);
    list = Array.isArray(data?.sessions) ? data.sessions : [];
  } catch (e) {
    const message = e?.message ?? String(e);
    if (/нет адреса сервера сборки/i.test(message))
      return failure(
        'нет адреса или ключа сервера сборки: нужны TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc',
      );
    if (/Нет задачи/i.test(message)) return failure(`dev-задачи #${devId} нет в трекере (${message})`);
    if (e?.name === 'TypeError') return failure(`сервер публикации недоступен (${message})`);
    return failure(message);
  }

  if (attempt === null) {
    const sections = [
      `${source} | dev #${devId} | сохранённых попыток=${list.length} | ${
        list.length ? 'живого ответа API воркера здесь нет — только сохранённый итог' : 'попыток не найдено'
      }`,
    ];
    for (const session of list) sections.push(sessionLine(session, devId));
    return sections.join(' | ');
  }

  // Номер попытки → ключ сессии на сервере («запись очереди#номер»).
  const matches = list.filter((s) => s?.number === attempt).sort((a, b) => (b?.finishedAt ?? 0) - (a?.finishedAt ?? 0));
  if (!matches.length) {
    const numbers = list.map((s) => s?.number).filter((n) => Number.isInteger(n));
    return `${source} | dev #${devId} | попытка ${attempt}: сессий нет${
      numbers.length ? ` (сохранены попытки: ${numbers.join(', ')})` : ' (сохранённых попыток нет)'
    }`;
  }
  const meta = matches[0];
  const sameNumber =
    matches.length > 1 ? ` (сессий с номером ${attempt} найдено ${matches.length}, показана последняя)` : '';

  let detail;
  try {
    const data = await readPublished('GET', `sessions/${devId}/${encodeURIComponent(String(meta.attempt))}?v=2`);
    detail = data?.session ?? null;
  } catch (e) {
    const message = e?.message ?? String(e);
    if (/Нет такой сессии/i.test(message)) return failure(`сессия попытки ${attempt} не найдена на сервере публикации`);
    if (/Нет задачи/i.test(message)) return failure(`dev-задачи #${devId} нет в трекере (${message})`);
    if (e?.name === 'TypeError') return failure(`сервер публикации недоступен (${message})`);
    return failure(message);
  }
  if (!detail) return failure(`сессия попытки ${attempt} не найдена на сервере публикации`);

  const events = maskSecretsIn(Array.isArray(detail.events) ? detail.events : []);
  const sections = [
    `${source} | dev #${devId} | попытка ${attempt}${sameNumber} | ${sessionLine(
      { ...meta, ...detail, events: events.length },
      devId,
    )}`,
  ];
  if (!events.length) {
    sections.push('транскрипта нет: события не сохранены (старая попытка)');
    return sections.join(' | ');
  }
  const small = events.length <= SESSION_EVENTS_SMALL;
  const max = small ? 2000 : 240;
  const lines = events.map((event) => sessionEventText(event, max));
  const shown = small ? lines : lines.slice(0, SESSION_EVENTS_SHOWN);
  sections.push(
    `событий=${events.length}, показано=${shown.length}${
      lines.length > shown.length ? ` (первые ${shown.length} из ${lines.length})` : ''
    }`,
  );
  sections.push(shown.join(' | '));
  return sections.join(' | ');
}

// ------------------------------------------------------------------ живой канал сессий (SSE, разовое чтение)

const LIVE_DEFAULT_TIMEOUT_MS = 10_000;
const LIVE_MIN_TIMEOUT_MS = 2_000;
const LIVE_MAX_TIMEOUT_MS = 30_000;
const LIVE_DEFAULT_MAX_EVENTS = 40;
const LIVE_MIN_MAX_EVENTS = 1;
const LIVE_MAX_MAX_EVENTS = 200;

const LIVE_SOURCE = 'Источник: Канал сессий воркера → сервер публикации (SSE, разовое чтение, без подписки)';

/** Собрать одно SSE-событие из накопленного блока текста (разделитель — пустая строка). */
const parseSseBlock = (block) => {
  let eventName = null;
  let eventData = '';
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event: ')) eventName = line.slice(7).trim();
    else if (line.startsWith('data: ')) eventData += line.slice(6) + '\n';
  }
  return { event: eventName, data: eventData.trim() };
};

/** Живой поток трансляции сессии воркера: SSE с сервера сборки, разовое чтение без подписки. */
async function ocwLive(args = {}) {
  const devId = Number(args.devId);
  if (!Number.isInteger(devId) || devId < 1) throw new Error('devId — номер dev-задачи (целое положительное число)');

  const timeoutMs = Number(args.timeoutMs ?? LIVE_DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < LIVE_MIN_TIMEOUT_MS || timeoutMs > LIVE_MAX_TIMEOUT_MS)
    throw new Error(`timeoutMs — максимум ожидания в мс (от ${LIVE_MIN_TIMEOUT_MS} до ${LIVE_MAX_TIMEOUT_MS})`);

  const maxEvents = Number(args.maxEvents ?? LIVE_DEFAULT_MAX_EVENTS);
  if (!Number.isFinite(maxEvents) || maxEvents < LIVE_MIN_MAX_EVENTS || maxEvents > LIVE_MAX_MAX_EVENTS)
    throw new Error(`maxEvents — сколько событий собрать (от ${LIVE_MIN_MAX_EVENTS} до ${LIVE_MAX_MAX_EVENTS})`);

  const srv = readServer(packServer);
  if (!srv) {
    return `${LIVE_SOURCE}\nСтатус: server_error\nНет адреса или ключа сервера сборки: нужны TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc`;
  }

  const url = `${srv.url}/dev/session?task=${devId}&v=2`;
  let response;
  try {
    response = await fetch(url, {
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${srv.token}`,
        Accept: 'text/event-stream',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return `${LIVE_SOURCE}\nСтатус: server_error\nСервер публикации недостижим: ${e.message}`;
  }

  if (!response.ok) {
    const status = response.status;
    try {
      response.body?.cancel();
    } catch {
      /* отмену не отменяем */
    }
    if (status === 404 || status === 400) {
      return `${LIVE_SOURCE}\nСтатус: no_task\nDev-задачи #${devId} нет в сервисе задач (HTTP ${status})`;
    }
    return `${LIVE_SOURCE}\nСтатус: server_error\nСервер публикации ответил ошибкой HTTP ${status}`;
  }

  let snapshot = null;
  let online = false;
  let attempt = null;
  let gen = null;
  let cut = null;
  const events = [];
  let status = 'ok';
  let deadlineReached = false;

  try {
    const reader = response.body?.getReader();
    if (!reader) {
      status = 'server_error';
    } else {
      const decoder = new TextDecoder();
      let buffer = '';
      const deadline = Date.now() + timeoutMs;
      let done = false;

      const processEvent = ({ event: name, data }) => {
        if (name === 'snapshot') {
          try {
            snapshot = JSON.parse(data);
          } catch {
            snapshot = null;
          }
          if (snapshot) {
            online = snapshot.online === true;
            const live = snapshot.live ?? {};
            attempt = live.attempt ?? null;
            gen = live.gen ?? null;
            cut = live.cut ?? null;
          }
          return false; // не останавливаем чтение по самому снимку
        }
        if (name === 'live') {
          try {
            const batch = JSON.parse(data);
            if (Array.isArray(batch)) {
              for (const ev of batch) {
                if (events.length >= maxEvents) break;
                events.push(ev);
              }
            }
          } catch {
            /* некорректный payload live — пропускаем */
          }
          return events.length >= maxEvents;
        }
        return false; // request / connection и прочие — игнорируем
      };

      while (!done && !deadlineReached) {
        if (Date.now() >= deadline) {
          deadlineReached = true;
          status = 'timeout';
          break;
        }
        const remaining = deadline - Date.now();
        let value;
        let readerDone;
        try {
          const result = await Promise.race([
            reader.read(),
            new Promise((resolve) => {
              setTimeout(() => resolve({ value: null, done: true, _timeout: true }), remaining);
            }),
          ]);
          value = result.value;
          readerDone = result.done;
        } catch {
          break;
        }
        if (readerDone || !value) break;
        buffer += decoder.decode(value, { stream: true });

        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop();
        for (const part of parts) {
          if (done) break;
          if (processEvent(parseSseBlock(part))) done = true;
        }
      }

      // Обработать хвост буфера, если остался неполный блок
      if (!done && buffer.trim()) {
        processEvent(parseSseBlock(buffer));
      }
    }
  } catch {
    if (status === 'ok') status = 'timeout';
  } finally {
    try {
      response.body?.cancel();
    } catch {
      /* отмену не отменяем */
    }
  }

  // Сервер сборки недоступен / нет снимка
  if (snapshot === null && status === 'ok') {
    return `${LIVE_SOURCE}\nСтатус: server_error\nСнимок сессии не получен от сервера публикации.`;
  }

  // Воркер не в канале
  if (!online) {
    return `${LIVE_SOURCE}\nВоркер не в канале сессий: онлайн=${online}\nСтатус: worker_offline\nСвежий журнал недоступен — попробуйте ocw_sessions для сохранённого журнала задачи.`;
  }

  const shortText = (value, max = 200) => {
    const text = flat(maskSecretsIn(String(value ?? '')));
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };

  const eventLines = events.map((ev) => {
    const t = ev.t ? day(ev.t) : '—';
    const kind = ev.k ?? '—';
    const name = ev.name ?? ev.title ?? '—';
    const text = shortText(ev.text ?? ev.message ?? ev.detail ?? '');
    return `t=${t} kind=${kind} name=${name} text=${text}`;
  });

  const attemptInfo = attempt !== null ? `попытка=${attempt}` : 'попытка=—';
  const genInfo = gen !== null ? ` gen=${gen}` : '';
  const cutInfo = cut !== null ? ` отброшено=${cut}` : '';
  const eventsCount = events.length;

  const sections = [
    LIVE_SOURCE,
    `Воркер в канале: онлайн=${online}`,
    `Последняя попытка: ${attemptInfo}${genInfo}${cutInfo}, событий=${eventsCount}`,
    `Статус: ${status}`,
    '',
    eventsCount
      ? `Свежие события трансляции (последние ${eventsCount}):\n${eventLines.join('\n')}`
      : 'Свежие события трансляции (последние 0): нет событий',
  ];
  return sections.join('\n');
}

// ------------------------------------------------------------------ изменения попытки и экспорт артефактов

/** Размер по-человечески: байты, килобайты, мегабайты. */
const sizeText = (bytes) => {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
};

/** Сводка изменений попытки: ветка, коммит, изменённые файлы и статистика diff. */
const diffSummaryText = (summary) => {
  if (!summary || typeof summary !== 'object') return 'изменений нет / worktree не найден';
  const changed = Array.isArray(summary.changed) ? summary.changed : [];
  const stat = (Array.isArray(summary.diffStat) ? summary.diffStat : []).slice(0, 40);
  return [
    `repo=${dash(summary.repo)}`,
    `ветка=${dash(summary.branch)}`,
    `head=${dash(summary.head)}`,
    `изменённые файлы (${changed.length}): ${changed.length ? changed.map((f) => flat(f)).join(', ') : 'нет'}`,
    `статистика diff (${stat.length} строк): ${stat.length ? flat(stat.join(' | ')) : 'нет'}`,
  ].join(' ');
};

/**
 * Сводка изменений выбранной попытки и связанные worktree всех проектов.
 *
 * Источник — только живой ответ API воркера (GET /tasks/:id/diff): снимок воркера изменений
 * не содержит, поэтому без связи с API diff не читается — об этом и говорит ответ.
 */
async function ocwDiff(args = {}) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('Нужен id — идентификатор записи очереди воркера');

  const attempt = args.attempt === undefined || args.attempt === null ? null : Number(args.attempt);
  if (attempt !== null && (!Number.isInteger(attempt) || attempt < 1))
    throw new Error('attempt — номер попытки (целое положительное число)');

  const source = 'Источник: Живой ответ API воркера (GET /tasks/:id/diff)';
  const live = await callOcw('GET', `/tasks/${encodeURIComponent(id)}/diff?attempt=${attempt ?? ''}`);
  if (live.kind !== 'live') {
    return `${source} | запись=${id} | diff прочитать не удалось: ${flat(workerError(live))} | diff только через живое API воркера: снимок воркера изменений не содержит`;
  }

  const data = maskSecretsIn(live.data) ?? {};
  const task = data.task ?? {};
  const att = data.attempt ?? null;
  const summary = data.summary ?? null;
  const worktrees = Array.isArray(data.worktrees) ? data.worktrees : [];

  const sections = [
    source,
    `запись=${id}`,
    `Задача: id=${dash(task.id)} devId=${dash(task.devId)} status=${dash(task.status)}`,
    att
      ? `Попытка: number=${dash(att.number)} branch=${dash(att.branch)} worktree=${dash(att.worktree)}`
      : 'Попытка: нет (у записи нет попыток)',
    `Проект (репозиторий): ${dash(data.project)}`,
    `Сводка изменений: ${diffSummaryText(summary)}`,
    `Связанные worktree (${worktrees.length}): ${worktreesText(worktrees)}`,
  ];
  if (!summary) sections.push('Изменений нет / worktree не найден: воркер не вернул сводку изменений');
  return sections.join(' | ');
}

/** Куда класть экспорт, когда файл воркера читается на этой машине: кеш агента вне репозитория. */
const EXPORT_CACHE = cacheDirectory('workerExport');

/**
 * Приложить файл к dev-задаче: прямой запрос к серверу сборки — тело запроса сам файл,
 * а имя, хеш и подпись идут в заголовках X-File-*. Готовый файл забирают через dev_file_get.
 */
async function attachToTask(task, name, bytes) {
  if (readServer(packServer)?.direct) throw new Error('В прямом режиме прикрепление архива через Pack отключено');
  const srv = packServer();
  if (!srv)
    throw new Error('нет адреса сервера сборки: нужны TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc');
  const res = await fetch(`${srv.url}/dev/tasks/${task}/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${srv.token}`,
      'Content-Type': 'application/gzip',
      'X-File-Name': encodeURIComponent(name),
      'X-File-Sha256': createHash('sha256').update(bytes).digest('hex'),
      'X-File-By': encodeURIComponent(NICK),
      'Content-Length': String(bytes.length),
    },
    body: bytes,
    signal: AbortSignal.timeout(300_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `${res.status} ${res.statusText}`);
  return out;
}

/** Прочитать файл экспорта, если он лежит на этой же машине: null — файл на другом хосте. */
function readLocalFile(file) {
  if (!file) return null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/**
 * Экспорт у воркера кладёт архив в каталог самой попытки, и tar при первом проходе спотыкается о растущий
 * файл («file changed as we read it»). Повторный вызов проходит — поэтому один понятный повтор внутри инструмента.
 */
const isTarRace = (result) => result?.kind === 'http' && /file changed as we read it/i.test(result.error ?? '');

/** Ошибка вызова воркера: тот же смысл, что в callErrorKind, но без удвоения префикса. */
const workerError = (result) => {
  const { kind, status, error } = result ?? {};
  if (kind === 'no-key') return 'Нет ключа worker: задай OCW_TOKEN или ~/.config/ocw/client.json';
  if (kind === 'unreachable') return flat(error) || 'Worker недостижим';
  if (kind === 'http') {
    if (status === 401 || status === 403) return 'Отказ доступа к API воркера';
    if (status === 404) return 'Запись очереди не найдена';
    return `Worker ответил ошибкой HTTP ${status}: ${error ?? '—'}`;
  }
  return callErrorKind(result);
};

/**
 * Экспорт артефактов попытки: воркер упаковывает каталог попытки в tar.gz.
 *
 * Путь на воркере — не доставка: файл читается только на том же хосте. Когда он прочитан,
 * архив доставляется агенту — вложением dev-задачи (task) или локальной копией в кеше агента;
 * когда файл на другом хосте, ответ честно говорит, что скачать его без доступа к хосту нельзя.
 * Содержимое архива не печатается: там могут быть секреты — только метаданные.
 */
async function exportAttemptToAgent({ id, attempt = null, includeArchive = false, task = null, label = '' }) {
  const source = 'Источник: Живой ответ API воркера (POST /tasks/:id/export)';
  const head = label ? `${source} | ${label}` : source;
  const exportCall = () =>
    callOcw('POST', `/tasks/${encodeURIComponent(id)}/export`, {
      attempt: attempt ?? undefined,
      includeArchive,
    });
  let live = await exportCall();
  if (isTarRace(live)) live = await exportCall();
  if (live.kind !== 'live') {
    return `${head} | запись=${id} | экспорт не удался: ${flat(workerError(live))} | архив попытки создаёт только живое API воркера`;
  }

  const data = maskSecretsIn(live.data) ?? {};
  const attemptNo = Number.isInteger(data.attempt) ? data.attempt : (attempt ?? '—');
  const bytes = Number.isFinite(data.bytes) ? data.bytes : null;
  const included = data.includedArchive === true;
  const file = typeof data.file === 'string' ? data.file : '';

  const sections = [
    head,
    `запись=${id}`,
    `попытка=${attemptNo}`,
    `размер архива=${sizeText(bytes)}${bytes !== null ? ` (${bytes} Б)` : ''}`,
    `архив восстановления=${included ? 'включён' : 'не включён'}`,
  ];

  const local = readLocalFile(file);
  if (!local) {
    sections.push(`файл на воркере: ${file || '—'}`);
    sections.push(
      task
        ? `вложение в задачу #${task} не создано: файл на воркере, скачать нельзя без доступа к хосту; приложите вручную`
        : 'файл на воркере, скачать нельзя без доступа к хосту; приложите вручную или укажите task для вложения задачи',
    );
    sections.push('содержимое архива не показывается (может содержать секреты)');
    return sections.join(' | ');
  }

  // Файл прочитан — доставляем его агенту: вложением задачи или локальной копией.
  const name = `ocw-export-${attemptNo}-${id.replace(/[^A-Za-z0-9_-]/g, '_')}.tar.gz`;
  const delivery = [];
  let attached = false;
  if (task) {
    try {
      const out = await attachToTask(task, name, local);
      const f = out?.file ?? {};
      attached = true;
      delivery.push(
        `доставка: вложение задачи #${task} id=${f.id ?? '—'} «${f.name ?? name}» ${sizeText(
          f.size ?? local.length,
        )} — забрать: dev_file_get task=${task} id=${f.id ?? '—'}`,
      );
    } catch (e) {
      delivery.push(`доставка: вложение в задачу #${task} не создано (${flat(e?.message ?? String(e))})`);
    }
  }
  if (!attached) {
    try {
      fs.mkdirSync(EXPORT_CACHE, { recursive: true, mode: 0o700 });
      fs.chmodSync(EXPORT_CACHE, 0o700);
      const target = path.join(EXPORT_CACHE, name);
      fs.writeFileSync(target, local);
      fs.chmodSync(target, 0o600);
      delivery.push(`доставка: локальный файл ${target} (${sizeText(local.length)}) — прочитать можно на этой машине`);
    } catch (e) {
      delivery.push(`доставка: файл прочитан, но сохранить локально не удалось (${flat(e?.message ?? String(e))})`);
    }
  }
  sections.push(...delivery);
  sections.push('содержимое архива не показывается (может содержать секреты)');
  return sections.join(' | ');
}

/**
 * Инструмент ocw_export: проверка аргументов и общая логика доставки архива.
 */
async function ocwExport(args = {}) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('Нужен id — идентификатор записи очереди воркера');

  const attempt = args.attempt === undefined || args.attempt === null ? null : Number(args.attempt);
  if (attempt !== null && (!Number.isInteger(attempt) || attempt < 1))
    throw new Error('attempt — номер попытки (целое положительное число)');

  const includeArchive = args.includeArchive === true;

  const task = args.task === undefined || args.task === null ? null : Number(args.task);
  if (task !== null && (!Number.isInteger(task) || task < 1))
    throw new Error('task — номер dev-задачи (целое положительное число)');

  return exportAttemptToAgent({ id, attempt, includeArchive, task });
}

// ------------------------------------------------------------------ управление записью очереди

/** Действия управления записью очереди воркера. */
const CONTROL_ACTIONS = ['show', 'cancel', 'retry', 'retry-resume', 'restore', 'export'];

/** Статусы, из которых запись ещё можно отменить. */
const CANCELABLE = ['running', 'pending', 'blocked'];

/** Статусы, из которых запись можно повторить. */
const RETRYABLE = ['failed', 'cancelled'];

/** Пометка источника: живой ответ API воркера. */
const SOURCE_LIVE = 'Источник: Живой ответ API воркера';

/** Пометка источника: снимок воркера. */
const SOURCE_SNAPSHOT = 'Источник: Снимок воркера';

/**
 * Ответ на неподтверждённое мутирующее действие: отказ самого API (4xx) — состояние известно
 * и действие точно не выполнено; тайм-аут, обрыв или 5xx — исход неизвестен, повтор не запускается.
 */
function controlUnconfirmed(action, result, tail = '') {
  const { kind, status } = result ?? {};
  if (kind === 'http' && status >= 400 && status < 500) {
    return `${SOURCE_LIVE} | действие=${action} отклонено API воркера: ${flat(
      workerError(result),
    )} | действие не выполнено${tail}`;
  }
  return `${SOURCE_LIVE} | действие=${action} не подтверждён: ${flat(
    workerError(result),
  )} | состояние записи неизвестно — проверь ocw_diagnose, повтор не запускается${tail}`;
}

/**
 * Краткая сводка записи для action=show.
 * Живой ответ — полные поля диагностики; без связи — сокращённый снимок воркера.
 */
async function controlShow(id) {
  if (readServer(packServer)?.direct) return readDirectRecords(packServer, { id });
  const live = await callOcw('GET', `/tasks/${encodeURIComponent(id)}/diagnose`);
  if (live.kind === 'live') {
    const data = maskSecretsIn(live.data) ?? {};
    const attempts = Array.isArray(data.attempts) ? data.attempts : [];
    const sections = [
      SOURCE_LIVE,
      'действие=show',
      `запись=${id}`,
      `Задача: ${taskText(data.task)}`,
      `Dev-задача: ${devText(data.dev)}`,
      `Попыток: ${attempts.length}`,
      ...attempts.map((a) => `Попытка: ${attemptText(a)}`),
      `Активная команда: ${currentText(data.current)}`,
      `Зацикливание: ${loopText(data.loop)}`,
    ];
    return sections.join(' | ');
  }
  const snap = maskSecretsIn(await workerSnapshot());
  if (!snap) {
    return `Источник: нет (живой ответ API воркера недоступен, снимок воркера не опубликован) | действие=show | запись=${id} | показать нечего: ${flat(
      callErrorKind(live),
    )}`;
  }
  const fresh = snapshotFreshness(snap);
  const history = (Array.isArray(snap.history) ? snap.history : []).filter((h) => h?.queueId === id);
  const current = snap.current?.queueId === id ? snap.current : null;
  const waiting = (Array.isArray(snap.waiting) ? snap.waiting : []).find((w) => w?.queueId === id) ?? null;
  const sections = [
    SOURCE_SNAPSHOT,
    'действие=show',
    `запись=${id}`,
    `снимок опубликован=${fresh.age}${fresh.stale ? ' (устарел)' : ''}`,
    'полная диагностика без связи с API воркера недоступна — показан сокращённый снимок',
  ];
  if (current)
    sections.push(
      `текущая в снимке: dev#${dash(current.devId)} попытка=${dash(current.attempt?.number)} статус=${dash(current.status)}`,
    );
  if (waiting) sections.push(`в ожидании снимка: dev#${dash(waiting.devId)} статус=${dash(waiting.status)}`);
  if (history.length)
    sections.push(
      `попытки в снимке: ${history
        .map((h) => `#${dash(h.number)} outcome=${dash(h.outcome)} reason=${dash(h.reason)}`)
        .join('; ')}`,
    );
  if (!history.length && !current && !waiting) sections.push(`записи ${id} в снимке нет`);
  return sections.join(' | ');
}

/** Попытка записи по номеру или последняя — как в worker API. */
function controlAttempt(attempts, number) {
  const list = Array.isArray(attempts) ? attempts : [];
  if (!list.length) return null;
  if (number === null || number === undefined) return list.at(-1);
  return list.find((a) => Number(a?.number) === number) ?? null;
}

/**
 * Управление записью очереди воркера: show, cancel, retry, retry-resume, restore, export.
 *
 * Все действия идут только через API воркера (он сам синхронизирует трекер): статусы вручную
 * не меняются. Перед мутирующим действием состояние проверяется через GET /tasks/:id/diagnose:
 * недопустимый статус, зацикливание без force, попытка без архива — отказ без запроса действия.
 * Ошибка чтения или тайм-аут не приводит к повторному запуску: действие не выполняется вовсе,
 * а неизвестный исход прямо помечается — «состояние неизвестно», без скрытого повтора.
 */
async function ocwControl(args = {}) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('Нужен id — идентификатор записи очереди воркера');
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  if (!action) throw new Error(`Нужен action — одно из: ${CONTROL_ACTIONS.join(' | ')}`);
  if (!CONTROL_ACTIONS.includes(action))
    throw new Error(`action — одно из: ${CONTROL_ACTIONS.join(' | ')} (получено: ${action})`);

  const attempt = args.attempt === undefined || args.attempt === null ? null : Number(args.attempt);
  if (attempt !== null && (!Number.isInteger(attempt) || attempt < 1))
    throw new Error('attempt — номер попытки (целое положительное число)');
  const force = args.force === true;
  const includeArchive = args.includeArchive === true;

  if (action === 'show') return controlShow(id);

  // Мутирующее действие: состояние читается живым API — без связи действие не выполняется.
  const live = await callOcw('GET', `/tasks/${encodeURIComponent(id)}/diagnose`);
  if (live.kind !== 'live') {
    // Запись не найдена — это ответ живого API, а не отсутствие связи.
    if (live.kind === 'http' && live.status === 404) {
      return `${SOURCE_LIVE} | действие=${action} отклонено: запись ${id} в очереди воркера не найдена`;
    }
    return `Источник: нет живого ответа API воркера | действие=${action} отклонено: действие требует живого API воркера (${flat(
      callErrorKind(live),
    )})`;
  }
  const data = maskSecretsIn(live.data) ?? {};
  const task = data.task ?? {};
  const status = String(task.status ?? '').toLowerCase();
  const attempts = Array.isArray(data.attempts) ? data.attempts : [];

  // Полная запись: cancelRequested и restored есть только в GET /tasks/:id.
  const record = await callOcw('GET', `/tasks/${encodeURIComponent(id)}`);
  if (record.kind !== 'live') {
    return `${SOURCE_LIVE} | действие=${action} отклонено: состояние записи не прочитано (${flat(
      workerError(record),
    )}) — действие не запускается, повтор автоматически не выполняется`;
  }
  const rec = maskSecretsIn(record.data) ?? {};
  const recAttempts = Array.isArray(rec.attempts) ? rec.attempts : [];

  if (action === 'cancel') {
    if (status === 'cancelled') {
      return `${SOURCE_LIVE} | действие=cancel отклонено: запись уже отменена — повторный отмен не выполняется`;
    }
    if (!CANCELABLE.includes(status)) {
      return `${SOURCE_LIVE} | действие=cancel отклонено: отменять можно запись в статусе ${CANCELABLE.join(
        '/',
      )} (текущий статус: ${status || 'неизвестен'})`;
    }
    if (rec.cancelRequested === true) {
      return `${SOURCE_LIVE} | действие=cancel отклонено: отмена уже запрошена и ещё выполняется — повтор не запускается`;
    }
    const res = await callOcw('POST', `/tasks/${encodeURIComponent(id)}/cancel`);
    if (res.kind !== 'live') {
      return controlUnconfirmed('cancel', res, ', повторный отмен не запускается');
    }
    const updated = maskSecretsIn(res.data) ?? {};
    return `${SOURCE_LIVE} | действие=cancel выполнено | запись=${id} | агент:${NICK} | статус=${dash(
      updated.status,
    )} | ошибка=${clip(updated.error, 200) || '—'} | ошибка очистки=${clip(updated.cleanupError, 200) || '—'}`;
  }

  if (action === 'retry' || action === 'retry-resume') {
    if (!RETRYABLE.includes(status)) {
      return `${SOURCE_LIVE} | действие=${action} отклонено: повтор доступен после ошибки или отмены (текущий статус: ${
        status || 'неизвестен'
      })`;
    }
    if (task.cleanupError) {
      return `${SOURCE_LIVE} | действие=${action} отклонено: у записи ошибка очистки (${clip(
        task.cleanupError,
        200,
      )}) — повтор заблокирован до устранения ошибки`;
    }
    const loop = data.loop?.detected === true || task.loop?.detected === true;
    if (loop && !force) {
      const reason = task.loop?.reason ?? data.loop?.reason ?? 'подробности в ocw_diagnose';
      return `${SOURCE_LIVE} | действие=${action} отклонено: зафиксировано зацикливание (${clip(
        reason,
        240,
      )}) — повтор требует force`;
    }
    const res = await callOcw('POST', `/tasks/${encodeURIComponent(id)}/retry`, {
      resume: action === 'retry-resume',
      force,
    });
    if (res.kind !== 'live') {
      return controlUnconfirmed(action, res, ', повтор не запускается');
    }
    const updated = maskSecretsIn(res.data) ?? {};
    return `${SOURCE_LIVE} | действие=${action} выполнено | запись=${id} | агент:${NICK} | статус=${dash(
      updated.status,
    )} | продолжение=${action === 'retry-resume' ? 'да' : 'нет'} | force=${force ? 'да' : 'нет'}`;
  }

  if (action === 'restore') {
    const target = controlAttempt(attempts, attempt);
    if (!target) {
      return `${SOURCE_LIVE} | действие=restore отклонено: попытка ${
        attempt ?? 'последняя'
      } в записи не найдена — восстанавливать нечего`;
    }
    if (String(target.outcome ?? '').toLowerCase() !== 'cancelled') {
      return `${SOURCE_LIVE} | действие=restore отклонено: восстановить можно только отменённую попытку (попытка ${dash(
        target.number,
      )}: ${target.outcome ?? 'незавершена'})`;
    }
    if (!target.cleanup?.archive) {
      return `${SOURCE_LIVE} | действие=restore отклонено: у отменённой попытки ${dash(
        target.number,
      )} нет архива (cleanup.archive) — восстановление невозможно`;
    }
    const recTarget = recAttempts.find((a) => Number(a?.number) === Number(target.number));
    if (recTarget?.restored) {
      return `${SOURCE_LIVE} | действие=restore отклонено: попытка ${dash(
        target.number,
      )} уже восстановлена — повторное восстановление не выполняется`;
    }
    const res = await callOcw('POST', `/tasks/${encodeURIComponent(id)}/restore`, {
      attempt: Number(target.number),
    });
    if (res.kind !== 'live') {
      return controlUnconfirmed('restore', res, ', повтор не запускается');
    }
    const restored = maskSecretsIn(res.data) ?? {};
    return `${SOURCE_LIVE} | действие=restore выполнено | запись=${id} | агент:${NICK} | попытка=${dash(
      restored.attempt,
    )} | worktree=${clip(restored.worktree, 240) || '—'} | изменений=${Array.isArray(restored.dirty) ? restored.dirty.length : '—'}`;
  }

  // action=export: попытка должна существовать, архив доставляется тем же кодом, что в ocw_export.
  const target = controlAttempt(attempts, attempt);
  if (!target) {
    return `${SOURCE_LIVE} | действие=export отклонено: попытка ${
      attempt ?? 'последняя'
    } в записи не найдена — экспортировать нечего`;
  }
  const exported = await exportAttemptToAgent({
    id,
    attempt: Number(target.number),
    includeArchive,
    task: null,
    label: `действие=export | запись=${id} | агент:${NICK}`,
  });
  return exported;
}

// tool: ocw_state
export const OCW_STATE_TOOL = {
  name: 'ocw_state',
  description:
    'In direct mode reads only the OCW snapshot, without daemon or Pack fallback. Otherwise Worker state from live API, otherwise published snapshot: freshness, current attempt, pause, resources, model. Worker hostname comes only from that source; client hostname is labelled separately. Unreachable or stale never means idle.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: ocwState,
};

// tool: ocw_queue
export const OCW_QUEUE_TOOL = {
  name: 'ocw_queue',
  description:
    'In direct mode shows TaskService refs separately from Worker queue IDs, without daemon calls or inferred identity. Otherwise Worker queue from the dev tracker in tracker execution order (order=queue), with position, project, dev task id, worker queue id, title, and enqueue time. Also shows the live worker API response (current and waiting count), the published worker snapshot (current and waiting/blocked with reasons), and mismatches between the tracker and the snapshot.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: int('maximum number of queued tasks (default: all)'),
      offset: int('skip this many queued tasks (default: 0)'),
    },
    additionalProperties: false,
  },
  handler: ocwQueue,
};

// tool: ocw_find
export const OCW_FIND_TOOL = {
  name: 'ocw_find',
  description:
    'In direct mode reads only matching snapshot rows, with unknown project and incomplete history explicitly marked; never calls daemon or Pack and never joins by devId. Otherwise Search worker queue records and their attempt history by dev task number and/or project. Shows the record id, dev task number, project, record status, creation time, the related dev task, and every attempt with its number, outcome, reason, duration, error and start/end times. Filters: devId (exact), project (substring, case-insensitive), status (record status: pending/blocked/running/completed/failed/cancelled), outcome (attempt outcome). The live worker API (GET /tasks, all statuses) is the full history; the published worker snapshot adds completed attempts missing from it and is the fallback when the worker is unreachable (limited to ~30 recent attempts).',
  inputSchema: {
    type: 'object',
    properties: {
      devId: int('dev task number (exact match)'),
      project: str('project name (substring, case-insensitive)'),
      status: str('record status: pending | blocked | running | completed | failed | cancelled'),
      outcome: str('attempt outcome: completed | failed | cancelled'),
      limit: int('maximum number of records (default: 50)'),
      offset: int('skip this many records (default: 0)'),
    },
    additionalProperties: false,
  },
  handler: ocwFind,
};

// tool: ocw_diagnose
export const OCW_DIAGNOSE_TOOL = {
  name: 'ocw_diagnose',
  description:
    'In direct mode reads only matching snapshot rows, with unknown project and incomplete history explicitly marked; never calls daemon or Pack and never joins by devId. Otherwise Full diagnostics of one worker queue record: task status, result, loop detection and dates; the related dev task (status, assignee, branch, checklist, url); every attempt with unit, branch, worktree, timings, outcome, reason, error, result, step and tool counters, session id, last useful step, last tool, network failure, artifacts, recovery and cleanup; the active command (pid, command, state, subState); loop details and all related worktrees of every project. Also shows the dev task created about the failure when such a link exists. The live worker API (GET /tasks/:id/diagnose) is the source; without a link only the published worker snapshot is available and the answer says so.',
  inputSchema: {
    type: 'object',
    properties: {
      id: str('worker queue record id (queue id)'),
    },
    required: ['id'],
    additionalProperties: false,
  },
  handler: ocwDiagnose,
};

// tool: ocw_errors
export const OCW_ERRORS_TOOL = {
  name: 'ocw_errors',
  description:
    'In direct mode returns error rows from the OCW snapshot only, without daemon or Pack calls; absence is inconclusive. Otherwise List of unsuccessful or blocked worker runs (failed, cancelled, blocked, timeout, idle, memory, start-failure) with filters and pagination. Each record shows the queue id, dev task number, project, record status, retry and network-wait state, the related dev task, and every unsuccessful attempt with its number, outcome, reason, duration, error and times. Filters: status (record status: failed/cancelled/blocked), outcome (attempt outcome or reason), devId (exact), project (substring, case-insensitive), limit (default: 50), offset (default: 0). The live worker API (GET /tasks, all statuses) is the full history; the published worker snapshot adds attempts missing from it and is the fallback when the worker is unreachable (limited to ~30 recent attempts).',
  inputSchema: {
    type: 'object',
    properties: {
      status: str('record status: failed | cancelled | blocked'),
      outcome: str('attempt outcome or reason: failed | cancelled | timeout | idle | memory | start-failure'),
      devId: int('dev task number (exact match)'),
      project: str('project name (substring, case-insensitive)'),
      limit: int('maximum number of records (default: 50)'),
      offset: int('skip this many records (default: 0)'),
    },
    additionalProperties: false,
  },
  handler: ocwErrors,
};

// tool: ocw_logs
export const OCW_LOGS_TOOL = {
  name: 'ocw_logs',
  description:
    'Log of one worker queue attempt, read from the live worker API with a byte cursor: attempt (attempt number, default: the last one), stream (output = agent log, journal = stages, tools = tool calls, system = systemd journal; default: output), offset (byte to start from, default: 0), limit (bytes to read, default: 256 KiB), filter (substring or /regular expression/, applied by the worker API). Returns the log text and the cursor: offset, next, size, complete, attempt, stream, lines. Long logs are read in parts: next is always on a line boundary, so continue from next without losing data. Only the live worker API holds log content — the published worker snapshot has none, so without a link the answer says that the log cannot be read.',
  inputSchema: {
    type: 'object',
    properties: {
      id: str('worker queue record id (queue id)'),
      attempt: int('attempt number (default: the last attempt)'),
      offset: int('byte offset to start from (default: 0)'),
      limit: int('number of bytes to read (default: 262144)'),
      filter: str('substring or /regular expression/ applied to the log text'),
      stream: str('log stream: output | journal | tools | system (default: output)'),
    },
    required: ['id'],
    additionalProperties: false,
  },
  handler: ocwLogs,
};

// tool: ocw_sessions
export const OCW_SESSIONS_TOOL = {
  name: 'ocw_sessions',
  description:
    'Saved worker sessions for a dev task from the build server: without attempt — the list of finished attempts (outcome, start and end time, attempt number, session identifier, whether the transcript was truncated, number of events); with attempt — that attempt with its transcript events (session, step, reasoning, text, tool calls, activity, outcome). The source is only the saved result on the build server (available even when the worker is off); there is no live worker API answer for sessions. Old attempts saved without a transcript are marked explicitly.',
  inputSchema: {
    type: 'object',
    properties: {
      devId: int('dev task number'),
      attempt: int('attempt number (default: list all saved attempts)'),
    },
    required: ['devId'],
    additionalProperties: false,
  },
  handler: ocwSessions,
};

// tool: ocw_live
export const OCW_LIVE_TOOL = {
  name: 'ocw_live',
  description:
    'Live worker session channel: latest messages, actions, progress and a fresh log tail for a dev task via the worker → build server channel (SSE, one-shot read, no subscription). Connects to GET /dev/session?task=<devId>&v=2 on the build server, waits for the snapshot event, then collects live events until maxEvents or timeoutMs, then closes the connection. Returns online status, the last attempt, fresh events, and a status: ok / timeout / worker_offline / no_task / server_error. Secrets in events are masked.',
  inputSchema: {
    type: 'object',
    properties: {
      devId: int('dev task number'),
      timeoutMs: int(
        `maximum wait time in ms (default: ${LIVE_DEFAULT_TIMEOUT_MS}, min: ${LIVE_MIN_TIMEOUT_MS}, max: ${LIVE_MAX_TIMEOUT_MS})`,
      ),
      maxEvents: int(
        `maximum number of fresh events to collect (default: ${LIVE_DEFAULT_MAX_EVENTS}, min: ${LIVE_MIN_MAX_EVENTS}, max: ${LIVE_MAX_MAX_EVENTS})`,
      ),
    },
    required: ['devId'],
    additionalProperties: false,
  },
  handler: ocwLive,
};

// tool: ocw_diff
export const OCW_DIFF_TOOL = {
  name: 'ocw_diff',
  description:
    'Changes of one worker attempt and the related worktrees: task (id, dev task number, status), attempt (number, branch, worktree path), project repository, change summary (branch, head commit, changed files, diff statistics — first 40 lines) and the related worktrees of every project (project, path, branch, head). attempt — attempt number (default: the last one). The source is only the live worker API (GET /tasks/:id/diff); the published worker snapshot holds no diff, so without a link the answer says that the diff is available only through the live worker API.',
  inputSchema: {
    type: 'object',
    properties: {
      id: str('worker queue record id (queue id)'),
      attempt: int('attempt number (default: the last attempt)'),
    },
    required: ['id'],
    additionalProperties: false,
  },
  handler: ocwDiff,
};

// tool: ocw_export
export const OCW_EXPORT_TOOL = {
  name: 'ocw_export',
  description:
    'Export of the artifacts of one worker attempt: the worker packs the attempt directory into a tar.gz (attempt number, archive size, whether the cancelled-worktree restore archive and the commits bundle are included). The path on the worker is not a delivery: when the file is readable on this host the tool delivers it — as an attachment of the dev task (task — dev task number; the attachment id is returned and the agent fetches it with dev_file_get) or as a local file in the agent cache; when the worker runs on another host the tool returns the path and says the file cannot be downloaded without host access. Archive contents are never printed (it may contain secrets) — only metadata.',
  inputSchema: {
    type: 'object',
    properties: {
      id: str('worker queue record id (queue id)'),
      attempt: int('attempt number (default: the last attempt)'),
      includeArchive: flag('include the cancelled worktree archive and the commits bundle in the export'),
      task: int('dev task number — attach the archive to that task so the agent can fetch it with dev_file_get'),
    },
    required: ['id'],
    additionalProperties: false,
  },
  handler: ocwExport,
};

// tool: ocw_control
export const OCW_CONTROL_TOOL = {
  name: 'ocw_control',
  description:
    'Control of one worker queue record: show (diagnostics of the record and its attempts), cancel (stop a running, pending or blocked record), retry (queue the record again after a failure or a cancellation), retry-resume (retry continuing the previous OpenCode session), restore (bring back the worktree of a cancelled attempt from its archive) and export (tar.gz of the attempt artifacts). The record state is read first (GET /tasks/:id/diagnose) and the action is refused when it does not fit: cancel needs running/pending/blocked, retry and retry-resume need failed/cancelled, a detected loop needs force, restore needs a cancelled attempt with cleanup.archive, export needs an existing attempt. Mutating actions go only through the live worker API (the worker itself updates the tracker) — without it they are refused; show also works from the published worker snapshot. The answer marks the source: live worker API response or worker snapshot.',
  inputSchema: {
    type: 'object',
    properties: {
      id: str('worker queue record id (queue id)'),
      action: str('action: show | cancel | retry | retry-resume | restore | export'),
      attempt: int('attempt number (default: the last attempt)'),
      force: flag('retry a record with a detected loop (repeats of the same step without progress)'),
      includeArchive: flag('include the cancelled worktree archive and the commits bundle in the export'),
    },
    required: ['id', 'action'],
    additionalProperties: false,
  },
  handler: ocwControl,
};

export const TOOLS = [
  OCW_STATE_TOOL,
  OCW_QUEUE_TOOL,
  OCW_FIND_TOOL,
  OCW_DIAGNOSE_TOOL,
  OCW_ERRORS_TOOL,
  OCW_LOGS_TOOL,
  OCW_SESSIONS_TOOL,
  OCW_LIVE_TOOL,
  OCW_DIFF_TOOL,
  OCW_EXPORT_TOOL,
  OCW_CONTROL_TOOL,
];

export const INSTRUCTIONS = `OCW_API_URL + OCW_API_TOKEN select direct OCW reads without Pack fallback. ocw_state, ocw_queue, ocw_find, ocw_errors and diagnose/show read only OCW snapshots in direct mode, without daemon or Pack calls. Local full diagnostics use OCW_URL/OCW_TOKEN with direct OCW_API selection unset; ocw_logs remains an explicit operator operation. Удалённый MCP-доступ к данным автономного OpenCode Worker (dev #517) с компьютера агента: через авторизованный сервер сборки (TFC_PACK_URL/TOKEN) и исходящий канал воркера → сервер публикации, без SSH-туннеля и без публикации loopback API (127.0.0.1:8790) в интернет. Источники: живой ответ API воркера (OCW_URL/TOKEN, ~/.config/ocw/client.json), сохранённый результат сервера сборки (трекер, сессии, вложения), сокращённый снимок состояния воркера (GET /dev/worker) — различаются явно. Инструменты: ocw_state (общее состояние), ocw_queue (очередь трекера, живое состояние и снимок с расхождениями), ocw_find (поиск записей воркера по dev-задаче и/или проекту: все попытки каждой записи, живой ответ воркера, снимок и трекер — постранично), ocw_diagnose (подробная диагностика выбранной записи очереди: все поля попыток, сеть, зацикливание, активная команда, worktree, связанная dev-задача), ocw_errors (список неуспешных и заблокированных запусков с фильтрами и пагинацией), ocw_logs (журнал попытки из живого API воркера с курсором: offset/next/size/complete, фильтр-подстрока или /регулярное выражение/, потоки output|journal|tools|system; журналы есть только в живом API, снимок их не содержит), ocw_sessions (сохранённые сессии воркера по dev-задаче: без attempt — список попыток (исход, время, номер, обрезка, число событий), с attempt — транскрипт этой попытки; источник — только сохранённый результат сервера сборки, живой ответ воркера для сессий не нужен), ocw_live (живой канал сессий воркера → сервер публикации через SSE: последние сообщения, действия, прогресс и свежий хвост журнала для dev-задачи, разовое чтение без подписки; статус ok / timeout / worker_offline / no_task / server_error, секреты замаскированы), ocw_diff (сводка изменений выбранной попытки и связанные worktree всех проектов: задача, попытка, репозиторий, ветка, коммит, изменённые файлы и статистика diff; diff есть только в живом API воркера, снимок его не содержит), ocw_export (экспорт артефактов попытки в tar.gz: номер попытки, размер, наличие архива восстановления; путь на воркере — не доставка: файл читается только на том же хосте, и тогда он доставляется агенту — вложением dev-задачи (task) или локальной копией в кеше агента, а с другого хоста честно сказано, что скачать нельзя; содержимое архива не печатается), ocw_control (управление записью очереди: show (диагностика), cancel (отмена), retry (повтор), retry-resume (повтор с продолжением сессии), restore (вернуть worktree отменённой попытки из архива), export (архив артефактов); перед любым изменяющим действием состояние записи читается через живой API воркера и неподходящее действие отклоняется — отменять можно только running/pending/blocked, повторять — только failed/cancelled, зацикливание требует force, восстановление — отменённая попытка с cleanup.archive; изменяющие действия идут только через живой API воркера (он сам обновляет трекер), без связи они отклоняются, а show работает и по снимку; в ответе указан источник данных). Добавляйте инструменты в список TOOLS этого файла и перезапускайте MCP-сервер после правки.`;
