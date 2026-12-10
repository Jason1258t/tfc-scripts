#!/usr/bin/env node
/**
 * Сетевая изоляция игровой цепочки стенда (dev #450): обёртка запуска SDK-воркера под `bwrap --unshare-net` —
 * отдельный network namespace. Внутри единственный интерфейс lo (bwrap поднимает его сам), маршрутов вне loopback
 * нет, внешний TCP и DNS недоступны; loopback TCP работает — RCON, сервер и клиент общаются, как в задаче.
 *
 * Почему bwrap: на home-server (Ubuntu, apparmor_restrict_unprivileged_userns=1) голый unshare не может создать netns
 * (детям userns AppArmor-профиль запрещает capability), а systemd-user молча игнорирует PrivateNetwork (в журнале
 * юнита «lacks privileges for network namespace, proceeding without»); bwrap идёт с профилем Ubuntu, который
 * разрешает ему userns и поднятый lo. Дети bwrap capabilities не имеют — изоляции игры это не мешает: сама игра
 * прав не требует. Требования: Linux и bwrap. Прод-воркер запускается под этой обёрткой;
 * внешний родитель сохраняет проверку живых Java-потомков в каждом результате SDK.
 *
 *   node scripts/stand-netns.mjs proof <файл>                      — проверить изоляцию текущего процесса (внутри ns)
 *   node scripts/stand-netns.mjs worker --proof <файл> -- <команда> — перезапуститься под bwrap, записать proof,
 *                                                                    исполнить команду (stdio и код — насквозь)
 *
 * Строка итога «Сеть: …» и полный протокол — в файле proof; провал проверки (не только lo, внешний TCP ответил,
 * DNS ответил, loopback не работает) — код выхода 86, воркер под такой обёрткой не стартует.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import dns from 'node:dns/promises';
import { observeWorker } from './stand-network-evidence.mjs';

const NETNS_ENV = 'TFC_STAND_NETNS';
const inside = () => process.env[NETNS_ENV] === 'inside';

const findBwrap = () => {
  if (process.env.TFC_STAND_BWRAP) return process.env.TFC_STAND_BWRAP;
  for (const p of ['/usr/bin/bwrap', '/bin/bwrap']) if (fs.existsSync(p)) return p;
  const r = spawnSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
};

/** Аргументы bwrap: полная файловая система, новая сеть, lo поднимает bwrap; остальное (pid, ipc, fs) — общие */
const bwrapArgs = (bwrap, cmd) => [bwrap, '--unshare-net', '--dev-bind', '/', '/', '--', ...cmd];

const tcpProbe = (host, port, ms) =>
  new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => {
      s.destroy();
      resolve(`таймаут ${ms} мс`);
    }, ms);
    s.on('connect', () => {
      clearTimeout(t);
      s.destroy();
      resolve('СОЕДИНЕНИЕ УДАЛОСЬ');
    });
    s.on('error', (e) => {
      clearTimeout(t);
      resolve(e.code ?? e.message);
    });
  });

const loopbackProbe = (ms) =>
  new Promise((resolve) => {
    const srv = net.createServer((c) => c.end('ok'));
    srv.on('error', (e) => resolve(`нет (${e.code ?? e.message})`));
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const c = net.connect({ host: '127.0.0.1', port });
      c.on('data', () => {
        c.destroy();
        srv.close();
        resolve('да');
      });
      c.on('error', (e) => {
        srv.close();
        resolve(`нет (${e.code ?? e.message})`);
      });
      setTimeout(() => {
        srv.close();
        resolve(`таймаут ${ms} мс`);
      }, ms).unref();
    });
  });

const nsLink = (name) => {
  try {
    return fs.readlinkSync(`/proc/self/ns/${name}`);
  } catch {
    return null;
  }
};

/** Список интерфейсов из /proc/net/dev (linux); на другой ОС — null */
const interfaces = () => {
  try {
    return fs
      .readFileSync('/proc/net/dev', 'utf8')
      .split('\n')
      .slice(2)
      .map((l) => l.split(':')[0].trim())
      .filter(Boolean);
  } catch {
    return null;
  }
};

/** Основная таблица маршрутов IPv4 (/proc/net/route); вне loopback маршрутов быть не должно */
const ipv4Routes = () => {
  try {
    return fs
      .readFileSync('/proc/net/route', 'utf8')
      .split('\n')
      .slice(1)
      .filter((l) => l.trim())
      .map((l) => l.split(/\t/)[0]);
  } catch {
    return null;
  }
};

/**
 * Проверка изоляции текущего процесса: { ok, line, text } — ok = только lo, внешних маршрутов нет,
 * внешний TCP не соединяется, DNS не отвечает, loopback TCP работает. text — протокол для файла proof.
 */
