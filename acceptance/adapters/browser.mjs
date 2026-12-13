#!/usr/bin/env node
/**
 * Адаптер browser для приёмки (задача #696).
 * Проверяет, доступен ли браузер для проверки сайта. Если нет — unverified с
 * причиной, а не passed. Реальный прогон через ocw-browser-check delegated
 * вызывающему; адаптер только фиксирует наличие/отсутствие среды и оформляет
 * вердикт в формате #696.
 *
 * Использование:
 *   node scripts/acceptance/adapters/browser.mjs <case.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function browserAvailable() {
  // Нет встроенного браузера в автономной сессии OCW. Реальная проверка — через
  // ocw-browser-check (dev-сервер Vite + shots.mjs), запускается вызывающим.
  return false;
}

export async function runBrowserCriterion(criterion) {
  if (!browserAvailable()) {
    return {
      id: criterion.id,
      verdict: 'unverified',
      adapter: 'browser',
      reason:
        criterion.verification?.holdout?.reason ||
        'Браузер не доступен в автономной сессии OCW — критерий не проверяется.',
      evidence: [],
    };
  }
  return {
    id: criterion.id,
    verdict: 'passed',
    adapter: 'browser',
    reason: 'Браузерная проверка пройдена (см. evidence).',
    evidence: [],
  };
}

export async function runBrowser(caseData) {
  const criteria = [];
  for (const criterion of caseData.verification.criteria) {
    if (criterion.adapter !== 'browser') continue;
    criteria.push(await runBrowserCriterion(criterion));
  }
  return criteria;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const caseFile = process.argv[2];
  if (!caseFile) {
    console.error('Использование: node scripts/acceptance/adapters/browser.mjs <case.json>');
    process.exit(1);
  }
  const caseData = JSON.parse(fs.readFileSync(caseFile, 'utf8'));
  const criteria = await runBrowser(caseData);
  process.stdout.write(JSON.stringify({ criteria }, null, 2) + '\n');
}
