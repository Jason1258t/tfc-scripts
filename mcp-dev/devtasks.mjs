/**
 * Задачи разработки для tfc-plans-dev: журнал работ агентов на сервере сборки (SQLite, /dev/… — см.
 * server/pack-server/lib/dev.mjs, docs/plans/dev-tracker.md). Ни одного чтения Firestore.
 * Адрес и ключ — как у npm run pack:fetch: TFC_PACK_URL / TFC_PACK_TOKEN, .env.local или вход в программу tfc.
 * Подпись записей — TFC_AGENT_NICK, иначе имя запустившего агента (scripts/mcp/env.mjs).
 */
import { NICK } from '../mcp/env.mjs';
import { packServer } from '../pack-fetch.mjs';
import { logTools, noteLine } from './devlog.mjs';
import { devFileGet, devFilePut, filesBlock } from './files.mjs';
import { checkTools } from './devchecks.mjs';
import { linkTools, linksBlock } from './devlinks.mjs';

const SITE = 'https://tfc-plans-fd2c.web.app/dev';

const STATUS_RU = {
  backlog: 'потом',
  todo: 'надо',
  queued: 'в очереди воркера',
  doing: 'в работе',
  review: 'проверка',
  done: 'готово',
  dropped: 'отменена',
};
const KIND_RU = { feature: 'фича', fix: 'фикс', refactor: 'рефакторинг', docs: 'доки', infra: 'инфра', idea: 'идея' };
const OPEN = ['backlog', 'todo', 'queued', 'doing', 'review'];

