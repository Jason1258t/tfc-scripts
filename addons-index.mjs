#!/usr/bin/env node
/**
 * Аддоны на сайт из закреплённого каталога tfc-addons (корневой addons-catalog.json, cache — scripts/addons-catalog.mjs):
 *   node scripts/addons-index.mjs --snapshot — обновить снимок карточек src/data/addonsCatalog.json;
 *   node scripts/addons-index.mjs             — сверить снимок с каталогом, разложить jar и иконки в public/addons/
 *                                               и написать public/addons/index.json для `tfc pull addons`.
 * Запускается перед dev/build. Снимок (в git) даёт сайту карточки без сети и glob по исходникам; сборка падает, если
 * снимок разошёлся с закреплённым каталогом. jar в git не хранятся: кеш .cache/addons/<sha256>.jar, сервер сборки
 * (/blobs/<sha256>) или сайт (url каталога); sha256 и размер сверяются. Непроверенные в каталоге (verified: false)
 * в публичный список не попадают. Прочие jar из public/addons убираются — на сайте только текущие версии.
 */
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogCard, catalogPath, ensureCatalogDir } from './addons-catalog.mjs';
import { defaultRoot } from './repo-root.mjs';

const ROOT = defaultRoot(import.meta.url, {
  envKeys: ['TFC_PACK_ROOT', 'TFC_SITE_ROOT'],
});
const DIR = path.join(ROOT, 'public/addons');
const SNAPSHOT = path.join('src', 'data', 'addonsCatalog.json');
const SITE = 'https://tfc-plans-fd2c.web.app';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function snapshotFile(root = ROOT) {
  return path.join(root, SNAPSHOT);
}

/** Снимок карточек из репозитория (src/data/addonsCatalog.json) */
function readSnapshot(root = ROOT) {
  const file = snapshotFile(root);
  if (!fs.existsSync(file))
    throw new Error(`${file}: нет снимка каталога аддонов — обновите: node scripts/addons-index.mjs --snapshot`);
  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: некорректный JSON — ${e.message}`);
  }
  if (!snapshot || snapshot.schema !== 1 || !Array.isArray(snapshot.addons))
    throw new Error(`${file}: ожидался снимок каталога (schema 1, addons[])`);
  return snapshot;
}

/**
 * Карточки аддонов из снимка закреплённого каталога: поля addon.json + source (`tfc-addons/<dir>`), file
 * (`/addons/<jar>`), dir (папка в каталоге) и catalog (тег, путь иконок, метаданные jar). Все карточки, включая
 * unlisted и manual; отбор для сайта — в src/lib/addons.ts.
 */
export function addonCards(root = ROOT) {
  return readSnapshot(root).addons;
}

/** Снимок из распакованного каталога; карточки сверяются с метаданными каталога */
function snapshotFromCatalog(catalogDir, catalog) {
  const addons = [];
  for (const entry of catalog.addons) {
    const card = catalogCard(catalogDir, entry);
    const where = `каталог ${catalog.tag}, ${entry.id}`;
    if (card.id !== entry.id) throw new Error(`${where}: в addon.json id ${JSON.stringify(card.id)}`);
    if (entry.name !== undefined && card.name !== entry.name)
      throw new Error(`${where}: имя карточки не совпадает с каталогом`);
    if (card.version !== entry.version) throw new Error(`${where}: версия карточки не совпадает с каталогом`);
    if (card.order !== entry.order) throw new Error(`${where}: order карточки не совпадает с каталогом`);
    if (card.jar !== entry.jar.file) throw new Error(`${where}: jar карточки не совпадает с каталогом`);
    if (entry.jar.verified) {
      if (card.sha256 !== entry.jar.sha256) throw new Error(`${where}: sha256 карточки не совпадает с проверенным jar`);
    } else if (card.sha256 !== undefined) {
      throw new Error(`${where}: у непроверенного jar в карточке не должно быть sha256`);
    }
    addons.push({
      ...card,
      source: `tfc-addons/${entry.dir}`,
      file: `/addons/${entry.jar.file}`,
      dir: entry.dir,
      catalog: {
        tag: catalog.tag,
        dir: entry.dir,
        icons: entry.icons ?? null,
        jar: entry.jar,
      },
    });
  }
  addons.sort((a, b) => a.order - b.order || String(a.name).localeCompare(String(b.name), 'ru'));
  return {
    schema: 1,
    tag: catalog.tag,
    repository: catalog.repository,
    site: catalog.site,
    addons,
  };
}

function writeSnapshot(root, snapshot) {
  const file = snapshotFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Текущий jar аддона (см. шапку): Buffer или null; note — откуда взят или почему нет.
 * cacheDir — кеш скачанных, srv — сервер сборки ({ url, token }) или null.
 */
export async function addonJar(a, { cacheDir, srv }) {
  const expectedSha = a.sha256 ?? a.catalog?.jar?.sha256 ?? null;
  const expectedSize = a.catalog?.jar?.size ?? null;
  if (!expectedSha)
    return {
      bytes: null,
      note: `нет ${a.source}/${a.jar} и sha256 в карточке`,
    };
  const valid = (b) => sha256(b) === expectedSha && (expectedSize === null || b.length === expectedSize);
  const cached = path.join(cacheDir, `${expectedSha}.jar`);
  if (fs.existsSync(cached)) {
    const b = fs.readFileSync(cached);
    if (valid(b)) return { bytes: b, note: null };
    fs.rmSync(cached, { force: true });
  }
  const siteUrl = a.catalog?.jar?.url ?? `${SITE}/addons/${a.jar}`;
  const tries = [
    ...(srv
      ? [
          {
            url: `${String(srv.url).replace(/\/+$/, '')}/blobs/${expectedSha}`,
            headers: srv.token ? { Authorization: `Bearer ${srv.token}` } : {},
          },
        ]
      : []),
    { url: siteUrl, headers: {} },
  ];
  const fails = [];
  for (const t of tries) {
    try {
      const r = await fetch(t.url, {
        headers: t.headers,
        signal: AbortSignal.timeout(60_000),
      });
      if (!r.ok) throw new Error(String(r.status));
      const b = Buffer.from(await r.arrayBuffer());
      if (!valid(b))
        throw new Error(
          `хеш или размер не совпал (${b.length} байт, sha256 ${sha256(b)}; ожидалось ${expectedSize ?? '?'} байт, ${expectedSha})`,
        );
      fs.mkdirSync(cacheDir, { recursive: true });
      const tmp = `${cached}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, b);
      fs.renameSync(tmp, cached);
      return { bytes: b, note: null };
    } catch (e) {
      let host = t.url;
      try {
        host = new URL(t.url).host;
      } catch {
        /* оставить адрес как есть */
      }
      fails.push(`${host}: ${e.message}`);
    }
  }
  return { bytes: null, note: `${a.jar}: не скачался (${fails.join('; ')})` };
}

