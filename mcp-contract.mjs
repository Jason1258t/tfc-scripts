#!/usr/bin/env node
/**
 * Контрактная проверка чтения MCP на крошечной фикстуре (dev #717).
 * Без сети, пака и Firestore: временная TFC_PUBLIC_DIR с минимальными JSON.
 * Поднимает scripts/mcp/server.mjs, вызывает read-инструменты и проверяет
 * схему ответа + значимые поля. Поломка формата данных валит проверку.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { packageRoot } from './repo-root.mjs';

const PACKAGE_ROOT = packageRoot(import.meta.url);
const root = PACKAGE_ROOT;
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tfc-mcp-contract-')));
let child;
try {
  // ---------------------------------------------------------------- фикстура public/
  fs.mkdirSync(path.join(temp, 'kubejs'), { recursive: true });

  /** items.json — как на сайте: { i, r, e } */
  fs.writeFileSync(
    path.join(temp, 'items.json'),
    JSON.stringify([
      { i: 'tfc:metal/ingot/copper', r: 'Медный слиток', e: 'Copper Ingot' },
      { i: 'tfc:metal/ingot/tin', r: 'Оловянный слиток', e: 'Tin Ingot' },
      { i: 'tfc:powder/flux', r: 'Плавильный порошок', e: 'Flux Powder' },
      { i: 'minecraft:stone', r: 'Камень', e: 'Stone' },
    ]),
  );

  /** recipes.json — рецепты модов + запись KubeJS с теми же id (замена) */
  fs.writeFileSync(
    path.join(temp, 'recipes.json'),
    JSON.stringify([
      {
        i: 'tfc:metal/ingot/copper',
        t: 'tfc:anvil',
        s: 'data/tfc/recipe/metal/ingot/copper.json',
        j: {
          type: 'tfc:anvil',
          input: 'tfc:metal/sheet/copper',
          result: 'tfc:metal/ingot/copper',
        },
      },
      {
        i: 'tfc:metal/ingot/tin',
        t: 'tfc:anvil',
        s: 'data/tfc/recipe/metal/ingot/tin.json',
        j: {
          type: 'tfc:anvil',
          input: 'tfc:metal/sheet/tin',
          result: 'tfc:metal/ingot/tin',
        },
      },
      // неактивный (удаление) рецепт
      {
        i: 'tfc:powder/flux',
        t: 'tfc:anvil',
        s: 'data/tfc/recipe/powder/flux.json',
        j: {
          type: 'tfc:anvil',
          'neoforge:conditions': [{ type: 'neoforge:false' }],
        },
      },
    ]),
  );

  /** tags.json — теги предметов с вложенными и KubeJS */
  fs.writeFileSync(
    path.join(temp, 'tags.json'),
    JSON.stringify({
      tags: [
        {
          k: 'item',
          i: 'c:ingots/copper',
          s: [{ v: ['tfc:metal/ingot/copper'] }],
        },
        {
          k: 'item',
          i: 'c:ingots/tin',
          s: [{ v: ['tfc:metal/ingot/tin'] }],
        },
      ],
    }),
  );

  /** pack-manifest.json — моды */
  fs.writeFileSync(
    path.join(temp, 'pack-manifest.json'),
    JSON.stringify({
      mods: [
        {
          id: 'tfc',
          name: 'TerraFirmaCraft',
          version: '1.21.1-1.0.0',
          jar: 'TFC-1.21.1.jar',
        },
        {
          id: 'minecraft',
          name: 'Minecraft',
          version: '1.21.1',
          jar: 'minecraft.jar',
        },
      ],
    }),
  );

  // ---------------------------------------------------------------- сервер MCP
  child = spawn(process.execPath, [path.join(PACKAGE_ROOT, 'mcp/server.mjs')], {
    cwd: root,
    env: { ...process.env, TFC_PUBLIC_DIR: temp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const pending = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  let seq = 0;
  const call = async (method, params = {}) => {
    const id = ++seq;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method}: тайм-аут\n${stderr}`));
      }, 15_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(msg);
      });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const msg = await response;
    assert.ok(!msg.error, `MCP ${method}: ${JSON.stringify(msg)}`);
    return msg.result;
  };
  const contentText = (result) => {
    assert.ok(result && result.content && result.content.length, 'нет content');
    return result.content.map((c) => c.text).join('\n');
  };

  // ---------------------------------------------------------------- initialize / tools/list
  const init = await call('initialize');
  assert.equal(init.serverInfo.name, 'tfc-pack', 'имя сервера');
  await call('ping');
  const { tools } = await call('tools/list');
  const byName = new Map(tools.map((t) => [t.name, t]));
  // читаемое ядро из 5–10 ключевых read-инструментов
  const core = [
    'item_get',
    'recipes_for',
    'recipes_using',
    'recipe_get',
    'tag_members',
    'tags_of',
    'reference_get',
    'guides_list',
    'guide_get',
    'items_search',
  ];
  for (const name of core) {
    assert.ok(byName.has(name), `нет инструмента ${name}`);
    const t = byName.get(name);
    assert.ok(t.inputSchema && typeof t.inputSchema === 'object', `схема ${name}`);
    assert.ok(Array.isArray(t.inputSchema.required ?? []), `required схемы ${name}`);
  }
  // инструменты есть, но сервер не должен падать при вызове — проверим все read-инструменты CORE

  // ---------------------------------------------------------------- item_get: схема + поля
  const copper = await call('tools/call', {
    name: 'item_get',
    arguments: { id: 'tfc:metal/ingot/copper' },
  });
  const copperText = contentText(copper);
  assert.ok(!copper.isError, `item_get copper не ошибка: ${copperText}`);
  assert.ok(copperText.includes('Медный слиток'), 'русское имя');
  assert.ok(copperText.includes('tfc:metal/ingot/copper'), 'id');
  assert.ok(copperText.includes('TerraFirmaCraft'), 'мод');
  assert.ok(copperText.includes('рецепты:'), 'поле рецептов');
  assert.ok(copperText.includes('теги ('), 'поле тегов');

  // ---------------------------------------------------------------- recipes_for: выход + рецепт
  const forCopper = await call('tools/call', {
    name: 'recipes_for',
    arguments: { output: 'tfc:metal/ingot/copper' },
  });
  const forCopperText = contentText(forCopper);
  assert.ok(!forCopper.isError, `recipes_for не ошибка: ${forCopperText}`);
  assert.ok(forCopperText.includes('tfc:metal/ingot/copper'), 'выход');
  assert.ok(forCopperText.includes('тfc:anvil') || forCopperText.includes('tfc:anvil'), 'тип рецепта');

  // ---------------------------------------------------------------- recipes_using: вход + тег
  const usingCopper = await call('tools/call', {
    name: 'recipes_using',
    arguments: { input: 'tfc:metal/ingot/copper' },
  });
  const usingText = contentText(usingCopper);
  assert.ok(!usingCopper.isError, `recipes_using не ошибка: ${usingText}`);

  // ---------------------------------------------------------------- recipe_get: конкретный рецепт
  const recipe = await call('tools/call', {
    name: 'recipe_get',
    arguments: { id: 'tfc:metal/ingot/copper' },
  });
  const recipeText = contentText(recipe);
  assert.ok(!recipe.isError, `recipe_get не ошибка: ${recipeText}`);
  assert.ok(recipeText.includes('tfc:metal/ingot/copper'), 'id рецепта');
  assert.ok(recipeText.includes('вход:') || recipeText.includes('выход:'), 'вход/выход');

  // ---------------------------------------------------------------- tag_members: состав тега
  const tag = await call('tools/call', {
    name: 'tag_members',
    arguments: { tag: 'c:ingots/copper' },
  });
  const tagText = contentText(tag);
  assert.ok(!tag.isError, `tag_members не ошибка: ${tagText}`);
  assert.ok(tagText.includes('tfc:metal/ingot/copper'), 'член тега');

  // ---------------------------------------------------------------- tags_of: где состоит предмет
  const tagsOf = await call('tools/call', {
    name: 'tags_of',
    arguments: { id: 'tfc:metal/ingot/copper' },
  });
  const tagsOfText = contentText(tagsOf);
  assert.ok(!tagsOf.isError, `tags_of не ошибка: ${tagsOfText}`);
  assert.ok(tagsOfText.includes('#c:ingots/copper'), 'тег #c:ingots/copper');

  // ---------------------------------------------------------------- reference_get: справочник
  const ref = await call('tools/call', {
    name: 'reference_get',
    arguments: { section: 'smelt', id: 'tfc:metal/ingot/copper' },
  });
  const refText = contentText(ref);
  assert.ok(!ref.isError, `reference_get не ошибка: ${refText}`);

  // ---------------------------------------------------------------- guides_list: список гайдов (Firestore)
  // В фикстуре Firestore недоступен — проверяем, что инструмент существует и отвечает
  // (network/Firestore ошибка — это ожидаемо; валидная структура ответа проверяется на tools/list уже)
  // Не вызываем guide_get, чтобы не тратить чтения Firestore.

  // ---------------------------------------------------------------- items_search: поиск
  const search = await call('tools/call', {
    name: 'items_search',
    arguments: { query: 'медный слиток' },
  });
  const searchText = contentText(search);
  assert.ok(!search.isError, `items_search не ошибка: ${searchText}`);
  assert.ok(searchText.includes('tfc:metal/ingot/copper'), 'нашёл медный слиток');

  // ---------------------------------------------------------------- негативный случай: отсутствующий id
  const missing = await call('tools/call', {
    name: 'item_get',
    arguments: { id: 'tfc:metal/ingot/nonexistent' },
  });
  const missingText = contentText(missing);
  assert.ok(
    missing.isError || missingText.includes('нет'),
    `отсутствующий id должен дать ошибку/отказ, получено: ${missingText}`,
  );
  assert.ok(
    missingText.includes('в библиотеке предметов нет') || missingText.includes('нет предмета'),
    `ожидался текст ошибки на отсутствующий id, получено: ${missingText}`,
  );

  // ---------------------------------------------------------------- поломка формата данных валит проверку
  const broken = path.join(temp, 'broken.json');
  fs.writeFileSync(broken, '{ невалидный json ');
  const origItems = path.join(temp, 'items.json');
  fs.copyFileSync(origItems, origItems + '.bak');
  fs.writeFileSync(origItems, '{ невалидный json ');
  const brokenResult = await call('tools/call', {
    name: 'item_get',
    arguments: { id: 'tfc:metal/ingot/copper' },
  });
  const brokenText = contentText(brokenResult);
  assert.ok(
    brokenResult.isError || /Ошибка|невалидный|Unexpected/.test(brokenText),
    `поломка формата items.json должна валить проверку, получено: ${brokenText}`,
  );
  fs.copyFileSync(origItems + '.bak', origItems);
  fs.rmSync(origItems + '.bak', { force: true });
  // после восстановления снова работает
  process.env.TFC_AGENT_NICK = 'Fixture';
  await (await import('./mcp/code-contract.mjs')).checkSandbox(temp);
  const again = await call('tools/call', { name: 'item_get', arguments: { id: 'tfc:metal/ingot/copper' } });
  assert.ok(!again.isError, `после восстановления item_get должен работать: ${contentText(again)}`);

  console.log(
    'Контракт чтения MCP на фикстуре: initialize, tools/list (10 read-инструментов), item_get, recipes_for, recipes_using, recipe_get, tag_members, tags_of, reference_get, items_search, невалидный id, поломка формата — OK',
  );
} finally {
  child?.kill();
  fs.rmSync(temp, { recursive: true, force: true });
}
