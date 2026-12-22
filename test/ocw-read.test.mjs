import test from 'node:test';
import assert from 'node:assert/strict';
import { readServer, readSnapshot, readTasks } from '../ocw-read.mjs';

const deny = () => assert.fail('Недопустимый переход к Pack');
const config = { OCW_API_URL: 'https://example.invalid/', OCW_API_TOKEN: 'fixture' };
test('Прямой маршрут не использует ключ Pack и не принимает неполную конфигурацию', () => {
  assert.equal(
    readServer(() => 42, {}),
    42,
  );
  for (const env of [{ OCW_API_URL: '' }, { OCW_API_TOKEN: 'x' }, { ...config, OCW_API_URL: 'http://example.invalid' }])
    assert.throws(() => readServer(deny, env), /OCW_API_URL/);
});
test('Отказ авторизации не переключает источник снимка', async (t) => {
  Object.assign(process.env, config);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.invalid/dev/worker');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    return new Response(null, { status: 403 });
  });
  assert.equal(await readSnapshot(deny), null);
  assert.equal(fetch.mock.callCount(), 1);
});
test('Очередь и подробности TaskService сохраняют devId, чужой проект отклоняется', async (t) => {
  const srv = readServer(deny, config);
  const task = { id: 'tfc:pack/pack:42', state: 'queued', title: 'тест' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    return Response.json(url.includes('?') ? { tasks: [task] } : task);
  });
  assert.equal((await readTasks(srv, 'tasks?status=queued&order=queue', 'tfc:pack/pack')).tasks[0].id, 42);
  assert.equal((await readTasks(srv, 'tasks/42?notes=1', 'tfc:pack/pack')).task.status, 'queued');
  assert.deepEqual(calls, [
    'https://example.invalid/tasks?state=queued&sort=queued_at',
    'https://example.invalid/tasks/tfc%3Apack%2Fpack%3A42',
  ]);
  await assert.rejects(readTasks(srv, 'tasks/42', 'tfc:pack/other'), /devId/);
});
