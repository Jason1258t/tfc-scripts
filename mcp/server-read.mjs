#!/usr/bin/env node
/**
 * MCP-сервер сборки только на чтение (stdio): точечные запросы к предметам,
 * рецептам, тегам, справочнику, гайдам, jar и другим фактам pack — без записи
 * в Firestore, на pack-сервер и на стенд. Инструменты — tools-read.mjs.
 *
 * Протокол MCP здесь свой, минимальный (JSON-RPC 2.0 построчно: initialize,
 * tools/list, tools/call, ping), без @modelcontextprotocol/sdk. Ответы — только
 * в stdout, журнал — в stderr.
 */
import readline from 'node:readline';
import { INSTRUCTIONS_READ, TOOLS_READ } from './tools-read.mjs';
import * as cm from './code-mode-read.mjs';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** Инструменты read-сервера: чтение фактов + локальный `code` (песочница над теми же функциями).
 *  TFC_CODE_ONLY=1 — отдать только `code`: модель не платит за описания, а список функций берёт пустым вызовом. */
const CODE_ONLY = process.env.TFC_CODE_ONLY === '1';
const LIST = CODE_ONLY ? [cm.CODE_TOOL] : [...TOOLS_READ, cm.CODE_TOOL];
const byName = new Map(LIST.map((t) => [t.name, { ...t, handler: cm[t.name] }]));

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(req) {
  switch (req.method) {
    case 'initialize': {
      const asked = req.params?.protocolVersion;
      return {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'tfc-pack-read', version: '1.0.0' },
        instructions: CODE_ONLY
          ? `${INSTRUCTIONS_READ} This session serves only the \`code\` tool: an empty code lists the available read functions, then pass a JavaScript body.`
          : INSTRUCTIONS_READ,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: LIST.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = byName.get(req.params?.name);
      if (!tool) throw Object.assign(new Error(`нет инструмента ${req.params?.name}`), { code: -32602 });
      const t0 = Date.now();
      try {
        const r = await tool.handler(req.params.arguments ?? {});
        const text = typeof r === 'string' ? r : String(r.text ?? '');
        const images = typeof r === 'string' ? [] : (r.images ?? []);
        console.error(
          `[tfc-pack-read] ${tool.name} ${Date.now() - t0} мс, ${text.length} симв., картинок ${images.length}`,
        );
        return {
          content: [
            { type: 'text', text },
            ...images.map((b) => ({ type: 'image', data: b.toString('base64'), mimeType: 'image/png' })),
          ],
        };
      } catch (e) {
        console.error(`[tfc-pack-read] ${tool.name}: ${e.stack ?? e}`);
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
