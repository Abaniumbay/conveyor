#!/usr/bin/env bash
# Runs a test command COUNT times in a row while a separate workload keeps the machine busy, and stops at the first failure.
#
#   scripts/repeat-test.sh COUNT COMMAND [ARGUMENT...]
#
# Each run is a fresh run of COMMAND with the same arguments, announced as "run N of COUNT". The first command that fails ends
# the script with that command's own exit code. The workload starts before the first run and stops after the last or after the
# failure. By default it is one busy loop per processor; REPEAT_WORKLOAD_START and REPEAT_WORKLOAD_STOP replace it with
# commands (the start command must return at once).
set -euo pipefail

count="${1:?usage: repeat-test.sh COUNT COMMAND [ARGUMENT...]}"
shift
test "$#" -gt 0

spinners=()
start_workload() {
  local index
  for ((index = 0; index < $(nproc); index++)); do
    (while :; do :; done) &
    spinners+=("$!")
  done
}
stop_workload() {
  if [ -n "${REPEAT_WORKLOAD_STOP:-}" ]; then
    eval "$REPEAT_WORKLOAD_STOP"
  elif [ "${#spinners[@]}" -gt 0 ]; then
    kill "${spinners[@]}" 2> /dev/null || :
    wait "${spinners[@]}" 2> /dev/null || :
  fi
}
trap stop_workload EXIT

if [ -n "${REPEAT_WORKLOAD_START:-}" ]; then
  eval "$REPEAT_WORKLOAD_START"
else
  start_workload
fi

for ((run = 1; run <= count; run++)); do
  echo "run $run of $count"
  "$@"
done
