/**
 * Свои иконки и картинки описаний FTB Quests — файлы ресурсов игры.
 *
 * FTB Library (Icon.getIcon0) трактует ресурс так: с расширением .png/.jpg — отдельный файл
 * assets/<ns>/<path>, остальное — спрайт атласа блоков assets/<ns>/textures/<path>.png.
 * Сборщик копирует эти файлы в <out>/quest-assets/ (путь как в assets/) и проставляет в quests.json
 * iconUrl и image.url — сайт показывает их как картинки.
 *
 * Слои — как их видит игра: ресурспаки сборки → assets KubeJS → jar модов (с вложенными jar-in-jar) → Minecraft.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openJar } from './mods/zipfile.mjs';
import { MC_VERSION, platformAssets } from './mods/platform-assets.mjs';

/** Корень данных сборки с картинками книги квестов */
export const QUEST_ASSETS_DIR = 'quest-assets';

/**
 * ResourceLocation ресурса → путь внутри assets/.
 * null — значение не похоже на ресурс (в игре будет ошибка разбора).
 */
export function questAssetPath(resource) {
  const s = String(resource ?? '').trim();
  if (!s) return null;
  const i = s.indexOf(':');
  const ns = i < 0 ? 'minecraft' : s.slice(0, i);
  const p = i < 0 ? s : s.slice(i + 1);
  if (!/^[a-z0-9_.-]+$/.test(ns) || !/^[a-z0-9_./-]+$/i.test(p)) return null;
  return /\.(png|jpe?g)$/i.test(p) ? `${ns}/${p}` : `${ns}/textures/${p}.png`;
}

/** Слой ресурсов: читает файл по пути внутри assets/ */
function layer(label, read) {
  return { label, read };
}

/** Папка с assets/ (KubeJS, ресурспак-папка) */
function dirLayer(label, assetsDir) {
  return layer(label, (rel) => {
    try {
      return fs.readFileSync(path.join(assetsDir, rel));
    } catch {
      return null;
    }
  });
}

/** Zip с assets/ внутри (ресурспак, client.jar Minecraft) */
function zipLayer(label, file) {
  let jar = null;
  return layer(label, (rel) => {
    if (!jar) {
      try {
        jar = openJar(file);
      } catch {
        return null;
      }
    }
    const e = jar.getEntry(`assets/${rel}`);
    return e ? e.getData() : null;
  });
}

/** Jar мода: свои файлы и вложенные моды (jar-in-jar) */
function jarLayer(label, file) {
  let jar = null;
  let nested = null;
  const open = () => {
    if (jar === null) {
      try {
        jar = openJar(file);
      } catch {
        jar = false;
      }
    }
    return jar || null;
  };
  /** Вложенные jar: имена файлов запоминаем, сами jar читаем только когда файл нужен */
  const nestedList = () => {
    if (nested) return nested;
    nested = [];
    const j = open();
    if (!j) return nested;
    for (const e of j.getEntries()) {
      if (e.isDirectory || !/^META-INF\/jarjar\/.+\.jar$/i.test(e.entryName)) continue;
      try {
        const inner = openJar(e.getData());
        nested.push({
          label: `${label}!${e.entryName}`,
          entry: e,
          names: new Set(
            inner
              .getEntries()
              .filter((x) => !x.isDirectory)
              .map((x) => x.entryName),
          ),
        });
      } catch {
        /* не zip — пропускаем */
      }
    }
    return nested;
  };
  return layer(label, (rel) => {
    const j = open();
    if (!j) return null;
    const p = `assets/${rel}`;
    const e = j.getEntry(p);
    if (e) return e.getData();
    for (const n of nestedList()) {
      if (!n.names.has(p)) continue;
      try {
        const inner = openJar(n.entry.getData());
        const ie = inner.getEntry(p);
        if (ie) return ie.getData();
      } catch {
        /* повреждённый вложенный jar */
      }
    }
    return null;
  });
}

/** Слои ресурсов сборки: ресурспаки → assets KubeJS → jar модов */
export function packAssetLayers(root) {
  const layers = [];
  const rp = path.join(root, 'resourcepacks');
  if (fs.existsSync(rp))
    for (const f of fs.readdirSync(rp).sort()) {
      const abs = path.join(rp, f);
      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) layers.push(dirLayer(`ресурспак ${f}`, path.join(abs, 'assets')));
      else if (f.endsWith('.zip')) layers.push(zipLayer(`ресурспак ${f}`, abs));
    }
  const kjs = path.join(root, 'kubejs');
  if (fs.existsSync(kjs)) {
    if (fs.existsSync(path.join(kjs, 'assets'))) layers.push(dirLayer('KubeJS', path.join(kjs, 'assets')));
    for (const name of fs.readdirSync(kjs).sort()) {
      const dir = path.join(kjs, name);
      let st;
      try {
        st = fs.statSync(dir);
      } catch {
        continue;
      }
      if (st.isDirectory() && fs.existsSync(path.join(dir, 'assets')))
        layers.push(dirLayer(`KubeJS ${name}`, path.join(dir, 'assets')));
    }
  }
  const mods = path.join(root, 'mods');
  if (fs.existsSync(mods))
    for (const f of fs.readdirSync(mods).sort())
      if (f.endsWith('.jar')) layers.push(jarLayer(`jar ${f}`, path.join(mods, f)));
  return layers;
}

/**
 * Слой Minecraft: client.jar из кеша платформы (<cacheDir>/platform/).
 * Нет файла — скачиваем один раз (с проверкой sha1); не скачалось — картинок Minecraft не будет.
 */
export async function vanillaLayer(cacheDir, log = () => {}) {
  if (!cacheDir) return null;
  const dir = path.join(cacheDir, 'platform');
  const have = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => /^minecraft-.*-client\.jar$/.test(f)) : null;
  if (have) return zipLayer('Minecraft', path.join(dir, have));
  const got = await platformAssets({ cacheDir, mc: MC_VERSION, neoforge: null, minecraft: true, log });
  return got.minecraft && fs.existsSync(got.minecraft) ? zipLayer('Minecraft', got.minecraft) : null;
}

/**
 * Копирует файлы ресурсов книги квестов в <outDir>/quest-assets/.
 * resources — ResourceLocation (свои иконки и картинки описаний).
 * Возвращает { urls: Map<ресурс, путь на сайте>, missing: [ресурс] }.
 */
export async function copyQuestAssets({ root, cacheDir, outDir, resources, log = () => {} }) {
  const wanted = new Map(); // путь внутри assets → ресурс
  for (const resource of resources) {
    const rel = questAssetPath(resource);
    if (rel) wanted.set(rel, resource);
    else log(`[quests] не понимаю ресурс: ${resource}`);
  }
  const urls = new Map();
  const missing = [];
  if (!wanted.size) return { urls, missing };
  const layers = packAssetLayers(root);
  const vanilla = await vanillaLayer(cacheDir, log);
  if (vanilla) layers.push(vanilla);
  const dir = path.join(outDir, QUEST_ASSETS_DIR);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, resource] of wanted) {
    let data = null;
    for (const l of layers) {
      data = l.read(rel);
      if (data) break;
    }
    if (!data) {
      missing.push(resource);
      continue;
    }
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    urls.set(resource, `${QUEST_ASSETS_DIR}/${rel}`);
  }
  return { urls, missing };
}
