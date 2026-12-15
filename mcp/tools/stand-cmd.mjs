/**
 * Инструменты MCP: простые команды для работы со стендом/воркером — строки команд stand-queue, ssh, sudo
 * и проверка статуса (что можно сделать, а что может быть проблемой). Не выполняют действия, только строят
 * команды и читают статус существующих заданий. Для home-server через мост отправителя (TFC_STAND_TARGET).
 * Живой ssh к master и sudo не доступны из этого окружения — функции возвращают готовые строки, которые
 * можно скопировать и выполнить на машине с доступом.
 */
import { str, num } from '../fmt.mjs';

const DEFAULT_HOST = 'master@100.109.147.20';
const DEFAULT_ALIAS = '192.168.0.101';
const SSH_FLAGS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `HostKeyAlias=${DEFAULT_ALIAS}`];

/** Экранировать аргумент для вставки в shell-строку. */
const sh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** Флаг со значением или без. */
function flag(name, value) {
  if (value === undefined || value === null) return '';
  if (value === true) return ` --${name}`;
  return ` --${name} ${sh(String(value))}`;
}

/** Массив значений с флагом: --mod a.jar --mod b.jar. */
function listFlag(name, values) {
  if (!Array.isArray(values) || !values.length) return '';
  return values.map((v) => ` --${name} ${sh(String(v))}`).join('');
}

/** Собрать команду stand-queue submit из параметров прогона. Возвращает строку для копирования в терминал. */
function standCommand(a) {
  const kind = String(a.kind ?? 'server');
  if (kind !== 'server' && kind !== 'client') throw new Error('kind: server | client');
  const parts = [`npm run stand-queue -- submit ${kind}`];
  for (const c of a.commands ?? []) parts.push(`--cmd ${sh(String(c))}`);
  parts.push(...listFlag('--mod', a.mods));
  parts.push(...listFlag('--exclude', a.exclude));
  if (a.overlay) parts.push(`--overlay ${sh(String(a.overlay))}`);
  if (a.keep) parts.push(' --keep');
  if (a.timeout !== undefined) parts.push(flag('timeout', a.timeout));
  if (a.memory) parts.push(`--memory ${sh(String(a.memory))}`);
  if (a.levelType) parts.push(`--level-type ${sh(String(a.levelType))}`);
  if (a.failFast) parts.push(' --fail-fast');
  parts.push(...listFlag('--fail-on', a.failOn));
  if (a.world) parts.push(`--world ${sh(String(a.world))}`);
  if (a.shots !== undefined) parts.push(flag('shots', a.shots));
  if (a.interval !== undefined) parts.push(flag('interval', a.interval));
  if (a.settle !== undefined) parts.push(flag('settle', a.settle));
  if (a.load !== undefined) parts.push(flag('load', a.load));
  if (a.ready) parts.push(`--ready ${sh(String(a.ready))}`);
  if (a.ram) parts.push(' --ram');
  parts.push(...listFlag('--game-shots', a.gameShots));
  if (a.scene) parts.push(`--scene ${sh(String(a.scene))}`);
  if (a.note) parts.push(`--note ${sh(String(a.note))}`);
  if (a.wait !== undefined) parts.push(flag('wait', a.wait));
  return parts.join(' ');
}

/** Собрать ssh-команду для доступа к воркеру (только строка, без выполнения). */
function sshCommand(a) {
  const host = String(a.host ?? DEFAULT_HOST);
  const alias = String(a.alias ?? DEFAULT_ALIAS);
  const flags = a.flags ? SSH_FLAGS.map((f) => f.replace(DEFAULT_ALIAS, alias)) : SSH_FLAGS;
  const cmd = String(a.command ?? '');
  const extra = a.extra ? ` ${a.extra}` : '';
  return `ssh ${flags.map(sh).join(' ')}${extra ? ' ' + extra : ''} ${sh(host)} bash -se ${sh(cmd)}`;
}

