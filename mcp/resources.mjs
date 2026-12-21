/**
 * Ресурсы клиента сборки (assets/: блокстейты, модели, текстуры, переводы) по слоям, как их видит игра —
 * первый слой, где файл есть, побеждает:
 *   1. ресурспаки сборки (instance/resourcepacks/: папки и zip);
 *   2. assets KubeJS (instance/kubejs/<слой>/assets);
 *   3. папки аддонов из TFC_ADDONS_DIR (репозиторий tfc-addons) или явного addon=<путь> — src/main/resources
 *      свежее, чем их jar в mods/ (для проверки до сборки);
 *   4. jar модов (mods/, без вложенных jar-in-jar);
 *   5. ресурсы Minecraft (neoforge-<версия>-client-extra-aka-minecraft-resources.jar рядом с platform, см. jars.mjs)
 *      и самого NeoForge (assets/neoforge в jar platform).
 * Слой можно сузить до одного (addon / jar) — так resources_check смотрит, что даёт сам мод.
 *
 * Общие слои (dirLayer/zipLayer), имена ресурсов, поиск/JSON, модели, блокстейты и атласы берутся из
 * @jason1258t/mc-resources; здесь остаются TFC-пути, общий индекс jar-модов и TFC-адаптер jarLayer.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  atlasSprites as libAtlasSprites,
  dirLayer,
  loadModel as libLoadModel,
  zipLayer,
} from '@jason1258t/mc-resources';
import { WORK } from './data.mjs';
import { jarList, jarToc, platform, platformAssets, readEntry } from './jars.mjs';
import { KUBEJS } from './tools/kubejs.mjs';

// Имена ресурсов, поиск по слоям, JSON, модели, текстуры и блокстейты — ре-экспорт из пакета.
// loadModel и atlasSprites ниже обёрнуты, чтобы сохранить прежний контракт и обход всех jar.
export {
  blockstatePath,
  findResource,
  modelPath,
  parseState,
  pickVariant,
  readJsonRes,
  resLoc,
  resolveFaceTexture,
  resolveTexture,
  statePropsOf,
  stateText,
  texturePath,
  whenMatches,
} from '@jason1258t/mc-resources';

const BASE = WORK;
/**
 * Исходники аддонов — отдельный репозиторий tfc-addons. Корень клона/ворктри задаёт TFC_ADDONS_DIR; явный путь
 * к папке мода передают аргументом addon=… (например, путь к ворктри). В композиции tfc-plans исходников нет.
 */
export const ADDONS_DIR = process.env.TFC_ADDONS_DIR?.trim() ? path.resolve(process.env.TFC_ADDONS_DIR.trim()) : null;

// ---------------------------------------------------------------- TFC-слой jar мода

/** Jar мода из mods/ — адаптер TFC поверх оглавления jars.mjs (кеш по времени файла) */
function jarLayer(jar) {
  return {
    label: `jar ${jar}`,
    kind: 'jar',
    jar,
    has: (p) => jarToc(jar).some((e) => e.name === p),
    read: (p) => readEntry(jar, p)?.data ?? null,
    list: (prefix) =>
      jarToc(jar)
        .filter((e) => e.name.startsWith(prefix) && !e.name.endsWith('/'))
        .map((e) => e.name),
  };
}

/** Папки аддонов из TFC_ADDONS_DIR: <мод>/src/main/resources с assets/ или data/ */
export function addonDirs() {
  const out = [];
  if (!ADDONS_DIR) return out;
  for (const mod of fs.existsSync(ADDONS_DIR) ? fs.readdirSync(ADDONS_DIR).sort() : []) {
    const dir = path.join(ADDONS_DIR, mod);
    const res = path.join(dir, 'src/main/resources');
    if (fs.existsSync(path.join(res, 'assets')) || fs.existsSync(path.join(res, 'data')))
      out.push({ name: mod, dir, res });
  }
  return out;
}

/**
 * Папка аддона по имени в TFC_ADDONS_DIR (ee-extras-mod, ee_extras) или пути к папке мода (в т. ч. в git worktree):
 * { name, dir, res } — res: src/main/resources или сама папка с assets/; null — не нашлась.
 */
