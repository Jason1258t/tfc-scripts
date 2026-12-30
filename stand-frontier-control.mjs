/** Политика Frontier для частного супервизора. Сведения о процессах и события поступают только от него. */
import { createHash } from 'node:crypto';
import { GUI } from './stand-frontier-passport.mjs';
import { digest } from '@tfc/minecraft-stand/passport';

const SNAPSHOT = '283e8d5ce472bfddc661acf3f578a41609c4e33fc132500b810df41dc1fe3029';
const DISK = '4997f7d13c6752a26b27ab93d8253349b26fe2759a1d3b8722b22e19fe00e18a';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const A = '9b912dab-b4c9-32d7-a2e8-6e6d9e13e189';
const B = '6b95ceaa-ced7-39c1-9d1a-0c1bc9fc0fb3';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const methods = (host, list) => list.every((k) => typeof host?.[k] === 'function');
function check(value) {
  if (!value) throw new Error('Нет подтверждения изолированного сценария Frontier');
}
function isolated(grant, state) {
  check(
    state.run === grant.run &&
      state.actor === grant.actor &&
      state.ref === grant.ref &&
      state.snapshot === SNAPSHOT &&
      state.disposable === true &&
      state.primary === false &&
      state.exclusive === true &&
      state.publicPort === false &&
      state.verifiedFiles === true &&
      state.memoryReserved === true &&
      state.fresh === true,
  );
}
function guiInput(input, width, height) {
  check(input && Object.getPrototypeOf(input) === Object.prototype);
  if (input.type === 'tap')
    check(
      Object.keys(input).length === 3 &&
        [
          'W',
          'A',
          'S',
          'D',
          'E',
          'F9',
          'SPACE',
          'ESCAPE',
          'SHIFT',
          '1',
          '2',
          '3',
          '4',
          '5',
          '6',
          '7',
          '8',
          '9',
        ].includes(input.key) &&
        Number.isInteger(input.ms) &&
        input.ms > 0 &&
        input.ms <= 500,
    );
  else
    check(
      Object.keys(input).length === 4 &&
        input.type === 'mouse' &&
        ['left', 'right', 'move'].includes(input.button) &&
        Number.isInteger(input.x) &&
        input.x >= 0 &&
        input.x < width &&
        Number.isInteger(input.y) &&
        input.y >= 0 &&
        input.y < height,
    );
}

export function verifyGuiGrant(grant, s) {
  isolated(grant, s);
  check(
    grant.approved === true &&
      grant.kind === 'guiA' &&
      grant.guiManifest === GUI.guiManifest &&
      grant.jar === GUI.jar &&
      grant.passport === GUI.passport &&
      s.guiManifest === GUI.guiManifest &&
      s.peerManifest === GUI.guiManifest &&
      s.jar === GUI.jar &&
      s.mode === 'survival' &&
      s.op === false &&
      s.commands === false &&
      s.devtest === false &&
      s.guide === 'GUIDE01' &&
      s.a === A &&
      s.b === B &&
      s.hostA &&
      s.hostB &&
      s.hostA !== s.hostB &&
      s.dotReady === true &&
      s.channelPrivate === true &&
      s.channelUntil <= grant.until &&
      s.channelUntil > Date.now() &&
      digest(s.allowed) === digest([A, B]) &&
      Number.isInteger(s.width) &&
      s.width > 0 &&
      s.width <= 3840 &&
      Number.isInteger(s.height) &&
      s.height > 0 &&
      s.height <= 2160,
  );
}

export function guiProfile() {
  let grant, identity;
  function verify(host) {
    const s = host.context();
    verifyGuiGrant(grant, s);
    check(
      s.xvfbPrivate === true &&
        s.gameOnly === true &&
        s.aReady === true &&
        s.displayId &&
        host.client.current() &&
        digest([s.displayId, host.client.identity, s.width, s.height]) === identity,
    );
    return s;
  }
  return {
    watch: verify,
    supported: (h) => methods(h, ['context', 'frame', 'input', 'releaseKeys']) && methods(h.client, ['current']),
    validate(g, h) {
      grant = g;
      check(g.kind === 'guiA' && g.approved === true);
      const s = h.context();
      identity = digest([s.displayId, h.client.identity, s.width, s.height]);
      verify(h);
    },
    check(op, h) {
      const s = verify(h);
      if (op.action === 'input') guiInput(op.input, s.width, s.height);
      else check(op.action === 'frame' && op.input === undefined);
    },
    async perform(op, h, active) {
      verify(h);
      if (op.action === 'input') {
        try {
          await h.input(op.input, () => {
            active();
            verify(h);
          });
        } finally {
          await h.releaseKeys();
        }
        active();
        verify(h);
        return { accepted: true };
      }
      const bytes = await h.frame(() => {
        active();
        verify(h);
      });
      active();
      verify(h);
      check(
        Buffer.isBuffer(bytes) &&
          bytes.length <= 2097152 &&
          bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
      );
      return { sha256: sha(bytes), png: bytes.toString('base64') };
    },
  };
}

