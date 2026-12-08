# Freehand for Pi 开发与评测交接

## 当前工作位置

- 开发分支是 `freehand-host`，工作树位于 `/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host`。插件在 `packages/amox-pi-freehand/`。截至这份交接，分支 HEAD 为 `7e319a4`，比 `origin/freehand-host` 领先 1 个提交。后续的循环修复、默认策略简化和范围协议调整仍在工作树中。 [工作树](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host)
- 当前版本通过 `npm run check`，包括类型检查和 48 项测试。若 `/tmp` 再次遇到磁盘配额问题，可用 `TMPDIR=/dev/shm`。 [测试目录](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/packages/amox-pi-freehand/tests)
- 用户已停止全量 benchmark 并要求卸载旧评测资源。AutomationBench、Terminal-Bench、Terminal-Bench Science 和第一轮插件短测的本地目录已清理。后来的日常短测还在 `.tmp/freehand-daily.zbwLWX`，适合继续读 trace。 [日常短测目录](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX)

## 设计决策

微软原版 FreeHand 是独立 harness。模型用 Bash 直接编辑 `transcript.json`，自行决定何时删除、缩短或重组织历史。框架在尾部附上运行状态和一次性编辑反馈。如果上游拒绝修改后的请求，原版可以恢复到上一次获接受的历史。 [原版提示词](https://github.com/microsoft/FreeHand/blob/main/src/freehand/prompt.md) · [原版请求循环](https://github.com/microsoft/FreeHand/blob/main/src/freehand/runtime/agent.py)

用户选择继续做 Pi 插件。我们的插件保留 Bash 提案和 Pi 原生 `context_edit`。模型通过 transcript 提交编辑，插件校验分支、条目版本和工具调用配对，再由 Pi 保存。原始记录仍可查看和恢复。`off` 是插件模式的默认值，启用后 `model` 是整理策略的默认值。

| 实现 | 模型编辑接口 | 与我们的差异 |
|---|---|---|
| `amox-pi-freehand` | Bash 向 transcript 追加 JSONL 范围提案 | Pi 原生编辑，支持 `on`、`ask` 和原文恢复，Pi 保存后自动反馈一次 |
| `xiyanzhou/pi-freehand`，对照提交 `fef346f` | Bash 向 JSONL 追加整数 `replaces` 范围 | 插件管理自己的 transcript 投影，支持回到上次被上游接受的版本 |
| `lizhian/pi-context-freehand`，对照提交 `b1c6f4a` | `context_freehand` 工具，含 `inspect`、`shorten`、`drop`、`recall`、`handoff` | 结构化调用，反馈附在工具结果后，也使用 Pi 原生编辑。文档注明同轮编辑冲突和上游拒绝后的回滚限制 |
| `seandavi/pi-freehand` | Bash 和状态计量 | 省略可编辑历史，本次没有实测 |

[我们的实现](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/packages/amox-pi-freehand/memory.ts) · [xiyanzhou](https://github.com/xiyanzhou/pi-freehand/tree/fef346f) · [lizhian](https://github.com/lizhian/pi-context-freehand/tree/b1c6f4a) · [seandavi](https://github.com/seandavi/pi-freehand)

### 现有机制和修复

- 动态状态和回执从系统提示移到了冻结的对话尾注。同一条尾注在后续请求保持原样。尾注按 transcript `scope` 区分，切分支后不会显示指向旧分支的 Bash 命令。 [请求投影](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/packages/amox-pi-freehand/host-lifecycle.ts)
- 范围提案可写成 `{"view":"从头部复制","replaces":[4],"content":"摘要"}`。`[4,6]` 让第 4 条保留摘要并移除第 5、6 条。省略 `content` 则移除指定范围。原格式仍支持跨范围编辑和恢复。旧视图对应的条目保持原样时，追加新消息不会让它过期。 [范围校验](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/packages/amox-pi-freehand/memory.ts:179)
- 回执在 Pi 保存后反馈一次，区分 `applied`、`rejected` 和 `interrupted`。`applied` 表示 Pi 持久化了编辑批次，上游接受修改后的请求是后续事件。收到回执的这一轮暂停整理提醒。低于 128 个估算 token 的工具结果也不提供快捷提案，防止模型反复整理编辑命令产生的空输出。 [轮末回执和提示](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/packages/amox-pi-freehand/host-lifecycle.ts)
- 默认 `model` 只提供编辑协议，模型自行决定何时整理。`perToolTurn`、`threshold` 和 `either` 仍可显式使用，旧的工具轮间隔配置保留原有调度。`targetTokens` 在启用阈值整理的策略里可能发起单独的维护请求。 [配置](/home/ubuntu/orca/workspaces/amox_pi_extensions_lean/freehand-host/packages/amox-pi-freehand/config.ts)
- Starline 读取 Pi 当前上下文估算。编辑应用后只要活跃 token 净减少，任务结束时占比会刷新。500K 窗口少 1,000 token 只降 0.2 个百分点，整数显示可能看不出变化。 [Starline 刷新](/home/ubuntu/.pi/agent/npm/node_modules/pi-starline/extensions/starline/index.ts:829)

## 日常短测

环境是 Pi 1.8、`sub2api-mixed/grok-4.7`、推理 `medium`。各组使用相同任务和 Bash 隔离环境。普通 Pi 加三种插件各跑一次，`lizhian` 额外使用自己的上下文工具。三道题都由模型自行决定是否整理。 [短测脚本](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/run.sh)

| 任务 | 要求和验收 |
|---|---|
| 修改配置 | 将 `app.conf` 的 `port` 改成 `9090`、`log_level` 改成 `warn`，保留 `host` 和 `workers`。按键值核对最终文件 |
| 修复 CSV 脚本 | 先运行有缺陷的 `totals.sh`，再修复重复团队汇总和排序。用输入和输出路径重新运行，比对 `expected.csv`。这套沙箱里的 `awk` 符号链接失效，四组都遇到了这个环境因素 |
| 部署日志交接 | 先读取 300 行心跳和故障信息，再读取格式要求。验收 `handoff.txt` 是否准确写出 `R42`、`eu-west` 和 `missing RELEASE_TOKEN` |

每格为墙钟耗时 / 总 token，总 token 包含缓存读取。普通 Pi 和两个第三方插件的数字来自首轮。表中只有我们的实现在后续修改后重跑。

| 任务 | 普通 Pi | `xiyanzhou` | `lizhian` | 我们修循环后、仍逐轮提醒 | 我们改为默认由模型决定 |
|---|---:|---:|---:|---:|---:|
| 修改配置 | 6 秒 / 8,506 | 6 秒 / 7,904 | 7 秒 / 14,368 | 7 秒 / 6,737 | 10 秒 / 11,436 |
| 修复 CSV 脚本 | 21 秒 / 21,625 | 22 秒 / 17,663 | 18 秒 / 22,606 | 30 秒 / 23,168 | 24 秒 / 24,815 |
| 部署日志交接 | 6 秒 / 21,575 | 6 秒 / 20,968 | 11 秒 / 28,193 | 14 秒 / 16,131 | 14 秒 / 27,854 |

- 修循环前，配置和 CSV 题的产物已正确，Grok 仍反复把 `(no output)` 改写为另一句无输出。两场在 140 秒上限附近退出，分别应用 52、55 次编辑，整场约 97 万和 102 万总 token。 [配置旧版 trace](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/config-amox/events.jsonl) · [CSV 旧版 trace](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/repair-amox/events.jsonl)
- 修循环后，三题正常结束，产物全部通过。配置、CSV、日志题依次应用 0、1、1 次编辑。CSV 题的修复验证与提交摘要被放进同一条 Bash 命令，生成它的请求用了 15.3 秒。长日志题比普通 Pi 少约 25% 总 token，多用约 8 秒。 [CSV 修复后 trace](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/repair-amox-fixed/events.jsonl) · [日志修复后 trace](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/logs-amox-fixed/events.jsonl)
- 默认由模型决定后，配置和 CSV 题各编辑 0 次。长日志题摸索中出现过旧 `view` 过期和单元素数组被拒绝。调整范围协议后，最后一轮短测正常结束，应用 1 次摘要，无拒绝，产物正确。前两题是在默认策略切换后跑的，表中日志使用后续调整过的范围协议。 [配置复测](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/config-amox-model/events.jsonl) · [CSV 复测](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/repair-amox-model/events.jsonl) · [日志最终复测](/home/ubuntu/projects/amox_pi_extensions_lean/.tmp/freehand-daily.zbwLWX/logs-amox-model-single/events.jsonl)

### 更早的 180 行日志短测

任务是读日志、提取 `K7`、写并核对答案。每个实现各跑一次自主整理和明确要求整理。六场都在实际上游请求中缩短或移除了整段日志，答案均正确。`xiyanzhou` 自主组把写文件、验证和编辑合在一道 Bash 调用里。`lizhian` 自主组丢弃日志，明确组用 `inspect`、`shorten` 保留结果。我们的明确组曾在成功提交后又发一轮 `tail` 查回执，后来增加了自动回执。 [会话留存的请求检查](/home/ubuntu/.pi/agent/sessions/--home-ubuntu-projects-amox_pi_extensions_lean--/2026-12-08T02-52-28-361Z_01a25391-1b47-76b8-a816-1b8a3fcd3c09.jsonl:698)

## 公开评测的历史结论

- Terminal-Bench Science 的 `ode-law-discovery` 两组都是 0/1。开启组通过标准轨迹检查，两组都未达到向量场误差门槛。关闭和开启用时约 27 分 33 秒、47 分 06 秒，缓存读取占输入约 89.8%、3.0%。开启组应用 0 次编辑。该版本把动态状态放进系统提示，之后已修复。
- Terminal-Bench 4.1 的 `music-harmony` 两组均 0/1，各有 8、13 处违规。关闭和开启用时约 20 分、24 分 40 秒，缓存读取占输入约 87.1%、1.6%。开启组应用 0 次编辑。下一题 `batched-eval-parity` 因中断及 Podman verifier 镜像解析失败无分。
- AutomationBench 固定抽了 50 题，计划 100 场。机器重启前完成 3 题配对，另 1 道只完成关闭组。配对部分两组均通过 2/3，平均部分得分 0.80。关闭和开启 agent 平均用时约 111、148 秒，均无实际编辑。重启前系统记录了全局 OOM，内核杀掉了 Hermes 容器的 Chrome，无法据此确定评测对内存压力的贡献。
- 微软论文评测了 Terminal-Bench 4（63 题）、Terminal-Bench Science（70）、Agents’ Last Exam（105）、OSWorld 2.1（108）和 AutomationBench（600）。论文中的模型、原版 harness 和归一化时间口径与这些本地实验不同。 [论文评测与表 2](https://arxiv.org/html/2612.02442#S4)

## 已知问题与验证边界

- Astra 指出的跨分支旧命令已经修复。损坏的 JSONL 仍可能只通知 UI，模型无法从正常回执里获知应修原行。恢复路径也没有原版的上游拒绝后自动回滚。
- `targetTokens` 放行估算与随后追加的回执尾注仍有潜在差距。这个问题局限于显式阈值维护路径。
- 日常表每组每题只跑一次。它能定位具体多出的请求和编辑动作，无法稳定排名或单独量化 prompt、文件协议和推理波动的贡献。默认静默去掉了逐轮决策负担，当前测量还未显示稳定的速度或 token 收益。
- `usage.input` 记未缓存输入，`cacheRead` 单列。比较实际成本需要 Sub2API 的费率或账单。短任务的编辑成本可能无法靠剩余请求摊薄，长任务值得同时看后续请求是否真的少带原始内容。
