/**
 * Закреплённый каталог аддонов tfc-addons (корневой addons-catalog.json): тег, архив выпуска, sha256 и размер.
 * Архив (catalog.json + карточки и иконки, без jar) скачивается один раз в .cache/addons/catalog/, проверяется
 * sha256 и размером и безопасно распаковывается (только обычные файлы и папки, без абсолютных путей, `..` и ссылок).
 * TFC_ADDONS_CATALOG_DIR — уже распакованная папка каталога (тот же формат), вместо кеша.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { defaultRoot } from './repo-root.mjs';

const ROOT = defaultRoot(import.meta.url, {
  envKeys: ['TFC_PACK_ROOT', 'TFC_SITE_ROOT'],
});
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;

/** Безопасный относительный путь внутри каталога/архива: без абсолютных путей, `..`, обратных слэшей и NUL */
function safeRelative(value, label) {
  if (
    !nonEmpty(value) ||
    value.includes('\0') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value)
  )
    throw new Error(`${label}: небезопасный путь ${JSON.stringify(value)}`);
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error(`${label}: небезопасный путь ${JSON.stringify(value)}`);
  return value;
}

function resolveInside(dir, rel, label) {
  const clean = safeRelative(rel, label);
  const root = path.resolve(dir);
  const target = path.resolve(root, ...clean.split('/'));
  if (target !== root && !target.startsWith(root + path.sep))
    throw new Error(`${label}: путь выходит за папку каталога: ${rel}`);
  return target;
}

/** Корневая конфигурация закреплённого каталога */
export function readCatalogConfig(root = ROOT) {
  const file = path.join(root, 'addons-catalog.json');
  if (!fs.existsSync(file)) throw new Error(`${file}: нет закреплённого каталога аддонов`);
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: некорректный JSON — ${e.message}`);
  }
  if (!isObject(cfg)) throw new Error(`${file}: ожидался объект`);
  if (cfg.schema !== 1) throw new Error(`${file}: schema ${JSON.stringify(cfg.schema)}, нужен 1`);
  for (const key of ['tag', 'repository', 'site', 'archive', 'sha256']) {
    if (!nonEmpty(cfg[key])) throw new Error(`${file}: нет поля ${key}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.tag)) throw new Error(`${file}: недопустимый тег ${JSON.stringify(cfg.tag)}`);
  for (const key of ['repository', 'site', 'archive']) {
    if (!/^https?:\/\//i.test(cfg[key])) throw new Error(`${file}: ${key} должен быть http(s)-адресом`);
  }
  if (!/^[0-9a-f]{64}$/.test(cfg.sha256))
    throw new Error(`${file}: sha256 должен быть 64 шестнадцатеричными символами в нижнем регистре`);
  if (!Number.isSafeInteger(cfg.size) || cfg.size <= 0)
    throw new Error(`${file}: size должен быть положительным целым`);
  return cfg;
}

function validateCatalog(catalog, label) {
  if (!isObject(catalog)) throw new Error(`${label}: catalog.json — ожидался объект`);
  if (catalog.schema !== 1) throw new Error(`${label}: schema ${JSON.stringify(catalog.schema)}, нужен 1`);
  for (const key of ['tag', 'repository', 'site']) {
    if (!nonEmpty(catalog[key])) throw new Error(`${label}: в catalog.json нет поля ${key}`);
  }
  if (!Array.isArray(catalog.addons) || !catalog.addons.length)
    throw new Error(`${label}: в catalog.json нет списка addons`);
  const ids = new Set();
  const dirs = new Set();
  for (const [i, a] of catalog.addons.entries()) {
    const at = `addons[${i}]`;
    if (!isObject(a)) throw new Error(`${label}: ${at} — ожидался объект`);
    if (!nonEmpty(a.id) || !/^[a-z0-9_]+$/.test(a.id)) throw new Error(`${label}: ${at}.id некорректен`);
    if (!nonEmpty(a.dir) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(a.dir))
      throw new Error(`${label}: ${a.id}: dir некорректен`);
    if (!nonEmpty(a.version)) throw new Error(`${label}: ${a.id}: нет version`);
    if (!Number.isFinite(a.order)) throw new Error(`${label}: ${a.id}: order должен быть числом`);
    safeRelative(a.card, `${label}: ${a.id}: card`);
    if (a.icons !== null && a.icons !== undefined) safeRelative(a.icons, `${label}: ${a.id}: icons`);
    if (ids.has(a.id)) throw new Error(`${label}: повтор id ${a.id}`);
    if (dirs.has(a.dir)) throw new Error(`${label}: повтор папки ${a.dir}`);
    ids.add(a.id);
    dirs.add(a.dir);
    if (!isObject(a.jar)) throw new Error(`${label}: ${a.id}: нет jar`);
    const j = a.jar;
    if (!nonEmpty(j.file) || !/^[A-Za-z0-9._+-]+\.jar$/.test(j.file))
      throw new Error(`${label}: ${a.id}: некорректное имя jar`);
    if (typeof j.verified !== 'boolean') throw new Error(`${label}: ${a.id}: jar.verified должен быть boolean`);
    if (j.verified) {
      if (!/^[0-9a-f]{64}$/.test(j.sha256 ?? '')) throw new Error(`${label}: ${a.id}: у проверенного jar нет sha256`);
      if (!Number.isSafeInteger(j.size) || j.size <= 0)
        throw new Error(`${label}: ${a.id}: у проверенного jar нет size`);
      if (!nonEmpty(j.url) || !/^https?:\/\//i.test(j.url))
        throw new Error(`${label}: ${a.id}: у проверенного jar нет url`);
    } else if (j.sha256 !== null || j.size !== null || j.url !== null) {
      throw new Error(`${label}: ${a.id}: непроверенный jar не должен содержать sha256/size/url`);
    }
  }
  return catalog;
}

/** catalog.json из распакованной папки каталога (или TFC_ADDONS_CATALOG_DIR) */
export function loadCatalog(dir) {
  const label = dir;
  const file = path.join(dir, 'catalog.json');
  if (!fs.existsSync(file)) throw new Error(`${label}: нет catalog.json`);
  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: некорректный JSON — ${e.message}`);
  }
  return validateCatalog(catalog, label);
}

function checkConfigMatches(config, catalog) {
  if (catalog.schema !== config.schema || catalog.tag !== config.tag)
    throw new Error(`каталог ${catalog.tag} не соответствует закреплённому ${config.tag} в addons-catalog.json`);
  if (catalog.repository !== config.repository || catalog.site !== config.site)
    throw new Error(`каталог ${catalog.tag}: repository/site не совпадают с addons-catalog.json`);
}

/** Карточка addon.json из распакованного каталога */
export function catalogCard(dir, entry) {
  const file = resolveInside(dir, entry.card, `карточка ${entry.id}`);
  let card;
  try {
    card = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: не удалось прочитать карточку ${entry.id} — ${e.message}`);
  }
  if (!isObject(card)) throw new Error(`${file}: карточка ${entry.id} — ожидался объект`);
  return card;
}