export async function addonsIndex(
  root = ROOT,
  dir = DIR,
  { cacheDir = path.join(root, '.cache', 'addons'), srv = null, catalogInfo = null } = {},
) {
  const info = catalogInfo ?? (await ensureCatalogDir(root));
  const expected = snapshotFromCatalog(info.dir, info.catalog);
  const snapshot = readSnapshot(root);
  if (!isDeepStrictEqual(snapshot, expected))
    throw new Error(
      `${snapshotFile(root)} разошёлся с закреплённым каталогом ${info.config.tag} — обновите снимок: node scripts/addons-index.mjs --snapshot`,
    );

  const addons = [];
  const missing = [];
  const warnings = [];
  const ids = new Set();
  const current = new Set();
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(path.join(dir, 'icons'), { recursive: true, force: true });
  for (const a of snapshot.addons) {
    // Те же требования, что у tfc (wantedAddons из @tfc/cli/pull): иначе программа аддон молча пропустит
    if (!/^[\w.+-]+\.jar$/.test(a.jar ?? '')) {
      warnings.push(`${a.source}: jar «${a.jar}» — имя без пробелов и папок, на .jar`);
      continue;
    }
    if (ids.has(a.id)) {
      warnings.push(`${a.source}: id ${a.id} уже есть у другого аддона — пропущен`);
      continue;
    }
    ids.add(a.id);
    if (!a.jar.includes(a.version)) warnings.push(`${a.source}: в имени ${a.jar} нет версии ${a.version}`);
    const iconsRel = a.catalog?.icons ?? null;
    if (iconsRel) {
      const icons = catalogPath(info.dir, iconsRel, `иконки ${a.id}`);
      if (!fs.existsSync(icons) || !fs.statSync(icons).isDirectory())
        throw new Error(`${iconsRel}: нет папки иконок аддона ${a.id} в каталоге ${info.config.tag}`);
      fs.cpSync(icons, path.join(dir, 'icons', a.id), { recursive: true });
    }
    const { bytes, note } = await addonJar(a, { cacheDir, srv });
    if (note) warnings.push(note);
    if (!bytes) {
      missing.push(`${a.source}/${a.jar}`);
      continue;
    }
    fs.writeFileSync(path.join(dir, a.jar), bytes);
    current.add(a.jar);
    // Список — то, что старые версии tfc без ключа ставят всем; jar на сайте остаётся
    if (a.unlisted || a.manual) continue;
    addons.push({
      id: a.id,
      name: a.name,
      version: a.version,
      file: a.jar,
      url: `/addons/${a.jar}`,
      size: bytes.length,
      sha256: sha256(bytes),
      side: a.side,
      hostOnly: a.hostOnly === true,
      needs: a.needs,
      replaces: a.replaces ?? [],
    });
  }
  // Без ключа с сайта — только текущие версии; прежние — на сервере сборки (tfc pull addons <мод>@<версия>)
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.jar') && !current.has(f)) fs.rmSync(path.join(dir, f));
  return { addons, missing, warnings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const info = await ensureCatalogDir(ROOT);
  if (process.argv.includes('--snapshot')) {
    const snapshot = snapshotFromCatalog(info.dir, info.catalog);
    writeSnapshot(ROOT, snapshot);
    console.log(
      `[addons] ${SNAPSHOT}: ${snapshot.tag}, карточек ${snapshot.addons.length} (source — tfc-addons/<папка>)`,
    );
  } else {
    const { packServer } = await import('./pack-fetch.mjs');
    const { addons, missing, warnings } = await addonsIndex(ROOT, DIR, {
      srv: packServer(),
      catalogInfo: info,
    });
    for (const w of warnings) console.warn(`[addons] ${w}`);
    if (missing.length) console.warn(`[addons] нет jar: ${missing.join(', ')} — в index.json их не будет`);
    if (fs.existsSync(DIR) || addons.length) {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(path.join(DIR, 'index.json'), `${JSON.stringify({ addons }, null, 1)}\n`);
      console.log(
        `[addons] public/addons/index.json: ${addons.map((a) => `${a.id} ${a.version}`).join(', ') || 'пусто'}`,
      );
    }
  }
}
