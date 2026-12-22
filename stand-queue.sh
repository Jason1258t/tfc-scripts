#!/usr/bin/env bash
# Исполнитель очереди стенда (dev #310) на home-server: задания агентов, в простое — проверка печати схем (dev #305).
# Cron раз в минуту запускает исполнителя, flock оставляет один экземпляр:
# Для master на home-server включён linger: рабочие файлы в /dev/shm переживают выход из SSH (dev #374).
#   * * * * * $HOME/tfc-stand/print-worker/repo/scripts/stand-queue.sh >> $HOME/tfc-stand/queue/serve.log 2>&1
# Код — клон main (git pull перед запуском; исполнитель сам выходит, когда в origin/main новый код), ключ —
# ~/tfc-stand/print-worker/env (TFC_PACK_URL, TFC_PACK_TOKEN — ключ роли worker). Установка — docs/state/infra.md.
set -euo pipefail
base="$HOME/tfc-stand/print-worker"
mkdir -p "$HOME/tfc-stand/queue"
exec 9>"$HOME/tfc-stand/queue/lock"
flock -n 9 || exit 0
export JAVA_HOME="$HOME/.local/opt/tfc-stand/java"
export PATH="$HOME/.local/opt/tfc-stand/node/bin:$JAVA_HOME/bin:$PATH"
set -a
# shellcheck disable=SC1091
. "$base/env"
set +a
cd "$base/repo"
if [[ -f scripts/stand-queue.mjs ]]; then
  entry="scripts/stand-queue.mjs"
else
  entry="stand-queue.mjs"
fi
if [[ -n "${TFC_STAND_PROFILE:-}" ]]; then
  exec node "$entry" serve --no-pull
fi
if [[ "$entry" == "scripts/stand-queue.mjs" ]]; then
  before=$(git rev-parse HEAD)
  git pull -q --ff-only || { node scripts/stand-runtime.mjs; echo "Обновление runtime не прошло; запуск остановлен, локальные коммиты сохранены"; exit 1; }
  node --input-type=module -e "import {runtimeStatus, requireCurrentRuntime} from './scripts/stand-runtime.mjs'; requireCurrentRuntime(runtimeStatus(process.cwd()));"
  if [ "$before" != "$(git rev-parse HEAD)" ] && ! git diff --quiet "$before" HEAD -- package-lock.json; then
    npm ci --ignore-scripts --no-audit --no-fund
  fi
fi
exec node "$entry" serve
