/** Внешнее наблюдение за Java-потомками bwrap; доказательства дополняют, но не меняют паспорт SDK. */
import fs from 'node:fs';
import path from 'node:path';

export const NETWORK_EVIDENCE = 'network-isolation.json';

export function validateNetworkEvidence(value, runId = null) {
  const probe = value?.probe;
  return Boolean(
    value?.schemaVersion === 1 &&
    (runId === null || value.runId === runId) &&
    probe?.ok === true &&
    typeof probe.namespace === 'string' &&
    typeof value.hostNamespace === 'string' &&
    probe.namespace !== value.hostNamespace &&
    Array.isArray(value.processes) &&
    value.processes.length > 0 &&
    value.processes.every(
      (p) =>
        p?.ok === true &&
        p.namespace === probe.namespace &&
        p.interfaces?.length === 1 &&
        p.interfaces[0] === 'lo' &&
        Array.isArray(p.routes) &&
        p.routes.every((dev) => dev === 'lo'),
    ),
  );
}

const read = (file) => fs.readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const save = (file, value) => {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temp, file);
};

/** Вызывается снаружи namespace; только потомки конкретной обёртки, без чужих процессов хоста. */
export function observeWorker(rootPid, proofFile, records = new Map()) {
  const hostNamespace = fs.readlinkSync('/proc/self/ns/net');
  const activeRoots = new Set();
  const visit = (pid, outputRoot = null) => {
    let children;
    try {
      children = read(`/proc/${pid}/task/${pid}/children`).trim().split(/\s+/).filter(Boolean).map(Number);
      const args = read(`/proc/${pid}/cmdline`).split('\0');
      const at = args.indexOf('--out');
      if (args.includes('run') && at >= 0) {
        outputRoot = args[at + 1];
        activeRoots.add(outputRoot);
      }
      if (outputRoot && path.basename(fs.readlinkSync(`/proc/${pid}/exe`)) === 'java') {
        const probe = json(`${proofFile}.json`);
        const namespace = fs.readlinkSync(`/proc/${pid}/ns/net`);
        const interfaces = read(`/proc/${pid}/net/dev`)
          .split('\n')
          .slice(2)
          .filter((line) => line.includes(':'))
          .map((line) => line.split(':')[0].trim());
        const routes = [
          ...read(`/proc/${pid}/net/route`)
            .trim()
            .split('\n')
            .slice(1)
            .map((line) => line.split(/\s+/)[0]),
          ...read(`/proc/${pid}/net/ipv6_route`)
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => line.trim().split(/\s+/).at(-1)),
        ];
        const sample = { pid, namespace, interfaces, routes, observedAt: new Date().toISOString() };
        sample.ok =
          probe.ok &&
          namespace === probe.namespace &&
          namespace !== hostNamespace &&
          interfaces.length === 1 &&
          interfaces[0] === 'lo' &&
          routes.every((dev) => dev === 'lo');
        if (!sample.ok) throw new Error(`Java ${pid}: сетевая изоляция нарушена`);
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        for (const name of fs.readdirSync(outputRoot)) {
          // SDK workspace: <work>/<runId>-<mkdtemp>/<step>/game. Не переписываем прошлую попытку recovery.
          if (!cwd.split(path.sep).some((part) => part.startsWith(`${name}-`))) continue;
          const output = path.join(outputRoot, name);
          if (!fs.statSync(output).isDirectory()) continue;
          let record = records.get(output);
          if (!record) {
            record = { schemaVersion: 1, runId: name, probe, hostNamespace, processes: [] };
            records.set(output, record);
          }
          if (!record.processes.some((p) => p.pid === pid)) record.processes.push(sample);
          save(path.join(output, NETWORK_EVIDENCE), record);
        }
      }
    } catch (error) {
      // Процесс может завершиться между чтениями /proc; остальные ошибки останавливают воркер.
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
    for (const child of children ?? []) visit(child, outputRoot);
  };
  visit(rootPid);
  for (const output of records.keys()) if (!activeRoots.has(path.dirname(output))) records.delete(output);
  return records;
}
