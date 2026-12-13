#!/usr/bin/env node
/**
 * Runner приёмки кейсов (задача #696).
 * Запускает кейс через подходящие адаптеры и печатает JSON-вердикт
 * passed/failed/unverified/skipped со ссылками на доказательства для
 * benchmark processor #762. Judge и версия проверок pin'ятся.
 *
 * Использование:
 *   node scripts/acceptance/runner.mjs <case.json> [--by <nick>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runProject } from './adapters/project.mjs';
import { runBrowser } from './adapters/browser.mjs';
import { runStand } from './adapters/stand.mjs';

const ADAPTERS = { project: runProject, browser: runBrowser, stand: runStand };

function computeVerdict(criteria, _caseData) {
  if (criteria.length === 0) {
    return { verdict: 'skipped', reason: 'Нет применимых критериев для этого кейса.' };
  }

  const mandatoryFailed = criteria.some((c) => c.mandatory && c.verdict === 'failed');
  const mandatoryUnverified = criteria.some((c) => c.mandatory && c.verdict === 'unverified');

  if (mandatoryFailed) {
    const failed = criteria.find((c) => c.mandatory && c.verdict === 'failed');
    return {
      verdict: 'failed',
      reason: `Обязательный критерий "${failed.id}" не пройден: ${failed.reason}`,
    };
  }
  if (mandatoryUnverified) {
    const unverified = criteria.find((c) => c.mandatory && c.verdict === 'unverified');
    return {
      verdict: 'unverified',
      reason: `Обязательный критерий "${unverified.id}" не проверяется: ${unverified.reason}`,
    };
  }
  const allPassed = criteria.every((c) => c.verdict === 'passed');
  if (allPassed) {
    return { verdict: 'passed', reason: 'Все обязательные критерии пройдены.' };
  }
  return { verdict: 'failed', reason: 'Не все критерии пройдены.' };
}

export async function runCase(caseFile, by) {
  const caseData = JSON.parse(fs.readFileSync(caseFile, 'utf8'));
  const caseId = caseData.caseId;

  let allCriteria = [];
  for (const adapterName of caseData.verification.adapters) {
    const run = ADAPTERS[adapterName];
    if (!run) {
      allCriteria.push({
        id: `adapter-${adapterName}`,
        verdict: 'unverified',
        adapter: adapterName,
        reason: `Адаптер "${adapterName}" не реализован.`,
        evidence: [],
      });
      continue;
    }
    const criteria = await run(caseData);
    allCriteria = allCriteria.concat(criteria);
  }

  // Добавляем флаг mandatory из кейса к каждому критерию
  const criteriaById = new Map(caseData.verification.criteria.map((c) => [c.id, c]));
  for (const c of allCriteria) {
    const src = criteriaById.get(c.id);
    c.mandatory = src ? src.mandatory : true;
  }

  const { verdict, reason } = computeVerdict(allCriteria, caseData);

  const evidence = [];
  for (const c of allCriteria) {
    for (const e of c.evidence) evidence.push(e);
  }

  return {
    schemaVersion: '1',
    judge: { version: caseData.judge.version, pinned: caseData.judge.pinned },
    caseId,
    verdict,
    criteria: allCriteria.map(({ id, verdict: v, adapter, reason: r, evidence: e }) => ({
      id,
      verdict: v,
      adapter,
      reason: r,
      evidence: e,
    })),
    evidence: [...new Set(evidence)],
    reason,
    runAt: new Date().toISOString(),
    runBy: by ?? process.env.TFC_AGENT_NICK ?? 'worker',
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const caseFile = process.argv[2];
  const by = process.argv[3];
  if (!caseFile) {
    console.error('Использование: node scripts/acceptance/runner.mjs <case.json> [--by <nick>]');
    process.exit(1);
  }
  const result = await runCase(caseFile, by);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.verdict === 'passed' ? 0 : 1;
}
