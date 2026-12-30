/** Selective graph result transfer using the same installed SDK target and authenticated transport. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { workerRequest, workerRequestBytes } from '@tfc/minecraft-stand/queue-client';
import { checkTarget, rsyncArgs } from '@tfc/minecraft-stand/transport';
import {
  bridgeRequest,
  bridgeRequestBytes,
  bridgeToken,
  digestBytes,
  filePath,
  resultPath,
} from '@tfc/minecraft-stand/bridge-client';
import { resultFileSelected, resultDirectorySelected, resultRsyncFilters } from './stand-result-cache.mjs';

/** Do not follow an old cache symlink into an unrelated directory; an existing different file is not 'fixed'. */
async function writeBridgeFile(destination, name, bytes, sha256) {
  const root = await fs.realpath(destination),
    to = resultPath(root, name);
  let dir = root;
  for (const part of path.relative(root, path.dirname(to)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    await fs.mkdir(dir).catch((e) => {
      if (e.code !== 'EEXIST') throw e;
    });
    if (!(await fs.lstat(dir)).isDirectory() || (await fs.realpath(dir)) !== dir)
      throw new Error(`Путь локального результата изменён: ${name}`);
  }
  const existing = await fs.lstat(to).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (existing) {
    if (!existing.isFile() || existing.size !== bytes.length)
      throw new Error(`Конфликт локального файла результата ${name}`);
    const fd = await fs.open(to, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (digestBytes(await fd.readFile()) !== sha256) throw new Error(`Локальный файл результата изменён: ${name}`);
    } finally {
      await fd.close();
    }
    return;
  }
  const temporary = path.join(path.dirname(to), `.fetch-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx' });
    await fs.link(temporary, to); // atomic no-overwrite publication; remove task-owned name afterward
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Worker files are individually checked against the bridge listing before writing. */
export async function fetchBridgeResult(target, id, destination, options, { signal, maxBytes = 1024 ** 3 } = {}) {
  if (options.resultMode === 'metadata') throw new Error('metadata does not transfer files');
  const local = target.kind === 'local';
  const token = local ? null : await bridgeToken(target);
  const base = (local ? '' : '/bridge') + `/jobs/${encodeURIComponent(id)}/files`;
  const includeWorld = options.resultMode !== 'compact';
  const listing = await (local ? workerRequest : bridgeRequest)(target.socket, {
    path: `${base}${includeWorld ? '?includeWorld=true' : ''}`,
    token,
    signal,
  });
  if (!Array.isArray(listing.files)) throw new Error('Мост не вернул список файлов результата');
  const files = listing.files.filter((file) => resultFileSelected(file.name, options, 'graph'));
  if (
    files.some((file) => !Number.isSafeInteger(file.size) || file.size < 0) ||
    files.reduce((total, file) => total + file.size, 0) > maxBytes
  )
    throw new Error(`Выбранный комплект результатов превышает допустимый размер ${maxBytes} байт`);
  await fs.mkdir(destination, { recursive: true });
  for (const file of files.sort((a, b) => a.size - b.size)) {
    signal?.throwIfAborted();
    const bytes = await (local ? workerRequestBytes : bridgeRequestBytes)(target.socket, {
      path: `${base}/${filePath(file.name)}`,
      token,
      signal,
    });
    if (bytes.length !== file.size || digestBytes(bytes) !== file.sha256)
      throw new Error(`Мост отдал повреждённый файл ${file.name}`);
    await writeBridgeFile(destination, file.name, bytes, file.sha256);
  }
  return destination;
}

export async function pullGraphResult(target, job, destination, options, { signal } = {}) {
  checkTarget(target);
  if (options.resultMode === 'metadata' || !['done', 'error', 'cancelled'].includes(job.state)) return null;
  await fs.mkdir(destination, { recursive: true });
  if (job.binding && !job.output && target.kind === 'ssh')
    throw new Error('Выгрузка из пула доступна через локальный сокет или мост');
  if (target.kind === 'bridge' || (job.binding && !job.output))
    await fetchBridgeResult(target, job.id, destination, options, { signal });
  else if (job.output && target.kind === 'local') {
    await fs.cp(job.output, destination, {
      recursive: true,
      verbatimSymlinks: true,
      filter: async (src) => {
        const rel = path.relative(job.output, src).split(path.sep).join('/');
        const st = await fs.lstat(src);
        return st.isDirectory()
          ? resultDirectorySelected(rel, options, 'graph')
          : resultFileSelected(rel, options, 'graph');
      },
    });
  } else if (job.output) {
    signal?.throwIfAborted();
    const args = rsyncArgs(target, [
      ...resultRsyncFilters(options, 'graph'),
      `remote:${job.output}/`,
      `${destination}/`,
    ]);
    const r = spawnSync('rsync', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: 3600_000,
    });
    if (r.status !== 0)
      throw new Error(`rsync результата: ${(r.stderr || r.error?.message || `код ${r.status}`).trim()}`);
  }
  await fs.writeFile(path.join(destination, 'queue-job.json'), JSON.stringify(job, null, 2));
  return destination;
}
