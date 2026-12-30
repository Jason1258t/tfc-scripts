/** Только передача команды в существующий закрытый сокет. */
import { controlRoot } from './stand-frontier-supervisor.mjs';
import { forwardControl } from './stand-control-channel.mjs';
try {
  if (process.argv.length !== 3 || process.argv[2] !== 'control') throw new Error();
  console.log(JSON.stringify(await forwardControl(process.stdin, controlRoot())));
} catch {
  console.error('Нет подтверждения действия. Сверьте номер в журнале выделенного окна.');
  process.exitCode = 1;
}
