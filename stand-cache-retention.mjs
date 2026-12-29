/** Explicit retention of *verified archived* verbose logs. Never deletes worlds, receipts, JARs, screenshots or jobs. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cacheDirectory } from './cache-directory.mjs';

const ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const FINAL = new Set(['done', 'error', 'cancelled']);
const PAYLOAD = ['debug.log', 'latest.log', 'client.log', 'stand.log', 'logs/debug.log', 'logs/latest.log'];
const MARKER = '.stand-cache-retention.json';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const maybeStat = (file) => {
  try {
    return fs.lstatSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return null;
  }
};
const equalStat = (a, b) =>
  a &&
  b &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;

function hash(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd),
      h = createHash('sha256'),
      buffer = Buffer.allocUnsafe(1024 * 1024);
    if (!before.isFile()) throw new Error(`Не обычный файл ${file}`);
    let n;
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) h.update(buffer.subarray(0, n));
    if (!equalStat(before, fs.fstatSync(fd))) throw new Error(`Файл менялся при чтении: ${file}`);
    return { sha256: h.digest('hex'), stat: before };
  } finally {
    fs.closeSync(fd);
  }
}
function ordinary(root, rel) {
  const file = path.join(root, rel);
  const st = maybeStat(file);
  if (!st?.isFile() || fs.realpathSync(file) !== file) return null;
  return file;
}
function canonicalDir(dir) {
  const resolved = fs.realpathSync(dir);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`Не каталог: ${dir}`);
  return resolved;
}
function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
function pinIds(value) {
  return String(value ?? '').match(/\d{8}-\d{6}-[0-9a-f]{4}/g) ?? [];
}

/** All addon references are pinned conservatively, including failed attempts and frozen worlds. */
function pins(jobs, addonRoot) {
  if (!Array.isArray(jobs) || jobs.some((j) => !j || typeof j.id !== 'string' || typeof j.state !== 'string'))
    throw new Error('Нет подтверждённого полного списка заданий хоста; очистка запрещена');
  const result = new Set();
  for (const job of jobs) {
    if (!FINAL.has(job.state) || job.pinned || job.pin) result.add(job.id);
    for (const ref of [job.after, job.retryOf, job.worldJob, ...pinIds(JSON.stringify(job.args ?? []))])
      if (ref) result.add(ref);
  }
  if (fs.existsSync(addonRoot))
    for (const entry of fs.readdirSync(addonRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(addonRoot, entry.name, 'candidate.json');
      if (!ordinary(addonRoot, path.join(entry.name, 'candidate.json')))
        throw new Error(`Неизвестны зависимости заморозки ${entry.name}`);
      const candidate = read(file); // invalid evidence fails closed
      for (const ref of pinIds(JSON.stringify(candidate))) result.add(ref);
    }
  return result;
}
function marked(dir) {
  return ['.pin', '.pinned', 'pin.json', '.active', 'collect.lock', 'retry.lock'].some((name) =>
    maybeStat(path.join(dir, name)),
  );
}
function terminalReceipt(dir, id, listed) {
  const file = ordinary(dir, 'result.json');
  if (!file) return false;
  const r = read(file),
    passportFile = ordinary(dir, 'passport.json');
  const passport = passportFile ? read(passportFile) : null;
  // A pruned worker record can be retired only with a matching local terminal passport + verified archive below.
  // If the worker knows the ID, its state is authoritative (a stale local receipt must not override a live job).
  return Boolean(
    (!listed || FINAL.has(listed.state)) &&
    r.tfcJob === id &&
    typeof r.runId === 'string' &&
    passport?.runId === r.runId &&
    ['passed', 'failed', 'cancelled'].includes(r.verdict),
  );
}

/** Queue layout keeps the job's immutable receipt at jobs/<id>/ but the result may be
 * at jobs/<id>/standalone/legacy or jobs/<id>/logs. Never resolve a candidate outside
 * that job root, and never touch foreign/client directories.
 */
function payloadPaths(dir, job, layout) {
  if (layout === 'cache') return PAYLOAD;
  if (layout !== 'server') throw new Error('Неизвестный layout retention');
  if (typeof job?.result !== 'string' || !path.isAbsolute(job.result)) return [];
  const result = path.resolve(job.result);
  if (!isWithin(dir, result) || maybeStat(result)?.isDirectory() !== true || fs.realpathSync(result) !== result)
    return [];
  const relative = path.relative(dir, result);
  return PAYLOAD.map((file) => path.join(relative, file));
}

function archiveReceiptsMatch(dir, arch) {
  return ['result.json', 'passport.json'].every((name) => {
    const local = ordinary(dir, name),
      copy = ordinary(arch, name);
    return local && copy && hash(local).sha256 === hash(copy).sha256;
  });
}

/** Archive root is explicit and separate from the cache. It must contain exact job-id/path copies, already published.
 * Merely seeing an ordinary worker result or a claimed SHA is not proof of durable archival. */
export function planStandRetention({
  root,
  archive,
  jobs,
  addonRoot = cacheDirectory('stand'),
  days = 7,
  keep = 3,
  layout = 'cache',
  now = Date.now(),
}) {
  if (!Number.isInteger(days) || days < 1 || !Number.isInteger(keep) || keep < 1)
    throw new Error('days/keep должны быть положительными целыми');
  if (!['cache', 'server'].includes(layout)) throw new Error('Неизвестный layout retention');
  root = canonicalDir(root);
  archive = canonicalDir(archive);
  if (isWithin(root, archive) || isWithin(archive, root))
    throw new Error('Архив не должен находиться в кэше или содержать его');
  const protectedIds = pins(jobs, addonRoot),
    byId = new Map(jobs.map((j) => [j.id, j]));
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && ID.test(e.name))
    .map((e) => ({
      id: e.name,
      mtime: Math.max(
        fs.lstatSync(path.join(root, e.name)).mtimeMs,
        Date.parse(byId.get(e.name)?.endedAt ?? '') || 0,
      ),
    }))
    .sort((a, b) => b.id.localeCompare(a.id));
  for (const d of dirs.slice(0, keep)) protectedIds.add(d.id);
  const cutoff = now - days * 86400_000,
    entries = [],
    skipped = {};
  for (const { id, mtime } of dirs) {
    const dir = path.join(root, id),
      arch = path.join(archive, id);
    const skip = (reason) => {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    };
    if (protectedIds.has(id) || marked(dir)) {
      skip('pinned/dependency/active/recent');
      continue;
    }
    if (mtime >= cutoff) {
      skip('young');
      continue;
    }
    if ((layout === 'server' && !byId.has(id)) || !terminalReceipt(dir, id, byId.get(id))) {
      skip('unverified-terminal');
      continue;
    }
    // Archive receipt itself must match, before any individual file qualifies.
    if (!archiveReceiptsMatch(dir, arch)) {
      skip('unverified-archive');
      continue;
    }
    for (const rel of payloadPaths(dir, byId.get(id), layout)) {
      const file = ordinary(dir, rel),
        copy = ordinary(arch, rel);
      if (!file || !copy) continue;
      const a = hash(file),
        b = hash(copy);
      if (
        a.stat.mtimeMs >= cutoff ||
        a.stat.ctimeMs >= cutoff ||
        a.stat.nlink !== 1 ||
        a.stat.size !== b.stat.size ||
        a.sha256 !== b.sha256 ||
        (a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino)
      )
        continue;
      entries.push({
        id,
        path: rel,
        sha256: a.sha256,
        size: a.stat.size,
        blocks: a.stat.blocks * 512,
        archived: copy,
      });
    }
  }
  return {
    root,
    archive,
    days,
    keep,
    layout,
    entries,
    skipped,
    bytes: entries.reduce((n, e) => n + e.blocks, 0),
    dryRun: true,
  };
}

