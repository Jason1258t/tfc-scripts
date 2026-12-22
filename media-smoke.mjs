#!/usr/bin/env node
/**
 * Smoke-проверка медиа-API сервера сборки (dev #448): изолированное окружение с временными ключами и
 * данными, проверки общего доступа, протокол и удаление временных данных. Firestore и живой сервер
 * не затрагиваются: сервер поднимается на свободном порту с пустой папкой данных.
 *
 *   node scripts/media-smoke.mjs [--protocol <файл>] [--json] [--keep]
 *
 * Общий клиентский контракт берётся из @tfc/core — внешнего пакета (архив релиза tfc-core, dev #895),
 * того же выпуска, что у сайта. Нужен npm install в корне ворктри; инструмент проверяет, что ядро
 * загружено именно из установленного пакета этой копии.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { defaultRoot } from './repo-root.mjs';
import { pathToFileURL } from 'node:url';

const root = defaultRoot(import.meta.url);
const fromConsumer = createRequire(path.join(root, 'package.json'));
const packServerRoot = path.resolve(path.dirname(fromConsumer.resolve('@tfc/pack-server/datapacks')), '..');

let createFileAccess;
try {
  ({ createFileAccess } = await import('@tfc/core/fileAccess'));
} catch (e) {
  console.error(
    'Не найден @tfc/core/fileAccess — запустите npm install в корне ворктри (ставит выпуск ядра из архива релиза).',
  );
  throw e;
}

/** Маленькие лимиты: иначе проверки размера и квоты недостижимы. */
const MAX_FILE = 1024;
const MAX_TOTAL = 4096;

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};
const keepTemp = argv.includes('--keep');
const asJson = argv.includes('--json');

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

/** Проверка, которую нельзя выполнить без предыдущей. */

// ------------------------------------------------------------------ протокол

const results = [];
async function step(group, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({
      group,
      name,
      ok: true,
      ms: Date.now() - started,
      detail: detail ?? '',
    });
  } catch (e) {
    results.push({
      group,
      name,
      ok: false,
      ms: Date.now() - started,
      detail: e?.message ?? String(e),
    });
  }
}

function protocol({ startedAt, commit, base, temp, serverLog }) {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  const lines = [
    '# Протокол проверки медиа — dev #448',
    '',
    `- Когда: ${startedAt}`,
    `- Инструмент: scripts/media-smoke.mjs`,
    `- Код: ${commit ?? 'не в репозитории'}`,
    `- Окружение: изолированный сервер сборки ${base} (временные ключи и данные), Node ${process.version}, ${os.platform()}`,
    `- Временная папка данных: ${temp} (удалена в конце прогона)`,
    '- Firestore не использовался; живой сервер сборки не тронут.',
    '',
    `## Итог: ${passed} из ${results.length} проверок пройдено, ошибок — ${failed.length}`,
    '',
    '| Группа | Проверка | Итог | Мс | Подробности |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of results) {
    const verdict = r.ok ? 'OK' : 'ОШИБКА';
    const detail = String(r.detail).replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(`| ${r.group} | ${r.name} | ${verdict} | ${r.ms} | ${detail} |`);
  }
  if (failed.length) {
    lines.push('', '## Не пройдено', '');
    for (const r of failed) lines.push(`- **${r.group} — ${r.name}**: ${r.detail}`);
  }
  if (serverLog.trim()) {
    lines.push('', '## Журнал сервера', '', '```', serverLog.trim().slice(-4000), '```');
  }
  lines.push('');
  return lines.join('\n');
}

