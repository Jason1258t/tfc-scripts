// OCW_URL относится к самому демону. Реквизиты отдельного сервера никогда не берём из настроек Pack.
export function readServer(legacy, env = process.env) {
  if (env.OCW_API_URL === undefined && env.OCW_API_TOKEN === undefined) return legacy();
  const token = env.OCW_API_TOKEN?.trim();
  if (!env.OCW_API_URL || !token) throw new Error('Для прямого чтения нужны OCW_API_URL и OCW_API_TOKEN');
  const url = new URL(env.OCW_API_URL);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('OCW_API_URL должен быть HTTPS-адресом сервера без пути и реквизитов');
  return { url: url.origin, token, direct: true };
}

export async function readSnapshot(legacy) {
  const srv = readServer(legacy);
  if (!srv) return null;
  try {
    const response = await fetch(srv.url + '/dev/worker', {
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + srv.token },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return null;
    return (await response.json())?.worker ?? null;
  } catch {
    return null;
  }
}

// Инструменты поиска по devId работают в одном явно выбранном пространстве TFC.
export async function readTasks(srv, pathname, namespace = process.env.OCW_TASK_NAMESPACE ?? 'tfc:pack/pack') {
  const match = /^tasks\/(\d+)(?:\?notes=\d+)?$/.exec(pathname);
  if (!match && pathname !== 'tasks?status=queued&order=queue') throw new Error('Неизвестный маршрут чтения задач');
  const prefix = namespace ? namespace + ':' : '';
  const path = match ? '/tasks/' + encodeURIComponent(prefix + match[1]) : '/tasks?state=queued&sort=queued_at';
  const res = await fetch(srv.url + path, {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + srv.token },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error('TaskService HTTP ' + res.status);
  const data = await res.json();
  const convert = (task) => {
    const ref = String(task.id);
    const id = ref.startsWith(prefix) ? Number(ref.slice(prefix.length)) : NaN;
    if (!Number.isSafeInteger(id) || id < 1 || ref !== prefix + id || (match && id !== Number(match[1])))
      throw new Error('Задача вне пространства devId');
    return { ...task, taskRef: ref, id, status: task.state, assignee: task.executor };
  };
  if (match) return { task: convert(data), notes: data.notes, links: data.links };
  if (!Array.isArray(data.tasks) || data.tasks.some((t) => t.state !== 'queued'))
    throw new Error('TaskService вернул некорректную очередь');
  return { tasks: data.tasks.map(convert) };
}

// Снимок ограничен историей издателя. Строки разных разделов не объединяются по devId или номеру попытки.
export async function readDirectRecords(legacy, args = {}, errorsOnly = false) {
  const snapshot = await readSnapshot(legacy);
  if (!snapshot) throw Error('Снимок OCW недоступен или не опубликован. Локальный демон и Pack не запрашивались.');
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (args.id !== undefined && (typeof args.id !== 'string' || !uuid.test(args.id)))
    throw Error('Нужен UUID записи Worker. TaskRef и номер карточки не являются QueueId.');
  const rows = [];
  const add = (source, row) => {
    if (!row || typeof row.queueId !== 'string' || !uuid.test(row.queueId)) return;
    if (args.id && row.queueId !== args.id) return;
    if (args.devId && row.devId !== args.devId) return;
    if (
      args.project &&
      (typeof row.project !== 'string' || !row.project.toLowerCase().includes(args.project.toLowerCase()))
    )
      return;
    if (args.status && row.status !== args.status) return;
    const outcome = row.outcome ?? row.attempt?.outcome;
    const reason = row.reason ?? row.attempt?.reason;
    if (args.outcome && outcome !== args.outcome && reason !== args.outcome) return;
    if (
      errorsOnly &&
      !['failed', 'cancelled', 'blocked'].includes(row.status) &&
      !['failed', 'cancelled'].includes(outcome) &&
      !row.error
    )
      return;
    const item = {
      source,
      queueId: row.queueId,
      project: row.project ?? null,
      devId: row.devId ?? null,
      status: row.status ?? null,
      attempt: row.number ?? row.attempt?.number ?? null,
      outcome: outcome ?? null,
      reason: reason ?? null,
    };
    rows.push(item);
  };
  add('current', snapshot.current);
  for (const [id, row] of Object.entries(snapshot.currentByExecutor ?? {})) add('executor:' + id, row);
  for (const row of snapshot.waiting ?? []) add('waiting', row);
  for (const row of snapshot.history ?? []) add('history', row);
  const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isSafeInteger(args.limit) && args.limit >= 0 ? args.limit : 50;
  const age = Number.isSafeInteger(snapshot.publishedAt) ? Date.now() - snapshot.publishedAt : null;
  return [
    'Источник: опубликованный снимок OCW, без обращения к локальному демону.',
    'Свежесть: ' + (age === null || age < 0 ? 'неизвестна' : age > 90000 ? 'снимок устарел' : 'в пределах 90 секунд'),
    'Совпавших строк снимка: ' + rows.length + '; показано: ' + rows.slice(offset, offset + limit).length,
    JSON.stringify(rows.slice(offset, offset + limit)),
    'Полная история, активная команда и локальные артефакты недоступны. Отсутствие совпадений не доказывает отсутствия записи или ошибок. Проект без явного поля неизвестен и не выводится из devId. Карточка TaskService здесь не запрашивается.',
  ].join('\n');
}