export function addonRoot(q) {
  const s = String(q ?? '').trim();
  if (!s) return null;
  const name = s.replace(/_/g, '-');
  const hit = addonDirs().find((d) => [s, name, `${s}-mod`, `${name}-mod`].includes(d.name));
  const dir = hit?.dir ?? path.resolve(s);
  const res = fs.existsSync(path.join(dir, 'src/main/resources'))
    ? path.join(dir, 'src/main/resources')
    : fs.existsSync(path.join(dir, 'assets'))
      ? dir
      : null;
  return res ? { name: path.basename(dir), dir, res } : null;
}

/** Ресурсы Minecraft: jar «client-extra» рядом с NeoForge platform */
export function minecraftResources() {
  const p = platform();
  if (!p) return null;
  const f = p.classes.replace(/\.jar$/, '-client-extra-aka-minecraft-resources.jar');
  return fs.existsSync(f) ? f : null;
}

// ---------------------------------------------------------------- набор слоёв

let jarIndex = null; // { tocs, byPath: Map(путь assets/… → [jar]) }
/** Какой jar даёт файл assets/… (первый по алфавиту, кроме skip): один проход по оглавлениям, пока jar не поменялись */
function jarFor(p, skip = null) {
  const jars = jarList();
  const tocs = jars.map((j) => jarToc(j));
  if (!jarIndex || jarIndex.tocs.length !== tocs.length || jarIndex.tocs.some((t, i) => t !== tocs[i])) {
    const byPath = new Map();
    jars.forEach((j, i) => {
      for (const e of tocs[i])
        if (e.name.startsWith('assets/')) (byPath.get(e.name) ?? byPath.set(e.name, []).get(e.name)).push(j);
    });
    jarIndex = { tocs, byPath };
  }
  return jarIndex.byPath.get(p)?.find((j) => !skip?.has(j)) ?? null;
}

/**
 * Слои ресурсов. only: { addon: папка аддона } — только он (+ Minecraft и jar для чужих namespace, если
 * withDeps; skipJars — jar, которых не видно: старая сборка того же аддона в mods/ не должна прятать файл, пропавший
 * в папке); { jar } — только этот jar (+ то же).
 * Без only — вся сборка.
 */
export function resourceLayers(only = null, withDeps = true, skipJars = null, addon = null) {
  const layers = [];
  if (!only) {
    const rp = path.join(BASE, 'instance', 'resourcepacks');
    for (const f of fs.existsSync(rp) ? fs.readdirSync(rp).sort() : []) {
      const abs = path.join(rp, f);
      if (fs.statSync(abs).isDirectory()) {
        if (fs.existsSync(path.join(abs, 'assets'))) layers.push(dirLayer(`ресурспак ${f}`, abs, 'resourcepack'));
      } else if (f.endsWith('.zip')) {
        // Распакованная папка рядом с тем же именем — она и есть, zip пропускаем
        if (!fs.existsSync(abs.replace(/\.zip$/, ''))) layers.push(zipLayer(`ресурспак ${f}`, abs, 'resourcepack'));
      }
    }
    for (const l of fs.existsSync(KUBEJS) ? fs.readdirSync(KUBEJS).sort() : []) {
      const dir = path.join(KUBEJS, l);
      if (fs.existsSync(path.join(dir, 'assets'))) layers.push(dirLayer(`KubeJS ${l}`, dir, 'kubejs'));
    }
    // addon — явная папка аддона (например, ворктри tfc-addons): раньше одноимённой из TFC_ADDONS_DIR
    if (addon) layers.push(dirLayer(`аддон ${path.relative(BASE, addon.dir) || addon.dir}`, addon.res, 'addon'));
    for (const a of addonDirs()) if (a.name !== addon?.name) layers.push(dirLayer(`аддон ${a.name}`, a.res, 'addon'));
  } else if (only.addon) layers.push(dirLayer(`аддон ${path.relative(BASE, only.addon)}`, only.addon, 'addon'));
  else if (only.jar) layers.push(jarLayer(only.jar));
  // Jar модов — общим индексом (по пути — один jar), а не слоем на каждый
  if (!only || withDeps)
    layers.push({
      label: 'jar модов',
      kind: 'jars',
      has: (p) => Boolean(jarFor(p, skipJars)),
      read: (p) => {
        const j = jarFor(p, skipJars);
        return j ? (readEntry(j, p)?.data ?? null) : null;
      },
      which: (p) => jarFor(p, skipJars),
      list: (prefix) => {
        jarFor('', skipJars);
        return [...jarIndex.byPath.keys()].filter((n) => n.startsWith(prefix) && !n.endsWith('/'));
      },
    });
  const mc = minecraftResources();
  if (mc && (!only || withDeps)) layers.push(zipLayer('Minecraft', mc, 'minecraft'));
  // Модели и текстуры самого NeoForge (neoforge:item/default и т. п.) — в его jar
  const nf = platform()?.classes;
  if (nf && (!only || withDeps)) layers.push(zipLayer('NeoForge', nf, 'minecraft'));
  return layers;
}

