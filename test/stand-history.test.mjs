import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

test('История через MCP читает только /history, не пересылает секреты и не подменяет отсутствие ответом старого SDK', async (t) => {
  const root = await fs.mkdtemp('/tmp/scripts-history-'),
    socket = root + '/api.sock',
    file = root + '/target.json';
  await fs.writeFile(file, JSON.stringify({ kind: 'local', storeRoot: root, socket, token: 'private-token' }));
  const calls = [];
  const server = createServer(async (req, res) => {
    const q = JSON.parse(Buffer.concat(await req.toArray()));
    calls.push([req.method, req.url, q]);
    res.end(
      JSON.stringify(
        q.key === 'lost'
          ? {
              historyVersion: 1,
              outcome: 'found',
              coverage: 'partial',
              total: 1,
              scopes: [{ source: 'legacy', coverage: 'partial' }],
              jobs: [
                {
                  id: '20261230-100000-abcd',
                  source: 'legacy',
                  submission: 'outcome_unknown',
                  key: 'private-token',
                  env: { token: 'private-token' },
                },
              ],
              cursor: null,
            }
          : { jobs: [], token: 'private-token' },
      ),
    );
  });
  server.listen(socket);
  await once(server, 'listening');
  const child = spawn(process.execPath, ['mcp/server-read.mjs'], {
    env: { ...process.env, TFC_STAND_TARGET: file, TFC_STAND_HISTORY_TARGET: file, TFC_CODE_ONLY: '0' },
  });
  t.after(async () => {
    child.kill();
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const answer = JSON.parse((await lines.next()).value);
    assert.equal(answer.id, id);
    return answer.result;
  }
  await call('initialize');
  assert.ok((await call('tools/list')).tools.some((x) => x.name === 'stand_history'));
  const search = async (args) =>
    JSON.parse((await call('tools/call', { name: 'stand_history', arguments: args })).content[0].text);
  const args = { sources: ['legacy'], key: 'lost' };
  const result = await search(args);
  assert.equal(result.jobs[0].submission, 'outcome_unknown');
  assert.equal(result.coverage, 'partial');
  assert.ok(!JSON.stringify(result).includes('private-token'));
  const old = await search({ key: 'old' });
  assert.equal(old.outcome, 'unknown');
  assert.ok(!JSON.stringify(old).includes('private-token'));
  assert.equal((await search({ cancel: 'id' })).outcome, 'unknown');
  assert.deepEqual(calls, [
    ['POST', '/history', args],
    ['POST', '/history', { key: 'old' }],
  ]);
});
