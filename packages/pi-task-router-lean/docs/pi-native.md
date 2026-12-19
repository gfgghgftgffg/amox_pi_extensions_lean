# Pi 原生 Task Router

要求 Pi 1.7.0 或更高版本、Node.js 22.19+，以及 `@gfgghgftgffg/pi-subagents-lean` 的 v1 子会话接口。引擎 `@tintinweb/pi-subagents` 必须精确锁定到 `0.26.x`（从 `0.26.3` 起）或 `0.27.x` 的稳定版，且安装版本与声明一致。联网检索使用独立的 `pi-web-access-lean`，仅检索模板需要它。

`run`、`workflow` 和路由续接会核对执行器来源、运行时和磁盘版本。旧版 Lean 没有加载时版本信息时，Router 使用启动时读取的版本。更新后执行 `/reload`；如仍不匹配，重启 Pi。`choices` 和 `help` 不触发派发检查。

## 安装并初始化

先用 `pi list` 核对现有的 lean。需要安装执行器时，按单包安装已审查版本。下面假定已从其仓库取得对应版本的源码。

```sh
node /path/to/amox_pi_extensions_lean/scripts/install-extension.mjs pi-subagents-lean
# 使用联网检索角色时
node /path/to/amox_pi_extensions_lean/scripts/install-extension.mjs pi-web-access-lean
```

在 Task Router 仓库运行以下命令。`pi install` 按绝对路径注册本地目录，`npm ci` 安装该目录的运行依赖。

```sh
npm ci
pi install "$PWD"
router_pi_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$router_pi_dir"
if [ ! -e "$router_pi_dir/routing.toml" ]; then
  cp routing.toml "$router_pi_dir/routing.toml"
fi
```

在有效的 `subagents.json` 中合并 `"fallbackSubagent": "none"`，使模板缺失或禁用时直接报错。项目 `.pi/subagents.json` 优先于 agent 目录里的文件。`packageAgents` 默认为启用。如果已有允许名单，加入 `@gfgghgftgffg/pi-task-router-lean`。`task-router-native-*` 是本包的保留 Agent 类型。需要指定 agent 目录时，在安装及运行 Pi 时都设置 `PI_CODING_AGENT_DIR`。

编辑 agent 目录的 `routing.toml`，写入 Pi 注册表中的模型 ID 与档位。未创建该文件时，扩展使用随包示例。升级本地包保留个人文件。配置或包更新后，在当前父会话执行 `/reload`。下一条普通消息即可路由。Pi 的父模型仍由 `/model` 或 `--model` 选择。

## 父模型提示词

在个人 `routing.toml` 的第一个表之前添加顶层 `prompt`，保存后执行 `/reload`。下次请求使用新提示词。以下是多行自定义示例。

```toml
prompt = '''
Use task_router for independent investigations.
Query choices by role.
'''
```

省略该字段时沿用随包 `routing.toml` 的默认文案。自定义文本完整替换默认文案。空字符串或全空白文本会关闭这条提示，工具、角色指令、候选和权限不变。

## 修改角色和候选

角色的 `template` 可选择自定义模板或内置的 `coding`、`search`、`verify`、`reasoning`、`general`。同名内置角色可以省略 `template` 和 `instructions`，使用同名模板和仓库里的职责。新增逻辑角色需要显式写这两项。可选的单行 `description` 随不带 `role` 的 `choices` 返回，帮助父 Agent 选择角色。`instructions` 是发给子线程的职责，可用 TOML 多行字符串。`when` 是给父 Agent 选档的原始文本。每个角色的候选共享模板和职责。

```toml
[roles.audit]
template = "verify"
description = "独立验收代码改动。"
instructions = "独立核对验收标准与实际 diff，报告证据和未验证项。"
model = "your-model"
effort = "medium"
when = "常规独立验收"
options = [
  { id = "risky", model = "your-model", effort = "high", when = "权限或并发变更" },
  { id = "secondary", model = "your-model", effort = "high", provider = "other-provider", when = "使用另一个已配置的订阅" }
]
```

完整候选 ID 形如 `audit:default`、`audit:risky`。省略 `id` 时，由 model、effort、provider 生成稳定 ID。省略 `provider` 时，派发继承当时的父 provider。配置加载失败时，工具报告文件和解析位置或字段，修正后执行 `/reload`。下一次新派发使用新快照。

