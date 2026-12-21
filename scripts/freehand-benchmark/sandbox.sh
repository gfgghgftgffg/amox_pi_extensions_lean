#!/bin/bash
# Pi's bash tool runs here. Expose only the cell fixture and editable memory.
set -eu
cell=${PI_CODING_AGENT_DIR%/agent}
fixture_mounts=()
if [[ ${BENCH_TASK:-} == rota ]]; then
  fixture_mounts+=(--ro-bind "$cell/work/roster.csv" /work/roster.csv)
fi
exec /usr/bin/bwrap --unshare-all --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --setenv PATH /usr/bin:/bin --setenv HOME /tmp \
  --bind "$cell/work" /work "${fixture_mounts[@]}" --symlink /work "$cell/work" \
  --bind "$cell/agent/freehand-memory" "$cell/agent/freehand-memory" \
  --bind "$cell/agent/freehand" "$cell/agent/freehand" --chdir /work /bin/bash "$@"
