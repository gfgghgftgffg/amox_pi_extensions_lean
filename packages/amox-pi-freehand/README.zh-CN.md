# @gfgghgftgffg/amox-pi-freehand

[![Pi](https://img.shields.io/badge/Pi-%3E%3D1.8.0-4f46e5?style=flat-square)](https://pi.dev/)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[English](README.md)

让 Pi 当前使用的模型决定要记住什么。例如，排查完一次测试失败后，模型可以把整段日志精简为失败断言和复现命令。需要核对细节时，再按 ID 找回原文。原始会话条目和图片均保留。设计参考 [Microsoft FreeHand](https://github.com/microsoft/FreeHand)。

## 从 GitHub 安装

> [!IMPORTANT]
> 当前预览版通过 `freehand-host` 分支分发，模型实际表现仍在评测中。

需要 Pi 1.8.0 或以上、Node.js 22.19.0 或以上。安装器只安装 Freehand。

```bash
git clone --branch freehand-host --single-branch https://github.com/gfgghgftgffg/amox_pi_extensions_lean.git amox-freehand-preview
cd amox-freehand-preview
node scripts/install-extension.mjs amox-pi-freehand
```

在已打开的 Pi 会话中运行 `/reload`。以后更新时，在克隆目录运行 `git pull --ff-only`，再执行一次安装命令。

## 快速开始

先运行 `/freehand ask`。下次模型提出整理历史时，你可以逐条查看原文，选择保留、丢弃或改写摘要，也可以批准恢复原消息。想长期对该模型使用这一模式，可在 `/freehand` 菜单保存模型规则。安装 [pi-starline](https://github.com/Andy8647/pi-starline) 后，点击 **FH** 即可打开同一菜单。

| 模式 | 怎么处理整理方案 |
| --- | --- |
| `off`（默认） | 由 Pi 按原有设置管理上下文。 |
| `ask` | 交给你审阅，确认后生效。print、JSON 和 RPC 会话保留原文。 |
| `on` | 工具轮结束后自动应用有效编辑。此前进入待审列表的方案仍需批准。 |

## 什么时候整理历史

- `model`（默认）由模型决定何时编辑。Freehand 提供 transcript 并反馈编辑结果，无定时提醒。当 Pi 报告上下文窗口已使用至少一半，且最新一条工具输出较长时，Freehand 会提供直接摘要该输出的快捷方式。
- `perToolTurn`：每完成 `toolTurnInterval` 个工具轮，提醒模型判断哪些历史还有用。默认间隔为 1，同一轮的并行调用只计一次。模型可以全部保留。
- `threshold`：达到 `thresholdTokens`（默认 12,000）时，提示模型检查整段历史。省略目标值时，提醒随下一次常规请求发送。用量降回阈值以下后才会再次触发。
- `either`：两种条件均启用，同时命中时优先完整梳理，并重新计工具轮数。

可选的 `targetTokens` 让模型在达到阈值时专门用一次请求整理历史。模型可以分别精简条目，也可以自行写一份综合摘要。预计下次输入严格低于目标后才继续原任务。估算计入 Freehand 当时能看到的提示词、工具和消息，后续扩展追加的内容及服务商分词可能改变实际值。若目标无法达到、你拒绝方案或精简后仍超标，插件会说明原因并停止这次任务，已批准的改动保留。这次专用请求按正常模型用量计费。

## 设置

使用菜单或编辑 `~/.pi/agent/freehand.json`。设置了 `PI_CODING_AGENT_DIR` 时，配置文件位于该目录。把示例中的服务商和模型 ID 换成 `/model` 里显示的名称。

```json
{
  "defaultMode": "off",
  "rules": [
    { "match": "example/large", "mode": "ask", "cadence": "either", "toolTurnInterval": 5, "thresholdTokens": 80000, "targetTokens": 60000 },
    { "match": "example/*", "mode": "on" }
  ],
  "exclude": ["example/legacy-*"]
}
```

规则按区分大小写的 `provider/model-id` 匹配。`*` 匹配任意长度，`?` 匹配一个字符。排除项最优先，其次为临时选择、首条精确规则、首条匹配的通配规则、默认值。模型规则中省略的设置继承全局值。目标值必须为正整数且小于阈值。切换模型会清除临时选择，保留当前分支已经生效的编辑和待审方案。

## 命令

| 命令 | 用途 |
| --- | --- |
| `/freehand` 或 `Alt+Shift+F` | 打开设置和审阅菜单。 |
| `/freehand on`、`/freehand ask`、`/freehand off` | 临时切换当前模型的模式。 |
| `/freehand restore` | 恢复按配置文件选择模式。 |
| `/freehand status`、`/freehand review` | 查看生效设置，或打开待审方案。 |
| `/freehand-tidy [重点]` | 在空闲会话中请当前模型整理历史。 |
| `/freehand-recover` | 超窗后，在错误提示给出的 `transcript.jsonl` 里追加精简方案，运行此命令，再重试原任务。恢复方案在本地准备。 |

## 可选的结构化工具

在研究工作树加载扩展后，以 `--tools bash,freehand_edit` 启动 Pi，并为当前模型启用 Freehand。打印或 RPC 模式请选 `on`。`--tools bash` 沿用默认的转录文件协议。

`freehand_edit` 的 `{"action":"inspect"}` 返回当前分支最近八条记录的预览。用从 1 开始的 `start` 和 `limit`（最多 20 条）分页。提交时使用 `action: "submit"`，传入返回的 `scope`，以及包含 `id`、`rev` 和 `op` 的 `edits` 数组。`summary` 和 `replace` 还需提供 `text`。后端校验版本和受保护条目，在成功的回合边界应用获批的编辑。该工具不接受文件路径。

要引用用户、助手或工具结果的原文，用 `inspect` 返回的 `scope` 和行 ID 调用 `{"action":"recall","scope":"SCOPE","id":"ROW_ID","offset":0,"limit":1024}`。`offset` 从 0 开始，按 Unicode 码点计数。`limit` 默认为 1024，上限为 4096。结果第一块中的 `nextOffset` 给出下页起点，到末尾时为 `null`。第二块仅包含原始文本块的内容，保留引号。读取后，该行已生效的编辑保持不变。

## 兼容性

Freehand 使用 Pi 当前启用的工具，可通过 shell 或 `read` 和 `edit` 提交方案。项目指令、skills、Goal 状态和其他扩展的提示仍然生效。Freehand 启用期间接管 Pi 的自动压缩。Autoresearch 实验循环运行时由它管理上下文，暂停或结束后 Freehand 恢复。标记为子代理的会话沿用自身的上下文管理方式。

包的检查方法和维护说明见 [MAINTENANCE.md](MAINTENANCE.md)。
