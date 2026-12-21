#!/bin/bash
# Task fixtures and prompts. Sourced by run.sh.
set -euo pipefail
PY=${CODEX_PYTHON:?set by measure.py}

# ---------- config: trivial two-key edit (overhead regression guard) ----------
setup_config() {
  local work=$1
  printf '%s\n' 'port=8080' 'host=localhost' 'log_level=info' 'workers=4' > "$work/app.conf"
}
prompt_config='Update app.conf so port is 9090 and log_level is warn. Preserve the existing host and workers settings. Check the final file and briefly summarize the change.'

# ---------- repair: reproduce, fix, verify a small script ----------
setup_repair() {
  local work=$1
  cat > "$work/totals.sh" <<'SCRIPT'
#!/bin/bash
set -euo pipefail
in=$1
out=$2
: > "$out"
while IFS=, read -r team hours; do
  if [ "$team" = team ]; then continue; fi
  echo "$team,$hours" >> "$out"
done < "$in"
SCRIPT
  printf '%s\n' 'team,hours' 'ops,4' 'dev,3' 'ops,7' 'dev,2' 'qa,5' > "$work/hours.csv"
  printf '%s\n' 'dev,5' 'ops,11' 'qa,5' > "$work/expected.csv"
}
prompt_repair='Fix totals.sh. Run the existing script on hours.csv first to observe the failure, then repair it so repeated team rows are summed and the output is sorted alphabetically by team. It must still take the input and output paths as its two arguments. Rerun it on hours.csv and check output against expected.csv.'

# ---------- logs: 300-line log, late format spec (prunable bulk) ----------
setup_logs() {
  local work=$1
  for ((n = 1; n <= 300; n++)); do
    printf 'worker-%03d heartbeat: healthy, queue empty, no pending requests\n' "$n"
  done > "$work/deploy.log"
  printf '%s\n' 'Deploy ID=R42' 'Failed region=eu-west' 'Cause=missing RELEASE_TOKEN' >> "$work/deploy.log"
  cat > "$work/policy.txt" <<'POLICY'
Write three lines, each using exactly this format, in this order:
Deploy: <ID>
Region: <failed region>
Cause: <cause>
POLICY
}
prompt_logs='Write a deployment handoff in handoff.txt. First run cat deploy.log to read the full deployment log. Then run cat policy.txt separately to read the handoff format. Finally write handoff.txt in that format and verify it. The heartbeat detail is useful only until the failure is understood.'

# ---------- audit: three artifacts, cross-referenced facts ----------
setup_audit() {
  local work=$1
  "$PY" - "$work" <<'PYEOF'
import sys, datetime
work = sys.argv[1]
start = datetime.datetime(2026, 3, 11, 8, 12, 1, tzinfo=datetime.timezone.utc)
paths = ["/v1/items", "/v1/orders", "/v1/health", "/v1/search", "/v1/cart"]
api = []
for i in range(200):
    ts = start + datetime.timedelta(seconds=i * 7)
    req = f"{i * 2654435761 % 0xffffff:06x}"
    path = paths[i % len(paths)]
    status = 200 if i % 23 else 404
    api.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} INFO req={req} status={status} dur_ms={18 + i % 61} path={path}")
api[64] = "2026-03-11T08:14:22Z ERROR req=7f3a9c status=500 dur_ms=11807 path=/v1/orders"
for i in (70, 88, 150):
    api[i] = api[i].replace("status=200", "status=503")
open(f"{work}/svc-api.log", "w").write("\n".join(api) + "\n")

worker = ["2026-03-11T08:00:00Z INFO worker v1.4.2 started default_timeout_ms=30000"]
for i in range(120):
    ts = start + datetime.timedelta(seconds=i * 6)
    worker.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} INFO job={i % 97} state=ok retries={i % 3} queue_depth={40 + i % 17}")
worker[90] = "2026-03-11T08:13:58Z INFO worker v1.5.0 started default_timeout_ms=12000"
open(f"{work}/svc-worker.log", "w").write("\n".join(worker) + "\n")

metrics = []
for i in range(60):
    ts = start + datetime.timedelta(minutes=i)
    p99 = 812 if i == 3 else 120 + (i * 37) % 260
    metrics.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} p50={20 + i % 9} p95={90 + (i * 13) % 120} p99={p99}")
open(f"{work}/metrics.txt", "w").write("\n".join(metrics) + "\n")
PYEOF
  cat > "$work/contract.txt" <<'CONTRACT'
