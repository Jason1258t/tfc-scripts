#!/usr/bin/env node
/**
 * Проверка качества вёрстки, разметки и доступности страниц сайта.
 * Геометрия документа (нет горизонтальной прокрутки), дубли id, доступные имена кнопок,
 * axe-core (доступность), html-validate (разметка). Скриншот-дифф дополняет геометрию.
 *
 *   node scripts/ui/ui-check.mjs [--url http://localhost:5176]
 *                                [--only home,tasks.dev.worker]
 *                                [--viewports desktop,v1280,mobile]
 *                                [--scenarios scripts/ui/scenarios.json]
 *                                [--out DIR]
 *
 * Требует запущенного дев-сервера (npm run dev -- --port 5176). Локальные фикстуры —
 * public/ui-fixtures/*.html, подключаются как обычные сценарии (path=/ui-fixtures/...).
 * Без записей в production Firestore, без реальной авторизации.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, navigatePage, VIEWPORTS, checkPage, getPageHtml } from './shots.mjs';
import { HtmlValidate, Severity } from 'html-validate';

const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve('axe-core/axe.min.js');
const AXE_SOURCE = readFileSync(AXE_PATH, 'utf8');
const htmlValidator = new HtmlValidate();

// Вьюпорты задачи: 1440 / 1280 / 390. v1280 добавляем здесь (в shots.mjs VIEWPORTS нет).
VIEWPORTS.v1280 = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
const DEFAULT_VIEWPORTS = ['desktop', 'v1280', 'mobile'];

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const scenariosFile = opt('--scenarios') ?? join(import.meta.dirname, 'scenarios.json');
const baseUrl = opt('--url', 'http://localhost:5176');
const outDir = opt('--out', null) ? join(process.cwd(), opt('--out', '')) : null;
const viewports = (opt('--viewports') ?? DEFAULT_VIEWPORTS.join(',')).split(',');
const only = opt('--only')?.split(',').filter(Boolean);

function loadScenarios(file) {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  return { setup: cfg.setup ?? {}, scenarios: cfg.scenarios };
}

/** Запуск axe через CDP: библиотека уже инжектирована preload-скриптом навигации. */
async function runAxe(page) {
  const result = await page.send('Runtime.evaluate', {
    expression: `(async () => { const res = await axe.run(document, {}); return res; })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails)
    throw new Error(`axe.run упал: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  return result.result.value || {};
}

/** Валидация HTML через html-validate. */
async function validateHtml(html) {
  // Браузер переносит переводы строк после </body> внутрь body, оставляя отступ на пустой строке.
  const markup = html.replace(/\n[ \t]+(?=\n+<\/body><\/html>$)/, '\n');
  const result = await htmlValidator.validateString(`<!DOCTYPE html>\n${markup}`, 'document.html');
  return result.results.flatMap((entry) => entry.messages).filter((message) => message.severity === Severity.ERROR);
}

/** Оценка одной проверки: true — пройдено, false — ошибка. */
function fail(geometry, ids, buttons, axeViols, htmlErrs, allowHorizontalScroll) {
  const problems = [];
  if (geometry.horizontalOverflow && !allowHorizontalScroll)
    problems.push(`горизонтальная прокрутка документа (${geometry.scrollWidth} > ${geometry.clientWidth})`);
  if (geometry.overflowingElements.length && !allowHorizontalScroll)
    problems.push(
      `переполнение элементов: ${geometry.overflowingElements.map((e) => `${e.tag}#${e.id}(${e.scrollWidth}>${e.clientWidth})`).join('; ')}`,
    );
  if (ids.duplicateIds.length) problems.push(`дубли id: ${ids.duplicateIds.join(', ')}`);
  if (buttons.buttonsWithoutAccessibleName.length)
    problems.push(`кнопки без доступного имени: ${buttons.buttonsWithoutAccessibleName.length}`);
  if (axeViols.length) problems.push(`axe нарушений: ${axeViols.length}`);
  if (htmlErrs.length)
    problems.push(
      `html-validate ошибок: ${htmlErrs.length} (${htmlErrs
        .map((m) => m.ruleId)
        .sort()
        .join(', ')})`,
    );
  return problems;
}

async function main() {
  const { setup, scenarios } = loadScenarios(scenariosFile);
  const list = only ? scenarios.filter((s) => only.some((o) => s.name === o || s.name.startsWith(`${o}.`))) : scenarios;
  if (!list.length) throw new Error(`Нет сценариев под --only ${only}`);

  try {
    await fetch(baseUrl);
  } catch {
    throw new Error(`Дев-сервер не отвечает на ${baseUrl} — запусти npm run dev -- --port 5176 --strictPort`);
  }

  const axeSource = AXE_SOURCE;
  const out = outDir;
  if (out) mkdirSync(out, { recursive: true });

  let failed = 0;
  let checked = 0;
  const chrome = await launchChrome();
  try {
    for (const scenario of list) {
      for (const viewport of scenario.viewports ?? viewports) {
        const vp = VIEWPORTS[viewport];
        if (!vp) {
          console.log(`✗ ${scenario.name}.${viewport}: неизвестный вьюпорт`);
          failed++;
          continue;
        }
        checked++;
        const name = `${scenario.name}.${viewport}`;
        const allowHorizontalScroll = !!scenario.fullBleed;
        let page;
        try {
          page = await navigatePage(chrome, {
            baseUrl,
            scenario,
            viewport,
            setup,
            preloadScripts: [axeSource],
          });
          const [pageCheck, html] = await Promise.all([checkPage(page), getPageHtml(page)]);
          const axeResult = await runAxe(page);
          const axeViols = (axeResult.violations || []).filter(
            (v) => v.impact === 'serious' || v.impact === 'critical',
          );
          const htmlErrs = await validateHtml(html);
          const problems = fail(
            pageCheck.geometry,
            pageCheck.ids,
            pageCheck.buttons,
            axeViols,
            htmlErrs,
            allowHorizontalScroll,
          );

          if (out) {
            const { data } = await page.send('Page.captureScreenshot', {
              format: 'png',
              captureBeyondViewport: scenario.fullPage ?? true,
            });
            writeFileSync(join(out, `${name}.png`), Buffer.from(data, 'base64'));
          }

          if (problems.length) {
            failed++;
            console.log(`✗ ${name}: ${problems.join('; ')}`);
            if (process.env.UI_CHECK_DEBUG) {
              if (pageCheck.ids.duplicateIds.length)
                console.log(`   дубли id: ${JSON.stringify(pageCheck.ids.duplicateIds)}`);
              if (pageCheck.buttons.buttonsWithoutAccessibleName.length)
                console.log(`   безымянные кнопки: ${JSON.stringify(pageCheck.buttons.buttonsWithoutAccessibleName)}`);
              if (axeViols.length)
                console.log(`   axe: ${axeViols.map((v) => `${v.id} (${v.impact}): ${v.description}`).join('; ')}`);
              if (htmlErrs.length)
                console.log(`   html-validate: ${htmlErrs.map((m) => `${m.ruleId}: ${m.message}`).join('; ')}`);
            }
          } else {
            console.log(`✓ ${name}`);
          }
        } catch (e) {
          failed++;
          console.log(`✗ ${name}: ${e.message}`);
        } finally {
          if (page) await page.close().catch(() => {});
        }
      }
    }
  } finally {
    await chrome.close();
  }

  console.log(`\nПроверено экранов: ${checked}, с ошибками: ${failed}`);
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
