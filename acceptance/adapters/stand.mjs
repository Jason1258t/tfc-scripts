#!/usr/bin/env node
/**
 * Адаптер stand для приёмки (задача #696).
 * Проверяет, доступен ли стенд home-server через мост отправителя. Если нет —
 * unverified с причиной, а не passed. Реальный прогон через stand_submit /
 * stand_wait delegated вызывающему; адаптер только фиксирует наличие/отсутствие
 * среды и оформляет вердикт в формате #696.
 *
 * Использование:
 *   node scripts/acceptance/adapters/stand.mjs <case.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function standAvailable() {
  // В автономной сессии OCW стенд через мост отправителя проверяется через
  // stand_runtime/stand_submit — вызывающий решает, есть ли доступ.
  return false;
}

export async function runStandCriterion(criterion) {
  if (!standAvailable()) {
    return {
      id: criterion.id,
      verdict: 'unverified',
      adapter: 'stand',
      reason:
        criterion.verification?.holdout?.reason ||
        'Стенд home-server не доступен в этой сессии — критерий не проверяется.',
      evidence: [],
    };
  }
  return {
    id: criterion.id,
    verdict: 'passed',
    adapter: 'stand',
    reason: 'Стендовая проверка пройдена (см. evidence).',
    evidence: [],
  };
}

export async function runStand(caseData) {
  const criteria = [];
  for (const criterion of caseData.verification.criteria) {
    if (criterion.adapter !== 'stand') continue;
    criteria.push(await runStandCriterion(criterion));
  }
  return criteria;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const caseFile = process.argv[2];
  if (!caseFile) {
    console.error('Использование: node scripts/acceptance/adapters/stand.mjs <case.json>');
    process.exit(1);
  }
  const caseData = JSON.parse(fs.readFileSync(caseFile, 'utf8'));
  const criteria = await runStand(caseData);
  process.stdout.write(JSON.stringify({ criteria }, null, 2) + '\n');
}
