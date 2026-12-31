/** От master к отдельному UID. Только одна ограниченная команда, без запуска владельца. */
import fs from 'node:fs';
import net from 'node:net';
import { controlCommand } from './stand-control-channel.mjs';
import { demand } from './stand-admission.mjs';

export async function relay(stream, socket = '/run/frontier-1198-04.sock') {
  const stat = fs.lstatSync(socket);
  demand(
    stat.isSocket() && stat.uid === process.getuid() && !(stat.mode & 0o077) && fs.realpathSync(socket) === socket,
  );
  const chunks = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    demand(size <= 2048);
    chunks.push(part);
  }
  const { token, command } = JSON.parse(Buffer.concat(chunks));
  demand(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token));
  controlCommand(command);
  demand(['status', 'prepare', 'interrupt', 'recover', 'stop'].includes(command.action));
  const client = net.connect(socket);
  const timer = setTimeout(() => client.destroy(new Error('Неизвестный ответ владельца')), 100000);
  try {
    client.end(JSON.stringify({ token, command }));
    let answer = Buffer.alloc(0);
    for await (const part of client) {
      demand(answer.length + part.length <= 65536);
      answer = Buffer.concat([answer, part]);
    }
    const result = JSON.parse(answer);
    demand(
      result.run === command.run &&
        result.seq === command.seq &&
        (command.action === 'status' || result.action === command.action),
    );
    return result;
  } finally {
    clearTimeout(timer);
    client.destroy();
  }
}
