/**
 * TFC-обвязка установки самостоятельного worker: манифест установки собирается из профиля TFC
 * (профиль стенда, sender target, очередь frontend), а саму установку и проверку выполняет ядро стенда.
 *
 * Ядро ничего не знает про TFC: профиль, target и очередь — входные данные манифеста. Здесь они
 * собираются в привычном для home-server виде, поэтому шаг «поставить worker и зарегистрировать профиль»
 * повторяется одной командой.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as provision from '@tfc/minecraft-stand/provision';
import { ArtifactStore } from '@tfc/minecraft-stand/store';

const { installStand } = provision;
const DOWNLOAD = 'https://github.com/Jason1258t/minecraft-stand/releases/download';
const HEX = /^[0-9a-f]{64}$/;

/** Стандартные пути home-server: профиль, target, каталог выпусков, unit и служебные каталоги. */
export function standPaths(home = os.homedir()) {
  return {
    profile: path.join(home, 'tfc-stand/standalone-profile.json'),
    target: path.join(home, '.config/tfc/minecraft-stand-target.json'),
    installRoot: path.join(home, '.local/lib/minecraft-stand'),
    unit: path.join(home, '.config/systemd/user/minecraft-stand.service'),
    service: 'minecraft-stand.service',
    java: path.join(home, '.local/opt/tfc-stand/java'),
    node: path.join(home, '.local/opt/tfc-stand/node/bin/node'),
    legacyQueue: process.env.TFC_STAND_QUEUE ?? path.join(home, 'tfc-stand/queue'),
    cache: path.join(home, '.cache/tfc-plans/stand/releases'),
    netnsWrapper: path.join(home, '.local/lib/tfc-stand-netns/stand-netns.mjs'),
  };
}

/** Drop-in systemd читает из каталога `<unit>.d` рядом с unit-файлом. */
export function dropInPath(unitPath, name = 'network.conf') {
  return path.join(path.dirname(unitPath), `${path.basename(unitPath)}.d`, name);
}

async function readJSON(file) {
  return JSON.parse(await fs.readFile(file, 'utf8').catch(() => 'null'));
}

async function exists(file) {
  return Boolean(await fs.stat(file).catch(() => null));
}

/**
 * SHA256 зарегистрированных дистрибутивов: из состояния установки, а если его нет — по самим байтам.
 * Одни и те же байты дают один и тот же SHA256, поэтому среда профиля совпадает с тем, что в CAS.
 */
export async function distributionRefs(distributions, store, state) {
  const refs = {};
  for (const item of distributions) {
    const known = state?.distributions?.[item.id];
    if (known?.sha256) {
      refs[item.id] = known.sha256;
      continue;
    }
    const captured = await new ArtifactStore(store).captureTree(item.path);
    refs[item.id] = captured.sha256;
  }
  return refs;
}