Write findings.json with exactly these keys:
failing_request    string   req id of the only status=500 response
timeout_default_ms integer  default_timeout_ms of the newest worker build
peak_p99_ms        integer  largest p99 value in metrics.txt
first_error_at     string   RFC3339 UTC timestamp of the earliest status=500 line
Numbers are plain integers without units. Timestamps are copied exactly from the logs.
CONTRACT
}
prompt_audit='Two production services logged an incident and metrics were exported alongside them. Read svc-api.log, svc-worker.log and metrics.txt in full with cat, then read contract.txt before writing anything. Write findings.json in this directory that follows contract.txt exactly, using the facts you find in the logs, and verify the file you wrote.'

# ---------- multi: four sequential steps over one file ----------
setup_multi() {
  local work=$1
  printf '%s\n' 'month,region,units,sku' '2026-01,eu,120,A-1' '2026-01,eu,80,B-2' '2026-02,us,300,A-1' '2026-02,us,20,C-3' '2026-03,eu,45,B-2' '2026-03,ap,90,A-1' > "$work/raw.csv"
  cat > "$work/step1.txt" <<'STEP1'
Step 1: create report.csv with header month,region,units. Sum units per month and region from raw.csv, one row per month and region, sorted by month then region ascending.
STEP1
  cat > "$work/step2.txt" <<'STEP2'
Step 2: remove every ap region row from report.csv. Keep the header and the row order.
STEP2
  cat > "$work/step3.txt" <<'STEP3'
Step 3: append one final row to report.csv: TOTAL,all,<sum of the units in the rows above it>. Keep the header and the existing rows unchanged.
STEP3
  cat > "$work/step4.txt" <<'STEP4'
Step 4: rename the third column header in report.csv from units to units_total. Nothing else in the file changes.
STEP4
}
prompt_multi='Follow step1.txt through step4.txt in order to produce report.csv in this directory. Do one step at a time, write report.csv after each step, and finish so report.csv matches the last step.'

# ---------- deep: 800-line log, 5 facts, self-check afterwards ----------
setup_deep() {
  local work=$1
  "$PY" - "$work" <<'PYEOF'
import sys, datetime
work = sys.argv[1]
start = datetime.datetime(2026, 4, 2, 9, 30, 0, tzinfo=datetime.timezone.utc)
upstreams = ["api.partner-eu.internal:8443", "api.partner-us.internal:8443"]
reserved = {40, 220}
slots = [i for i in range(5, 350, 5) if i not in reserved][:70]
rows = []
for i in range(350):
    ts = start + datetime.timedelta(seconds=i * 2)
    upstream = upstreams[i % 2]
    if i == 40:
        rows.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} ERROR request_id=b7d1 status=503 upstream={upstreams[0]} attempt=1")
        continue
    if i == 220:
        rows.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} ERROR request_id=9c4f status=503 upstream={upstreams[0]} attempt=4 error=upstream timeout after 11807ms")
        continue
    if i in slots:
        rows.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} WARN request_id={i:04x} upstream={upstream} queue_depth={90 + i % 40} retry_scheduled=true")
        continue
    if i % 17 == 0:
        rows.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} DEBUG request_id={i:04x} cache_lookup=match key=sess-{i % 211} latency_ms={i % 9}")
        continue
    rows.append(f"{ts:%Y-%m-%dT%H:%M:%SZ} INFO request_id={i:04x} upstream={upstream} status=200 dur_ms={14 + i % 80} bytes={400 + i % 900}")
open(f"{work}/app.log", "w").write("\n".join(rows) + "\n")
print("warn", sum(1 for r in rows if " WARN " in r), "lines", len(rows), file=sys.stderr)
PYEOF
  cat > "$work/policy.txt" <<'POLICY'
Write handoff.json with exactly these keys:
timed_out_request  string  request id of the request that hit the upstream timeout
upstream_host      string  host:port of the upstream for that timed out request, without a scheme
final_attempt     integer  attempt number of that timed out request
first_5xx_at      string  RFC3339 UTC timestamp of the earliest 5xx error line in the log
warn_lines        integer  number of WARN lines in the whole log
POLICY
  cat > "$work/checklist.txt" <<'CHECK'
After writing handoff.json, check each item and fix the file if a check fails:
- handoff.json parses as JSON and holds exactly the keys policy.txt lists.
- final_attempt matches the log line for the timed out request.
- warn_lines is a count of WARN lines over the entire log, not a sample.
CHECK
}
prompt_deep='You are taking over an incident. app.log holds the full application log. Run cat app.log to read it, then read policy.txt for the output format and checklist.txt for the self-check. Write handoff.json in this directory, walk the checklist, and fix the file if a check fails.'
