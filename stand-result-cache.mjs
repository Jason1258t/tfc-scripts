/** Local result materialization policy. The worker's immutable result remains authoritative. */
import fs from 'node:fs';
import path from 'node:path';

export const RESULT_MODES = ['compact', 'acceptance', 'full'];
const FINAL = new Set(['done', 'error', 'cancelled']);
const CONTRACT = [
  'summary.txt',
  'result.json',
  'passport.json',
  'queue-job.json',
  'candidate-manifest.json',
  'run-inputs.json',
  'network-isolation.json',
  'events.jsonl',
  'scenario.json',
  'rcon.json',
  'rcon.txt',
  'print.json',
  'mods.json',
  'process.json',
  'report.json',
  'report.md',
  'report.txt',
  'receipt.json',
  'checks.json',
  'artifact-manifest.json',
  'diagnostics.json',
];
const ACCEPTANCE = ['latest.log', 'client.log', 'stand.log', 'stdout.log', 'stderr.log'];
const CONTRACT_DIRS = ['registrate-guard'];
const ACCEPTANCE_DIRS = ['world', 'kubejs', 'crash-reports', 'crashes'];

export function resultOptions(options = {}) {
  const resultMode = options.resultMode ?? 'compact';
  if (!RESULT_MODES.includes(resultMode)) throw new Error('resultMode: compact | acceptance | full');
  return {
    resultMode,
    images: options.images === undefined || Number(options.images) > 0,
  };
}

/** Unknown/failed results retain all diagnostics. Requesting a saved world is itself an acceptance request. */
export function effectiveResultOptions(job, options = {}) {
  const requested = resultOptions(options);
  if (!FINAL.has(job.state)) return requested;
  if (
    job.state !== 'done' ||
    (job.ok !== true && job.verdict !== 'passed') ||
    job.ok === false ||
    (job.verdict !== undefined && job.verdict !== 'passed')
  )
    return { resultMode: 'full', images: true };
  if (requested.resultMode === 'compact' && (job.world || job.args?.includes('--save-world')))
    return { resultMode: 'acceptance', images: true };
  if (requested.resultMode !== 'compact') return { ...requested, images: true };
  return requested;
}

function selected(parts, { resultMode, images }) {
  if (resultMode === 'full') return true;
  const [head, ...rest] = parts;
  if (rest.length === 0 && CONTRACT.includes(head)) return true;
  if (CONTRACT_DIRS.includes(head) && rest.length) return true;
  if (
    images &&
    ((rest.length === 0 && head.endsWith('.png')) ||
      (head === 'screenshots' && rest.length === 1 && rest[0].endsWith('.png')))
  )
    return true;
  if (resultMode !== 'acceptance') return false;
  // A relative symlink to logs/kubejs is a file in a transport listing, not a directory.
  if (rest.length === 0 && (ACCEPTANCE.includes(head) || head === 'kubejs')) return true;
  if (head === 'logs' && (rest.join('/') === 'latest.log' || rest[0] === 'kubejs')) return true;
  return ACCEPTANCE_DIRS.includes(head) && rest.length > 0;
}

/** Bridge listings contain files (no directories); standalone graphs have one directory per step. */
export function resultFileSelected(name, options, layout = 'legacy') {
  const parts = name.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  return selected(parts, options) || (layout === 'graph' && parts.length > 1 && selected(parts.slice(1), options));
}

/** rsync filters mirror resultFileSelected; no --delete, no unbounded directory wildcard. */
export function resultRsyncFilters(options, layout = 'legacy') {
  if (options.resultMode === 'full') return [];
  const include = (prefix) => {
    const names = [...CONTRACT, ...(options.resultMode === 'acceptance' ? ACCEPTANCE : [])];
    const dirs = [...CONTRACT_DIRS, ...(options.resultMode === 'acceptance' ? ACCEPTANCE_DIRS : [])];
    return [
      ...names.map((name) => `--include=${prefix}${name}`),
      ...dirs.map((name) => `--include=${prefix}${name}/***`),
      ...(options.images
        ? [`--include=${prefix}*.png`, `--include=${prefix}screenshots/`, `--include=${prefix}screenshots/*.png`]
        : []),
      ...(options.resultMode === 'acceptance'
        ? [
            // GNU rsync's `dir/***` does not match the symlink named dir (openrsync does). Include it explicitly.
            `--include=${prefix}kubejs`,
            `--include=${prefix}logs/`,
            `--include=${prefix}logs/latest.log`,
            `--include=${prefix}logs/kubejs/***`,
          ]
        : []),
    ];
  };
  return [
    ...include('/'),
    ...(layout === 'graph' ? ['--include=/*/', ...include('/*/')] : []),
    '--exclude=*',
    '--prune-empty-dirs',
  ];
}

/** Evidence paths remain independent regular files. APFS/reflink copies consume no duplicate data blocks. */
export const copyEvidenceFile = (src, dst) => fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
export const copyEvidenceTree = (src, dst) =>
  fs.cpSync(src, dst, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });

/** Legacy filenames are aliases to the authoritative nested logs. Never alias data outside this result. */
export async function legacyLogAliases(out) {
  for (const [name, type] of [
    ['latest.log', 'file'],
    ['debug.log', 'file'],
    ['kubejs', 'dir'],
  ]) {
    const relative = path.join('logs', name);
    const from = path.join(out, relative);
    const to = path.join(out, name);
    const src = await fs.promises.lstat(from).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!src || (type === 'file' ? !src.isFile() : !src.isDirectory())) continue;
    const existing = await fs.promises.lstat(to).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) {
      if (existing.isSymbolicLink() && (await fs.promises.readlink(to)) === relative) continue;
      throw new Error(`Конфликт прежнего пути результата ${name}; оригинал не заменён`);
    }
    await fs.promises.symlink(relative, to, type);
  }
}

export function resultModeText(mode) {
  return mode === 'full'
    ? 'Полный комплект доступных результатов.'
    : `${mode === 'acceptance' ? 'Комплект приёмки' : 'Компактный комплект'}; полный debug.log/мир при наличии: повторите stand_wait с resultMode=full. Журнал на хосте: stand_log.`;
}

/** For local graph transport, do not descend into world/log directories when compact. */
export function resultDirectorySelected(name, options, layout = 'legacy') {
  if (!name || options.resultMode === 'full') return true;
  const parts = name.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  const allowed = (p) =>
    CONTRACT_DIRS.includes(p[0]) ||
    (options.images && p.length === 1 && p[0] === 'screenshots') ||
    (options.resultMode === 'acceptance' &&
      (ACCEPTANCE_DIRS.includes(p[0]) || (p[0] === 'logs' && (p.length === 1 || p[1] === 'kubejs'))));
  return allowed(parts) || (layout === 'graph' && (parts.length === 1 || allowed(parts.slice(1))));
}
