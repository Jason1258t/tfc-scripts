/**
 * Firestore для MCP — REST от имени ключа сервисного аккаунта или `firebase login` (scripts/firestore-rest.mjs). Конфиги — только чтение;
 * гайды — чтение и запись guide_put с проверкой ревизии. Читаем редко и с кешем: лимит бесплатного тарифа —
 * 50 тыс. чтений в сутки на всех.
 */
import fs from 'node:fs';
import { DOCS, fromValue, toValue, token } from '../firestore-rest.mjs';
import { envValue } from './env.mjs';

// Ключ сервисного аккаунта только для MCP (TFC_FIRESTORE_KEY в .mcp.json, пример — scripts/mcp/firestore-key.example.md):
// его токен не отзывает firebase CLI. Нет файла — как раньше, от имени firebase login.
const KEY = envValue('TFC_FIRESTORE_KEY');
if (KEY) {
  // .mcp.json может передать шаблон `${TFC_FIRESTORE_KEY:-…}` или `~` как есть — envValue раскрыл его. Дальше ключ
  // читают без envValue (scripts/firestore-rest.mjs), поэтому кладём в окружение уже готовый путь.
  if (fs.existsSync(KEY)) {
    process.env.TFC_FIRESTORE_KEY = KEY;
    if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) process.env.GOOGLE_APPLICATION_CREDENTIALS = KEY;
  } else {
    delete process.env.TFC_FIRESTORE_KEY; // несуществующий путь читать нельзя — остаётся firebase login
    if (!process.env.GOOGLE_APPLICATION_CREDENTIALS)
      console.error(`[tfc-pack] ключа ${KEY} нет — Firestore от имени firebase login`);
  }
}

// Токен держим 45 мин, но firebase CLI может отозвать его раньше (обновление из другой сессии) — тогда api() на 401
// берёт новый. TFC_MCP_TEST_BAD_TOKEN — заведомо мёртвый стартовый токен, для проверки этого пути.
let tok = process.env.TFC_MCP_TEST_BAD_TOKEN ? { value: 'bad', until: Date.now() + 45 * 60_000 } : null;
async function auth(fresh = false) {
  if (fresh || !tok || tok.until < Date.now()) tok = { value: await token({ fresh }), until: Date.now() + 45 * 60_000 };
  return tok.value;
}

export class FirestoreError extends Error {
  constructor(status, body, msg) {
    super(msg);
    this.status = status;
    this.body = body;
  }
}

export async function api(url, init = {}) {
  if (!DOCS)
    throw new Error(
      'Не задан проект Firebase: установите TFC_FIREBASE_PROJECT или положите .firebaserc в корень проекта (TFC_PACK_ROOT/TFC_SITE_ROOT)',
    );
  const send = async (fresh) =>
    fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${await auth(fresh)}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
  let res = await send(false);
  if (res.status === 401) res = await send(true);
  if (!res.ok) {
    const body = await res.text();
    throw new FirestoreError(
      res.status,
      body,
      `${init.method ?? 'GET'} ${url.replace(DOCS, '')}: ${res.status} ${body}`,
    );
  }
  return res.json();
}

const fields = (d) => Object.fromEntries(Object.entries(d.fields ?? {}).map(([k, v]) => [k, fromValue(v)]));

export async function listAll(collection, mask) {
  const out = [];
  let pageToken = '';
  const m = mask ? mask.map((f) => `&mask.fieldPaths=${f}`).join('') : '';
  do {
    const r = await api(`${DOCS}/${collection}?pageSize=300${m}${pageToken ? `&pageToken=${pageToken}` : ''}`);
    for (const d of r.documents ?? [])
      out.push({
        id: d.name.split('/').pop(),
        updateTime: d.updateTime,
        ...fields(d),
      });
    pageToken = r.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

/** Кеш списка на ttl мс: повторные вопросы агента не тратят чтения */
export function cached(ttl, load) {
  let c = null;
  const get = async () => {
    if (!c || c.until < Date.now()) c = { until: Date.now() + ttl, value: load() };
    try {
      return await c.value;
    } catch (e) {
      c = null;
      throw e;
    }
  };
  get.reset = () => (c = null);
  return get;
}

/** Все импортированные конфиги (config/{scope}__{путь}) — их немного, читаем целиком раз в 5 минут */
export const configDocs = cached(5 * 60_000, () => listAll('config'));

/** Гайды целиком (с текстом) — раз в минуту; guide_get читает статью заново */
export const guideDocs = cached(60_000, () => listAll('guides'));

export async function guideDoc(id) {
  try {
    const d = await api(`${DOCS}/guides/${id}`);
    return { id, updateTime: d.updateTime, ...fields(d) };
  } catch (e) {
    if (e instanceof FirestoreError && e.status === 404) return null;
    throw e;
  }
}

/**
 * Сохранение гайда, как scripts/guides.mjs push (документ + версия в revisions), но с условием Firestore:
 * документ не менялся с ревизии base (updateTime), а для нового — ещё не существует. Иначе — FirestoreError.
 */
export async function writeGuide(id, data, base) {
  const pre =
    base === 'new' ? 'currentDocument.exists=false' : `currentDocument.updateTime=${encodeURIComponent(base)}`;
  const url = `${DOCS}/guides/${id}`;
  const d = await api(`${url}?${pre}`, {
    method: 'PATCH',
    body: JSON.stringify({
      fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)])),
    }),
  });
  const rev = {
    title: data.title,
    summary: data.summary,
    body: data.body,
    updatedBy: data.updatedBy,
    at: data.updatedAt,
  };
  await api(`${url}/revisions`, {
    method: 'POST',
    body: JSON.stringify({
      fields: Object.fromEntries(Object.entries(rev).map(([k, v]) => [k, toValue(v)])),
    }),
  });
  guideDocs.reset();
  return d.updateTime;
}

const toFields = (data) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)]));

/** Новый документ с id от Firestore → { id, updateTime } */
export async function createDoc(collection, data) {
  const d = await api(`${DOCS}/${collection}`, {
    method: 'POST',
    body: JSON.stringify({ fields: toFields(data) }),
  });
  return { id: d.name.split('/').pop(), updateTime: d.updateTime };
}

/** Поменять поля документа (остальные не трогать); base — updateTime, с которым документ читали (иначе отказ 400) */
export async function patchDoc(collection, id, data, base) {
  const mask = Object.keys(data)
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join('&');
  const pre = base ? `&currentDocument.updateTime=${encodeURIComponent(base)}` : '&currentDocument.exists=true';
  const d = await api(`${DOCS}/${collection}/${encodeURIComponent(id)}?${mask}${pre}`, {
    method: 'PATCH',
    body: JSON.stringify({ fields: toFields(data) }),
  });
  return d.updateTime;
}

/** Предложенные агентом правки конфигов (configChanges; применяет хост — tfc admin changes) — раз в минуту */
export const configChangeDocs = cached(60_000, () => listAll('configChanges'));