/** Выпуск: локальный архив с указанным SHA256 или публичный релиз с проверкой по SHA256SUMS. */
export async function resolveRelease({ release, archive, sha256, cache }) {
  if (archive) {
    const file = path.resolve(archive);
    if (!(await exists(file))) throw new Error(`Архив выпуска не найден: ${file}`);
    if (!sha256 || !HEX.test(sha256)) throw new Error('Для локального архива нужен --sha256');
    return { archive: file, sha256 };
  }
  if (!release) throw new Error('Нужен --release <версия> или --archive <файл> --sha256 <hex>');
  const tag = String(release).replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Версия выпуска: ${release}`);
  await fs.mkdir(cache, { recursive: true });
  const file = path.join(cache, `minecraft-stand-${tag}.tar.gz`);
  const sums = path.join(cache, `SHA256SUMS-${tag}`);
  if (!(await exists(file)) || !(await exists(sums))) {
    const [archiveResponse, sumsResponse] = await Promise.all([
      fetch(`${DOWNLOAD}/${tag}/minecraft-stand-${tag}.tar.gz`),
      fetch(`${DOWNLOAD}/${tag}/SHA256SUMS`),
    ]);
    if (!archiveResponse.ok || !sumsResponse.ok)
      throw new Error(`Выпуск ${tag} не опубликован (архив ${archiveResponse.status}, суммы ${sumsResponse.status})`);
    await fs.writeFile(file, Buffer.from(await archiveResponse.arrayBuffer()));
    await fs.writeFile(sums, await sumsResponse.text());
  }
  const line = (await fs.readFile(sums, 'utf8'))
    .split('\n')
    .find((item) => item.trim().endsWith(`minecraft-stand-${tag}.tar.gz`));
  const expected = line?.trim().split(/\s+/)[0];
  if (!expected || !HEX.test(expected)) throw new Error(`В SHA256SUMS нет архива ${tag}`);
  return { archive: file, sha256: expected };
}

/**
 * Манифест установки для TFC: профиль стенда, sender target, очередь SDK и очередь frontend.
 * Значения профиля и target сохраняются целиком — установка меняет только runnerRoot и identity.
 */
export async function buildManifest(options = {}) {
  const paths = { ...standPaths(), ...(options.paths ?? {}) };
  const profileFile = options.profile ?? paths.profile;
  const profile = await readJSON(profileFile);
  const targetFile = options.target ?? paths.target;
  const target = (await readJSON(targetFile)) ?? profile?.target;
  if (!target || typeof target.socket !== 'string' || !path.isAbsolute(target.socket))
    throw new Error(`Sender target не найден: ${targetFile} (нужен socket)`);
  const serviceRoot = path.dirname(target.socket);
  const workerPath = options.worker ?? path.join(path.dirname(serviceRoot), 'worker.json');
  const previousWorker = (await readJSON(workerPath)) ?? {};
  const known = new Set(['memoryMiB', 'capabilities', 'display']);
  const extra = Object.keys(previousWorker).filter((key) => !known.has(key));
  if (extra.length)
    throw new Error(
      `В ${workerPath} есть поля, которые установка не пишет: ${extra.join(', ')} — перенесите их вручную`,
    );
  const workerConfig = {
    memoryMiB: options.memory ?? previousWorker.memoryMiB ?? 8192,
    capabilities: options.capabilities ?? previousWorker.capabilities ?? ['java21', 'display'],
  };
  if (previousWorker.display) workerConfig.display = previousWorker.display;
  const distributions = [];
  if (options.java !== false && (await exists(paths.java))) distributions.push({ id: 'java21', path: paths.java });
  for (const item of options.distribution ?? []) {
    const [id, directory] = item.split('=');
    if (!id || !directory) throw new Error(`Дистрибутив: нужно id=путь, получено ${item}`);
    distributions.push({ id, path: path.resolve(directory) });
  }
  const env = {};
  if (await exists(paths.java)) env.JAVA_HOME = paths.java;
  const pathParts = [];
  if (await exists(path.dirname(paths.node))) pathParts.push(path.dirname(paths.node));
  if (await exists(paths.java)) pathParts.push(path.join(paths.java, 'bin'));
  pathParts.push('/usr/bin', '/bin');
  env.PATH = pathParts.join(':');
  const node = options.node ?? ((await exists(paths.node)) ? paths.node : process.execPath);
  const profileValues = profile ? { ...profile } : {};
  delete profileValues.runnerRoot;
  delete profileValues.identity;
  if (!profile) {
    // Первая установка: профиля ещё нет — хранилище и результаты выводятся из очереди frontend.
    profileValues.storeRoot = path.join(serviceRoot, 'store');
    profileValues.outputRoot = path.join(paths.legacyQueue, 'standalone');
    profileValues.target = target;
  }
  for (const key of ['storeRoot', 'outputRoot'])
    if (typeof profileValues[key] !== 'string' || !path.isAbsolute(profileValues[key]))
      throw new Error(`Профиль стенда: ${key} — абсолютный путь`);
  // Среда профиля: версия и зарегистрированный дистрибутив → SHA256 в CAS.
  if (options.environment) {
    const wanted = await readJSON(options.environment);
    if (!wanted || typeof wanted !== 'object') throw new Error(`Файл среды не найден: ${options.environment}`);
    const state = await readJSON(path.join(paths.installRoot, 'install-state.json'));
    const refs = await distributionRefs(distributions, profileValues.storeRoot, state);
    const environment = {};
    for (const [name, item] of Object.entries(wanted)) {
      const sha256 = refs[item?.distribution];
      if (!sha256) throw new Error(`Дистрибутив ${item?.distribution} не зарегистрирован: ${name}`);
      environment[name] = { version: String(item.version), distribution: { sha256 } };
    }
    profileValues.environment = environment;
  }
  // Сетевая изоляция: drop-in перекрывает ExecStart unit-файла, поэтому его нужно вести вместе с выпуском.
  const dropIn = options.dropIn ?? dropInPath(paths.unit);
  // Обёртка изоляции на хосте — признак того, что worker должен стартовать под bwrap.
  const wrapper = options.netnsWrapper ?? ((await exists(paths.netnsWrapper)) ? paths.netnsWrapper : null);
  const dropIns = [];
  if (await exists(dropIn)) {
    // Готовый drop-in сохраняется как есть — меняется только каталог выпуска внутри него.
    dropIns.push({ path: dropIn });
  } else if (wrapper) {
    // Drop-in создаётся: worker под bwrap, доказательства изоляции — рядом с очередью.
    const proof = options.netnsProof ?? path.join(path.dirname(serviceRoot), 'proof', 'netns-proof.txt');
    dropIns.push({
      path: dropIn,
      command: [
        node,
        wrapper,
        'worker',
        '--proof',
        proof,
        '--',
        node,
        '{cli}',
        'serve',
        '--root',
        serviceRoot,
        '--worker',
        workerPath,
        '--socket',
        target.socket,
      ],
    });
  }
  // Старое ядро проигнорировало бы drop-in молча и оставило службу на старом коде — это отказ, а не предупреждение.
  if (dropIns.length && typeof provision.dropInDirectory !== 'function')
    throw new Error('Установленное ядро стенда не умеет вести systemd drop-in — обновите зависимости (npm ci)');
  const manifest = {
    schemaVersion: 1,
    release: await resolveRelease({ ...options, cache: paths.cache }),
    installRoot: paths.installRoot,
    worker: { path: workerPath, ...workerConfig },
    service: {
      name: options.service ?? paths.service,
      root: serviceRoot,
      socket: target.socket,
      unitPath: paths.unit,
      description: options.description ?? 'Minecraft Stand — самостоятельный worker TFC',
      env,
      node,
      ...(options.activate ? { activate: options.activate } : {}),
      ...(options.healthTimeoutSeconds ? { healthTimeoutSeconds: options.healthTimeoutSeconds } : {}),
      ...(dropIns.length ? { dropIns } : {}),
    },
    distributions,
    store: profileValues.storeRoot,
    queues: [
      { id: 'sdk', kind: 'socket', socket: target.socket },
      { id: 'frontend', kind: 'files', root: paths.legacyQueue },
    ],
    profile: { path: profileFile, values: profileValues, runnerRoot: true, identity: true },
    target: { path: targetFile, values: target },
  };
  return manifest;
}

/** Установка и проверка: без --check — установка, с --check — только чтение состояния. */
export async function standInstall(options = {}) {
  let manifest = await buildManifest(options);
  if (options.check) {
    const report = await installStand(manifest, { check: true });
    return { manifest, report };
  }
  await installStand(manifest, { check: false });
  // Профиль, unit и очередь записаны — проверка читает состояние и показывает, что оно сходится.
  manifest = await buildManifest(options);
  const report = await installStand(manifest, { check: true });
  return { manifest, report, environment: manifest.profile.values.environment ?? null };
}

/** Короткий отчёт для человека: что установлено, что зарегистрировано, чем кончилось. */
export function installText({ report, environment }) {
  const release = report.выпуск ?? {};
  const lines = [
    `${report.режим === 'check' ? 'Проверка' : 'Установка'} самостоятельного worker TFC.`,
    `Выпуск: ${release.identity?.version ?? '?'} (${release.identity?.sha256?.slice(0, 16) ?? '?'}); каталог ${release.каталог ?? '—'}.`,
    `Архив SHA256: ${release.sha256 ?? '?'}${release.совпал ? ' — совпал' : ' — НЕ СОВПАЛ'}.`,
  ];
  if (report.дистрибутивы?.length)
    lines.push(
      `Дистрибутивы: ${report.дистрибутивы
        .map(
          (item) =>
            `${item.id} ${item.sha256?.slice(0, 16) ?? '—'}${item.ужеЗарегистрирован ? ' (уже зарегистрирован)' : ''}`,
        )
        .join(', ')}.`,
    );
  if (environment)
    lines.push(
      `Среда профиля: ${Object.entries(environment)
        .map(([name, item]) => `${name} ${item.version} (${item.distribution.sha256.slice(0, 16)})`)
        .join(', ')}.`,
    );
  if (report.очереди?.length)
    lines.push(
      `Очереди: ${report.очереди
        .map((item) => `${item.id} ${item.занята === null ? 'не отвечает' : item.занята ? 'занята' : 'свободна'}`)
        .join(', ')}.`,
    );
  if (report.служба)
    lines.push(
      `Служба ${report.служба.имя}: unit ${report.служба.записана ? 'записан' : 'не менялся'}${
        report.служба.переключена ? ', переключена' : ''
      }${report.служба.здоровье ? `, health ${report.служба.здоровье.identity?.sha256?.slice(0, 16) ?? '?'}` : ''}.`,
    );
  if (report.служба?.команда?.length)
    lines.push(
      `Команда запуска: ${report.служба.команда.join(' ')}${
        report.служба.указываетНаВыпуск ? '' : ' — указывает на другой выпуск, переключение не выполнено'
      }.`,
    );
  for (const item of report.dropIns ?? [])
    lines.push(`Drop-in ${item.путь}: ${item.есть ? (item.совпадает ? 'без изменений' : 'обновлён') : 'создан'}.`);
  if (report.профиль)
    lines.push(`Профиль ${report.профиль.путь}: ${report.профиль.совпадает ? 'совпадает' : 'не совпадает'}.`);
  if (report.target)
    lines.push(`Sender target ${report.target.путь}: ${report.target.совпадает ? 'совпадает' : 'не совпадает'}.`);
  if (report.история?.length)
    lines.push(
      `Исторические результаты: проверено ${report.история.reduce((sum, item) => sum + item.проверено, 0)}, недоступно ${report.история.reduce((sum, item) => sum + item.всегоОтсутствует, 0)}.`,
    );
  for (const warning of report.предупреждения ?? []) lines.push(`Предупреждение: ${warning}`);
  for (const problem of report.проблемы ?? []) lines.push(`Проблема: ${problem}`);
  return lines.join('\n');
}

const VALUED = new Set([
  '--activate',
  '--release',
  '--archive',
  '--sha256',
  '--profile',
  '--target',
  '--worker',
  '--memory',
  '--capabilities',
  '--distribution',
  '--environment',
  '--node',
  '--health-timeout',
  '--unit',
  '--install-root',
  '--service',
  '--legacy-queue',
  '--drop-in',
  '--netns-wrapper',
  '--netns-proof',
]);

function parseArgs(argv) {
  const options = { distribution: [], paths: {} };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--check') {
      options.check = true;
      continue;
    }
    if (!VALUED.has(flag)) throw new Error(`Неизвестный аргумент: ${flag}`);
    const value = argv[++i];
    if (!value) throw new Error(`Нет значения ${flag}`);
    if (flag === '--activate') options.activate = value === 'enable' ? 'enable' : 'restart';
    else if (flag === '--release') options.release = value;
    else if (flag === '--archive') options.archive = value;
    else if (flag === '--sha256') options.sha256 = value;
    else if (flag === '--profile') options.profile = path.resolve(value);
    else if (flag === '--target') options.target = path.resolve(value);
    else if (flag === '--worker') options.worker = path.resolve(value);
    else if (flag === '--memory') options.memory = Number(value);
    else if (flag === '--capabilities')
      options.capabilities = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    else if (flag === '--distribution') options.distribution.push(value);
    else if (flag === '--environment') options.environment = path.resolve(value);
    else if (flag === '--node') options.node = path.resolve(value);
    else if (flag === '--health-timeout') options.healthTimeoutSeconds = Number(value);
    else if (flag === '--unit') options.paths.unit = path.resolve(value);
    else if (flag === '--install-root') options.paths.installRoot = path.resolve(value);
    else if (flag === '--service') options.paths.service = value;
    else if (flag === '--legacy-queue') options.paths.legacyQueue = path.resolve(value);
    else if (flag === '--drop-in') options.dropIn = path.resolve(value);
    else if (flag === '--netns-wrapper') options.netnsWrapper = path.resolve(value);
    else if (flag === '--netns-proof') options.netnsProof = path.resolve(value);
  }
  return options;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const result = await standInstall(parseArgs(process.argv.slice(2)));
    console.error(installText(result));
    console.log(JSON.stringify(result.report, null, 2));
    if (result.report.проблемы?.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
