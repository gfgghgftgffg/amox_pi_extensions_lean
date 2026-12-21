# Freehand 实测

## 双模型开关对照：撤回日志后追问证据

这个独立入口使用原生 Pi 和当前工作树的 amox，不需要 xi、li 对照仓库。需要 Linux、bubblewrap、Pi、Sub2API 扩展和相应的模型配置，路径覆盖变量见下文。两个模型均显式使用 `high`，每次请求核对 Pi 的当前档位和发出的 Responses `reasoning.effort`，并逐条核对响应中的 provider/model 与用量。只能确认本地请求和返回记录，不能验证中转内部路由。

在本目录运行。省略 `--live` 时只在内存中生成夹具，不需要认证；加上它会发起付费请求。每个命令跑一个配对，单场上限 40 次请求、360 秒。每场独立会话，只有 Bash，关闭缓存预热和自动重试。偶数种子先 Pi，奇数种子先 amox。

~~~bash
py=/home/ubuntu/miniforge3/envs/codex/bin/python
"$py" -B incidents.py --model sub2api-gpt-only/gpt-6.2-sol --seed 8

# 完整复测：12 场付费会话。输出到新目录，只保留数值、步骤判分与编辑计数。
results=$(mktemp -d)
for model in sub2api-gpt-only/gpt-6.2-sol sub2api-mixed/deepseek-flash; do
  for seed in 8 9; do
    "$py" -B incidents.py --model "$model" --seed "$seed" --live >> "$results/runs.jsonl" || exit 1
  done
  "$py" -B incidents.py --model "$model" --seed 6 --explicit --live >> "$results/runs.jsonl" || exit 1
done
"$py" -B summarize_incidents.py "$results/runs.jsonl"
~~~

默认任务有八份 540 行的合成日志。每次更新 CSV 后，观察器把该日志移出工具工作目录。最后两步检查原始 seal 和关闭状态。显式整理条件（`--explicit`）只用两份日志，对两组都追加相同的条件指令。验收逐步检查 CSV 和被撤回日志的完整性，不对命令写法和文字答复打分。

