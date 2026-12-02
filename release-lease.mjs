/**
 * Аренда на выпуск релиза Firebase Hosting — общая для всех машин: документ Firestore, коллекция `locks`.
 *
 * Hosting не умеет выпустить релиз условно, а выкладка от чтения живого релиза до `releases.create` идёт минуты.
 * Сверка списка релизов до и после своего релиза (hosting-rest.mjs) ловит чужой релиз, вышедший раньше или
 * позже, но два писателя, выпустившие релиз в одно окно (сверка каждого прошла до релиза другого), друг друга
 * уже не видят, и файлы раннего пропадают — на поддельном Hosting это 3 раунда из 5. Поэтому в Hosting пишет
 * только держатель аренды, а второй писатель ждёт: сверки остаются страховкой, а не единственной защитой.
 *
 * Документ <TFC_RELEASE_LEASE_DOC, по умолчанию locks/hosting-release>: { owner, host, pid, startedAt, renewAt }.
 * Взятие — создание документа (409 — занято) или перехват зависшей аренды: процесс на этой же машине завершился,
 * либо renewAt (последнее продление) старше TTL. Держатель продлевает аренду, пока идёт работа, а перед самим
 * выпуском проверяет, что она всё ещё его (assert) — перехваченную аренду не выпускаем.
 * Правила Firestore на скрипты с сервисным ключом не действуют; `locks` для сайта закрыта (правила её не знают).
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { DOCS, fromValue, toValue, token } from './firestore-rest.mjs';

export const LEASE_DOC = process.env.TFC_RELEASE_LEASE_DOC ?? 'locks/hosting-release';
/** Без продления столько аренда считается зависшей; держатель продлевает её, пока жив */
const TTL_MS = Number(process.env.TFC_RELEASE_LEASE_TTL_MS ?? 3 * 60 * 1000);
/** Сколько ждать занятую аренду, прежде чем отказаться (выкладка с другой машины может идти и десять минут) */
const WAIT_MS = Number(process.env.TFC_RELEASE_LEASE_WAIT_MS ?? 10 * 60 * 1000);
const POLL_MS = 3000;
const RENEW_MS = Math.max(5000, Math.round(TTL_MS / 4));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parts = LEASE_DOC.split('/');
const docId = parts.pop();
const collection = parts.join('/');
const docUrl = `${DOCS}/${LEASE_DOC}`;
const collectionUrl = `${DOCS}/${collection}?documentId=${encodeURIComponent(docId)}`;

