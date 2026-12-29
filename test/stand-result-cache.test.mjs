import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import http from 'node:http';
import * as bridge from '../stand-bridge.mjs';
import { fileURLToPath } from 'node:url';
import {
  legacyLogAliases,
  resultRsyncFilters,
  resultFileSelected,
  effectiveResultOptions,
  copyEvidenceFile,
} from '../stand-result-cache.mjs';
import { planStandRetention, applyStandRetention, restoreStandRetention } from '../stand-cache-retention.mjs';
import { pullGraphResult } from '../stand-result-transport.mjs';
import { judgeStep } from '../addon-stand.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-result-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (dir, rel, content) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const text = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
async function fixture(dir, id) {
  put(dir, 'result.json', JSON.stringify({ verdict: 'passed', tfcJob: id, runId: 'fixture' }));
  put(dir, 'passport.json', '{"contract":true,"runId":"fixture"}');
  put(dir, 'summary.txt', 'Приёмка: ПРОЙДЕНА');
  put(dir, 'rcon.txt', 'command: OK');
  put(dir, 'scenario.json', '{}');
  put(dir, 'network-isolation.json', '{}');
  put(dir, 'logs/latest.log', 'exact latest\n');
  put(dir, 'logs/debug.log', 'verbose debug\n');
  put(dir, 'logs/kubejs/server.log', 'KubeJS log\n');
  put(dir, 'world/level.dat', 'save bytes');
  put(dir, 'screenshots/scene.png', 'png bytes');
  put(dir, 'menu-01.png', 'png bytes');
  await legacyLogAliases(dir);
}

test('rsync compact/failure/acceptance policy and compatibility aliases without duplicate bytes', async (t) => {
  const dir = root(t),
    source = path.join(dir, 'source');
  await fixture(source, 'fixture');
  const rsync = (name, opts, layout) => {
    const dst = path.join(dir, name);
    fs.mkdirSync(dst);
    execFileSync('rsync', ['-a', ...resultRsyncFilters(opts, layout), `${source}/`, `${dst}/`]);
    return dst;
  };
  assert.equal(fs.readlinkSync(path.join(source, 'latest.log')), 'logs/latest.log');
  assert.equal(fs.readlinkSync(path.join(source, 'debug.log')), 'logs/debug.log');
  assert.equal(fs.readlinkSync(path.join(source, 'kubejs')), 'logs/kubejs');
  const success = { state: 'done', ok: true };
  const compact = rsync('compact', effectiveResultOptions(success, { images: 0 }));
  for (const f of [
    'result.json',
    'passport.json',
    'summary.txt',
    'rcon.txt',
    'scenario.json',
    'network-isolation.json',
  ])
    assert.ok(exists(compact, f), f);
  for (const f of [
    'debug.log',
    'latest.log',
    'logs/debug.log',
    'world/level.dat',
    'screenshots/scene.png',
    'menu-01.png',
  ])
    assert.equal(exists(compact, f), false, f);
  const pics = rsync('pics', effectiveResultOptions(success));
  assert.ok(exists(pics, 'screenshots/scene.png'));
  assert.ok(exists(pics, 'menu-01.png'));
  const saved = rsync('saved-compact', effectiveResultOptions({ ...success, args: ['--save-world'], world: '/remote/world' }));
  assert.equal(exists(saved, 'world/level.dat'), false);
  assert.equal(exists(saved, 'logs/debug.log'), false);
  const acceptance = effectiveResultOptions({ ...success, args: ['--save-world'] }, { resultMode: 'acceptance' });
  assert.ok(resultRsyncFilters(acceptance).includes('--include=/kubejs'));
  assert.ok(resultRsyncFilters(acceptance, 'graph').includes('--include=/*/kubejs'));
  assert.ok(resultFileSelected('server/kubejs', acceptance, 'graph'));
  const accepted = rsync('acceptance', acceptance);
  assert.equal(text(accepted, 'latest.log'), 'exact latest\n');
  assert.equal(text(accepted, 'logs/latest.log'), 'exact latest\n');
  assert.equal(text(accepted, 'kubejs/server.log'), 'KubeJS log\n');
  assert.equal(fs.readlinkSync(path.join(accepted, 'kubejs')), 'logs/kubejs');
  assert.equal(text(accepted, 'world/level.dat'), 'save bytes');
  assert.equal(exists(accepted, 'debug.log'), false);
  const failed = rsync('failure', effectiveResultOptions({ ...success, ok: false }, { images: 0 }));
  assert.ok(exists(failed, 'result.json'));
  assert.equal(exists(failed, 'debug.log'), false);
  assert.equal(exists(failed, 'world/level.dat'), false);
  assert.equal(exists(failed, 'screenshots/scene.png'), false);
  assert.equal(effectiveResultOptions({ state: 'cancelled' }, { resultMode: 'metadata' }).resultMode, 'metadata');
  const full = rsync('full', effectiveResultOptions(success, { resultMode: 'full' }));
  const ev = path.join(dir, 'evidence.log');
  copyEvidenceFile(path.join(full, 'latest.log'), ev);
  assert.equal(fs.readFileSync(ev, 'utf8'), 'exact latest\n');
  fs.writeFileSync(ev, 'independent bytes');
  assert.equal(text(full, 'latest.log'), 'exact latest\n');
  assert.equal(resultFileSelected('server/logs/debug.log', { resultMode: 'compact', images: true }, 'graph'), false);
  assert.equal(
    resultFileSelected('server/screenshots/scene.png', { resultMode: 'compact', images: true }, 'graph'),
    true,
  );
});

