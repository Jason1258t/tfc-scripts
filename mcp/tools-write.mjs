/**
 * Инструменты MCP сборки только на действия и записи: гайды, конфиги,
 * квесты, задачи сайта, артефакты, датапаки, схемы, версии аддонов, стенд,
 * проверка печати. Импортирует TOOLS из tools.mjs и оставляет только
 * имена из WRITE_NAMES. Сервер — scripts/mcp/server-write.mjs.
 */
import { TOOLS } from './tools.mjs';

const WRITE_NAMES = new Set([
  // --- CORE (только запись) ---
  'guide_put',
  // --- конфиг (только запись) ---
  'config_propose',
  // --- квесты (только запись) ---
  'quest_chapter_put',
  // --- сайт (только запись) ---
  'task_create',
  'task_update',
  'artifact_put',
  'datapack_put',
  // --- схемы (только запись) ---
  'schematic_put',
  'schematic_print_recheck',
  // --- аддоны (только запись) ---
  'addon_version_put',
  // --- стенд (действия) ---
  'addon_devserver',
  'pack_devserver',
  'pack_client',
  'stand_submit',
  'addon_stand',
  'stand_wait',
  'stand_runtime',
  // --- проверка печати ---
  'schematic_print_check',
]);

export const TOOLS_WRITE = TOOLS.filter((t) => WRITE_NAMES.has(t.name));

export const INSTRUCTIONS_WRITE = `TFC RealWorld pack actions for the «TFC Studio» site — write/action server only. Writes to Firestore (guides, configs, quests, tasks, artefacts, datapacks, schematics, addon versions) and actions on the pack server and stand (stand_submit, pack_client, pack_devserver, addon_stand, schematic_print_check, schematic_print_recheck). No read-only fact tools — use tfc-pack-read for items, recipes, tags, reference, jars, bytecode, logs, mods, KubeJS, books, blocks, resources, site lists, schematics, map and stand logs/queue.`;