/** Путь внутри распакованного каталога (иконки и т. п.) */
export function catalogPath(dir, rel, label = 'файл каталога') {
  return resolveInside(dir, rel, label);
}

// ---------------------------------------------------------------- tar.gz

function parsePax(data) {
  const out = {};
  let off = 0;
  while (off < data.length) {
    const space = data.indexOf(0x20, off);
    if (space < 0) throw new Error('PAX: нет пробела после длины записи');
    const lenText = data.subarray(off, space).toString('ascii');
    if (!/^\d+$/.test(lenText)) throw new Error('PAX: некорректная длина записи');
    const len = Number(lenText);
    if (!Number.isSafeInteger(len) || len <= space - off + 1 || off + len > data.length)
      throw new Error('PAX: длина записи выходит за блок');
    const record = data.subarray(space + 1, off + len);
    if (record.length === 0 || record[record.length - 1] !== 0x0a) throw new Error('PAX: запись без перевода строки');
    const text = record.subarray(0, -1).toString('utf8');
    const eq = text.indexOf('=');
    if (eq <= 0) throw new Error('PAX: запись без имени');
    const key = text.slice(0, eq);
    if (key.startsWith('GNU.sparse.')) throw new Error(`PAX: разреженные файлы не поддерживаются (${key})`);
    out[key] = text.slice(eq + 1);
    off += len;
  }
  return out;
}

function cString(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString('utf8');
}

function numericHeader(buf, label) {
  const text = buf.toString('ascii').replace(/^[\0 ]+|[\0 ]+$/g, '');
  if (!/^[0-7]+$/.test(text)) throw new Error(`tar: некорректное числовое поле ${label}`);
  const n = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`tar: слишком большое поле ${label}`);
  return n;
}

function checksumValid(header) {
  const expected = numericHeader(header.subarray(148, 156), 'checksum');
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < header.length; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i];
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  return expected === unsigned || expected === signed;
}

