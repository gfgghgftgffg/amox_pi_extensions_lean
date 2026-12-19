# MAINTENANCE — pi-subagents-lean

导读：前文说明 `@tintinweb/pi-subagents` 的基线来源、锁定版本与内部接口契约，后续“本次审查”各节完整保留历次上游与 lean 作者增量的审计记录。

本文件记录本包与原 lean 基线的差异、锁定的上游版本、依赖的上游内部细节、升级步骤与已知限制。

历史审查中的“未运行”“待 CI”或人工审批要求只记录当时阶段，不代表当前 CI/发布结果或现行审批要求。当前自动合并与 OIDC 发布规则见[维护者文档](https://github.com/gfgghgftgffg/amox_pi_extensions_lean/blob/main/docs/maintenance.md)。

## 来源与基线

- 上游扩展：`@tintinweb/pi-subagents`（npm），作者 tintinweb，仓库
  <https://github.com/tintinweb/pi-subagents>，MIT。
- 本包代码基线：kunkun9527 的 lean 仓库 <https://github.com/kunkun9527/pi-subagents-lean>，
  基线 commit `83f1454b26c32dd2a674385df55955ac9d3a45c3`（tracked 文件整体复制，未复制上游代码）。
- 机器可读记录：仓库根 `maintenance/manifest.json`（`id: pi-subagents-lean`）。

## 锁定的上游版本

- `@tintinweb/pi-subagents@0.27.0`（精确固定；`dependencies`；此前为 0.26.3）。

### 本次审查：0.26.3 → 0.27.0

- Workflow 在脚本校验前读取当前分支的 `subagents:workflow-run`。仅为缺少会话管理器的精简调用提供空分支，真实宿主继续使用自己的历史。回归测试区分缺少日志和分支上没有记录。
- 新子会话默认按父 ID 分目录，旧文件原地保留。同步后的本机脚本、日志路径可用性需单独确认。
- 上游 `isolation` 改为字符串枚举，结果读取增加任务 ID 和状态。门面继续透传上游结果。

### 本次审查：0.26.2 → 0.26.3

- `sources.json` 发布源码：`e9bd10502cd512288642bd8a97c169042a2310b9` → `1d35501a1c8ec0c8a3cd38886f7edbfadd3f1388`；lean 作者仍为 `30c53d8a63add7c9c6bbfd00a2d0689448a377bf`，无新源码可移植。新旧 manifest 的 peer 和运行依赖范围未变。
- `src/index.ts` 新增 `agent_before_settle`：print/JSON 正常完成时等待 Agent/workflow，取出 outbox 的 `content` 和 `details` 写入 `custom_message` entry 并返回 `continue: true`，并非工具结果或 UI 渲染。TUI/RPC 保持原通知机制；错误/中止不进入等待。`headlessWaitMinutes` 缺省 0（无上限），正值每次等待到限时请求停止，待工作结束并丢弃停止通知；不是进程级硬超时。五参数工具调用、显式 op、真实 schema 校验、dist 入口及只读子会话桥接不需要改写。
- CHANGELOG 另记载嵌套后台子 Agent 完成后回报父 Agent，父 Agent 等待期间仍可接收 steer；已完成嵌套记录不再按独立十分钟计时清理，而随父记录保留。由依赖承接，不复制生命周期实现或无关上游测试。现有真实 dist、goal 联动及契约回归继续执行。
- 0.21.0 沿用 0.20.0 的 Pi `>=1.1.0` 与 `typebox` v1 `*` peer；
  `@sinclair/typebox` 不是上游运行时依赖（上游开发依赖仍列有它）。
- Pi 宿主 peer：`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui`
  均为 `>=1.1.0`，`typebox` 为 `*`。
- 开发/测试依赖：Pi 1.1.0、typebox 1.3.36、jiti 2.7.0、TypeScript 7.0.2
  （此前为 typebox 1.3.27 / TypeScript 5.9.3）。

## 相对基线的精确改动（最小适配）

| 位置 | 改动 |
| --- | --- |
| `index.ts` | ① 校验库从 `@sinclair/typebox` 换成宿主提供的 `typebox` v1（`Type` 来自 `typebox`，`Value` 来自 `typebox/value`）——上游 0.20.0 的 Schema 由 typebox v1 构建，旧校验器不受支持。② 校验错误位置字段从 `error.path` 改为 v1 的 `error.instancePath`。③ 把 `subagent_type` 的回退描述提取为 `FALLBACK_SUBAGENT_TYPE_DESCRIPTION` 常量，供静态 Schema 与动态 Schema 共用（文案不变）。其余代码与基线一致。 |
| `tests/facade.test.mjs` | 原有 11 个测试与断言全部保留；把构造假 Schema 的 `Type` 导入从 `@sinclair/typebox` 改为 `typebox`，并在顶部增加 `PI_CODING_AGENT_DIR`/session 目录隔离（避免真实上游运行时读取宿主配置）。 |
| `tests/upstream-integration.test.mjs`（新增） | 加载真实 0.20.0 运行时的测试：help 暴露 Agent/helper/Workflow 当前 Schema、`subagent_type` 名单解析、真实 `get_subagent_result` 无副作用执行、真实 Schema 校验拒绝非法参数。 |
| `package.json` | 改名 `@gfgghgftgffg/pi-subagents-lean`、版本 `0.1.0`、仓库 `directory`、contributors 归属上游作者、依赖升级到 0.20.0、peer 下限改 1.1.0、devDeps 改为 typebox 1.3.27；新增 `MAINTENANCE.md` 到 `files`。 |
| `README*.md` | 重写为单仓说明、重新测量的字符代理数据与新版本号。 |
| `LICENSE` | 原样保留。 |
| `package-lock.json` | 删除；版本由单仓根 `package-lock.json` 统一锁定。 |
| `tsconfig.json`、`tests/types/pi-subagents.d.ts` | 对上游 `dist/index.js` 使用本地 stub 类型做 typecheck；stub 不参与运行时解析。 |

## 依赖的上游内部细节

- 生产入口固定为 npm 包自带的 `@tintinweb/pi-subagents/dist/index.js`，默认导出扩展函数；工具名 `Agent`、`get_subagent_result`、
  `steer_subagent`、`SubagentWorkflow`，执行签名 `execute(callId, params, signal, onUpdate, ctx)`。
- 从 `Agent.parameters.properties.subagent_type.description` 用正则解析启动时的可用类型列表：
  `The type of specialized agent to use. Available types: <list>. Custom agents from ... are also available.`
  0.20.0 该参数描述不随 `toolDescriptionMode`（full/compact/custom）变化；无法解析时回退到
  `help` 提示文案。
- 上游用 `withUsageReporting` 包装 `execute`，facade 捕获的是包装后的工具对象；透传调用即可。
- 高级参数以 JSON 放入 `input`，直接字段优先；调用前用上游真实 Schema 做 `Value.Errors` 校验。
- `renderCall`/`renderResult` 直接委托上游工具，保持原卡片渲染。
- 上游在 `session_start` 可能因 workflow 冲突调用 `setActiveTools`（仅移除 `SubagentWorkflow`），facade
  未拦截该调用；因 facade 工具名不同，不会影响 `subagent`。
- 上游 0.20.0 的 typebox v1 `Value.Errors` 使用 `instancePath`（旧版为 `path`）。

## 只读 child-context 桥接

各 `subagent` 工具参数对象的不可枚举 `Symbol.for("@gfgghgftgffg/pi-subagents-lean.runtime.v1")` 属性记录门面模块加载时读取的包装版本和实际解析的引擎版本，供 Task Router 与磁盘及依赖锁定值对照。同一进程中各安装独立记录，重载时不丢弃旧执行器的子会话检测。不要在派发时用新读取的文件冒充已加载版本。

### 行为影响与兼容范围

- 单独使用时不改变 Agent/workflow 的派发、通知、模型、权限和角色配置；新增本地模块导入及 checker 登记／查询，不增加模型工具、提示词、模型调用，也不自动启用 Task Router。
- `isChildSession()` 只查询当前异步执行上下文，不接受会话 ID、不报告任务忙碌状态。契约面向本引擎同进程内的 SDK 子会话，不是跨进程／worker 或其它引擎的通用协议，也不是权限隔离边界。
- 配套 goal 门面读取接口后，子会话不安装独立 goal 引擎，目标归父会话；即使子角色原本允许 goal，也不能通过该组合独立创建或续跑目标。无需逐角色配置 `exclude_extensions`。原版 goal-x 不读取此接口，单独升级 subagents 不会给原版 goal 增加这些行为。
- 新增的 `dist/child-context.js` 内部入口依赖也作用于独立使用 subagents 的情况。上游移除入口可导致门面加载失败，改变其含义可导致识别错误；精确依赖与父子并发、跨目录、reload 回归用于约束该风险。
- 后台等待门禁由 `pi-goal-x-lean` 实现，不属于本接口；其并发、通知、会话恢复和预算边界见该包的 `MAINTENANCE.md`。

### 实现契约与验证

- facade 直接从 `@tintinweb/pi-subagents/dist/child-context.js` 导入 `inChildSessionContext`，
  每次 activation 都将当前真实 dist 模块图的 checker 注册到
  `globalThis[Symbol.for('@gfgghgftgffg/pi-subagents-lean.context.v1')]` 的冻结 v1 服务。
  对外仍为 `{ version: 1, isChildSession() }`；内部注册方法按函数同一性去重，以 `WeakRef` 保存
  checker，并在注册和查询时清理失效项。任一仍存活的 checker 返回 true，服务即返回 true；
  升级旧的单 checker v1 服务时也保留其 checker。服务不强引用旧模块图；宿主仍保留的 runner
  持有对应模块绑定。这是 dist runner 已有 AsyncLocalStorage 的只读查询，不复制存储、不加载
  src、不临时修改 `PI_SUBAGENT_*`，也不提供 busy／队列／调度 API。
- `pi-goal-x-lean` 通过可选服务查询 child；仅安装 goal 时没有 subagents manager，正常返回 false。
  manager（`Symbol.for('pi-subagents:manager')`）已登记却没有有效 v1 服务时明确报兼容性错误，
  避免旧 wrapper 静默漏隔离。联用这项 child gate 时须同时升级 subagents-lean 至 **0.1.19 或更高版本**；
  goal 先加载且尚无 manager 时可继续，后续 child 加载会重新查询服务。
- `tests/child-context.test.mjs` 使用真实 Pi `DefaultResourceLoader`／SDK 与
  `dist/agent-runner.js` 资源加载路径，验证同 cwd 缓存复用、跨 cwd 新模块图、真实 loader
  清缓存 reload 后新旧 runner 的 child gate（在模型解析前停止，不调用 provider）。各模块图
  都验证并发 parent=false／child=true、异常后的 parent 上下文恢复及环境标记不变；另验证
  缺服务兼容性错误、旧单 checker 服务迁移、去重和查询／注册时清理失效弱引用。
  测试不把另一个原生 ESM 模块图的 ALS 当成 Pi loader 实际使用的实例；升级 upstream／Pi loader 时须重跑。
- child-context 导入仅增加测试目录下的本地类型声明；声明不参与运行时解析。
- 此前已复现的跨 cwd 失败保留为回归：旧 runner 的 child 上下文中加载另一 cwd，probe 必须
  仍返回 true；仅禁止覆盖服务也不足以通过 reload 后的新 runner 回归，两者都依赖多 checker 聚合。

## 本次审查：0.20.0 → 0.21.0

- 审查 npm 发布源码：`13106ab6f608b3acc54185da5299ee7fbaabb6b9` →
  `26c23bb7db7b181ff3f4233cdc4e5bc9fefb6f04`，不是远端 HEAD
  `e819a82ae364a2b0432881b89b0c784b413a88c1`。依据为收集的 `sources.json`、新旧
  `package.json` / `CHANGELOG.md` 与下述源码。
- 新旧 `src/index.ts` 的四个工具名、参数类型、required、条件注册、五参数执行签名与渲染签名
  不变。`Agent` 的 `subagent_type` 描述格式仍可解析；未新增 `prepareArguments`。
  `withUsageReporting` 仍在注册前包装执行，facade 捕获并透传这个对象。
- 参数面：`run` 为 prompt/description/subagent_type（必填），name/model/thinking/max_turns/
  run_in_background/resume/isolated/inherit_context（可选），isolation/schedule（按设置加入）；
  `result` 为 agent_id + wait/verbose；`steer` 为 agent_id/message；`workflow` 为
  script/scriptPath/name/args/resumeFromRunId/title/description。没有新增或删除。
- 默认值不变：顶层默认后台，inherit_context=false，wait/verbose=false，isolation 默认 off；
  `src/invocation-config.ts` 的 frontmatter 优先级和 schema 完全一致。
- 行为变化由依赖承接：后台 agent/group/workflow 通知从 followUp 改为 steer，在忙碌父会话当前
  工具批次结束后、下一次模型调用前到达；不打断正在执行的工具。前台新 spawn 可用 ctrl+b
  （编辑器焦点下全部）或 viewer 的 b（单个）转后台，返回后台 ID 并继续运行。
- `src/workflow/host.ts` 现在透传 agent 文件的 isolated；`src/agent-runner.ts` 统一使用
  agentConfig.isolated ?? options.isolated；`src/agent-manager.ts` 统一采用文件 isolation，
  workflow 子任务除外（仍由脚本决定 worktree）。因此 mention/RPC 文件指定 worktree 在非 git
  目录现在启动失败，文件 false/off 也能否决 caller 的设置。
- 子会话现在装载宿主的 builtin:codemode/tool-search/mcp；extensions=true 会各自启动 MCP
  服务器，可用 exclude_extensions: builtin:mcp、全局 -builtin:mcp 或 --no-mcp 禁用。
  子会话继承父会话项目 trust；跨目录 spawn 的 cwd 不自动获得 trust。
- 子工具作用域尊重 exposure/defaultActive，允许显式或 tool_search 激活的范围内工具；
  ctx.executeTool 的嵌套调用也经过作用域检查。全屏 viewer、滚轮/滚动条和 FleetView 修复仍由上游渲染。
- 最小适配结论：`index.ts` 前后完全相同，保留 prompt/schema/execute 与单一 subagent 工具。
  高级字段仍由 input/help 暴露。现有“完成时通知、不轮询”描述与新行为一致，不需要加长 prompt。
  lean 作者 commit 前后同为 `83f1454b26c32dd2a674385df55955ac9d3a45c3`，无新改动可复用或拒绝。
- 新增 `tests/upstream-021-regression.test.mjs`：facade 对前台 handoff update、后台结果（含 usage）
  和 steering 通知的完整透传及工具名稳定；真实上游作用域函数的 exposure/defaultActive、
  延迟注册、激活保留、直接调用 veto 与 nested gate；真实 workflow host 的 isolated 三态透传
  和脚本 worktree 优先规则。所有既有测试与断言保留；旧测试名称中的 0.20.0 为原始编写基线，
  实际加载 package.json 中固定的当前版本。
- 本阶段未运行安装、测试、契约捕获或字符统计。README 表格保留 0.20.0 历史测量并标明基线，
  新测量与包装版本由独立验证任务同步；manifest 的目标版本/revision 已由规划阶段暂存。
  独立任务须运行 npm ci、npm run check、npm run contracts、npm run contracts:check 与
  node scripts/verify-production-install.mjs。交互式 ctrl+b、真实 MCP/provider 与 trust 端到端
  行为未在本阶段实测；新增测试覆盖的是无凭据内部边界，不能替代这些场景。

## 本次审查：0.21.0 → 0.22.0

- 精确 before/after：`26c23bb7db7b181ff3f4233cdc4e5bc9fefb6f04` →
  `85a704cb8f35c96c0cabfa665b572bab296942e5`，以 sources.json 与 npm stable 为准；未采用较新远端
  `bd5980ac2fd0b12f438d964c575b0a8310e80259`。原 lean 作者仍为
  `83f1454b26c32dd2a674385df55955ac9d3a45c3`，无新作者差异。
- 已对比新旧 CHANGELOG、package.json、src/index.ts 的 Agent／workflow／result／steer 注册、
  schema、五参数 execute、render、resultConsumed、join 批次、shutdown，完整 invocation-config.ts，
  custom-agents.ts 的发现层、workflow/saved.ts 的名称解析；阅读新增 completion-outbox.ts 和
  package-resources.ts 的声明／trust／门控／包枚举路径。不是声称审查了每个上游文件。
- 四个工具不增删。Agent 必填 prompt/description/subagent_type，可选 name/model/thinking/max_turns/
  run_in_background/resume/isolated/inherit_context，按设置加入 isolation/schedule；result 为
  agent_id/wait/verbose；steer 为 agent_id/message；workflow 为 script/scriptPath/name/args/
  resumeFromRunId/title/description。类型、required、约束与 invocation 默认不变。
- typebox v1、instancePath、启动类型描述正则、withUsageReporting 捕获后委派、input 合并优先级、
  render 委派与 workflow 条件注册继续成立。常驻 prompt 的“后台完成通知、不轮询”仍准确，入口未修改。
- 默认 joinMode 字符串仍为 smart，但语义变化：smart/async 不等待同批其它任务，busy 父会话在
  turn_end 后一次发送已完成项，idle 父会话约 200 ms 后发送窗口内项。group 按父 turn 分组，
  单个派生与跨 turn 不分组。Esc/error turn 不 flush，agent_end/agent_settled 之后可开启新一轮。
  result 读取完成项设 resultConsumed 并 outbox.cancel(record.id)，发送前任意时刻都能取消。
- 包 Agent/Workflow 通过 pi.subagents 或 pi-subagents 声明。packageAgents/packageWorkflows 为
  true/false/allowlist，默认开启；仅枚举 Pi 已配置且已安装的包，不扫描 node_modules。
  trust 在激活时从保存决定 seed，session_start 校正；不信任项目的包列表不可见。
  package tier 低于用户／workspace／project，包 Agent UI 只读，可 Eject／Disable。
  这些是设置与发现行为，不是新工具参数，不加入门面 Schema。
- 工具 schema 和门面的类型列表仍只在激活时生成；session_start 后新发现类型可能未显示，
  改 trust／包门控后须 reload。未自行改动态名单或拦截发现行为。
- shutdown 新增 groupJoin.dispose、widget.dispose、outbox.dispose；facade 的 pi.on 透传承接。
- 本次不新增上游内部单元测试：既有真实集成、schema 校验、后台结果／usage／通知透传、作用域和
  隔离断言继续执行。`check` 执行实际候选验证和字符代理统计；历史审查章节的“本阶段未运行”仅指
  当时阶段。当前结果以 check 输出为准，不把旧 Windows/Linux 验证当新候选的证据。
- 真实模型／MCP、键盘 UI、Esc 通知调度端到端未验证；语义变化已在中英文 README 明示，
  不作本地规则删减或行为重写。三平台 CI 后须人工审查合并／发版。

## 本次 lean 作者更新审查（引擎仍为 0.22.0）

- 完整对比作者 index.ts：`83f1454b26c32dd2a674385df55955ac9d3a45c3` →
  `777b853f83c03d303f4618747a529c9b89bc290e`，并阅读本地入口。
  Type/Value 从 @sinclair/typebox 换到 typebox v1、error.path 改为 instancePath、提取
  SUBAGENT_TYPE_HELP 常量：本地已有相同修复（常量名 FALLBACK_SUBAGENT_TYPE_DESCRIPTION），
  不为命名一致而重写。工具／字段／默认值、正则名单解析、JSON 合并／校验、execute/render 委派不变。
- 作者 facade 测试切换 typebox 导入并保留启动名单／fallback／schema 隔离覆盖；本仓已有这些断言
  和真实集成、通知／usage 透传测试，无需复制作者测试或增加引擎内部测试。
- 作者 package.json 包装 0.19.4 → 0.22.1、引擎 → 0.22.0、peer 下限 → 1.1.0，
  改用 typebox peer/dev、Pi dev → 1.2.0，files 去掉中文 README，README 改名 README_zh-CN.md
  并更新字符代理。这些运行时兼容点本仓已覆盖；保留固定脚本管理的包装版本、开发依赖和打包文档。
  不复用作者锁文件或 Pi 1.2.0 测量。
- npm stable 仍为 `85a704cb8f35c96c0cabfa665b572bab296942e5`；新远端
  `ca93a5247e72e7053fcd10bea7125d6c4205f949` 未发布，不替换 stable。库存没有本次
  subagents 引擎 before/after，不声称读取了未提供的远端实现。既有 0.22 内部依赖记录继续适用；
  check 用固定依赖运行当前真实集成与契约验证，没有启动维护 subagent 或真实模型任务。

## 本次 lean-only 审查：基准环境文档更新

- 精确作者 before/after：`777b853f83c03d303f4618747a529c9b89bc290e` →
  `3082c5fb3dada95f2dabffa6a20db0bf43e03a62`。完整对比 index.ts、package.json 和中英文 README；
  入口及包元数据一致，README 仅将测量环境 Pi 1.2.0 改为 1.3.0，数值未变。
- 无工具、参数、默认值或行为变化；typebox v1、instancePath、启动名单解析、字段优先级与
  execute/render 委派记录继续适用。本地共享 fallback 常量保持原名，无需源码适配。
- 引擎仍为 0.22.0 / `85a704cb8f35c96c0cabfa665b572bab296942e5`；远端
  `ca93a5247e72e7053fcd10bea7125d6c4205f949` 未采用。本次库存仅有 lean 源码，不声称重审远端引擎。
- 不复制作者基准或改变宿主要求；本仓字符代理由 check 重新捕获，不宣称已验证 Pi 1.3。
  无门面变化，不新增测试；check 实际执行既有回归、契约、类型、生产安装与审计，结果以输出为准。

## 本次 lean 作者审查：保持显式操作契约

- 精确作者完整入口 `3082c5fb3dada95f2dabffa6a20db0bf43e03a62` →
  `b084c51a7ec3fa6737b108ca3583e3d71075874f`：新增 prepareFacadeArguments，把对象 input 序列化，
  无 op 时根据顶层 prompt/subagent_type 推断 run、agent_id 推断 result（带 message 则 steer），
  混合信号不推断；renderCall/renderResult 也使用该修正；prompt 首句改为 op=run。
- 本次不复用这项可选容错扩展：当前显式 op／字符串 JSON input 已兼容固定 0.22 引擎，维持最小更新范围，
  不扩大接受输入面。typebox v1／instancePath、启动名单正则、直接字段优先及 execute/render 委派保持原实现。
  没有工具／字段／默认值变化，也未删除或合并额外工具或规则。
- 阅读作者新增 inference／对象 input／render 回归，仅对应未采用的容错功能，不复制测试。
  package.json 包装 0.22.1 → 0.22.4、Pi dev 1.2 → 1.3，引擎仍 0.22.0；README 更新包装版本／基准
  并说明容错，不复制其锁文件、Pi 1.3 测量或开发依赖。本地 fallback 常量名保持不变。
- 引擎稳定版仍为 `85a704cb8f35c96c0cabfa665b572bab296942e5`；远端
  `ca93a5247e72e7053fcd10bea7125d6c4205f949` 未采用。本次未提供引擎 before/after，不声称重审
  未发布远端。既有内部依赖继续由固定依赖与真实集成／契约验证；不启动维护 subagent 或模型任务。
- 无本次门面变化，不加重复测试；check 重测字符代理并实际执行已有回归，结果以输出为准。

## 本次审查：0.22.0 → 0.22.1

- 精确 sources.json before/after：`85a704cb8f35c96c0cabfa665b572bab296942e5` →
  `fc089c4b7ab0f1185453b2e53027997c1f637e38`。远端 HEAD
  `f42173ff5535397ed4957364ef819d39791bcf4f` 不在本次候选内。lean 作者仍为
  `b084c51a7ec3fa6737b108ca3583e3d71075874f`，无新作者实现需要复用。
- 对比新旧 CHANGELOG、package.json、完整 invocation-config.ts、cross-extension-rpc.ts、prompts.ts、
  agent-runner.ts，以及 index.ts 的初始化、usage／steer 回调、RPC 注册、shutdown、Agent schema／
  execute／render、workflow 注册及 result／steer 工具；对比 agent-manager.ts 的 resume／后台 resume、
  outcome 和 steer 路径。此为门面兼容性审查，不声称逐文件审计整个上游。
- 四个工具不增删，字段／类型／required／约束不变。Agent 的 resume 参数描述新增“每次续跑获得新的
  max_turns 预算”，由现有 help 自动返回；高级 resume、max_turns、thinking 等仍放在 JSON input。
  invocation-config 的 frontmatter 优先级、后台默认 true、inherit_context=false、isolation 默认 off，
  result 的 wait/verbose 默认 false 均不变；Pi >=1.1.0／typebox * peers 和运行依赖范围不变。
- 行为修复由固定依赖承接：runAgent 的 thinking 回退从未设置改为 ctx.thinkingLevel；显式选项／文件
  仍在父会话级别之前解析。append 模式通过 inheritableParentPrompt 截去父 prompt 的 skills／cwd／
  后续扩展区段，保留前面的 preamble、addendum 和项目上下文；没有匹配 cwd 标记的 prompt 原样返回。
- resumeAgent 与首次 spawn 共用 observeRun，每次 prompt 重新计数，在软上限 steer，grace 后 abort；
  前后台 resume 都传入记录自身 type 和预算，门面 Agent 路径按现有 agent 类型解析，而非被忽略的
  subagent_type。前台 resume 补充活动计数／工具跟踪及新 abort controller；结果可为 steered／aborted，
  外部 stopped 状态保留。现有 execute 原样透传 content、details、usage，render 原样委派。
- 新增的是事件总线接口，不是模型工具：subagents:rpc:steer 使用 id，拒绝空白 message、未知／被其它
  agent 或 workflow 拥有的记录及已结束记录；协议仍为 v2。manager.steer 接受后统一触发 steered，
  viewer／fleet／mention／RPC 继承；工具仍独立 await 并 emit，mention 去掉重复 emit。
- subagents:usage 从每条 assistant 消息的增量发出，含 nested／workflow children，不受 reportUsage
  开关影响；未知 model／thinking／owner 字段省略。原顶层完成事件和 tool-result usage 机制继续保留。
  shutdown 注销新增 RPC，await manager.dispose 后 emit subagents:disposed；监听方最后同步 flush，
  事件总线不 await 异步监听器。facade 的绑定方法／pi.on／events 透传无需改动。
- 内部依赖继续成立：npm dist/index.js 入口、typebox v1／instancePath、启动类型描述正则、
  withUsageReporting 捕获后委派、直接字段优先、五参数 execute、render 委派和 workflow 条件注册。
  保持单一 subagent／显式 op／字符串 JSON input，未增加常驻 prompt 或复制上游实现。
- 中英文 README 仅更新现有上游文档链接以涵盖 Agent 配置、事件及 RPC；行为细节集中于本记录和
  maintenance/agent-review.md。无门面改动，不新增无关上游单元测试，保留全部已有断言。
  check 将实际运行类型／既有回归、源码与 dist 契约一致性、独立生产安装、字符代理捕获和两类依赖审计；
  结果以工具输出为准。真实 provider／模型任务、交互 UI 和 live ledger 集成未作端到端验证。

## 本次 lean-only 审查：作者同步 0.22.1

- sources.json 精确作者 before/after：`b084c51a7ec3fa6737b108ca3583e3d71075874f` →
  `addf9e2e5a6c8f08719a4df48b10290b9214d902`。完整比较两版 index.ts、package.json、双语 README、
  tests/facade.test.mjs、类型声明和 tsconfig.json，并阅读本地完整入口。作者入口、测试、声明及 tsconfig
  均相同；无工具／参数／默认值或行为变化，无需源代码适配或新增回归。
- 作者包装 0.22.4 → 0.22.5、引擎 pin 0.22.0 → 0.22.1、description 修正旧字符代理百分比；双语 README
  更新版本、数字及 Pi 1.3 → 1.4 测量环境。peer/dev 不变。不复制作者包装版本、锁文件、开发依赖或基准。
  本仓双语 README 仅明确高级 input 为 JSON 对象字符串；当前实测字符代理由 check 捕获。
- 作者仍导入 src/index.ts；本仓保留 npm 自带 dist/index.js、源码/dist 契约一致性与真实 dist 回归门禁，
  不回退源码。历史可选 op 推断／对象 input 容错决定保持，不扩大本次接受输入面。typebox v1／instancePath、
  启动类型描述正则、直接字段优先、五参数 execute、withUsageReporting 捕获与 render 委派继续适用。
- 本次库存只有 lean 快照，无引擎 before/after 或 CHANGELOG。固定引擎仍为 0.22.1 /
  `fc089c4b7ab0f1185453b2e53027997c1f637e38`；远端 `a5fc545f8aba7c0266eafb5ff6da63b1a513138c`
  未采用，不声称审查其实现。todo 不在发布选择内，不修改其发布文件。
- check 实际执行选定范围类型／既有测试、契约与 source/dist 一致性、独立生产安装及两类依赖审计；
  审计漏洞按所有者策略仅警告，执行失败仍须记录。ceil(chars/4) 非计费 token；真实模型任务／交互 UI 未验证。

## 本次审查：0.22.1 → 0.23.1

- sources.json 精确发布源码：`fc089c4b7ab0f1185453b2e53027997c1f637e38` →
  `9bb6c822bae9f4fe8d33384b715a5e2e96d5df10`；不采用远端 `50460b5df6934c4237983a504808a04ee0f8a0a0`。
  lean 作者仍为 addf9e2e5a6c8f08719a4df48b10290b9214d902，无本次新作者实现可复用。
- 对比两版 CHANGELOG、package.json、default-agents.ts、custom-agents.ts 发现／字段解析，以及
  index.ts Agent schema／执行入口、workflow 注册、result／steer 执行面；阅读 invocation-config.ts、
  新 agent-record-entry.ts 与上游 saved-record-retrieval 测试作为响应证据。是门面兼容审查，不是逐文件审计。
- 四工具与字段／required／类型保持。Agent 仍必填 prompt/description/subagent_type；name/model/thinking/
  max_turns/run_in_background/resume/isolated/inherit_context 及条件 isolation/schedule 都由 help/input 保留。
  result 的 agent_id/wait/verbose、steer 的 agent_id/message、workflow 参数保持；wait/verbose 默认 false，
  顶层默认后台、inherit_context=false、isolation=off 不变；Pi >=1.1.0／typebox * peers、运行依赖范围相同。
- 默认 Explore 删除 Haiku pin，改继承会话模型，文件 model 仍优先；可能改变成本与延迟。上游还明确 direct mention
  及 model fallback 现在遵循文件 inherit_context=true，携带完整会话，RPC 仍由 caller 决定。双语 README
  在现有配置段说明并链接上游行为说明，不复制上游手册或自行恢复旧默认。
- 新 saved record 统一记录最终结果、sessionFile、handle/alias 和 worktreeLost。result 在 live record 缺失时
  查当前 branch 的最新合法 subagents:record；精确 ID 优先，handle/alias 忽略大小写，tombstone 可先解析 ID。
  返回 textResult，标注 saved record；verbose 不重建旧对话，也无 structuredContent。取消相应待发通知。
- Agent resume 可从已存记录重新打开，保留 ID／handle，按当前类型定义运行；缺失会话文件、不再可用类型或丢失
  有改动的 worktree 拒绝。干净 worktree 重新打开时在主 checkout 继续，不创建新 worktree；上游亦对 mention／
  workflow reopen 统一此行为。现有 live resume 保持自身类型与新 turn 预算。此为上游明确行为变化，不本地重写。
- custom-agents 新 normalizeToolName 兼容大小写、Glob→find、MultiEdit→edit；disallowedTools 兼容 camelCase，
  bare mcp__server[__tool] 单独解析（server 展开通配）。CHANGELOG 同时记录无可用工具时拒绝启动、目录型扩展
  package alias 修复、workflow 通知按唯一 agent 计数、viewer 使用会话工具 renderer 并支持 ctrl+o；均由依赖承接，
  不为这些无门面源码改动的内部行为导入上游测试。上游 Explore guideline 改为仅在该类型可派生时提及它，
  本地原本没有硬编码该推荐，无需加长常驻 prompt。
- 内部契约保留：npm 自带 dist/index.js、typebox v1／instancePath、启动类型描述正则、直接字段优先、
  captured withUsageReporting execute 与五参数／render 委派、workflow 条件注册。既有容错／源码入口不复用。
- 新 upstream-023-regression.test.mjs 通过真实 dist 门面验证已存 ID／handle／alias 最新结果、精确 ID、未知 ID
  与未保存会话 resume 拒绝；无真实 Agent/model 任务，不复制上游实现或无关单元测试，基线断言保留。
- 首次 check 的真实 dist 回归在既有 unknown-ID 测试失败：仅含 cwd 的最小 context 没有 sessionManager，
  0.23 的 saved lookup 直接读取 getBranch。最小适配仅对 result 且缺失 sessionManager 的 context 提供空 branch，
  保持原 not-found 契约；真实 manager/context 原样委派，不吞异常、不修改上游或既有断言。新 saved-result 回归
  同时覆盖真实 branch 的非空结果，防止 fallback 遮蔽记录。其它 adapter 逻辑不变。
- check 实际执行类型／回归、source/dist 契约一致性、独立生产安装、契约及 ceil(chars/4) 字符代理捕获、两种审计；
  dist 缺失或不一致不能回退源码。漏洞按所有者策略仅警告。真实模型／MCP、交互 viewer 与 worktree reopen
  未端到端验证，结果以工具输出为准；三平台 CI 与发布由固定后续流程负责。

## 本次审查：0.24.0 → 0.25.0

- sources.json 精确 Git 发布源码：`f0b5304bbfcf4598007a85773a2eac8539536fdd` →
  `b8efc069f05efe50b58a4b74140116c1c9a9dcc1`。远端 `e22c178c0c4a64e01f7ef9eee4ed8c81d3622593`
  不采用；lean 作者仍为 `e4892d465a15467214ed390ed380bdfc3f179887`，无作者更新。
- 对比新旧 CHANGELOG、package.json、完整 invocation-config.ts、child-context.ts、default-agents.ts、
  prompts.ts、settings.ts，以及 index.ts 的 Agent/schema/render/execute、usage 包装、workflow/schema/
  注册/通知、result/steer、saved-result 格式化、manager registry 与生命周期、Settings 接线。
  阅读新 nested-tools.ts 的作用域与默认值。此为门面兼容审查，不是整个上游逐文件审计。
- 无工具增删或参数、required、类型、约束变化。run 必填 prompt/description/subagent_type；name/model/
  thinking/max_turns/run_in_background/resume/isolated/inherit_context 与条件 isolation/schedule 保持；
  result 为 agent_id/wait/verbose，steer 为 agent_id/message，workflow 为 script/scriptPath/name/args/
  resumeFromRunId/title/description。顶层后台 true、inherit_context=false、isolated=false、isolation=off、
  wait/verbose=false 及文件优先级保持。Pi >=1.1.0/typebox * peers 和 croner/nanoid 运行依赖范围不变。
- default-agents.ts 给内置 general-purpose 增加 allowedSubagents: all；Explore/Plan 不变。上游说明 workflow
  内仍由脚本扇出，自定义 Agent 仍须显式 allowed_subagents；旧 eject 的同名文件不自动获得委派。
  默认 maxSubagentDepth 仍为 2（主会话 0），maxConcurrentNested 仍为 10。prompts.ts 新增仅在 runner
  设置 delegationGuideline 时插入的“不把整个任务转交单个子 Agent”提示。门面不复制 runner 或修改角色。
- settings.ts 从整份项目快照写入改为重读目标 JSON 并仅合并变化键；已有项目文件默认 project，否则 global，
  Settings 中 Tab 切换。删除键以 undefined 表示，避免冻结默认值和覆盖其它会话无关设置。Settings 接线新增
  来源标记、Delete 重置、过滤和范围内数字编辑；数字加载范围保持不变。不是模型参数，不加入常驻 Schema。
- index.ts 的 saved-result 文本在 completedAt 为真时新增 UTC 分钟精度 Finished 行及相对年龄；saved entry
  数据结构、ID/handle/alias 查找、outbox.cancel 与 textResult 返回保持。该行在 content[].text 中，不是
  structuredContent 或新增 details 字段；render 仍直接委派。双语 README 在现有用法与配置段说明这些变化。
- CHANGELOG 另记录 session switch 清理已完成 nested children，以及 schedule lock 对自身 PID 立即回收、
  其它占锁立即失败，触发任务仍运行但状态记账失败发 subagents:scheduled error。由固定依赖承接；这些实现
  未逐行审计，不新增上游内部测试，也不声称进行了交互 UI、真实调度竞争或 provider/MCP 端到端验证。
- 内部适配继续成立：npm 自带 dist/index.js 和 dist/child-context.js、相同 ALS 查询、global v1 多 checker、
  typebox v1/instancePath、启动名单正则、直接字段优先、捕获 usage 包装后 execute、五参数调用与 render
  委派、workflow 条件注册、缺 sessionManager 时 result 空 branch fallback。无需修改 index.ts 或新增回归；
  保留全部既有断言，不复制引擎。仅 subagents 发布，goal 参加联合验收但不升版。
- check 实际捕获字符代理并运行联合类型/功能/global v1/原版 dist result 与 notification ABI、源码/dist
  契约、独立生产安装及两类依赖审计；当前结果以 check 输出为准。字符代理 ceil(chars/4) 非计费 token，
  上游漏洞按所有者策略仅警告。后续精确提交三平台 CI 和独立 Release 验证仍由固定流程执行。

## 本次审查：0.25.0 → 0.26.0

- sources.json 的精确 Git 发布源码：`b8efc069f05efe50b58a4b74140116c1c9a9dcc1` →
  `dbbd769781847f9c0f74ba2a8545ff33c4b26e7c`，目标 npm gitHead 与远端 HEAD 一致。
  lean 作者仍为 `e4892d465a15467214ed390ed380bdfc3f179887`，无新作者源码可复用。
- 对比新旧 CHANGELOG/package.json、完整 invocation-config.ts/child-context.ts、index.ts 的 Agent
  schema/execute/render、usage 包装、workflow schema/注册/execute/render/通知/冲突处理、result/steer
  及 Settings 接线；对比 workflow/tool-description.ts、json-schema.ts，阅读 task.ts 的新计数和通知
  形状、settings.ts 新 exposure 字段/默认/校验及 runtime.ts 的 host 类型。此为门面兼容审查，
  不是整个上游逐文件或安全审计；下述未逐行检查的 worker/host 行为以 CHANGELOG 为依据。
- 四工具无增删，字段/required/类型/约束及五参数 execute 保持。run 的必填 prompt/description/
  subagent_type、高级 name/model/thinking/max_turns/resume/isolated/inherit_context 与条件 isolation/
  schedule 不变；result 为 agent_id/wait/verbose，steer 为 agent_id/message，workflow 为 script/
  scriptPath/name/args/resumeFromRunId/title/description。后台默认 true、inherit_context/isolated=false、
  isolation=off、wait/verbose=false、文件优先级保持。Pi >=1.1.0/typebox * peers 不变；运行依赖新增
  ajv ^8.20.0，croner/nanoid 范围保持，随固定引擎安装，不复制 validator。
- 上游删除按任务规模推荐 workflow 的 guideline，保留明确 opt-in 规则；“用 N 个 Agent”应并行 Agent，
  明确 workflow/编排请求、用户调用的 skill/命令指示或指定已保存 workflow 才使用 workflow。
  门面首条 guideline 以短句明确 workflow request，替换原泛化建议；其它 schema/委派实现不改。
- 新设置 workflowToolExposure 默认 inline；skill 将参考正文换成随包 skill 的绝对路径，inline/deferred
  都读取同一 skill 正文，文件缺失回退 pointer 并警告。npm pi.skills 新声明 ./skills；门面不复制 skill，
  help 返回捕获的完整 description，skill 模式可直接读取路径，无需依赖宿主列出传递依赖的 skills。
  原版 deferred 是 SubagentWorkflow 的 exposure 元数据，需要 tool_search；门面继续只注册 subagent，
  不将单个操作变成独立 deferred 工具，故不延迟 workflow 操作。两种 README 明示此封装差异。
  workflowsEnabled=false 仍不捕获 workflow；session_start 的冲突处理可重捕获 hidden 原工具对象，
  但不会注销门面操作（原有局限不变）。原版 inactive-tool_search 警告也可能透传，不代表门面操作不可用。
- workflow agent({schema}) 从 typebox raw JSON 校验切换为 Ajv draft-07 严格编译，拒绝未知 keyword、
  非 draft-07 $schema、$async、错误引用/正则；先做节点/深度限制，后做不可满足 schema lint。
  format 不校验，schema 错误在启动子 Agent 前结束 run。门面的调用参数校验仍用 typebox v1，
  不与脚本的 StructuredOutput 校验混淆。README 链接上游 workflow 兼容说明，不复刻手册。
- CHANGELOG 记录脚本 strict mode、返回值复制、pipeline 在 null 停止当前项、setTimeout、disallowedTools、
  effort 大小写兼容，以及只读 agentError(label) 和 journal 失败理由。task 通知保留 task-id/tool-use-id/
  status/result/usage，在有失败时加入转义的 <failures>（上限 40000 字符）。这是通知 content 文本，
  不是工具 structuredContent。启动响应仍 content[].text + details.taskId；render 卡片继续委派。
- 上游还修复运行中 tool/token 计数、retry 的 budget.spent 支出及 resume 仅计续跑；task 进度按 index
  原位替换最新项，FleetView 新 phase 及 live card redraw。门面不持有该进度快照或复制 UI/runtime。
- dist/index.js/dist/child-context.js、相同 ALS 查询与 global v1 多 checker、启动类型正则、instancePath、
  直接字段优先、usage 包装捕获、render 委派和 result 空 branch fallback 继续成立。
  新 tests/upstream-026-regression.test.mjs 只覆盖真实 dist 门面三种 exposure 的 help/skill 可读性、
  单工具保持、meta 拒绝的真实文本形状及禁用 workflow，无 Agent/worker/provider 任务；基线断言完整保留。
- 仅 subagents 发布，goal 联合验收但不升版。check 实际重测 ceil(chars/4) 字符代理（非计费 token）、
  类型/功能/global v1/原版 dist result 和 notification ABI、source/dist 契约、独立生产安装及两类审计。
  当前结论以 check 输出为准；真实模型/MCP、交互 UI 和脚本运行端到端未验证。漏洞按所有者策略仅警告。

## 运行时产物与验收

- lean 自身仍为 `index.ts`，仅上游入口切换到现成的 `dist/index.js`；不复制、修改或重新编译上游实现，web/todo 不变。
- `maintenance/manifest.json` 的 `upstreamEntry` 固定分发入口。契约捕获与独立生产安装都要求该文件存在，不按上游 `pi.extensions` 回退到源码。
- 作用域、workflow 与注册表回归统一导入 `dist`，避免测试源码而生产运行 JS，或生成第二份状态注册表。
- `tests/dist-runtime.test.mjs` 在独立真实宿主进程中比较同一 npm 包的源码/dist 工具契约与 session 初始化。它只作产物一致性检查，生产不会加载源码。产物缺失、契约不一致或 dist 回归失败均阻断每日维护和发布。
- Git 的 `src` 仍是源码审查依据；不要求上游 Git 仓库提交 dist，实际分发产物以固定 npm 版本的新鲜生产安装为准。

## 升级步骤

1. `npm view @tintinweb/pi-subagents version` 确认目标稳定版本，对比 manifest 中当前固定版本/revision 与目标源码及 `CHANGELOG.md`。
2. 更新根与工作区 `package.json` 的精确依赖与 peer 下限，`npm install --ignore-scripts` 刷新 lockfile。
3. 核对：工具名是否变化、`subagent_type` 描述格式是否变化、Schema 构建库是否仍为 typebox v1、
   `execute`/`renderCall`/`renderResult` 签名是否变化，以及 npm 包是否仍提供可用的 `dist/index.js`。仅版本变化时不需要改 `index.ts`；不得退回源码绕过编译产物失败。
4. `npm run contracts` 重建快照，`npm test`、`npm run typecheck`、`npm run contracts:check`、
   `node scripts/verify-production-install.mjs`。
5. 更新本文件与 README 的版本号/字符代理数字；同步 `maintenance/manifest.json`。

## 已知限制

- `Agent` 类型列表在扩展启动时解析一次；启动后新增/删除 agent 定义需要重新加载扩展。
- 上游若再次更换 Schema 构建库（如回到 `@sinclair/typebox`），需要同步切换本包校验导入。
- `workflowsEnabled: false` 在启动注册前生效时不捕获 `SubagentWorkflow`，`op: "workflow"` 返回不可用。
  会话启动时的冲突退出仍只尝试从宿主激活集移除原工具名；facade 捕获的对象保持不变，
  不应把这种退出描述为 facade 工具被注销。
- 字符代理值 `ceil(chars / 4)` 只用于横向比较，不代表真实模型计费 token。

## 本次审查：0.23.1 → 0.23.2 与 lean 作者更新

- sources.json 精确发布源码：`9bb6c822bae9f4fe8d33384b715a5e2e96d5df10` →
  `a35acfb3b699e49f579f494473c38c87592f6c8e`。不采用未发布远端
  `8df7fa7d8e8130151a8fbfa991a1d3fa6b443739`。对比两版 CHANGELOG、package.json、
  `src/index.ts` 头部与工具清单（均为 4371 行、四工具名不变）、`src/ui/viewer-keys.ts`。
  这是门面兼容审查，不是全仓逐文件审计。
- 无工具、参数、required、默认值或执行签名变化。peer 仍为 Pi `>=1.1.0` 与 `typebox` `*`；
  运行依赖范围不变。typebox v1／instancePath、启动类型描述正则、直接字段优先、
  captured `withUsageReporting` execute、五参数／render 委派和 workflow 条件注册继续成立。
- 唯一行为修复在对话观察器：`tui.altScreen.top`／`bottom` 与跳到最新分隔标签改为走用户键绑定，
  Home/End 仍为别名，Ctrl+Home/Ctrl+End 也可滚动窗口观察器。由固定 npm 依赖承接，不复制 UI 实现，
  也不把键位写进常驻 Schema。
- lean 作者 `addf9e2e5a6c8f08719a4df48b10290b9214d902` →
  `e4892d465a15467214ed390ed380bdfc3f179887`：完整入口、facade 测试、类型声明与 tsconfig 相同
  （仍导入 `src/index.ts`）。package.json 仅包装版本与引擎 pin 0.22.1→0.23.1，README 更新字符代理。
  不复用作者入口、锁文件、包装版本或测量；本仓继续用 npm `dist/index.js`。先前不复用的 op 推断／对象 input 决定不变。
- 无门面源码变化，不新增回归、不改既有断言。中英文 README 只在现有行为段说明观察器跳转键跟随宿主绑定。
  check 实际执行类型／既有回归、source/dist 契约、独立生产安装、字符代理与两类审计；结果以输出为准。

## 本次审查：0.26.0 → 0.26.1

- sources.json 精确 Git 发布源码：`dbbd769781847f9c0f74ba2a8545ff33c4b26e7c` →
  `14ef1946b439ad2c7e7db618ecdb36f5532052e7`，目标对应 npm gitHead；不采用远端
  `9a1b37dff9c6626a48912d23efabfa13e3c53ddb`。lean 作者仍为
  `e4892d465a15467214ed390ed380bdfc3f179887`，没有新作者源码可复用。仅 subagents 发布，goal 联合验收但不升版。
- 对比两版 CHANGELOG、package.json、完整 invocation-config.ts、child-context.ts、prompts.ts、mention-clone.ts，
  nested-tools.ts 的注册与描述、agent-types.ts 的共享 formatter，以及 index.ts 的 Agent schema/execute/render、
  usage 包装、workflow schema/execute/render/通知与 result/steer；对比 runner 的 reopen、模型/思考级别解析和
  SDK session 构建路径。这是门面兼容性审查，不声称逐文件审计整个引擎。
- 四个上游工具无增删，字段、required、类型、约束不变。frontmatter 优先级、顶层后台默认 true、
  inherit_context/isolated=false、isolation 默认 off、result wait/verbose=false 不变；Pi >=1.1.0、typebox *
  peers 与 Ajv/croner/nanoid 运行依赖范围不变。高级字段继续走 JSON input/help，无需增加常驻 schema。
- reopen 修复：Agent execute 对已保存会话不再解析父模型或 agent 文件 model/thinking；runner 在 resumeSessionFile
  存在时不再使用文件/父会话的回退，交给 createAgentSession 恢复原模型和思考级别。底层 runner 的显式选项仍优先；
  Agent 续跑路径不传这些覆盖。SDK 返回 modelFallbackMessage 时通过 UI warning 提示。当前 prompt/tools 定义仍生效；
  编辑文件的 model/thinking 不改变续跑，双语 README 在现有定义说明段记录此边界。
- mention clone 改用 withoutCwdSection：按规范化 cwd 精确移除最后一个匹配的 cwd section，保留其后的扩展段；
  没匹配则原样返回。append-mode inheritableParentPrompt 只提取 cwdSection helper，行为不变。
- 顶层 Agent 的类型列表 formatter 移到 agent-types.ts，nested Agent 复用它，在允许的 enabled 类型中显示描述和
  内置工具范围；compact 用首句，custom 在 nested 中按 full。名字/深度/所有权和 nested 后台收集要求不变。
  这些是上游子会话工具说明，不复制到顶层 lean prompt，也不新增本地引擎实现。
- npm dist/index.js、dist/child-context.js、完全相同的 child ALS 查询/global v1 聚合、启动名单正则、typebox v1
  instancePath 校验、直接字段优先、捕获 withUsageReporting 后的五参数 execute、render 委派和 workflow 条件捕获继续适用。
  结果仍为 content[].text 与 details（usage 可由包装加入）；workflow 通知为 content 文本与 details，卡片呈现不等于
  structuredContent/body。没有新的结果 ABI。保留现有 workflow 显式请求规则与 exposure 封装边界。
- 无门面源码变化，不添加无关上游测试，保留全部既有断言。check 重新捕获字符代理（ceil(chars/4)，不是计费 token），
  实际执行联合 goal/subagents 类型/功能、global v1/原版 dist result/notification ABI、source/dist 契约、独立生产安装及两类审计。
  当前验证结果以 check 输出为准；真实 provider 模型恢复、mention 模型调用、交互 UI/MCP 不在本次离线验收范围内。
  其它包发布文件和 sync 基线不变，未启动维护 subagent 或其它 Agent。

## 本次审查：0.23.2 → 0.24.0

- sources.json 精确 before/after 为 `a35acfb3b699e49f579f494473c38c87592f6c8e` →
  `f0b5304bbfcf4598007a85773a2eac8539536fdd`；不采用未发布远端
  `5532be42e97cd31b0193a12f762aa91d4b8235b6`。lean 作者仍为
  `e4892d465a15467214ed390ed380bdfc3f179887`，无作者更新快照或新实现可复用。
- 阅读新旧 CHANGELOG、package.json、完整 invocation-config.ts 和 child-context.ts，对比 index.ts 的
  Agent/schema/execute/render、usage 包装、workflow/schema/result/steer、turn_end 通知边界；审查 manager
  的新 nested 计数与 spawn 拒绝分支，以及新增 agent-tree.ts、FleetView 接口与 Running agents 树接线。
  这是门面兼容审查，不声称逐文件审计整个上游。
- 四个上游工具不增删，参数／类型／required／约束不变：run 必填 prompt/description/subagent_type，
  可选 name/model/thinking/max_turns/run_in_background/resume/isolated/inherit_context，按设置加入
  isolation/schedule；result 为 agent_id/wait/verbose，steer 为 agent_id/message；workflow 为
  script/scriptPath/name/args/resumeFromRunId/title/description。顶层后台默认 true、inherit_context=false、
  isolated=false、isolation 默认 off、wait/verbose=false 与 frontmatter 优先级不变。
- 新设置 maxConcurrentNested 默认 10、0 不限；manager 在分配 ID／插入记录前，按当前 running 且具有
  parentAgentId、没有 workflowId 的记录计数，超限 nested spawn 抛错而不排队。顶层／workflow 不计数，
  也不被拒绝；不是每个父 Agent 各有 10 个。设置通过上游加载、快照保存与菜单承接，不是工具参数，
  不加入 facade schema 或 input/help 的参数手册。双语 README 在现有限制段说明这一行为。
- FleetView 与 Running agents 通过 agentTree 显示嵌套树；workflow children 仍在 workflow inspector。
  新 AgentRecord.ownUsage 分开记录自身支出，FleetView 显示自身 token，原结果／通知继续使用 lifetimeUsage
  汇总值。光标改为 ❯，● 表示前台视图；fullscreen 支持悬停／点击打开。showModel 也作用于 fleet 行，
  widget/fleet 思考级别不再带 thinking: 前缀，工具结果／viewer 仍保留带标签形式。UI 由依赖承接。
- 继续使用 npm dist/index.js 与 dist/child-context.js；child ALS 查询完全相同。typebox v1／instancePath、
  启动名单正则、直接字段优先、五参数 execute、捕获 withUsageReporting 后的工具、render 委派、workflow
  条件注册和 result 缺 sessionManager 的空 branch fallback 继续成立。Pi >=1.1.0/typebox * peers、
  croner/nanoid 运行依赖范围不变。无需改 index.ts 或增加常驻提示。
- 无本次门面源码变化，不添加上游内部单元测试，保留全部既有断言。check 负责重新捕获字符代理、联合
  goal/subagents 类型与功能／原版 dist ABI／global v1 child gate、源码/dist 契约、独立生产安装和两类审计。
  当前结果以 check 输出为准；未运行真实 provider／MCP 或交互鼠标／键盘端到端测试。其它包不升版或发布。

## 本次审查：0.26.1 → 0.26.2 与 lean 作者文档更新

- sources.json 精确 Git 发布源码：`14ef1946b439ad2c7e7db618ecdb36f5532052e7` →
  `e9bd10502cd512288642bd8a97c169042a2310b9`，目标与 npm gitHead／远端 HEAD 一致。
  仅 subagents 更新引擎，goal 参加联合验收但不升版；web/todo 稳定运行时不改变，sync 无移植或基线推进。
- 对比两版 CHANGELOG/package.json、完整 invocation-config.ts/child-context.ts、settings.ts 的校验／默认／应用、
  custom-agents.ts 的 frontmatter 解析；阅读新增 cache-retention.ts、subagent-info.ts、workflow-info.ts 和
  cross-extension-rpc.ts。核对 index.ts 的 lifecycle/RPC 接线、Agent/workflow/result/steer schema 与执行／渲染、
  原生通知路径，agent-manager.ts 的运行跟踪／stop settle，以及 workflow task 的结果／通知格式；阅读对应 focused
  上游测试作为真实响应形状证据。这是门面兼容审查，不是全仓逐文件或安全审计。
- 四个模型工具及调用字段不增删，required／类型／约束和调用默认值不变。frontmatter 优先级、顶层后台 true、
  inherit_context/isolated=false、isolation=off、result wait/verbose=false 保持；Pi >=1.1.0/typebox * peers 与
  Ajv/croner/nanoid 范围不变。新 cacheRetention 是设置，cache_retention 是 Agent 文件字段，不是工具参数：
  默认 inherit，可选 none/short/long；文件值覆盖设置，请求自己指定的 retention 仍优先，父会话不受影响。
  runner 在 bindExtensions 前包装子会话 streamFunction；门面不复制此实现，不扩大常驻 Schema 或 help 参数手册。
- created/started/completed/failed/steered/compacted 现在覆盖 nested 与 workflow Agent，以 parentAgentId/workflowId
  标记归属；共享白名单 payload 增加 structuredJson/sessionFile，并区分含后代的 usage 与自身 ownUsage。
  RPC 仍为 v2，ping 新增 features；get/list 返回快照及 notificationPending/settling，新增 workflow_get/list。
  workflow_started/settled 携带摘要，settled/get 的 result 是未截断的拷贝；这与模型通知 content 文本中仍截断到
  4000 字符的 result 不是同一层，也不是工具 structuredContent/body。事件总线变化不改 goal 的通知 XML 消费方式。
- rpc:stop 现在等待目标及所有后代的 run 收尾，默认 5000ms，settleTimeoutMs 可设并夹到 0..60000；
  成功回复 data.settled。超时后可重停，get/list 用 settling 表示尚未收尾。此 RPC 等待语义不改变 steer_subagent
  工具或 goal guard 的工具调用面。
- npm dist/index.js/dist/child-context.js、相同 child ALS 查询/global v1 多 checker、启动名单正则、typebox v1
  instancePath、直接字段优先、捕获 withUsageReporting 后五参数 execute、render 委派、workflow 条件捕获及
  result 缺 sessionManager 空 branch fallback 继续成立。Agent 结果 content 头、启动 details 与 Agent/workflow
  通知 XML 保持 goal 所需 ABI；联合验收覆盖真实 dist result/notification，而不把 bus 新 payload 当作工具结果。
- lean 作者 `e4892d465a15467214ed390ed380bdfc3f179887` → `97e0c181a4cbe7b80967de607fdbe03e9e9345eb`：
  完整 205 行 index.ts 相同，仍导入 src/index.ts；仅 package description、双语文档重写和 chart 资产变化。
  不复制作者源码入口、0.23.1 旧 pin、锁文件或测量，历史 op 推断／对象 input 容错仍不引入。本地 dist 入口、
  显式 op、child-context 注册与 result fallback 均不变。
- 无门面源码变化，不新增无关上游测试或修改既有断言。中英文 README 只更新当前缓存与集成行为说明。
  check 重新捕获 ceil(chars/4) 字符代理（非计费 token），实际执行联合类型/功能/global v1/原版 dist ABI、
  source/dist 契约、独立生产安装及两类审计；结果以输出为准，漏洞按所有者策略仅警告。真实 provider 缓存、
  交互 UI、外部 RPC/workflow 服务不在离线验收内；后续三平台 CI 与 Release 由固定流程独立执行。

## 本次 lean-only 审查：等待结果的提示

- `sources.json` 的作者提交 `97e0c181a4cbe7b80967de607fdbe03e9e9345eb` → `30c53d8a63add7c9c6bbfd00a2d0689448a377bf`。完整比较两版 `index.ts`、`package.json` 与双语 README。作者引擎 pin 从 0.23.1 移至 0.26.2，本仓已固定该版本（npm gitHead `e9bd10502cd512288642bd8a97c169042a2310b9`）。本次未提供新引擎版本对或新 CHANGELOG。
- 作者仅修改 `run_in_background` 描述以及两条提示，分别压缩 result/steer 字段说明、推荐有依赖时用 `result` 的 JSON `wait`。工具、参数类型、必填字段、默认值及执行逻辑无变化。适配现有可选布尔字段的描述，说明 `false` 请求在调用内获得结果，Agent 配置可要求后台运行。保留高级 JSON、直接字段优先、`help`、显式 workflow 请求及等待通知的现有提示，并补充默认不等待与阻塞时的 `wait` 用法。双语 README 同步当前用法。首轮检查报告门面元数据 1260 字符，超过 1200 字符预算。压缩工具描述和提示措辞，保留原有规则与预算断言。
- 继续使用 npm `dist/index.js` 和 `dist/child-context.js`。显式 op、typebox v1 校验、启动名单正则、五参数执行、原生结果/渲染/通知、global v1 及空 branch fallback 沿用本地实现。作者的 `src` 入口、旧有入参推断与测量均不复用。现有真实运行时集成测试追加一条提示回归，核对门面描述、可选字段与从 help 文本解析出的真实 `wait` schema。联合验收仍覆盖 goal 与 subagents，发布选择由固定脚本管理。

## 本次 lean-only 审查：作者同步 0.26.3

- `sources.json` 作者 `30c53d8a63add7c9c6bbfd00a2d0689448a377bf` → `5c1c98022479dae54d74c692c171d3dcfe02fc8c`。两版 205 行 `index.ts` 一致；没有工具、参数、默认值、提示、执行或渲染变动。`package.json` 的作者包装从 0.26.3 到 0.26.4、引擎 pin 从 0.26.2 到 0.26.3；本仓已有 0.26.3，不复制作者版本、锁文件或测量。
- 不复用已有的 `src/index.ts`、可选 op 推断、对象 `input` 或作者显示装饰器；保留已发布 dist 两个入口、显式 op、启动类型列表、真实校验、执行／原生渲染委派、空 branch fallback 与 global v1 child-context。不修改门面或移植测试，继续联合验证 Goal 与 Subagents。
- 未提供引擎 before/after 或新 CHANGELOG；稳定版 gitHead 仍为 `1d35501a1c8ec0c8a3cd38886f7edbfadd3f1388`，不采用或声称审查远端 `3ebbb5ff04600191ed0ce5438a8a2836aca7b36f`。