## 自定义权限模板

在同一份 `routing.toml` 中添加 `[templates.<名称>]`，再让角色通过 `template` 引用它。

```toml
[templates.doc_editor]
tools = ["read", "grep", "edit"]

[roles.docs_maintenance]
template = "doc_editor"
instructions = "只维护本次分配的文档，核对说明并报告改动。"
model = "your-model"
effort = "medium"
```

保存后执行 `/reload`。新增、修改和删除都在后续派发中生效，直接 `run` 和 `workflow` 的 `routeAgent()` 使用同一配置。模板改动只需修改 TOML。删除自定义模板时需同时删除引用它的角色或重选模板。`[templates.verify]` 等内置同名表会完整替换原工具列表。删除同名表后恢复默认值。

- 模板名以小写字母开头，最长 32 字符，后续允许小写字母、数字、下划线和连字符。`tools` 是精确白名单，`[]` 表示无常规工具。
- Pi 工具使用 `read`、`grep`、`find`、`ls`、`bash`、`edit`、`write`。扩展工具使用 `ext:扩展短名/工具名`，例如 `ext:builtin:codemode/codemode` 或 `ext:pi-web-access-lean/web_access`。扩展短名用小写，可用 Pi 扩展的文件或目录名，或已声明入口的包短名。工具名区分大小写。只有来源和工具名都匹配的已注册工具可用。
- 通配符、整包选择器、重复工具名和委派或工具发现等控制工具会报错。结构化 workflow 可通过 `schema` 使用 lean 专用的 `StructuredOutput`。需要 codemode 时明确列出它。其可见且可调用的目录也遵守白名单。

自定义模板使用 Pi 的子会话工具注册表。宿主缺少所需接口时，扩展会在模型请求发出前终止该次运行。扩展生命周期钩子仍会执行，工具名单在子会话认领路由后生效。工具权限不限制用户已信任的扩展代码，也不提供文件系统沙箱。

## 使用与权限

简单问题由父会话直接回答；需要委派给预设角色的工作通过 `task_router` 调用。

- `choices`：查询角色与候选配置。仅接受 `role` 参数；省略 `role` 列出所有角色，传入 `role` 查看完整候选 ID 与 `when` 提示。
- `run`：启动单个路由子代理。需在顶层提供 `candidate`（完整 ID）和 `task`（自包含冷启动说明），可选通过 JSON 字符串 `input` 传入 `background`、`isolation`、`name`和 `max_turns`。
- `workflow`：运行路由版原生工作流。通过 JSON 字符串 `input` 提供 `script` / `scriptPath` / `name`、`candidates` 以及可选的 `args` / `resumeFromRunId`。适用于步骤、交接与失败规则可提前确定的批处理或流水线；探索或范围变动阶段优先直接 `run`。普通 `subagent` 工作流独立于此，需用户明确要求。
- `help`：按需查看说明，`input` 为纯主题名：`choices`、`run`、`workflow` 或 `guide`（返回完整路由指南；也可手动执行 `/skill:task-routing` 加载）。

按任务需求、复杂度和风险选择角色与候选。`search` 用于定位、追踪和比对来源。需要独立验收时可使用 `verify`。`reasoning` 用于分析复杂问题、权衡方案或提供独立判断。查询该角色的 `choices` 会返回 `parent.model` 和 `parent.thinking`。随包配置建议在复杂分析、诊断和方案权衡时选 `reasoning:default`（medium），遇到特别困难、交互关系微妙或不确定性高的问题时选 `reasoning:deep`（xhigh）。这由父会话按 `when` 选择，插件不会强制切换模型。

```js
task_router({ op: "choices" })
task_router({ op: "choices", role: "audit" })
task_router({ op: "run", candidate: "audit:risky", task: "独立验收……包含工作目录、基线、实际 diff、验收和停止条件" })
```