/** Записи архива: только обычные файлы и каталоги; ссылки и прочие типы запрещены */
function readTarGz(file) {
  let data;
  try {
    data = zlib.gunzipSync(fs.readFileSync(file));
  } catch (e) {
    throw new Error(`${file}: не удалось распаковать gzip — ${e.message}`);
  }
  const entries = [];
  const seen = new Set();
  let off = 0;
  let pendingPax = {};
  let globalPax = {};
  let longName = null;
  while (off + 512 <= data.length) {
    const header = data.subarray(off, off + 512);
    off += 512;
    if (header.every((b) => b === 0)) break;
    if (!checksumValid(header)) throw new Error('tar: неверная контрольная сумма заголовка');
    const magic = header.subarray(257, 263).toString('ascii');
    let name = cString(header.subarray(0, 100));
    const prefix = magic.startsWith('ustar') ? cString(header.subarray(345, 500)) : '';
    if (prefix) name = `${prefix}/${name}`;
    const type = String.fromCharCode(header[156] || 0x30);
    let size = numericHeader(header.subarray(124, 136), 'size');
    if (off + size > data.length) throw new Error('tar: данные файла выходят за архив');
    const body = data.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (off > data.length + 511) throw new Error('tar: обрезанный блок данных');
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (type === 'x') pendingPax = { ...pendingPax, ...parsePax(body) };
      else if (type === 'g') globalPax = { ...globalPax, ...parsePax(body) };
      else if (type === 'L') longName = body.toString('utf8').replace(/\0+$/, '');
      else throw new Error('tar: длинные ссылки не поддерживаются');
      continue;
    }
    const pax = { ...globalPax, ...pendingPax };
    pendingPax = {};
    if (pax.path !== undefined) name = pax.path;
    if (longName !== null) {
      name = longName;
      longName = null;
    }
    if (pax.linkpath !== undefined) throw new Error('tar: ссылки не поддерживаются');
    if (pax.size !== undefined) {
      if (!/^\d+$/.test(pax.size) || !Number.isSafeInteger(Number(pax.size)))
        throw new Error('tar: некорректный PAX size');
      size = Number(pax.size);
      if (size > body.length) throw new Error('tar: PAX size больше данных файла');
    }
    if (type === '1') throw new Error('tar: жёсткие ссылки запрещены');
    if (type === '2') throw new Error('tar: символические ссылки запрещены');
    if (type !== '0' && type !== '\0' && type !== '5')
      throw new Error(`tar: тип записи ${JSON.stringify(type)} запрещён`);
    const linkname = cString(header.subarray(157, 257));
    if (linkname) throw new Error('tar: поле ссылки у файла запрещено');
    const clean = safeRelative(name.replace(/\/$/, ''), 'tar');
    if (seen.has(clean)) throw new Error(`tar: повтор пути ${clean}`);
    seen.add(clean);
    entries.push({
      path: clean,
      dir: type === '5',
      data: body.subarray(0, size),
    });
  }
  return entries;
}

/** Распаковать проверенный архив во временную папку рядом и атомарно заменить dest */
export function extractCatalogArchive(archive, dest) {
  const entries = readTarGz(archive);
  if (!entries.some((e) => !e.dir && e.path === 'catalog.json'))
    throw new Error(`${archive}: в архиве нет catalog.json`);
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, `.${path.basename(dest)}.tmp-`));
  try {
    for (const entry of entries) {
      const target = resolveInside(tmp, entry.path, 'tar');
      if (entry.dir) {
        fs.mkdirSync(target, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.data, { mode: 0o644 });
    }
    let backup = null;
    if (fs.existsSync(dest)) {
      backup = `${dest}.old-${process.pid}-${Date.now()}`;
      fs.renameSync(dest, backup);
    }
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      if (backup && !fs.existsSync(dest)) fs.renameSync(backup, dest);
      throw e;
    }
    if (backup) fs.rmSync(backup, { recursive: true, force: true });
    return dest;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

async function ensureArchive(file, config) {
  const matches = (buf) => buf.length === config.size && sha256(buf) === config.sha256;
  if (fs.existsSync(file)) {
    const cached = fs.readFileSync(file);
    if (matches(cached)) return file;
    // Битый/устаревший кеш архива не используем: проверим заново.
    fs.rmSync(file, { force: true });
  }
  let response;
  try {
    response = await fetch(config.archive, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    throw new Error(`не удалось скачать архив каталога ${config.archive}: ${e.message}`);
  }
  if (!response.ok)
    throw new Error(
      `не удалось скачать архив каталога ${config.archive}: HTTP ${response.status} ${response.statusText}`,
    );
  const buf = Buffer.from(await response.arrayBuffer());
  if (!matches(buf))
    throw new Error(
      `архив каталога ${config.tag} не совпал с addons-catalog.json: размер ${buf.length} (ожидался ${config.size}), sha256 ${sha256(buf)} (ожидался ${config.sha256})`,
    );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  return file;
}

/**
 * Распакованный каталог закреплённого выпуска: TFC_ADDONS_CATALOG_DIR или кеш .cache/addons/catalog/<tag>/.
 * Нет кеша — скачать архив, сверить sha256 и размер, безопасно распаковать.
 */
export async function ensureCatalogDir(root = ROOT) {
  const config = readCatalogConfig(root);
  const override = process.env.TFC_ADDONS_CATALOG_DIR?.trim();
  if (override) {
    const dir = path.resolve(override);
    const catalog = loadCatalog(dir);
    checkConfigMatches(config, catalog);
    return { config, dir, catalog };
  }
  const cacheRoot = path.join(root, '.cache', 'addons', 'catalog');
  const dir = path.join(cacheRoot, config.tag);
  if (fs.existsSync(path.join(dir, 'catalog.json'))) {
    try {
      const catalog = loadCatalog(dir);
      checkConfigMatches(config, catalog);
      return { config, dir, catalog };
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const archive = await ensureArchive(path.join(cacheRoot, `${config.tag}.tar.gz`), config);
  extractCatalogArchive(archive, dir);
  const catalog = loadCatalog(dir);
  checkConfigMatches(config, catalog);
  return { config, dir, catalog };
}
