/**
 * Инструмент MCP: разбор лога или краш-репорта игры/сервера (latest.log, debug.log, crash-reports/*.txt, .gz).
 * Ядро разбора (парсер, эвристики, маскировка адресов) — npm-пакет @jason1258t/mc-log-analyzer;
 * здесь только TFC-контекст: индекс классов сборки (jar/мод по стеку, миксины) и список модов снимка.
 * Адреса игроков (/1.2.3.4:5678) в ответ не попадают.
 */
import { logAnalyze as coreLogAnalyze, TOOLS as coreTools } from '@jason1258t/mc-log-analyzer';
import { classIndex, classRecord, isRuntimeClass, jarMeta, jarOwner, readClass } from '../code-index.mjs';
import { PLATFORM } from '../jars.mjs';

/** Индекс сборки TFC для ядра: прежнее поведение инструмента, включая поиск записи внешнего класса при $-имени */
const index = {
  PLATFORM,
  classIndex,
  classRecord: (n) => classRecord(n) ?? classRecord(n.split('$')[0]),
  isRuntimeClass,
  jarMeta,
  jarOwner,
  readClass,
};

export function logAnalyze(a) {
  return coreLogAnalyze({ ...a, index: a.path || a.text ? index : undefined });
}

export const TOOLS = coreTools.map((t) =>
  t.name === 'log_analyze'
    ? {
        ...t,
        handler: logAnalyze,
      }
    : t,
);
