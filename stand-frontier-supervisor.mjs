/** Доверенная часть хозяина слота. Никаких путей, процессов и полномочий из CLI. */
import { GUI, verifyPlayerDirectory } from './stand-frontier-passport.mjs';
import { verifyGuiGrant } from './stand-frontier-control.mjs';
import { requireControlSdk } from './stand-control-channel.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { attachFrontierControl } from './stand-frontier-host.mjs';

export const controlRoot = () => path.join(os.homedir(), '.local/state/tfc/frontier');

function check(ok) {
  if (!ok) throw new Error('unsupported: нет отдельного подтверждённого слота Frontier');
}

function leaseFromQueue(queueRoot) {
  const file = path.join(queueRoot, 'dispatch.json');
  check(fs.realpathSync(file) === file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.uid === process.getuid() && stat.isFile() && !(stat.mode & 0o022) && stat.size <= 1048576);
    return JSON.parse(fs.readFileSync(fd, 'utf8')).lease;
  } finally {
    fs.closeSync(fd);
  }
}

// Только владелец подтверждённого слота. Клиенту SSH эта функция не предоставляется.
export async function runFrontierClient(ref, options, binding) {
  await requireControlSdk();
  check(process.platform === 'linux' && binding?.grant?.ref === ref?.sha256 && binding?.slot?.owned() === true);
  const hooks = clientSupervisor(binding);
  const { runJob } = await import('@tfc/minecraft-stand/runner');
  return runJob(ref, { ...options, ...hooks });
}

// Вызывается в том же процессе, что и runJob. На запрос остановки возвращаем управление backend.
export function clientSupervisor({ slot, queueRoot, stepId, grant: input, token, checksums, root = controlRoot() }) {
  const grant = structuredClone(input);
  check(grant?.kind === 'guiA' && grant.approved === true && typeof stepId === 'string' && stepId);
  check(
    ['owned', 'context', 'releaseKeys', 'revokeChannel', 'restored'].every(
      (name) => typeof slot?.[name] === 'function',
    ),
  );
  let verifiedGame,
    used = false;
  async function prepareClient({ game, step, ref, signal }) {
    check(
      !used &&
        process.platform === 'linux' &&
        step.id === stepId &&
        ref === grant.ref &&
        step.client?.version === GUI.version &&
        !step.client.quickPlay &&
        !step.client.args?.length &&
        !step.launch?.jvmArgs?.length &&
        !step.world &&
        !step.env &&
        /^[a-f0-9]{64}$/.test(token),
    );
    used = true;
    await requireControlSdk();
    const guard = () => {
      signal.throwIfAborted();
      const lease = leaseFromQueue(queueRoot);
      check(
        lease?.id === grant.lease &&
          lease.job === grant.run &&
          lease.ref === ref &&
          lease.actor === grant.actor &&
          lease.client === GUI.player &&
          grant.client === GUI.player &&
          lease.since === grant.generation &&
          lease.since > 0 &&
          lease.openedAt >= lease.since &&
          lease.openedAt <= Date.now() &&
          !lease.closing &&
          lease.until >= grant.until &&
          grant.until > Date.now() &&
          slot.owned() === true,
      );
      const state = slot.context();
      verifyGuiGrant(grant, state);
      const [width, height] = step.client.size ?? [1280, 720];
      check(width === state.width && height === state.height);
    };
    guard();
    await verifyPlayerDirectory(game, checksums, signal);
    guard();
    verifiedGame = game;
    check(Number.isInteger(grant.port) && grant.port >= 1024 && grant.port <= 65535);
    return { player: GUI.player, uuid: GUI.uuid, loopbackPort: grant.port, shortcut: 'key.ftbquests.quests' };
  }
  async function onClientReady({ child, display, java, ref, game, stepId: actual, signal }) {
    check(verifiedGame && verifiedGame === game);
    verifiedGame = undefined;
    check(
      process.platform === 'linux' &&
        actual === stepId &&
        ref === grant.ref &&
        !signal.aborted &&
        fs.realpathSync('/proc/' + child.pid + '/cwd') === game,
    );
    slot.bind(child, display, java);
    const ending = Promise.withResolvers();
    const exited = once(child, 'close');
    const owner = {
      child,
      display,
      java,
      currentLease: () => leaseFromQueue(queueRoot),
      owned: () => !signal.aborted && slot.owned(),
      context: () => slot.context(),
      releaseKeys: () => slot.releaseKeys(),
      async stop() {
        let revoked = false;
        try {
          try {
            await slot.releaseKeys();
          } finally {
            revoked = await slot.revokeChannel();
          }
        } finally {
          ending.resolve();
        }
        await exited;
        return revoked === true && (await slot.restored()) === true;
      },
    };
    let close;
    try {
      await attachFrontierControl({ owner, root, grant, token, preflight: true });
      close = await attachFrontierControl({ owner, root, grant, token });
    } catch (error) {
      await slot.revokeChannel();
      throw error;
    }
    await Promise.race([ending.promise, exited]);
    if (signal.aborted) {
      await close();
      throw new Error('Окно клиента прервано');
    }
    return close;
  }
  return { prepareClient, onClientReady };
}

