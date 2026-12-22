// Одноразовый поток. В QuickJS попадают только строки JSON, без объектов и функций Node.
import { parentPort, workerData } from 'node:worker_threads';
import { getQuickJS } from 'quickjs-emscripten';
const { source, names, help, shared } = workerData;
const length = new Int32Array(shared, 0, 1);
const bytes = new Uint8Array(shared, 4);
const vm = (await getQuickJS()).newContext();
vm.runtime.setMemoryLimit(32 * 1024 * 1024);
vm.runtime.setMaxStackSize(512 * 1024);
let deadline = performance.now() + 5000;
vm.runtime.setInterruptHandler(() => performance.now() > deadline);
const bridge = vm.newFunction('dispatch', (payload) => {
  if (vm.typeof(payload) !== 'string') return vm.undefined;
  const input = vm.getString(payload);
  if (input.length > 262144) throw new Error('Слишком большой вызов');
  Atomics.store(length, 0, 0);
  parentPort.postMessage({ input });
  const start = performance.now();
  Atomics.wait(length, 0, 0);
  deadline += performance.now() - start;
  return vm.newString(new TextDecoder().decode(bytes.subarray(0, Atomics.load(length, 0))));
});
vm.setProp(vm.global, 'dispatch', bridge);
bridge.dispose();
function evaluate(body, file) {
  const result = vm.evalCode(body, file);
  if (result.error) throw vm.dump(result.error);
  return result.value;
}
try {
  evaluate(
    `((send)=>{
 delete globalThis.dispatch
 const logs=[], log=(...args)=>{if(logs.length<50)logs.push(args.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ').slice(0,2000))}
 globalThis.console={log,info:log,warn:log,error:log,debug:log}
 globalThis.help=()=>${JSON.stringify(help)}
 globalThis.tools=Object.create(null)
 for(const name of ${JSON.stringify(names)})globalThis[name]=tools[name]=async(args={})=>{
 const result=JSON.parse(send(JSON.stringify({name,args})))
 if(result.error)throw Object.assign(new Error(result.error),{call:name,args})
 return result.value
 }
 globalThis.finish=value=>[...logs,value===undefined?'Скрипт выполнен (вернул undefined — используйте return).':typeof value==='object'?JSON.stringify(value,null,1):String(value)].join('\\n').slice(0,21000)
 })(dispatch)`,
    'tools.js',
  ).dispose();
  const script = evaluate('(async()=>{\n' + source + '\n})().then(finish)', 'code.js');
  const pending = vm.resolvePromise(script);
  const jobs = vm.runtime.executePendingJobs();
  if (jobs.error) throw vm.dump(jobs.error);
  // Нет оставшихся заданий и внешних таймеров, новый промис сам не разрешится.
  const result = await Promise.race([
    pending,
    new Promise((_, reject) => setImmediate(() => reject(Error('Промис не завершён')))),
  ]);
  if (result.error) throw vm.dump(result.error);
  if (vm.typeof(result.value) !== 'string') throw Error('Неверный формат результата');
  parentPort.postMessage({ text: vm.getString(result.value) });
} catch (error) {
  const stack = String(error?.stack ?? '').slice(0, 1500);
  const [, line, column] = stack.match(/code\.js:(\d+)(?::(\d+))?/) ?? [];
  parentPort.postMessage({
    error: {
      call: error?.call,
      args: error?.args,
      message: String(error?.message ?? error),
      stack,
      line: line ? Math.max(1, line - 1) : undefined,
      column: Number(column) || undefined,
    },
  });
}