/** Собрать команду временного sudo доступа (только строка, без выполнения). */
function sudoCommand(a) {
  const user = String(a.user ?? 'root');
  const cmd = String(a.command ?? '');
  if (!cmd) throw new Error('нужен command — команда для sudo');
  const shell = a.shell ? ` --shell=${sh(a.shell)}` : '';
  const login = a.login ? ' --login' : '';
  return `sudo${login}${shell} -u ${sh(user)} ${sh(cmd)}`;
}

/** Проверить статус стенда: можно ли принимать задания, есть ли проблемы. Вызывает stand_jobs. */
export async function standStatus(_a) {
  const { default: mod } = await import('../code-mode-read.mjs');
  const fn = mod.stand_jobs;
  if (!fn) throw new Error('stand_jobs недоступен в code-mode-read');
  return fn({});
}

const TOOLS = [
  {
    name: 'stand_command',
    description:
      'Build a stand-queue submit command line (npm run stand-queue -- submit server|client …) from run parameters. Read-only: returns the string only, does not submit anything. Use stand_submit/stand_wait to actually queue.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['server', 'client'], description: 'server or client stand (default server)' },
        note: str('what the run checks (shown in the queue)'),
        commands: {
          type: 'array',
          items: { type: 'string' },
          description: 'server: RCON commands once up ("sleep N" — pause)',
        },
        mods: { type: 'array', items: { type: 'string' }, description: 'own jar paths' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'mods to drop: modId or file name part' },
        overlay: str('folder copied over the run/game dir'),
        keep: { type: 'boolean', description: 'server: keep world/' },
        timeout: num('max seconds to boot / reach menu or world'),
        memory: str('-Xmx (server 6G, client 8G)'),
        levelType: str('server: level type (minecraft:flat; tfc:overworld)'),
        failFast: { type: 'boolean', description: 'stop on first failure' },
        failOn: { type: 'array', items: { type: 'string' }, description: 'extra reply regexes that count as failure' },
        world: str('client: new[:preset], flat, or local save path with level.dat'),
        shots: num('screenshots'),
        interval: num('seconds between screenshots'),
        settle: num('seconds after ready before first shot'),
        load: num('world loading-screen timeout seconds'),
        ready: str('regex on client.log that means ready'),
        ram: { type: 'boolean', description: 'run from /dev/shm' },
        gameShots: { type: 'array', items: { type: 'string' }, description: 'in-game screenshot prefixes' },
        scene: str('devtest scene name'),
        wait: num('seconds to wait for the result in this call (0 — return the id at once)'),
      },
    },
    handler: standCommand,
  },
  {
    name: 'ssh_command',
    description:
      'Build an ssh command line to the worker host (home-server). Read-only: returns the string only, does not connect. Live ssh to master is not available from this environment — copy the string and run where you have access.',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'ssh host, e.g. master@100.109.147.20 (default from client-stand-remote)',
        },
        alias: { type: 'string', description: 'HostKeyAlias for known_hosts (default 192.168.0.101)' },
        command: str('command to run on the host'),
        extra: str('extra ssh flags appended before the host'),
      },
      required: ['command'],
    },
    handler: sshCommand,
  },
  {
    name: 'sudo_command',
    description:
      'Build a sudo command line for temporary root access. Read-only: returns the string only, does not run anything.',
    inputSchema: {
      type: 'object',
      properties: {
        user: { type: 'string', description: 'target user (default root)' },
        command: str('command to run with sudo'),
        shell: str('shell to run under (--shell)'),
        login: { type: 'boolean', description: 'use --login' },
      },
      required: ['command'],
    },
    handler: sudoCommand,
  },
  {
    name: 'stand_status',
    description:
      'Check the stand state: is it free, what jobs are queued or running, and whether a submission is likely to succeed. Reads the queue via stand_jobs; does not submit anything.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async () => {
      const { default: mod } = await import('../code-mode-read.mjs');
      const fn = mod.stand_jobs;
      if (!fn) throw new Error('stand_jobs недоступен в code-mode-read');
      return fn({});
    },
  },
];

export { TOOLS };