export async function api(method, pathname, body) {
  const srv = packServer();
  if (!srv) throw new Error('нет адреса сервера сборки: TFC_PACK_URL и TFC_PACK_TOKEN в .env.local или вход в tfc');
  const res = await fetch(`${srv.url}/dev/${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${srv.token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify({ by: NICK, ...body }) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `${res.status} ${res.statusText}`);
  return out;
}

const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60_000);
  if (m < 60) return `${m} мин назад`;
  if (m < 48 * 60) return `${Math.round(m / 60)} ч назад`;
  return `${Math.round(m / 1440)} дн назад`;
};
const day = (t) => new Date(t).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });

function line(t) {
  const tags = [STATUS_RU[t.status], KIND_RU[t.kind], t.area].filter(Boolean).join(' · ');
  const who = t.assignee ? ` — ${t.assignee}` : '';
  const extra = [t.notes ? `${t.notes} зап.` : '', t.docs ? `планов ${t.docs}` : '', t.branch ?? '']
    .filter(Boolean)
    .join(', ');
  return `#${t.id} [${tags}] P${t.priority} ${t.title}${who}${extra ? ` (${extra})` : ''} · ${ago(t.updatedAt)}`;
}

/** Журнал в dev_get: длинные записи обрезаются, отчёты — всегда и целиком */
const NOTE_CLIP = 600;

function full({ task: t, notes, noteCount, docs, links }, reports = []) {
  const out = [
    `#${t.id} ${t.title}`,
    `статус: ${STATUS_RU[t.status]} (${t.status}) · вид: ${t.kind} · область: ${t.area ?? '—'} · важность P${t.priority}`,
    `исполнитель: ${t.assignee ?? '—'} · ветка: ${t.branch ?? '—'} · автор: ${t.author} · создана ${day(t.createdAt)}` +
      (t.doneAt ? ` · закрыта ${day(t.doneAt)}` : ''),
    `воркеру разрешено брать: ${t.workerMayTake === false ? 'нет' : 'да'}`,
    `rev: ${t.rev} · ${SITE}?task=${t.id}`,
  ];
  if (t.body) out.push('', t.body);
  if (t.checklist.length) {
    const done = t.checklist.filter((c) => c.done).length;
    out.push(
      '',
      t.checklistLegacy
        ? `Чек-лист ${done}/${t.checklist.length} (старый формат закрытой задачи, только чтение):`
        : `Чек-лист ${done}/${t.checklist.length} (номера для dev_check, не сдвигаются):`,
      ...t.checklist.map((c) => `${c.num ?? '—'}. [${c.done ? 'x' : ' '}] ${c.text}`),
    );
  }
  if (docs.length) out.push('', 'Планы:', ...docs.map((d) => `- ${d.id} «${d.title}» (${d.size} симв., rev ${d.rev})`));
  out.push(...linksBlock(links));
  const older = reports.filter((r) => !notes.some((n) => n.id === r.id));
  if (older.length) out.push('', 'Отчёты:', ...older.map((n) => noteLine(n)));
  if (notes.length) {
    const more = notes.length < noteCount ? ` — раньше: dev_log id=${t.id} before=${notes[0].id}` : '';
    out.push('', `Журнал (${notes.length} из ${noteCount})${more}:`);
    for (const n of notes) out.push(noteLine(n, n.kind === 'report' ? 0 : NOTE_CLIP));
  }
  return out.join('\n');
}

/** Поля задачи из аргументов: checklist — только при создании, потом пункты правит dev_check */
function fields(a) {
  const f = {};
  for (const k of [
    'title',
    'body',
    'kind',
    'area',
    'status',
    'priority',
    'assignee',
    'branch',
    'checklist',
    'note',
    'force',
    'workerMayTake',
    'project',
  ])
    if (a[k] !== undefined) f[k] = a[k];
  // «me» — сам агент: так он не подпишет задачу чужим ником по привычке
  if (f.assignee === 'me') f.assignee = NICK;
  return f;
}

async function devList(a) {
  const p = new URLSearchParams();
  const status = a.status ?? (a.all ? null : OPEN.join(','));
  if (status) p.set('status', status);
  for (const k of ['kind', 'area', 'assignee']) if (a[k]) p.set(k, a[k] === 'me' && k === 'assignee' ? NICK : a[k]);
  if (a.query) p.set('q', a.query);
  const { tasks } = await api('GET', `tasks?${p}`);
  // Сначала в работе и важные, потом по свежести
  const rank = { doing: 0, review: 1, todo: 2, queued: 3, backlog: 4, done: 5, dropped: 6 };
  tasks.sort((x, y) => rank[x.status] - rank[y.status] || y.priority - x.priority || y.updatedAt - x.updatedAt);
  const offset = a.offset ?? 0;
  const limit = a.limit ?? 30;
  const page = tasks.slice(offset, offset + limit);
  if (!tasks.length) return 'Задач не найдено.';
  const more =
    tasks.length > offset + limit ? `\nЕщё ${tasks.length - offset - limit} — offset=${offset + limit}.` : '';
  return `Задач: ${tasks.length}${status ? ` (статус ${status})` : ''}\n${page.map(line).join('\n')}${more}`;
}

async function devGet(a) {
  const [r, log] = await Promise.all([
    api('GET', `tasks/${a.id}?notes=${a.notes ?? 5}`),
    api('GET', `tasks/${a.id}/notes?kind=report&limit=200`),
  ]);
  return [full(r, log.notes), ...filesBlock(a.id, r.files)].join('\n');
}

async function devCreate(a) {
  const r = await api('POST', 'tasks', fields(a));
  return `Создана #${r.task.id} (rev ${r.task.rev}).\n${line(r.task)}`;
}

async function devUpdate(a) {
  const body = { ...fields(a), baseRev: a.baseRev };
  if (a.report) {
    body.note = a.report;
    body.noteKind = 'report';
  }
  const r = await api('PATCH', `tasks/${a.id}`, body);
  return `Обновлена #${r.task.id} (rev ${r.task.rev}).\n${line({ ...r.task, notes: r.noteCount, docs: r.docs.length })}`;
}

async function devNote(a) {
  const r = await api('POST', `tasks/${a.id}/notes`, {
    text: a.text,
    kind: a.report ? 'report' : 'note',
    item: a.item,
  });
  return `Запись note:${r.notes.at(-1).id} добавлена в #${r.task.id} (всего ${r.noteCount}).`;
}

async function devDocPut(a) {
  const body = {};
  for (const k of ['title', 'content', 'task', 'item']) if (a[k] !== undefined) body[k] = a[k];
  if (a.id === undefined) {
    if (!body.title && body.task) body.title = `План: #${body.task}`;
    const { doc } = await api('POST', 'docs', body);
    return `Создан план ${doc.id} «${doc.title}» (rev ${doc.rev}).`;
  }
  const { doc } = await api('PATCH', `docs/${a.id}`, { ...body, baseRev: a.baseRev });
  return `План ${doc.id} «${doc.title}» сохранён (rev ${doc.rev}).`;
}

async function devPrepare(a) {
  const r = await api('POST', `tasks/${a.id}/prepare`, { baseRev: a.baseRev });
  return `${r.changed ? 'Подготовлена' : 'Уже готова'} цепочка: ${r.ids.map((id) => '#' + id).join(' → ')}. Запуск — обычным dev_start.`;
}

/**
 * Полная пересортировка очереди воркера.
 * preview=true — только отчёт, queued_at не меняется.
 * preview=false — применяет через POST /dev/queue (тот же API, что панель сайта).
 * checkDeps — транзитивный поиск внешних блокеров через links kind=blocks.
 */
async function queueReorder(a) {
  const { ids, preview = true, checkDeps = true } = a;
  // b. Валидация ids: массив, не пустой, все целые, без повторов
  if (!Array.isArray(ids) || !ids.length) throw new Error('ids — обязательный непустой массив номеров задач');
  if (!ids.every(Number.isInteger)) throw new Error('ids — только целые номера задач');
  if (new Set(ids).size !== ids.length) throw new Error('ids — без повторов');

  // a. Текущий порядок очереди
  const { tasks: current } = await api('GET', 'tasks?status=queued&order=queue');
  const currentIds = current.map((t) => t.id);
  const currentSet = new Set(currentIds);
  const idSet = new Set(ids);

  // c. Валидация состава: точное совпадение множеств
  const missing = currentIds.filter((id) => !idSet.has(id));
  const extra = ids.filter((id) => !currentSet.has(id));
  if (missing.length || extra.length) {
    const parts = [];
    if (missing.length) parts.push(`отсутствуют в запросе: #${missing.join(', #')}`);
    if (extra.length) parts.push(`лишние, не в очереди: #${extra.join(', #')}`);
    throw new Error(`Состав не совпадает с очередью (${currentIds.length} задач): ${parts.join('; ')}`);
  }

  const byId = new Map(current.map((t) => [t.id, t]));
  const queuedSet = new Set(ids);

  // d. Транзитивный поиск внешних блокеров через links kind=blocks
  let blockers = [];
  if (checkDeps) {
    const visited = new Set(); // task id уже обработан как потенциальный блокер
    const blockerMap = new Map(); // id -> { id, title, status, path: string[] }
    const fullCache = new Map(); // task id -> links

    async function getLinks(taskId) {
      if (fullCache.has(taskId)) return fullCache.get(taskId);
      const full = await api('GET', `tasks/${taskId}?notes=0`);
      const links = (full.links || []).filter((l) => l.kind === 'blocks' && l.target.task === taskId);
      fullCache.set(taskId, links);
      return links;
    }

    // path — цепочка от queued-задачи к текущему блоку: ["#Q", "#P1", ...]
    async function collect(taskId, path) {
      const links = await getLinks(taskId);
      for (const link of links) {
        const predId = link.source.task;
        const predStatus = link.source.status;
        if (predId === undefined || visited.has(predId)) continue;
        visited.add(predId);

        // Внутри очереди — не внешний блокер (порядок сам его расставит)
        if (queuedSet.has(predId)) continue;
        // Завершён — не блокер
        if (predStatus === 'done') continue;

        // Внешний блокер: не в очереди и не done
        const blockerPath = [...path, `#${predId}`];
        blockerMap.set(predId, {
          id: predId,
          title: link.source.label ?? `#${predId}`,
          status: predStatus,
          path: blockerPath,
        });
        // Идём транзитивно дальше через этого блокера (ещё не done)
        await collect(predId, blockerPath);
      }
    }

    for (const taskId of ids) {
      await collect(taskId, [`#${taskId}`]);
    }

    blockers = Array.from(blockerMap.values());
  }

  // e. Preview — только отчёт, queued_at не трогаем
  if (preview) {
    const currentPos = new Map(current.map((t, i) => [t.id, i]));
    const moved = ids.filter((id, i) => currentPos.get(id) !== i);

    const lines = [];
    lines.push('Пересортировка очереди воркера (preview — изменения не применяются, queued_at не меняется)');
    lines.push('');
    lines.push(`Текущий порядок (${current.length}):`);
    lines.push(...current.map((t, i) => `  ${i + 1}. #${t.id} ${t.title} (${t.status})`));
    lines.push('');
    lines.push(`Запрошенный порядок (${ids.length}):`);
    lines.push(
      ...ids.map((id) => {
        const t = byId.get(id);
        return `  ${ids.indexOf(id) + 1}. #${id} ${t?.title ?? '?'} (${t?.status ?? '?'})`;
      }),
    );
    lines.push('');
    if (moved.length) {
      lines.push(`Перемещаются (${moved.length}):`);
      lines.push(...moved.map((id) => `  #${id} «${byId.get(id).title}»`));
    } else {
      lines.push('Изменений порядка нет.');
    }
    lines.push('');
    lines.push(`Внешние блокеры (${blockers.length}):`);
    if (blockers.length) {
      for (const b of blockers) {
        lines.push(`  #${b.id} «${b.title}» (${b.status}) — зависимость: ${b.path.join(' ← ')}`);
      }
    } else {
      lines.push('  нет');
    }
    lines.push('');
    const verdict = blockers.length
      ? 'Вердикт: есть внешние блокеры — отмена (не применять без снятия блокеров).'
      : 'Вердикт: можно применять.';
    lines.push(verdict);

    return lines.join('\n');
  }

  // f. Применяем через тот же POST /dev/queue, что использует панель сайта
  const r = await api('POST', 'queue', { ids });
  return `Очередь пересортирована (${r.tasks?.length ?? ids.length} задач). queued_at обновлён по новому порядку. running/doing задачи и связи не трогаются.`;
}

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const TASK_PROPS = {
  title: str('title'),
  body: str('description, markdown'),
  kind: { type: 'string', enum: Object.keys(KIND_RU), description: 'kind (default feature)' },
  area: str(
    'area — короткий ярлык: site, mcp, addon, server, pack, app, agents или своя область (например "контент"); "-" clears',
  ),
  status: {
    type: 'string',
    enum: Object.keys(STATUS_RU),
    description: 'status (default todo); queued — to the worker queue',
  },
  priority: int('0 low … 3 urgent (default 1)'),
  assignee: str(`agent/person nick; "me" = you (${NICK}); "-" clears`),
  branch: str('git branch, e.g. feat/dev-tracker; "-" clears'),
  project: str(`к какому репозиторию относится задача, например "opencode-worker"`),
  workerMayTake: {
    type: 'boolean',
    description: 'Worker may execute this task (default true); false requires removing it from queue first.',
  },
  note: str('work-log entry added with this change'),
  force: {
    type: 'boolean',
    description: 'close as done although items/predecessor are unfinished; needs note — the reason (logged)',
  },
};

export const DEV_TOOLS = [
  {
    name: 'dev_file_get',
    description:
      'Read an attachment of a dev task (pack server): image content for PNG/JPEG/WebP/GIF (also up to 6 from a zip), local paths for all files; zip is unpacked next to it. Verifies task ownership and SHA256; cached in ~/.cache/tfc-plans/dev-files. Does not analyse logs automatically.',
    inputSchema: {
      type: 'object',
      properties: { task: int('dev task number'), id: str('attachment id from dev_get') },
      required: ['task', 'id'],
    },
    handler: devFileGet,
  },
  {
    name: 'dev_file_put',
    description: `Write: attach files to a dev task (pack server, signed ${NICK}) — stand evidence, screenshots, logs, reports. path — a file, a folder or a list; a folder goes as one zip (name or <folder>.zip), each=true — every file separately (max 50), zip=true — several paths in one zip. report=true names the zip *.report.zip — the site opens it in the report viewer; an ordinary archive stays .zip. Up to 50 MB per file; types: images, text/logs/json/md, zip/gz/7z, nbt/schem, jar, pdf, video. The same file with the same name is not stored twice. Shows on the site task and in dev_get.`,
    inputSchema: {
      type: 'object',
      properties: {
        task: int('dev task number'),
        path: { type: ['string', 'array'], items: { type: 'string' }, description: 'file or folder path, or a list' },
        name: str('attachment name (single file or the zip)'),
        each: { type: 'boolean', description: 'folder: one attachment per file instead of a zip' },
        zip: { type: 'boolean', description: 'pack all paths into one zip' },
        report: {
          type: 'boolean',
          description: 'name the zip as a report (*.report.zip) so the site opens it in the report viewer',
        },
      },
      required: ['task', 'path'],
    },
    handler: devFilePut,
  },
  {
    name: 'dev_list',
    description:
      'Dev tasks (pack server, not Firestore): open ones by default (backlog/todo/queued/doing/review), in-progress and important first. Filter by words, status (comma list), kind, area, assignee ("-" — nobody).',
    inputSchema: {
      type: 'object',
      properties: {
        query: str('words in #id, title, description, branch'),
        status: str('comma list of backlog,todo,queued,doing,review,done,dropped'),
        kind: str('comma list of kinds'),
        area: str('comma list of areas'),
        assignee: str(`nick, "me" (${NICK}) or "-"`),
        all: { type: 'boolean', description: 'all statuses incl. done' },
        limit: int('default 30'),
        offset: int('start offset'),
      },
    },
    handler: devList,
  },
  {
    name: 'dev_get',
    description:
      'Whole dev task: description, checklist, plan docs, all reports, last 5 work-log entries (note:<id>; older — dev_log), rev for dev_update, attachments (pack server; dev_file_get opens them, dev_file_put adds).',
    inputSchema: {
      type: 'object',
      properties: { id: int('task number'), notes: int('how many last log entries (default 5)') },
      required: ['id'],
    },
    handler: devGet,
  },
  {
    name: 'dev_create',
    description: `Write: new dev task signed ${NICK}. Start of work — status "doing", assignee "me" (= ${NICK}), branch.`,
    inputSchema: {
      type: 'object',
      properties: {
        ...TASK_PROPS,
        checklist: { type: 'array', items: {}, description: 'initial items: strings or { text, done }' },
      },
      required: ['title'],
    },
    handler: devCreate,
  },
  {
    name: 'dev_update',
    description:
      'Write: change passed fields. baseRev from dev_get is required with title or body, optional otherwise; refuses if changed since. A status change logs itself. For routine steps use dev_start, dev_check, dev_finish.',
    hint:
      'Пункты чек-листа — dev_check. status=done проверяется как dev_finish: неотмеченные пункты, незакрытый ' +
      'предшественник и остаток в отчёте — 409, пока не force=true с причиной в note.',
    inputSchema: {
      type: 'object',
      properties: {
        id: int('task number'),
        baseRev: int('rev, required with title or body'),
        ...TASK_PROPS,
        report: str('final report entry'),
      },
      required: ['id'],
    },
    handler: devUpdate,
  },
  {
    name: 'dev_note',
    description: 'Write: append a work-log entry to a dev task (no rev needed).',
    inputSchema: {
      type: 'object',
      properties: {
        id: int('task number'),
        text: str('entry, Russian'),
        report: { type: 'boolean' },
        item: { type: ['integer', 'string'], description: 'checklist item this entry is about: 3 or "#175.3"' },
      },
      required: ['id', 'text'],
    },
    handler: devNote,
  },
  {
    name: 'dev_doc_put',
    description:
      'Write: without id — new plan doc (title defaults to «План: #task»); with id + baseRev — edit passed fields. content — whole markdown (one fragment — dev_doc_edit, adding — dev_doc_append); task — task number or "-".',
    inputSchema: {
      type: 'object',
      properties: {
        id: int('doc id'),
        baseRev: int('rev from dev_doc_get'),
        title: str('title'),
        content: str('whole markdown'),
        task: { type: ['integer', 'string'], description: 'main task: number or "-"; more tasks — dev_link' },
        item: { type: ['integer', 'string'], description: 'link to a checklist item: number in the task or "#175.3"' },
      },
    },
    handler: devDocPut,
  },
  {
    name: 'dev_queue_reorder',
    description:
      'Full reorder of the worker queue (pack server, not Firestore). ids — complete order of all queued task numbers. preview=true (default) only reports without changes; preview=false applies via the same POST /dev/queue the site panel uses. checkDeps=true (default) also scans transitive external blockers via links kind=blocks. Output in Russian.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'integer' },
          description: 'full queue order: every queued task id, exactly once',
        },
        preview: {
          type: 'boolean',
          description: 'true — report only, no changes (default); false — apply the order',
        },
        checkDeps: {
          type: 'boolean',
          description: 'true — scan transitive external blockers via links kind=blocks (default)',
        },
      },
      required: ['ids'],
    },
    handler: queueReorder,
  },
  {
    name: 'dev_queue_prepare',
    description:
      'Atomically prepend unfinished blocks predecessors and target to the worker queue, roots first, preserving the tail. Requires queued target and admin/worker key. Refuses forbidden, busy, dropped, missing or cyclic dependencies without changes. Does not start tasks.',
    inputSchema: {
      type: 'object',
      properties: { id: int('queued target task number'), baseRev: int('target revision from dev_get') },
      required: ['id', 'baseRev'],
    },
    handler: devPrepare,
  },
  ...checkTools({ api, line }),
  ...logTools(api),
  ...linkTools(api),
];
