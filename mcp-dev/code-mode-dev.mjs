/**
 * tfc-plans-dev на Code Mode: все 30 инструментов git/workflow как именованные async JS-функции.
 * Сигнатура каждой: (args) => Promise<string | { text, images[] }>.
 *
 * Handler'ы берутся из tools.mjs (те же самые, что использует server.mjs),
 * поэтому ответы идентичны MCP-версии. Инструменты не зависят от транспорта —
 * можно вызывать напрямую: import { git_state, commit, ship } from './code-mode-dev.mjs'.
 *
 * Дополнительно: хелперы автоотчётности в dev-трекер (devCheckAfter, devNoteAfter,
 * devFinishAfter, autodiagnoseOnError) и флаг autoCheck у git/workflow-операций.
 * Публичный API MCP-инструментов (имена, описания, схемы) не меняется — флаги читаются
 * только при прямом Code Mode вызове и не передаются в handler.
 */
import { TOOLS } from './tools.mjs';

const byName = new Map(TOOLS.map((t) => [t.name, t.handler]));

/** Поля автоотчётности, которые снимаются из args перед передачей в handler. */
const REPORT_FIELDS = ['autoCheck', 'taskId', 'checkItems', 'autoReport'];

/** Вернуть args без полей автоотчётности (чтобы handler не получил посторонние ключи). */
function withoutReport(a) {
  const rest = { ...a };
  for (const k of REPORT_FIELDS) delete rest[k];
  return rest;
}

// ----- git/workflow -----
export async function git_state(a) {
  return byName.get('git_state')(a);
}
export async function worktree_add(a) {
  const result = await byName.get('worktree_add')(withoutReport(a));
  if (a.autoCheck && a.taskId && a.checkItems) {
    await devCheckAfter(a.taskId, a.checkItems);
  }
  return result;
}
export async function worktree_preview(a) {
  return byName.get('worktree_preview')(a);
}
export async function commit(a) {
  const result = await byName.get('commit')(withoutReport(a));
  if (a.autoCheck && a.taskId && a.checkItems) {
    await devCheckAfter(a.taskId, a.checkItems);
  }
  return result;
}
export async function ship(a) {
  const result = await byName.get('ship')(withoutReport(a));
  if (a.autoCheck && a.taskId && a.checkItems) {
    await devCheckAfter(a.taskId, a.checkItems);
  }
  return result;
}
export async function hooks_smoke(a) {
  return byName.get('hooks_smoke')(a);
}
export async function worktree_remove(a) {
  const result = await byName.get('worktree_remove')(withoutReport(a));
  if (a.autoCheck && a.taskId && a.checkItems) {
    await devCheckAfter(a.taskId, a.checkItems);
  }
  return result;
}

// ----- dev tasks (трекер разработки) -----
export async function dev_file_get(a) {
  return byName.get('dev_file_get')(a);
}
export async function dev_file_put(a) {
  return byName.get('dev_file_put')(a);
}
export async function dev_list(a) {
  return byName.get('dev_list')(a);
}
export async function dev_get(a) {
  return byName.get('dev_get')(a);
}
export async function dev_create(a) {
  return byName.get('dev_create')(a);
}
export async function dev_update(a) {
  return byName.get('dev_update')(a);
}
export async function dev_note(a) {
  return byName.get('dev_note')(a);
}
export async function dev_doc_put(a) {
  return byName.get('dev_doc_put')(a);
}
export async function dev_check(a) {
  return byName.get('dev_check')(a);
}
export async function dev_start(a) {
  return byName.get('dev_start')(a);
}
export async function dev_finish(a) {
  return byName.get('dev_finish')(a);
}
export async function dev_log(a) {
  return byName.get('dev_log')(a);
}
export async function dev_find(a) {
  return byName.get('dev_find')(a);
}
export async function dev_doc_get(a) {
  return byName.get('dev_doc_get')(a);
}
export async function dev_doc_edit(a) {
  return byName.get('dev_doc_edit')(a);
}
export async function dev_doc_append(a) {
  return byName.get('dev_doc_append')(a);
}
export async function dev_doc_list(a) {
  return byName.get('dev_doc_list')(a);
}
export async function dev_queue_reorder(a) {
  return byName.get('dev_queue_reorder')(a);
}
export async function dev_open(a) {
  return byName.get('dev_open')(a);
}
export async function dev_link(a) {
  return byName.get('dev_link')(a);
}
export async function dev_unlink(a) {
  return byName.get('dev_unlink')(a);
}

// ----- worker queue -----
export async function worker_diagnose(a) {
  return byName.get('worker_diagnose')(a);
}
export async function worker_logs(a) {
  return byName.get('worker_logs')(a);
}
export async function worker_control(a) {
  return byName.get('worker_control')(a);
}

// ----- интеграция с OCW / dev-трекером (автоотчётность) -----

/**
 * Отметить пункты чек-листа dev-задачи после успешной git/workflow операции (commit, ship,
 * worktree_add/remove). Вызывается явно агентом или автоматически при флаге autoCheck в инструменте.
 * taskId — номер dev-задачи, itemNumbers — номера пунктов чек-листа (из dev_get).
 */
export async function devCheckAfter(taskId, itemNumbers) {
  return dev_check({ id: Number(taskId), done: itemNumbers });
}

/**
 * Добавить dev_note (запись журнала) к dev-задаче с результатом операции.
 * taskId — номер dev-задачи, text — текст записи (по-русски), opts — дополнительные поля dev_note (report, item).
 */
export async function devNoteAfter(taskId, text, opts = {}) {
  return dev_note({ id: Number(taskId), text, ...opts });
}

/**
 * Завершить dev-задачу финальным отчётом (dev_finish).
 * taskId — номер dev-задачи, report — итоговый отчёт (по-русски), opts — дополнительные поля dev_finish (status, takeover).
 */
export async function devFinishAfter(taskId, report, opts = {}) {
  return dev_finish({ id: Number(taskId), report, ...opts });
}

/**
 * Обёртка с автодиагностикой при сбое: при ошибке fn() собирает worker_diagnose (если есть queueId)
 * и пишет dev_note (если есть taskId), затем пробрасывает исходную ошибку.
 * opts.queueId — идентификатор записи очереди для worker_diagnose; opts.taskId — номер dev-задачи для dev_note.
 */
export async function autodiagnoseOnError(fn, opts = {}) {
  try {
    return await fn();
  } catch (e) {
    const { queueId, taskId } = opts;
    const parts = [String(e?.message ?? e)];
    if (queueId) {
      try {
        const diag = await worker_diagnose({ id: String(queueId) });
        parts.push(`\n--- worker_diagnose ${queueId} ---\n${String(diag)}`);
      } catch (diagErr) {
        parts.push(`\n(worker_diagnose не удалось: ${String(diagErr?.message ?? diagErr)})`);
      }
    }
    if (taskId) {
      try {
        await dev_note({ id: Number(taskId), text: `Сбой операции: ${parts.join(' ')}` });
      } catch {
        // заметка не критична — ошибку всё равно пробрасываем
      }
    }
    throw e;
  }
}

export async function dev_queue_prepare(a) {
  return byName.get('dev_queue_prepare')(a);
}
