#!/usr/bin/env node
/**
 * MCP-сервер tfc-plans-ocw (stdio): удалённый доступ к данным автономного OpenCode Worker
 * с компьютера агента — через авторизованный сервер сборки и существующий исходящий
 * канал воркера → сервер сборки, без SSH-туннеля и без публикации loopback API (127.0.0.1:8790)
 * в интернет.
 *
 * Источники данных (по приоритету достоверности):
 *   • живой ответ — прямой вызов API воркера (OCW_URL/OCW_TOKEN, ~/.config/ocw/client.json);
 *   • сохранённый результат — сервер сборки (трекер задач, сессии, вложения) по TFC_PACK_URL/TOKEN;
 *   • сокращённый снимок — опубликованный воркером снимок состояния (GET /dev/worker), честно
 *     помечается как снимок, не заменяет полную историю и не выдаёт за живой ответ.
 *
 * Протокол — тот же минимальный JSON-RPC построчно, что у tfc-pack и tfc-plans-dev.
 * Ответы — в stdout, журнал — в stderr. Описания инструментов — по-английски, вывод — по-русски.
 */
import { roleTools } from '../mcp/code-sandbox.mjs';
import readline from 'node:readline';
import { INSTRUCTIONS, TOOLS } from './tools.mjs';
import * as cm from './code-mode-ocw.mjs';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const list = roleTools('ocw', TOOLS, cm);
const byName = new Map(list.map((t) => [t.name, t]));
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(req) {
  switch (req.method) {
    case 'initialize':
      return {
        protocolVersion: VERSIONS.includes(req.params?.protocolVersion) ? req.params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'tfc-plans-ocw', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: list.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = byName.get(req.params?.name);
      if (!tool) throw Object.assign(new Error(`нет инструмента ${req.params?.name}`), { code: -32602 });
      const t0 = Date.now();
      try {
        const known = Object.keys(tool.inputSchema?.properties ?? {});
        const extra = Object.keys(req.params.arguments ?? {}).filter((k) => !known.includes(k));
        if (extra.length)
          throw new Error(
            `неизвестные аргументы: ${extra.join(', ')}. Можно: ${known.join(', ')}.${tool.hint ? ` ${tool.hint}` : ''}`,
          );
        const r = await tool.handler(req.params.arguments ?? {});
        const text = typeof r === 'string' ? r : String(r.text ?? '');
        console.error(`[tfc-plans-ocw] ${tool.name} ${Date.now() - t0} мс`);
        return {
          content: [
            { type: 'text', text },
            ...(typeof r === 'string' ? [] : (r.images ?? [])).map((img) => ({ type: 'image', ...img })),
          ],
        };
      } catch (e) {
        console.error(`[tfc-plans-ocw] ${tool.name}: ${e.stack ?? e}`);
        return { content: [{ type: 'text', text: `Ошибка: ${e.message ?? e}` }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`метод ${req.method} не поддерживается`), { code: -32601 });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'не JSON' } });
    return;
  }
  if (req.id === undefined || req.id === null) return;
  try {
    send({ id: req.id, result: await handle(req) });
  } catch (e) {
    send({ id: req.id, error: { code: e.code ?? -32603, message: e.message ?? String(e) } });
  }
});
rl.on('close', () => process.exit(0));
