/** Только для защищённых точек входа Linux. Отказ до загрузки CLI, cron и исполнительных модулей. */
import { admit, demand, priorLocks } from './stand-admission.mjs';
demand(process.platform === 'linux' && process.getuid() === 1000);
priorLocks(false);
admit();