/** Слой «jar модов» (общий индекс по путям, как в resourceLayers) — запасной для генератора иконок: блокстейты */
export function modJarsLayer() {
  return {
    label: 'jar модов',
    kind: 'jars',
    has: (p) => Boolean(jarFor(p)),
    read: (p) => {
      const j = jarFor(p);
      return j ? (readEntry(j, p)?.data ?? null) : null;
    },
    which: (p) => jarFor(p),
    list: () => [],
  };
}

/**
 * Только ресурсы Minecraft (client-extra jar) и NeoForge (jar platform) — запасной слой для генератора иконок сайта:
 * его ванильный кеш (mods.mjs) хранит лишь textures/item и textures/block, а моделям сущностей нужны textures/entity,
 * вёдрам — модели neoforge:item/*. Без NeoForge platform — скачанные jar (scripts/mods/platform-assets.mjs).
 */
export function platformLayers() {
  const out = [];
  // Нет NeoForge platform (сервер сборки) — client.jar Minecraft и universal jar NeoForge (setPlatformAssets)
  const extra = platformAssets();
  const mc = minecraftResources() ?? extra.minecraft;
  if (mc) out.push(zipLayer('Minecraft', mc, 'minecraft'));
  const nf = platform()?.classes ?? extra.neoforge;
  if (nf) out.push(zipLayer('NeoForge', nf, 'minecraft'));
  return out;
}

/**
 * Текстуры, которые атлас собирает при загрузке игры из палитры (источник paletted_permutations:
 * tfc:item/wood/boat + «_» + acacia → tfc:item/wood/boat_acacia) — файла нет, а в игре текстура есть.
 * Атласы всех паков и модов складываются, поэтому файлы atlases/ читаются из каждого jar, а не из первого.
 * Общий слой kind='jars' раскладывается в отдельные TFC jar-слои: библиотечная atlasSprites читает атлас
 * с одинаковым путём из каждого jar, а не только из первого по общему индексу.
 * Множество «ns:path».
 */
export function atlasSprites(layers) {
  const expanded = layers.flatMap((l) => (l.kind === 'jars' ? jarList().map((jar) => jarLayer(jar)) : [l]));
  return libAtlasSprites(expanded);
}

/**
 * Модель с цепочкой parent: { id, chain: [{ id, from }], textures (слитые), elements (ближайшие), display (слитые
 * по ключу), generated (предмет из слоёв текстур), entity (рисуется кодом), missing: [id], loader, children }.
 * Библиотечная loadModel всегда содержит nullable-поля loaderJson и overrides; убираем их при null,
 * чтобы результат совпадал с прежним контрактом TFC (полей нет, если модель их не задала).
 */
export function loadModel(layers, id) {
  const out = libLoadModel(layers, id);
  if (out.loaderJson === null) delete out.loaderJson;
  if (out.overrides === null) delete out.overrides;
  return out;
}
