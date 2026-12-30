import { installedIdentity } from '@tfc/minecraft-stand/identity';

export async function requireControlSdk() {
  const sdk = await installedIdentity();
  if (sdk.version !== '0.14.1' || sdk.sha256 !== 'b6763b73f066153ee4073e90d0179fe649b666469209bfcd6560d74ac2487e7d')
    throw new Error('unsupported: нет проверенного SDK управления');
}

/** Временный ключ попадает только в stdin закрытого транспорта. */
export function controlCommand(command) {
  if (
    !command ||
    Object.getPrototypeOf(command) !== Object.prototype ||
    Object.keys(command).some((k) => !['action', 'run', 'lease', 'generation', 'seq', 'input'].includes(k)) ||
    !['frame', 'input', 'prepare', 'interrupt', 'recover', 'stop', 'status'].includes(command.action) ||
    ![command.run, command.lease].every((s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(s)) ||
    ![command.seq, command.generation].every((n) => Number.isSafeInteger(n) && n > 0) ||
    (command.input !== undefined) !== (command.action === 'input') ||
    Buffer.byteLength(JSON.stringify(command)) > 1024
  )
    throw new Error('Неверная команда выделенного окна');
  return command;
}

export async function forwardControl(stream, root) {
  if (!root) throw new Error('unsupported: канал не настроен');
  let size = 0;
  const chunks = [];
  for await (const part of stream) {
    size += part.length;
    if (size > 2048) throw new Error('Слишком большая команда');
    chunks.push(part);
  }
  const { token, command } = JSON.parse(Buffer.concat(chunks));
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new Error('Нет ключа окна');
  await requireControlSdk();
  const { requestControl } = await import('@tfc/minecraft-stand/scoped-socket');
  return requestControl(root, controlCommand(command), token);
}