// ------------------------------------------------------------------ окружение

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Временный ключ; сам ключ печатается один раз — забираем из вывода cli.mjs. */
function addKey(dataDir, name, role) {
  const out = spawnSync(process.execPath, [path.join(packServerRoot, 'cli.mjs'), 'key', 'add', name, '--role', role], {
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(`ключ ${role}: ${out.stderr || out.stdout}`);
  const key = /tfc_[A-Za-z0-9_-]+/.exec(out.stdout)?.[0];
  if (!key) throw new Error(`ключ ${role}: не найден в выводе cli.mjs`);
  return key;
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-media-smoke-')));
const dataDir = path.join(temp, 'data');
let child;
let serverLog = '';
let base = '';

async function startServer() {
  const port = await freePort();
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    HOST: '127.0.0.1',
    PORT: String(port),
    MIN_FREE_BYTES: '0',
    MEDIA_FILE_MAX_BYTES: String(MAX_FILE),
    MEDIA_MAX_BYTES: String(MAX_TOTAL),
    DEV_FILE_MAX_BYTES: String(MAX_FILE),
    DEV_FILES_MAX_BYTES: String(MAX_TOTAL),
    REPORTS_MAX_BYTES: String(MAX_TOTAL),
    AUTO_BUILD: 'off',
    AUTO_PUBLISH: 'dry-run',
    APP_CHECK_PROJECT_NUMBER: '',
  };
  // Firestore из окружения не достаём: проверка живёт без него.
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  child = spawn(process.execPath, [path.join(packServerRoot, 'server.mjs')], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (d) => {
    serverLog += d;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (serverLog.includes('Сервер сборки:')) break;
    if (child.exitCode !== null) throw new Error(`сервер сборки не запустился:\n${serverLog}`);
    await sleep(100);
  }
  if (!serverLog.includes('Сервер сборки:')) throw new Error(`сервер сборки не ответил:\n${serverLog}`);
  base = `http://127.0.0.1:${port}`;
  // Безопасность: проверка идёт только по локальному адресу.
  assert.ok(base.startsWith('http://127.0.0.1:'), 'проверка допустима только на локальном сервере');
}

function stopServer() {
  if (!child || child.exitCode !== null) return Promise.resolve();
  const done = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  return Promise.race([done, sleep(5000).then(() => child.kill('SIGKILL'))]);
}

// ------------------------------------------------------------------ HTTP

async function api(method, pathname, { key, headers = {}, body, raw } = {}) {
  const h = { ...headers };
  if (key) h.Authorization = `Bearer ${key}`;
  const res = await fetch(base + pathname, { method, headers: h, body });
  const bytes = raw ? Buffer.from(await res.arrayBuffer()) : null;
  const text = raw ? null : await res.text();
  let json = null;
  if (!raw && text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, text, json, bytes };
}

/** Загрузка файла в медиа (/files) или во вложения задачи (/dev/tasks/:id/files). */
async function upload(to, { key, name, bytes, meta, digest, type = 'application/octet-stream', by } = {}) {
  const h = {
    'Content-Type': type,
    'X-File-Name': encodeURIComponent(name),
    'X-File-Sha256': digest ?? sha(bytes),
  };
  if (meta) h['X-File-Meta'] = encodeURIComponent(JSON.stringify(meta));
  if (by) h['X-File-By'] = encodeURIComponent(by);
  return api('POST', to, { key, headers: h, body: bytes });
}

const author = { author: 'Smoke', taskId: null };

/** Подписка на список файлов (SSE). */
function openEvents(key) {
  const ctrl = new AbortController();
  const events = [];
  const ready = (async () => {
    const res = await fetch(`${base}/files/events`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`SSE: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) events.push({ event, data: JSON.parse(data) });
      }
    }
  })();
  ready.catch(() => {});
  return {
    events,
    stop: () => ctrl.abort(),
    async wait(event, match = () => true, timeout = 8000) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const found = events.find((e) => e.event === event && match(e.data));
        if (found) return found.data;
        if (Date.now() > deadline) throw new Error(`не дождался события ${event}`);
        await sleep(50);
      }
    },
  };
}

// ------------------------------------------------------------------ общий контракт

/** Транспорт-заглушка: считает чтения и отдаёт заданные блобы. */
function stub(files, { cacheBytes, read } = {}) {
  const state = { reads: new Map() };
  const transport = {
    kind: 'server',
    maxFileSize: 1024 * 1024,
    cacheBytes,
    async get(id) {
      return files.get(id)?.record ?? null;
    },
    async upload() {
      throw new Error('загрузка в этом тесте не используется');
    },
    async remove() {},
    async read(record) {
      state.reads.set(record.id, (state.reads.get(record.id) ?? 0) + 1);
      return read ? await read(record) : files.get(record.id).blob;
    },
  };
  return { transport, state };
}

const record = (id, name, bytes, extra = {}) => ({
  id,
  name,
  size: bytes.length,
  type: 'application/octet-stream',
  createdAt: Date.now(),
  sha256: sha(bytes),
  ...extra,
});

// ------------------------------------------------------------------ прогон

const startedAt = new Date().toISOString();
const commit = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], {
  encoding: 'utf8',
}).stdout.trim();
let keys;
try {
  // Проверяем именно тот выпуск ядра, что установлен в этой копии репозитория.
  const coreUrl = import.meta.resolve('@tfc/core/fileAccess');
  const expected = pathToFileURL(fromConsumer.resolve('@tfc/core/fileAccess')).href;
  assert.equal(coreUrl, expected, `ядро загружено не из этой копии: ${coreUrl}`);
  await startServer();
  keys = {
    admin: addKey(dataDir, 'smoke admin', 'admin'),
    player: addKey(dataDir, 'smoke player', 'player'),
    worker: addKey(dataDir, 'smoke worker', 'worker'),
  };

  // --- доступ
  await step('Доступ', 'Без ключа — 401', async () => {
    const r = await api('GET', '/files');
    assert.equal(r.status, 401);
    return r.json?.error ?? '';
  });
  await step('Доступ', 'Неверный ключ — 401', async () => {
    const r = await api('GET', '/files', {
      key: 'tfc_00000000000000000000000000000000',
    });
    assert.equal(r.status, 401);
    return r.json?.error ?? '';
  });
  await step('Доступ', 'Ключ игрока читает список — 200', async () => {
    const r = await api('GET', '/files', { key: keys.player });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json), 'список файлов — массив');
    return `${r.json.length} файлов`;
  });
  await step('Доступ', 'Ключ исполнителя читает — 200', async () => {
    const r = await api('GET', '/files', { key: keys.worker });
    assert.equal(r.status, 200);
    return 'чтение разрешено';
  });
  await step('Доступ', 'Ключ исполнителя не пишет — 403', async () => {
    const r = await upload('/files', {
      key: keys.worker,
      name: 'worker.txt',
      bytes: Buffer.from('worker'),
    });
    assert.equal(r.status, 403);
    return r.json?.error ?? '';
  });
  await step('Доступ', 'Поддельный вход сайта — 401', async () => {
    const r = await api('GET', '/files', { key: 'a.b.c' });
    assert.equal(r.status, 401);
    return r.json?.error ?? '';
  });

  // --- CORS
  await step('CORS', 'Свой origin — заголовки есть', async () => {
    const r = await api('OPTIONS', '/files', {
      headers: { Origin: 'http://localhost:5176' },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'http://localhost:5176');
    assert.match(r.headers.get('access-control-allow-headers') ?? '', /X-File-Sha256/);
    return '204 + Access-Control-Allow-Origin';
  });
  await step('CORS', 'Чужой origin — заголовков нет', async () => {
    const r = await api('OPTIONS', '/files', {
      headers: { Origin: 'https://example.invalid' },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    return '204 без Access-Control-Allow-Origin';
  });

  // --- CRUD
  const text = Buffer.from('Медиа smoke: проверка файла\n');
  let media;
  await step('Медиа', 'Загрузка файла — 201', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: 'проверка.txt',
      bytes: text,
      meta: author,
    });
    assert.equal(r.status, 201);
    const body = r.json;
    assert.equal(body.name, 'проверка.txt');
    assert.equal(body.size, text.length);
    assert.equal(body.sha256, sha(text));
    media = body;
    return `id ${body.id}, ${body.size} Б`;
  });
  await step('Медиа', 'Запись в списке', async () => {
    const r = await api('GET', '/files', { key: keys.player });
    assert.ok(
      r.json.some((f) => f.id === media.id),
      'файла нет в списке',
    );
    return 'файл в списке';
  });
  await step('Медиа', 'Метаданные по адресу', async () => {
    const r = await api('GET', `/files/${media.id}`, { key: keys.player });
    assert.equal(r.status, 200);
    assert.equal(r.json.sha256, media.sha256);
    return `sha256 ${r.json.sha256.slice(0, 12)}…`;
  });
  await step('Медиа', 'Содержимое и ETag', async () => {
    const r = await api('GET', `/files/${media.id}/content`, {
      key: keys.player,
      raw: true,
    });
    assert.equal(r.status, 200);
    assert.equal(r.bytes.toString('utf8'), text.toString('utf8'));
    assert.equal(r.headers.get('etag'), `"${media.sha256}"`);
    assert.match(r.headers.get('content-disposition') ?? '', /attachment/);
    return `${r.bytes.length} Б, ETag совпал`;
  });
  await step('Медиа', 'HEAD без тела', async () => {
    const r = await api('HEAD', `/files/${media.id}/content`, {
      key: keys.player,
      raw: true,
    });
    assert.equal(r.status, 200);
    assert.equal(r.bytes.length, 0);
    assert.equal(r.headers.get('content-length'), String(text.length));
    return 'Content-Length без тела';
  });
  await step('Медиа', 'Удаление — 200 и 404', async () => {
    const del = await api('DELETE', `/files/${media.id}`, { key: keys.player });
    assert.equal(del.status, 200);
    assert.equal(del.json.ok, true);
    const after = await api('GET', `/files/${media.id}`, { key: keys.player });
    assert.equal(after.status, 404);
    return 'удалён, адрес не отвечает';
  });

  // --- SSE
  await step('SSE', 'Снимок, загрузка и удаление', async () => {
    const stream = openEvents(keys.player);
    try {
      const snapshot = await stream.wait('snapshot');
      assert.ok(Array.isArray(snapshot), 'снимок — массив');
      const bytes = Buffer.from('sse file');
      const up = await upload('/files', {
        key: keys.player,
        name: 'sse.txt',
        bytes,
        meta: author,
      });
      assert.equal(up.status, 201);
      const id = up.json.id;
      const put = await stream.wait('put', (d) => d.id === id);
      assert.equal(put.id, id);
      const del = await api('DELETE', `/files/${id}`, { key: keys.player });
      assert.equal(del.status, 200);
      const removed = await stream.wait('delete', (d) => d.id === id);
      assert.equal(removed.id, id);
      return 'snapshot → put → delete';
    } finally {
      stream.stop();
    }
  });

  // --- SHA256
  await step('SHA256', 'Нет заголовка — 400', async () => {
    const r = await api('POST', '/files', {
      key: keys.player,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': 'no-sha.txt',
      },
      body: text,
      raw: true,
    });
    assert.equal(r.status, 400);
    return r.json?.error ?? '';
  });
  await step('SHA256', 'Верхний регистр — 400', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: 'upper.txt',
      bytes: text,
      meta: author,
      digest: sha(text).toUpperCase(),
    });
    assert.equal(r.status, 400);
    return r.json?.error ?? '';
  });
  await step('SHA256', 'Неверная сумма — 409', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: 'wrong.txt',
      bytes: text,
      meta: author,
      digest: '0'.repeat(64),
    });
    assert.equal(r.status, 409);
    return r.json?.error ?? '';
  });

  // --- ошибки
  await step('Ошибки', 'Слишком длинное имя — 400', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: `${'я'.repeat(210)}.txt`,
      bytes: text,
      meta: author,
    });
    assert.equal(r.status, 400);
    return r.json?.error ?? '';
  });
  await step('Ошибки', 'Недопустимый тип — 415', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: 'program.exe',
      bytes: text,
      meta: author,
    });
    assert.equal(r.status, 415);
    return r.json?.error ?? '';
  });
  await step('Ошибки', 'Без автора — 400', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: 'no-author.txt',
      bytes: text,
      meta: { taskId: null },
    });
    assert.equal(r.status, 400);
    return r.json?.error ?? '';
  });
  await step('Ошибки', 'Зарезервированное поле — 400', async () => {
    const r = await upload('/files', {
      key: keys.player,
      name: 'meta.txt',
      bytes: text,
      meta: { ...author, id: 'свой' },
    });
    assert.equal(r.status, 400);
    return r.json?.error ?? '';
  });
  await step('Ошибки', 'Неизвестный файл — 404', async () => {
    const r = await api('GET', '/files/нет-такого', { key: keys.player });
    assert.equal(r.status, 404);
    return r.json?.error ?? '';
  });
  await step('Ошибки', 'Неизвестный адрес — 404', async () => {
    const r = await api('GET', '/files/a/b/c', { key: keys.player });
    assert.equal(r.status, 404);
    return r.json?.error ?? '';
  });

  // --- dev-вложения
  let taskId;
  let attachment;
  await step('Dev-вложения', 'Задача создаётся', async () => {
    const r = await api('POST', '/dev/tasks', {
      key: keys.player,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Smoke: медиа',
        body: 'временная задача проверки',
        kind: 'idea',
        area: 'mcp',
      }),
    });
    assert.equal(r.status, 201);
    taskId = r.json.task.id;
    return `задача #${taskId}`;
  });
  await step('Dev-вложения', 'Вложение загружается — 201', async () => {
    const r = await upload(`/dev/tasks/${taskId}/files`, {
      key: keys.player,
      name: 'протокол.md',
      bytes: text,
      type: 'text/markdown',
      by: 'Smoke',
    });
    assert.equal(r.status, 201);
    const body = r.json;
    assert.equal(body.existed, false);
    attachment = body.file;
    return `id ${body.file.id}, ${body.file.size} Б`;
  });
  await step('Dev-вложения', 'Список вложений задачи', async () => {
    const r = await api('GET', `/dev/tasks/${taskId}/files`, {
      key: keys.player,
    });
    assert.equal(r.status, 200);
    assert.ok(
      r.json.files.some((f) => f.id === attachment.id),
      'вложения нет в списке',
    );
    return `${r.json.files.length} вложений`;
  });
  await step('Dev-вложения', 'Старый адрес /dev/files/:id/content', async () => {
    const r = await api('GET', `/dev/files/${attachment.id}/content`, {
      key: keys.player,
      raw: true,
    });
    assert.equal(r.status, 200);
    assert.equal(r.bytes.toString('utf8'), text.toString('utf8'));
    return 'содержимое совпало';
  });
  await step('Dev-вложения', 'Повтор без дубликата — 200', async () => {
    const r = await upload(`/dev/tasks/${taskId}/files`, {
      key: keys.player,
      name: 'протокол.md',
      bytes: text,
      type: 'text/markdown',
      by: 'Smoke',
    });
    assert.equal(r.status, 200);
    const body = r.json;
    assert.equal(body.existed, true);
    assert.equal(body.file.id, attachment.id);
    return 'тот же id';
  });
  await step('Dev-вложения', 'Неверная сумма — 409', async () => {
    const r = await upload(`/dev/tasks/${taskId}/files`, {
      key: keys.player,
      name: 'плохой.md',
      bytes: text,
      type: 'text/markdown',
      by: 'Smoke',
      digest: '1'.repeat(64),
    });
    assert.equal(r.status, 409);
    return r.json?.error ?? '';
  });
  await step('Dev-вложения', 'Удаление вложения', async () => {
    const r = await api('DELETE', `/dev/files/${attachment.id}`, {
      key: keys.player,
    });
    assert.equal(r.status, 200);
    const after = await api('GET', `/dev/files/${attachment.id}`, {
      key: keys.player,
    });
    assert.equal(after.status, 404);
    return 'удалено';
  });

  // --- исходники схем и отчёты
  await step('Схемы', 'Исходник из медиа читается как файл схемы', async () => {
    const bytes = Buffer.from('nbt fixture');
    const r = await upload('/files', {
      key: keys.player,
      name: 'схема.nbt',
      bytes,
      meta: author,
    });
    assert.equal(r.status, 201);
    const id = r.json.id;
    const got = await api('GET', `/site/files/${id}`, {
      key: keys.player,
      raw: true,
    });
    assert.equal(got.status, 200);
    assert.equal(got.bytes.toString('utf8'), bytes.toString('utf8'));
    await api('DELETE', `/files/${id}`, { key: keys.player });
    return 'байты совпали';
  });
  await step('Отчёты', 'Отчёт загружается и читается', async () => {
    const bytes = Buffer.from('отчёт smoke\n');
    const meta = encodeURIComponent(
      JSON.stringify({
        name: 'smoke.log',
        kind: 'log',
        type: 'game-log',
        label: 'Smoke',
        note: '',
        files: [],
      }),
    );
    const up = await api('POST', '/site/reports', {
      key: keys.player,
      headers: { 'Content-Type': 'text/plain', 'X-Report': meta },
      body: bytes,
    });
    assert.equal(up.status, 201);
    const id = up.json.id;
    const list = await api('GET', '/reports', { key: keys.player });
    assert.equal(list.status, 200);
    assert.ok(
      list.json.reports.some((r) => r.id === id),
      'отчёта нет в списке',
    );
    const content = await api('GET', `/reports/${id}/content`, {
      key: keys.player,
      raw: true,
    });
    assert.equal(content.bytes.toString('utf8'), bytes.toString('utf8'));
    const del = await api('DELETE', `/reports/${id}`, { key: keys.player });
    assert.equal(del.status, 200);
    return 'загружен, прочитан, удалён';
  });

  // --- общий контракт (кеш и целостность)
  await step('Контракт', 'Кеш: повторное чтение', async () => {
    const bytes = Buffer.from('кеш');
    const files = new Map([['a', { record: record('a', 'a.txt', bytes), blob: new Blob([bytes]) }]]);
    const { transport, state } = stub(files);
    const access = createFileAccess(transport);
    assert.equal(await (await access.read('a')).text(), 'кеш');
    assert.equal(await (await access.read('a')).text(), 'кеш');
    assert.equal(state.reads.get('a'), 1, 'второе чтение должно быть из кеша');
    return 'транспорт прочитан один раз';
  });
  await step('Контракт', 'Кеш: сверка размера', async () => {
    const bytes = Buffer.from('размер');
    const rec = record('b', 'b.txt', bytes, { size: bytes.length + 5 });
    const files = new Map([['b', { record: rec, blob: new Blob([bytes]) }]]);
    const { transport } = stub(files);
    const access = createFileAccess(transport);
    await assert.rejects(access.read('b'), /повреждён/);
    return 'размер не совпал — отказ';
  });
  await step('Контракт', 'Кеш: сверка SHA256', async () => {
    const bytes = Buffer.from('сумма');
    const rec = record('c', 'c.txt', bytes, { sha256: '0'.repeat(64) });
    const files = new Map([['c', { record: rec, blob: new Blob([bytes]) }]]);
    const { transport } = stub(files);
    const access = createFileAccess(transport);
    await assert.rejects(access.read('c'), /контрольная сумма/);
    return 'сумма не совпала — отказ';
  });
  await step('Контракт', 'Кеш: повтор после ошибки', async () => {
    const bytes = Buffer.from('ещё раз');
    const files = new Map([['d', { record: record('d', 'd.txt', bytes), blob: new Blob([bytes]) }]]);
    let attempts = 0;
    const { transport } = stub(files, {
      read: async (rec) => {
        attempts++;
        if (attempts === 1) throw new Error('сеть оборвалась');
        return files.get(rec.id).blob;
      },
    });
    const access = createFileAccess(transport);
    await assert.rejects(access.read('d'), /сеть оборвалась/);
    assert.equal(await (await access.read('d')).text(), 'ещё раз');
    assert.equal(attempts, 2, 'после ошибки чтение должно повториться');
    return 'повтор прошёл';
  });
  await step('Контракт', 'Кеш: медленная загрузка не вытесняется', async () => {
    const slow = Buffer.alloc(100, 1);
    const big = Buffer.alloc(160, 2);
    const small = Buffer.alloc(50, 3);
    const files = new Map([
      ['slow', { record: record('slow', 'slow.txt', slow), blob: new Blob([slow]) }],
      ['big', { record: record('big', 'big.txt', big), blob: new Blob([big]) }],
      [
        'small',
        {
          record: record('small', 'small.txt', small),
          blob: new Blob([small]),
        },
      ],
    ]);
    let open;
    const gate = new Promise((r) => {
      open = r;
    });
    const { transport, state } = stub(files, {
      cacheBytes: 200,
      read: async (rec) => {
        if (rec.id === 'slow') await gate;
        return files.get(rec.id).blob;
      },
    });
    const access = createFileAccess(transport);
    const slowRead = access.read('slow');
    await access.read('big');
    await access.read('small');
    open();
    await slowRead;
    await access.read('slow');
    assert.equal(state.reads.get('slow'), 1, 'медленное чтение должно остаться в кеше');
    return 'файл не перечитан';
  });
  await step('Контракт', 'Кеш: вытеснение по лимиту', async () => {
    const first = Buffer.alloc(60, 1);
    const second = Buffer.alloc(60, 2);
    const files = new Map([
      ['x', { record: record('x', 'x.txt', first), blob: new Blob([first]) }],
      ['y', { record: record('y', 'y.txt', second), blob: new Blob([second]) }],
    ]);
    const { transport, state } = stub(files, { cacheBytes: 100 });
    const access = createFileAccess(transport);
    await access.read('x');
    await access.read('y');
    await access.read('x');
    assert.equal(state.reads.get('x'), 2, 'вытесненный файл читается заново');
    return 'старый файл вытеснен';
  });
  await step('Контракт', 'Освобождение снимает кеш', async () => {
    const bytes = Buffer.from('освободить');
    const files = new Map([['r', { record: record('r', 'r.txt', bytes), blob: new Blob([bytes]) }]]);
    const { transport, state } = stub(files);
    const access = createFileAccess(transport);
    await access.read('r');
    access.release('r');
    await access.read('r');
    assert.equal(state.reads.get('r'), 2, 'после освобождения файл читается заново');
    return 'кеш сброшен';
  });
  await step('Контракт', 'Object URL переиспользуется', async () => {
    const bytes = Buffer.from('картинка');
    const files = new Map([['u', { record: record('u', 'u.png', bytes), blob: new Blob([bytes]) }]]);
    const { transport, state } = stub(files);
    const access = createFileAccess(transport);
    const first = await access.objectUrl('u');
    const second = await access.objectUrl('u');
    assert.equal(first, second, 'ссылка одна и та же');
    assert.equal(state.reads.get('u'), 1, 'содержимое прочитано один раз');
    URL.revokeObjectURL(first);
    return 'ссылка переиспользована';
  });
  await step('Контракт', 'Скачивание отдаёт содержимое и имя', async () => {
    const bytes = Buffer.from('скачать');
    const files = new Map([['s', { record: record('s', 'отчёт.txt', bytes), blob: new Blob([bytes]) }]]);
    let saved = null;
    const { transport } = stub(files);
    transport.save = async (blob, name) => {
      saved = { text: await blob.text(), name };
    };
    const access = createFileAccess(transport);
    await access.download('s');
    assert.equal(saved?.text, 'скачать');
    assert.equal(saved?.name, 'отчёт.txt');
    return 'файл и имя переданы';
  });
  await step('Контракт', 'Чтение через изолированный сервер', async () => {
    const bytes = Buffer.from('из сервера');
    const up = await upload('/files', {
      key: keys.player,
      name: 'contract.txt',
      bytes,
      meta: author,
    });
    assert.equal(up.status, 201);
    const rec = up.json;
    const access = createFileAccess({
      kind: 'server',
      maxFileSize: MAX_FILE,
      async get(id) {
        const r = await api('GET', `/files/${id}`, { key: keys.player });
        return r.status === 404 ? null : r.json;
      },
      async upload() {
        throw new Error('загрузка не используется');
      },
      async remove() {},
      async read(r) {
        const got = await api('GET', `/files/${r.id}/content`, {
          key: keys.player,
          raw: true,
        });
        return new Blob([got.bytes]);
      },
    });
    const blob = await access.read(rec);
    assert.equal(await blob.text(), 'из сервера');
    await api('DELETE', `/files/${rec.id}`, { key: keys.player });
    return 'файл прочитан и сверен';
  });

  // --- лимиты и квота (последними: квота общая для всех файлов)
  await step('Лимиты', 'Файл больше лимита — 413', async () => {
    const big = Buffer.alloc(MAX_FILE + 1, 7);
    const r = await upload('/files', {
      key: keys.player,
      name: 'big.txt',
      bytes: big,
      meta: author,
    });
    assert.equal(r.status, 413);
    return r.json?.error ?? '';
  });
  await step('Лимиты', 'Хранилище заполнено — 507', async () => {
    const list = await api('GET', '/files', { key: keys.player });
    for (const f of list.json) await api('DELETE', `/files/${f.id}`, { key: keys.player });
    const chunk = Buffer.alloc(MAX_FILE, 9);
    let filled = 0;
    for (let i = 0; i < MAX_TOTAL / MAX_FILE; i++) {
      const r = await upload('/files', {
        key: keys.player,
        name: `quota-${i}.txt`,
        bytes: chunk,
        meta: author,
      });
      assert.equal(r.status, 201, `файл ${i} принят`);
      filled++;
    }
    const over = await upload('/files', {
      key: keys.player,
      name: 'quota-over.txt',
      bytes: chunk,
      meta: author,
    });
    assert.equal(over.status, 507);
    return `${filled} файлов по ${MAX_FILE} Б, дальше ${over.json?.error ?? ''}`;
  });
  await step('Лимиты', 'Параллельные загрузки: квота одна', async () => {
    const list = await api('GET', '/files', { key: keys.player });
    for (const f of list.json) await api('DELETE', `/files/${f.id}`, { key: keys.player });
    const chunk = Buffer.alloc(MAX_FILE, 4);
    const answers = await Promise.all(
      Array.from({ length: MAX_TOTAL / MAX_FILE + 1 }, (_, i) =>
        upload('/files', {
          key: keys.player,
          name: `race-${i}.txt`,
          bytes: chunk,
          meta: author,
        }),
      ),
    );
    const ok = answers.filter((r) => r.status === 201);
    const full = answers.filter((r) => r.status === 507);
    assert.equal(ok.length, MAX_TOTAL / MAX_FILE, 'в квоту влезло неверное число файлов');
    assert.equal(full.length, 1, 'лишняя загрузка должна получить 507');
    return `${ok.length} принято, ${full.length} отказано (507)`;
  });
} catch (e) {
  results.push({
    group: 'Окружение',
    name: 'Изолированный сервер сборки',
    ok: false,
    ms: 0,
    detail: e?.message ?? String(e),
  });
} finally {
  await stopServer();
  if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true });
}

await step('Уборка', 'Временные данные удалены', async () => {
  if (keepTemp) return `оставлены по --keep: ${temp}`;
  assert.equal(fs.existsSync(temp), false, 'временная папка не удалена');
  return 'временная папка удалена';
});

const text_ = protocol({ startedAt, commit, base, temp, serverLog });
const failed = results.filter((r) => !r.ok).length;
const passed = results.filter((r) => r.ok).length;

const protocolFile =
  flag('--protocol') ?? path.join(os.homedir(), '.cache', 'tfc-plans', 'media-smoke', `protocol-${stamp}.md`);
fs.mkdirSync(path.dirname(protocolFile), { recursive: true });
fs.writeFileSync(protocolFile, text_);

if (asJson) {
  console.log(JSON.stringify({ startedAt, commit, base, protocol: protocolFile, results }, null, 2));
} else {
  console.log(text_);
  console.log(`Протокол: ${protocolFile}`);
  console.log(
    failed ? `Медиа smoke: ${passed} из ${results.length} проверок пройдено, ошибок — ${failed}` : 'Медиа smoke: OK',
  );
}
process.exit(failed ? 1 : 0);
