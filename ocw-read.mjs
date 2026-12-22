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
