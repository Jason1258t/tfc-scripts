/**
 * Стенд сборки: выделенный сервер NeoForge (обычный production-запуск, не gradle runServer) с серверной частью
 * текущего снимка — mods/ без клиентских модов, config/, kubejs/, world/ — для проверки полного KubeJS и модов
 * вместе. Поднимает сервер, шлёт команды по RCON, гасит и сводит ошибки KubeJS и лога. Игровые jar не меняет.
 *
 * Почему не runServer: в dev-окружении TFC Registry API падает на папках исходников, а KubeJS TFC при
 * !isProduction() бросает AssertionError (dev #133). Production-запуск обходит оба.
 *
 *   TFC_STAND_DIR — где стенд (по умолчанию ~/.cache/tfc-plans/stand): neoforge-<версия>/ — установленный сервер,
 *                   run/ — папка запуска, пересоздаётся каждый раз (world/ — по keep).
 *
 * Клиентские моды отбрасываются: из pack-stand-client.json, Fabric с environment=client и всё, что обязательно от
 * них зависит (Roxy → Sodium; Roxy своим общим миксином делает CommandSourceStack клиентским источником команд, и
 * на сервере падают команды Create/FTB с BootstrapMethodError → LocalPlayer).
 *
 *   npm run stand -- --cmd "kubejs hand" --mod tools/x/build/libs/x.jar --overlay <папка> --keep --list
 *   npm run stand -- --overlay <папка> --cmd "ct start" --until "\\[CT\\] ВСЁ" --until-timeout 1800
 *   --level-type tfc:overworld — настоящая генерация TFC вместо плоского мира (жилы, биомы)
 *   --port N — другой порт (и N+1 для RCON), вместе с TFC_STAND_DIR — параллельно другому стенду
 *   --fail-fast, --fail-on <regex> — сценарий с приёмкой (команды «!…», «expect …»; stand-scenario.mjs): остановка
 *   после первого провала, итог scenario.json в run/; без них и без таких строк прогон как раньше
 *   --world <папка мира> — запустить на копии этого мира (сохранённого прошлым прогоном: проверка после рестарта)
 *   --save-world — после команд save-all flush и штатный stop: мир остаётся в run/world (очередь забирает его
 *   артефактом задания, dev #356)
 * Полный протокол RCON (каждая команда и весь её ответ, без обрезки) — run/rcon.txt и run/rcon.json; в сводке длинные
 * ответы укорочены.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { parse as parseToml } from 'smol-toml';
import { fetchInstaller, neoforgeVersion } from '@tfc/cli/vanilla';
import { errorLines as groupErrors, isWin, javaHome, killTree, runRcon, sleep, stopWithProcess } from './mc-server.mjs';
import { PACK_CACHE, PACK_MODS } from './pack-cache.mjs';
import { createScenario, reportText, scenarioWanted } from './stand-scenario.mjs';

export const STAND = path.resolve(process.env.TFC_STAND_DIR ?? path.join(os.homedir(), '.cache', 'tfc-plans', 'stand'));
/** Версия NeoForge, если снимок её не знает (как у хоста) */
const DEFAULT_NF = '21.1.251';
const CLIENT_LIST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pack-stand-client.json');
/** Шум выделенного сервера в latest.log: клиентские классы, которые моды трогают и обходят сами */
const NOISE = [/invalid dist DEDICATED_SERVER/, /Access transformer file .* does not exist/];
const errorLines = (text, re, limit) => groupErrors(text, re, limit, NOISE);

