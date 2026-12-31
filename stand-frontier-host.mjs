/** Подключение только внутри частного супервизора, создавшего процессы. CLI не создаёт исполнителя. */
import fs from 'node:fs';
import { requireControlSdk } from './stand-control-channel.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { guiProfile, recoveryProfile } from './stand-frontier-control.mjs';

function requireHost(ok) {
  if (!ok) throw new Error('unsupported: нет подтверждённого изолированного исполнителя');
}

function directory(game) {
  const world = path.join(game, 'world');
  const key = (file) => {
    const stat = fs.lstatSync(file, { bigint: true });
    requireHost(stat.isDirectory() && fs.realpathSync(file) === file);
    return [stat.dev, stat.ino, stat.birthtimeNs].join('-');
  };
  return key(game) + '/' + key(world);
}

// Команда сообщает итог сначала через VisitProbe18, затем тем же текстом через sendSuccess.
// Серверный ответ никогда не доказывает событие без исходной строки пробы.
const primary =
  /^\[[^\]]+\] \[Server thread\/INFO\] \[STDOUT\/\]: \[frontier\.devtest\.VisitProbe18:[^\]]+\]: (FRONTIER VISIT18 .+)$/;
const server =
  /^\[[^\]]+\] \[Server thread\/INFO\] \[(?:net\.minecraft\.server\.MinecraftServer\/|minecraft\/MinecraftServer)\]: (FRONTIER VISIT18 .+)$/;
function echoOf(line, previous) {
  return (
    previous &&
    /^FRONTIER VISIT18 (?:load|baseline|six|checkpoint|recovered) .+ tick=\d+$/.test(previous) &&
    server.exec(line)?.[1] === previous
  );
}

function primaryRows(rows) {
  const result = [];
  let previous;
  for (const line of rows) {
    requireHost(!line.includes('ASSERTFAIL'));
    if (echoOf(line, previous)) {
      previous = undefined;
      continue;
    }
    const match = primary.exec(line);
    requireHost(match);
    previous = match[1];
    result.push(line);
  }
  return result;
}

// Подписка существует до записи команды, в ответ принимается только stdout данной JVM.
export async function visitResponse(current, child, action) {
  requireHost(['load', 'baseline', 'six', 'checkpoint', 'interrupt', 'recovered'].includes(action) && child.current());
  const stream = current.stdout;
  const rows = [];
  let partial = '';
  return new Promise((resolve, reject) => {
    const done = (ok) => {
      clearTimeout(timer);
      stream.off('data', read);
      stream.off('end', fail);
      current.stdin.off('error', fail);
      if (ok) resolve(rows);
      else reject(new Error('Не получено полное подтверждение JVM'));
    };
    const fail = () => done(false);
    // sendSuccess часто приходит отдельным пакетом уже после исходной строки.
    // Держим подписку до точного эха. CRASH_READY предшествует сну и эха не имеет.
    let complete = false,
      echoSeen = false;
    const read = (data) => {
      partial += data.toString('utf8');
      if (partial.length > 262144) return fail();
      const parts = partial.split(/\r?\n/);
      partial = parts.pop();
      for (const line of parts) {
        if (line.includes('ASSERTFAIL')) return fail();
        if (complete && echoOf(line, rows.at(-1)) && !echoSeen) {
          echoSeen = true;
          continue;
        }
        const match = primary.exec(line);
        if (!match) {
          if (line.includes('FRONTIER VISIT18')) return fail();
          continue;
        }
        if (complete || rows.length >= 16) return fail();
        rows.push(match[1]);
        complete = match[1].startsWith('FRONTIER VISIT18 ' + (action === 'interrupt' ? 'CRASH_READY' : action) + ' ');
      }
      if (complete && (action === 'interrupt' || echoSeen)) done(true);
    };
    const timer = setTimeout(fail, action === 'interrupt' ? 7900 : 30000);
    stream.on('data', read);
    stream.once('end', fail);
    current.stdin.once('error', fail);
    current.stdin.write('frontier-visits18 ' + action + '\n');
  });
}

