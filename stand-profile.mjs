/** Профиль TFC: прежние аргументы → закрепляемая декларация самостоятельного стенда. Подготовка не запускает игру. */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { modInfo, selectMods } from './pack-stand.mjs';

const FLAT = {
  'minecraft:overworld': {
    type: 'minecraft:overworld',
    generator: {
      type: 'minecraft:flat',
      settings: {
        biome: 'minecraft:plains',
        features: false,
        lakes: false,
        structure_overrides: [],
        layers: [
          { block: 'minecraft:bedrock', height: 1 },
          { block: 'minecraft:dirt', height: 2 },
          { block: 'minecraft:grass_block', height: 1 },
        ],
      },
    },
  },
};

const switches = new Set(['--keep', '--save-world', '--fail-fast', '--ram', '--no-pack']);
const repeated = new Set(['--mod', '--exclude', '--include', '--cmd', '--fail-on', '--game-shots']);
const valued = new Set([
  '--size',
  '--ready',
  '--overlay',
  '--world',
  '--timeout',
  '--memory',
  '--level-type',
  '--until',
  '--until-file',
  '--until-timeout',
  '--scene',
  '--settle',
  '--load',
  '--shots',
  '--interval',
  '--scene-start-timeout',
]);
export function profileArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (switches.has(flag)) args[flag] = true;
    else if (repeated.has(flag)) (args[flag] ??= []).push(argv[++i]);
    else if (valued.has(flag)) args[flag] = argv[++i];
    else throw new Error(`Самостоятельный профиль: неизвестный аргумент ${flag}`);
    if (args[flag] === undefined || (Array.isArray(args[flag]) && args[flag].at(-1) === undefined))
      throw new Error(`Нет значения ${flag}`);
  }
  return args;
}
const number = (value, fallback, min, max, label) => {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${label}: число ${min}…${max}`);
  return n;
};
function memory(value) {
  if (value === undefined) return 8192;
  const match = /^(\d+)([MG])?$/i.exec(String(value));
  if (!match) throw new Error('Память: число с M или G');
  return number(Number(match[1]) * (match[2]?.toUpperCase() === 'G' ? 1024 : 1), 8192, 256, 65536, 'Память');
}
const matchMod = (mod, queries) =>
  queries.some((q) => mod.ids.includes(q) || path.basename(mod.file).toLowerCase().includes(q.toLowerCase()));
const envName = /^[A-Z_][A-Z0-9_]*$/;
const validateEnv = (env) => {
  if (env === undefined || env === null) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('Профиль: env — объект');
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!envName.test(key)) throw new Error(`Профиль: недопустимое имя переменной ${key}`);
    if (typeof value !== 'string' || /[\r\n\0]/.test(value))
      throw new Error(`Профиль: ${key} — строка без перевода строки`);
    out[key] = value;
  }
  return out;
};

/** environment — зарегистрированные по SHA256 Java/Minecraft/loader; runner — identity установленного выпуска. */
export async function tfcProfile({
  kind,
  argv,
  cache,
  environment,
  runner,
  basePack = { directory: cache },
  world = null,
  env,
}) {
  if (!['client', 'server'].includes(kind)) throw new Error('Профиль: client | server');
  const args = profileArgs(argv);
  const envMap = validateEnv(env);
  for (const prefix of args['--game-shots'] ?? [])
    if (!/^[\w.-]+$/.test(prefix)) throw new Error('Префикс снимка — буквы, цифры, . _ -');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tfc-stand-profile-'));
  const candidate = path.join(root, 'candidate');
  try {
    await fs.mkdir(candidate);
    if (envMap && Object.keys(envMap).length)
      await fs.writeFile(path.join(candidate, 'env.json'), JSON.stringify(envMap, null, 2) + '\n');
    const overlay = args['--overlay'];
    if (overlay) await fs.cp(path.resolve(overlay), candidate, { recursive: true });
    const extra = (args['--mod'] ?? []).map((f) => path.resolve(f));
    const own = extra.map(modInfo);
    const ids = new Set(own.flatMap((m) => m.ids));
    const sourceMods = path.join(cache, 'mods');
    const listed = (await fs.readdir(sourceMods))
      .filter((n) => n.endsWith('.jar'))
      .map((n) => modInfo(path.join(sourceMods, n)));
    const sameName = new Set(extra.map((f) => path.basename(f)));
    let removed = listed
      .filter((m) => m.ids.some((id) => ids.has(id)) && !sameName.has(path.basename(m.file)))
      .map((m) => path.basename(m.file));
    if (kind === 'server') {
      const selection = selectMods({
        modsDir: sourceMods,
        extra,
        exclude: args['--exclude'] ?? [],
        include: args['--include'] ?? [],
      });
      removed.push(...selection.skipped.filter((m) => !extra.includes(m.file)).map((m) => path.basename(m.file)));
    } else
      removed.push(
        ...listed
          .filter((m) => matchMod(m, args['--exclude'] ?? []) && !sameName.has(path.basename(m.file)))
          .map((m) => path.basename(m.file)),
      );
    if (extra.length) await fs.mkdir(path.join(candidate, 'mods'), { recursive: true });
    for (const file of extra) await fs.copyFile(file, path.join(candidate, 'mods', path.basename(file)));
    const timeout = number(args['--timeout'], kind === 'client' ? 1500 : 900, 1, 86400, 'Таймаут');
    const step = {
      id: kind,
      kind,
      backend: `minecraft-${kind}`,
      after: [],
      timeoutSeconds: Math.ceil(timeout),
      adapters: [
        { name: 'mods', options: { remove: [...new Set(removed)] } },
        { name: 'fml', options: { maxThreads: 1, disableVersionCheck: true } },
      ],
      checks: [{ id: 'no-crash', type: 'log-absent', text: 'Minecraft has crashed' }],
      artifacts: ['logs'],
      optionalArtifacts: ['crashes'],
    };
    if (envMap && Object.keys(envMap).length) step.env = envMap;
    const nf = environment.loader.version.replace(/^neoforge-/, '');
    if (kind === 'server') {
      step.launch = { args: [`@libraries/net/neoforged/neoforge/${nf}/unix_args.txt`, 'nogui'] };
      step.server = {
        acceptEula: true,
        properties: {
          gamemode: 'creative',
          'level-type': (args['--level-type'] ?? 'minecraft:flat').replace(':', '\\:'),
          'view-distance': 4,
          'simulation-distance': 4,
        },
      };
      step.scenario = { inline: { readyText: 'Done (', stopGraceSeconds: 180 } };
      step.adapters.push({
        name: 'rcon',
        options: {
          commands: args['--cmd'] ?? [],
          failFast: args['--fail-fast'] ?? false,
          failOn: args['--fail-on'] ?? [],
        },
      });
      if (args['--until']) {
        step.adapters.push({
          name: 'await-log',
          options: { file: args['--until-file'] ?? 'logs/kubejs/server.log', pattern: args['--until'] },
        });
        step.timeoutSeconds += Math.ceil(number(args['--until-timeout'], 1800, 1, 86400, 'Ожидание журнала'));
      }
      step.checks.push({ id: 'exit', type: 'process-exit' });
    } else {
      const scene = args['--scene'];
      const requested = world ?? args['--world'];
      step.client = {
        version: `neoforge-${nf}`,
        size: args['--size'] ? args['--size'].split('x').map(Number) : [1280, 720],
        options: { lang: 'ru_ru', renderDistance: 4, simulationDistance: 4, maxFps: 30 },
      };
      step.adapters.push(
        { name: 'voxy' },
        { name: 'fancymenu' },
        { name: 'tfc-client', options: { menu: !requested && !scene, world: Boolean(requested && !scene) } },
      );
      let ready = 'TFC MENU FRAME ';
      if (scene) {
        if (!/^[\w.-]+$/.test(scene)) throw new Error('Недопустимое имя сцены');
        await fs.writeFile(path.join(candidate, 'scene'), scene + '\n');
        ready = `SCENE END PASS ${scene}`;
        const escaped = scene.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        step.checks.push({
          id: 'scene-pass',
          type: 'log-matches',
          pattern: `(?:^|\\s)SCENE END PASS ${escaped}(?:\\s|$)`,
        });
      }
      if (scene && requested) await fs.writeFile(path.join(candidate, 'scene-world'), String(requested) + '\n');
      if (requested) {
        step.client.quickPlay = true;
        if (!scene) ready = 'TFC WORLD FRAME ';
        if (requested === 'flat')
          step.adapters.push({ name: 'world-preset', options: { dimensions: FLAT, gameType: 1 } });
        else if (requested === 'new' || String(requested).startsWith('new:'))
          step.adapters.push({
            name: 'world-preset',
            options: { gameType: 1, ...(String(requested).startsWith('new:') ? { preset: requested.slice(4) } : {}) },
          });
        else {
          const directory = requested;
          if (!directory) throw new Error('Нет сохранённого последнего мира');
          step.world = { input: typeof directory === 'object' ? directory : { directory: path.resolve(directory) } };
        }
      }
      const settle = number(args['--settle'], requested ? 20 : 3, 0, 86400, 'Ожидание кадра');
      const interval = number(args['--interval'], 2, 0, 3600, 'Интервал кадров');
      const count = scene ? 0 : number(args['--shots'], 1, 0, 32, 'Кадры');
      if (!Number.isInteger(count)) throw new Error('Кадры: целое число');
      step.scenario = {
        inline: {
          readyText: ready,
          stopGraceSeconds: 120,
          frames: Array.from({ length: count }, (_, i) => ({
            name: `${requested ? 'world' : 'menu'}-${i + 1}`,
            afterReadySeconds: settle + i * interval,
            minColors: 32,
          })),
          holdSeconds: scene ? 0 : 2,
        },
      };
      if (scene) {
        delete step.scenario.inline.readyText;
        step.scenario.inline.readyPattern = step.checks.find((check) => check.id === 'scene-pass').pattern;
      }
      if (count) step.artifacts.push('frames');
      if (scene || args['--game-shots']?.length) step.optionalArtifacts.push('screenshots');
      if (args['--ready'] && !scene) {
        delete step.scenario.inline.readyText;
        step.scenario.inline.readyPattern = args['--ready'];
      }
      if (args['--ready'] && scene)
        step.checks.push({ id: 'custom-ready', type: 'log-matches', pattern: args['--ready'] });
      if (requested && !scene)
        step.scenario.inline.watch = [
          {
            after: ' logged in with entity id ',
            until: 'TFC WORLD FRAME ',
            timeoutSeconds: number(args['--load'], 300, 1, 86400, 'Появление мира'),
          },
        ];
      if (scene)
        step.scenario.inline.watch = [
          {
            after: requested ? ' logged in with entity id ' : 'ScreenCustomizationLayer registered: title_screen',
            until: 'SCENE START ',
            timeoutSeconds: number(args['--scene-start-timeout'], requested ? 900 : 120, 1, 86400, 'Первый тик сцены'),
          },
        ];
    }
    if (args['--keep']) step.artifacts.push('game');
    const serverWorld = world ?? args['--world'];
    if (serverWorld && kind === 'server') step.world = { input: { directory: path.resolve(serverWorld) } };
    if (args['--save-world']) {
      step.artifacts.push('world');
      step.checks.push({
        id: 'saved-world',
        type: 'file-exists',
        path: kind === 'server' ? 'world/level.dat' : 'saves/stand/level.dat',
      });
    }
    const spec = {
      schemaVersion: 1,
      id: 'tfc-profile',
      runner,
      basePack,
      candidate: { directory: candidate },
      environment,
      resources: {
        memoryMiB: memory(args['--memory'] ?? (kind === 'server' ? '6G' : '8G')),
        capabilities: kind === 'client' ? ['java21', 'display'] : ['java21'],
      },
      limits: { prepareSeconds: 900, totalSeconds: step.timeoutSeconds + 1800, archiveSeconds: 300 },
      steps: [step],
    };
    return {
      spec,
      metadata: {
        kind,
        mods: extra.map((f) => path.basename(f)),
        world: world ?? args['--world'] ?? null,
        scene: args['--scene'] ?? null,
        gameShots: [...(args['--game-shots'] ?? []), ...(args['--scene'] ? [`scene-${args['--scene']}`] : [])],
        env: envMap ?? null,
      },
      cleanup: () => fs.rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}