/** Версия снимка из .tfc-fetch.json (кладёт npm run pack:fetch) */
function packVersion(cache) {
  try {
    return JSON.parse(fs.readFileSync(path.join(cache, '.tfc-fetch.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** modId мода и его обязательные зависимости (любой стороны): neoforge.mods.toml или fabric.mod.json */
export function modInfo(file) {
  const info = { file, ids: [], deps: [], client: false };
  let zip;
  try {
    zip = new AdmZip(file);
  } catch {
    return info;
  }
  const toml = zip.getEntry('META-INF/neoforge.mods.toml');
  if (toml) {
    const text = toml.getData().toString('utf8');
    try {
      const t = parseToml(text);
      info.ids = (t.mods ?? []).map((m) => m.modId).filter(Boolean);
      for (const list of Object.values(t.dependencies ?? {}))
        for (const d of Array.isArray(list) ? list : [])
          // side=CLIENT тоже: мод, которому на клиенте нужен Sodium, сам клиентский (Roxy)
          if ((d.type ?? (d.mandatory ? 'required' : 'optional')) === 'required') info.deps.push(d.modId);
    } catch {
      // Кривой TOML у мода: хотя бы modId
      info.ids = [...text.matchAll(/^\s*modId\s*=\s*"([^"]+)"/gm)].map((m) => m[1]).slice(0, 1);
    }
  }
  const fabric = zip.getEntry('fabric.mod.json');
  if (fabric) {
    try {
      const j = JSON.parse(
        fabric
          .getData()
          .toString('utf8')
          .replace(/[\r\n\t]/g, ' '),
      );
      if (j.id) info.ids.push(j.id);
      if (j.environment === 'client') info.client = true;
      info.deps.push(...Object.keys(j.depends ?? {}));
    } catch {
      /* без описания Fabric */
    }
  }
  info.ids = [...new Set(info.ids)];
  return info;
}

const matches = (m, q) => m.ids.includes(q) || path.basename(m.file).toLowerCase().includes(q.toLowerCase());

/**
 * Какие jar ставить на стенд. extra — свои jar (заменяют jar сборки с тем же modId), exclude/include — modId или
 * часть имени файла, skip — { modId: почему } найденные при запуске. → { use, skipped: [{ …, why }], replaced }
 */
export function selectMods({ modsDir = PACK_MODS, extra = [], exclude = [], include = [], skip = {} } = {}) {
  const listed = JSON.parse(fs.readFileSync(CLIENT_LIST, 'utf8'));
  const own = extra.map((f) => modInfo(path.resolve(f)));
  for (const m of own) if (!fs.existsSync(m.file)) throw new Error(`нет jar ${m.file}`);
  const ownIds = new Set(own.flatMap((m) => m.ids));
  const replaced = [];
  const pack = [];
  for (const f of fs
    .readdirSync(modsDir)
    .filter((n) => n.endsWith('.jar'))
    .sort()) {
    const m = modInfo(path.join(modsDir, f));
    if (m.ids.some((id) => ownIds.has(id))) replaced.push(f);
    else pack.push(m);
  }
  const all = [...pack, ...own];
  const why = new Map();
  for (const m of all) {
    if (include.some((q) => matches(m, q))) continue;
    const id = m.ids.find((i) => i in listed && i !== '_');
    const found = m.ids.find((i) => i in skip);
    if (id) why.set(m, listed[id]);
    else if (found) why.set(m, skip[found]);
    else if (m.client) why.set(m, 'Fabric, только клиент');
    else {
      const q = exclude.find((x) => matches(m, x));
      if (q) why.set(m, 'исключён вручную');
    }
  }
  for (const m of own)
    if (why.has(m))
      throw new Error(`Свой JAR ${path.basename(m.file)} исключён: ${why.get(m)} — исправьте exclude/зависимости`);
  // Зависит от исключённого — тоже вон (до неподвижной точки)
  for (let changed = true; changed;) {
    changed = false;
    const gone = new Set([...why.keys()].flatMap((m) => m.ids));
    for (const m of all) {
      if (why.has(m) || include.some((q) => matches(m, q))) continue;
      const dep = m.deps.find((d) => gone.has(d));
      if (dep) {
        why.set(m, `нужен ${dep}`);
        changed = true;
      }
    }
  }
  for (const m of own) if (why.has(m)) throw new Error(`Свой JAR ${path.basename(m.file)} потерян: ${why.get(m)}`);
  return {
    use: all.filter((m) => !why.has(m)),
    skipped: all.filter((m) => why.has(m)).map((m) => ({ ...m, why: why.get(m) })),
    replaced,
  };
}

/** Сервер NeoForge nf в STAND/neoforge-<nf> (ставит его установщик, один раз) */
export async function ensureServer(nf, java, onLog = () => {}) {
  const dir = path.join(STAND, `neoforge-${nf}`);
  const args = path.join(
    dir,
    'libraries',
    'net',
    'neoforged',
    'neoforge',
    nf,
    isWin ? 'win_args.txt' : 'unix_args.txt',
  );
  if (fs.existsSync(args)) return dir;
  onLog(`ставлю сервер NeoForge ${nf} в ${dir}`);
  const installer = await fetchInstaller(nf, path.join(STAND, 'installers'));
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync(java, ['-jar', installer, '--install-server', dir], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 600_000,
    windowsHide: true,
  });
  if (!fs.existsSync(args))
    throw new Error(`установщик NeoForge ${nf} не поставил сервер: ${(r.stderr || r.stdout || '').slice(-800)}`);
  return dir;
}

/** Убрать всё из run/, кроме keepNames */
function clean(dir, keepNames) {
  fs.mkdirSync(dir, { recursive: true });
  for (const n of fs.readdirSync(dir))
    if (!keepNames.includes(n)) fs.rmSync(path.join(dir, n), { recursive: true, force: true, maxRetries: 3 });
}

/** Ссылка на файл/папку (на Windows — копия файла, папка — junction) */
function link(target, dest) {
  const dir = fs.statSync(target).isDirectory();
  if (isWin && !dir) fs.copyFileSync(target, dest);
  else fs.symlinkSync(target, dest, dir && isWin ? 'junction' : undefined);
}

const RCON_PASSWORD = 'check';
/** Случайный сбой параллельной загрузки модов: повторный запуск обычно проходит */
const RACY_LOAD =
  /An uncaught parallel processing error|error while dispatching the net\.neoforged\.neoforge\.registries\.RegisterEvent event\s+java\.lang\.ExceptionInInitializerError/;
const readText = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const sha256 = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** Размер папки в МБ (одна цифра после запятой) */
function dirMb(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile()) n += fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size;
  return (n / 1024 / 1024).toFixed(1);
}

/** Ответ RCON длиннее этого в сводке укорачивается: целиком он в rcon.txt */
const RCON_REPLY_MAX = 1500;

/** Протокол RCON для сводки: ответы длиннее RCON_REPLY_MAX — началом и пометкой */
function shortRcon(text) {
  return text.split(/\n(?=> )/).flatMap((block) => {
    const [head, ...rest] = block.split('\n');
    const body = rest.join('\n');
    if (body.length <= RCON_REPLY_MAX) return block.split('\n');
    return [
      head,
      ...body.slice(0, RCON_REPLY_MAX).split('\n'),
      `… ещё ${body.length - RCON_REPLY_MAX} симв. (rcon.txt)`,
    ];
  });
}

/** Папка запуска: ссылки на сервер и моды, копии config/kubejs/world снимка (или world), оверлей, server.properties */
function prepare({ run, server, cache, sel, overlay, keep, world, memory, port, rconPort, levelType }) {
  clean(run, keep && !world ? ['world'] : []);
  if (world) {
    if (!fs.existsSync(path.join(world, 'level.dat'))) throw new Error(`--world: в ${world} нет level.dat`);
    fs.cpSync(path.resolve(world), path.join(run, 'world'), { recursive: true });
    fs.rmSync(path.join(run, 'world', 'session.lock'), { force: true });
  }
  link(path.join(server, 'libraries'), path.join(run, 'libraries'));
  fs.mkdirSync(path.join(run, 'mods'));
  for (const m of sel.use) link(m.file, path.join(run, 'mods', path.basename(m.file)));
  for (const d of ['config', 'kubejs', 'defaultconfigs'])
    if (fs.existsSync(path.join(cache, d))) fs.cpSync(path.join(cache, d), path.join(run, d), { recursive: true });
  if (!fs.existsSync(path.join(run, 'world')) && fs.existsSync(path.join(cache, 'world')))
    fs.cpSync(path.join(cache, 'world'), path.join(run, 'world'), { recursive: true });
  if (overlay) {
    if (!fs.existsSync(overlay)) throw new Error(`нет папки ${overlay}`);
    fs.cpSync(path.resolve(overlay), run, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(run, 'eula.txt'), 'eula=true\n');
  fs.writeFileSync(
    path.join(run, 'server.properties'),
    [
      `level-type=${levelType.replace(':', '\\:')}`,
      'online-mode=false',
      'spawn-protection=0',
      'generate-structures=false',
      'spawn-monsters=false',
      'view-distance=4',
      'simulation-distance=4',
      'max-tick-time=-1',
      'server-ip=127.0.0.1',
      `server-port=${port}`,
      'enable-rcon=true',
      `rcon.port=${rconPort}`,
      `rcon.password=${RCON_PASSWORD}`,
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(run, 'user_jvm_args.txt'), `-Xmx${memory}\n`);
}

/**
 * Запуск: ждать «Done» (или падения), RCON-команды, waitFor, stop.
 * → { booted, exited, crashed, bootSec, rconText, waited, scenario }
 * waitFor — { check(run, sec) → true, когда можно останавливать; timeout } — опрос раз в 5 с после команд.
 * scenario — { failFast, failOn } или null: приёмка команд (stand-scenario.mjs), провал с failFast пропускает waitFor.
 */
async function launch({ run, java, nf, timeout, rconPort, commands, waitFor, scenario, saveWorld, onLog }) {
  const out = path.join(run, 'stand.log');
  const fd = fs.openSync(out, 'w');
  const argsFile = path.join('libraries', 'net', 'neoforged', 'neoforge', nf, isWin ? 'win_args.txt' : 'unix_args.txt');
  const child = spawn(java, ['@user_jvm_args.txt', `@${argsFile}`, 'nogui'], {
    cwd: run,
    stdio: ['ignore', fd, fd],
    detached: !isWin,
    windowsHide: true,
  });
  fs.closeSync(fd);
  stopWithProcess(child);
  let exited = false;
  child.on('exit', () => (exited = true));
  const t0 = Date.now();

  let booted = false;
  let crashed = false;
  let seen = 0;
  while (Date.now() - t0 < timeout * 1000) {
    await sleep(2000);
    const size = fs.statSync(out).size;
    if (size > seen) {
      // хвост с запасом: строка могла разорваться на границе
      const back = Math.min(seen, 200);
      const chunk = Buffer.alloc(size - seen + back);
      const rfd = fs.openSync(out, 'r');
      fs.readSync(rfd, chunk, 0, chunk.length, seen - back);
      fs.closeSync(rfd);
      seen = size;
      const s = chunk.toString('utf8');
      if (/Done \([^)]*\)!/.test(s)) {
        booted = true;
        break;
      }
      if (/Crash report saved|Failed to start the minecraft server|Encountered an unexpected exception/.test(s))
        crashed = true;
    }
    if (exited || crashed) break;
  }
  const bootSec = Math.round((Date.now() - t0) / 1000);

  let rconText = '';
  const rconLog = [];
  let report = null;
  if (booted && commands.length) {
    onLog('сервер поднялся, шлю команды');
    const sc = scenario ? createScenario(commands.map(String), scenario) : null;
    let error = null;
    try {
      rconText = await runRcon(rconPort, RCON_PASSWORD, commands.map(String), { ...sc, log: rconLog });
    } catch (e) {
      error = 'RCON: ' + e.message;
      rconText = [rconText, error].filter(Boolean).join('\n');
    }
    if (sc) {
      sc.finish(error);
      report = sc.report();
      if (report.stopped) onLog(`сценарий остановлен на шаге ${report.stopped.n}: ${report.stopped.reason}`);
    }
  }
  let waited = null;
  if (booted && waitFor && report?.stopped) waited = 'skipped';
  else if (booted && waitFor) {
    const w0 = Date.now();
    waited = 'timeout';
    while (Date.now() - w0 < (waitFor.timeout ?? 1800) * 1000) {
      if (exited) {
        waited = 'exited';
        break;
      }
      if (waitFor.check(run, Math.round((Date.now() - w0) / 1000))) {
        waited = 'done';
        break;
      }
      await sleep(5000);
    }
    onLog(`ожидание: ${waited} за ${Math.round((Date.now() - w0) / 1000)} с`);
  }
  let saved = null;
  if (booted && !exited && saveWorld)
    try {
      const log = [];
      await runRcon(rconPort, RCON_PASSWORD, ['save-all flush'], { log });
      saved = log[0]?.reply?.replace(/\s+/g, ' ').trim() || 'нет ответа';
      onLog(`мир сохранён: ${saved}`);
    } catch (e) {
      saved = `save-all flush: ${e.message}`;
    }
  const stopAt = Date.now();
  if (booted && !exited)
    try {
      await runRcon(rconPort, RCON_PASSWORD, ['stop']);
    } catch {
      /* уже не отвечает */
    }
  // Штатный stop сохраняет мир сам; с --save-world ждём его дольше, а убитый сервер — мир неполный
  for (let i = 0; i < (saveWorld ? 120 : 30) && !exited; i++) await sleep(1000);
  const killed = !exited;
  if (killed) killTree(child.pid);
  const stopSec = Math.round((Date.now() - stopAt) / 1000);
  return { booted, exited, crashed, bootSec, rconText, rconLog, waited, scenario: report, saved, killed, stopSec };
}

/**
 * Один прогон за раз: run/ общий (prepare его чистит), порты тоже. Замок — stand.lock с pid процесса node;
 * замок умершего процесса снимается. → функция снятия замка.
 */
function lockStand() {
  const file = path.join(STAND, 'stand.lock');
  fs.mkdirSync(STAND, { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readText(file).trim());
      let alive = false;
      try {
        alive = pid > 0 && pid !== process.pid && process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (alive)
        throw new Error(`Стенд занят другим прогоном (процесс ${pid}, ${file}) — дождитесь его конца и повторите.`);
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error(`Не удалось взять замок стенда ${file}`);
}

/** Последний краш-отчёт в run/ или null */
function lastCrash(run) {
  const dir = path.join(run, 'crash-reports');
  if (!fs.existsSync(dir)) return null;
  return (
    fs
      .readdirSync(dir)
      .map((n) => path.join(dir, n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null
  );
}

/** modId из краш-отчёта загрузки, у которых главный класс есть только на клиенте */
function clientOnlyFailures(run) {
  const crash = lastCrash(run);
  if (!crash) return [];
  const text = readText(crash);
  return [...text.matchAll(/-- Mod loading issue for: (\S+) --([\s\S]*?)(?=\n-- |$)/g)]
    .filter((m) => /invalid dist DEDICATED_SERVER/.test(m[2]))
    .map((m) => m[1]);
}

/**
 * Прогон стенда. → { ok, booted, text } — text по-русски, для человека и агента.
 * commands — RCON-команды после загрузки («sleep N» — пауза), mods — свои jar, overlay — папка поверх run/
 * (как оверлей tfc admin propose: kubejs/…, config/…), keep — оставить world/ прошлого прогона, waitFor — см. launch,
 * failFast / failOn — сценарий с приёмкой (stand-scenario.mjs; включается и строками «!…» / «expect …»): итог в
 * run/scenario.json и в сводке, провал сценария — ok=false.
 */
export async function runStand({
  commands = [],
  mods = [],
  exclude = [],
  include = [],
  overlay = null,
  levelType = 'minecraft:flat',
  keep = false,
  world = null,
  saveWorld = false,
  timeout = 900,
  memory = '6G',
  neoforge = null,
  rconPort = 25616,
  port = 25617,
  cache = PACK_CACHE,
  waitFor = null,
  failFast = false,
  failOn = [],
  onLog = () => {},
} = {}) {
  if (process.env.TFC_STAND_PROFILE) {
    const { standaloneProfile, standaloneArguments, executeStandalone } = await import('./stand-execute.mjs');
    return executeStandalone(
      {
        kind: 'server',
        cache,
        profile: await standaloneProfile(),
        args: standaloneArguments('server', {
          commands,
          mods,
          exclude,
          include,
          overlay,
          levelType,
          keep,
          world,
          saveWorld,
          timeout,
          memory,
          waitFor,
          failFast,
          failOn,
        }),
      },
      { onLog },
    );
  }
  const scenario = scenarioWanted(commands, { failFast, failOn }) ? { failFast, failOn } : null;
  const ver = packVersion(cache);
  const nf = neoforge || neoforgeVersion(ver.loader) || DEFAULT_NF;
  const home = javaHome();
  const java = home ? path.join(home, 'bin', isWin ? 'java.exe' : 'java') : 'java';
  const modsDir = path.join(cache, 'mods');
  if (!fs.existsSync(modsDir)) throw new Error(`нет ${modsDir} — сначала npm run pack:fetch`);
  const unlock = lockStand();
  let server;
  try {
    server = await ensureServer(nf, java, onLog);
  } catch (e) {
    unlock();
    throw e;
  }
  const run = path.join(STAND, 'run');
  // Клиентский мод, который видно только при запуске (главный класс — клиентский), исключаем и запускаем снова
  const found = {};
  let sel;
  let r;
  let racy = false;
  try {
    for (let attempt = 0; ; attempt++) {
      sel = selectMods({ modsDir, extra: mods, exclude, include, skip: found });
      prepare({ run, server, cache, sel, overlay, keep, world, memory, port, rconPort, levelType });
      onLog(`запускаю сервер: модов ${sel.use.length}, исключено ${sel.skipped.length}`);
      r = await launch({ run, java, nf, timeout, rconPort, commands, waitFor, scenario, saveWorld, onLog });
      if (r.booted || attempt >= 4) break;
      const bad = clientOnlyFailures(run).filter((id) => !(id in found));
      if (!bad.length) {
        // гонка параллельной загрузки модов (NPE «unbound value» в реестрах; Create 6.0.10 — PackageStyles пуст при
        // RegisterEvent, ExceptionInInitializerError) — второй запуск обычно проходит
        if (racy || !RACY_LOAD.test(readText(path.join(run, 'logs', 'latest.log')))) break;
        racy = true;
        onLog('ошибка параллельной загрузки модов — запускаю ещё раз');
        continue;
      }
      for (const id of bad) found[id] = 'клиентский главный класс (найден при запуске)';
      onLog(`клиентские моды: ${bad.join(', ')} — исключаю и запускаю снова`);
    }
  } finally {
    unlock();
  }
  const { booted, exited, crashed, bootSec, rconText, rconLog, waited, scenario: report } = r;
  const reportFile = path.join(run, 'scenario.json');
  fs.rmSync(reportFile, { force: true });
  if (report) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  const rep = report ? reportText(report, reportFile) : null;
  // Полный протокол RCON: в сводке длинные ответы укорочены
  const rconFile = path.join(run, 'rcon.txt');
  if (rconText) {
    fs.writeFileSync(rconFile, rconText + '\n');
    fs.writeFileSync(path.join(run, 'rcon.json'), JSON.stringify(rconLog, null, 1) + '\n');
  }
  const own = mods.map((f) => `${path.basename(f)} sha256 ${sha256(f)}`);
  const worldDir = path.join(run, 'world');
  const worldNote = saveWorld
    ? fs.existsSync(path.join(worldDir, 'level.dat')) && booted && !r.killed
      ? `мир сохранён: ${worldDir} (${dirMb(worldDir)} МБ; save-all flush: ${r.saved ?? '—'}; stop за ${r.stopSec} с)`
      : `мир НЕ сохранён: ${!booted ? 'сервер не поднялся' : r.killed ? 'сервер не вышел штатно и убит' : 'нет level.dat'}`
    : null;

  // ------------------------------------------------------------ сводка
  const latest = readText(path.join(run, 'logs', 'latest.log')) || readText(path.join(run, 'stand.log'));
  const kjs = [...latest.matchAll(/Loaded \d+\/\d+ KubeJS (startup|server) scripts[^\n]*/g)].map((m) => m[0]);
  const kjsLast = ['startup', 'server'].map((t) => kjs.filter((l) => l.includes(` ${t} `)).at(-1)).filter(Boolean);
  const kjsErr = ['startup', 'server']
    .map((t) => ({ t, ...errorLines(readText(path.join(run, 'logs', 'kubejs', `${t}.log`)), /\[ERROR\]/, 20) }))
    .filter((e) => e.lines.length);
  const logErr = errorLines(latest, /\/(ERROR|FATAL)\]/, 25);
  const crash = lastCrash(run);
  const text = [
    `Стенд сборки: снимок ${ver.snapshot ?? '?'}, NeoForge ${nf}, ${run}`,
    booted
      ? `сервер загрузился за ${bootSec} с`
      : crashed || exited
        ? `сервер упал при запуске (${bootSec} с)`
        : `сервер не поднялся за ${timeout} с`,
    ...(rep ? [rep.head] : []),
    ...(waited === 'skipped' ? ['ожидание until пропущено: сценарий остановлен'] : []),
    ...(world ? [`мир: копия ${path.resolve(world)}`] : []),
    `моды: ${sel.use.length} на стенде${sel.replaced.length ? `, заменены своими: ${sel.replaced.join(', ')}` : ''}`,
    ...(own.length ? [`свои: ${own.join(', ')}`] : []),
    ...(Object.keys(found).length
      ? [
          `клиентские, найдены при запуске (добавьте в scripts/pack-stand-client.json): ${Object.keys(found).join(', ')}`,
        ]
      : []),
    `исключены (${sel.skipped.length}): ` +
      sel.skipped.map((m) => `${m.ids[0] ?? path.basename(m.file)} — ${m.why}`).join('; '),
    'KubeJS:',
    ...(kjsLast.length ? kjsLast.map((l) => '  ' + l) : ['  итоговых строк «Loaded N/N KubeJS … scripts» нет']),
    ...kjsErr.flatMap((e) => [
      `  ошибки ${e.t} (logs/kubejs/${e.t}.log):`,
      ...e.lines.map((l) => '    ' + l),
      ...(e.more ? [`    … ещё ${e.more}`] : []),
    ]),
    `RCON ${rconPort}${rconText ? ` (полностью: ${rconFile})` : ''}:`,
    ...(rconText ? shortRcon(rconText).map((l) => '  ' + l) : ['  (команд не было)']),
    ...(worldNote ? [worldNote] : []),
    logErr.lines.length ? 'Ошибки latest.log (без повторов):' : 'Ошибок в latest.log нет.',
    ...logErr.lines.map((l) => '  ' + l),
    ...(logErr.more ? [`  … ещё ${logErr.more}`] : []),
    ...(logErr.noise ? [`  (+ ${logErr.noise} строк шума выделенного сервера: клиентские классы, AT)`] : []),
    ...(crash ? [`Краш: ${crash} (log_analyze path=${crash})`] : []),
    `Лог: ${path.join(run, 'logs', 'latest.log')} (log_analyze path=…)`,
    ...(rep ? rep.tail : []),
  ].join('\n');
  const savedOk = !saveWorld || (worldNote ?? '').startsWith('мир сохранён');
  return { ok: booted && !crash && (!report || report.ok) && savedOk, booted, waited, run, scenario: report, text };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const many = (f) => argv.flatMap((a, i) => (a === f && argv[i + 1] ? [argv[i + 1]] : []));
  const one = (f) => many(f).at(-1);
  const opts = {
    commands: many('--cmd'),
    mods: many('--mod'),
    exclude: many('--exclude'),
    include: many('--include'),
    overlay: one('--overlay') ?? null,
    levelType: one('--level-type') ?? 'minecraft:flat',
    ...(one('--port') ? { port: Number(one('--port')), rconPort: Number(one('--port')) + 1 } : {}),
    keep: argv.includes('--keep'),
    world: one('--world') ?? null,
    saveWorld: argv.includes('--save-world'),
    timeout: Number(one('--timeout') ?? 900),
    memory: one('--memory') ?? '6G',
    neoforge: one('--neoforge') ?? null,
    failFast: argv.includes('--fail-fast'),
    failOn: many('--fail-on'),
    // --until <regex>: после команд ждать его в --until-file (logs/kubejs/server.log) до --until-timeout (1800) с
    ...(one('--until')
      ? {
          waitFor: {
            timeout: Number(one('--until-timeout') ?? 1800),
            pattern: one('--until'),
            file: one('--until-file') ?? 'logs/kubejs/server.log',
            check: (run) =>
              new RegExp(one('--until')).test(
                readText(path.join(run, one('--until-file') ?? 'logs/kubejs/server.log')),
              ),
          },
        }
      : {}),
    onLog: (s) => console.error(s),
  };
  if (argv.includes('--list')) {
    const sel = selectMods(opts);
    console.log(`на стенд: ${sel.use.length}`);
    for (const m of sel.skipped) console.log(`  − ${path.basename(m.file)} (${m.ids.join(', ')}): ${m.why}`);
    for (const f of sel.replaced) console.log(`  ↻ ${f}`);
  } else
    runStand(opts).then(
      (r) => {
        console.log(r.text);
        process.exitCode = r.ok ? 0 : 1;
      },
      (e) => {
        console.error(e.message);
        process.exitCode = 1;
      },
    );
}
