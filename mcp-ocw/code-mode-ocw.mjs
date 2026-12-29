/**
 * tfc-plans-ocw на Code Mode: все 11 инструментов автономного OpenCode Worker как именованные async JS-функции.
 * Сигнатура каждой: (args) => Promise<string | { text, images[] }>.
 *
 * Handler'ы берутся из tools.mjs (те же самые, что использует server.mjs),
 * поэтому ответы идентичны MCP-версии. Инструменты не зависят от транспорта —
 * можно вызывать напрямую: import { ocw_state, ocw_queue } from './code-mode-ocw.mjs'.
 *
 * Дополнительно: standSubmitAndWait — stand_submit + stand_wait одним вызовом (импортирует
 * stand-функции из tfc-pack-write Code Mode). Публичный API MCP-инструментов не меняется.
 */
import { TOOLS } from './tools.mjs';
import { stand_submit, stand_wait } from '../mcp/code-mode-write.mjs';
import { devNoteAfter } from '../mcp-dev/code-mode-dev.mjs';

const byName = new Map(TOOLS.map((t) => [t.name, t.handler]));

// ----- состояние и очередь -----
export async function ocw_state(a) {
  return byName.get('ocw_state')(a);
}
export async function ocw_queue(a) {
  return byName.get('ocw_queue')(a);
}

// ----- поиск, диагностика, ошибки -----
export async function ocw_find(a) {
  return byName.get('ocw_find')(a);
}
export async function ocw_diagnose(a) {
  return byName.get('ocw_diagnose')(a);
}
export async function ocw_errors(a) {
  return byName.get('ocw_errors')(a);
}

// ----- журналы и сессии -----
export async function ocw_logs(a) {
  return byName.get('ocw_logs')(a);
}
export async function ocw_sessions(a) {
  return byName.get('ocw_sessions')(a);
}

// ----- живой канал, diff, экспорт -----
export async function ocw_live(a) {
  return byName.get('ocw_live')(a);
}
export async function ocw_diff(a) {
  return byName.get('ocw_diff')(a);
}
export async function ocw_export(a) {
  return byName.get('ocw_export')(a);
}

// ----- управление записью -----
export async function ocw_control(a) {
  return byName.get('ocw_control')(a);
}

/**
 * stand_submit + stand_wait одним вызовом: ставит задание в очередь стенда (без ожидания),
 * парсит id из ответа и ждёт итога stand_wait, возвращая финальный результат.
 * Не требует двух отдельных вызовов и ожидания в цикле.
 * wait/until/images/resultMode передаются в stand_wait; остальные поля — в stand_submit (wait там forcingly = 0).
 * autoReport (+ taskId) — дополнительно записать dev_note с результатом в dev-трекер.
 */
export async function standSubmitAndWait(a) {
  const { autoReport, taskId, wait, until, images, resultMode, ...submitArgs } = a;
  const submitted = await stand_submit({ ...submitArgs, wait: 0 });
  const idMatch = String(submitted).match(/Задание (\d{8}-\d{6}-[0-9a-f]{4}|stand-[0-9a-f-]{36})(?=[\s:.;]|$)/i);
  if (!idMatch) throw new Error(`Не удалось получить id задания из stand_submit: ${submitted}`);
  const id = idMatch[1];
  const waited = await stand_wait({
    id,
    timeout: wait,
    until,
    images,
    resultMode,
  });
  if (autoReport && taskId) {
    await devNoteAfter(taskId, `stand id=${id}: ${String(waited)}`);
  }
  return waited;
}