// Совпадает с VisitorIdentity.marker для контрольной позиции. Идентификаторы seed 075d уже использованы.
const previous = new Set([
  '752d1e6b-1f0e-4ecc-894e-4e26fe889273',
  'ad3c4819-1a2c-4eb3-8562-69377d17fd90',
  '6f481d10-06a1-45c8-bac9-731bfb3f6352',
  '5d4f1900-a612-4a48-908e-14241a536895',
  '05f0f82a-e1b8-4c55-8558-5ee3d915c84c',
  'f638fbe6-eda9-4fc3-bcbf-79654d3c8322',
]);
export function visitorMarker(id) {
  const pos = (3202n << 38n) | (3207n << 12n) | 200n;
  const uuid = createHash('md5')
    .update(`minecraft:overworld|${pos}|00000000-0000-04ae-0000-000000000001|${id}`)
    .digest();
  uuid[6] = (uuid[6] & 15) | 48;
  uuid[8] = (uuid[8] & 63) | 128;
  return 'frontier:visitor/' + uuid.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function group(rows) {
  const stalls = new Set();
  check(rows.length === 6);
  const ids = rows.map((line, i) => {
    const m =
      /^id=([0-9a-f-]+) marker=frontier:visitor\/([0-9a-f-]+) stall=(null|BlockPos\{x=-?\d+, y=-?\d+, z=-?\d+\}) leave=(\d+)$/.exec(
        line,
      );
    check(m && UUID.test(m[1]) && UUID.test(m[2]) && i < 3 === (m[3] !== 'null'));
    check(!previous.has(m[1]) && visitorMarker(m[1]) === 'frontier:visitor/' + m[2] && +m[4] > 0);
    if (i < 3) stalls.add(m[3]);
    return { id: m[1], marker: 'frontier:visitor/' + m[2] };
  });
  check(stalls.size === 3 && new Set(ids.map((x) => x.id)).size === 6 && new Set(ids.map((x) => x.marker)).size === 6);
  return ids;
}

// Возвращаются только полные строки прямого stdout этой JVM с начала команды, без эха консоли.
function lines(raw) {
  check(Array.isArray(raw) && raw.length > 0 && raw.length <= 16);
  return raw.map((line) => {
    check(
      typeof line === 'string' &&
        line.startsWith('FRONTIER VISIT18 ') &&
        !/[\r\n]/.test(line) &&
        !line.includes('ASSERTFAIL'),
    );
    return line.slice('FRONTIER VISIT18 '.length);
  });
}

export function recoveryProfile() {
  let grant,
    child,
    world,
    cohort,
    npcIds,
    target,
    proc,
    phase = 'prepare',
    pid;
  function context(h) {
    const s = h.context();
    isolated(grant, s);
    check(
      s.outsideQueue === true &&
        s.privateNetwork === true &&
        s.worldIdentity === world &&
        s.players === 0 &&
        s.main === '6f4fc86bc01ea028d1e330d925afafdc383ac7c8c206068298c0dfe91e291f41' &&
        s.devtest === '646704418f804f9ee1ba90a38389efb7e55cd38ef2e0be4b67f0047dc48aa1bd',
    );
    return s;
  }
  function current(h) {
    check(context(h).property === true && h.child === child && digest(child.identity) === pid && child.current());
  }
  async function probe(h, action, active) {
    active();
    current(h);
    const rows = lines(
      await h.probe(action, () => {
        active();
        current(h);
      }),
    );
    active();
    current(h);
    return rows;
  }
  return {
    watch: context,
    supported: (h) =>
      methods(h, ['context', 'probe', 'restart', 'recoveries', 'filesReleased']) &&
      methods(h.child, ['current', 'interruptOnce', 'interrupted']),
    validate(g, h) {
      grant = g;
      check(
        g.kind === 'disposable' &&
          UUID.test(g.run) &&
          g.run[14] === '4' &&
          g.approved === true &&
          g.diskAccepted === true &&
          Buffer.isBuffer(h.disk) &&
          sha(h.disk) === DISK,
      );
      world = h.context().worldIdentity;
      child = h.child;
      check(world && child.identity.pid > 1 && child.identity.boot && child.identity.start);
      pid = digest(child.identity);
      current(h);
    },
    check(op, h) {
      check(op.action === phase && op.input === undefined);
      if (phase === 'recover') check(child.interrupted() && h.filesReleased() === true);
      else current(h);
    },
    async perform(op, h, active, witness) {
      if (op.action === 'prepare') {
        const load = await probe(h, 'load', active);
        check(load.length === 1 && /^load fixtureTickets=1 tick=\d+$/.test(load[0]));
        const baseline = await probe(h, 'baseline', active);
        check(baseline.length === 1 && /^baseline npc=0 tick=\d+$/.test(baseline[0]));
        const six = await probe(h, 'six', active);
        check(six.length === 7 && /^six npc=6 traders=3 guests=3 claims=3 players=0 tick=\d+$/.test(six[6]));
        cohort = six.slice(0, 6);
        const groupIds = group(cohort);
        target = groupIds[0];
        npcIds = groupIds.map((item) => item.id);
        const saved = await probe(h, 'checkpoint', active);
        const m = /^checkpoint flushed=6 process=([0-9a-f-]+) target=([0-9a-f-]+) tick=\d+$/.exec(saved[7]);
        check(
          saved.length === 8 &&
            digest(saved.slice(0, 6)) === digest(cohort) &&
            m &&
            UUID.test(m[1]) &&
            m[2] === target.id,
        );
        const ticks = [load[0], baseline[0], six[6], saved[7]].map((line) => Number(line.split('tick=')[1]));
        check(ticks.every(Number.isSafeInteger) && ticks[0] < ticks[1] && ticks[1] <= ticks[2] && ticks[2] <= ticks[3]);
        proc = m[1];
        check(!npcIds.includes(proc));
        check(saved[6] === `disk rows=6 retiring=0 process=${proc} target=none`);
        phase = 'interrupt';
        return { cohort, proc, target, identity: child.identity, checkpoint: saved[7] };
      }
      if (op.action === 'interrupt') {
        // Отсчёт начинаем до команды. Задержка канала может только сократить окно.
        const start = performance.now();
        const rows = await probe(h, 'interrupt', active);
        check(
          rows.length === 8 &&
            digest(rows.slice(0, 6)) === digest(cohort) &&
            rows[6] === `disk rows=6 retiring=1 process=${proc} target=${target.id}` &&
            rows[7] === `CRASH_READY process=${proc} trader=${target.id} marker=${target.marker}`,
        );
        witness({ identity: child.identity, rows, elapsedMs: performance.now() - start });
        active();
        current(h);
        check(performance.now() - start < 8000);
        child.interruptOnce(start + 8000);
        phase = 'recover';
        return { identity: child.identity, proof: rows.slice(6), requested: true };
      }
      check(phase === 'recover' && child.interrupted() && h.filesReleased() === true);
      context(h);
      active();
      const restarted = await h.restart();
      function verify() {
        active();
        check(
          context(h).property === false &&
            restarted === h.child &&
            restarted !== child &&
            digest(restarted.identity) !== pid &&
            restarted.current() &&
            h.context().recreated === false,
        );
      }
      verify();
      const evidence = await h.recoveries(verify);
      verify();
      const rows = lines(evidence.rows);
      check(rows.length === 2 && evidence.filesVerified === true && evidence.otherFiveVerified === true);
      const matches = rows.map((line) =>
        /^recovered removed=([0-9a-f-]+) kept=5 claims=2 private=kept process=([0-9a-f-]+) tick=(\d+)$/.exec(line),
      );
      check(
        matches.every(
          (m) =>
            m &&
            m[1] === target.id &&
            UUID.test(m[2]) &&
            m[2] !== proc &&
            !npcIds.includes(m[2]) &&
            Number.isSafeInteger(+m[3]),
        ) &&
          matches[0][2] === matches[1][2] &&
          +matches[1][3] - Number(matches[0][3]) >= 200,
      );
      phase = 'finished';
      return { identity: restarted.identity, rows, exit: 'SIGKILL' };
    },
  };
}
