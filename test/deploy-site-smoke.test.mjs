import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { smokeHttpGet } from '../deploy-site-smoke.mjs';

async function listen(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    server,
    sockets,
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitClosed(closed, ms = 1000) {
  let timer;
  try {
    await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('response connection did not close')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('large streaming response is cancelled and releases the connection', async (t) => {
  let markClosed;
  const closed = new Promise((resolve) => (markClosed = resolve));
  const fixture = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write(Buffer.alloc(2 * 1024 * 1024, 1));
    const interval = setInterval(() => {
      if (!res.destroyed) res.write(Buffer.alloc(64 * 1024, 2));
    }, 2);
    res.on('close', () => {
      clearInterval(interval);
      markClosed();
    });
  });
  t.after(() => fixture.close());

  const result = await smokeHttpGet(fixture.url, 2000);
  assert.deepEqual(result, { ok: true, status: 200, statusText: 'OK' });
  await waitClosed(closed);
});

test('slow unfinished response after headers does not hang', async (t) => {
  let markClosed;
  const closed = new Promise((resolve) => (markClosed = resolve));
  const fixture = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('partial');
    res.on('close', markClosed);
  });
  t.after(() => fixture.close());

  const started = Date.now();
  const result = await smokeHttpGet(fixture.url, 1500);
  assert.deepEqual(result, { ok: true, status: 200, statusText: 'OK' });
  assert.ok(Date.now() - started < 1000, 'unfinished body was not released promptly');
  await waitClosed(closed);
});

test('non-2xx response preserves status metadata and releases body', async (t) => {
  const fixture = await listen((req, res) => {
    res.writeHead(503, 'Service Unavailable', { 'content-type': 'text/plain' });
    res.end('temporarily unavailable');
  });
  t.after(() => fixture.close());

  const result = await smokeHttpGet(fixture.url, 2000);
  assert.deepEqual(result, { ok: false, status: 503, statusText: 'Service Unavailable' });
});

test('timeout rejects when headers never arrive and clears its timer', async (t) => {
  const fixture = await listen(() => {});
  t.after(() => fixture.close());

  const started = Date.now();
  await assert.rejects(smokeHttpGet(fixture.url, 50), (error) => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.ok(Date.now() - started < 1000, 'timeout was not enforced promptly');
});

test('fetch failure rejects normally', async () => {
  const fixture = await listen((req, res) => res.end('ok'));
  const { url } = fixture;
  await fixture.close();

  await assert.rejects(smokeHttpGet(url, 500), (error) => {
    assert.match(String(error.cause?.code ?? error.message), /ECONNREFUSED|fetch failed/);
    return true;
  });
});

test('child process exits promptly after smoke request with long timeout', async () => {
  const helperUrl = new URL('../deploy-site-smoke.mjs', import.meta.url).href;
  const script = `
    import http from 'node:http';
    import { smokeHttpGet } from ${JSON.stringify(helperUrl)};
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write('partial');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const result = await smokeHttpGet('http://127.0.0.1:' + port + '/', 30000);
    console.log(JSON.stringify(result));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    assert.equal(code, 0, `child failed: ${stderr}`);
    assert.deepEqual(JSON.parse(stdout.trim()), { ok: true, status: 200, statusText: 'OK' });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});


test('failed body cancellation aborts the fetch and does not report success', async (t) => {
  const failure = new Error('body cancellation failed');
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      body: { cancel: () => Promise.reject(failure) },
    };
  });
  await assert.rejects(smokeHttpGet('http://127.0.0.1/', 1000), (error) => error === failure);
  assert.equal(signal.aborted, true);
});

test('timeout remains active when body cancellation stalls', async (t) => {
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      body: { cancel: () => new Promise(() => {}) },
    };
  });
  await assert.rejects(smokeHttpGet('http://127.0.0.1/', 50), { name: 'AbortError' });
  assert.equal(signal.aborted, true);
});
