/**
 * Управление очередью воркера из MCP (dev #486): диагностика попыток, журналы с курсором и управление.
 *
 * Источник данных — API самого worker (127.0.0.1:8790 на хосте воркера). Адрес и ключ берутся из
 * OCW_URL/OCW_TOKEN или из клиентского файла ~/.config/ocw/client.json. Если worker недостижим
 * (MCP запущен на другом хосте), показывается снимок, опубликованный воркером на сервере сборки, —
 * он беднее, но не врёт: полных попыток без доступа к worker не получить.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packServer } from '../pack-fetch.mjs';

const DEFAULT_URL = 'http://127.0.0.1:8790';

/** Адрес и ключ worker: переменные окружения, клиентский файл, затем значение по умолчанию. */
function client() {
  const file = process.env.OCW_CLIENT_CONFIG ?? path.join(os.homedir(), '.config/ocw/client.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    saved = {};
  }
  const url = process.env.OCW_URL ?? saved.url ?? DEFAULT_URL;
  const token = process.env.OCW_TOKEN ?? saved.token ?? null;
  return { url: url.replace(/\/$/, ''), token };
}

/** Запрос к worker: null — worker недостижим или отказал. */
async function call(method, route, body) {
  const { url, token } = client();
  if (!token) return { error: 'Нет ключа worker: задай OCW_TOKEN или ~/.config/ocw/client.json' };
  let response;
  try {
    response = await fetch(`${url}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return { error: `Worker недостижим (${url}): ${e.message}` };
  }
  const out = await response.json().catch(() => ({}));
  if (!response.ok) return { error: out.error ?? `HTTP ${response.status}` };
  return { data: out };
}

/** Снимок воркера с сервера сборки: доступен с любого хоста, но без подробностей попыток. */
async function snapshot() {
  const srv = packServer();
  if (!srv) return null;
  try {
    const response = await fetch(`${srv.url}/dev/worker`, {
      headers: { Authorization: `Bearer ${srv.token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const out = await response.json();
    return out?.worker ?? null;
  } catch {
    return null;
  }
}

/** Текст диагностики: то же, что печатает ocw diagnose. */
function diagnosisText(data) {
  const lines = [];
  const task = data.task ?? {};
  lines.push(`Задача очереди ${task.id} — dev #${task.devId}, проект ${task.project}, статус ${task.status}`);
  if (task.error) lines.push(`Ошибка: ${task.error}`);
  if (task.result)
    lines.push(
      `Итог: попытка ${task.result.attempt}, ${task.result.outcome}${task.result.reason ? ` (${task.result.reason})` : ''}`,
    );
  if (data.dev)
    lines.push(
      `Dev-задача: статус ${data.dev.status ?? '—'}, исполнитель ${data.dev.assignee ?? '—'}, ветка ${data.dev.branch ?? '—'}${
        data.dev.url ? ` — ${data.dev.url}` : ''
      }`,
    );
  lines.push(`Попыток: ${data.attempts?.length ?? 0}`);
  for (const attempt of data.attempts ?? []) {
    const duration = attempt.durationMs ? `${Math.round(attempt.durationMs / 1000)} с` : 'не завершена';
    lines.push(
      `— попытка ${attempt.number}: ${attempt.outcome ?? 'выполняется'}${attempt.reason ? ` (${attempt.reason})` : ''}, ${duration}, unit ${attempt.unit}, ветка ${attempt.branch}`,
    );
    if (attempt.error) lines.push(`    ошибка: ${attempt.error}`);
    if (attempt.network?.endpoint || attempt.network?.status)
      lines.push(
        `    сеть: ${attempt.network.operation ?? '—'}${attempt.network.endpoint ? ` ${attempt.network.endpoint}` : ''}${
          attempt.network.status ? ` HTTP ${attempt.network.status}` : ''
        }${attempt.network.cause?.code ? ` ${attempt.network.cause.code}` : ''}`,
      );
    const useful = attempt.lastUsefulStep;
    if (useful) lines.push(`    последний полезный шаг: ${useful.stage}/${useful.event} — ${useful.detail ?? ''}`);
    if (attempt.lastTool)
      lines.push(
        `    последний инструмент: ${attempt.lastTool.name}${attempt.lastTool.title ? ` — ${attempt.lastTool.title}` : ''}`,
      );
    lines.push(
      `    артефакты: ${(attempt.artifacts ?? []).map((a) => `${a.name} (${a.bytes} Б)`).join(', ') || 'нет'}`,
    );
  }
  if (data.current?.command)
    lines.push(`Активная команда: pid ${data.current.command.pid} — ${data.current.command.command}`);
  if (data.loop?.detected) lines.push(`Зацикливание: ${data.loop.reason}`);
  return lines.join('\n');
}

/** Снимок без доступа к worker: честно говорит, что это только опубликованное состояние. */
function snapshotText(data) {
  const lines = [
    'Полные попытки недоступны: worker не отвечает. Показан опубликованный снимок.',
    `Хост: ${data.host ?? '—'}`,
  ];
  if (data.current)
    lines.push(
      `Текущая: dev #${data.current.devId}, очередь ${data.current.queueId}, попытка ${data.current.attempt?.number}, ветка ${data.current.attempt?.branch ?? '—'}`,
    );
  if (data.current?.lastUsefulStep)
    lines.push(
      `Последний полезный шаг: ${data.current.lastUsefulStep.stage}/${data.current.lastUsefulStep.event} — ${data.current.lastUsefulStep.detail ?? ''}`,
    );
  if (data.waiting?.length) lines.push(`В очереди: ${data.waiting.map((w) => `#${w.devId} (${w.status})`).join(', ')}`);
  if (data.history?.length)
    for (const h of data.history.slice(0, 10))
      lines.push(
        `— dev #${h.devId}: попытка ${h.number}, ${h.outcome}${h.reason ? ` (${h.reason})` : ''}${
          h.durationMs ? `, ${Math.round(h.durationMs / 1000)} с` : ''
        }${h.error ? ` — ${h.error}` : ''}`,
      );
  if (data.error) lines.push(`Ошибка worker: ${data.error}`);
  return lines.join('\n');
}

async function workerDiagnose(a) {
  if (!a.id) throw new Error('Нужен id — идентификатор записи очереди (ocw list)');
  const result = await call('GET', `/tasks/${encodeURIComponent(a.id)}/diagnose`);
  if (result.data) return diagnosisText(result.data);
  const data = await snapshot();
  if (data) return `${snapshotText(data)}\nПричина: ${result.error}`;
  throw new Error(result.error ?? 'Worker недоступен и снимок не опубликован');
}

async function workerLogs(a) {
  if (!a.id) throw new Error('Нужен id — идентификатор записи очереди (ocw list)');
  const query = new URLSearchParams();
  if (a.attempt) query.set('attempt', String(a.attempt));
  if (a.offset !== undefined) query.set('offset', String(a.offset));
  if (a.limit !== undefined) query.set('limit', String(a.limit));
  if (a.filter) query.set('filter', String(a.filter));
  if (a.stream) query.set('stream', String(a.stream));
  const result = await call('GET', `/tasks/${encodeURIComponent(a.id)}/logs?${query.toString()}`);
  if (result.error) throw new Error(result.error);
  const data = result.data ?? {};
  const head = `Поток ${data.stream}, попытка ${data.attempt ?? '—'}: байты ${data.offset ?? 0}–${data.next ?? 0} из ${data.size ?? 0}${
    data.complete ? ', прочитан целиком' : ', есть продолжение'
  }`;
  return `${head}\n\n${data.text ?? ''}`;
}

async function workerControl(a) {
  if (!a.id) throw new Error('Нужен id — идентификатор записи очереди (ocw list)');
  const action = a.action ?? 'show';
  if (action === 'show') return workerDiagnose(a);
  if (action === 'cancel') {
    const result = await call('POST', `/tasks/${encodeURIComponent(a.id)}/cancel`, {});
    if (result.error) throw new Error(result.error);
    return `Задача ${a.id} отменена. Статус: ${result.data?.status ?? '—'}.`;
  }
  if (action === 'retry' || action === 'retry-resume') {
    const result = await call('POST', `/tasks/${encodeURIComponent(a.id)}/retry`, {
      resume: action === 'retry-resume',
      force: a.force === true,
    });
    if (result.error) throw new Error(result.error);
    return `Задача ${a.id} поставлена в очередь (${action}). Статус: ${result.data?.status ?? '—'}.`;
  }
  if (action === 'restore') {
    const result = await call('POST', `/tasks/${encodeURIComponent(a.id)}/restore`, {
      attempt: a.attempt ? Number(a.attempt) : undefined,
    });
    if (result.error) throw new Error(result.error);
    return `Worktree восстановлен: ${result.data?.worktree ?? '—'} (изменений: ${result.data?.dirty?.length ?? 0}).`;
  }
  if (action === 'export') {
    const result = await call('POST', `/tasks/${encodeURIComponent(a.id)}/export`, {
      attempt: a.attempt ? Number(a.attempt) : undefined,
      includeArchive: a.includeArchive === true,
    });
    if (result.error) throw new Error(result.error);
    return `Экспорт попытки ${result.data?.attempt ?? '—'}: ${result.data?.file ?? '—'} (${result.data?.bytes ?? 0} Б).`;
  }
  throw new Error(`Неизвестное действие: ${action}`);
}

const str = (description) => ({ type: 'string', description });

export const WORKER_TOOLS = [
  {
    name: 'worker_diagnose',
    description:
      'Диагностика записи очереди worker: все попытки с причинами, последний полезный шаг, активная команда, длительность, проверяемые артефакты, состояние dev-задачи, повтор одного шага без прогресса. id — идентификатор очереди (ocw list).',
    inputSchema: { type: 'object', properties: { id: str('идентификатор записи очереди') }, required: ['id'] },
    handler: workerDiagnose,
  },
  {
    name: 'worker_logs',
    description:
      'Журнал попытки worker с курсором: offset — байт, с которого читать, limit — сколько байт, filter — подстрока или /регулярное/. Потоки: output (журнал агента), journal (стадии), tools (вызовы инструментов), system (журнал systemd).',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('идентификатор записи очереди'),
        attempt: { type: 'integer', description: 'номер попытки (по умолчанию последняя)' },
        offset: { type: 'integer', description: 'байт начала чтения' },
        limit: { type: 'integer', description: 'сколько байт отдать' },
        filter: str('подстрока или /регулярное выражение/'),
        stream: str('output | journal | tools | system'),
      },
      required: ['id'],
    },
    handler: workerLogs,
  },
  {
    name: 'worker_control',
    description:
      'Управление записью очереди worker: show (диагностика), cancel (отмена), retry (повтор), retry-resume (продолжение сессии), restore (вернуть worktree отменённой попытки из архива), export (архив артефактов). Повтор после зацикливания требует force.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('идентификатор записи очереди'),
        action: { type: 'string', description: 'show | cancel | retry | retry-resume | restore | export' },
        attempt: { type: 'integer', description: 'номер попытки для restore/export' },
        force: { type: 'boolean', description: 'повтор при зафиксированном зацикливании' },
        includeArchive: { type: 'boolean', description: 'включить архив worktree в экспорт' },
      },
      required: ['id'],
    },
    handler: workerControl,
  },
];
