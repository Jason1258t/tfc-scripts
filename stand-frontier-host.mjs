/** Подключение только внутри частного супервизора, создавшего процессы. CLI не создаёт исполнителя. */
import fs from 'node:fs';
import { requireControlSdk } from './stand-control-channel.mjs';
import path from 'node:path';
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
    const read = (data) => {
      partial += data.toString('utf8');
      if (partial.length > 262144) return fail();
      const parts = partial.split(/\r?\n/);
      partial = parts.pop();
      let complete = false;
      for (const line of parts) {
        if (line.includes('ASSERTFAIL')) return fail();
        const match =
          /^\[[^\]]+\] \[Server thread\/INFO\] \[STDOUT\/\]: \[frontier\.devtest\.VisitProbe18:[^\]]+\]: (FRONTIER VISIT18 .+)$/.exec(
            line,
          );
        if (!match) {
          if (line.includes('FRONTIER VISIT18')) return fail();
          continue;
        }
        if (complete || rows.length >= 16) return fail();
        rows.push(match[1]);
        complete = match[1].startsWith('FRONTIER VISIT18 ' + (action === 'interrupt' ? 'CRASH_READY' : action) + ' ');
      }
      if (complete) done(true);
    };
    const timer = setTimeout(fail, action === 'interrupt' ? 7900 : 30000);
    stream.on('data', read);
    stream.once('end', fail);
    current.stdin.once('error', fail);
    current.stdin.write('frontier-visits18 ' + action + '\n');
  });
}

function bindServer(owner, ownedJvm) {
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

  const probe = (action) => visitResponse(current, child, action);
  return {
    get child() {
      return child;
    },
    disk: owner.disk,
    context: () => ({ ...owner.context(), property, worldIdentity: directory(owner.game) }),
    filesReleased: () => owner.filesReleased(),
    async probe(action, verify) {
      if (action === 'baseline') await owner.waitForChunk();
      verify();
      return probe(action);
    },
    async restart() {
      requireHost(child.interrupted() && owner.filesReleased() === true && directory(owner.game) === worldIdentity);
      current = await owner.restartSameWorldWithoutProperty();
      child = bind(current, false);
      property = false;
      return child;
    },
    async recoveries(verify) {
      await owner.waitForChunk();
      verify();
      const first = await probe('recovered');
      await owner.waitTicks(200);
      verify();
      const second = await probe('recovered');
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
      return (await owner.stop()) === true && !processAlive(handle.identity);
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
    Object.defineProperties(host, Object.getOwnPropertyDescriptors(bindServer(owner, ownedJvm)));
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
