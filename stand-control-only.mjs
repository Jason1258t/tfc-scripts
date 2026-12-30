/** Единственный вход отправителя. Не принимает имя программы, путь, PID и аргументы очереди. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import metadata from './package.json' with { type: 'json' };
import { controlCommand, requireControlSdk } from './stand-control-channel.mjs';

try {
  if (process.argv.length !== 3) throw new Error();
  await requireControlSdk();
  if (process.argv[2] === '--version') console.log(metadata.version, '0.14.1');
  else {
    const command = controlCommand(JSON.parse(process.argv[2]));
    if (!/^[a-f0-9]{64}$/.test(process.env.TFC_STAND_CONTROL_TOKEN ?? '')) throw new Error();
    const file = path.join(os.homedir(), '.config/tfc/minecraft-stand-target.json');
    const target = JSON.parse(await fs.readFile(file, 'utf8'));
    if (
      target.kind !== 'ssh' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(target.host) ||
      (process.env.TFC_CLIENT_HOST && process.env.TFC_CLIENT_HOST !== target.host) ||
      (process.env.TFC_STAND_TARGET && process.env.TFC_STAND_TARGET !== file)
    )
      throw new Error();
    process.env.TFC_STAND_TARGET = file;
    process.env.TFC_CLIENT_HOST = target.host;
    const { controlRemote } = await import('./stand-queue-remote.mjs');
    console.log(JSON.stringify(await controlRemote(command)));
  }
} catch {
  console.error('Нет подтверждения действия. Сверьте номер в журнале выделенного окна.');
  process.exitCode = 1;
}
