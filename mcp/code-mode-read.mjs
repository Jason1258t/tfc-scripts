/**
 * tfc-pack-read на Code Mode: все 75 read-инструментов как именованные async JS-функции.
 * Сигнатура каждой: (args) => Promise<string | { text, images[] }>.
 *
 * Handler'ы берутся из tools.mjs (те же самые, что использует server-read.mjs),
 * поэтому ответы идентичны MCP-версии. Инструменты не зависят от транспорта —
 * можно вызывать напрямую: import { item_get } from './code-mode-read.mjs'.
 */
import { TOOLS } from './tools.mjs';
import { TOOLS_READ } from './tools-read.mjs';
import { runSandbox } from './code-sandbox.mjs';

const byName = new Map(TOOLS.map((t) => [t.name, t.handler]));

// ----- Code Mode: один инструмент вместо десятков описаний. Модель присылает JS, функции read-сервера —
// глобальные async-функции (и в объекте tools); промежуточные ответы остаются кодом, наружу — только итог.
const readFns = TOOLS_READ.map((t) => [t.name, byName.get(t.name)]);
const firstLine = (d) => String(d ?? '').split(/(?<=\.)\s/)[0];
const codeHelp = () =>
  `Инструменты чтения как async-функции (${readFns.length}), вызов: \`return await item_get({ id: 'tfc:metal/ingot/copper' })\`:\n` +
  TOOLS_READ.map((t) => `${t.name} — ${firstLine(t.description)}`).join('\n');

export async function code(a) {
  const source = String(a?.code ?? '').trim();
  if (!source) return codeHelp();
  const seconds = Math.min(600, Math.max(5, Number(a?.timeout ?? 60) || 60));
  return runSandbox(source, readFns, { timeoutMs: seconds * 1000 });
}

export const CODE_TOOL = {
  name: 'code',
  description:
    'Run JavaScript in a sandbox where every tfc-pack-read tool is a global async function (items_search, item_get, recipes_for, jar_read, class_info, log_analyze, …), also collected in `tools`. Chain calls and aggregate in code so intermediate answers stay out of the response: `const r = await recipes_for({ output: "tfc:metal/ingot/copper" }); return r.slice(0, 500)`. Return a string or { text, images }; console.log is collected into the answer; tools returning PNG add their images to the answer. Empty code lists the available functions. A script error comes back as text, not as a failed call. No imports — functions are already in scope.',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript body; return the answer (top-level await allowed)' },
      timeout: { type: 'integer', description: 'overall seconds (default 60, up to 600)' },
    },
  },
};

// ----- предметы -----
export async function items_search(a) {
  return byName.get('items_search')(a);
}
export async function item_get(a) {
  return byName.get('item_get')(a);
}
export async function recipes_for(a) {
  return byName.get('recipes_for')(a);
}
export async function recipes_using(a) {
  return byName.get('recipes_using')(a);
}
export async function recipe_get(a) {
  return byName.get('recipe_get')(a);
}
export async function tag_members(a) {
  return byName.get('tag_members')(a);
}
export async function tags_of(a) {
  return byName.get('tags_of')(a);
}
export async function reference_get(a) {
  return byName.get('reference_get')(a);
}

// ----- гайды -----
export async function guides_list(a) {
  return byName.get('guides_list')(a);
}
export async function guide_get(a) {
  return byName.get('guide_get')(a);
}
export async function guide_search(a) {
  return byName.get('guide_search')(a);
}

// ----- jar -----
export async function jar_find(a) {
  return byName.get('jar_find')(a);
}
export async function jar_read(a) {
  return byName.get('jar_read')(a);
}
export async function jar_javap(a) {
  return byName.get('jar_javap')(a);
}

// ----- код модов -----
export async function class_find(a) {
  return byName.get('class_find')(a);
}
export async function class_info(a) {
  return byName.get('class_info')(a);
}
export async function class_hierarchy(a) {
  return byName.get('class_hierarchy')(a);
}
export async function code_refs(a) {
  return byName.get('code_refs')(a);
}
export async function event_listeners(a) {
  return byName.get('event_listeners')(a);
}
export async function mixins(a) {
  return byName.get('mixins')(a);
}
export async function decompile(a) {
  return byName.get('decompile')(a);
}
export async function jar_grep(a) {
  return byName.get('jar_grep')(a);
}
export async function mods_check(a) {
  return byName.get('mods_check')(a);
}

// ----- дизассемблер -----
export async function bytecode(a) {
  return byName.get('bytecode')(a);
}

// ----- логи -----
export async function log_analyze(a) {
  return byName.get('log_analyze')(a);
}

// ----- отчёты -----
export async function reports_list(a) {
  return byName.get('reports_list')(a);
}
export async function report_get(a) {
  return byName.get('report_get')(a);
}

