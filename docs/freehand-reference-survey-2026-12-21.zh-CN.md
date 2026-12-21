# Freehand 插件跟踪：2026-12-21

基线：[12 月 8 日交接](freehand-handoff.zh-CN.md)、本地 `scripts/freehand-benchmark/` 对照脚本和本分支 `7e9df36` 的 [amox 0.2.1](../packages/amox-pi-freehand/README.zh-CN.md)。查询 GitHub 默认分支、发布记录、公开 PR 和 npm `latest`，也检索了名称不含 Freehand 的 Pi 上下文编辑扩展。日期按 UTC。下面把本地功能验证、作者实测和设计提案分开；未运行付费模型评测。

## 原有参考

| 项目 | 本次核对 | 相比上次 |
| --- | --- | --- |
| [xiyanzhou/pi-freehand](https://github.com/xiyanzhou/pi-freehand/tree/fef346f) | [npm 0.1.0](https://www.npmjs.com/package/pi-freehand/v/0.1.0)，`fef346f` | 与原对照完全相同。保留作 Bash + JSONL 范围编辑对照。 |
| [lizhian/pi-context-freehand](https://github.com/lizhian/pi-context-freehand/commit/65d3ced13ed534bfd9969ad269576657a8fe81d1) | 默认分支 `b1c6f4a` → `65d3ced`；[npm 0.1.2](https://www.npmjs.com/package/pi-context-freehand/v/0.1.2) 仍来自 `b1c6f4a` | 12 月 21 日只改了 LICENSE、两份 README 和 package.json。仓库自有内容改为 MIT + NO CLAUDE（MITNC-1.0），不是标准 MIT；已发 npm 版本仍标 MIT。无运行时变化，历史评测继续固定旧提交。 |
| [seandavi/pi-freehand](https://github.com/seandavi/pi-freehand/tree/c2c0815) | [npm 0.2.0](https://www.npmjs.com/package/@seandavi/pi-freehand/v/0.2.0)，`c2c0815`（12 月 5 日） | 默认分支未变。保留 Bash、MCP 和子进程用量汇总，不编辑历史。[PR #4](https://github.com/seandavi/pi-freehand/pull/4) 尚未合并，拟计入 codemode 模型调用，避免嵌套进程用量标记泄漏和重复计数。 |

**Microsoft FreeHand 是独立运行框架。** [0.1.4](https://github.com/microsoft/FreeHand/releases/tag/v0.1.4) 修复并发打开会话清空转录，以及服务端通过 HTTP 500 或流内错误报告超窗时的重复请求。[0.1.5](https://github.com/microsoft/FreeHand/releases/tag/v0.1.5) 即使关闭自动摘要，也在真正放不下时尝试一次兜底摘要。[0.1.6](https://github.com/microsoft/FreeHand/releases/tag/v0.1.6)（12 月 19 日）修复 Chat Completions 编辑后请求格式、图片快照和重放。压缩后的历史被判无效时，恢复原会话及已送达的追问，停止本轮，避免重复付费摘要。详见 [#239](https://github.com/microsoft/FreeHand/pull/239) 和 [#774](https://github.com/microsoft/FreeHand/pull/774)。

## 最值得复测的项目

### 1. [pi-palimpsest 0.2.0](https://github.com/holybaechu/pi-extensions/tree/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest)：何时提醒模型编辑

新用户请求到达时，按首个改动位置、缓存期限和模型读写价格，估算删除最多三条大消息的收益。假定还有 30 次请求，只在预计回本时提醒，列出每轮节省量、重写量和回本轮数。**限制提醒，不否决模型自主编辑。** 支持在 Anthropic 有空余断点时保留改动前的前缀。[实现](https://github.com/holybaechu/pi-extensions/blob/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/src/note.ts)；仓库此包为 GPL-3.0-only。

- [Opus 5.5 间歇会话](https://github.com/holybaechu/pi-extensions/tree/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/bench/results/ab-errands-idle-opus-5-5)：Pi 1.10.0，两种手写任务各跑三次，每场 14 条用户请求，在第 4、7、10、13 条前停 6 分钟。按公开 `runs.jsonl` 复算，原生 Pi 与插件均 6/6 通过，合计费用 $24.66 → $13.35（−45.9%），峰值输入中位数 142,496 → 55,266（−61.2%）。插件共编辑 38 次，无撤销。作者按任务中位数比值取几何平均，费用比 0.572，时间比 1.001。只有两种任务，费用检验 p=0.50，不能推广到连续编码或其他模型。
- [早期连续会话](https://github.com/holybaechu/pi-extensions/blob/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/bench/results/ab-errands-sonnet-5-5/report.md)：Sonnet 5.5，两个任务，费用比 0.838，原生 4/6、插件 6/6。模型、Pi 与插件版本均不同，不能把两场差值归因于停顿。
- [早期短任务首测](https://github.com/holybaechu/pi-extensions/blob/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/bench/results/ab-heldout-sonnet-5-5-guard/report.md)：24 题各三次，插件零编辑，通过数却从 52/72 降到 41/72。作者[调整状态行位置和提示词](https://github.com/holybaechu/pi-extensions/blob/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/bench/results/ab-heldout-sonnet-5-5-guard-2/preregistration.md)后，[复测](https://github.com/holybaechu/pi-extensions/blob/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/bench/results/ab-heldout-sonnet-5-5-guard-2/report.md)有效配对为 47/69 对 44/69，仍零编辑，费用差异不显著。不能把首测退化归因于单一改动，也不能算作 0.2.0 的成绩。
- [作者回放 46 个历史会话](https://github.com/holybaechu/pi-extensions/blob/702a222416f35b48612976155b4b9df0bbe7158e/extensions/pi-palimpsest/docs/how-it-works.md#why-a-separate-note)：只按大小提醒时，编辑额外写缓存 $18.78，读缓存省 $6.63。按收益筛选既有编辑后，两者为 $2.79、$2.88。回放不能预测模型收到不同提醒后会怎么做。

### 2. [SarthakAnil/pi-context-control 0.1.0](https://github.com/SarthakAnil/pi-context-control/tree/6543a4027c44c5bd96779f808e1b5e9b71f3d93f)：何时实际提交

`context_prune` 只处理旧工具结果，`context_restore` 恢复原文。默认累积至少 8,000 个估算 token、避开最近两轮、距上次编辑至少五轮，预计十轮能收回缓存重写成本再执行。不同供应商和可用缓存断点影响估算。这里的 **accepted 表示入队，不一定已经改变请求**。[策略](https://github.com/SarthakAnil/pi-context-control/blob/6543a4027c44c5bd96779f808e1b5e9b71f3d93f/src/policy.ts)。

[作者 A/B 表](https://github.com/SarthakAnil/pi-context-control/blob/6543a4027c44c5bd96779f808e1b5e9b71f3d93f/ab/RESULTS.md)用的是早期版本，仅公开汇总，没有逐场日志。长任务 Opus 5.5 各 4/4 通过，中位单场费用 $1.634 → $1.379，峰值约 174k → 104k，时间 2.5 → 2.2 分钟；Sonnet 5.5 各 3/3 通过，中位单场费用 $0.638 → $0.544，时间反而从 1.4 增至 1.7 分钟。单轮费用基本不变，部分收益来自轮数减少。两模型短任务共 26 场均无精简。

### 3. [kriswill/pi-hand 0.3.0](https://github.com/kriswill/pi-hand/tree/a9fd64037c2a71fda4062e1e29e5a777ffdc1a02)：只取需要的证据

可按关键词或行号取回已排除 Bash 结果中的小片段，只供一次请求使用；默认单独确认，和整条恢复分开。作者在[固定回复实验](https://github.com/kriswill/pi-hand/blob/a9fd64037c2a71fda4062e1e29e5a777ffdc1a02/docs/M3.md#m3f3--bounded-evidence-recall)中先移走 36 KiB 源文件，再查唯一诊断。整条恢复、搜索、按行读的累计请求体分别为 84,661、9,600、9,576 字节（含一次后续请求）。搜索少 88.7% 的**序列化字节**，不是费用或任务成功率；下次还要用可能得再查。amox 已能分段读取原文，可先改进索引和检索提示。

### 4. [seokgukim/context-editor](https://github.com/seokgukim/context-editor/tree/91e5fb3cb9f0d06c2dcb23b4d07c2181b6377f78)：压缩后怎么找回出处

连续 128 行时，旧的 64、32、16、8 行分别归为四份摘要，最近八行保持原样。按当前分支原始步骤编号分页查询，原生压缩后也能查文本，不返回思考、签名、参数或图片。128 行降到 12 行是结构变化，不代表 token 也同比下降。没有找到同模型任务 A/B。若借鉴跨压缩检索，应保留 amox 的分支、脱敏和可见性限制，不能直接把 Pi 归档内容重新公开给模型。

## 本地离线验证

在隔离环境运行真实 Pi 1.10.0，用本地模拟 Anthropic 端点按脚本返回工具调用。没有外网模型、真实缓存和账单。对照均启用 Pi 默认工具，另注册生成固定 ASCII 文本的 `big` 和测试用 `curate`。前四轮工具结果长度为 10、40,000、10、10 个字符；第五轮由脚本提交同一摘要（amox 写提案，Palimpsest 改 JSONL，context-control 调原生 prune；原生 Pi 继续一次小工具调用）。检查下一次请求是否仍含完整第二条结果，而非只看回执。

| 组别 | 编辑前 → 后的请求体字节，一次记录 | 第六次请求 | 再请求恢复 |
| --- | ---: | --- | --- |
| 无上下文扩展 | 47,867 → 48,187 | 原文仍在 | 不适用 |
| amox 0.2.1 | 49,432 → 9,422 | 摘要替代原文 | 原工具结果内容完全相同 |
| pi-palimpsest | 49,401 → 9,960 | 摘要替代原文 | 未测回退分支 |
| pi-context-control | 49,384 → 9,894 | 摘要替代原文 | 原工具结果内容完全相同 |

把结果改为 4,000 字符后，amox 和 Palimpsest 执行显式编辑；context-control 估算约 1,067 tokens，未应用，仍发送原文。不同工具声明、状态行、路径、回执都会影响请求体，不能按几百字节的差距排名。固定回复不能测试模型是否主动编辑或保住正确证据。

另运行作者的离线测试：Palimpsest 44/44、Context Editor 8/8、[pi-but-it-compacts](https://github.com/ISevenDev7/pi-but-it-compacts/tree/724ddd130a304d59293bf4b77a9bb53e48a50f6e) 18/18 加 Bash 集成 1/1。TypeScript 直跑使用本机支持类型剥离的 Node 27 alpha，Bash 集成使用 Node 22.22.1。结果只代表上述提交和测试路径。

**发现一处可补的回滚用例。** 用现有 [rollback 测试夹具](../packages/amox-pi-freehand/tests/rollback.test.mjs)构造有一批待确认编辑、无后续成功响应的会话，直接调用 [providerDecision](../packages/amox-pi-freehand/rollback.ts)。`400 No tool output found for function call call_1` 会回滚；微软 #239 相关的 `HTTP 422: messages[3]: missing field tool_call_id` 和 `HTTP 422: messages[3].content[0]: unknown variant input_text` 均未触发。泛化的 `422 Bad Request` 和 429 也未触发。这里验证的是错误分类，不能据此推断 Pi 会生成微软遇到的畸形请求。建议先补有明确消息路径的正例、无关 422 和鉴权反例，不要按状态码一律回滚。

## 其他可参考实现

- [ISevenDev7/pi-but-it-compacts](https://github.com/ISevenDev7/pi-but-it-compacts)：可选 Freehand 模式，用单行 shell 注释 `# pi-context …` 提交编辑，兼容 Bash 和 PowerShell。可比较它和 JSONL 在模型第一次提交时的出错率。
- [zszzlzm/pi-extensions](https://github.com/zszzlzm/pi-extensions/tree/ee794c5641bd57b7c98c1cf2dbe84df182f00915)：70% / 85% 分级提醒、回落至 60% 复位。作者自述一次任务从 181 轮零调用变成 4 次调用、零自动压缩，耗时少约三分之一。无逐场记录，不能用来设定默认阈值。
- [eduardobrito21/pi-freehand](https://github.com/eduardobrito21/pi-freehand)：SQLite 版把助手和对应工具结果存成一个步骤，只有编辑才推进版本，普通追加不令旧读数失效。[eleqtrizit/pi-freehand](https://github.com/eleqtrizit/pi-freehand)：先让模型写摘要指令，再单独生成摘要，多两次模型调用，适合作为整段压缩对照。
- [drew-myers/nevermind](https://github.com/drew-myers/nevermind)：手动发起逐条整理；[Molin-L/pi-freehand-ext](https://github.com/Molin-L/pi-freehand-ext)：逐轮 JSONL 记录及 A/B 报告脚本；[Whamp/pi-freehand](https://github.com/Whamp/pi-freehand)：外部编辑、分叉和上游确认边界。后两者早已存在，本次补列。
- 其他宿主：[OMP Freehand 1.0.7](https://github.com/nocthulhu/omp-freehand/tree/1bd734b) 区分立即应用、按收益等待、等缓存冷却；[dsh-freehand-context 2.3.0](https://github.com/lsadls/dsh-freehand-context) 只折叠相邻用户发言之间的模型活动。不能当作 Pi 插件的实测成绩。

## 下一次对照

保留原生 Pi、amox 0.2.1 和已有固定对照；新增 Palimpsest 与 context-control。先让 amox **只记录**预估回本轮数，不拒绝编辑；再比较“只提醒”和“先排队”。恢复证据、用户明确要求整理、硬超窗不等回本。将短修复、连续长日志、中断后恢复、多轮改需求和源文件移走后的逐字引用分开计分。对同一模型、同一费率、同一组任务分别测热缓存和缓存过期；先看任务通过率与证据准确性，再看真实费用、耗时、回写量、首次编辑位置和编辑后剩余请求数。
