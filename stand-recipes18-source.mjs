/** Отдельная точка входа для чтения. Не импортирует команды выдачи или обновления. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedIdentity } from '@tfc/minecraft-stand/identity';
import { readBounded } from '@tfc/minecraft-stand/artifact-v1';
import { installedStandRelease } from './stand-installed-release.mjs';
import { sourceRecipes } from './stand-recipes18.mjs';

const home = os.homedir();
const state = path.join(home, '.config/tfc/recipes18');
const here = path.dirname(fileURLToPath(import.meta.url));
const deny = () => {
  throw new Error('unsupported: адресное чтение отключено');
};
async function readGrant() {
  const dir = await fs.lstat(state);
  const file = await fs.lstat(path.join(state, 'grant.json'));
  if (!dir.isDirectory() || !file.isFile() || [dir, file].some((s) => s.uid !== process.getuid() || s.mode & 0o077))
    deny();
  const grant = JSON.parse(await readBounded(state, 'grant.json', 4096));
  if (
    typeof grant.queue !== 'string' ||
    !path.isAbsolute(grant.queue) ||
    path.normalize(grant.queue) !== grant.queue ||
    grant.queue.endsWith('/')
  )
    deny();
  const queue = await fs.lstat(grant.queue);
  if (!queue.isDirectory() || queue.uid !== process.getuid() || queue.mode & 0o022) deny();
  await fs.access(path.join(grant.queue, 'jobs'), fs.constants.R_OK | fs.constants.X_OK);
  await fs.access(state, fs.constants.W_OK);
  return grant;
}

async function serve() {
  if (process.argv[2] !== 'recipes18') deny();
  if (here.endsWith('/node_modules/@tfc/scripts')) installedStandRelease(path.resolve(here, '../../..'), here);
  const sdk = await installedIdentity();
  if (sdk.version !== '0.14.0' || sdk.sha256 !== '1c3d93b1c8f3c0b2c66c2a3cf3c56c3e770c5f0da46622e3db6e6d2a935f7fa7')
    deny();
  const grant = await readGrant();
  const result = await sourceRecipes(grant.queue, process.argv.slice(3), grant, state);
  if (JSON.stringify(grant) !== JSON.stringify(await readGrant()) || Date.now() >= grant.end) deny();
  process.stdout.write(JSON.stringify(result) + '\n');
}
serve().catch(() => {
  console.error('unsupported: источник не подтвердил единственный файл');
  process.exitCode = 1;
});
