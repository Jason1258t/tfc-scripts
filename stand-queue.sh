#!/usr/bin/env bash
# Исполнитель очереди стенда (dev #310) на home-server: задания агентов, в простое — проверка печати схем (dev #305).
# Cron раз в минуту запускает исполнителя, flock оставляет один экземпляр:
# Для master на home-server включён linger: рабочие файлы в /dev/shm переживают выход из SSH (dev #374).
#   * * * * * $HOME/tfc-stand/print-worker/repo/scripts/stand-queue.sh >> $HOME/tfc-stand/queue/serve.log 2>&1
# При установленном выпуске: /opt/tfc-scripts/node_modules/@tfc/scripts/stand-queue.sh, без git pull.
# Legacy-код — клон main (git pull перед запуском; исполнитель сам выходит, когда в origin/main новый код), ключ —
# ~/tfc-stand/print-worker/env (TFC_PACK_URL, TFC_PACK_TOKEN — ключ роли worker). Установка — docs/state/infra.md.
set -euo pipefail
base="$HOME/tfc-stand/print-worker"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
export JAVA_HOME="$HOME/.local/opt/tfc-stand/java"
export PATH="$HOME/.local/opt/tfc-stand/node/bin:$JAVA_HOME/bin:$PATH"
set -a
# shellcheck disable=SC1090
. "${TFC_QUEUE_ENV_FILE:-$base/env}"
set +a
export TFC_STAND_QUEUE="${TFC_STAND_QUEUE:-$HOME/tfc-stand/queue}"
mkdir -p "$TFC_STAND_QUEUE"
exec 9>"$TFC_STAND_QUEUE/lock"
flock -n 9 || exit 0

# Установленный выпуск не является Git checkout. Владелец меняет pin и prefix в отдельном окне;
# cron никогда не тянет исходники или не пересобирает зависимости.
if [[ -n "${TFC_QUEUE_SCRIPTS_DIR:-}" || "$script_dir" == */node_modules/@tfc/scripts ]]; then
  export TFC_QUEUE_SCRIPTS_DIR="$(cd -- "${TFC_QUEUE_SCRIPTS_DIR:-$script_dir}" && pwd -P)"
  export TFC_QUEUE_CODE_ROOT="$(cd -- "${TFC_QUEUE_CODE_ROOT:-$TFC_QUEUE_SCRIPTS_DIR/../../..}" && pwd -P)"
  [[ -n "${TFC_STAND_PROFILE:-}" ]] || { echo 'Установленный runtime требует TFC_STAND_PROFILE' >&2; exit 1; }
  cd -- "$TFC_QUEUE_CODE_ROOT"
  node "$TFC_QUEUE_SCRIPTS_DIR/stand-installed-release.mjs" "$TFC_QUEUE_CODE_ROOT" "$TFC_QUEUE_SCRIPTS_DIR"
  exec node "$TFC_QUEUE_SCRIPTS_DIR/stand-queue.mjs" serve --no-pull
fi

# Старый Git-режим сохраняется для незавершённых миграций, без автоматического переключения.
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
