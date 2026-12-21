# Freehand 的 Terminal-Bench 2 题单

## 本机结果

模型 `sub2api-mixed/grok-4.7`，推理 `medium`。开发阶段每题每组各跑两场，分别对应交接研究版 `331f0d0` 和跳过未变化 transcript 解析的 `cce8c7b`。两轮共 24 场，全部通过。冻结 `cce8c7b` 后单独运行第四题，每组一次。

| 实现 | 开发基线三题合计 | 候选轮三题合计 | 候选轮缓存命中 | 最终题得分 | 最终题耗时 | 最终题缓存命中 |
|---|---:|---:|---:|---:|---:|---:|
| 原生 Pi | 613.53 秒 | 440.31 秒 | 75.43% | 1 | 352.90 秒 | 82.59% |
| amox | 475.57 秒 | 386.01 秒 | 64.12% | 1 | 944.35 秒 | 83.15% |
| xiyanzhou | 499.41 秒 | 937.36 秒 | 93.01% | 0 | 502.75 秒 | 69.37% |
| lizhian | 504.90 秒 | 467.47 秒 | 81.89% | 1 | 399.12 秒 | 65.14% |

时间为 Pi 进程墙钟，容器准备与 verifier 单独计时。开发基线 amox 的缓存命中率为 79.78%。两轮的原生 Pi 总耗时也相差 173 秒。amox 在全部七场均记录到 0 条原生 context edit。最终题 amox 发出 40 次请求，lizhian 发出 12 次并记录到 11 条 context edit。各组共用供应商缓存，宿主机的 ext4 存储无法强制容器 10 GiB 可写层配额。

## 复跑

在交接工作树中使用下列命令。`--records` 指向新的目录时会重新实测。复用原目录会从同一构建指纹的已评分场次续跑。

```bash
export BENCH_AMOX="$(realpath ../freehand-research)"
controls=/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX
export BENCH_XI="$controls/xi" BENCH_LI="$controls/li" BENCH_MODEL=sub2api-mixed/grok-4.7
scripts/freehand-benchmark/tb_measure.py --phase candidate --records "$(mktemp -d)"
```

最终验证入口为 `scripts/freehand-benchmark/tb_holdout.py --run`，它校验冻结提交并使用独立记录目录。基线复跑时将 `BENCH_AMOX` 指向 `331f0d0` 对应的工作树，同时选择 `--phase baseline`。

## 同一提交的 amox 接口配对

在同一干净插件目录上，每道开发题各跑一次 `bash` 和 `bash,freehand_edit`。两组使用相同的 amox 记忆挂载、Bash 传输和官方 verifier。以下预检检查六个容器布局。删除 `--check` 即开始付费实测。

```bash
cd /home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host
export BENCH_AMOX="$(realpath ../freehand-research)" BENCH_MODEL=sub2api-mixed/grok-4.7
scripts/freehand-benchmark/tb_measure.py --phase paired --rotation 0 --check
```

同一轮按任务交替交换两组先后顺序。改用 `--rotation 1` 会轮换首题并交换每题的先跑组。配对记录默认保存在 `~/.local/state/freehand-tb-paired/`，各轮按 phase、构建指纹、任务和组别续跑。逐场 JSON 报告 agent 秒数、官方得分、缓存命中率、已完成请求数和请求工具清单。`inspect_calls` 和 `submit_calls` 按实际启动的工具调用计数，`context_edits` 按已写入当前分支的原生编辑计数。超时未收到结束回执时，从该场会话文件统计已持久化的编辑。

## 选题

固定上游提交 `2fd12b88aafdd04a52c298e3940bcb189f9766d6`。本次依据公开题面和 `task.toml` 选题。按下表顺序安排，前三题用于开发比较，第四题留给冻结的候选版本。[官方题库快照](https://github.com/laude-institute/terminal-bench-2/tree/2fd12b88aafdd04a52c298e3940bcb189f9766d6)

| 官方任务 ID | 任务内容 | 在 Freehand 评测中观察什么 |
|---|---|---|
| `cancel-async-tasks` | 实现有并发上限的 Python 异步执行器，取消时让任务完成清理 | 短题面、细致的行为约束。观察正确性和日常维护开销 |
| `multi-source-data-merger` | 合并 JSON、CSV、Parquet，按优先级解决字段冲突，生成合并表和冲突报告 | 检查两个产物是否同时遵守早期约定，记录模型是否反复读取格式和优先级要求 |
| `git-multibranch` | 配置 Git over SSH、推送钩子和 Nginx HTTPS，让 `main` 和 `dev` 部署到各自路径 | 跨工具调试时是否保留分支、路径和已验证的服务状态 |
| `large-scale-text-editing` | 编写受命令和按键数约束的 Vim 宏，处理一百万行并逐字节匹配目标文件 | 在新任务类型上复验质量。记录实际上下文占用，数据规模本身不能说明模型经历了上下文压力 |

首轮按四组运行：原生 Pi、amox、xiyanzhou、lizhian。各组使用相同模型、推理档位、官方任务镜像、资源限制和超时，保留各自编辑接口。各场使用独立环境，轮换执行顺序。模型只接收官方题面和工作区，评分使用上游 verifier。按题报告官方得分与通过场数，再比较通过场次的 agent 耗时，同时列出所有失败和超时。单列环境启动和 verifier 用时。缓存读取占输入比例按 `cacheRead / (input + cacheRead + cacheWrite)` 汇总。上下文管理效果结合实际窗口占用、提交及应用的编辑次数解释。

## 冻结候选留出验证

`tb_holdout.py` 仅用于 `cce8c7b` 里程碑的最终验证。它在 `large-scale-text-editing` 上依次运行 native、amox、xi、li，各一格。同一模型 `sub2api-mixed/grok-4.7` 使用 medium 推理档。冻结后才做这次比较，结果不进入优化循环或开发题评分。

在 `freehand-host` 根目录执行以下命令。`BENCH_XI`、`BENCH_LI` 指向开发基准使用的两个干净对照仓库。

```bash
export BENCH_AMOX="$(realpath ../freehand-research)"
cd scripts/freehand-benchmark
./tb_holdout.py --prepare  # 首次联网缓存固定版本题面、环境、测试和镜像
./tb_holdout.py --check    # 离线逐组检查；不发送模型请求
```

预检通过后，单独执行 `./tb_holdout.py --run`。该命令会产生模型费用。官方限制是 1 CPU、2048 MiB 内存、10240 MiB 磁盘、600 秒环境启动、agent 和 verifier 各 1200 秒。Podman 将磁盘配额施加在容器可写层；沿用开发基准的 amox、xi 记忆挂载位于主机，不计入该配额。存储不支持可写层配额时预检会失败，实测会在发送请求前中止。只有 verifier 阶段才给任务容器联网，上游测试需要下载依赖。预检不执行 verifier。

逐格记录保存在 `~/.local/state/freehand-tb-holdout/cce8c7b/attempts.sqlite3`，中断后用同一命令续跑相同构建。stdout 输出逐格 JSON 和 `METRIC holdout_*`，例如 `holdout_native_score`、`holdout_amox_score`。verifier 日志位于 `~/.cache/freehand-terminalbench-holdout/verifier-logs/`。
