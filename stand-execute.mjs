/** TFC-обвязка самостоятельного выпуска: фиксирует профиль и возвращает прежний формат результатов. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { submitTarget, waitTarget, requestTarget, pullTarget, checkTarget } from '@tfc/minecraft-stand/transport';
import { digest } from '@tfc/minecraft-stand/passport';
import { ArtifactStore } from '@tfc/minecraft-stand/store';
import { freezeJob } from '@tfc/minecraft-stand/bundle';
import { installedIdentity } from '@tfc/minecraft-stand/identity';
import { tfcProfile } from './stand-profile.mjs';
import { NETWORK_EVIDENCE, validateNetworkEvidence } from './stand-network-evidence.mjs';

export async function standaloneProfile(file = process.env.TFC_STAND_PROFILE) {
  if (!file) return null;
  const profile = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const key of ['runnerRoot', 'storeRoot', 'outputRoot'])
    if (typeof profile[key] !== 'string' || !path.isAbsolute(profile[key]))
      throw new Error(`Профиль стенда: ${key} — абсолютный путь`);
  checkTarget(profile.target);
  const identity = await installedIdentity(profile.runnerRoot);
  if (
    profile.identity &&
    (profile.identity.sha256 !== identity.sha256 || profile.identity.version !== identity.version)
  )
    throw new Error('Выпуск стенда не совпадает с закреплённым профилем');
  return { ...profile, identity };
}

export async function checkStandalone(profile) {
  const health = await requestTarget(profile.target, { path: '/health' });
  if (
    !health.ready ||
    health.stopping ||
    health.identity.sha256 !== profile.identity.sha256 ||
    health.identity.version !== profile.identity.version
  )
    throw new Error('Worker не готов или запущен другой выпуск');
  return health;
}

export async function prepareStandalone({
  kind,
  args,
  cache,
  profile,
  directory,
  worldSource = null,
  report = null,
  env,
}) {
  await fs.mkdir(directory, { recursive: true });
  const identity = await installedIdentity(profile.runnerRoot);
  if (identity.sha256 !== profile.identity.sha256 || identity.version !== profile.identity.version)
    throw new Error('Выпуск стенда изменён после постановки');
  const snapshot = JSON.parse(await fs.readFile(path.join(cache, '.tfc-fetch.json'), 'utf8'));
  if (snapshot.loader !== profile.environment.loader.version)
    throw new Error('Для загрузчика снимка не зарегистрирован дистрибутив стенда');
  const prepared = await tfcProfile({
    kind,
    argv: args,
    cache,
    environment: profile.environment,
    runner: identity,
    env,
  });
  if (report) prepared.spec.report = report;
  try {
    const frozen = await freezeJob(prepared.spec, new ArtifactStore(profile.storeRoot));
    await fs.writeFile(path.join(directory, 'declaration.json'), JSON.stringify(frozen.job, null, 2));
    const executable = {
      frozen,
      metadata: { ...prepared.metadata, worldSource, snapshot: snapshot.snapshot ?? snapshot.id ?? '?' },
      directory,
      profile,
    };
    const file = path.join(directory, 'prepared.json');
    await fs.writeFile(file, JSON.stringify(executable, null, 2));
    return { ...executable, args: [fileURLToPath(import.meta.url), '--prepared', file] };
  } finally {
    await prepared.cleanup();
  }
}

async function copyIfExists(from, to) {
  const exists = await fs.stat(from).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!exists) return false;
  await fs.cp(from, to, { recursive: true });
  return true;
}

export async function finishStandalone(prepared, printed, code) {
  if (!printed?.output || !printed?.result) throw new Error('Самостоятельный выпуск не вернул паспорт результата');
  const result = printed.result;
  const step = result.steps[0];
  const stepDir = path.join(printed.output, prepared.metadata.kind);
  const out = path.join(prepared.directory, 'legacy');
  await fs.mkdir(out, { recursive: true });
  const evidenceFile = path.join(printed.output, NETWORK_EVIDENCE);
  const evidence = await fs
    .readFile(evidenceFile, 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    });
  const networkPassed = validateNetworkEvidence(evidence, result.runId);
  const networkFailed = prepared.profile.networkIsolation === 'required' && !networkPassed;
  await copyIfExists(evidenceFile, path.join(out, NETWORK_EVIDENCE));
  for (const name of ['passport.json', 'result.json', 'events.jsonl'])
    await copyIfExists(path.join(printed.output, name), path.join(out, name));
  await copyIfExists(path.join(stepDir, 'logs'), path.join(out, 'logs'));
  await copyIfExists(path.join(stepDir, 'logs/latest.log'), path.join(out, 'latest.log'));
  await copyIfExists(path.join(stepDir, 'logs/debug.log'), path.join(out, 'debug.log'));
  await copyIfExists(path.join(stepDir, 'logs/kubejs'), path.join(out, 'kubejs'));
  await copyIfExists(
    path.join(stepDir, 'stdout.log'),
    path.join(out, prepared.metadata.kind === 'client' ? 'client.log' : 'stand.log'),
  );
  for (const name of [
    'rcon.txt',
    'rcon.json',
    'scenario.json',
    'print.json',
    'screenshots',
    'world',
    'crashes',
    'registrate-guard',
    'frames',
    'game',
  ])
    await copyIfExists(path.join(stepDir, name), path.join(out, name === 'crashes' ? 'crash-reports' : name));
  const candidate = await new ArtifactStore(prepared.profile.storeRoot).tree(prepared.frozen.job.candidate);
  await fs.writeFile(path.join(out, 'candidate-manifest.json'), JSON.stringify(candidate, null, 2));
  const hashes = prepared.metadata.mods.map((name) => ({
    name,
    sha256: candidate.files.find((file) => file.path === `mods/${name}`)?.sha256,
  }));
  for (const file of hashes) if (!file.sha256) throw new Error(`Нет закреплённого JAR ${file.name}`);
  const frames = path.join(out, 'frames');
  for (const name of await fs.readdir(frames).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }))
    if (name.endsWith('.png')) await fs.copyFile(path.join(frames, name), path.join(out, name));
  const shots = path.join(out, 'screenshots');
  const prefixes = prepared.metadata.gameShots ?? [];
  let kept = 0;
  for (const name of (
    await fs.readdir(shots).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })
  ).sort()) {
    const file = path.join(shots, name);
    let valid =
      name.endsWith('.png') && (!prefixes.length || prefixes.some((prefix) => name.startsWith(prefix))) && kept < 100;
    if (valid) {
      const handle = await fs.open(file, 'r');
      try {
        const head = Buffer.alloc(8);
        const read = await handle.read(head, 0, 8, 0);
        valid = read.bytesRead === 8 && head.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      } finally {
        await handle.close();
      }
    }
    if (valid) kept++;
    else await fs.rm(file, { recursive: true, force: true });
  }
  // Шаг мог не дойти до исполнения (отказ до запуска игры) — тогда результата шага нет
  const checks = step?.result?.checks ?? [];
  const readiness = checks.some((c) => c.name === 'Готовность процесса' && c.status === 'passed');
  const failed = checks.filter((c) => c.status === 'failed').map((c) => c.name);
  const scenario = await fs
    .readFile(path.join(out, 'scenario.json'), 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  const world = (await fs.stat(path.join(out, 'world/level.dat')).catch(() => null)) ? path.join(out, 'world') : null;
  const ok = code === 0 && result.verdict === 'passed' && !networkFailed;
  const text = [
    `Самостоятельный стенд ${prepared.profile.identity.version}; SHA256 ${prepared.profile.identity.sha256}.`,
    `Стенд сборки: снимок ${prepared.metadata.snapshot ?? '?'}, ${prepared.frozen.job.environment.loader.version}.`,
    `Приёмка: ${ok ? 'ПРОЙДЕНА' : 'ПРОВАЛЕНА'}.`,
    ...(networkPassed ? ['Сеть: только loopback; проба воркера и внешняя проверка живой Java сохранены.'] : []),
    `свои: ${prepared.metadata.mods.join(', ') || '—'}`,
    `свои sha256: ${hashes.map((file) => `${file.name} ${file.sha256}`).join('; ') || '—'}`,
    ...(prepared.metadata.kind === 'server' && readiness && Number.isFinite(step?.result?.timing?.readyMs)
      ? [`сервер загрузился за ${Math.ceil(step.result.timing.readyMs / 1000)} с`]
      : []),
    ...(prepared.metadata.kind === 'client' && readiness
      ? [
          prepared.metadata.world
            ? 'итог: в мире'
            : prepared.metadata.scene
              ? `итог: сцена ${prepared.metadata.scene}`
              : 'итог: главное меню',
        ]
      : []),
    ...(prepared.metadata.worldSource ? [`мир: копия ${prepared.metadata.worldSource}`] : []),
    ...(world ? [`мир сохранён: ${world}`] : []),
    ...(networkFailed ? ['Провал: нет действительного доказательства сетевой изоляции живой Java этого прогона.'] : []),
    ...failed.map((name) => `Провал: ${name}`),
    ...(result.error ? [`Ошибка: ${result.error.message}`] : []),
    ...(step?.result?.error ? [`Ошибка шага: ${step.result.error}`] : []),
    `Паспорт и полный результат: ${printed.output}`,
  ].join('\n');
  await fs.writeFile(path.join(out, 'summary.txt'), text + '\n');

  return {
    ok,
    booted: readiness,
    exited: true,
    run: out,
    out,
    text,
    summary: text,
    world,
    result: out,
    code: ok ? 0 : code === 0 ? 1 : code,
    scenario,
    waited: ok ? 'done' : null,
  };
}

/** Один worker исполняет и прямые TFC-вызовы, и задания общей очереди: двойного запуска игры нет. */
export async function executePrepared(prepared, { signal, onLog = () => {} } = {}) {
  const store = new ArtifactStore(prepared.profile.storeRoot);
  const target = prepared.profile.target;
  const key = digest({ directory: prepared.directory, ref: prepared.frozen.ref });
  const options = {
    key,
    note: prepared.frozen.job.report?.decision ?? 'TFC: совместимый запуск',
    by: process.env.TFC_AGENT_NICK ?? 'worker',
  };
  let submitted;
  try {
    submitted = await submitTarget(prepared.frozen.ref, store, target, { ...options, signal });
  } catch (error) {
    if (signal?.aborted) {
      // Ответ мог потеряться уже после доставки; ключ не даст повторно исполнить задание.
      const delivered = await submitTarget(prepared.frozen.ref, store, target, options);
      await requestTarget(target, { method: 'POST', path: `/jobs/${delivered.job.id}/cancel` });
    }
    throw error;
  }
  const id = submitted.job.id;
  await fs.writeFile(path.join(prepared.directory, 'submitted.json'), JSON.stringify(submitted, null, 2));
  onLog(`Самостоятельное задание ${id}`);
  const cancel = () => {
    void requestTarget(target, { method: 'POST', path: `/jobs/${id}/cancel` }).catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    let view = await waitTarget(target, id, { timeout: 3600 });
    while (view.reason !== 'final') view = await waitTarget(target, id, { timeout: 3600, since: view.seq });
    const output = await pullTarget(target, view.job, path.join(prepared.directory, 'results'));
    const result = JSON.parse(await fs.readFile(path.join(output, 'result.json'), 'utf8'));
    return finishStandalone(prepared, { output, result }, result.verdict === 'passed' ? 0 : 1);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export async function executeStandalone(options, context = {}) {
  await fs.mkdir(options.profile.outputRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(options.profile.outputRoot, 'tfc-'));
  const prepared = await prepareStandalone({ ...options, directory });
  return executePrepared(prepared, context);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const signal = new AbortController();
  process.stdin.on('end', () => signal.abort());
  process.stdin.resume();
  for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => signal.abort());
  try {
    if (process.argv[2] !== '--prepared' || !process.argv[3]) throw new Error('Нужен --prepared <файл>');
    const prepared = JSON.parse(await fs.readFile(process.argv[3], 'utf8'));
    const result = await executePrepared(prepared, {
      signal: signal.signal,
      onLog: (text) => process.stderr.write(text + '\n'),
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  process.stdin.destroy();
}

/** Параметры библиотечных входов в тот же профиль, что у очереди. */
export function standaloneArguments(kind, options) {
  const args = [];
  const many = {
    mods: '--mod',
    exclude: '--exclude',
    include: '--include',
    commands: '--cmd',
    failOn: '--fail-on',
    gameShots: '--game-shots',
  };
  for (const [key, flag] of Object.entries(many))
    for (const value of options[key] ?? []) args.push(flag, String(value));
  const values = {
    overlay: '--overlay',
    world: '--world',
    timeout: '--timeout',
    memory: '--memory',
    levelType: '--level-type',
    scene: '--scene',
    settle: '--settle',
    load: '--load',
    shots: '--shots',
    interval: '--interval',
    size: '--size',
  };
  for (const [key, flag] of Object.entries(values))
    if (options[key] !== undefined && options[key] !== null)
      args.push(flag, Array.isArray(options[key]) ? options[key].join('x') : String(options[key]));
  for (const [key, flag] of Object.entries({
    keep: '--keep',
    saveWorld: '--save-world',
    failFast: '--fail-fast',
    ram: '--ram',
  }))
    if (options[key]) args.push(flag);
  if (options.ready) args.push('--ready', options.ready.source ?? String(options.ready));
  if (options.waitFor) {
    if (!options.waitFor.pattern)
      throw new Error('Для самостоятельного ожидания нужны waitFor.pattern/file вместо функции check');
    args.push(
      '--until',
      options.waitFor.pattern,
      '--until-file',
      options.waitFor.file ?? 'logs/kubejs/server.log',
      '--until-timeout',
      String(options.waitFor.timeout ?? 1800),
    );
  }
  return args;
}
