# Freehand for Pi

[English](README.md)

Freehand 让执行任务的 Pi 模型自己管理上下文。每个工具轮结束后，模型会看到上下文用量、窗口大小和耗时。它可以继续工作，也可以精简先前的工具结果、移走过时的消息，或恢复需要核对的原文。**插件默认开启**，整理时机由模型决定。设计参考了 [Microsoft FreeHand](https://github.com/microsoft/FreeHand)。

例如，一次测试留下了几百行输出，后续排错只用得上第一条失败断言和复现命令。模型可以用这两项替换整段输出，后续请求就只带上摘要。改写较早的条目可能降低下一次请求的提示缓存命中率，因此模型也可以选择保留日志。需要追查调用栈时，还能恢复完整原文。编辑作用于当前分支，Pi 保留原始条目和图片。

## 在 Pi 的会话树上工作

用 `/tree` 回到先前的节点，可以换一条思路继续排查。第一条分支上待审的整理方案会留在那里，切回来还能继续审阅。从已有路径派生新会话时，新会话会继承该路径上已生效的编辑，后续整理使用自己的转录文件。

- **找回原始证据。** 如果摘要漏掉了调用栈或截图，只要条目还在当前保留的历史范围内，模型就能恢复原文和图片。Pi 压缩后，较早的条目可能已经归档，超出可直接恢复的范围。
- **保持工具调用与结果配对。** Freehand 按当前分支和条目版本校验提案。引用旧版本或会让工具结果失去对应调用的编辑会被拒绝。
- **逐条审阅摘要。** 用 `/freehand ask` 可以对照当前条目和模型打算写入的内容，把漏掉的细节补回去，再一起提交。

## 安装

需要 Pi 1.8.0 或以上版本、Node.js 22.19.0 或以上版本。

从 npm 安装：

```sh
pi install npm:@gfgghgftgffg/amox-pi-freehand
pi update --extensions
```

如需改用当前 `main` 分支的源码，可从仓库安装：

```sh
git clone https://github.com/gfgghgftgffg/amox_pi_extensions_lean.git
cd amox_pi_extensions_lean
node scripts/install-extension.mjs amox-pi-freehand
```

安装后在已打开的 Pi 会话中运行 `/reload`。用 `/freehand status` 可以查看当前模型的实际设置。本地源码安装可先执行 `git pull --ff-only` 更新仓库，再重新运行安装脚本。

## 使用方式

| 模式 | 模型提出整理时会发生什么 |
| --- | --- |
| `on`（默认） | 有效编辑在工具轮结束后自动生效。模型也可以保留整段历史。 |
| `ask` | 在交互会话中逐条对照当前内容和模型提案。可以接受修改、改写摘要或保留原文，最后一起提交。 |
| `off` | 由 Pi 按自身设置管理上下文。 |

用 `/freehand ask`、`/freehand on` 或 `/freehand off` 临时切换当前模型的模式。在 `/freehand` 菜单中可以保存模型规则，也可以用 `Alt+Shift+F` 打开菜单。安装 pi-starline 后，点击状态栏的 `FH` 胶囊即可打开 Freehand 菜单。胶囊的状态键为 `freehand`，设置项使用 Pi 原生对话框，可用 `Show FH pill` 切换胶囊的显示。`/freehand review` 可重新打开待审提案。如果想主动整理一次，可以在会话空闲时指定要保留的信息。

```text
/freehand-tidy 保留复现命令和第一条失败断言，精简已通过的测试输出。
```

## 可选的整理提醒

两个提醒开关默认都关，模型自行决定何时整理。在此设置下，上下文占用向上跨过窗口的 50% 时，模型会收到精简提示。跨过 70% 时，会收到检查历史的提醒。模型仍可保留任务所需的全部信息。

| 开关 | 什么时候提醒模型 |
| --- | --- |
| `threshold` | 上下文达到 `thresholdTokens` 时提醒。默认值为 650,000 tokens，即 1M 窗口的 65%。用量降回阈值以下后可再次触发。 |
| `perToolRun` | 每完成 `toolTurnInterval` 个工具轮，默认 1 轮。同一轮并行调用多个工具只计一次。 |

可以启用任一开关，也可以同时开启。同一轮同时满足两个条件时，只发一次完整检查提醒。如果还需要指定整理后的大小，可开启 `threshold`，并将 `targetTokens` 设为小于 `thresholdTokens` 的值。模型会专门用一次请求整理，预计的下轮输入降到目标以下才继续任务。无法达到目标时，Freehand 会停下来说明原因。

例如，希望在 80,000 tokens 时提醒模型，可以在 `~/.pi/agent/freehand.json` 中写入下面的配置。如果设置了 `PI_CODING_AGENT_DIR`，配置文件位于该目录。可以用 `rules` 为不同模型指定设置，用 `exclude` 为特定模型停用 Freehand。

```json
{
  "threshold": true,
  "thresholdTokens": 80000
}
```

## 与 Pi 配合使用

默认由 Freehand 接管 Pi 的常规阈值压缩和手动 `/compact`。如果使用其他摘要插件，或希望保留 Pi 自带的压缩，请在 `freehand.json` 中设置 `"manageCompaction": false`，或在 `/freehand` 的默认设置里关闭 `Manage Pi compaction`。此时 `/compact` 和阈值压缩由 Pi 或其他插件处理，模型仍可主动编辑历史，也可通过 `/freehand-tidy` 请求整理。

Autoresearch 实验循环运行时，Freehand 会自动让出上下文编辑和压缩，暂停后按当前 Freehand 配置恢复。

默认情况下，模型使用 shell 或 Pi 的 `read` 和 `edit` 工具，通过当前分支的转录文件提交编辑。也可以用 `pi --tools bash,freehand_edit` 启动 Pi，使用结构化工具按消息角色查看条目元数据，再针对指定版本提交修改。Freehand 会保护你最近发出的请求。窗口用满或模型服务报告超窗时，如果 Pi 已开启内置压缩，就可以继续使用它恢复会话。

包的检查方法见 [MAINTENANCE.md](MAINTENANCE.md)。
