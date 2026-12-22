import { Worker } from 'node:worker_threads';
import { NICK, UNKNOWN_NICK } from './env.mjs';
import { clip } from './fmt.mjs';

const directOnly = new Set(['stand_command', 'ssh_command', 'sudo_command']);
const structured = new Set([
  'items_search',
  'item_get',
  'tags_of',
  'tag_members',
  'recipes_for',
  'recipes_using',
  'recipe_get',
  'reference_get',
  'mods_list',
  'mod_get',
  'jar_find',
  'jar_read',
  'class_find',
  'class_info',
  'code_refs',
  'mixins',
  'resources_check',
  'map_regions',
  'schematics_list',
  'schematic_get',
  'datapacks_list',
  'datapacks_inventory',
  'addon_check',
  'log_analyze',
]);
function signature({ name, inputSchema: s }) {
  return (
    name +
    '({' +
    Object.entries(s.properties ?? {})
      .map(([k, v]) => k + (s.required?.includes(k) ? '' : '?') + ':' + (v.type ?? 'any'))
      .join(', ') +
    '}) → ' +
    (structured.has(name) ? 'JSON | text' : 'text')
  );
}
export function codeTool(role, list) {
  const allowed = list.filter((t) => !directOnly.has(t.name));
  const help = allowed.map(signature).join('\n');
  const action = role !== 'read';
  return {
    name: 'code',
    description:
      'Run async JS in QuickJS. Empty code lists signatures. Use await and return. No imports. Calls run serially. ' +
      (action
        ? 'dryRun validates call shape only, never dispatches. ' +
          {
            write: 'return await guide_put({id:"demo",baseRevision:"new",markdown:"..."})',
            dev: 'return await dev_get({id:809})',
            ocw: 'return await ocw_state({})',
          }[role]
        : 'Examples: return (await item_get({id:"minecraft:iron_ingot"})).tags; return (await tags_of({id:"minecraft:iron_ingot"})).items.filter(t=>t.startsWith("c:")); await texture_get({path:"minecraft:item/iron_ingot"}); return "PNG"'),
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        timeout: { type: 'integer', description: 'seconds, default 60, max 600' },
        ...(action ? { dryRun: { type: 'boolean' } } : {}),
      },
    },
    handler: async (a = {}) => {
      if (!a.code?.trim()) return help;
      if (a.dryRun !== undefined && typeof a.dryRun !== 'boolean') throw new Error('dryRun — логическое значение');
      return runSandbox(a.code, role, allowed, {
        help,
        dryRun: a.dryRun,
        timeoutMs: 1000 * Math.max(1, Math.min(600, Number(a.timeout) || 60)),
      });
    },
  };
}
export function roleTools(role, list, cm) {
  const ordinary = list.map((t) => ({ ...t, handler: cm[t.name] }));
  const only = process.env.TFC_CODE_ONLY === '1';
  if (!only && process.env.TFC_CODE_MODE !== '1') return ordinary;
  const tool = codeTool(role, list);
  return only ? [tool] : [...ordinary, tool];
}

