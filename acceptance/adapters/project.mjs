#!/usr/bin/env node
/**
 * Адаптер project checks для приёмки (задача #696).
 * Запускает шаги scripts/quality-check.mjs и возвращает машинный verdict
 * passed/failed/unverified/skipped для каждого критерия.
 *
 * Использование:
 *   node scripts/acceptance/adapters/project.mjs <case.json>
 * Выводит JSON-вердикт по каждому критерию с adapter=project.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();

function runProjectCheck(command) {
  try {
    const out = execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../../quality-check.mjs', import.meta.url)), ...command.split(' ').filter(Boolean)],
      { cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    return { ok: true, stdout: out, stderr: '', exitCode: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      exitCode: error.status ?? 1,
    };
  }
}

export async function runProjectCriterion(criterion) {
  const command = criterion.command || '--only lint';
  const result = runProjectCheck(command);

  if (!result.ok) {
    return {
      id: criterion.id,
      verdict: 'failed',
      adapter: 'project',
      reason: `Шаг «${command}» завершился с кодом ${result.exitCode}: ${(result.stderr || result.stdout || '').trim().split('\n').slice(0, 3).join(' | ')}`,
      evidence: [],
    };
  }

  return {
    id: criterion.id,
    verdict: 'passed',
    adapter: 'project',
    reason: `Шаг «${command}» пройден.`,
    evidence: [`project-check:${command}`],
  };
}

export async function runProject(caseData) {
  const criteria = [];
  for (const criterion of caseData.verification.criteria) {
    if (criterion.adapter !== 'project') continue;
    criteria.push(await runProjectCriterion(criterion));
  }
  return criteria;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const caseFile = process.argv[2];
  if (!caseFile) {
    console.error('Использование: node scripts/acceptance/adapters/project.mjs <case.json>');
    process.exit(1);
  }
  const caseData = JSON.parse(fs.readFileSync(caseFile, 'utf8'));
  const criteria = await runProject(caseData);
  process.stdout.write(JSON.stringify({ criteria }, null, 2) + '\n');
}
