#!/usr/bin/env node
/**
 * Публикация отчётов стенда на сервер сборки (dev #454): каталог worker → zip → «Разработка» → «Отчёты стенда».
 *
 *   npm run stand:reports -- [--target <file>] [--job <stand-id>] [--limit N] [--dry-run] [--out <каталог>]
 *
 * Отчёты формирует сам worker (SDK 0.8.0): каталог `<root>/reports/<id>/` и индекс SQLite, публичный API
 * `GET /reports` и `GET /reports/<id>`. Файлы забираются по сокету (локальный worker) или по SSH через rsync
 * (удалённый worker). На сервер сборки отчёт уходит одним zip с kind=stand: решение модели, итог приёмки и
 * состав файлов. Повторная публикация того же отчёта не создаёт дубль: id детерминированный.
 *
 * Адрес worker — TFC_STAND_TARGET или ~/.config/tfc/minecraft-stand-target.json; сервер сборки — TFC_PACK_URL
 * и TFC_PACK_TOKEN (см. scripts/pack-fetch.mjs).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { requestTarget, rsyncArgs } from '@tfc/minecraft-stand/transport';
import { workerRequestBytes } from '@tfc/minecraft-stand/queue-client';
import { packServer } from './pack-fetch.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const dryRun = argv.includes('--dry-run');
const limit = Math.min(Math.max(Number(flag('--limit', '0')) || 0, 0), 1000);
const job = flag('--job');
const outDir = flag('--out');

/** Версия worker с модулем отчётов */
const MIN_VERSION = '0.8.0';

const compare = (a, b) => {
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
};

async function target(fileOverride) {
  if (!fileOverride && process.env.TFC_STAND_PROFILE)
    return JSON.parse(await fsp.readFile(process.env.TFC_STAND_PROFILE, 'utf8')).target;
  const file =
    fileOverride ?? process.env.TFC_STAND_TARGET ?? path.join(os.homedir(), '.config/tfc/minecraft-stand-target.json');
  if (!(await fsp.stat(file).catch(() => null)))
    throw new Error(
      'Самостоятельный worker не настроен: задайте TFC_STAND_TARGET или ~/.config/tfc/minecraft-stand-target.json',
    );
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

/** id отчёта на сервере сборки: детерминированный, 20 символов — повтор не создаёт дубль */
const packId = (id) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const hash = createHash('sha256').update(id).digest();
  let out = '';
  for (let i = 0; i < 20; i++) out += chars[hash[i % hash.length] % chars.length];
  return out;
};

async function packJson(pathname, options = {}) {
  const srv = packServer();
  if (!srv) throw new Error('Нужен ключ сервера сборки: tfc login или TFC_PACK_URL/TFC_PACK_TOKEN');
  const res = await fetch(`${srv.url}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${srv.token}`, ...(options.headers ?? {}) },
    signal: AbortSignal.timeout(120_000),
  });
  const body = res.status === 404 ? null : await res.json().catch(() => null);
  if (!res.ok && res.status !== 404) throw new Error(`Сервер сборки: ${body?.error ?? `${res.status}`}`);
  return body;
}

/** Файлы отчёта: локальный worker — по сокету, удалённый — rsyncом */
async function reportFiles(connection, health, report) {
  const names = ['report.json', ...report.files.map((f) => f.name)];
  if (connection.kind === 'local') {
    const files = {};
    for (const name of names) {
      const bytes = await workerRequestBytes(connection.socket, {
        path: `/reports/${encodeURIComponent(report.id)}/content?file=${encodeURIComponent(name)}`,
      });
      if (bytes?.length) files[name] = new Uint8Array(bytes);
    }
    return files;
  }
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stand-report-'));
  try {
    const remote = path.join(health.root, 'reports', report.id);
    await rsync(rsyncArgs(connection, [`remote:${remote}/`, `${temp}/`]));
    const files = {};
    const walk = async (dir, prefix = '') => {
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
        else if (entry.isFile()) files[rel] = new Uint8Array(await fsp.readFile(path.join(dir, entry.name)));
      }
    };
    await walk(temp);
    return files;
  } finally {
    await fsp.rm(temp, { recursive: true, force: true });
  }
}

function rsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('rsync', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    let err = '';
    child.stderr.on('data', (chunk) => (err += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`rsync: ${err.trim() || `код ${code}`}`))));
  });
}

export async function publishStandReports({
  connection = null,
  job = null,
  limit = 0,
  dryRun = false,
  outDir = null,
} = {}) {
  connection ??= await target(flag('--target'));
  // Мост отправителя отдаёт только свои задания и их файлы: каталог отчётов worker ему не виден.
  if (connection.kind === 'bridge')
    throw new Error(
      'Мост отправителя не отдаёт отчёты worker: публикуйте отчёт на стороне владельца очереди (TFC_STAND_TARGET на home-server) или через frontend очереди.',
    );
  const health = await requestTarget(connection, { path: '/health' });
  if (!health.ready) throw new Error('Worker не готов');
  if (compare(health.identity?.version ?? '0', MIN_VERSION) < 0)
    throw new Error(`Worker версии ${health.identity?.version}: отчёты появились в ${MIN_VERSION}`);
  const list = await requestTarget(connection, { path: `/reports?limit=${limit}` });
  let reports = list.reports ?? [];
  if (job) reports = [(await requestTarget(connection, { path: `/reports/${encodeURIComponent(job)}` })).report];
  if (!reports.length) return { опубликовано: 0, пропущено: 0, отчёты: [] };
  const result = { опубликовано: 0, пропущено: 0, отчёты: [], ошибки: [] };
  const existing = new Set(dryRun ? [] : (await packJson('/reports?kind=stand')).reports.map((r) => r.id));
  for (const report of reports) {
    try {
      const id = packId(report.id);
      if (existing.has(id)) {
        result.пропущено++;
        continue;
      }
      const files = await reportFiles(connection, health, report);
      const full = JSON.parse(Buffer.from(files['report.json'] ?? []).toString());
      for (const entry of report.files) {
        const data = files[entry.name];
        if (!data || data.length !== entry.size || createHash('sha256').update(data).digest('hex') !== entry.sha256)
          throw new Error(`Повреждён файл отчёта ${report.id}: ${entry.name}`);
      }
      if (!Object.keys(files).length) {
        result.пропущено++;
        result.отчёты.push({ id: report.id, итог: 'нет файлов' });
        continue;
      }
      const bytes = Buffer.from(zipSync(files, { level: 6 }));
      if (bytes.length > 257 * 1024 ** 2) throw new Error(`Отчёт ${report.id} больше 257 МБ`);
      const meta = {
        id,
        name: `${report.id}.zip`,
        createdAt: report.createdAt,
        author: report.author,
        kind: 'stand',
        type: 'stand-run',
        label: String(report.name ?? report.id).slice(0, 80),
        note: String(full.decision ?? '').slice(0, 500),
        files: Object.entries(files).map(([name, data]) => ({ name, size: data.length, mtime: report.createdAt })),
        meta: {
          decision: String(full.decision ?? ''),
          verdict: report.verdict ?? 'unknown',
          jobId: report.jobId ?? report.id,
          declaration: full.job?.ref?.sha256,
          steps: (full.steps ?? []).map((step) => ({ id: step.id, kind: step.kind })),
        },
      };
      if (outDir) {
        const destination = path.join(outDir, meta.name);
        await fsp.mkdir(outDir, { recursive: true });
        await fsp.writeFile(destination, bytes);
      }
      if (dryRun) {
        result.пропущено++;
        result.отчёты.push({ id: report.id, итог: ` dry-run: ${bytes.length} Б, id ${id}` });
        continue;
      }
      const answer = await packJson('/stand/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.concat([Buffer.from(JSON.stringify(meta) + '\n'), bytes]),
      });
      result.опубликовано++;
      result.отчёты.push({ id: report.id, итог: `на сервере ${answer?.id ?? id}, ${bytes.length} Б` });
    } catch (error) {
      result.ошибки.push({ id: report.id, ошибка: error.message });
    }
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  publishStandReports({ job, limit, dryRun, outDir })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (result.ошибки?.length) {
        console.error(JSON.stringify(result.ошибки));
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
