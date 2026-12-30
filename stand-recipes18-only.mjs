/** Отдельная команда Mac. Принимает только один идентификатор или запрос возможностей. */
import { recipes18Remote } from './stand-queue-remote.mjs';
try {
  if (process.argv.length > 3) throw new Error('Ожидается только ID завершённого задания');
  console.log(JSON.stringify(await recipes18Remote(process.argv[2])));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