`run` 默认在后台执行。通过 `input` JSON 字符串传入可选项。`background: false` 等待结果，`name` 为子 Agent 命名，`max_turns` 设置回合上限，`isolation: "worktree"` 从已提交的 HEAD 开独立工作目录。有效的 lean 设置禁用 worktree 时，Router 会拒绝该请求。记录返回的 lean run ID，用 `subagent` 的 `result` 读取结果，或用 `steer` 向仍在运行的子会话补充信息。编码返修使用 `subagent` 的 `op: "run"`，在 `input` JSON 中设置 `resume` 为原 ID。Router 仅允许续聊当前分支上已核验路由且仍在内存中的原子会话，保留 ID、模型和思考档位。原会话已被清理或 `/reload` 后，续聊会明确拒绝，已保存的结果仍可用原 ID 查询。父线程按 Skill 管理总并发、共享目录的单 writer、独立验收及返修。Router 的 `max_concurrent` 和 `max_coding_repairs` 是父线程协调上限，lean 另行执行自身并发限制。

随包 `routing.toml` 的同名模板配置如下，均包含 `codemode`：

| 模板 | 子会话工具 |
| --- | --- |
| `coding`、`general` | read、bash、edit、write |
| `verify` | read、bash，职责只允许运行检查 |
| `search` | read、grep、find、ls，安装后可用 `web_access` |
| `reasoning` | read、grep、find、ls |

上表的默认模板都允许 codemode 使用白名单内的工具。默认和自定义模板均关闭嵌套委派，使用新上下文并保留扩展生命周期钩子。Router 检查随包定义的权限字段。项目、全局或其他已安装包声明同名 Agent 类型时，相关派发会在启动前报错。子会话也按模板核对活动工具及调用。职责文本不改变模板工具。工具白名单约束 Pi 工具调用。拥有 bash 的角色还需遵守职责和工作区约束。

派发前，扩展检查 lean 来源、精确可用的物理 provider/model 以及 Pi 公布的 thinking 能力。可用性来自当前 Pi 注册表。账户实际权限和服务端是否兑现 reasoning 预算取决于 provider。前台返回的 `details.route.actual` 来自子会话成功响应及当时的 Pi 档位。后台启动回执可能只有 `requested`，随后用子会话核对实际选择。子会话拒绝路由时，`subagent result` 按原 ID 返回错误状态和原因，reload 后也可查询。发现路由异常时检查原 run，避免重复派发。

子守卫拒绝派发时，lean 将原 run 记录为 `error` 并附上原因。后台通知、JSON 模式的原始 `entry_appended` 和结果查询都使用这个失败状态。同批其他成员保留各自的状态和结果。

## 原生 workflow 中的候选路由

主 Agent 按阶段选择编排方式。探索、范围可能变化或仅有少量明确分工时用直接派发。若重复步骤、交接和失败处理可预先确定，且批处理或流水线有收益，就可以自行选择 `task_router workflow`。用户只描述目标也可以。普通 `subagent` workflow 保留 lean 的显式请求规则。先用 `task_router choices` 选择完整候选 ID，再用 `task_router` 的 `op: "workflow"` 提交。`input` 是 JSON 字符串。新启动时传 `script`、`scriptPath` 或 `name`，以及可能用到的 `candidates` 和可选 `args`。来源优先级为 `scriptPath`、`script`、`name`。路径可以是绝对路径或项目相对路径。名称按 `.pi/workflows/`、`.agents/workflows/`、Pi agent 目录下的 `workflows/` 和启用的包声明查找 `<name>.js`。可用 `packageWorkflows` 控制包内发现。Router 在启动前核对声明的所有候选。脚本在 `parallel` 或 `pipeline` 的回调内调用 `routeAgent(candidate, task, opts)`，这会把完整职责、权限模板和精确选档交给原生 `agent()`。

```js
const script = `export const meta = { name: "audit_checks", description: "Inspect settled targets and verify independently" };
return pipeline(args.targets,
  target => routeAgent("reasoning:default", "核对已确认标准和原始资料。目标：" + target, { label: "inspect-" + target }),
  (finding, target) => routeAgent("audit:risky", "独立复核已确认标准和原始资料。目标：" + target + "\\n初查发现：" + finding, { label: "verify-" + target })
);`;
task_router({ op: "workflow", input: JSON.stringify({
  script, candidates: ["reasoning:default", "audit:risky"], args: { targets: ["已确定的目标"] }
}) });
```

按自己的 TOML 替换候选，并在 brief 中给出实际路径、标准、证据和停止条件。`routeAgent` 转发原生 `label`、`phase`、`isolation`、`gate`、`disallowedTools` 和 `schema`。默认返回文本。传入对象根的 draft-07 JSON Schema 时，返回 lean 校验后的对象。失败时返回 `null`，可用 `agentError(label)` 查询原因。档位 `off` 只支持直接派发。