test('local graph transport keeps exact receipt, compact then explicit full rehydrates', async (t) => {
  const dir = root(t),
    output = path.join(dir, 'output'),
    dest = path.join(dir, 'dest');
  await fixture(path.join(output, 'server'), 'fixture');
  put(output, 'result.json', '{"verdict":"passed"}');
  const job = { state: 'done', verdict: 'passed', output },
    target = { kind: 'local', socket: '/tmp/unused', storeRoot: '/tmp/unused' };
  await pullGraphResult(target, job, dest, effectiveResultOptions(job, { resultMode: 'metadata' }));
  assert.equal(fs.existsSync(dest), false);
  await pullGraphResult(target, job, dest, effectiveResultOptions(job, { images: 0 }));
  assert.equal(text(dest, 'result.json'), '{"verdict":"passed"}');
  assert.ok(exists(dest, 'server/rcon.txt'));
  assert.equal(exists(dest, 'server/logs/debug.log'), false);
  assert.equal(exists(dest, 'server/world/level.dat'), false);
  await pullGraphResult(target, job, dest, effectiveResultOptions(job, { resultMode: 'full' }));
  assert.equal(text(dest, 'server/logs/debug.log'), 'verbose debug\n');
  assert.equal(fs.readlinkSync(path.join(dest, 'server', 'debug.log')), 'logs/debug.log');
  assert.equal(text(dest, 'server/world/level.dat'), 'save bytes');
});

