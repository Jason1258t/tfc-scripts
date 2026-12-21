import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { code } from './code-mode-read.mjs';
import { codeTool, runSandbox } from './code-sandbox.mjs';
import { TOOLS_WRITE } from './tools-write.mjs';

export async function checkSandbox(temp) {
  const before = process.env.TFC_PUBLIC_DIR;
  process.env.TFC_PUBLIC_DIR = temp;
  try {
    const read = async (source) => code({ code: source, timeout: 3 });
    const result = await read(
      'const r=await tools.item_get({id:"tfc:metal/ingot/copper"});return [r.tags,(await tags_of({id:r.id})).items]',
    );
    const [tags, items] = JSON.parse(result.text.split('\nВызовы:')[0]);
    assert.deepEqual(tags, items);
    assert.ok(tags.includes('c:ingots/copper'));
    assert.match(
      (
        await read(
          'return [typeof process,typeof fetch,typeof require,typeof ssh_command,typeof guide_put].every(x=>x==="undefined")',
        )
      ).text,
      /^true$/,
    );
    assert.ok((await read('return await import("node:fs")')).error);
    const bad = await read('return await item_get({bad:1})');
    assert.equal(bad.error.call, 'item_get');
    assert.equal(bad.error.line, 1);
    assert.match((await code({ code: 'await 1; while(true){}', timeout: 1 })).error.message, /тайм-аут|interrupted/);
    const dry = codeTool('write', TOOLS_WRITE).handler;
    assert.match(
      (await dry({ dryRun: true, code: 'return await guide_put({id:"demo",markdown:"текст"})' })).error.message,
      /baseRevision/,
    );
    assert.match(
      (await dry({ dryRun: true, code: 'return await guide_put({id:"demo",baseRevision:"v1",markdown:"текст"})' }))
        .text,
      /dryRun/,
    );
    assert.match(
      (await dry({ dryRun: true, code: 'for(let n=0;n<100;n++) await stand_submit({kind:"server"})' })).error.message,
      /32/,
    );
    const write = (source) =>
      runSandbox(source, 'write', TOOLS_WRITE, {
        handlerURL: new URL('./code-fixture.mjs', import.meta.url),
        timeoutMs: 65000,
      });
    const stale = await write(
      'const a={id:"demo",baseRevision:"v1",markdown:"новый текст"};await guide_put(a);return await guide_put(a)',
    );
    assert.match(stale.error.message, /статья изменилась/);
    const slow = await runSandbox(
      'return await guide_put({id:"slow",baseRevision:"v1",markdown:"текст"})',
      'write',
      TOOLS_WRITE,
      { handlerURL: new URL('./code-fixture.mjs', import.meta.url), timeoutMs: 1500 },
    );
    assert.equal(slow.error.call, 'guide_put');
    assert.match(slow.error.message, /тайм-аут/);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(temp + '/fixture.png', png);
    const stand = await write('await pack_devserver({});return await stand_wait({id:"fixture-1",timeout:60})');
    assert.match(stand.text, /Стенд готов/);
    assert.match(stand.text, /#fixture-1/);
    assert.deepEqual(stand.images, [png]);
    console.log('Code Mode: данные, изоляция, лимиты, ревизия, подпись, очередь на фикстуре — OK');
  } finally {
    if (before === undefined) delete process.env.TFC_PUBLIC_DIR;
    else process.env.TFC_PUBLIC_DIR = before;
  }
}
