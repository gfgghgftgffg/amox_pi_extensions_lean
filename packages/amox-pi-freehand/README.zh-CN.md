# Freehand for Pi

[English](README.md)

Freehand 让 Pi 当前选中的模型在工作过程中整理自身上下文，缩短或移除过时的历史内容。它通过当前可用的 Pi 工具提交方案，将生效的改动记录为会话上下文编辑。原始会话条目仍可查看和召回。

## 安装

需 Pi 1.8.0 或以上、Node.js 22.19.0 或以上，以及可用的 shell 或 `read` 和 `edit` 工具组合。在本仓库的本地检出中可单独安装 Freehand。

```sh
node scripts/install-extension.mjs amox-pi-freehand
```

npm 包可用后，也可执行以下命令。

```sh
pi install npm:@gfgghgftgffg/amox-pi-freehand
```

npm 安装可通过 `pi update --extensions` 升级。源码安装可先更新本地检出，再运行安装器。维护和验证方式见 [MAINTENANCE.md](MAINTENANCE.md)。

运行 `/freehand` 查看当前模型设置。可先用 `/freehand ask` 试用审阅模式，再在菜单中将选择保存为该模型的精确规则。可用 `Alt+Shift+F` 打开菜单，或在安装 Starline 后点击 **FH** 状态项。[Starline](https://github.com/Andy8647/pi-starline)

## 模式与整理时机

| 模式 | 行为 |
| --- | --- |
| `off`（默认） | 当前模型禁用 Freehand，继续使用 Pi 原有的压缩机制。 |
| `ask` | 历史整理方案需审阅才会生效。RPC、print 和 JSON 会话保留原文。 |
| `on` | 在成功完成一轮后自动应用有效改动。 |

- **每 N 个工具轮自主整理**（`perToolTurn`，默认）提醒模型判断最近 N 轮工作使哪些日志或尝试失去了用途。`toolTurnInterval` 可在全局或模型规则中设为正整数，默认 1。同一轮的并行工具只计一次。
- **达到阈值后完整梳理**（`threshold`）在 Pi 报告的上下文用量达到或超过 `thresholdTokens` 时触发。默认阈值为 12,000 token，用量低于阈值后可再次触发。未设置 `targetTokens` 时，完整梳理提示随下一次常规模型请求发送。

`cadence` 设为 `either` 时，两种条件同时满足则优先执行阈值梳理，并重新计算工具轮数。

### 有目标的上下文整理

设置 `targetTokens` 后，达到同一个阈值时，Freehand 会用一次请求专门整理上下文。例如，`thresholdTokens: 12000` 和 `targetTokens: 8000` 表示达到 12,000 时开始整理，仅在下次请求的估算输入**严格低于** 8,000 时继续任务。当前模型使用提示中列出的条目 ID 和版本号返回一条 Freehand 方案。它可以缩短个别条目，也可以自行写一份简短总结放到某个条目里，再省略冗余条目。方案仍需通过原有的验证和审批。当前用户请求、受保护条目和原始历史都会保留。

Freehand 使用 Pi 的文本和图像估算方式，将获批的改动套用到自身 `context_with_system` 钩子取得的快照，并计入该钩子或工具轮结束时可见的系统提示、工具声明和已排队的消息。后执行的 `context_with_system` 钩子和提供商请求体的改写可能增加无法预先计入的输入，因此继续任务时的实际请求可能超过目标。服务商也有各自的分词和请求封装方式。整理请求本身可能计费，也可能超过模型窗口。Freehand 启用时使用上下文编辑，并取消 Pi 的自动压缩。

如果固定输入已达到目标、方案未获批准，或整理后仍未达标，Freehand 会说明原因并停止当前任务。已获批的改动仍然有效。可以用 `/freehand review` 处理待审阅的方案，再重试或调整设置。已有待处理方案、已准备的溢出恢复、主动发起的整理以及强制系统提示都可优先于此整理。按工具轮触发的提醒仍随常规请求发送。

## 按模型设置

配置保存在 `~/.pi/agent/freehand.json`。设置了 `PI_CODING_AGENT_DIR` 时，配置保存在该目录下的 `freehand.json`。默认规则和排除列表均为空，状态项默认显示。以下配置对一个模型启用审阅，对同一服务商的其他模型启用自动整理，并排除旧模型。

```json
{
  "defaultMode": "off",
  "cadence": "either",
  "thresholdTokens": 12000,
  "targetTokens": 8000,
  "showPill": true,
  "rules": [
    { "match": "example/large-model", "mode": "ask", "cadence": "threshold", "thresholdTokens": 24000, "targetTokens": 16000 },
    { "match": "example/*", "mode": "on" }
  ],
  "exclude": ["example/legacy-*"]
}
```

规则和排除项匹配 Pi 当前所选模型完整的 `provider/model-id`，区分大小写。通配符 `*` 匹配零个或多个字符，`?` 匹配一个字符。排除项优先，命中即关闭。其余模式按临时选择、首条精确规则、首条匹配的通配规则、默认值依次确定。命中的规则可以覆盖整理时机、工具轮数间隔、阈值和目标。省略的设置继承全局默认值，临时选择仅覆盖模式。生效的阈值和目标必须是正安全整数，且 `targetTokens < thresholdTokens`。例如，若全局目标为 8,000，规则将阈值降至 6,000 时，必须同时降低目标。在 `/freehand` 或 Starline 的 FH 菜单中，可通过 **Defaults and pill visibility** 设置全局目标，留空即可清除。按模型设置的目标可在 **Manage rules** 中编辑。

在 Pi 的模型选择器中切换模型时，临时选择清除，按新模型重新解析设置。`/freehand restore` 清除当前模型的临时选择。菜单中保存的精确规则在切换模型或重启 Pi 后仍生效。

## 审阅与兼容性

- `/freehand status` 显示当前模型的生效设置。Freehand 启用时，可用 `/freehand review` 打开待审阅方案。`ask` 模式提交的方案保留在原分支上。切换模型或模式、退出审阅或恢复会话后，方案仍待审阅。即使切到 `on` 也要明确批准，应用前还会检查条目版本。
- `/freehand-tidy [focus]` 在空闲时请当前模型完整梳理记录，可附上关注点。Pi 会先为 `/compact` 准备压缩，再通知扩展。如果记录足够长，Freehand 可将请求转给当前任务模型。记录较短时，请直接运行 `/freehand-tidy`。
- 上下文溢出时，打开报错给出的记录路径，追加一行 JSON 方案。使用文件头的 `scope`、新的方案 `id` 和目标条目的 `id`、`rev`。可用 `drop` 省略过时条目，或用 `replace` 提供更短的 `text`。如果已有方案，请先用 `/freehand review` 处理。运行 `/freehand-recover` 后重试原请求。恢复命令遵循审阅要求，在本地准备编辑，不调用模型。重试时 Pi 发送精简后的历史，并在一轮成功完成后保存编辑。若重试仍然超窗，Freehand 将这批方案记为拒绝。你可以提交一批足以缩短原历史的新方案，也可以切换到窗口更大的模型。
- Autoresearch 的实验循环运行时，Freehand 让出上下文管理。实验循环暂停或停止后，Freehand 会重建记录。标记为 Pi 子代理的会话禁用 Freehand。普通会话可用 `read` 和 `edit`，也可用 `bash` 或 `powershell` 读写同一份 JSONL。缺少这些工具组合时 Freehand 会让出上下文管理。要找回图片，可通过 `restore` 恢复含图片的原消息。
- Freehand 启用时以简短前言替代 Pi 的默认说明，并保留自定义系统提示前缀、`AGENTS.md`、技能、扩展指导和现有工具。模型可自行决定保留全部仍有用的条目。若扩展通过 `forceSystemPrompt` 指定完整提示，Pi 会在 Freehand 的钩子之后应用覆盖，按原样发送指定的提示。
