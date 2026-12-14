/**
 * Песочница Code Mode: выполняет JS агента в отдельном контексте, где инструменты — глобальные async-функции.
 * Это не граница безопасности (node:vm), а способ не платить за десятки описаний инструментов в контексте сессии:
 * цепочки вызовов и агрегация идут кодом, а в ответ возвращается только итог.
 *
 * Ограничение (принято): тайм-аут `runInContext` покрывает только синхронную часть; долгие await держит общий
 * тайм-аут запуска (Promise.race), но уже начатый вызов инструмента не отменяется. Для чтения это безопасно.
 */
import vm from 'node:vm';
import { clip } from './fmt.mjs';

const MAX_IMAGES = 4;

/** Собрать console.* скрипта: агент читает их в ответе — отладка без отдельного канала. */
function makeConsole(logs) {
  const push = (...parts) => {
    if (logs.length < 50) logs.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
  };
  return { log: push, info: push, warn: push, error: push, debug: push };
}

/** Итог скрипта → текст ответа. */
function formatResult(result) {
  if (result === undefined) return 'Скрипт выполнен (вернул undefined — используйте return).';
  if (result === null) return 'null';
  if (typeof result === 'string') return result;
  if (typeof result === 'number' || typeof result === 'boolean' || typeof result === 'bigint') return String(result);
  try {
    return JSON.stringify(result, null, 1);
  } catch {
    return String(result);
  }
}

/**
 * Выполнить скрипт агента. fns — пары [имя, handler]; каждая доступна и глобально, и в объекте tools.
 * Возврат: текст или { text, images: [Buffer] }.
 */
export async function runSandbox(source, fns, { timeoutMs = 60_000 } = {}) {
  const images = [];
  const logs = [];
  const tools = {};
  for (const [name, handler] of fns) {
    const wrapped = async (args = {}) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args))
        throw new Error(`${name}: аргументы — объект, например ${name}({ … })`);
      const r = await handler(args);
      if (r && typeof r === 'object' && 'images' in r) {
        for (const b of r.images ?? []) if (images.length < MAX_IMAGES) images.push(b);
        return String(r.text ?? '');
      }
      return typeof r === 'string' ? r : String(r);
    };
    tools[name] = wrapped;
  }
  const help = () => `Доступные функции (${fns.length}): ${fns.map(([n]) => n).join(', ')}`;
  const sandbox = vm.createContext({ ...tools, tools, help, console: makeConsole(logs) });

  let promise;
  try {
    // Синхронную часть (в т.ч. бесконечный цикл без await) держит timeout; await — общий тайм-аут ниже.
    promise = new vm.Script(`(async () => {\n${source}\n})()`, { filename: 'code.js' }).runInContext(sandbox, {
      timeout: 5_000,
    });
  } catch (e) {
    return { text: `Ошибка скрипта: ${e.message}` };
  }

  let timer;
  try {
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`скрипт не завершился за ${Math.round(timeoutMs / 1000)} с`)),
          timeoutMs,
        );
      }),
    ]);
    const parts = [...logs, formatResult(result)].filter(Boolean).join('\n');
    const text = clip(parts);
    return images.length ? { text, images } : text;
  } catch (e) {
    return { text: `Ошибка скрипта: ${e.message}` };
  } finally {
    clearTimeout(timer);
  }
}
