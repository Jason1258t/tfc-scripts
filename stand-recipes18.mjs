/** Один именованный выход завершённого задания. Доступ даёт учётная запись закрытого SSH-маршрута. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest } from '@tfc/minecraft-stand/passport';

const ID = /^\d{8}-\d{6}-[a-f0-9]{4}$/;
const FILE = 'logs/frontier-recipes18.jsonl.gz';
const LIMIT = 2097152;
const RUNNER = { version: '0.13.1', sha256: '04051d5b408e4fad9c8c396af001bbc5d81172706f77b10e810c5f856ae2d0ca' };
const MARK = 'FRONTIER RECIPES18 OBSERVED';
const FORMAT =
  /^FRONTIER RECIPES18 OBSERVED recipes=[1-9]\d* items=[1-9]\d* fluids=[1-9]\d* blocks=[1-9]\d* codecErrors=\d+ previewErrors=\d+ size=([1-9]\d{0,6}) sha256=([a-f0-9]{64})$/;
const UNSUPPORTED = 'unsupported: нет доступа к адресному чтению recipes18';
function check(ok) {
  if (!ok) throw new Error('Отказ: не совпали задание, сценарий или свидетельство recipes18');
}

async function sdk() {
  const api = await import('@tfc/minecraft-stand/artifact-v1').catch(() => null);
  if (api?.MAX_ARTIFACT_BYTES !== LIMIT) throw new Error(UNSUPPORTED);
  return api;
}

function observation(text) {
  check(!text.includes('ASSERTFAIL') && text.split(MARK).length === 2);
  const line = text.split(/\r?\n/).find((s) => s.includes(MARK));
  check(
    /^\[[^\r\n]+?\] \[Server thread\/INFO\] \[STDOUT\/\]: \[frontier\.devtest\.MarketRecipes18:[^\]]+\]: $/.test(
      line.slice(0, line.indexOf(MARK)),
    ),
  );
  const observed = line.slice(line.indexOf(MARK));
  const match = FORMAT.exec(observed);
  check(match && Number(match[1]) <= LIMIT);
  return { observed, size: Number(match[1]), sha256: match[2] };
}

// Никаких путей, лимитов, имён пользователей и параметров допуска от клиента.
function authorize(grant) {
  if (
    !grant ||
    grant.uid !== process.getuid() ||
    !Number.isSafeInteger(grant.start) ||
    !Number.isSafeInteger(grant.end) ||
    grant.start > Date.now() ||
    grant.end <= Date.now() ||
    grant.end - grant.start > 3600000 ||
    typeof grant.note !== 'string' ||
    !/^FR18-[A-Za-z0-9_-]{8,100} frontier-recipes18$/.test(grant.note) ||
    !Array.isArray(grant.jars) ||
    new Set(grant.jars).size !== 5 ||
    !grant.jars.every((h) => /^[a-f0-9]{64}$/.test(h))
  )
    throw new Error(UNSUPPORTED);
}

async function bind(root, key, receipt, readBounded) {
  const name = 'recipes18-' + digest(key) + '.json';
  try {
    await fs.writeFile(path.join(root, name), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    check(digest(JSON.parse(await readBounded(root, name, 4096))) === digest(receipt));
  }
}

export async function sourceRecipes(root, args, grant, state = root) {
  const { readBounded, readArtifact } = await sdk();
  authorize(grant);
  if (args.length === 0) {
    const previous = await readBounded(state, 'recipes18-' + digest(grant.note) + '.json', 4096).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const boundId = previous ? JSON.parse(previous).id : null;
    check(boundId === null || ID.test(boundId));
    return {
      version: 1,
      artifact: 'recipes18',
      maxBytes: LIMIT,
      note: grant.note,
      expires: grant.end,
      runner: RUNNER,
      jars: grant.jars,
      boundId,
    };
  }
  const [id, expected] = args;
  check(args.length <= 2 && typeof id === 'string' && ID.test(id));
  const prefix = 'jobs/' + id + '/';
  const base = 'standalone/legacy/';
  const json = async (name) => JSON.parse(await readBounded(root, prefix + name, 32 * 1024 * 1024));
  const job = await json('job.json');
  check(
    job.id === id &&
      job.state === 'done' &&
      job.ok === true &&
      job.code === 0 &&
      job.kind === 'server' &&
      job.runtime?.standalone &&
      job.result === path.join(root, prefix, base.slice(0, -1)) &&
      job.note === grant.note &&
      !job.after &&
      !job.retryOf &&
      !job.world &&
      Date.parse(job.createdAt) >= grant.start &&
      Date.parse(job.endedAt) <= Date.now() &&
      Date.parse(job.endedAt) >= Date.parse(job.createdAt) &&
      job.snapshot.id === '20261117-180033-6dff' &&
      job.snapshot.sha256 === '283e8d5ce472bfddc661acf3f578a41609c4e33fc132500b810df41dc1fe3029',
  );
  const spec = await json('standalone/declaration.json');
  const [step] = spec.steps;
  const rcon = step.adapters.filter((a) => a.name === 'rcon');
  check(
    spec.steps.length === 1 &&
      step.id === 'server' &&
      step.kind === 'server' &&
      step.backend === 'minecraft-server' &&
      !step.world &&
      !step.env &&
      step.artifacts.length === 1 &&
      step.artifacts[0] === 'logs' &&
      step.server.properties['level-type'] === 'minecraft\\:flat' &&
      rcon.length === 1 &&
      ['frontier-recipes18', 'sleep 10\nfrontier-recipes18'].includes(rcon[0].options.commands.join('\n')) &&
      rcon[0].options.commands.at(-1) === 'frontier-recipes18',
  );
  const candidate = await json(base + 'candidate-manifest.json');
  check(
    digest(candidate) === spec.candidate.sha256 &&
      candidate.files.length === 5 &&
      candidate.files.every((f) => /^mods\/[^/]+\.jar$/.test(f.path)) &&
      digest(candidate.files.map((f) => f.sha256).sort()) === digest([...grant.jars].sort()),
  );
  const ref = digest(spec);
  const { job: submitted } = await json('standalone/submitted.json');
  const queue = await json('standalone/results/queue-job.json');
  const key = digest({ directory: path.join(root, prefix, 'standalone'), ref: submitted.ref });
  check(submitted.key === key && queue.key === key);
  const passport = await json(base + 'passport.json');
  check(
    [job.runtime.identity, spec.runner, submitted.worker, queue.worker, passport.worker, passport.runner].every(
      (identity) => identity?.version === RUNNER.version && identity.sha256 === RUNNER.sha256,
    ),
  );
  const result = await json(base + 'result.json');
  const outer = await json('result.json');
  check(
    /^stand-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(queue.id) &&
      submitted.id === queue.id &&
      submitted.ref.sha256 === ref &&
      queue.ref.sha256 === ref &&
      queue.state === 'done' &&
      queue.verdict === 'passed' &&
      queue.runId === result.runId &&
      outer.tfcJob === id &&
      digest({ ...result, tfcJob: id }) === digest(outer) &&
      result.job.sha256 === ref &&
      result.verdict === 'passed' &&
      result.steps.length === 1 &&
      result.steps[0].step === 'server' &&
      result.steps[0].result.verdict === 'passed' &&
      passport.runId === result.runId &&
      passport.job.sha256 === ref &&
      passport.candidate.sha256 === spec.candidate.sha256 &&
      digest(passport) === job.passport.sha256 &&
      digest(passport) === result.inputs.sha256,
  );
  const proof = observation(
    (await readBounded(root, prefix + base + 'logs/latest.log', 64 * 1024 * 1024)).toString('utf8'),
  );
  const receipt = { version: 1, id, workerId: queue.id, runId: result.runId, ref, file: FILE, ...proof };
  const bytes = await readArtifact(root, prefix + base + FILE, proof);
  check(bytes[0] === 31 && bytes[1] === 139 && bytes[2] === 8);
  authorize(grant);
  await bind(state, grant.note, receipt, readBounded);
  if (args.length === 1) return receipt;
  check(expected === digest(receipt));
  authorize(grant);
  return { ...receipt, data: bytes.toString('base64') };
}

export async function receiveRecipes(root, id, request) {
  const { readArtifact, verifyArtifact } = await sdk();
  if (id === undefined) {
    const status = await request(['recipes18']);
    if (
      status.version !== 1 ||
      status.artifact !== 'recipes18' ||
      status.maxBytes !== LIMIT ||
      digest(status.runner) !== digest(RUNNER) ||
      !(status.expires > Date.now())
    )
      throw new Error(UNSUPPORTED);
    return status;
  }
  check(typeof id === 'string' && ID.test(id));
  const receipt = await request(['recipes18', id]);
  const match = typeof receipt.observed === 'string' && FORMAT.exec(receipt.observed);
  check(
    receipt.version === 1 &&
      receipt.id === id &&
      receipt.file === FILE &&
      match &&
      receipt.size === Number(match[1]) &&
      receipt.size <= LIMIT &&
      receipt.sha256 === match[2],
  );
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  check((await fs.lstat(root)).isDirectory());
  const name = id + '-frontier-recipes18.jsonl.gz';
  const local = path.join(root, name);
  try {
    await readArtifact(root, name, receipt);
    return { ...receipt, local, recovered: true };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { data, ...second } = await request(['recipes18', id, digest(receipt)]);
  check(
    digest(second) === digest(receipt) && typeof data === 'string' && data.length === 4 * Math.ceil(receipt.size / 3),
  );
  const bytes = verifyArtifact(Buffer.from(data, 'base64'), receipt);
  const temp = path.join(root, '.recipes18-' + randomUUID());
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await fs.link(temp, local);
  } finally {
    await handle.close();
    await fs.unlink(temp);
  }
  await readArtifact(root, name, receipt);
  return { ...receipt, local, recovered: false };
}
