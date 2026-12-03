/**
 * Firebase Hosting REST API (v1beta1) — частичная выкладка без firebase CLI: сервер сборки публикует данные сайта
 * сервисным ключом. Токен — TFC_HOSTING_KEY, иначе GOOGLE_APPLICATION_CREDENTIALS или firebase login.
 *
 * Хеш файла у Hosting — sha256 от gzip (уровень 9) содержимого, как у firebase CLI: проверено, что для всех 7574
 * файлов данных он совпадает с опубликованным. Поэтому одинаковые файлы видны без скачивания. Байт «ОС» в заголовке
 * gzip у Node зависит от системы (macOS — 19, Linux — 3; сжатые данные одинаковые — проверено на Node 22 и 24),
 * поэтому сравниваем со всеми вариантами заголовка (hashes).
 *
 * Выкладка данных (deploy): новая версия с настройками текущей (createVersion) → populateFiles (по 1000): файлы
 * текущей версии вне корней данных с их хешами + файлы данных → загрузка только тех, чьих хешей у Hosting нет →
 * сверка списка файлов новой версии → status FINALIZED → releases.create.
 * Выкладка сайта (scripts/deploy-site.mjs): новая версия с настройками из firebase.json (createVersion) → те же шаги.
 * Релиз Hosting нельзя выпустить условно, а выкладка от чтения текущего релиза до выпуска идёт минуты: два писателя
 * (сервер сборки и деплой сайта) затирали бы работу друг друга (2026-11-05: деплой сайта откатил публикацию данных).
 * Поэтому в Hosting пишет только держатель аренды на выпуск (scripts/release-lease.mjs, общая для всех машин), а
 * release с base перед выпуском сверяется с живым релизом и после выпуска проверяет, что живой релиз — наш;
 * расхождение — ReleaseConflict, и вызывающий пересобирает версию поверх живого релиза (до 5 раз).
 * Сверки остаются страховкой: без аренды два писателя, выпустившие релиз в одно окно, видят друг друга только после
 * — проверено на поддельном Hosting, 3 раунда из 5 теряли файлы одного из писателей.
 * versions:clone не используем: 2026-10-23 копия с exclude корней данных вышла без 47 файлов сайта (index-*.js,
 * favicon.svg, tfc/, addons/…), и сайт не открывался до следующего деплоя.
 */
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { PROJECT, token } from './firestore-rest.mjs';

export const HOSTING_API = process.env.TFC_HOSTING_API ?? 'https://firebasehosting.googleapis.com/v1beta1';
export const SITE_ID = process.env.TFC_HOSTING_SITE ?? PROJECT;

const OS_BYTES = [3, 19, 0, 7, 11, 255]; // Unix, macOS, FAT, старый Mac, NTFS, неизвестно

/** gzip как у firebase CLI и sha256 от него; hashes — хеш при каждом варианте байта ОС → этот байт */
export function hostingFile(buf) {
  const gz = zlib.gzipSync(buf, { level: 9 });
  const hash = createHash('sha256').update(gz).digest('hex');
  const hashes = new Map([[hash, gz[9]]]);
  for (const os of OS_BYTES) {
    if (os === gz[9]) continue;
    const v = Buffer.from(gz);
    v[9] = os;
    hashes.set(createHash('sha256').update(v).digest('hex'), os);
  }
  return { gz, hash, hashes };
}

/** gzip с нужным хешем (вариант байта ОС) — если Hosting попросит загрузить уже опубликованный вариант */
export function gzipWithHash(buf, want) {
  const { gz, hashes } = hostingFile(buf);
  if (!hashes.has(want)) return gz;
  const v = Buffer.from(gz);
  v[9] = hashes.get(want);
  return v;
}

