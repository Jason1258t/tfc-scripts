#!/usr/bin/env node
/**
 * MCP-сервер сборки только на действия и записи (stdio): гайды, конфиги,
 * квесты, задачи сайта, артефакты, датапаки, схемы, версии аддонов, стенд,
 * проверка печати — без инструментов только для чтения фактов pack.
 * Инструменты — tools-write.mjs.
 *
 * Протокол MCP здесь свой, минимальный (JSON-RPC 2.0 построчно: initialize,
 * tools/list, tools/call, ping), без @modelcontextprotocol/sdk. Ответы — только
 * в stdout, журнал — в stderr.
 */
import { roleTools } from '../mcp/code-sandbox.mjs';
import readline from 'node:readline';
import { INSTRUCTIONS_WRITE, TOOLS_WRITE } from './tools-write.mjs';
import * as cm from './code-mode-write.mjs';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const list = roleTools('write', TOOLS_WRITE, cm);
const byName = new Map(list.map((t) => [t.name, t]));
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(req) {
  switch (req.method) {
    case 'initialize': {
      const asked = req.params?.protocolVersion;
      return {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'tfc-pack-write', version: '1.0.0' },
        instructions: INSTRUCTIONS_WRITE,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: list.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = byName.get(req.params?.name);
      if (!tool) throw Object.assign(new Error(`нет инструмента ${req.params?.name}`), { code: -32602 });
      const t0 = Date.now();
      try {
        const r = await tool.handler(req.params.arguments ?? {});
        const text = typeof r === 'string' ? r : String(r.text ?? '');
        const images = typeof r === 'string' ? [] : (r.images ?? []);
        console.error(
          `[tfc-pack-write] ${tool.name} ${Date.now() - t0} мс, ${text.length} симв., картинок ${images.length}`,
        );
        return {
          content: [
            { type: 'text', text },
            ...images.map((b) => ({ type: 'image', data: b.toString('base64'), mimeType: 'image/png' })),
          ],
        };
      } catch (e) {
        console.error(`[tfc-pack-write] ${tool.name}: ${e.stack ?? e}`);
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
