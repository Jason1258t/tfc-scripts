// Обработчики отделены от интерпретатора. Завершение потока прерывает локальный вызов.
import { parentPort, workerData } from 'node:worker_threads';
const { role } = workerData;
const cm = await import(
  {
    read: './code-mode-read.mjs',
    write: './code-mode-write.mjs',
    dev: '../mcp-dev/code-mode-dev.mjs',
    ocw: '../mcp-ocw/code-mode-ocw.mjs',
  }[role]
);
const read =
  role === 'read' ? new Map((await import('./tools-read.mjs')).TOOLS_READ.map((t) => [t.name, t.structured])) : null;
parentPort.on('message', async ({ name, args }) => {
  try {
    const result = await (read?.get(name) ?? cm[name])(args);
    if (typeof result === 'string' && /^(Отказ|Ошибка):/.test(result)) throw new Error(result);
    if (name === 'log_analyze' && args.text) {
      const { parseLog, maskIp } = await import('@jason1258t/mc-log-analyzer');
      const records = parseLog(maskIp(args.text));
      parentPort.postMessage({ value: { text: result, total: records.length, records: records.slice(0, 100) } });
      return;
    }
    parentPort.postMessage({ value: result?.data ?? result?.text ?? result, images: result?.images });
  } catch (e) {
    parentPort.postMessage({ error: String(e.message ?? e) });
  }
});
