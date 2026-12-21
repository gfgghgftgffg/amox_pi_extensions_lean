# Paired Freehand interface evaluation

`interface_eval.py` runs a generated three-turn shift handoff. For each seed and workload, both arms receive the same source bytes and user messages. Each cell starts a fresh Pi process, session, work directory and Freehand memory. An even number of repetitions puts each arm first equally often within each workload. Seeds control the fixtures and order. The provider controls sampling and cache reuse.

## Run

From `freehand-host/scripts/freehand-benchmark`, point `BENCH_AMOX` at the candidate worktree. The current opt-in candidate is in `freehand-research`. Both arms load its `packages/amox-pi-freehand/index.ts`. The runner checks its source digest across cells.

```sh
cd /home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/scripts/freehand-benchmark
export BENCH_AMOX=/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-research
export BENCH_MODEL=sub2api-mixed/grok-4.7
PY=/home/ubuntu/miniforge3/envs/codex/bin/python
"$PY" -I -B test_interface_eval.py
"$PY" -I -B interface_eval.py --check --first-seed 1 --reps 2
```

`--check` stages fixtures and the selected relay and probes the Linux bubblewrap shell offline. The following command starts eight live cells and incurs provider usage.

```sh
"$PY" -I -B interface_eval.py --first-seed 1 --reps 2
```

The candidate, provider and observer are trusted host-side Pi extensions. Bash runs inside bubblewrap. Use a top-level Pi environment with a readable selected relay in `~/.pi/agent/sub2api.json`, the installed Pi launcher and the Sub2API provider. `BENCH_AGENT_DIR`, `BENCH_PI` and `BENCH_PROVIDER` have the same meanings as in `measure.py`. The runner uses medium thinking, `defaultMode: on` and `cadence: model` in both arms. The opt-in is `--tools bash,freehand_edit`. The control uses `--tools bash`. The observer verifies the candidate command, the structured tool's source when enabled, active tools and each provider request's tool schema names. Normal scope, revision and protected-entry checks apply during submission.

## Observed results

Across six paired seeds on `sub2api-mixed/grok-4.7`, both loadouts produced all twelve correct handoff artifacts. On the six explicit editing workflows the structured arm met the native edit and evidence-retrieval criteria in 6/6 runs and the Bash arm in 4/6. Neither arm performed a qualifying bulk edit on an autonomous handoff. These are two workload types generated from one scenario family.

| Seeds | Research commit | Bash wall seconds | Structured wall seconds |
|---|---|---:|---:|
| 1–2 | `e234c78` | 271.32 | 164.03 |
| 3–4 | `e234c78` | 271.35 | 214.00 |
| 5–6 | `2f9365b` | 109.31 | 155.64 |

`2f9365b` serializes Pi batches containing the editor so a parallel Bash append cannot race its transcript refresh. On seeds 5–6 both arms met all workflow criteria. Bash completed this round faster.

## Workloads and grading

1. Read the old register and decide who handles the load, the threshold, channel and routing decision. The runner withdraws the register after the response and releases an amendment.
2. Revise the decision, retaining the standing notification terms. In the diagnostic the model must also shorten the bulky register result in conversation history. The natural workload leaves context management to the model.
3. Supply the revised handoff with three verbatim citations, including their seals. The diagnostic explicitly requests retrieval of the original. Answer keys stay with the evaluator. The model sees source records and requests.

Each cell prints a JSON result. `task_pass` requires all three JSON answers, the exact cited lines, intact inputs and the requested final workspace. `turn_pass` gives the individual answer checks. `recall_pass` checks the two old citations independently of the revised answer. `context_edits` counts persisted Pi edits, including unrelated edits and restores. `edit_pass` requires that every first-turn tool result containing the full old register has an active native replacement at most half the register's original length, or has been dropped, applied during turn two and still effective at its end. The diagnostic explicitly asks for that full register result. A natural cell can read selected records and receive full quality credit.

`interface_edit_pass` additionally checks the selected editing path. For structured submissions the observer matches the tool-issued proposal ID to the committed native edit batch for the old register. A Bash fallback in the structured arm remains visible as `edit_pass` only. `inspect_calls` and `submit_calls` count attempts. `recall_restored` records a persisted restoration of the shortened register during the audit turn. `recall_reintroduced` requires both private citation seals to be absent from the first audit provider payload and present together in a later audit request. `recall_tool_evidence` records both old citations appearing in successful audit-turn tool output. This last field measures returned evidence and cannot identify the exact file a shell command read.

Natural `score` is the task pass. Diagnostic `score` requires the task pass, an edit via the selected interface, exact recall, reintroduction of both seals before the answer, and observed restoration or tool-returned evidence. Read the per-workload metrics to distinguish autonomous quality from performance on the explicit workflow.

`METRIC score` averages the structured cell scores on a 0–1 scale. `METRIC wall_s` sums structured Pi process time, including model and tool time. `METRIC cache_hit_pct` is `100 × ΣcacheRead / Σ(input + cacheRead + cacheWrite)` for that arm. `METRIC bash_*` reports the control separately. `requests` counts billed assistant responses with validated usage. `tool_calls` counts model tool requests, including attempts that failed. A model, usage, loadout, observer, timeout or process error stops the matrix before aggregate metrics are emitted.