// ----- пакет -----
export async function mods_list(a) {
  return byName.get('mods_list')(a);
}
export async function mod_get(a) {
  return byName.get('mod_get')(a);
}
export async function pack_updates(a) {
  return byName.get('pack_updates')(a);
}
export async function mods_freshness(a) {
  return byName.get('mods_freshness')(a);
}

// ----- кандидаты -----
export async function candidate_get(a) {
  return byName.get('candidate_get')(a);
}

// ----- конфиг (только чтение) -----
export async function config_get(a) {
  return byName.get('config_get')(a);
}
export async function config_changes(a) {
  return byName.get('config_changes')(a);
}

// ----- KubeJS (только чтение) -----
export async function kubejs_files(a) {
  return byName.get('kubejs_files')(a);
}
export async function kubejs_search(a) {
  return byName.get('kubejs_search')(a);
}
export async function kubejs_read(a) {
  return byName.get('kubejs_read')(a);
}

// ----- книги -----
export async function books_list(a) {
  return byName.get('books_list')(a);
}
export async function book_search(a) {
  return byName.get('book_search')(a);
}
export async function book_entry(a) {
  return byName.get('book_entry')(a);
}

// ----- квесты (только чтение) -----
export async function quests_list(a) {
  return byName.get('quests_list')(a);
}
export async function quest_chapter(a) {
  return byName.get('quest_chapter')(a);
}

// ----- блоки -----
export async function lang_search(a) {
  return byName.get('lang_search')(a);
}
export async function block_get(a) {
  return byName.get('block_get')(a);
}
export async function loot_for(a) {
  return byName.get('loot_for')(a);
}
export async function loot_sources(a) {
  return byName.get('loot_sources')(a);
}

// ----- блокстейты -----
export async function blockstate_check(a) {
  return byName.get('blockstate_check')(a);
}

// ----- ресурсы -----
export async function model_render(a) {
  return byName.get('model_render')(a);
}
export async function texture_get(a) {
  return byName.get('texture_get')(a);
}
export async function resources_check(a) {
  return byName.get('resources_check')(a);
}

// ----- сайт (только чтение) -----
export async function tasks_list(a) {
  return byName.get('tasks_list')(a);
}
export async function task_get(a) {
  return byName.get('task_get')(a);
}
export async function groups_list(a) {
  return byName.get('groups_list')(a);
}
export async function users_list(a) {
  return byName.get('users_list')(a);
}
export async function artifacts_list(a) {
  return byName.get('artifacts_list')(a);
}
export async function artifact_get(a) {
  return byName.get('artifact_get')(a);
}
export async function datapacks_list(a) {
  return byName.get('datapacks_list')(a);
}
export async function datapack_get(a) {
  return byName.get('datapack_get')(a);
}
export async function kubejs_site_list(a) {
  return byName.get('kubejs_site_list')(a);
}
export async function kubejs_site_get(a) {
  return byName.get('kubejs_site_get')(a);
}

// ----- схемы (только чтение) -----
export async function schematics_list(a) {
  return byName.get('schematics_list')(a);
}
export async function schematic_get(a) {
  return byName.get('schematic_get')(a);
}
export async function schematic_render(a) {
  return byName.get('schematic_render')(a);
}

// ----- датапаки -----
export async function datapacks_inventory(a) {
  return byName.get('datapacks_inventory')(a);
}
export async function datapack_pack_get(a) {
  return byName.get('datapack_pack_get')(a);
}

// ----- рецепты -----
export async function recipe_conflicts(a) {
  return byName.get('recipe_conflicts')(a);
}

// ----- аддоны (только чтение) -----
export async function addons_list(a) {
  return byName.get('addons_list')(a);
}
export async function addon_check(a) {
  return byName.get('addon_check')(a);
}
export async function addon_versions(a) {
  return byName.get('addon_versions')(a);
}
export async function addon_version_get(a) {
  return byName.get('addon_version_get')(a);
}

// ----- цепи EE -----
export async function ee_circuit(a) {
  return byName.get('ee_circuit')(a);
}

// ----- карта -----
export async function map_point(a) {
  return byName.get('map_point')(a);
}
export async function map_rocks(a) {
  return byName.get('map_rocks')(a);
}
export async function map_find(a) {
  return byName.get('map_find')(a);
}
export async function map_regions(a) {
  return byName.get('map_regions')(a);
}

// ----- стенд (только чтение логов/очереди) -----
export async function stand_log(a) {
  return byName.get('stand_log')(a);
}
export async function stand_jobs(a) {
  return byName.get('stand_jobs')(a);
}

// ----- стенд (построение команд и проверка статуса) -----
export async function stand_command(a) {
  return byName.get('stand_command')(a);
}
export async function ssh_command(a) {
  return byName.get('ssh_command')(a);
}
export async function sudo_command(a) {
  return byName.get('sudo_command')(a);
}
export async function stand_status(a) {
  return byName.get('stand_status')(a);
}
