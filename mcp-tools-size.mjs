/** Размер реального tools/list по stdio; без вызова обработчиков и чтения Firestore. */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export async function measureTools(server = new URL('./mcp/server.mjs', import.meta.url)) {
  const child = spawn(process.execPath, [fileURLToPath(server)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let stderr = '';
  let nextId = 0;
  let fatalError;
  // Ошибка между ответом и следующим запросом тоже делает весь замер недействительным.
  const fail = (error) => {
    fatalError ??= error;
    for (const waiter of pending.values()) waiter.reject(fatalError);
    pending.clear();
  };
  child.stderr.setEncoding('utf8').on('data', (s) => (stderr = (stderr + s).slice(-4000)));
  child.on('error', fail);
  child.on('exit', (code) => fail(new Error(`MCP завершился (${code}): ${stderr}`)));
  child.stdin.on('error', fail);
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    } catch (error) {
      fail(error);
    }
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      if (fatalError) return reject(fatalError);
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const timer = setTimeout(() => {
    fail(new Error('MCP: замер превысил 20 секунд'));
    child.kill();
  }, 20000);
  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'tools-size', version: '1' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const result = await request('tools/list', {});
    if (fatalError) throw fatalError;
    if (!Array.isArray(result?.tools) || !result.tools.length || typeof init?.instructions !== 'string')
      throw new Error('MCP: некорректный initialize/tools/list');
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
    const descriptions = (value) => {
      if (!value || typeof value !== 'object') return 0;
      return Object.entries(value).reduce(
        (sum, [key, v]) => sum + (key === 'description' ? bytes(v) : descriptions(v)),
        0,
      );
    };
    const tools = result.tools;
    return {
      bytes: bytes(result),
      instructions: Buffer.byteLength(init.instructions),
      count: tools.length,
      toolDescriptions: tools.reduce((sum, t) => sum + bytes(t.description), 0),
      schemaDescriptions: tools.reduce((sum, t) => sum + descriptions(t.inputSchema), 0),
    };
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await measureTools(), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
