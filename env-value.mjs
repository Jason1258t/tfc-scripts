/**
 * Значения переменных окружения по шаблону: `${VAR}` и `${VAR:-по_умолчанию}`. Не все агенты раскрывают такую
 * запись в конфиге MCP (Kimi Work передаёт .mcp.json как есть) — без раскрытия путь к ключу доходит буквально
 * и файл не находится. Общий помощник для серверов (scripts/mcp/env.mjs) и вызова из консоли (scripts/mcp-call.mjs).
 */
import os from 'node:os';

/** Раскрыть шаблоны в значении: своя переменная, иначе значение по умолчанию */
export function interpolateEnv(value, env = process.env) {
  const raw = String(value).trim();
  return raw.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (whole, name, def) => {
    const x = env[name]?.trim();
    // Переменная содержит свою же нераскрытую запись — значит, снаружи она не задана
    return x && x !== whole && !x.includes('${') ? x : (def ?? '');
  });
}

/** `~` в начале пути — домашний каталог */
export function expandHome(value) {
  return String(value).replace(/^~(?=\/|$)/, os.homedir());
}
