import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OCW_FIND_TOOL, OCW_ERRORS_TOOL, OCW_DIAGNOSE_TOOL, OCW_CONTROL_TOOL } from '../mcp-ocw/tools.mjs';
import { WORKER_TOOLS } from '../mcp-dev/worker.mjs';
const id = '11111111-1111-4111-8111-111111111111',
  other = '22222222-2222-4222-8222-222222222222';
test('Прямые чтения используют только снимок и сохраняют идентичность очереди', async (t) => {
  let code = 200,
    local = false;
  const calls = [];
  const api = createServer((req, res) => {
    calls.push(req.url);
    assert.equal(req.url, '/dev/worker');
    assert.equal(req.headers.authorization, 'Bearer fixture-api');
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        worker: {
          publishedAt: Date.now() - 100000,
          current: { queueId: id, project: 'alpha', devId: 42, status: 'running', attempt: { number: 1 } },
          waiting: [{ queueId: other, project: 'beta', devId: 42, status: 'blocked' }],
          history: [
            { queueId: other, devId: 42, number: 1, outcome: 'failed' },
            { queueId: 'tfc:pack/pack:42', devId: 42, outcome: 'failed' },
          ],
        },
      }),
    );
  });
  const daemon = createServer((req, res) => {
    assert.ok(local, 'Недопустимый вызов локального демона или Pack');
    assert.equal(req.url, '/tasks/' + id + '/diagnose');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ task: { id, devId: 42 }, attempts: [] }));
  });
  await Promise.all([
    new Promise((r) => api.listen(0, '127.0.0.1', r)),
    new Promise((r) => daemon.listen(0, '127.0.0.1', r)),
  ]);
  t.after(() => {
    api.close();
    daemon.close();
  });
  const prior = { ...process.env };
  t.after(() => {
    process.env = prior;
  });
  Object.assign(process.env, {
    OCW_API_URL: 'http://127.0.0.1:' + api.address().port,
    OCW_API_TOKEN: 'fixture-api',
    OCW_URL: 'http://127.0.0.1:' + daemon.address().port,
    OCW_TOKEN: 'fixture-local',
    TFC_PACK_URL: 'http://127.0.0.1:' + daemon.address().port,
    TFC_PACK_TOKEN: 'fixture-pack',
  });
  const worker = WORKER_TOOLS.find((t) => t.name === 'worker_diagnose'),
    show = WORKER_TOOLS.find((t) => t.name === 'worker_control');
  const tools = [OCW_FIND_TOOL, OCW_ERRORS_TOOL, OCW_DIAGNOSE_TOOL, OCW_CONTROL_TOOL, worker, show];
  for (const tool of tools) {
    const text = await tool.handler({ id: other, devId: 42, action: 'show' });
    assert.match(text, /снимок устарел/);
    assert.match(text, /Полная история.*недоступны/);
    assert.doesNotMatch(text, /tfc:pack\/pack:42/);
  }
  const found = await OCW_FIND_TOOL.handler({ devId: 42, project: 'alpha' });
  assert.match(found, new RegExp(id));
  assert.doesNotMatch(found, new RegExp(other));
  const errors = await OCW_ERRORS_TOOL.handler({});
  assert.doesNotMatch(errors, new RegExp(id));
  assert.match(errors, new RegExp(other));
  for (const value of ['42', 'tfc:pack/pack:42']) await assert.rejects(worker.handler({ id: value }), /UUID/);
  for (code of [401, 503])
    for (const tool of tools) await assert.rejects(tool.handler({ id, action: 'show' }), /недоступен/);
  await new Promise((r) => api.close(r));
  await assert.rejects(OCW_FIND_TOOL.handler({}), /недоступен/);
  delete process.env.OCW_API_URL;
  delete process.env.OCW_API_TOKEN;
  local = true;
  assert.match(await worker.handler({ id }), /42/);
  assert.ok(calls.every((path) => path === '/dev/worker'));
});