test('live MCP entrypoint with isolated SSH/rsync fixture uses metadata by default, explicit compact/full', async (t) => {
  const dir = root(t),
    bin = path.join(dir, 'bin'),
    cache = path.join(dir, 'cache'),
    publicDir = path.join(dir, 'public');
  fs.mkdirSync(bin);
  fs.mkdirSync(publicDir);
  const id = '20260101-120000-0001',
    failId = '20260101-120000-0002',
    pendingId = '20260101-120000-0003';
  const remote = path.join(dir, 'remote');
  await fixture(path.join(remote, id), id);
  await fixture(path.join(remote, failId), failId);
  const view = (jobId, state, ok) => ({
    job: {
      id: jobId,
      state,
      ok,
      kind: 'server',
      result: path.join(remote, jobId),
      by: 'fixture',
    },
    reason: state === 'running' ? 'timeout' : 'final',
    events: [],
    summary: 'fixture summary',
    seq: 1,
  });
  const views = put(
    dir,
    'views.json',
    JSON.stringify({
      [id]: view(id, 'done', true),
      [failId]: view(failId, 'done', false),
      [pendingId]: view(pendingId, 'running', false),
    }),
  );
  const actualRsync = execFileSync('which', ['rsync'], {
    encoding: 'utf8',
  }).trim();
  const ssh = put(
    bin,
    'ssh',
    `#!${process.execPath}\nconst a=process.argv.slice(2).join(' ');const v=require(${JSON.stringify(views)});const id=Object.keys(v).find(id=>a.includes(id));if (!id||!a.includes("'wait'"))process.exit(3);console.log(JSON.stringify(v[id]));\n`,
  );
  const rs = put(
    bin,
    'rsync',
    `#!${process.execPath}\nconst args=process.argv.slice(2);let i=args.indexOf('-e');if(i<0)process.exit(3);args.splice(i,2);const src=args.findIndex(a=>a.startsWith('tfc-stand-transfer:'));if(src<0)process.exit(3);const raw=args[src].slice('tfc-stand-transfer:'.length);if(!raw.startsWith("'")||!raw.endsWith("'"))process.exit(3);args[src]=raw.slice(1,-1);if(!args[src].startsWith(${JSON.stringify(remote + '/')}))process.exit(3);const r=require('node:child_process').spawnSync(${JSON.stringify(actualRsync)},args,{stdio:'inherit',env:{...process.env,PATH:${JSON.stringify(process.env.PATH)}}});process.exit(r.status??4);\n`,
  );
  fs.chmodSync(ssh, 0o700);
  fs.chmodSync(rs, 0o700);
  const target = put(dir, 'target.json', '{"kind":"ssh"}');
  const child = spawn(process.execPath, [path.join(repo, 'mcp/server.mjs')], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TFC_STAND_TARGET: target,
      TFC_STAND_RESULTS: cache,
      TFC_PUBLIC_DIR: publicDir,
      TFC_CLIENT_HOST: 'fixture',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const requests = new Map();
  let seq = 0;
  const rl = readline.createInterface({ input: child.stdout });
  t.after(() => rl.close());
  rl.on('line', (line) => {
    const x = JSON.parse(line);
    requests.get(x.id)?.(x);
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq,
        timer = setTimeout(() => reject(new Error(`MCP timeout: ${stderr}`)), 15000);
      requests.set(id, (x) => {
        clearTimeout(timer);
        requests.delete(id);
        if (x.error || x.result?.isError) reject(new Error(JSON.stringify(x)));
        else resolve(x.result);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  await call('initialize');
  const listed = await call('tools/list');
  assert.ok(listed.tools.find((x) => x.name === 'stand_wait').inputSchema.properties.resultMode);
  const wait = (id, args = {}) =>
    call('tools/call', {
      name: 'stand_wait',
      arguments: { id, images: 0, ...args },
    });
  const metadata = await wait(id);
  assert.match(metadata.content[0].text, /Только состояние на стенде/);
  assert.equal(exists(cache, id), false);
  const compact = await wait(id, { resultMode: 'compact' });
  assert.match(compact.content[0].text, /Компактный комплект/);
  assert.ok(exists(cache, `${id}/result.json`));
  assert.equal(exists(cache, `${id}/debug.log`), false);
  assert.equal(exists(cache, `${id}/screenshots/scene.png`), false);
  await wait(id, { resultMode: 'full' });
  assert.equal(text(cache, `${id}/debug.log`), 'verbose debug\n');
  assert.equal(text(cache, `${id}/world/level.dat`), 'save bytes');
  await wait(id);
  assert.equal(text(cache, `${id}/debug.log`), 'verbose debug\n');
  await wait(failId);
  assert.equal(exists(cache, failId), false);
  await wait(failId, { resultMode: 'compact' });
  assert.equal(exists(cache, `${failId}/debug.log`), false);
  await wait(failId, { resultMode: 'full' });
  assert.equal(text(cache, `${failId}/debug.log`), 'verbose debug\n');
  await wait(pendingId);
  assert.equal(exists(cache, pendingId), false);
});

test('retention dry-run, exact archive checks, active/pinned/dependent/unknown protection and restore', async (t) => {
  const dir = root(t),
    cache = path.join(dir, 'cache'),
    archive = path.join(dir, 'archive'),
    addon = path.join(dir, 'addon');
  fs.mkdirSync(cache);
  fs.mkdirSync(archive);
  fs.mkdirSync(addon);
  const ids = ['verified', 'pending', 'pinned', 'dependency', 'wrong', 'unknown', 'recent'].map(
    (_, i) => `20260101-120000-000${i + 1}`,
  );
  for (const [i, id] of ids.entries()) {
    const d = path.join(cache, id);
    await fixture(d, id);
    fs.cpSync(d, path.join(archive, id), {
      recursive: true,
      verbatimSymlinks: true,
    });
    fs.utimesSync(d, new Date(i * 1000), new Date(i * 1000));
  }
  const [verified, pending, pinned, dependency, wrong, unknown, recent] = ids;
  put(cache, `${pinned}/.pin`, 'keep');
  put(archive, `${wrong}/result.json`, 'different receipt');
  put(cache, `${unknown}/passport.json`, '{}');
  fs.utimesSync(path.join(cache, recent), new Date(Date.now() + 1000), new Date(Date.now() + 1000));
  put(addon, 'frozen/candidate.json', JSON.stringify({ jobs: [{ job: dependency }] }));
  const jobs = ids
    .filter((id) => id !== unknown)
    .map((id) => ({
      id,
      state: id === pending ? 'running' : 'done',
      args: [],
    }));
  const options = {
    root: cache,
    archive,
    jobs,
    addonRoot: addon,
    days: 7,
    keep: 1,
    now: Date.now() + 8 * 86400_000,
  };
  put(archive, `${verified}/logs/debug.log`, 'wrong debug bytes');
  assert.ok(!planStandRetention(options).entries.some((x) => x.id === verified && x.path === 'logs/debug.log'));
  put(archive, `${verified}/logs/debug.log`, 'verbose debug\n');
  const plan = planStandRetention(options);
  assert.ok(plan.entries.length > 0);
  assert.ok(plan.entries.every((x) => x.id === verified));
  for (const e of plan.entries) assert.ok(exists(cache, `${e.id}/${e.path}`));
  const raced = await applyStandRetention({
    ...options,
    refreshJobs: async () => jobs.map((j) => (j.id === verified ? { ...j, state: 'running' } : j)),
  });
  assert.equal(raced.removed.length, 0);
  const result = await applyStandRetention({
    ...options,
    refreshJobs: async () => jobs,
  });
  assert.equal(result.removed.length, plan.entries.length);
  for (const e of result.removed) assert.equal(exists(cache, `${e.id}/${e.path}`), false);
  assert.ok(exists(cache, `${verified}/result.json`));
  assert.ok(exists(cache, `${verified}/world/level.dat`));
  for (const id of ids.slice(1)) assert.ok(exists(cache, `${id}/logs/debug.log`), id);
  const restored = restoreStandRetention({
    root: cache,
    archive,
    id: verified,
  });
  assert.equal(restored.restored.length, result.removed.length);
  assert.equal(text(cache, `${verified}/logs/debug.log`), 'verbose debug\n');
  assert.throws(() => planStandRetention({ ...options, jobs: null }), /списка заданий/);
});

test('chain acceptance cannot PASS with missing required evidence', async (t) => {
  const dir = root(t),
    jar = { file: 'fixture.jar', sha256: 'a'.repeat(64) };
  const candidate = { main: jar, devtest: jar },
    step = { kind: 'server', name: 'fixture' },
    job = { state: 'done', ok: true };
  put(dir, 'summary.txt', `сервер загрузился за 1 с\nсвои: ${jar.file} sha256 ${jar.sha256}\n`);
  assert.equal(judgeStep(step, dir, job, candidate).ok, false);
  put(dir, 'latest.log', 'exact latest\n');
  assert.equal(judgeStep(step, dir, job, candidate).ok, true);
  assert.equal(judgeStep(step, dir, { state: 'done' }, candidate).ok, false);
  const required = { ...step, cmd: ['expect OK'], failFast: true };
  put(dir, 'rcon.txt', 'OK');
  assert.equal(judgeStep(required, dir, job, candidate).ok, false);
  put(dir, 'scenario.json', '{"ok":true,"failures":[]}');
  assert.equal(judgeStep(required, dir, job, candidate).ok, true);
});

test('bridge list and metadata wait read worker state without fetching any files or finalizing the receipt', async (t) => {
  const dir = root(t), cache = path.join(dir, 'cache'), socket = path.join(dir, 'bridge.sock');
  const id = '20260101-120000-0001', remoteId = 'stand-a1234567-0000-4000-8000-0123456789ab';
  const record = put(cache, `jobs/${id}/job.json`, JSON.stringify({
    id, standaloneId: remoteId, kind: 'server', state: 'running', sdkSeq: 0, seq: 0,
  }));
  const targetFile = put(dir, 'target.json', JSON.stringify({ kind: 'bridge', socket, token: 'a'.repeat(64) }));
  const restore = { TFC_STAND_TARGET: process.env.TFC_STAND_TARGET, TFC_STAND_RESULTS: process.env.TFC_STAND_RESULTS };
  process.env.TFC_STAND_TARGET = targetFile;
  process.env.TFC_STAND_RESULTS = cache;
  t.after(() => {
    for (const [k,v] of Object.entries(restore)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const called = [];
  const terminal = { id: remoteId, state: 'done', verdict: 'passed' };
  const server = http.createServer((req, res) => {
    called.push(req.url);
    const reply = req.url === '/bridge/jobs' ? { jobs: [terminal], busy: false }
      : req.url === '/bridge/health' ? { ready: true }
      : req.url.startsWith(`/bridge/jobs/${remoteId}/wait?`) ? { job: terminal, reason: 'final', events: [] }
      : req.url.startsWith(`/bridge/jobs/${remoteId}/log?`) ? { available: true, lines: ['remote proof'] }
      : null;
    res.writeHead(reply ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply ?? { error: 'unexpected request' }));
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const list = await bridge.listJobs();
  assert.equal(list.jobs[0].state, 'done');
  assert.equal(list.jobs[0].remoteVerdict, 'passed');
  assert.notEqual(list.jobs[0].ok, true);
  assert.equal(JSON.parse(fs.readFileSync(record)).state, 'running');
  const waited = await bridge.waitJob(id, { timeout: 0, resultMode: 'metadata' });
  assert.equal(waited.view.reason, 'final');
  assert.equal(waited.view.job.remoteVerdict, 'passed');
  assert.equal(waited.local, null);
  assert.equal(waited.resultMode, 'metadata');
  assert.equal(JSON.parse(fs.readFileSync(record)).state, 'running');
  assert.deepEqual((await bridge.jobLog(id, { source: 'latest' })).lines, ['remote proof']);
  assert.equal(exists(cache, id), false);
  assert.equal(called.some((url) => url.includes('/files')), false);
});

test('server TTL retains records/worlds and only retires exact separately archived old verbose logs', async (t) => {
  const dir = root(t), jobsRoot = path.join(dir, 'jobs'), archive = path.join(dir, 'archive'), addonRoot = path.join(dir, 'refs');
  for (const p of [jobsRoot,archive,addonRoot]) fs.mkdirSync(p);
  const ids = ['eligible','parent','active','young','recent'].map((_,i) => `20260101-120000-001${i}`);
  const jobs = [];
  const now = Date.now() + 30*86400_000;
  for (const [i,id] of ids.entries()) {
    const d = path.join(jobsRoot,id),result = path.join(d,'standalone/legacy');
    await fixture(result,id);
    fs.copyFileSync(path.join(result,'result.json'),path.join(d,'result.json'));
    fs.copyFileSync(path.join(result,'passport.json'),path.join(d,'passport.json'));
    put(d,'job.json',JSON.stringify({id}));
    fs.cpSync(d,path.join(archive,id),{recursive:true,verbatimSymlinks:true});
    const state = i === 2 ? 'queued':'done';
    jobs.push({ id,state,result,endedAt: new Date(i === 3 ? now : Date.now()).toISOString(),args: i === 2 ? ['--world-job',ids[1]] : [] });
  }
  const opts = {root:jobsRoot,archive,jobs,addonRoot,days:14,keep:1,layout:'server',now};
  const plan = planStandRetention(opts);
  assert.ok(plan.entries.length > 0);
  assert.ok(plan.entries.every((e)=>e.id===ids[0]));
  assert.ok(plan.entries.some((e)=>e.path==='standalone/legacy/logs/debug.log'));
  assert.equal(exists(jobsRoot,`${ids[0]}/standalone/legacy/logs/debug.log`),true);
  const applied = await applyStandRetention(opts);
  assert.ok(applied.removed.length > 0);
  for(const id of ids) {
    assert.ok(exists(jobsRoot,`${id}/job.json`));
    assert.ok(exists(jobsRoot,`${id}/standalone/legacy/world/level.dat`));
  }
  const restored = restoreStandRetention({root:jobsRoot,archive,id:ids[0],job:jobs[0],layout:'server'});
  assert.ok(restored.restored.length > 0);
  assert.equal(text(jobsRoot,`${ids[0]}/standalone/legacy/logs/debug.log`),'verbose debug\n');
});