function validate(t, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Аргументы — объект');
  const schema = t.inputSchema;
  for (const key of schema.required ?? []) if (args[key] == null) throw Error('Нужно поле ' + key);
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties ?? {}, k)) throw Error('Неизвестный аргумент ' + k);
    const { type, enum: values } = schema.properties[k];
    const actual = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    if (type && ![type].flat().includes(actual) && !(type === 'integer' && Number.isInteger(v)))
      throw Error(k + ': ожидается ' + type);
    if (values && !values.includes(v)) throw Error('Недопустимое значение ' + k);
  }
  if (schema.properties?.baseRevision && !String(args.baseRevision ?? '').trim()) throw Error('Нужен baseRevision');
}
export async function runSandbox(
  source,
  role,
  list,
  { help = '', timeoutMs = 60000, dryRun = false, handlerURL = new URL('./code-handler.mjs', import.meta.url) } = {},
) {
  if (source.length > 64000) throw Error('Скрипт длиннее 64000 символов');
  const shared = new SharedArrayBuffer(2 ** 20 + 4);
  const length = new Int32Array(shared, 0, 1);
  const names = list.map((t) => t.name);
  const engine = new Worker(new URL('./code-engine.mjs', import.meta.url), {
    workerData: { source, names, help, shared },
    execArgv: [],
  });
  const transcript = [],
    images = [];
  let handler,
    timer,
    callTimer,
    current,
    imageBytes = 0,
    done = false;
  try {
    return await new Promise((resolve) => {
      function record(error, size = 0) {
        if (!current) return;
        const { name, start } = current;
        const event = { name, job: current.job, ms: Date.now() - start, size, error: !!error };
        transcript.push(event);
        console.error(JSON.stringify({ role, at: new Date().toISOString(), actor: NICK, dryRun, ...event }));
        current = null;
      }
      function finish({ text, error }) {
        if (done) return;
        done = true;
        record(error);
        const tail = transcript
          .map((t) => t.name + (t.job ? ' #' + t.job : '') + ' ' + t.ms + 'мс ' + t.size + 'Б' + (t.error ? ' !' : ''))
          .join(', ');
        let body = text;
        if (error) {
          try {
            body = 'Ошибка скрипта: ' + JSON.stringify({ error });
          } catch {
            body = 'Ошибка скрипта: не удалось сериализовать ошибку';
          }
        }
        resolve({ text: clip(body) + (tail ? '\nВызовы: ' + tail : ''), images, ...(error ? { error } : {}) });
      }
      const fail = (e) => finish({ error: { call: current?.name, message: String(e.message ?? e) } });
      function reply({ value, error, images: png = [] }) {
        if (done) return;
        clearTimeout(callTimer);
        try {
          for (const image of png) {
            if (images.length >= 4) break;
            const buffer = image instanceof Uint8Array ? Buffer.from(image) : image;
            imageBytes += buffer.length ?? buffer.data.length;
            if (imageBytes > 8 * 1024 * 1024) throw Error('Превышен лимит изображений');
            images.push(buffer);
          }
          if (current?.name === 'stand_submit' || current?.name === 'pack_devserver')
            current.job = String(value).match(/^Задание ([a-z0-9_-]+)/i)?.[1];
          let data = Buffer.from(JSON.stringify({ value, error }));
          if (data.length > shared.byteLength - 4) {
            error = 'Ответ больше 1 МиБ, сузьте запрос';
            data = Buffer.from(JSON.stringify({ error }));
          }
          record(error, data.length);
          new Uint8Array(shared, 4).set(data);
          Atomics.store(length, 0, data.length);
          Atomics.notify(length, 0);
        } catch (e) {
          fail(e);
        }
      }
      timer = setTimeout(() => fail(Error('Истёк общий тайм-аут')), timeoutMs);
      engine.on('error', fail).on('exit', () => fail(Error('Интерпретатор остановлен')));
      engine.on('message', (msg) => {
        if (done) return;
        if (!Object.hasOwn(msg, 'input')) return finish(msg);
        if (transcript.length >= 32) return fail(Error('Лимит 32 вызова'));
        try {
          let { name, args } = JSON.parse(msg.input);
          const tool = list.find((t) => t.name === name);
          if (!tool) throw Error('Недоступная функция');
          current = { name, start: Date.now() };
          validate(tool, args);
          if (
            role === 'read' &&
            ((name === 'guide_get' && 'file' in args) || (name === 'schematic_get' && 'save' in args))
          )
            throw Error('Сохранение файла доступно только напрямую');
          if (name === 'stand_wait' && !(args.timeout >= 60 && args.timeout * 1000 < timeoutMs))
            throw Error('Укажите timeout ожидания от 60 с и больший общий timeout');
          if (name === 'pack_devserver') {
            name = 'stand_submit';
            args = { ...args, kind: 'server' };
          }
          if (name === 'stand_submit') args.wait = 0;
          if (dryRun) return reply({ value: { dryRun: true, name } });
          if (role !== 'read' && NICK === UNKNOWN_NICK) throw Error('Нужна подпись TFC_AGENT_NICK');
          if (!handler) {
            handler = new Worker(handlerURL, {
              workerData: { role },
              execArgv: [],
            });
            handler
              .on('message', reply)
              .on('error', fail)
              .on('exit', () => fail(Error('Обработчик остановлен')));
          }
          callTimer = setTimeout(
            () => fail(Error('Истёк тайм-аут вызова')),
            name === 'stand_wait' ? (args.timeout + 5) * 1000 : 30000,
          );
          handler.postMessage({ name, args });
        } catch (e) {
          reply({ error: e.message });
        }
      });
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(callTimer);
    await Promise.all([engine.terminate(), handler?.terminate()]);
  }
}
