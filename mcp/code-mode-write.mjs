/**
 * tfc-pack-write на Code Mode: все 18 write-инструментов как именованные async JS-функции.
 * Сигнатура каждой: (args) => Promise<string | { text, images[] }>.
 *
 * Handler'ы берутся из tools.mjs (те же самые, что использует server-write.mjs),
 * поэтому ответы идентичны MCP-версии. Инструменты не зависят от транспорта —
 * можно вызывать напрямую: import { guide_put } from './code-mode-write.mjs'.
 */
import { TOOLS } from './tools.mjs';

const byName = new Map(TOOLS.map((t) => [t.name, t.handler]));

// ----- гайды -----
export async function guide_put(a) {
  return byName.get('guide_put')(a);
}

// ----- конфиг (только запись) -----
export async function config_propose(a) {
  return byName.get('config_propose')(a);
}

// ----- квесты (только запись) -----
export async function quest_chapter_put(a) {
  return byName.get('quest_chapter_put')(a);
}

// ----- сайт (только запись) -----
export async function task_create(a) {
  return byName.get('task_create')(a);
}
export async function task_update(a) {
  return byName.get('task_update')(a);
}
export async function artifact_put(a) {
  return byName.get('artifact_put')(a);
}
export async function datapack_put(a) {
  return byName.get('datapack_put')(a);
}

// ----- схемы (только запись) -----
export async function schematic_put(a) {
  return byName.get('schematic_put')(a);
}
export async function schematic_print_recheck(a) {
  return byName.get('schematic_print_recheck')(a);
}

// ----- аддоны (только запись) -----
export async function addon_version_put(a) {
  return byName.get('addon_version_put')(a);
}

// ----- стенд (действия) -----
export async function addon_devserver(a) {
  return byName.get('addon_devserver')(a);
}
export async function pack_devserver(a) {
  return byName.get('pack_devserver')(a);
}
export async function pack_client(a) {
  return byName.get('pack_client')(a);
}
export async function stand_submit(a) {
  return byName.get('stand_submit')(a);
}
export async function addon_stand(a) {
  return byName.get('addon_stand')(a);
}
export async function stand_wait(a) {
  return byName.get('stand_wait')(a);
}
export async function stand_runtime(a) {
  return byName.get('stand_runtime')(a);
}

// ----- проверка печати -----
export async function schematic_print_check(a) {
  return byName.get('schematic_print_check')(a);
}