原生 `workflow(name, args)` 或 `workflow({ scriptPath }, args)` 可嵌套调用一层保存的脚本。子脚本可以直接调用 `routeAgent()`，候选须由外层启动声明，运行和自动标签计数也共用。需要路由步骤跟随子脚本自己的原生阶段分组时，在子脚本中用 `const route = routeAgent.withAgent(agent)`，再用 `route(...)` 派发。

在同一次加载的会话和当前分支上，用 `task_router({ op: "workflow", input: JSON.stringify({ resumeFromRunId: "wf_…" }) })` 重放一次已结束的 Router workflow。省略的脚本来源、候选和 `args` 沿用原调用。文件来源会重新读取，也可显式指定修改后的来源。lean 复用开头连续且未变化的成功步骤，从第一个变化或失败的步骤开始重新执行。Router 会重新核验候选。角色职责、模板或选档变化会使对应步骤重新执行。重放和按 `label` 续聊是两个入口，lean 对包含子会话续聊的脚本保留其原生 journal 规则。`/reload` 或重启 Pi 后，请重新启动路由 workflow。引擎 0.27.x 支持通过 `subagent` 重放普通 workflow 的已保存 journal（如有参数，请重传原 `args`）。路由 workflow 的 ID 会写入会话，Router 据此拒绝通过 `subagent` 重放。

省略 `label` 时，Router 按每个候选在该 workflow 内的无标签调用顺序生成标签，例如 `audit:risky#1`、`audit:risky#2`。用各自的标签调用 `agentError(label)` 可查询并行子任务的失败原因。显式 `label` 原样交给 lean。需要按固定名称续聊时，指定唯一的显式标签供 `agent(prompt, { resume: label })` 使用。

Workflow 始终后台运行。根据 `details.taskId` 等待 lean 完成通知中的结果，在 `/agents → Workflows` 检查每个步骤的状态、实际模型和档位。`agent()` 子任务失败返回 `null`，可通过 `agentError(label)` 或原生通知查看原因。脚本完成仍可能有失败步骤或未取得验收结论。workflow 的暂停、停止、重试和在原子会话仍可用时按 `agent(prompt, { resume: label })` 续聊都由 lean 管理。冷重开缺少路由上下文时拒绝执行。workflow 子任务使用自己的运行生命周期，直接 `result`、`steer` 和 `resume` 面向直接派发。

保持总并发协调上限，计入与直接子任务重叠的 workflow 阶段。`pipeline` 可重叠处理多个输入，应分批给定输入量。共享目录始终只有一个 writer。使用原生 `isolation: "worktree"` 前核对 lean 的有效设置与提交基线。`gate` 由 lean 在宿主执行，权限与子 Agent 工具白名单分开，仍需独立验收。

`workflowsEnabled: false` 时仍可用直接派发，需按有效 lean 设置判断 workflow 能否启动。`subagent` 的 `op: "help", input: "workflow"` 可查询这套原生 API。

## 开发与验证

```sh
npm test
npm run test:pi-native -- /path/to/installed/pi-subagents-lean
```

`npm test` 使用本地夹具验证配置、执行边界和既有宿主回归。真实入口验证脚本在临时 home 和 agent 目录注册本包及指定的 lean，通过 Pi 的 RPC、JSON 模式和回环 mock provider 执行。第二个可选参数为 Pi 可执行文件。它检查首轮声明、reload、模板冲突、真实子会话的工具和档位、直接续聊与失败通知，以及原生流水线中的候选、并行子任务、普通 lean workflow 和路由失败对依赖阶段的影响。0.27.x 探针验证 reload 后普通 workflow 可以从 journal 重放，并检查路由 workflow 的重放守卫。请求、workflow RPC 状态和通知保留在探针输出的临时目录中。

探针检查候选和模板 reload 后首轮工具声明仍相同。它实派新增模板，验证删去的工具无法直接或经 codemode 调用，再删除模板并检查旧候选已失效。首轮只包含高频字段和简短路由指引。候选详单、操作帮助和完整协作规则都按需加载。回环验证覆盖实际发出的模型 ID 和 reasoning effort。模型选档行为、费用和账号服务可达性需用实际账户单独验证。
