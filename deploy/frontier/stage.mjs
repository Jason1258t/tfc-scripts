/** Сборка макета вне рабочих путей. Установки, изменения окружения и управления службами нет. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checksum, demand } from '../../stand-admission.mjs';

export function stage() {
  const target = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stand-1249-stage-')));
  const source = path.dirname(fileURLToPath(import.meta.url));
  const manifest = {};
  function copy(from, to) {
    const bytes = fs.readFileSync(path.join(source, from));
    const file = path.join(target, to);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    manifest[to] = checksum(bytes);
  }
  for (const name of ['frontier-disposable-03.service', 'frontier-command-03.socket', 'frontier-command-03@.service'])
    copy(name, 'etc/systemd/system/' + name);
  for (const unit of ['minecraft-stand', 'minecraft-stand-pool-home', 'minecraft-stand-pool-queue'])
    copy('admission.conf', 'home/master/.config/systemd/user/' + unit + '.service.d/90-admission.conf');
  copy('admission.env', 'review/legacy-env.fragment');
  return {
    target,
    manifest,
    rollback() {
      for (const [to, sha] of Object.entries(manifest)) {
        const file = path.join(target, to);
        demand(fs.realpathSync(file) === file && checksum(fs.readFileSync(file)) === sha);
      }
      const dirs = new Set();
      for (const to of Object.keys(manifest)) {
        const file = path.join(target, to);
        fs.unlinkSync(file);
        for (let d = path.dirname(file); d !== target; d = path.dirname(d)) dirs.add(d);
      }
      for (const d of [...dirs].sort((a, b) => b.length - a.length)) fs.rmdirSync(d);
      fs.rmdirSync(target);
    },
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  demand(process.argv.length === 2);
  const plan = stage();
  plan.rollback();
  console.log(JSON.stringify({ files: plan.manifest, rollback: !fs.existsSync(plan.target) }));
}