async function call(method, url, body, { raw = false } = {}) {
  const headers = {
    Authorization: `Bearer ${await token({ keyFile: process.env.TFC_HOSTING_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS || null })}`,
  };
  if (body !== undefined && !raw) headers['Content-Type'] = 'application/json';
  if (raw) headers['Content-Type'] = 'application/octet-stream';
  const r = await fetch(url.startsWith('http') ? url : `${HOSTING_API}/${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Hosting ${method} ${url.replace(HOSTING_API, '')}: ${r.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

export async function safeCall(method, url, body, { raw = false } = {}) {
  return retry(() => call(method, url, body, { raw }));
}

/** Текущий релиз сайта: { name, version: { name, status, config, … } } или null */
export async function currentRelease(site = SITE_ID) {
  const j = await call('GET', `sites/${site}/releases?pageSize=1`);
  return j.releases?.[0] ?? null;
}

/** Последние релизы сайта, новые первыми (сообщение релиза — поле message) */
export async function listReleases(pageSize = 100, site = SITE_ID) {
  return (await call('GET', `sites/${site}/releases?pageSize=${pageSize}`)).releases ?? [];
}

/** Все последние релизы сайта; own — версии наших прошлых попыток, они чужими не считаются */
async function recentReleases(own, site) {
  const { releases = [] } = await call('GET', `sites/${site}/releases?pageSize=20`);
  return {
    all: releases,
    newest: releases[0] ?? null,
    foreign: releases.find((r) => !own.has(r.version?.name)) ?? null,
  };
}

/** Сколько раз пересобирать версию поверх чужого релиза */
export const RELEASE_RETRIES = 5;

/**
 * Пока шла выкладка, вышел чужой релиз. other — живой релиз: новую версию надо собирать поверх него.
 * released — наш релиз уже вышел, но живой теперь чужой: без пересборки наши файлы могли пропасть.
 */
export class ReleaseConflict extends Error {
  constructor(other, released) {
    super(
      released
        ? `наш релиз перекрыт чужим ${other.version.name.split('/').pop()}`
        : `вышел чужой релиз ${other.version.name.split('/').pop()}`,
    );
    this.other = other;
    this.released = released;
  }
}

/** Файлы версии: Map путь → хеш */
export async function versionFiles(versionName) {
  const out = new Map();
  let page = '';
  do {
    const j = await call(
      'GET',
      `${versionName}/files?pageSize=2000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`,
    );
    for (const f of j.files ?? []) out.set(f.path, f.hash);
    page = j.nextPageToken ?? '';
  } while (page);
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function retry(fn, attempts = 4, delay = 500) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** Регулярка для exclude: корни данных — файлы (точно) и папки (всё внутри) */
export function rootsRegex(roots) {
  const alts = roots.map((r) => (r.dir ? `${escapeRe(r.name)}/` : `${escapeRe(r.name)}$`));
  return `^/(${alts.join('|')})`;
}

/** Настройки версии Hosting из блока hosting файла firebase.json (как их переводит firebase CLI) */
export function hostingConfig(hosting) {
  const config = {};
  if (hosting.headers?.length)
    config.headers = hosting.headers.map((h) => ({
      glob: h.source,
      headers: Object.fromEntries(h.headers.map((x) => [x.key, x.value])),
    }));
  if (hosting.rewrites?.length) {
    config.rewrites = hosting.rewrites.map((r) => {
      if (!r.destination) throw new Error(`rewrite ${r.source}: поддержан только destination`);
      return { glob: r.source, path: r.destination };
    });
  }
  for (const k of ['redirects', 'cleanUrls', 'trailingSlash', 'i18n'])
    if (hosting[k] !== undefined) throw new Error(`firebase.json hosting.${k}: перенос в версию не написан`);
  return config;
}

/** Новая пустая версия с настройками */
export async function createVersion({ config, site = SITE_ID }) {
  return (await call('POST', `sites/${site}/versions`, { config })).name;
}

/**
 * Выкладка данных. files — Map путь («/items.json») → { hash }; gzip тех, что придётся загрузить, отдаёт
 * getGz(путь, хеш). roots — корни данных: файлы sourceVersion вне них переносятся в новую версию с теми же хешами
 * (уже на Hosting, ничего не загружается), внутри них — только то, что в files.
 * Возвращает { version, release, uploaded, populated, kept }.
 */
export async function deploy({
  sourceVersion,
  roots,
  files,
  getGz,
  message,
  site = SITE_ID,
  log = () => {},
  lease = null,
}) {
  const own = new Set();
  for (let source = sourceVersion, retries = RELEASE_RETRIES; ; retries--) {
    try {
      return await deployOnto({ sourceVersion: source, own, roots, files, getGz, message, site, log, lease });
    } catch (e) {
      if (!(e instanceof ReleaseConflict) || !retries) throw e;
      log(`${e.message} — собираю версию поверх него`);
      source = e.other.version.name;
    }
  }
}

async function deployOnto({ sourceVersion, own, roots, files, getGz, message, site, log, lease }) {
  const source = await call('GET', sourceVersion);
  const published = await versionFiles(sourceVersion);
  const re = new RegExp(rootsRegex(roots));
  const all = new Map();
  for (const [p, hash] of published) if (!re.test(p)) all.set(p, { hash });
  const kept = all.size;
  for (const [p, f] of files) {
    if (!re.test(p)) throw new Error(`файл данных ${p} вне корней данных`);
    all.set(p, f);
  }
  if (!kept) throw new Error(`в версии ${sourceVersion.split('/').pop()} нет файлов сайта — выкладывать не будем`);
  log(`из версии ${sourceVersion.split('/').pop()} переношу файлы сайта: ${kept}; данных сборки: ${files.size}`);
  const version = await createVersion({ config: source.config ?? {}, site });
  log(`новая версия ${version.split('/').pop()}`);
  const res = await release({
    version,
    base: sourceVersion,
    own,
    files: all,
    getGz: (p, h) => {
      // тот же хеш может быть и у файла сайта, и у файла данных — загружаем файл данных
      const q = files.has(p) ? p : [...files].find(([, f]) => f.hash === h)?.[0];
      if (!q) throw new Error(`Hosting просит загрузить ${p} — это файл сайта, у сервера сборки его нет`);
      return getGz(q, h);
    },
    message,
    site,
    log,
    lease,
  });
  return { ...res, kept };
}

/** Сверка: в версии есть все файлы с нужными хешами — иначе стоп до FINALIZED (версия остаётся неопубликованной) */
async function checkVersion(version, files) {
  const got = await versionFiles(version);
  const missing = [];
  for (const [p, f] of files) if (got.get(p) !== f.hash) missing.push(p);
  if (missing.length)
    throw new Error(
      `в новой версии ${version.split('/').pop()} нет ${missing.length} файлов из ${files.size} ` +
        `(или хеш другой): ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ' …' : ''} — релиз не выпущен`,
    );
  return got.size;
}

/**
 * Перед выпуском: живой релиз всё ещё наш base. Иначе наша версия собрана на устаревшем — её файлы затёрли бы
 * только что вышедшие.
 */
async function checkBase(base, own, site) {
  const { foreign } = await recentReleases(own, site);
  if (foreign && foreign.version?.name !== base) throw new ReleaseConflict(foreign, false);
}

/**
 * После выпуска: живой релиз — наш. Чужой — наша версия перекрыта (его base мог быть наш, мог и не быть), поэтому
 * пересобираем поверх живого, а не сообщаем об успехе: иначе наши файлы могли остаться только в старом релизе.
 */
async function checkLive(rel, site, log) {
  const { all, newest } = await recentReleases(new Set(), site);
  if (!newest || newest.name === rel) return;
  if (!all.some((r) => r.name === rel)) {
    log(`внимание: релиза ${rel.split('/').pop()} нет среди последних — чужие релизы не проверены`);
    return;
  }
  throw new ReleaseConflict(newest, true);
}

/**
 * Файлы в версию (populateFiles), загрузка недостающих хешей, FINALIZED, релиз.
 * base — версия, из которой собрана эта; вышел чужой релиз — ReleaseConflict (см. начало файла). own — версии
 * прошлых попыток этой выкладки: наш релиз, затёрший чужой, чужим не считается, иначе чужие файлы потерялись бы.
 */
export async function release({
  version,
  base,
  own,
  files,
  getGz,
  message,
  site = SITE_ID,
  log = () => {},
  lease = null,
}) {
  const entries = [...files.entries()];
  const required = new Set();
  let uploadUrl = null;
  for (let i = 0; i < entries.length; i += 1000) {
    const batch = Object.fromEntries(entries.slice(i, i + 1000).map(([p, f]) => [p, f.hash]));
    const r = await safeCall('POST', `${version}:populateFiles`, { files: batch });
    for (const h of r.uploadRequiredHashes ?? []) required.add(h);
    uploadUrl = r.uploadUrl ?? uploadUrl;
  }
  log(`файлов в версии: ${entries.length}, загрузить: ${required.size}`);

  const byHash = new Map(entries.map(([p, f]) => [f.hash, p]));
  let uploaded = 0;
  const queue = [...required];
  const worker = async () => {
    for (let h = queue.shift(); h; h = queue.shift()) {
      const p = byHash.get(h);
      if (!p) throw new Error(`Hosting просит хеш ${h}, которого нет среди файлов`);
      await safeCall('POST', `${uploadUrl}/${h}`, await getGz(p, h), { raw: true });
      uploaded++;
      if (uploaded % 200 === 0) log(`загружено ${uploaded} из ${required.size}`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));

  const listed = await checkVersion(version, files);
  log(`сверка: все ${files.size} файлов на месте (в версии ${listed})`);
  // FINALIZED — до сверки с живым релизом: между проверкой и выпуском остаётся один запрос, а не два
  await safeCall('PATCH', `${version}?update_mask=status`, { status: 'FINALIZED' });
  await checkBase(base, own, site);
  await lease?.assert();
  const rel = await safeCall('POST', `sites/${site}/releases?versionName=${encodeURIComponent(version)}`, {
    message: message ?? 'сервер сборки',
  });
  log(`выпущено: ${rel.name}`);
  own.add(version);
  await checkLive(rel.name, site, log);
  return { version, release: rel.name, uploaded, populated: entries.length };
}