export async function netnsProof() {
  const ifs = interfaces();
  const routes = ipv4Routes();
  const ext = await Promise.all([tcpProbe('1.1.1.1', 443, 3000), tcpProbe('8.8.8.8', 53, 3000)]);
  const extBlocked = ext.every((r) => !/УДАЛОСЬ/.test(r));
  let dnsNote;
  try {
    await dns.resolve('maven.neoforged.net');
    dnsNote = 'ОТВЕТИЛ — изоляции нет';
  } catch (e) {
    dnsNote = e.code ?? e.message;
  }
  const dnsBlocked = !/ОТВЕТИЛ/.test(dnsNote);
  const loopback = await loopbackProbe(3000);
  const loOnly = !!ifs && ifs.length === 1 && ifs[0] === 'lo';
  const noRoutes = routes !== null && routes.every((dev) => dev === 'lo');
  const ok = loOnly && noRoutes && extBlocked && dnsBlocked && loopback === 'да';
  const text = [
    `Проверка сетевой изоляции прогона (netns): ${ok ? 'ПРОЙДЕНА' : 'ПРОВАЛ'}`,
    `namespace: net=${nsLink('net') ?? '—'}, user=${nsLink('user') ?? '—'}; обёртка: bwrap --unshare-net`,
    `интерфейсы: ${ifs ? ifs.join(', ') : '/proc/net/dev недоступен'}`,
    `маршруты IPv4 (основная таблица): ${routes ? (routes.length ? routes.join(', ') : 'нет') : '—'}`,
    `внешний TCP: 1.1.1.1:443 — ${ext[0]}; 8.8.8.8:53 — ${ext[1]}`,
    `DNS (maven.neoforged.net): ${dnsNote}`,
    `loopback TCP (bind 127.0.0.1 + connect): ${loopback}`,
    '',
    'Ожидание: интерфейс только lo (поднят bwrap), маршрутов вне loopback нет, внешний TCP и DNS недоступны,',
    'loopback TCP работает (RCON, сервер, клиент). Провал любой строки — прогон не засчитан.',
    '',
  ].join('\n');
  const line = ok
    ? `Сеть: namespace ${nsLink('net')}: интерфейс только lo, внешних маршрутов нет, внешний TCP блокирован, DNS недоступен, loopback TCP работает`
    : `Сеть: namespace ${nsLink('net') ?? 'нет'} — ИЗОЛЯЦИЯ ПРОВАЛЕНА; подробности в proof`;
  return { ok, line, text, namespace: nsLink('net'), checkedAt: new Date().toISOString() };
}

/** Дописать proof в файл (с отметкой времени); вернуть { ok, line } */
export async function writeProof(file) {
  const p = await netnsProof();
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()}\n${p.text}\n`);
    fs.writeFileSync(`${file}.json`, JSON.stringify(p, null, 2));
  }
  return p;
}

/** Режим worker: [--proof <файл>] -- <команда…>. Снаружи — перезапуск под bwrap; внутри — proof + команда. */
async function workerCmd(argv) {
  const proofAt = argv.indexOf('--proof');
  const proofFile = proofAt >= 0 ? argv[proofAt + 1] : null;
  const sep = argv.indexOf('--');
  const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
  if (!cmd.length) throw new Error('worker: после «--» нужна команда (например, … cli.mjs serve …)');
  if (!inside()) {
    if (process.platform !== 'linux') throw new Error('обёртка netns — только на Linux-хосте стенда (home-server)');
    const bwrap = findBwrap();
    if (!bwrap) throw new Error('bwrap не найден (на home-server есть; TFC_STAND_BWRAP — свой путь)');
    const [file, ...args] = bwrapArgs(bwrap, [process.execPath, ...process.argv.slice(1)]);
    if (!proofFile) throw new Error('worker: нужен --proof <файл> для доказательств каждого прогона');
    // Не используем spawnSync: внешний родитель должен наблюдать живые процессы внутри bwrap.
    const child = spawn(file, args, {
      stdio: 'inherit',
      env: { ...process.env, [NETNS_ENV]: 'inside' },
    });
    let failed = false;
    const records = new Map();
    const timer = setInterval(() => {
      try {
        observeWorker(child.pid, proofFile, records);
      } catch (error) {
        console.error(error.message);
        failed = true;
        child.kill('SIGTERM');
      }
    }, 500);
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
    child.on('error', (error) => {
      console.error(error.message);
      clearInterval(timer);
      process.exit(86);
    });
    child.on('close', (code, signal) => {
      clearInterval(timer);
      process.exit(failed ? 86 : signal ? 143 : (code ?? 86));
    });
    return;
  }
  const p = await writeProof(proofFile);
  console.log(p.line);
  if (!p.ok) process.exit(86);
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: process.env });
  const forward = (sig) => {
    if (child.pid) {
      try {
        process.kill(-child.pid, sig);
      } catch {
        child.kill(sig);
      }
    }
  };
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => forward(s));
  child.on('close', (code, signal) => process.exit(signal ? 128 + 15 : (code ?? 1)));
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'proof')
  await writeProof(rest[0]).then(
    (p) => console.log(p.text),
    (e) => console.error(e.message),
  );
else if (cmd === 'worker') await workerCmd(rest).catch((e) => (console.error(e.message), process.exit(1)));
else console.error('команда: proof <файл> | worker [--proof <файл>] -- <команда…>');
if (cmd !== 'worker') process.exit(cmd === 'proof' ? 0 : 1);
