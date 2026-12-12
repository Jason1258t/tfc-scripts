#!/usr/bin/env node
/**
 * Запуск тестов правил Firestore (firestore.rules) на локальном эмуляторе.
 *
 * 1. Проверяет наличие Java (эмулятор Firestore — Java-процесс).
 * 2. Поднимает `firebase emulators:start --only firestore --project demo-tfc-rules`.
 * 3. Ждёт, пока порт 8080 примет соединения.
 * 4. Запускает `vitest run test/firestore-rules/`.
 * 5. Останавливает эмулятор и возвращает код выхода тестов.
 *
 * Использование: node scripts/test-firestore-rules.mjs
 * В CI вызывается из отдельного job (см. .github/workflows/ci.yml).
 */
import { spawn } from 'node:child_process';
import { Socket } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const EMULATOR_PORT = 8080;
const EMULATOR_HOST = '127.0.0.1';
const EMULATOR_PROJECT = 'demo-tfc-rules';

let emulatorProc = null;

function log(msg) {
  console.log(`[test-firestore-rules] ${msg}`);
}

function requireJava() {
  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  try {
    fs.accessSync(java, fs.constants.X_OK);
    return java;
  } catch {
    log(`ОШИБКА: Java не найдена или не исполнима (ожидается ${java}). Установите JDK и задайте JAVA_HOME/PATH.`);
    process.exit(1);
  }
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

function runEmulator() {
  const firebase = path.join(ROOT, 'node_modules', '.bin', 'firebase');
  const args = ['emulators:start', '--only', 'firestore', '--project', EMULATOR_PROJECT];
  emulatorProc = spawn(firebase, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, CI: 'true' },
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
  log(`Java: ${java}`);

  log('Запуск эмулятора Firestore...');
  runEmulator();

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
    env: {
      ...process.env,
      PATH: `${path.dirname(java)}:${process.env.PATH ?? ''}`,
      JAVA_HOME: process.env.JAVA_HOME || '',
    },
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

main().catch((e) => {
  log(`Непойманная ошибка: ${e.message}`);
  if (emulatorProc) emulatorProc.kill();
  process.exit(1);
});