export function checkServer(game) {
  const file = path.join(game, 'server.properties');
  check(fs.realpathSync(file) === file && fs.statSync(file).size < 65536);
  const text = fs.readFileSync(file, 'utf8');
  // Только канонический файл отдельного сервера. Не интерпретировать экранированные ключи.
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-z0-9.-]+)=(.*)$/.exec(line);
    check(match && !values.has(match[1]) && !line.endsWith('\\'));
    values.set(match[1], match[2]);
  }
  check(
    values.get('level-name') === 'world' &&
      values.get('server-ip') === '127.0.0.1' &&
      ['enable-rcon', 'enable-query'].every((key) => values.get(key) === 'false'),
  );
  return values;
}

// Для отдельного процесса вне очереди. Первый запуск создаёт сам владелец, повторно применяется тот же план.
export async function superviseDisposable({
  slot,
  child,
  game,
  disk,
  grant,
  token,
  root = controlRoot(),
  preflight = false,
}) {
  check(
    process.platform === 'linux' &&
      grant?.kind === 'disposable' &&
      grant.approved === true &&
      grant.diskAccepted === true &&
      slot.owned() === true &&
      fs.realpathSync(game) === game &&
      [
        'context',
        'currentLease',
        'waitTicks',
        'waitForChunk',
        'checkCohort',
        'checkNpcFiles',
        'filesReleased',
        'restartSameWorldWithoutProperty',
        'restored',
      ].every((name) => typeof slot[name] === 'function'),
  );
  checkServer(game);
  let current = child;
  const owner = {
    child,
    game,
    disk,
    checkpoint: slot.checkpoint?.bind(slot),
    owned: () => slot.owned(),
    context: () => slot.context(),
    currentLease: () => slot.currentLease(),
    waitTicks: (n) => slot.waitTicks(n),
    waitForChunk: (x, z) => slot.waitForChunk(x, z),
    checkCohort: () => slot.checkCohort(),
    checkNpcFiles: () => slot.checkNpcFiles(),
    filesReleased: () => slot.filesReleased(),
    async restartSameWorldWithoutProperty() {
      checkServer(game);
      const next = await slot.restartSameWorldWithoutProperty();
      check(
        next !== child && next.spawnfile === child.spawnfile && fs.realpathSync('/proc/' + next.pid + '/cwd') === game,
      );
      current = next;
      return current;
    },
    async stop() {
      if (current.exitCode === null && current.signalCode === null) {
        check(current.stdin.writable);
        const ended = once(current, 'close');
        current.stdin.end('stop\n');
        const [code, signal] = await ended;
        check(code === 0 && !signal);
      }
      return slot.filesReleased() === true && (await slot.restored()) === true;
    },
  };
  return attachFrontierControl({ owner, root, grant, token, preflight });
}