/** Apply only the current checked plan. Caller supplies a freshly read live queue; always recheck on disk. */
export async function applyStandRetention(options) {
  const plan = planStandRetention(options);
  const byJob = new Map();
  for (const e of plan.entries) {
    if (!byJob.has(e.id)) byJob.set(e.id, []);
    byJob.get(e.id).push(e);
  }
  const removed = [];
  for (const [id, entries] of byJob) {
    const dir = path.join(plan.root, id),
      arch = path.join(plan.archive, id),
      marker = path.join(dir, MARKER);
    const fresh = options.refreshJobs ? await options.refreshJobs() : options.jobs;
    const listed = fresh.find((j) => j.id === id);
    if (plan.layout === 'server' && !listed) continue;
    const allowed = new Set(payloadPaths(dir, listed, plan.layout));
    if (
      marked(dir) ||
      pins(fresh, options.addonRoot ?? cacheDirectory('stand')).has(id) ||
      !terminalReceipt(
        dir,
        id,
        listed,
      ) ||
      !archiveReceiptsMatch(dir, arch)
    )
      continue;
    // Write restoration receipt before unlinking, including prior verified entries. Keep all compact files.
    if (maybeStat(marker) && !ordinary(dir, MARKER)) throw new Error(`Квитанция архивирования заменена для ${id}`);
    const prior = maybeStat(marker) ? read(marker) : { version: 1, archive: plan.archive, files: [] };
    if (prior.archive !== plan.archive || prior.version !== 1 || !Array.isArray(prior.files))
      throw new Error(`Другой архив для ${id}`);
    const expected = new Map(prior.files.map((e) => [e.path, e]));
    for (const e of entries) if (allowed.has(e.path)) expected.set(e.path, { path: e.path, sha256: e.sha256, size: e.size });
    const temp = path.join(dir, `${MARKER}.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify({ ...prior, files: [...expected.values()] }, null, 2), {
        flag: 'wx',
        mode: 0o600,
      });
      fs.renameSync(temp, marker);
    } finally {
      if (maybeStat(temp)) fs.unlinkSync(temp);
    }
    for (const e of entries) {
      if (marked(dir)) break;
      if (!allowed.has(e.path)) continue;
      const file = ordinary(dir, e.path),
        copy = ordinary(arch, e.path);
      if (!file || !copy) continue;
      const a = hash(file),
        b = hash(copy);
      if (
        a.sha256 !== e.sha256 ||
        b.sha256 !== e.sha256 ||
        a.stat.size !== e.size ||
        b.stat.size !== e.size ||
        !equalStat(a.stat, maybeStat(file)) ||
        !equalStat(b.stat, maybeStat(copy))
      )
        continue;
      fs.unlinkSync(file);
      removed.push(e);
    }
  }
  return {
    ...plan,
    dryRun: false,
    removed,
    removedBytes: removed.reduce((n, e) => n + e.blocks, 0),
  };
}

/** An archive is never a hidden fallback for a live result. Restore only on an explicit request. */
export function restoreStandRetention({ root, id, archive, layout = 'cache', job }) {
  if (!ID.test(id)) throw new Error('Неверный id задания');
  root = canonicalDir(root);
  archive = canonicalDir(archive);
  const dir = path.join(root, id),
    arch = path.join(archive, id),
    marker = ordinary(dir, MARKER);
  if (!marker) throw new Error('Нет квитанции архивирования');
  const state = read(marker);
  if (state.version !== 1 || state.archive !== archive || !Array.isArray(state.files))
    throw new Error('Архив не совпадает с квитанцией');
  const restored = [];
  const allowed = new Set(payloadPaths(dir, job, layout));
  for (const e of state.files) {
    if (!allowed.has(e.path)) throw new Error('Недопустимый путь квитанции');
    const copy = ordinary(arch, e.path),
      dest = path.join(dir, e.path);
    if (!copy) throw new Error(`Архивный файл отсутствует: ${e.path}`);
    const b = hash(copy);
    if (b.sha256 !== e.sha256 || b.stat.size !== e.size) throw new Error(`Архивный файл изменён: ${e.path}`);
    const current = maybeStat(dest);
    if (current) {
      if (!ordinary(dir, e.path) || hash(dest).sha256 !== e.sha256)
        throw new Error(`Локальный файл изменён: ${e.path}`);
      continue;
    }
    if (fs.realpathSync(path.dirname(dest)) !== path.dirname(dest)) throw new Error('Путь локального кэша изменён');
    const temp = path.join(path.dirname(dest), `.restore-${randomUUID()}.tmp`);
    try {
      fs.copyFileSync(copy, temp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      if (hash(temp).sha256 !== e.sha256) throw new Error(`Восстановление не подтверждено: ${e.path}`);
      fs.linkSync(temp, dest); // atomic no-overwrite publication; the temporary name is always removed
      restored.push(e.path);
    } finally {
      if (maybeStat(temp)) fs.unlinkSync(temp);
    }
  }
  return { id, restored };
}