// Сохраняем именно строки latest. Квитанцию нельзя собрать из отфильтрованного stdout.
export async function saveVisitLog(game, root, run, phase, expected) {
  requireHost(/^[a-f0-9-]{36}$/.test(run) && ['checkpoint', 'first', 'second', 'failed', 'stopped'].includes(phase));
  const { readBounded } = await import('@tfc/minecraft-stand/artifact-v1');
  // Консоль и файл журнала могут записываться в разном порядке.
  // Дожидаемся только публикации уже полученных строк диском, не повторяем команду JVM.
  const deadline = performance.now() + 1000;
  let rows;
  for (;;) {
    const bytes = await readBounded(game, 'logs/latest.log', 64 * 1024 * 1024);
    rows = bytes
      .toString('utf8')
      .split(/\r?\n/)
      .filter((line) => /FRONTIER VISIT18|ASSERTFAIL/.test(line));
    requireHost(rows.length <= 256 && rows.every((line) => Buffer.byteLength(line) <= 4096));
    if (
      phase === 'failed' ||
      phase === 'stopped' ||
      rows.some((line) => line.includes('ASSERTFAIL')) ||
      performance.now() >= deadline ||
      (bytes.at(-1) === 10 && rows.filter((line) => primary.test(line)).length >= expected.length)
    )
      break;
    await delay(25);
  }
  function write(suffix, lines) {
    const fd = fs.openSync(path.join(root, run + '-' + phase + '-' + suffix + '.txt'), 'wx', 0o600);
    try {
      fs.writeFileSync(fd, lines.join('\n') + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  write('raw', rows);
  const originals = primaryRows(rows);
  requireHost(
    originals.length === expected.length && originals.every((line, i) => primary.exec(line)[1] === expected[i]),
  );
  write('latest', originals);
}

function bindServer(owner, ownedJvm, root, run) {
  const worldIdentity = directory(owner.game);
  let current = owner.child;
  function bind(child, property) {
    const handle = ownedJvm(child);
    const args = child.spawnargs.filter((s) => s.startsWith('-Dfrontier.visit18.disposable'));
    requireHost(
      (property ? args.length === 1 && args[0] === '-Dfrontier.visit18.disposable=true' : args.length === 0) &&
        fs.realpathSync('/proc/' + handle.identity.pid + '/cwd') === owner.game &&
        child.stdin?.writable &&
        child.stdout?.readable,
    );
    return handle;
  }
  let child = bind(current, true);
  let property = true;

  let expected = [];
  async function probe(action) {
    try {
      const rows = await visitResponse(current, child, action);
      expected.push(...rows);
      if (action === 'checkpoint' || action === 'interrupt')
        await saveVisitLog(owner.game, root, run, action === 'interrupt' ? 'first' : 'checkpoint', expected);
      if (action === 'checkpoint') await owner.checkpoint?.(expected);
      return rows;
    } catch (e) {
      await saveVisitLog(owner.game, root, run, 'failed', expected).catch(() => {});
      throw e;
    }
  }
  return {
    get child() {
      return child;
    },
    disk: owner.disk,
    async verifyStopped() {
      if (expected.length) await saveVisitLog(owner.game, root, run, 'stopped', expected);
    },
    context: () => ({ ...owner.context(), property, worldIdentity: directory(owner.game) }),
    filesReleased: () => owner.filesReleased(),
    async probe(action, verify) {
      if (action === 'baseline') requireHost((await owner.waitForChunk(200, 200)) === true);
      verify();
      return probe(action);
    },
    async restart() {
      requireHost(child.interrupted() && owner.filesReleased() === true && directory(owner.game) === worldIdentity);
      current = await owner.restartSameWorldWithoutProperty();
      child = bind(current, false);
      property = false;
      expected = [];
      return child;
    },
    async recoveries(verify) {
      requireHost((await owner.waitForChunk(200, 200)) === true);
      verify();
      const first = await probe('recovered');
      await owner.waitTicks(200);
      verify();
      const second = await probe('recovered');
      await saveVisitLog(owner.game, root, run, 'second', expected);
      return {
        rows: [...first, ...second],
        filesVerified: await owner.checkNpcFiles(),
        otherFiveVerified: await owner.checkCohort(),
      };
    },
  };
}

export async function attachFrontierControl({ owner, root, grant, token, preflight = false }) {
  requireHost(
    process.platform === 'linux' &&
      typeof token === 'string' &&
      /^[a-f0-9]{64}$/.test(token) &&
      ['context', 'currentLease', 'owned', 'stop'].every((name) => typeof owner?.[name] === 'function') &&
      ['guiA', 'disposable'].includes(grant?.kind),
  );
  await requireControlSdk();
  const sdk = await import('@tfc/minecraft-stand/scoped-control').catch(() => null);
  requireHost(sdk);
  const { openControl, ownedJvm } = sdk;
  const { serveControl } = await import('@tfc/minecraft-stand/scoped-socket');
  const gui = grant.kind === 'guiA';
  const profile = gui ? guiProfile() : recoveryProfile();
  const { processAlive } = await import('@tfc/minecraft-stand/process-identity');
  const host = {
    currentLease: () => owner.currentLease(),
    owned: () => owner.owned(),
    stop: async () => {
      const handle = gui ? host.client : host.child;
      const ok = (await owner.stop()) === true && !processAlive(handle.identity);
      if (ok && !gui) await host.verifyStopped();
      return ok;
    },
  };
  if (gui) {
    const { gameDisplayAction, hasGameDisplay } = await import('@tfc/minecraft-stand/display');
    const { display, java } = owner;
    const client = ownedJvm(owner.child);
    requireHost(
      hasGameDisplay(display, client) && typeof owner.releaseKeys === 'function' && java === owner.child.spawnfile,
    );
    Object.assign(host, {
      client,
      context: () => {
        requireHost(hasGameDisplay(display, client));
        return { ...owner.context(), displayId: display.display };
      },
      frame: (verify) => gameDisplayAction(display, java, { type: 'frame' }, verify),
      input: (value, verify) => gameDisplayAction(display, java, value, verify),
      releaseKeys: () => owner.releaseKeys(),
    });
  } else {
    requireHost(
      [
        'waitForChunk',
        'waitTicks',
        'checkCohort',
        'checkNpcFiles',
        'filesReleased',
        'restartSameWorldWithoutProperty',
      ].every((k) => typeof owner[k] === 'function'),
    );
    Object.defineProperties(host, Object.getOwnPropertyDescriptors(bindServer(owner, ownedJvm, root, grant.run)));
  }
  const controller = openControl({ root, grant, profile, host, preflight });
  if (preflight) return controller;
  try {
    return await serveControl(root, controller, grant.actor, token);
  } catch (error) {
    await controller.close();
    throw error;
  }
}