async function request(method, url, body) {
  const headers = { Authorization: `Bearer ${await token()}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.ok) return (await r.json().catch(() => ({}))) ?? {};
  const text = (await r.text()).slice(0, 300);
  const conflict = r.status === 409 || /ALREADY_EXISTS|FAILED_PRECONDITION/.test(text);
  const e = new Error(`Firestore ${method} ${LEASE_DOC}: ${r.status} ${text}`);
  e.conflict = conflict;
  e.notFound = r.status === 404;
  throw e;
}

const leaseBody = (owner) => ({ fields: toValue(owner).mapValue.fields });

/** Документ аренды: { updateTime, ...поля } или null */
async function read() {
  try {
    const j = await request('GET', docUrl);
    return { updateTime: j.updateTime, ...fromValue({ mapValue: { fields: j.fields ?? {} } }) };
  } catch (e) {
    if (e.notFound) return null;
    throw e;
  }
}

/** Взять свободную аренду: null — её уже кто-то держит */
async function create(owner) {
  try {
    return await request('POST', collectionUrl, leaseBody(owner));
  } catch (e) {
    if (e.conflict) return null;
    throw e;
  }
}

/** Переписать аренду, если её с момента чтения никто не менял: null — её уже перехватили */
async function replace(updateTime, owner) {
  try {
    return await request(
      'PATCH',
      `${docUrl}?currentDocument.updateTime=${encodeURIComponent(updateTime)}`,
      leaseBody(owner),
    );
  } catch (e) {
    if (e.conflict || e.notFound) return null;
    throw e;
  }
}

async function remove(updateTime) {
  try {
    await request('DELETE', `${docUrl}?currentDocument.updateTime=${encodeURIComponent(updateTime)}`);
  } catch (e) {
    if (!e.conflict && !e.notFound) throw e;
  }
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
};

/** Почему аренду можно снять, или null, если её держат */
function staleReason(lease) {
  if (lease.host === os.hostname() && Number.isInteger(lease.pid) && !pidAlive(lease.pid))
    return `процесс ${lease.pid} на этой машине завершился, не освободив её`;
  const renewedAt = Date.parse(lease.renewAt ?? lease.startedAt ?? '');
  if (!Number.isFinite(renewedAt) || Date.now() - renewedAt > TTL_MS)
    return `её не продлевали больше ${Math.round(TTL_MS / 60000)} мин`;
  return null;
}

/**
 * Взять аренду на выпуск релиза (ждёт, если её держит живая выкладка) и держать до release().
 * Возвращает { doc, assert, release }: assert — перед выпуском (потерянную аренду не выпускаем),
 * release — освободить (в finally).
 */
export async function acquireReleaseLease({ log = () => {}, waitMs = WAIT_MS } = {}) {
  const me = {
    owner: randomUUID(),
    host: os.hostname(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    renewAt: new Date().toISOString(),
  };
  const deadline = Date.now() + waitMs;
  let updateTime = null;
  let waiting = false;
  for (;;) {
    let cur;
    try {
      cur = await read();
    } catch (e) {
      throw new Error(`аренду на выпуск не взять: ${e.message}`);
    }
    if (!cur) {
      const doc = await create(me);
      if (doc) {
        updateTime = doc.updateTime;
        break;
      }
      continue; // кто-то успел между чтением и созданием
    }
    const why = staleReason(cur);
    if (why) {
      log(`снимаю зависшую аренду: ${why}`);
      const doc = await replace(cur.updateTime, me);
      if (doc) {
        updateTime = doc.updateTime;
        break;
      }
      continue;
    }
    if (!waiting) {
      waiting = true;
      log(`релиз выпускает ${cur.host} (pid ${cur.pid}, с ${cur.startedAt}) — жду аренду`);
    }
    if (Date.now() > deadline)
      throw new Error(
        `аренда на выпуск занята: ${cur.host}, pid ${cur.pid}, с ${cur.startedAt}; не дождался за ` +
          `${waitMs >= 60000 ? `${Math.round(waitMs / 60000)} мин` : `${Math.round(waitMs / 1000)} с`}. ` +
          'Сайт не менялся — повторите позже.',
      );
    await sleep(POLL_MS);
  }

  log(`аренда на выпуск взята (${me.host}, pid ${me.pid})`);
  let lost = null;
  let chain = Promise.resolve();
  const renew = () =>
    (chain = chain.then(async () => {
      if (lost || !updateTime) return;
      try {
        me.renewAt = new Date().toISOString();
        const doc = await replace(updateTime, me);
        if (doc) updateTime = doc.updateTime;
        else lost = `аренду перехватил другой процесс (${LEASE_DOC})`;
      } catch {
        /* сеть: аренда живёт до TTL, следующее продление повторит */
      }
    }));
  const timer = setInterval(renew, RENEW_MS);
  timer.unref?.();

  return {
    doc: LEASE_DOC,
    /** Аренда всё ещё наша? Иначе выкладка не выпускает релиз (иначе затёрла бы чужой) */
    async assert() {
      await chain;
      await renew();
      await chain;
      if (lost) throw new Error(`${lost} — релиз не выпущен, чужие файлы не затёрты`);
    },
    async release() {
      clearInterval(timer);
      await chain;
      if (updateTime) await remove(updateTime);
      updateTime = null;
    },
  };
}
