#!/usr/bin/env node
/**
 * Запуск тестов правил Firestore (firestore.rules) на локальном эмуляторе.
 *
 * 1. Находит Java (JAVA_HOME, затем PATH) и проверяет, что она запускается (эмулятор Firestore — Java-процесс).
 * 2. Поднимает `firebase emulators:start --only firestore --project demo-tfc-rules`.
 * 3. Ждёт, пока порт 8080 примет соединения.
 * 4. Запускает `vitest run test/firestore-rules/`.
 * 5. Останавливает эмулятор и возвращает код выхода тестов.
 *
 * Использование: node scripts/test-firestore-rules.mjs
 * В CI вызывается из отдельного job (см. .github/workflows/ci.yml).
 */
import { spawn, spawnSync } from 'node:child_process';
import { Socket } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const EMULATOR_PORT = 8080;
const EMULATOR_HOST = '127.0.0.1';
const EMULATOR_PROJECT = 'demo-tfc-rules';
const JAVA_BIN = process.platform === 'win32' ? 'java.exe' : 'java';

let emulatorProc = null;

function log(msg) {
  console.log(`[test-firestore-rules] ${msg}`);
}

/** Файл существует и исполним: `fs.accessSync('java')` — это файл в текущем каталоге, а не поиск по PATH. */
function executableFile(file) {
  try {
    fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Где взять java: сначала `$JAVA_HOME/bin/java`, затем каталоги PATH. `home` — только проверенный JAVA_HOME
 * (найденную по PATH java в чужой JAVA_HOME не выдаём). Не найдена — `null`.
 */
export function findJava(env = process.env) {
  const home = env.JAVA_HOME?.trim();
  if (home) {
    const java = path.join(home, 'bin', JAVA_BIN);
    if (executableFile(java)) return { java, home, source: '$JAVA_HOME' };
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const java = path.join(dir, JAVA_BIN);
    if (executableFile(java)) return { java, home: null, source: `PATH (${dir})` };
  }
  return null;
}

/** Найденная java, которая действительно запускается; иначе — понятная причина (и `null` для выхода с кодом 1). */
export function requireJava(env = process.env) {
  const java = findJava(env);
  if (!java) {
    log(
      `ОШИБКА: Java не найдена. JAVA_HOME: ${env.JAVA_HOME?.trim() || 'не задан'}; в PATH ` +
        `(${env.PATH || 'пусто'}) нет ${JAVA_BIN}. Нужен JDK 21: задайте JAVA_HOME или добавьте его bin в PATH ` +
        `(в CI — actions/setup-java).`,
    );
    return null;
  }
  const probe = spawnSync(java.java, ['-version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    const reason = probe.error?.message ?? ((probe.stderr || '').trim() || `код ${probe.status}`);
    log(`ОШИБКА: ${java.java} найдена (${java.source}), но не запускается: ${reason}`);
    return null;
  }
  const version = `${probe.stderr || probe.stdout || ''}`.trim().split('\n')[0];
  return { ...java, version };
}

/** Окружение для firebase-tools: настоящий JAVA_HOME и каталог найденной java первыми в PATH. */
export function javaEnv(java) {
  const env = { ...process.env };
  delete env.JAVA_HOME;
  if (java.home) env.JAVA_HOME = java.home;
  env.PATH = `${path.dirname(java.java)}${path.delimiter}${env.PATH ?? ''}`;
  return env;
}

function waitForPort(host, port, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tryConnect = () => {
      const sock = new Socket();
      let timedOut = false;
      const tmr = setTimeout(() => {
        timedOut = true;
        sock.destroy();
        reject(new Error(`порт ${port} не стал доступен за ${timeoutMs}мс`));
      }, 3000);
      sock.once('connect', () => {
        clearTimeout(tmr);
        sock.end();
        resolve();
      });
      sock.once('error', () => {
        if (timedOut) return;
        clearTimeout(tmr);
        sock.end();
        setTimeout(tryConnect, 500);
      });
      sock.connect(port, host);
      if (Date.now() - start > timeoutMs) {
        clearTimeout(tmr);
        sock.destroy();
        reject(new Error(`порт ${port} не стал доступен за ${timeoutMs}мс`));
      }
    };
    tryConnect();
  });
}

function runEmulator(java) {
  const firebase = path.join(ROOT, 'node_modules', '.bin', 'firebase');
  const args = ['emulators:start', '--only', 'firestore', '--project', EMULATOR_PROJECT];
  emulatorProc = spawn(firebase, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...javaEnv(java), CI: 'true' },
  });
  emulatorProc.on('exit', (code, signal) => {
    log(`эмулятор завершён (code=${code}, signal=${signal})`);
  });
  return emulatorProc;
}

function stopEmulator() {
  return new Promise((resolve) => {
    if (!emulatorProc) return resolve();
    const pid = emulatorProc.pid;
    emulatorProc.kill('SIGINT');
    // даём время на корректное завершение
    setTimeout(() => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      resolve();
    }, 5000);
  });
}

async function main() {
  const java = requireJava();
  if (!java) process.exit(1);
  log(`Java: ${java.java} — ${java.version || 'версия не определена'} (${java.source})`);

  log('Запуск эмулятора Firestore...');
  runEmulator(java);

  try {
    await waitForPort(EMULATOR_HOST, EMULATOR_PORT);
    log(`Эмулятор готов на ${EMULATOR_HOST}:${EMULATOR_PORT}`);
  } catch (e) {
    log(e.message);
    await stopEmulator();
    process.exit(1);
  }

  log('Запуск тестов правил...');
  const vitest = path.join(ROOT, 'node_modules', '.bin', 'vitest');
  const testProc = spawn(process.execPath, [vitest, 'run', 'test/firestore-rules/'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: javaEnv(java),
  });

  let code = 1;
  await new Promise((resolve) => {
    testProc.on('exit', (c) => {
      code = c;
      resolve();
    });
  });

  await stopEmulator();

  if (code === 0) log('Все тесты правил Firestore пройдены.');
  else log(`Тесты завершились с кодом ${code}.`);
  process.exit(code);
}

/** Прямой запуск (не импорт из проверочного скрипта). */
const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((e) => {
    log(`Непойманная ошибка: ${e.message}`);
    if (emulatorProc) emulatorProc.kill();
    process.exit(1);
  });
}
