# MAINTENANCE — pi-web-access-lean

导读：前文说明 `pi-web-access` 的基线来源、锁定版本与内部接口契约，中段保留历次上游与 lean 作者增量审计记录，文末列出升级步骤与已知限制。

本文件记录本包与原 lean 基线的差异、锁定的上游版本、依赖的上游内部细节、升级步骤与已知限制。

历史审查中的“未运行”“待 CI”或人工审批要求只记录当时阶段，不代表当前 CI/发布结果或现行审批要求。当前自动合并与 OIDC 发布规则见[维护者文档](https://github.com/gfgghgftgffg/amox_pi_extensions_lean/blob/main/docs/maintenance.md)。

## 来源与基线

- 上游引擎：`pi-web-access`（npm），作者 Nico Bailon，仓库
  <https://github.com/nicobailon/pi-web-access>，MIT。
- 本包代码基线：kunkun9527 的 lean 仓库 <https://github.com/kunkun9527/pi-web-access-lean>，
  基线 commit `db083e9119fe5cf080d2ee8d61ef58349042239b`（tracked 文件整体复制，未复制上游代码）。
- 机器可读记录：仓库根 `maintenance/manifest.json`（`id: pi-web-access-lean`）。

## 锁定的上游版本

- `pi-web-access@0.49.0`（精确固定；`dependencies`；此前为 0.48.0）。
- Pi 宿主 peer：`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui`
  均为 `>=1.1.0`，`typebox` 为 `*`（由宿主提供，`node_modules` 不安装）。
- 开发/测试依赖：Pi 1.1.0、typebox 1.3.36、jiti 2.7.0、TypeScript 7.0.2。

## 相对基线的精确改动（最小适配）

| 位置 | 改动 |
| --- | --- |
| `index.ts` | 仅在 facade `execute` 调用上游工具前增加 `prepareArguments` 透传（4 行）。上游 0.36+ 用它在校验前把字符串形式的 `provider`/`queries`/`domainFilter` 归一化为数组；facade 直接调 `tool.execute`，必须补上这一步。其余代码与基线一致。 |
| `package.json` | 改名 `@gfgghgftgffg/pi-web-access-lean`、版本 `0.1.0`、仓库 `directory`、contributors 归属上游作者、依赖升级到 0.39.0、peer 下限改 1.1.0、devDeps 对齐；新增 `MAINTENANCE.md` 到 `files`。 |
| `tests/facade.test.mjs` | 原有 12 个测试与断言全部保留；顶部增加 `PI_CODING_AGENT_DIR`/session 目录隔离；新增 4 个测试：3 个真实上游测试（help 当前 provider/参数面、无网络 execute 路径、真实 0.39 `prepareArguments` 对字符串数组 `provider`/`queries`/`domainFilter` 的归一化与非法 JSON 抛错）和 1 个仿上游 hook 的透传测试（验证 facade 调用了注册工具的 `prepareArguments` 并把其返回值交给 `execute`）。 |
| `README*.md` | 重写为单仓说明、重新测量的字符代理数据与新版本号。 |
| `LICENSE` | 原样保留（MIT，Copyright kunkun9527）。 |
| `package-lock.json` | 删除；版本由单仓根 `package-lock.json` 统一锁定。 |
| `tsconfig.json`、`tests/types/*.d.ts` | 未改动。 |

## 依赖的上游内部细节

- `pi-web-access/index.ts` 默认导出为扩展函数；`pi-web-access/pdf-extract.ts` 导出
  `extractPDFToMarkdown(buffer, url, { signal })` 与 `loadPDFConfig()`（读取 `enabled`、`maxSizeMB`）。
- 工具名固定读取 `web_search`、`source_check`、`fetch_content`、`get_search_content`，执行签名
  `execute(callId, params, signal, onUpdate, ctx)`。
- 懒惰工具激活：上游注册 `web_enable` 并调用 `setActiveTools`；facade 丢弃该加载器并拦截
  `setActiveTools`，保证工具列表整场会话不变。
- 0.36+ 的 `web_search.prepareArguments` 归一化（本包已透传）。
- 上游配置里 `toolNames` 可以改名（0.35 起即有）。facade 按默认名路由，改名后的配置不受支持（见限制）。

## 本次审查：0.39.0 → 0.40.0

- 精确 before/after 来自 `sources.json`：`8e812826269624406458531f9231b679547f5a3a` →
  `9861ad72a11c9af419b39f9b00860708407f7025`（目标与远端 HEAD 相同）。原 lean 作者仍为
  `db083e9119fe5cf080d2ee8d61ef58349042239b`，无新作者差异可复用；本地入口完整阅读后未改。
- 对比新旧 CHANGELOG、package.json、index.ts 的注册／执行面、fetch-params.ts、web-tool-contract.ts、
  web-tool-core.ts 的 fetch／structuredContent／分页切片、extract.ts 的策略入口、ssrf-protection.ts
  配置和重定向循环、video-extract.ts 上传路径、content-find.ts 摘录格式。
- 四个工具名与五参数 execute 不变；无工具增删。新增 fetch 可选 `redirects`，唯一合法值为
  `same-origin`；未传时默认策略未启用，也可在配置 `fetchContent.redirects` 启用。
  其余已审查字段／required 和 readable 默认不变；provider 与依赖／peer 范围未变化。
- 策略比较原始 URL 的 origin（协议、主机名、有效端口），跨源跳转在联系目标前拒绝。
  拒绝正文为空，不做 fallback；不能观察跳转的路径不可用（托管／Jina／GitHub／YouTube 等）。
  冷门参数自动进入 help，JSON input 已完整透传，不加入常驻 Schema，不复制策略实现。
- answer 模式不再拒绝只带 thumbnail 的文字 transcript，但仍拒绝 image mimeType／frames。
  视频上传将返回的上传 URL 通过 rewriteUploadUrlOrigin 路由到配置网关。
  分页初始切片改用 pageEnd；findText 摘录中的单独 surrogate 用 U+FFFD 替代。
  修复由固定上游依赖承接，未新增与门面无关的网关／视频测试。
- `structuredContent.urls[].content` 是完整正文／回答数据；`content` 是含存储提示等信息的工具输出块，
  不能把整个工具文本当页面正文。返回对象仍原样透传。
- 保留 prepareArguments hook、默认名路由、web_enable 丢弃和 setActiveTools 拦截；本地 PDF
  仍是独立直读分支，不把远端重定向策略宣称为本地文件策略。既有 PDF／hook 测试保留。
- 新增 tests/upstream-040-regression.test.mjs，仅覆盖本次新参数在真实门面的 help／JSON／执行路径：
  DNS 和 fetch 在导入前 mock，使用绝对 https URL，同源成功、跨源拒绝、非法值无网络请求，
  分别断言工具文本、structuredContent 正文与错误标记，保持 op/input Schema 和单工具身份。
- `check` 负责当前候选的实际契约／字符代理捕获、类型与回归、生产安装及审计；不预先声称通过。
  字符代理为 ceil(chars / 4)，不是计费 token。真实视频服务与网关端到端未验证；三平台 CI 与人工审查仍须完成。

## 本次审查：0.40.0 → 0.41.0 与 lean 作者更新

- 精确引擎 before/after：`9861ad72a11c9af419b39f9b00860708407f7025` →
  `d47dc040552505e3b135d0136a0b15eaf4bdba52`（npm stable 与远端相同）。对比两版
  CHANGELOG、package.json、fetch-params.ts、index.ts 的 source/fetch/get 注册执行面，
  extract.ts 的远端预检及 HTTP header 路径、ssrf-protection.ts 配置与 redirect 循环、完整 searxng.ts；
  阅读 web-tool-contract.ts 与 web-tool-core.ts 的返回对象。不是全仓安全审计。
- 无新增／删除工具、调用参数或调用默认值；fetch 参数归一化不变。新增的是配置
  `fetchContent.userAgent`，不是工具参数，不加入常驻 Schema 或宣称 help 会列出它。
  未设／null 保留 `OpenAI File Downloader, XaiImageApiFetch/1.0`，字符串 trim 后用于 HTTP header；
  空白、非字符串、非 ASCII 或 CR/LF 被拒绝（实际校验也允许 tab）。远端预检在所有 provider
  routing 前验证配置，因此非法配置返回空正文、isError，不尝试其它 provider。
- SearXNG 对显式 loopback endpoint 启用既有 allowLoopback；localhost、127/8、::1 由
  utils.isLoopbackHostname 判断。跨 origin redirect 移除该豁免，普通页面 fetch 仍拒绝本地服务。
  不需要 ssrf.allowRanges 全局放行。依赖／peer 范围不变。
- 内部契约继续成立：五参数 execute、prepareArguments、四默认路由、loader 丢弃、setActiveTools
  拦截与本地 PDF 独立分支保留。配置变更不要求修改本地 index.ts。
- 逐项审查作者入口 `db083e9119fe5cf080d2ee8d61ef58349042239b` →
  `ae54d0db6a3332744b0c20df7f15a25210b1b434`：prepareArguments 透传已在本仓实现；
  新 retrieval/404 文本重写未复用，因为 withFacadeHints 对所有 content 文本做正则替换，
  也会改写页面里合法的 `get_search_content({ responseId: "x", urlIndex: 0 })` 示例。
  保留现有原样返回，续取仍可手动用 op=get + input JSON（已知限制见 README）。
  作者新增的 hint rewrite 测试未引入；其 prepareArguments 回归已有本地等效覆盖。
- 作者 package.json 升至 0.40.1／引擎 0.40.0、README 改名 README_zh-CN.md 并更新测量，
  不复用其版本、打包列表、锁文件或 Pi 1.2 测量；本仓使用固定脚本和自己的中英文文档。
- 新增 tests/upstream-041-regression.test.mjs，仅测真实门面的 UA 配置／错误、默认值、
  页面字面内容保留、SearXNG 搜索及本地服务拒绝。导入前 mock DNS/fetch，使用绝对 URL，
  分别断言 rendered content、structuredContent、error 与请求集合，不增加引擎内部单元测试。
- check 实际生成当前字符代理／契约并执行验证，结果以其输出为准。字符代理为 ceil(chars/4)，
  非计费 token；真实网站与 SearXNG 服务未联网实测。历史审查章节的版本／未运行说明仅指当时阶段。

## 本次 lean-only 审查：基准环境文档更新

- 精确作者 before/after：`ae54d0db6a3332744b0c20df7f15a25210b1b434` →
  `c2beefc20ff6ed52a376d5ddaf9a91bcf3a7a09a`。完整对比 index.ts、package.json 和中英文 README；
  入口及包元数据一致，README 仅将测量环境 Pi 1.2.0 改为 1.3.0，数值未变。
- 无工具、参数、默认值或行为变化；prepareArguments、默认名路由、loader 拦截和 PDF 分支记录继续适用。
  两版都已有文本重写实现，先前不复用该实现的决定保留；本次没有新增该功能。
- 引擎仍为 0.41.0 / `d47dc040552505e3b135d0136a0b15eaf4bdba52`；远端
  `b3f676d8448ede197d8cd22589beeb9e44f1cf44` 未采用。本次库存仅有 lean 源码，不声称重审远端引擎。
- 不复制作者基准或改变宿主要求；本仓字符代理由 check 重新捕获，不宣称已验证 Pi 1.3。
  无门面变化，不新增测试；check 实际执行既有回归、契约、类型、生产安装与审计，结果以输出为准。

## 本次审查：0.41.0 → 0.42.0 与 lean 作者更新

- 精确发布源码：`d47dc040552505e3b135d0136a0b15eaf4bdba52` →
  `18e36f9e0fc2de3c9895a7fda8d39a62ce60f49e`（npm stable 与远端一致）。阅读新旧入口注册／执行面、
  CHANGELOG、package.json、gemini-search.ts provider 表与策略、page-query.ts、summary-review.ts
  的模型调用、summary-model-scope.ts、credential-source.ts、gemini-adc.ts 与返回契约／fetch core。
  审查范围为门面相关边界，并非全仓安全审计。
- 无工具增删、无调用字段增删；provider 枚举新增 deepseek，search/check help 从真实 schema 自动披露，
  input JSON 原样传入并保留 search.prepareArguments；不扩大常驻 op/input Schema。numResults 默认 5、
  fetch 默认 readable、workflow 默认 none 不变。依赖／peer 范围不变。
- DeepSeek 显式选择或配置 searchRouting，auto/all 不包含它；deepseekApiKey／DEEPSEEK_API_KEY 提供凭据。
  域名转 site:/-site:，recency 转 after:，包含过滤表达式的查询最多 128 Unicode 字符，超长在发请求前失败。
  POST https://api.deepseek.com/v1/tools/search 返回 results，summary 优先作为 snippet。
- 新配置 toolExposure 默认 direct，可选 deferred，后者强制 dynamic 且不兼容 toolActivation=eager。
  captured 工具新增 exposure，但本地新建的 web_access 不继承它；既有 loader 丢弃和 setActiveTools 拦截
  继续有效，保持门面直接可用。这是配置边界，不是新工具参数；中英文 README 明示。
- 页面回答与摘要优先 registry.streamSimple(...).result()，其次 registry.complete，最后 compat.complete；
  支持 virtual model，仍做 auth／scope 检查、透传 sessionId 与 cacheRetention=none。无本地模型调用实现复制。
- Windows !command 凭据优先 Git Bash 安装路径或 PATH bash.exe，排除旧 WSL launcher；缺失时 exec 默认 shell。
  增加 Windows 环境变量白名单，仍共享 5 秒预算／abort／输出限制。GCE ADC 无显式或默认文件时可用 metadata token，
  由 GCE_METADATA_HOST 或 Google BIOS 检测，METADATA_SERVER_DETECTION=none 禁用；metadata 请求禁止 redirect。
- 五参数 execute、四默认路由、PDF 独立分支继续成立；rendered content、structuredContent、存储正文分层保持。
  answer 的 structuredContent.urls[].content 是回答，get 取回的是原始页面；返回对象不做文本正则替换。
- 逐项作者复用审查 `c2beefc20ff6ed52a376d5ddaf9a91bcf3a7a09a` →
  `09262708ad57726d1a4b3c22b084fb84ea22281b`：完整入口一致，原有 hint rewrite 仍不复用；
  package.json 仅包装版本／description 测量／引擎 pin 更新，保留本仓脚本管理元数据和 peer/dev 基线。
  中英文 README 仅版本及测量更新，不复制其 Pi 1.3 数值。作者测试将 help 标题改 0.42 并补 deepseek 断言，
  本仓以新 focused 回归覆盖，不修改既有基线测试。
- 新增 upstream-042-regression.test.mjs：导入前 DNS/fetch mocks、绝对 URL、虚构凭据；覆盖 help、JSON
  stringified provider/domainFilter、实际请求、超长错误、deferred 下单一直接门面与无 active-list 变动、
  answer 对 host streamSimple 的透传及响应分层。无 ADC／Windows shell 内部测试或真实模型任务。
- check 捕获当前字符代理及契约并实际执行类型／测试／生产安装／审计；结果以输出为准。
  ceil(chars/4) 不是计费 token。真实 DeepSeek、GCE、Windows Git Bash 和虚拟模型服务端端到端未实测。

## 本次审查：0.42.0 → 0.43.0 与 lean 作者更新

- 发布源码以 sources.json 为准：`18e36f9e0fc2de3c9895a7fda8d39a62ce60f49e` →
  `7fcb1531fbc4b86cef12e8851f66b42e6385e0ce`；远端 `d0e323ac935e8753d11e1853b81c057e39dee4dc`
  未采用。对比 CHANGELOG、package.json、入口 search/check/fetch/get schema 与执行面、gemini-search.ts
  的 provider 表及数组路由、deepseek.ts、xai-search.ts 和 extract.ts 的路由／短正文分支；阅读新增
  linkup.ts 及 web-tool-contract.ts、web-tool-core.ts 的响应／内容存储路径。范围为门面兼容审查。
- 无工具增删、无调用字段增删；provider 枚举新增 linkup，help 自动披露，JSON input 完整透传。
  numResults 默认 5、workflow 默认 none、fetch 默认 readable 不变；运行时依赖和 peer 范围不变。
  Linkup 配置 linkupApiKey／LINKUP_API_KEY；linkupDepth 为 flash/fast/standard/deep，默认 fast。
  POST https://api.linkup.so/v1/search 支持过滤与 inlineContent；auto/all 不包含该付费 Provider。
- DeepSeek includeContent 发送 need_content=true，使用搜索返回的原始正文，不做 Fetch 的 Markdown
  去转义，也不重复抓取已覆盖 URL。DeepSeek Fetch POST /v1/tools/fetch 返回 title/content，需显式加入
  fetchRouting.providers 并允许远端托管；默认顺序没有它。仍做 SSRF／域名预检，同源重定向策略只允许 HTTP。
- 配置默认 provider 数组全失败且每项错误均符合 fallbackOn 时，继续 searchRouting 的未尝试 Provider；
  单次显式数组不回退。providerFromConfig 从 core／curator 透传；不是新增工具字段。
- xaiResponsesUrl 为绝对 HTTP(S) 配置，自定义端点绕过 Pi 登录凭据，仅用 xaiApiKey／XAI_API_KEY。
  xaiSearchTimeoutMs 为正整数，默认 60,000、封顶 600,000。均为配置，不加入 help 的工具 schema。
- 短静态 HTML 在 Readability 已提取非空内容、原始可见文本不足 500 且没有可执行脚本时不再报 incomplete；
  JSON-LD 等数据脚本不算可执行脚本。仍不完整时错误包含字符数；不把此修复宣称为任意空页面均成功。
- 五参数 execute、prepareArguments 归一化、默认名路由、web_enable 丢弃、setActiveTools 拦截及 PDF
  独立分支继续适用。search structuredContent 只含结果／snippet 与 fetchId；全文由 get 取回，get 的
  rendered text 含标题；fetch structuredContent.urls[].content 是正文，不能等同于完整工具文本。
- 作者完整入口 `09262708ad57726d1a4b3c22b084fb84ea22281b` →
  `e5e9954a3ec000132d794b2ad88314c71e51a82e` 新增 prepareFacadeArguments：推断缺省 op、序列化
  对象 input、合并顶层字段、拒绝冲突，以及提取纯路径判断；作者测试覆盖这些分支。作为可选容错扩展
  本次不复用：当前显式 op／字符串 input 已兼容 0.43，不扩大最小依赖更新的接受输入面。
  既有 broad hint rewrite 继续不复用，保留字面正文。作者包装版本 0.42.0 → 0.42.2，引擎仍为 0.42；
  不复制其包装版本、Pi 基准、锁文件或 README 的容错功能宣称；本地 index.ts 保持不变。
- 新增 upstream-043-regression.test.mjs，仅测真实门面的 Linkup help／JSON、DeepSeek inlineContent/get、
  配置数组与显式数组回退边界、短 HTML／托管 Fetch。导入前 DNS/fetch mocks、绝对 URL、虚构 key；
  分别断言 rendered text、structuredContent 与 stored body，已有断言全部保留。
- check 实际重测字符代理 ceil(chars/4)、契约、类型／测试、生产安装及审计，结果以输出为准；不是计费 token。
  没有真实 Linkup／DeepSeek／xAI 网关请求；跨平台与发布仍由固定后续流程验证。

## 本次审查：0.43.0 → 0.44.0

- 精确发布源码以 sources.json 为准：`7fcb1531fbc4b86cef12e8851f66b42e6385e0ce` →
  `d0e323ac935e8753d11e1853b81c057e39dee4dc`，目标与远端 HEAD 相同。先读三个包的维护记录，
  对比两版 CHANGELOG、package.json、index.ts 的初始化／search/check/fetch/get 注册执行面、
  utils.ts 网关与重定向实现、DeepSeek search/fetch、SerpApi、Jina search；核对 tool-activation.ts、
  web-tool-contract.ts、web-tool-core.ts 的配置／返回分层以及 PDF 配置接口。阅读新增上游网关测试
  作为行为证据，不复制其测试。范围为门面兼容边界，不是全仓安全审计。
- 四个业务工具、provider 选项、调用字段／required／默认值未增删；numResults=5、workflow=none、
  fetch=readable 保持。运行时依赖与 peer 范围不变。新配置不是工具参数，不加入常驻 op/input schema，
  也不宣称工具 help 会列出配置项。index.ts 无需修改。
- 新 resolveProviderApiUrl 通过 `<stem>BaseUrl` 或对应环境变量覆盖官方 origin，保留网关前缀并追加
  官方 endpoint pathname/search；环境变量优先。deepseek／ollama 仅读取 PI_DEEPSEEK_BASE_URL／
  PI_OLLAMA_BASE_URL，不使用其它客户端常设的普通名称。Jina 为 jinaSearchBaseUrl／JINA_SEARCH_BASE_URL，
  Mistral 为 mistralSearchBaseUrl／MISTRAL_SEARCH_BASE_URL。默认官方端点保持。
  共享校验要求 HTTPS（loopback 可 HTTP），禁止内嵌凭据、查询串、fragment，去掉尾部斜杠。
- 代表路径已逐项对比：DeepSeek search 与 hosted fetch 共用 deepseekBaseUrl；SerpApi /search.json
  使用 query api_key；Jina 追加编码查询，并在无其它过滤表达式时拒绝单独 .／..，避免路径逃逸。
  上游 CHANGELOG／gateway coverage 表还列出其它迁移 Provider；本次不宣称逐一端到端验证所有 Provider。
- fetchWithCredentialRedirects 已有 5 次上限与跨 origin header 去凭据逻辑；0.44 新增 query 凭据列表，
  SerpApi 传入 api_key，跨 origin 删除目标 URL 中全部同名项；上限错误也先去掉原 URL 中的凭据。
  301/302 POST 与 303 非 GET/HEAD 改 GET 并移除 body/content headers，307 保留 method/body。
  该 API 传输策略不等同于页面 fetch 的 redirects=same-origin；不夸大为所有重定向均被拒绝。
- toolActivation 新增 none，默认仍 auto；none 必须搭配 toolExposure=deferred，跳过 loader 注册，
  原生上游依赖 codemode/tool_search 访问。门面仍新建单一直接 web_access，不继承 exposure；
  loader 丢弃／setActiveTools 拦截保持，无需改变原 lean 精简规则。README 中英文明确这个配置边界。
- 默认工具名路由、五参数 execute、prepareArguments 字符串数组归一化与 PDF 独立分支继续适用。
  返回对象仍原样委派：search structuredContent 是 results/snippets，fetch 的 urls[].content 才是正文，
  rendered content 可能含标题、存储与续取提示；不以整个工具文本充当存储正文。
- 三个 lean 作者 HEAD 均未变化（web e5e9954a3ec000132d794b2ad88314c71e51a82e；todo
  f1e3fc7bcde2644a89803fa6a3a256fb7422d89f；subagents b084c51a7ec3fa6737b108ca3583e3d71075874f），
  无新增作者实现可复用，历史复用决定保持。todo/i18n 2.13.9、subagents 0.22.0 无发布升级，
  本次未提供其引擎快照，不声称审查未发布远端代码。
- 仅新增 tests/upstream-044-regression.test.mjs：真实门面 none/deferred 直接可用及非法组合、help、
  DeepSeek 网关前缀／环境优先／307 header 去凭据、SerpApi query 去凭据、Jina dot 拒绝。
  DNS/fetch 在导入前 mock、绝对 HTTPS URL、虚构 key、拒绝意外目标；分别断言 rendered 与 structured。
  不改基线断言，不添加无关上游内部测试。
- check 捕获字符代理 ceil(chars/4)、更新测量文档并实际执行类型／回归／契约、独立生产安装与两种审计；
  结果以工具输出为准，字符代理不是计费 token。无真实 Provider／网关请求；跨平台与发布由固定后续流程验证。

## 本次 lean-only 审查：作者同步 0.44.0

- 精确作者 before/after 来自 sources.json：`e5e9954a3ec000132d794b2ad88314c71e51a82e` →
  `6842095b34a3650163bfbbfd9da225ac3ac33e3d`。完整比较两版 index.ts、package.json、中英文 README
  和 tests/facade.test.mjs，并阅读本地入口与用法。两版入口逐行一致，无新增／删除工具、参数、默认值或执行行为。
- 作者 package.json 仅包装版本 0.42.2 → 0.44.0、引擎 pin 0.42.0 → 0.44.0；本仓已固定 0.44.0。
  peer/dev 未变，仍是作者旧 Pi 基线，不复制其版本、锁文件或开发依赖。README 更新引擎／包装版本、
  字符代理与测量环境 Pi 1.3 → 1.4；本仓使用 check 的实测代理，不采用其基准。作者 package description
  仍保留旧百分比，不能当作当前实测证据。
- 作者 facade 测试只将 help 标题 0.42 改 0.44 并增加 linkup 断言；本仓已有 0.43 Linkup focused
  回归及 0.44 网关回归，不复制重复测试或改动既有断言。
- 历史复用决定保持：不引入已有的 op 推断／对象 input／顶层字段合并，也不引入对 rendered content
  的全局 hint 正则改写。返回对象直接透传，structuredContent 正文和 rendered 工具提示继续区分。
  中英文 README 明确当前显式 op／字符串 input 用法；单一工具、prepareArguments 委派、loader 丢弃、
  setActiveTools 拦截和 PDF 独立分支均保留，本地 index.ts 不变。
- 本次库存仅有两个 lean 仓库快照，没有引擎 before/after 或 CHANGELOG。稳定引擎仍为 0.44.0 /
  `d0e323ac935e8753d11e1853b81c057e39dee4dc`；远端 `441fdf5e14d18b0a2ebd535bd3cf077d8ce5e92d`
  未采用，不声称重审该远端实现。内部引擎契约由固定版本及既有真实集成验证。
- 无本次门面行为变化，不新增测试。check 重新捕获契约／字符代理并实际执行类型、所有既有回归、
  三包独立生产安装与两种审计；结果以输出为准。ceil(chars/4) 非计费 token；真实服务和 Pi 1.4 未实测。

## 本次审查：0.44.0 → 0.45.0

- sources.json 精确发布源码：`d0e323ac935e8753d11e1853b81c057e39dee4dc` →
  `35e57ef30f4b8ac771f4062a381493993af41ebe`；远端 `d95fb1eb4350b90bd4285cbc84958085d136aa43`
  未采用。先阅读三个包维护记录；三个 lean 作者 HEAD 均未变化，无新作者源码可复用。
  todo/i18n 2.15.0、subagents 0.22.0 不变，库存无其新引擎快照，不声称审查未发布源码。
- 比较新旧 CHANGELOG、package.json、index.ts 的业务工具 schema／执行注册、fetch-params.ts、
  tool-arguments.ts、web-tool-contract.ts、web-tool-core.ts 的配置／响应层与 source-check.ts 段落算法；
  阅读新 ninerouter.ts、field-extract.ts、docs/field-extract.md、upgrade-notice.ts、DuckDuckGo 限流，
  核对 gemini-search.ts provider parser／模型校验／路由与 summary-model-scope.ts 选择器、摘要／改写入口。
  范围是门面兼容边界，并非每个 Provider 的完整实现或全仓安全审计。
- 无业务工具增删。search 新增可选 model；fetch 新增 opt-in extract 模式与 fields。常驻 op/input 不扩张，
  低频参数从真实 schema 的 help 与 JSON 委派披露。numResults=5、workflow=none、fetch 默认 readable
  和原 allowedModes=[readable,raw,answer] 不变。运行时依赖／peer 范围相同。
- provider schema 从枚举／数组联合变为 string，建议名称或逗号列表；未知名称严格报错。真实 parser 仍接受
  数组及字符串化数组，配置列表不变。0.45 hook 仅归一化 queries/domainFilter，故本地 search 先调用上游
  parseStringifiedArrays(parsed,[provider])，再委派原 hook，保留已有 hook 契约及全部基线断言。
  help 增加上游 getAllowedSearchProviders() 名单，保留 Provider 发现能力，尊重配置 allowlist；不硬编码名单。
  两个内部模块按需 import，沿用本仓入口／PDF 类型 stub 边界；不复制上游实现。
- model 只支持显式单个 openai/xai/mistral/gemini（API）；不能搭配 summary-review，错误不换模型。
  新 ninerouter 显式选择或配置路由，auto/all 不含；需要 BaseUrl，POST base/search，后端默认 serper，key 可选。
- extract 配置实际为 fetch.allowedModes（CHANGELOG 一处写 fetchContent.allowedModes，以源码为准），
  不能设为 defaultMode，fields 为 1–16 个命名类型／说明，先校验后抓取，拒绝 auth。页面发送 Cloudflare
  Clairic，使用 Pi getProviderAuth；默认不启用。0.80 阈值、类型校验、文本来源行／notFound 判定由上游承接。
  rendered content 是字段与存储提示；structuredContent.urls[].extraction 是类型化结果／错误；urls[].content
  与 get 返回原页面。提取失败不等同抓取失败，成功抓取仍可能 isError 非 true。测试按真实形状分别断言。
  本地 PDF 是独立直读分支，新增明确拒绝 mode=extract，避免静默忽略 fields；不扩展其既有 answer 行为。
- source_check 工具文本新增每来源最多 4000 字符的 passage，details.artifact 保留；句子识别保留 example.com，
  优先 claim 匹配并识别 API/TLS/429 等短词。无自动语义支持／反驳判断的新宣称。
- 路由 fallbackOn 增 empty/domain-miss/off-topic，后者须 classifier 配置；timeoutMs 为 1–600000 总预算，
  包含 availability 检查；最终可返回首个被跳过的成功响应。DuckDuckGo 串行、最少两秒间隔，bot check
  退避从五分钟倍增至一小时，30 秒预算包含排队，超时报 network 以允许回退。
- summaryModel 与 queryRewriteModel 支持 current[:level] 或 provider/model-id[:level]，显式模型不换云模型；
  摘要失败退确定性文本并记录原因，非法选择器报错。Azure 搜索与 Exa publication 元数据及 HTTP gateway
  opt-in 按上游 CHANGELOG 更新双语当前用法，未声称真实服务端验证。session_start 承接一次升级提示，
  fresh install/downgrade 不提示。四默认路由、五参数 execute、loader 丢弃及 active-list 拦截继续有效。
- 新增 upstream-045-regression.test.mjs 仅覆盖门面 help／逗号 Provider／非法 model、extract 字段与响应分层、
  存储续取、提取错误与 source check passages、本地 PDF 新拒绝路径。DNS/fetch 在导入前 mock，使用绝对 URL
  与虚构凭据，拒绝意外目标；不加入无关上游测试，不修改既有断言。
- check 实际捕获契约与 ceil(chars/4) 字符代理，执行类型／全部回归／契约、三包生产安装及两种审计；
  结果以输出为准。字符代理不是计费 token；真实 Cloudflare／Azure／9router、交互升级 UI 未实测。

## 本次审查：0.45.0 → 0.46.0

- sources.json 的精确发布源码：`35e57ef30f4b8ac771f4062a381493993af41ebe` →
  `4af1a7f7757d450ba0afefe2d98737384dc9a9b4`。规划中的 current upstreamGitHead 已指向目标，
  本次 before 以库存记录为准；较新远端 `fc63125608faef80c446687c79edd2626f511019` 未采用。
  三个 lean 作者 HEAD 均未变化，无新作者源码可复用；todo/i18n 2.15.0、subagents 0.22.0 不变，
  没有其新引擎快照，不声称审查未发布远端代码。subagents 继续使用 npm 自带 dist/index.js。
- 比较两版 CHANGELOG、package.json、index.ts 的 search/check/fetch/get 注册与执行边界、完整
  fetch-params.ts、web-tool-contract.ts、pdf-extract.ts 返回接口／Markdown 写入、extract.ts 的路由表、
  HTTP／PDF 分支、source-check.ts 证据结构。阅读新 cloudflare-search.ts、searchapi.ts、tabstack.ts
  的配置、请求及响应转换，核对 gemini-search.ts 的 provider 表与 all 排除列表。范围为门面兼容审查，
  并非逐文件安全审计或每个服务的端到端验证。
- 无业务工具增删、无调用字段／required 变化；numResults=5、workflow=none、默认 readable 不变。
  Provider 新增 cloudflare/searchapi/tabstack，均不进 auto/all；按需 help 调用 getAllowedSearchProviders
  自动披露，JSON 委派可直接选择，无需扩张常驻 op/input schema。依赖与 peer 范围不变。
- Cloudflare Search 默认 ceramic（可配置 exa/linkup），使用配置／环境 account 与 key，通过 AI Gateway，
  不使用 Pi 登录 key；默认 gateway=default。SearchApi 请求 Google organic_results，最多一个结果页，
  支持 site 及时间过滤。Tabstack Research 默认 fast、可 balanced，读取 SSE complete.report 和 citedPages；
  不发送 domain／recency／numResults，以保留报告引用的全部来源。均为服务配置而非新门面参数。
- Exa／Tabstack hosted fetch 新增到可选路由，默认顺序不变，须配置 providers 并允许远端托管；
  页地址会发给外部服务。fetchContent.curl 为新配置，未配置仍用 Node fetch；curl 路径省略默认 UA，
  auth 仍走 Node。混合大小写 Content-Type 在分支判断前转小写，PDF 可由 MIME 识别，不依赖扩展名。
- PDFExtractResult 移除 pages/chars，保留 title/content/outputPath；content 与写入的 Markdown 一致，
  页数仅在已知时存在于分隔线前的 > Pages 元数据。最小修复本地直读：返回保存提示加完整 Markdown，
  totalChars=content.length，pages 从该头部恢复，未知则省略，避免正文伪造页数字段。
  测试类型 stub 属保护路径，未修改；入口在调用边界声明已核对的真实返回形状，不依赖旧计数字段。
  既有 pages=5 与保存提示断言原样保留。raw／extract 拒绝、大小限制与禁用／abort 分支不变。
- 远端 readable PDF 的 structuredContent.urls[].content 与存储内容本身包含保存路径提示和 Markdown；
  不能假定它是去掉提示后的纯正文。answer/extract 传给模型的是 result.content；本地直读仍不新增
  存储 responseId 或模型问答功能。get rendered text 还可能有标题／分页提示，分别断言内容及长度。
- source_check 新增 snippet_source=generated／passage.origin=provider_summary 标记，CHANGELOG 说明
  OpenAI/xAI 摘要会标明不是页面引文；没有自动语义核验的新承诺。上游还记录 Exa 免费搜索错误分类、
  摘要候选失败原因汇总、answer 最低 thinking、reload 后 proxy 与 curl redirect／短响应／URL glob 修复；
  这些由固定依赖承接，未复制实现，未为无门面改动的内部实现添加测试或声称已实测。
- 默认名路由、五参数 execute、prepareArguments、provider 字符串数组兼容、loader 丢弃、
  setActiveTools 拦截与单一直接注册继续成立。历史作者容错扩展／全局 hint rewrite 的不复用决定保持。
- 仅新增 upstream-046-regression.test.mjs：真实门面三个 Provider 的 help／JSON 请求与结果、local PDF
  Markdown／计数／未知页数及正文误导行、远端混合 MIME PDF 和 get 续取。导入前离线 DNS/fetch mocks、
  绝对 HTTPS URL、虚构 key、拒绝意外目标；区分 rendered／structured／stored 数据。无无关上游测试。
- 双语 README 更新现有 PDF 特性段落；check 实际重捕获契约及 ceil(chars/4) 字符代理并更新测量，执行
  类型／全部回归、三包独立生产安装及两种审计，结果以输出为准。代理不是计费 token。真实付费服务、
  curl-impersonate 与交互行为未实测；三平台 CI 与 Release 由固定后续流程独立验证。

## 本次 lean-only 审查：作者同步 0.46 PDF 返回契约

- sources.json 精确作者 before/after：`6842095b34a3650163bfbbfd9da225ac3ac33e3d` →
  `189484d37c0c346382597555b757480ec95b9397`。完整对比两版 index.ts、package.json、中英文 README、
  tests/facade.test.mjs、tests/types 两个声明与 tsconfig.json，并阅读本地完整入口和既有 0.46 回归。
- 作者入口唯一变化是 local PDF 返回保存提示与 result.content，以 content.length 计数，删除旧 pages/chars
  读取。作者 PDF 类型相应从 pages/chars 改为 content。此修复本仓在引擎 0.46 更新时已实现，保留从
  Markdown 元数据头恢复可用 pages 的兼容处理；不删除既有 pages=5 断言，不修改受保护的类型 stub。
- 作者测试将 help 断言从 Provider 名单改为 provider string／逗号列表和 model；PDF 断言改为正文 Page 1–5
  与正字符数，容错路径断言也改为 Page 5。本仓 0.45/0.46 focused 回归已有当前 help、正文／保存文件一致、
  totalChars、已知／未知页数及正文伪造页数覆盖；不复制重复测试，不删旧断言。
- 作者包装与引擎 pin 0.44.0 → 0.46.0，description 与双语 README 更新基准数值；peer/dev 不变，
  tsconfig 与非 PDF 声明不变。保留脚本管理的版本、根锁文件和宿主基线，不复用作者锁文件或 Pi 1.4 测量。
  作者 README 的英文 page/character counts 文字未随代码准确更新；本仓双语现有特性段明确计数在结果元数据中。
- 无新工具、调用参数或默认值变化。历史 op 推断／对象 input／顶层合并与 broad hint rewrite 均是旧实现，
  不因本次同步重新引入；仍显式 op／字符串 input，原样透传 rendered content 与 structuredContent，
  默认名路由、prepareArguments、provider 数组兼容、loader 丢弃与 active-list 拦截继续适用。
- 本次只有 lean 快照，没有引擎源码或 CHANGELOG；固定引擎仍为 0.46.0 /
  `4af1a7f7757d450ba0afefe2d98737384dc9a9b4`，不采用或声称审查远端
  `fc63125608faef80c446687c79edd2626f511019`。本地 index.ts 不变，无新增网络测试。
- check 实际重捕获契约与 ceil(chars/4) 字符代理、更新测量并执行选定范围类型／既有回归、生产安装与两类审计，
  结果以其输出为准。字符代理不是计费 token；真实 Provider／PDF 服务及交互 UI 未端到端实测。

## 本次审查：0.46.0 → 0.47.0

- sources.json 精确发布源码：`4af1a7f7757d450ba0afefe2d98737384dc9a9b4` →
  `322e44fafc1aaa691779cdf2116584e67edd7645`，目标与远端一致。三个 lean 作者 HEAD 未变，
  无本次新作者源码需要复用；既有复用决定保留。todo 不在发布选择内，不改其发布文件。
- 对比两版 CHANGELOG、package.json、index.ts 初始化及 search/check/fetch/get 注册／执行面、
  gemini-search.ts provider 表，utils.ts 代理配置／调用校验，github-extract.ts 默认目录和 README
  读取／返回路径；完整阅读新增 sofya.ts 和 outcrawl.ts，核对 web-tool-contract.ts 响应层。
  范围为门面兼容审查，不是全仓安全审计；不采用未发布远端源码。
- 无工具或调用字段增删、required／类型不变；numResults=5、workflow=none、默认 readable 不变。
  Provider 新增 sofya/outcrawl，help 动态名单自动披露，JSON input 委派即可，不扩大常驻 op/input。
  二者仅显式选择或 searchRouting 使用，不在 auto/all 默认集合。运行依赖／peer 范围不变。
- Sofya POST https://sofya.co/v1/search，key 来自 sofyaApiKey／SOFYA_API_KEY；snippets 深度，最多 20，
  include/exclude_domains 各最多 10，recency 映射 freshness。Outcrawl POST https://api.outcrawl.ai/v1/search，
  outcrawlApiKey／OUTCRAWL_API_KEY；域名变 site 表达式，过滤时请求额外 5 条、封顶 20，忽略 recency。
  两者都做本地域名复筛、HTTP(S) URL 校验，支持既有 BaseUrl 网关与去凭据重定向。
- 新 lockProxy 是配置而非工具参数，默认关闭。开启后调用省略 proxy 或规范化后与配置一致才允许；
  空串／其它代理在请求前抛错；未配置 proxy 或 lockProxy 非布尔值同样报错。help 的 proxy 描述改为默认省略。
  这是调用选择约束，现有 loopback／metadata／NO_PROXY 传输豁免仍在，不宣称所有流量强制代理。
  本地 PDF 直读是独立分支，不受该远端代理策略控制。
- GitHub 克隆默认目录从硬编码 /tmp 改为 join(tmpdir(),pi-github-repos)，显式 clonePath 仍优先；
  克隆仓库 README 截断上限从 8192 改 100000 字符，工具回复仍受 maxInlineContentChars 限制，get 续取。
  由固定依赖承接，无本地克隆实现复制或无关 GitHub 内部测试。
- 五参数 execute、默认名路由、prepareArguments、旧 provider 字符串数组兼容、loader 丢弃及
  setActiveTools 拦截继续适用；本地 PDF Markdown／计数适配保持。返回对象不改写：search structuredContent
  是 queries/results/snippets，rendered 文本包含提示，fetch 正文位于 urls[].content，不能混为一层。
- 新 upstream-047-regression.test.mjs 仅覆盖真实门面 help／JSON 两 Provider、过滤后的 structured results、
  请求参数及代理锁的三操作拒绝路径。DNS/fetch 在 import 前 mock，绝对 HTTPS URL、虚构 key、拒绝意外目标；
  代理锁错误按源码是抛错，不伪造 isError 结果。既有基线断言保留。
- 双语 README 更新原有帮助与配置段；check 实际捕获契约及 ceil(chars/4) 字符代理、更新测量并执行
  类型／回归／契约、独立生产安装及两类审计。代理不是计费 token；真实 Provider／代理、GitHub 克隆和跨平台
  行为未端到端实测，结果以工具输出和后续三平台 CI 为准。

## 本次审查：0.47.0 → 0.48.0

- sources.json 精确源码：`322e44fafc1aaa691779cdf2116584e67edd7645` →
  `896d75bec55e316726db287a870eb166c4e3f40c`，目标与 npm gitHead／远端一致。web lean 作者仍为
  `49a89158d14095b5853f945850a26369bf101363`，无作者更新；其它包无稳定发布变化，不改其发布文件。
  sync 无 fork review／移植，本次不推进其基线。
- 比较新旧 CHANGELOG、package.json、index.ts 的导入与业务注册／执行面、fetch-params.ts、
  web-tool-contract.ts、web-tool-core.ts 的 fetch／answer／存储路径、page-query.ts、gemini-search.ts
  的 Provider 表与 timeout 分类、extract.ts 的路由与 HTTP 可读提取分支、anysearch.ts、
  tool-activation.ts 与 DuckDuckGo 限流默认值；完整阅读新增 specstream.ts、autom.ts、cloro.ts。
  范围为门面兼容审查，不是全仓安全审计。
- 无业务工具、调用字段、required／类型或调用默认值增删；numResults=5、workflow=none、默认 readable
  保持，运行依赖与 peer 范围不变。新增 Provider specstream／autom／cloro，均为显式或配置路由选择，
  不进 auto/all。现有 help 动态名单与 input JSON 已可披露／委派，无需扩大常驻 schema 或修改 index.ts。
- SpecStream GET /v1/web-search 使用 q（最多 2000 字符）、Bearer key，域名本地复筛；
  POST /v1/extract 传 urls 与 format=markdown。托管 fetch 必须配置路由并允许 remote hosted，默认顺序不变，
  HTTP 仍先尝试且保留 SSRF／域名／redirect 预检。Autom GET /v1/google/search 使用 x-api-key，
  域名变 site 表达式，recency 变 tbs，最多一页；cloro POST /v1/monitor/google 默认 google，
  配置 cloroMode=aimode／bing_aimode 可切换文字回答与来源，country=US，recency 不应用。
  AI Mode 用原 prompt、仅本地过滤来源。三者均用各自 ApiKey／BaseUrl 配置和对应环境变量。
- answer 不再拒绝 image payload／frames：帧及标签或图片送给 host answerFromPage，再用支持 image 的
  Pi 模型；不支持时返回 Page answer failed。成功回复去掉图片／帧，只给文字回答；extract 仍拒绝图片。
  原 thumbnail 附带文本路径保持文本问答。本地 PDF 仍是独立 Markdown 直读，不因此新增图片／视频问答实现。
- structuredContent.urls[].content 在 answer 中是回答，存储仍为原始 fetchResults（去 thumbnail），
  get 取原始来源；rendered content 含存储／续取提示，不能等同结构化正文。返回对象仍原样透传。
- Readability 非短文但少于可见文本一半时额外尝试 Defuddle，仅当结果至少 500 字符且可见文本增益
  至少 1.5 倍才替换，失败保留既有结果；不宣称任何页面完整。Provider 的 aborted due to timeout
  归 network，配置 fallbackOn=[network] 可继续，用户取消语义保持。AnySearch max_results 封顶 10，
  结果与 inlineContent 都按域名本地复筛，可供 empty／domain-miss 回退。
- DuckDuckGo 进程内间隔改 10 秒、每 10 分钟最多 10 次，预计等待超过 20 秒即 quota；bot check
  暂停 30 分钟并倍增至 2 小时，cooldown 文件供其它进程共享暂停。不是共享所有进程的请求起始配额。
  curator server 由静态导入改按需导入；auto activation 在首个请求前可随模型重选，已发请求会话保留。
  facade 丢弃 loader／拦截 setActiveTools，保持直接单工具，不复制激活实现。
- 五参数 execute、四默认名路由、prepareArguments、provider 字符串数组兼容与本地 PDF 既有适配继续适用。
  历史作者容错扩展／全局 hint rewrite 不复用决定保持。双语 README 更新当前功能段，不维护上游参数手册。
- 新增 upstream-048-regression.test.mjs：真实门面新 Provider help／JSON／过滤与请求形状、timeout
  路由回退、HTTP 失败后 SpecStream 抓取和 get、图片送入 host streamSimple 后文字返回／原始来源续取及
  text-only 模型拒绝。DNS/fetch 在导入前 mock，绝对 HTTPS URL、虚构 key、拒绝意外目标；保留全部基线断言。
  不复制与门面无关的限流／curator／提取算法测试；真实服务、ffmpeg／视频解码和交互模型切换未实测。
- check 实际重捕获契约及 ceil(chars/4) 字符代理、更新测量，执行选择范围类型／回归／契约、
  独立生产安装和两类审计；结果以工具输出为准。字符代理不是计费 token，审计发现按所有者策略仅警告。

## 本次 lean-only 审查：作者文档与图表重写

- sources.json 精确作者 before/after：`49a89158d14095b5853f945850a26369bf101363` →
  `c982d81368b64ff4abf71ecf59d3148a9fbb8e08`。完整比较两版 422 行 index.ts，入口逐行相同；
  阅读两版 package.json 与中英文 README。没有新工具、参数、默认值或执行逻辑可复用。
- 作者仅把 package description 改为不带旧字符代理百分比的功能描述，重写双语文档并新增 chart 资产；
  引擎 pin 仍是 0.47.0。保留本仓固定 0.48.0、脚本管理元数据、当前中英文说明与 check 实测代理，
  不复制其旧 pin、锁文件、图表或测量。
- 历史复用决定不变：不引入 op 推断／对象 input／顶层合并或 rendered content 的 hint 重写。
  本地 prepareArguments、Provider 字符串数组兼容、PDF 分支、loader 丢弃与 active-list 拦截保持；
  rendered text、structuredContent 与 stored body 仍分别处理。无本地源码变化，不新增重复测试。
- 本次只有 lean 快照，没有新引擎 before/after；稳定版仍是 0.48.0 /
  `896d75bec55e316726db287a870eb166c4e3f40c`，不采用或声称审查远端
  `438e58be6307efb7cd539af3806757abe303aa0c`。本包不升版；check 的实际选定范围与审计结果以输出为准。

## 本次 lean-only 审查：作者引擎 pin 对齐

- `sources.json` 的作者提交 `c982d81368b64ff4abf71ecf59d3148a9fbb8e08` → `23fc35266b5f8eed5607ca0c270d46c6d1774fa3`。完整比较两版 `index.ts`、`package.json` 及中英文 README。422 行入口一致，工具、参数、默认值与执行逻辑没有差异。作者包与引擎 pin 从 0.47.0 移至 0.48.0，已有测量数字随文档保留。
- 本仓已固定 `pi-web-access@0.48.0`（npm gitHead `896d75bec55e316726db287a870eb166c4e3f40c`）。本次快照只有作者版本对，没有新的引擎源码或 CHANGELOG。未发布的远端 HEAD `f5a745af5bf7c81fa55d47bf86c4afa25ac870e8` 不在审查范围内。
- 本地四个默认名路由、五参数 execute、上游 prepareArguments、provider 字符串数组兼容、本地 PDF 分支、loader 拦截与远端返回值透传保持。沿用历史排除项，作者既有的 op 推断、对象 input、顶层合并及提示改写均未移植。双语 README 明确显式 `op`、字符串 `input` 以及用响应 ID 调用 `get` 的方式。无门面源码变化或新增网络回归，既有离线测试继续区分工具文本、结构化正文与存储正文。

## 本次审查：0.48.0 → 0.49.0

- `sources.json` 对应 `896d75bec55e316726db287a870eb166c4e3f40c` → `33ee3567650038168ddca0ecaa42e8177eaec29a`。比较两版 CHANGELOG、package.json、Pi 工具注册和响应契约；核对新增 custom-provider-request.ts、custom-search.ts、custom-fetch.ts、retrieval-only.ts 与 PDF 接口。依赖、peer、Node 下限不变；npm 文件表不再包含演示视频。
- 四业务工具、五参数 execute、默认名称、prepareArguments、provider 字符串数组兼容、loader 拦截仍适用。新增可选 `objective`，由 help 披露；常驻 `op/input` 不变。常规默认 numResults=5、workflow=none、fetch=readable；只检索策略另行裁剪模型路由和模式，help 反映实际 schema。原生 fetch 新增本地 PDF，默认保留单 PDF 直读路径和返回契约。显式 `answer` 请求交给上游，确保只检索策略在读取前生效；底层共享 PDF 引擎应用只检索策略。
- 十四个搜索 Provider 不再内置；按名称配置的 customSearchProviders 可进入显式调用、路由、allowlist，不自动进入 auto/all。上游示例不保证功能等价：Bright Data SERP 无示例（Web Unlocker 未移除），cloro 示例仅涵盖 Google 普通结果。抓取的 search1api/specstream 必须从路由移除；其它名称可配置为 customFetchProviders，远程托管需 opt-in，错误或空正文可回退。不复制被移除模块、不自动重写用户配置。
- 带多个 URL 或查询的存储结果可不带索引列目录或跨项检索；正文仍从原始存储来源取回。工具文本可带提示，fetch 的 `structuredContent.urls[].content` 是正文或回答；未定义的可选结构字段省略，answer 用量由返回值单独透传。
- 其余稳定引擎和三个 lean 作者 HEAD 不变；未发布远端不在审查范围。Sync 无待审差异或获批移植，不恢复功能或推进基线。
- 首次 check 运行 43 项 Web 回归，33 通过、10 失败，未完成全部验收。旧 0.47 回归要求 Sofya 将单次调用的 `recencyFilter: "week"` 转成 `freshness` 并发送 `include_domains`；旧 0.48 回归要求 Autom 发送 `tbs=qdr:w` 与 `site:` 条件。0.49 的 `custom-search.ts` 仅填充 `{query}`/`{count}`，域名只做返回结果复筛，不能表达这两种逐次请求约束。所有者确认跟随上游。回归现校验请求不带旧过滤字段、结果按域名复筛，并继续验证鉴权、超时回退、原文续取和图像问答。批量抓取按 `details.urls`、`successful` 和 `structuredContent` 验证。常驻提示将 `get_search_content` 指向 `get`，服务商限制与批量检索放入按需帮助。

## 升级步骤

1. `npm view pi-web-access version` 确认目标稳定版本，对比 manifest 中当前固定版本/revision 与目标源码及 `CHANGELOG.md`。
2. 更新根 `package.json` 与 `packages/pi-web-access-lean/package.json` 中的精确依赖，执行
   `npm install --ignore-scripts` 刷新根 lockfile。
3. 若上游改了工具名、执行签名、`pdf-extract.ts` 导出或 `prepareArguments` 行为，按上表同步最小适配；
   仅版本变化时不需要改 `index.ts`。
4. 运行 `npm run contracts`（重建 `maintenance/tool-contracts.json`）检查注册工具清单与 help 面；
   新 provider/新参数通常无需改代码，但建议在 `tests/facade.test.mjs` 的真实上游测试里补断言。
5. `npm test`、`npm run typecheck`、`npm run contracts:check`；用
   `node scripts/verify-production-install.mjs` 验证生产安装可加载。
6. 更新本文件与 `README*.md` 的版本号、字符代理数字；同步 `maintenance/manifest.json`。

## 已知限制

- 只保留单一 `web_access` facade；`op` 与 `input` 语义固定，帮助信息只在调用 `help` 时返回。
- 上游 `web-search.json` 中通过 `toolNames` 重命名工具时，facade 的默认路由找不到工具并报错。
- 本地 PDF 直读仅处理 `.pdf` 扩展名的本地路径；远端 URL 仍走上游 SSRF 防护。
- 字符代理值 `ceil(chars / 4)` 只用于横向比较，不代表真实模型计费 token。
