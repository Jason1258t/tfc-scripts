/**
 * Инструменты MCP сборки только на чтение: факты pack, без записи в Firestore,
 * на pack-сервер и на стенд. Импортирует TOOLS из tools.mjs и оставляет только
 * имена из READ_NAMES. Сервер — scripts/mcp/server-read.mjs.
 */
import { TOOLS } from './tools.mjs';

const READ_NAMES = new Set([
  // --- CORE (без guide_put) ---
  'items_search',
  'item_get',
  'recipes_for',
  'recipes_using',
  'recipe_get',
  'tag_members',
  'tags_of',
  'reference_get',
  'guides_list',
  'guide_get',
  'guide_search',
  'jar_find',
  'jar_read',
  'jar_javap',
  // --- код модов ---
  'class_find',
  'class_info',
  'class_hierarchy',
  'code_refs',
  'event_listeners',
  'mixins',
  'decompile',
  'jar_grep',
  'mods_check',
  // --- дизассемблер ---
  'bytecode',
  // --- логи ---
  'log_analyze',
  // --- отчёты ---
  'reports_list',
  'report_get',
  // --- пакет ---
  'mods_list',
  'mod_get',
  'pack_updates',
  'mods_freshness',
  // --- кандидаты ---
  'candidate_get',
  // --- конфиг (только чтение) ---
  'config_get',
  'config_changes',
  // --- KubeJS (только чтение) ---
  'kubejs_files',
  'kubejs_search',
  'kubejs_read',
  // --- книги ---
  'books_list',
  'book_search',
  'book_entry',
  // --- квесты (только чтение) ---
  'quests_list',
  'quest_chapter',
  // --- блоки ---
  'lang_search',
  'block_get',
  'loot_for',
  'loot_sources',
  // --- блокстейты ---
  'blockstate_check',
  // --- ресурсы ---
  'model_render',
  'texture_get',
  'resources_check',
  // --- сайт (только чтение) ---
  'tasks_list',
  'task_get',
  'groups_list',
  'users_list',
  'artifacts_list',
  'artifact_get',
  'datapacks_list',
  'datapack_get',
  'kubejs_site_list',
  'kubejs_site_get',
  // --- схемы (только чтение) ---
  'schematics_list',
  'schematic_get',
  'schematic_render',
  // --- датапаки ---
  'datapacks_inventory',
  'datapack_pack_get',
  // --- рецепты ---
  'recipe_conflicts',
  // --- аддоны (только чтение) ---
  'addons_list',
  'addon_check',
  'addon_versions',
  'addon_version_get',
  // --- цепи EE ---
  'ee_circuit',
  // --- карта ---
  'map_point',
  'map_rocks',
  'map_find',
  'map_regions',
  // --- стенд (только чтение логов/очереди) ---
  'stand_log',
  'stand_history',
  'stand_jobs',
  // --- стенд (построение команд и проверка статуса) ---
  'stand_command',
  'ssh_command',
  'sudo_command',
  'stand_status',
]);

export const TOOLS_READ = TOOLS.filter((t) => READ_NAMES.has(t.name));

export const INSTRUCTIONS_READ = `TFC RealWorld pack data for the «TFC Studio» site — read-only server (data: PUBLIC replacement). Facts only: items, recipes, tags, reference, guides, jars, bytecode, logs, reports, pack mods, KubeJS sources, books, quests, blocks, resources, site tasks/datapacks, schematics, map. No writes to Firestore, pack server or stand. Use tfc-pack-write for guide_put, config_propose, task_create/update, datapack_put, schematic_put, addon_version_put, stand_submit/pack_client/pack_devserver and other actions. Code Mode: the \`code\` tool runs JavaScript where every read tool is an async function — for chains and aggregation that should stay out of the context.`;