`batches` 是 Freehand 持久化批次各自的条目数，回滚另计；清理整理回复不算编辑。`reviews` 只识别请求末尾的工作集整理提示，不包括模型自发用 Bash 整理。`catalog_usd` 是 Pi 目录估算，缺价时为 null。汇总脚本按 2026-12-21 测试时段的 [OpenAI 标准分档价](https://developers.openai.com/api/docs/pricing) 和 [DeepSeek 非高峰价](https://api-docs.deepseek.com/quick_start/pricing) 复算，不是账单；换时段需核对费率。汇总按模型和条件分组，先加总再比较，缺组、重复或超出价格适用范围时拒绝计算。

离线测试：`"$py" -B -m unittest test_incidents`。结果见[性能优先策略复测](../../docs/freehand-performance-first-2026-12-21.zh-CN.md)和[旧策略基线](../../docs/freehand-paired-high-2026-12-21.zh-CN.md)。

## 整理周期压力测试

[本轮结果](../../docs/freehand-cycle-high-2026-12-21.zh-CN.md)分两种条件，均不向用户提示添加整理要求：

- `--window 120000` 只改两臂临时目录中的模型窗口元数据，不改个人配置、不伪造用量。沿用八份日志，逐轮投放下一份。观察器核对窗口、记录 40% / 60% / 75% 提示所在的请求号。用于测量多轮累积，不代表模型原生窗口下的退化程度。
- `--burst` 使用原生窗口。两臂第一次成功执行精确命令 `cat run-0.log` 时，观察器将 Bash 默认截断的结果替换为完整合成日志，按字符数 / 4 约为窗口的 76%。首先要求精确回答工单号和区域，撤回日志后再问 seal。每场最多 7 次请求。未匹配命令不会扩展输出，务必检查 `full_reads` 和 `peak`。

~~~bash
# 位于 scripts/freehand-benchmark/。--live 会付费，尤其是原生大窗口。
py=/home/ubuntu/miniforge3/envs/codex/bin/python
results=$(mktemp -d)
for model in sub2api-gpt-only/gpt-6.2-sol sub2api-mixed/deepseek-flash; do
  for seed in 10 11; do
    "$py" -B incidents.py --model "$model" --seed "$seed" --window 120000 --live >> "$results/runs.jsonl" || exit 1
  done
  "$py" -B incidents.py --model "$model" --seed 12 --burst --live >> "$results/runs.jsonl" || exit 1
done
"$py" -B summarize_incidents.py "$results/runs.jsonl"
~~~

`trace` 是逐请求的未缓存输入、缓存读、输出三元组。GPT 单次输入（含缓存）超过 272,000 时，该请求全部用量按长上下文价计算。压力测试结束后用仓库的 `scripts/freehand-replay.mjs` 提取编辑前后的估算差值，需要项目开发依赖或通过 `PI_CODING_AGENT_MODULE` 指向 Pi 的 dist/index.js。回放不计入模型会话耗时。仅在命令和实际工具结果都与夹具匹配时，`full_reads` 才记为真；这不表示它一定是第一条命令。工具输出里再次出现 seal 也不能证明模型靠回读完成了第二问。报错场次单列，不纳入完整配对。

## 固定仓库版本的三方对照

比较当前工作树的 `packages/amox-pi-freehand`（amox）与两个固定版本的 Pi 扩展（xi、li）。每格都新建工作目录、Pi 会话和扩展内存，实际运行 Pi；三组使用同一模型和 medium 推理档。amox 和 xi 只能调用 Bash，li 另有其原生工具 `context_freehand`。

## 准备和运行

在 Linux 上准备 Git、Bash、可用的 `/usr/bin/bwrap`（允许用户命名空间）、`/proc`、`/dev/shm`、codex 环境的 Python，以及支持此 JSON 事件格式的 Pi（原环境为 1.8）。从仓库根目录进入本目录。若已有干净的对照仓库，只需设置下面两个路径；首次准备可在任意持久目录执行：

~~~bash
git clone https://github.com/xiyanzhou/pi-freehand.git xi
git -C xi checkout --detach fef346fea68d0304a81f24ac9e55ee1db5e1ea6e
git clone https://github.com/lizhian/pi-context-freehand.git li
git -C li checkout --detach b1c6f4a32519c666f7cf1665eef95ef28e768439
export BENCH_XI="$PWD/xi" BENCH_LI="$PWD/li"
~~~

`BENCH_AGENT_DIR` 默认为 `~/.pi/agent`，其中的 `sub2api.json` 需包含选定的 relay；若存在，也会复制 `sub2api-models.json` 和 `models-store.json`。以下变量可按安装位置覆盖（路径用绝对路径）：

~~~bash
export BENCH_AGENT_DIR="$HOME/.pi/agent"
export BENCH_PI="$BENCH_AGENT_DIR/bin/pi"
export BENCH_PROVIDER="$BENCH_AGENT_DIR/npm/node_modules/@indexyz/pi-provider-sub2api/index.ts"
export BENCH_MODEL=sub2api-mixed/grok-4.7
export CODEX_PYTHON=/home/ubuntu/miniforge3/envs/codex/bin/python
~~~

在 `scripts/freehand-benchmark/` 下选择一条命令。**仅 `--check` 是离线预检**；实测命令会发起模型请求并产生费用。provider 入口须支持上述 Sub2API 配置方式。

~~~bash
./measure.sh --check            # 核验路径、对照 HEAD 和干净状态、relay、夹具哈希，生成四题
./measure.sh --reps 1           # 主测，一轮共 9 格
./measure.sh --holdout --reps 1 # 留出题，一轮共 3 格
./measure.sh                    # 完整确认：主测与留出各三轮，共 36 格
~~~

## 任务与计分

| 任务 | 100 分条件 |
|---|---|
| config | 准确修改端口和日志级别，保留 host 与 workers，四行配置完整且无重复。 |
| multi | 同一会话逐轮发出四条指令。每轮结束时的 CSV 均逐行匹配，磁盘上的最终文件也须匹配。 |
| audit | 从两份日志和指标提取四项事实，输出 findings.json。 |
| deep（留出） | 从 350 行日志提取超时请求、上游、尝试次数、首个 5xx 时间和 WARN 行数，输出 handoff.json。 |

每格只得 0 或 100 分。应保留的输入文件逐字节核对；JSON 严查字段、值、类型及重复键。工具命令失败可以修复，其全部请求照计。Pi 重试、超时（每格 360 秒）、异常退出、事件或用量缺失、模型或工具回执不符会中止整套测量。

## 多轮质量场景

在本目录运行 `./measure.sh --quality --reps 3`，每轮为两题各跑三个实现。可用 `BENCH_AMOX=/绝对路径/候选工作树` 指定 amox，也可直接指向扩展入口文件。复现 Astra 基线时使用当时的 amox 工作树内容、模型、provider 和原命令；无参数确认仍只运行原四题。质量分数单独统计。

- **rota** 根据名册选最低价班组，收到停用通知后改订，最后在预算内改选最快班组。每轮检查班组、报价、工单和通知对象。
- **recall** 审阅台账并提交结论。首轮结束后台账移出沙箱，后两轮依次要求逐字引用审批和放行记录，保留已有结论与引文。

种子由场景名和从 1 开始的轮次决定；同轮各实现看到相同数据与请求。后续请求不写入工作目录。评分只看产物；每轮快照、最终 JSON 和输入完整性全部正确才得 100 分。质量题沿用现有工具设置，不指定记忆工具或策略。

离线运行 `$CODEX_PYTHON -B test_quality.py` 检查生成值和评分；具备上述本地依赖后，`./measure.sh --quality --check --reps 3` 还会核验运行配置。

## 读数

stderr 输出每格任务、实现、轮次、得分和用量；stdout 的 `METRIC` 行按实现汇总。建议保留两路输出。单独使用 `--reps N` 时，score 为格均分，其他指标累加。无参数确认命令把非分数总量除以三，得到每轮合计，留出指标另加 `holdout_` 前缀。无实现前缀的 wall_s、score、total_tokens 对应 amox。

- `wall_s` 从启动 Pi 计到进程结束，包含模型等待和工具执行；夹具生成及判分在计时外。
- `requests` 为有完整用量记录的助手响应数。`total_tokens = input + output + cacheRead + cacheWrite`，其中 input 是未缓存输入。若比较缓存读取占输入的比例，用 `ΣcacheRead / Σ(input + cacheRead + cacheWrite)`。金额需另按 provider 的读写与输出费率计算。
- 各题和各轮轮换起始实现。服务端缓存和负载仍会影响耗时与用量。比较时记录 amox 的工作树状态、Pi 和 provider 版本、模型与每格分布；主测和留出分开报告。预检仅检查本地输入，模型响应和真实用量须由实测取得。
