/** Приватное окно. Данные канала публикует его владелец, управление Dot здесь недоступно. */
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gameDisplayAction, hasGameDisplay } from '@tfc/minecraft-stand/display';
import { ownedJvm } from '@tfc/minecraft-stand/scoped-control';
import { runClientOwner } from '@tfc/minecraft-stand/client-owner';
import {
  authority,
  readPlan,
  readPrivate,
  checkLease,
  capacity,
  claim,
  ownsSlot,
  seal,
  requireOwner as check,
  SNAPSHOT,
} from './stand-frontier-guard.mjs';
import { verifyGuiGrant } from './stand-frontier-control.mjs';
import { GUI, readPlayerList } from './stand-frontier-passport.mjs';
import { runFrontierClient } from './stand-frontier-supervisor.mjs';

export function checkPeer(grant, peer, now = Date.now()) {
  if (!peer?.dotReady) throw new Error('unsupported: Windows B недоступен');
  check(
    peer.run === grant.run &&
      peer.lease === grant.lease &&
      peer.actor === grant.actor &&
      peer.ref === grant.ref &&
      peer.generation === grant.generation &&
      peer.client === GUI.player &&
      peer.guestActive === true &&
      peer.peerManifest === GUI.guiManifest &&
      peer.channelPrivate === true &&
      peer.channelUntil <= grant.until &&
      peer.channelUntil > now &&
      Number.isSafeInteger(peer.observedAt) &&
      peer.observedAt <= now &&
      peer.observedAt >= now - 15000 &&
      peer.observedAt >= grant.generation &&
      Number.isInteger(grant.port) &&
      grant.port >= 1024 &&
      grant.port <= 65535 &&
      peer.port === grant.port &&
      peer.hostA === grant.hostA &&
      peer.hostB === grant.hostB &&
      peer.hostA !== peer.hostB &&
      peer.closed !== true,
  );
}

function singleWindow(display, pid) {
  const read = (file, args) =>
    execFileSync('/usr/bin/' + file, args, {
      env: { ...display.env, LANG: 'C' },
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 65536,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const windows = [
    ...read('xwininfo', ['-root', '-tree']).matchAll(/^\s*(0x[a-f0-9]+)\s+"[^"]*"[^\n]*?\s(\d+)x(\d+)\+?/gim),
  ].filter(([, , w, h]) => +w >= 320 && +h >= 200);
  check(windows.length === 1);
  const win = windows[0];
  const prop = read('xprop', ['-id', win[1], '_NET_WM_PID']);
  check(Number(prop.match(/^_NET_WM_PID\(CARDINAL\) = (\d+)\s*$/)?.[1]) === pid);
  return { id: win[1], width: +win[2], height: +win[3] };
}

export async function runAssignedClient(root, queueRoot, id) {
  const plan = readPlan(root, 'worker-owner.json');
  check(plan.enabled === true && plan.queueRoot === queueRoot && typeof plan.actor === 'string');
  return runClientOwner({
    root: queueRoot,
    id,
    ref: plan.ref,
    actor: plan.actor,
    client: GUI.player,
    async run(ref, options, lease, validate) {
      const { grant: g, token, active } = authority(root, 'guiA');
      checkLease(lease, g);
      check(g.run === id && g.ref === ref.sha256 && g.client === GUI.player && g.actor === plan.actor);
      checkPeer(g, readPlan(root, 'channel.json'));
      const checksums = readPrivate(root, 'player.sha256');
      readPlayerList(checksums);
      const job = await options.store.json(ref);
      check(job.steps.length === 1 && job.steps[0].backend === 'minecraft-client' && job.steps[0].id === plan.stepId);
      const [width, height] = job.steps[0].client.size ?? [1280, 720];
      const memory = capacity(job.resources.memoryMiB + 1024);
      const owned = () => validate() && active() && ownsSlot(root, id, process.ppid) && memory();
      let client, screen, java, window, revoke;
      const context = () => {
        check(owned());
        const peer = readPlan(root, 'channel.json');
        checkPeer(g, peer);
        if (client) {
          check(hasGameDisplay(screen, client));
          const current = singleWindow(screen, client.identity.pid);
          check(current.width === width && current.height === height && (!window || current.id === window));
          window = current.id;
        }
        return {
          ...peer,
          width,
          height,
          run: id,
          ref: g.ref,
          actor: g.actor,
          snapshot: SNAPSHOT,
          disposable: true,
          primary: false,
          exclusive: true,
          memoryReserved: true,
          fresh: true,
          guiManifest: GUI.guiManifest,
          jar: GUI.jar,
          xvfbPrivate: !!client,
          gameOnly: !!window,
          aReady: !!window,
        };
      };
      const slot = {
        owned,
        context,
        bind(child, display, executable) {
          client = ownedJvm(child);
          screen = display;
          java = executable;
          context();
        },
        async releaseKeys() {
          if (client?.current())
            await gameDisplayAction(screen, java, { type: 'release' }, () => check(hasGameDisplay(screen, client)));
        },
        revokeChannel() {
          return (revoke ??= (async () => {
            seal(root, id + '-close.json', { run: id, lease: g.lease });
            for (let i = 0; i < 50; i++) {
              const ack = readPlan(root, 'channel.json');
              if (ack.run === id && ack.lease === g.lease && ack.closed === true && ack.dotReady === false) return true;
              await delay(100);
            }
            throw new Error('Не подтверждено закрытие канала');
          })());
        },
        restored: () => !client?.current() && !!revoke,
      };
      try {
        verifyGuiGrant(g, context());
        claim(root, g);
        return await runFrontierClient(ref, options, {
          slot,
          queueRoot,
          stepId: plan.stepId,
          grant: g,
          token,
          checksums,
          root,
        });
      } finally {
        await slot.revokeChannel();
      }
    },
  });
}
