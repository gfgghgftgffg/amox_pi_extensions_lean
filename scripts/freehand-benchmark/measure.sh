#!/bin/bash
set -euo pipefail
umask 077
if (( $# == 0 )); then exec bash "$(dirname "$0")/confirm.sh"; fi
python=${CODEX_PYTHON:-/home/ubuntu/miniforge3/envs/codex/bin/python}
[[ -f "$python" && -x "$python" ]] || { printf 'Set CODEX_PYTHON to the codex Python executable: %s\n' "$python" >&2; exit 2; }
exec "$python" -I -B "$(dirname -- "$(realpath -- "$0")")/measure.py" "$@"
