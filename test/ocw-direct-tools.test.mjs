import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OCW_STATE_TOOL, OCW_QUEUE_TOOL } from '../mcp-ocw/tools.mjs';

test('Direct state и queue читают только OCW, TaskRef и UUID остаются разными источниками', async (t) => {
  const calls = [];
  let fail = false;
  const api = createServer((req, res) => {
    calls.push(req.url);
    assert.equal(req.headers.authorization, 'Bearer fixture-api');
    res.setHeader('Content-Type', 'application/json');
    if (fail) {
      res.writeHead(503);
      res.end('{}');
      return;
    }
    res.end(
      JSON.stringify(
        req.url === '/dev/worker'
          ? {
              worker: {
                host: 'fixture',
                paused: false,
                publishedAt: Date.now(),
                current: null,
                waiting: [{ devId: 42, project: 'other', queueId: 'worker-uuid' }],
              },
            }
          : {
              tasks: [
                {
                  id: 'tfc:pack/pack:42',
                  project: 'pack',
                  state: 'queued',
                  title: 'Карточка',
                  queueId: 'untrusted-uuid',
                },
              ],
            },
      ),
    );
  });
  let local = false;
  const forbidden = createServer((req, res) => {
    assert.ok(local, 'Недопустимый запрос к демону или Pack');
    assert.equal(req.url, '/status');
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        host: 'local-fixture',
        resources: {},
        model: {},
        paused: true,
      }),
    );
  });
  await Promise.all([
    new Promise((r) => api.listen(0, '127.0.0.1', r)),
    new Promise((r) => forbidden.listen(0, '127.0.0.1', r)),
  ]);
  t.after(() => {
    api.close();
    forbidden.close();
  });
  const old = { ...process.env };
  t.after(() => {
    process.env = old;
  });
  Object.assign(process.env, {
    OCW_API_URL: 'http://127.0.0.1:' + api.address().port,
    OCW_API_TOKEN: 'fixture-api',
    OCW_URL: 'http://127.0.0.1:' + forbidden.address().port,
    OCW_TOKEN: 'fixture-local',
    TFC_PACK_URL: 'http://127.0.0.1:' + forbidden.address().port,
    TFC_PACK_TOKEN: 'fixture-pack',
    OCW_TASK_NAMESPACE: 'tfc:pack/pack',
  });
  assert.match(await OCW_STATE_TOOL.handler({}), /прямое чтение/);
  assert.deepEqual(calls, ['/dev/worker']);
  const queue = await OCW_QUEUE_TOOL.handler({});
  assert.match(queue, /taskRef="tfc:pack\/pack:42"/);
  assert.match(queue, /worker-uuid/);
  assert.doesNotMatch(queue, /untrusted-uuid/);
  assert.match(queue, /Соответствие.*не определены/);
  assert.deepEqual(calls.slice(1).sort(), ['/dev/worker', '/tasks?state=queued&sort=queued_at'].sort());
  fail = true;
  await assert.rejects(OCW_STATE_TOOL.handler({}), /Снимок OCW недоступен/);
  assert.match(await OCW_QUEUE_TOOL.handler({}), /TaskService недоступна/);
  delete process.env.OCW_API_TOKEN;
  await assert.rejects(OCW_STATE_TOOL.handler({}), /OCW_API/);
  delete process.env.OCW_API_URL;
  local = true;
  assert.match(await OCW_STATE_TOOL.handler({}), /живой ответ API/);
});
