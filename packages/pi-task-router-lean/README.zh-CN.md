# Pi Task Router Lean

[English](README.md)

为 Pi 子任务按角色配置模型、思考档位（`effort`）和工具白名单。主 Agent 通过 `task_router` 查询候选、启动子任务和运行原生 workflow，候选清单与协作指南按需加载。

## 前置要求

- Pi `>=1.7.0`。自定义工具模板需要 Pi 提供兼容的工具注册接口。
- Node.js `22.19+`
- 提供 v1 子会话接口的 `pi-subagents-lean`。引擎 `@tintinweb/pi-subagents` 必须精确锁定到 `0.26.x`（从 `0.26.3` 起）或 `0.27.x` 的稳定版，且安装版本与声明一致。升级任一包后在已打开的会话执行 `/reload`，若仍提示版本不一致则重启 Pi。`choices` 只列出候选，实际派发请用 `run`。
- 可选：`pi-web-access-lean`（联网检索需要）

## 快速开始

1. 安装扩展包。

   包在 npm 上可用后，就可以用下面的命令安装。

   ```sh
   pi install npm:@gfgghgftgffg/pi-task-router-lean
   ```

   npm 安装的版本可使用 `pi update --extensions` 更新。

   也可以从 amox 仓库根目录安装。

   ```sh
   node scripts/install-extension.mjs pi-task-router-lean
   ```

2. 在有效的 `subagents.json` 中设置 `"fallbackSubagent": "none"`。如启用了 `packageAgents` 白名单，需加入 `@gfgghgftgffg/pi-task-router-lean`。

3. 未创建个人配置时，扩展会回退使用随包的 [routing.toml](routing.toml)。该文件包含五个角色（`coding`、`search`、`verify`、`reasoning`、`general`）和 11 个绑定特定 provider ID 的候选。将其复制到 Pi agent 目录（默认 `~/.pi/agent`），按本机 Pi 注册表修改 provider、模型 ID 和档位后执行 `/reload`。

## 配置

在 `routing.toml` 第一个表之前设置顶层 `prompt`，可完整替换父模型的路由提示词。支持单行或多行 TOML 字符串。省略时使用随包默认值，设为 `prompt = ""` 时保留工具并关闭提示词。保存后执行 `/reload` 即可生效。角色指令和工具权限不受影响。

可以在 `[roles.<名称>]` 中添加单行 `description`，帮助父 Agent 选择角色。角色表还配置默认候选（`provider`、`model`、`effort`、`when`）、`instructions` 和 `template`，可用 `options` 添加其他档位。省略 `provider` 时继承当前父会话的 provider。

内置模板为 `coding`、`search`、`verify`、`reasoning` 和 `general`。可在个人 TOML 中用 `[templates.<名称>]` 定义自定义工具白名单（支持 Pi 工具名和 `ext:扩展短名/工具名`）。定义同名表会完整替换内置模板，删除同名表即可恢复默认清单。

```toml
[templates.doc_editor]
tools = ["read", "grep", "edit"]

[roles.docs_maintenance]
template = "doc_editor"
description = "维护项目文档。"
instructions = "只编辑指定文档，核对代码和示例，报告修改。"
model = "your-model"
effort = "medium"
when = "维护项目文档"
```

保存 `~/.pi/agent/routing.toml` 后执行 `/reload`，新派发和 workflow 都会使用更新后的配置。

> [!NOTE]
> 白名单约束路由子会话的 Pi 工具调用。受信任的扩展钩子和 shell 命令保留原有权限。

## 使用示例

```js
task_router({ op: "choices", role: "coding" })
task_router({ op: "run", candidate: "coding:default", task: "检查解析逻辑并修复空输入的边界问题。" })
task_router({ op: "run", candidate: "search:default", task: "查找 routing.toml 的加载位置并总结回退顺序。" })
task_router({ op: "help", input: "workflow" })
```

- `op: "choices"` 列出角色或查看指定 `role` 的完整候选 ID 与 `when` 提示。
- `op: "run"` 使用顶层 `candidate` 和 `task` 启动单个路由子代理。
- 路由版原生 workflow（`op: "workflow"`）用法请运行 `task_router({ op: "help", input: "workflow" })` 查看。
- 完整协作指南可通过 `task_router({ op: "help", input: "guide" })` 或 `/skill:task-routing` 按需加载。

## 文档与维护

- [docs/pi-native.md](docs/pi-native.md) — 详细配置、工具范围和 workflow 说明
- [routing.toml](routing.toml) — 随包回退配置
- [MAINTENANCE.md](MAINTENANCE.md) — 开发检查与维护说明
