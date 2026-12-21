// Фикстура запускается только в тестовом потоке. Заменяем хранилище и очередь до загрузки обработчиков.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
if (isMainThread) throw Error('Только для проверки Code Mode');
process.env.TFC_AGENT_NICK = 'Fixture';
process.env.OCW_AGENT_NAME = 'Fixture';
const fixtures = new Map([
  [
    new URL('./firestore.mjs', import.meta.url).href,
    `
 let doc={title:'Пример',section:'test',body:'текст',updateTime:'v1'}
 export async function guideDoc(id){if(id==='slow')await new Promise(resolve=>setTimeout(resolve,30000));return doc}
 export async function writeGuide(id,data,base){
 if(base!==doc.updateTime||data.updatedBy!=='Fixture')throw Error('Неверная подпись или ревизия')
 doc={...data,updateTime:'v2'}
 return doc.updateTime
 }`,
  ],
  [
    new URL('../stand-queue-remote.mjs', import.meta.url).href,
    `
 export async function submit(kind){if(kind!=='server')throw Error('Неверный стенд');return {id:'fixture-1',position:1}}
 export async function waitJob(id){if(id!=='fixture-1')throw Error('Неверное задание');return {pngs:[process.env.TFC_PUBLIC_DIR+'/fixture.png'],gameShots:[]}}
 export function viewText(){return 'Стенд готов'}`,
  ],
]);
registerHooks({
  load(url, context, next) {
    const mock = fixtures.get(url);
    if (!mock) return next(url, context);
    const source = readFileSync(new URL(url), 'utf8').replace(
      /export (async )?function (guideDoc|writeGuide|submit|waitJob|viewText)\(/g,
      '$1function original_$2(',
    );
    return { shortCircuit: true, format: 'module', source: source + '\n' + mock };
  },
});
await import('./code-handler.mjs');
