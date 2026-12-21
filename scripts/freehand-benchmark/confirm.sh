#!/bin/bash
set -euo pipefail
# Per-suite means remain on the original three-task scale. Rotate all starting positions.
base=$(cd "$(dirname "$0")" && pwd)
"$base/measure.sh" --reps 3 | awk -F= '/^METRIC / { if ($1 !~ /score$/) $2=$2/3; print $1 "=" $2 }'
"$base/measure.sh" --holdout --reps 3 | awk -F= '/^METRIC / { sub(/^METRIC /,"METRIC holdout_",$1); if ($1 !~ /score$/) $2=$2/3; print $1 "=" $2 }'
