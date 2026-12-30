/** Только локальная служба Linux. Здесь нет маршрута с Mac для запуска служб или создания допусков. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveQueue } from '@tfc/minecraft-stand/queue';
import { requireControlSdk } from './stand-control-channel.mjs';
import { controlRoot } from './stand-frontier-supervisor.mjs';
import { acquireSlot, privateRoot, readPlan, requireOwner as check } from './stand-frontier-guard.mjs';
import { runAssignedClient } from './stand-frontier-client-owner.mjs';
import { startDisposable } from './stand-frontier-disposable.mjs';

export async function ownerMain(args) {
  const root = controlRoot();
  check(process.platform === 'linux');
  await requireControlSdk();
  privateRoot(root);
  if (args.length === 1 && args[0] === 'disposable') return startDisposable(root);
  if (args.length === 1 && args[0] === 'serve') {
    const plan = readPlan(root, 'worker-owner.json');
    check(
      plan.enabled === true &&
        path.isAbsolute(plan.queueRoot) &&
        plan.queueRoot !== root &&
        /^[a-zA-Z0-9._-]{1,64}$/.test(plan.actor) &&
        typeof plan.stepId === 'string' &&
        plan.stepId.length > 0,
    );
    privateRoot(plan.queueRoot);
    const stop = new AbortController();
    const abort = () => stop.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
      return await serveQueue({
        root: plan.queueRoot,
        worker: plan.worker,
        signal: stop.signal,
        clientOwner: { ref: plan.ref, entry: fileURLToPath(import.meta.url) },
        acquireSlot: (id) => acquireSlot(root, id),
      });
    } finally {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    }
  }
  check(args.length === 2 && path.isAbsolute(args[0]) && /^stand-[0-9a-f-]{36}$/.test(args[1]));
  const result = await runAssignedClient(root, args[0], args[1]);
  console.log(JSON.stringify(result));
  if (result.result.verdict !== 'passed') process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await ownerMain(process.argv.slice(2));
  } catch {
    console.error(
      'unsupported: нет подтверждённого окна, профиля или изолированного владельца. Сверьте журнал без повтора.',
    );
    process.exitCode = 1;
  }
}
