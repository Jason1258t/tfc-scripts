/** Только передача команды в существующий закрытый сокет. */
import fs from 'node:fs';
import { gate } from './stand-admission.mjs';
import { relay } from './stand-disposable-relay.mjs';
import { controlRoot } from './stand-frontier-supervisor.mjs';
import { forwardControl } from './stand-control-channel.mjs';
try {
  if (process.argv.length !== 3 || !['control', 'disposable'].includes(process.argv[2])) throw new Error();
  const system = process.argv[2] === 'disposable';
  if (system && !(process.platform === 'linux' && process.getuid() === 1000 && fs.existsSync(gate))) throw new Error();
  console.log(JSON.stringify(system ? await relay(process.stdin) : await forwardControl(process.stdin, controlRoot())));
} catch {
  console.error('Нет подтверждения действия. Сверьте номер в журнале выделенного окна.');
  process.exitCode = 1;
}
