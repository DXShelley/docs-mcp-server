# Context7 官方能力与刷新机制参考

核查日期：2026-12-24。本文依据 Context7 公开官方文档、实时公开 OpenAPI 描述及 `upstash/context7` 官方仓库；官网页面通常不展示发布日期，本文注明的是核查日期，源码提交日期另列。研究仅阅读公开资料，没有调用 Context7 查询工具、探测账户额度或触发实际刷新。

## 检索、目录与版本

| 能力 | 当前官方说明 | 证据 |
| --- | --- | --- |
| 两步 MCP 检索 | `resolve-library-id(libraryName, query)` 对应 `GET /api/v2/libs/search`；`query-docs(libraryId, query, language?, version?)` 对应 `GET /api/v2/context`。前者找到候选库，后者查询一个指定库。 | [API Guide][api]；[MCP 注册实现][mcp-code]；[上游请求实现][api-code] |
| 候选库信息 | 库搜索结果提供 ID、描述、版本、示例数量、来源可信度及 benchmark score，供调用方选择来源。官网目录与公共库由托管服务提供。 | [Search Library][library-search]；[官网目录][catalog] |
| 单请求多库 | `GET /api/v3/search` 自动选择相关库、并行检索、去重并全局重排，返回有界响应；可给最多四个库名或精确 ID 作为 hints。它与两步 MCP 流程是不同入口，不能把该能力直接归给 `query-docs`。 | [Search API][search]；[公开 API 描述][openapi] |
| 重排 | `/v2/context` 明确采用 **LLM reranking**；`fast=true` 跳过该过程，直接返回向量搜索结果。具体托管模型、权重及调度方式未在该接口文档中披露。 | [Get Context][context] |
| 版本指定 | 可在 ID 使用 `/owner/repo/version`、`/owner/repo@version`，或传入 `version`。**未索引数字版本可以返回其他已就绪版本或当前文档，HTTP 200 不证明精确命中**；JSON 的 `version` 对象及文本版本提示说明实际服务版本。未索引的 branch/channel 仍可能返回 `404 version_not_found`。 | [API Guide][api]；[Get Context][context] |
| 查询中的版本 | 未固定版本的 `/v2/context` 可以识别问题中产品旁的版本，并选择已索引旧版本；未匹配时可能回退。缺失的公共 GitHub 版本可后台排队索引，当前请求不等待完成。 | [Get Context][context] |
| 多库版本语义 | v3 的 `version` 需要至少一个库 hint；对自动选择的多个库是偏好信息，不是所有来源均严格匹配该版本的承诺。结果带来源库与网页链接，应核对实际来源。 | [Search API][search] |

官方对单请求检索的描述为：“Library and snippet selection are handled by Context7.” 自建服务若仅提供本地全文／向量检索，仍需另行承担公共库发现与选择、跨库路由及结果合并等平台工作。[Search API][search]

## 支持的来源

公开添加流程覆盖 GitHub、GitLab、Bitbucket 及其他 Git 仓库、网站、`llms.txt`、OpenAPI URL／上传文件，以及 Confluence、Notion 和上传文档。Git 仓库支持默认分支、指定版本或分支；网站可配置抓取范围。上传文件不能通过 refresh 拉取源端变化，需重新上传。[Adding Libraries][add]；[API Guide][api]；[Keeping Libraries Fresh][fresh]

公共目录可由用户提交库补充，并有库所有者认领、配置和管理机制；不应将其理解为自建实例自动拥有同一份公共索引。本文不引用无法稳定核验的动态库数量。[Adding Libraries][add]；[Plans & Pricing][pricing]

## 刷新触发与限额

| 路径 | 触发、边界与限制 | 证据 |
| --- | --- | --- |
| 公共库自动刷新 | 文档请求触发新鲜度检查；最近被请求且超过陈旧阈值时后台刷新，当前请求立即获得已有文档。热度排名前 100／1,000／5,000／其余的阈值分别为 1／15／30／45 天；网站及 `llms.txt` 再加 10 天。它不是“所有库每天定时重抓”。 | [Keeping Libraries Fresh][fresh] |
| 手动刷新 | 登录用户在库页面或调用 `POST /api/v1/refresh`。超过 100 万 tokens 的大型公共库需提交 GitHub issue；上传文件需重新上传。认领的库所有者具有更高／专用限额。当前公开说明没有给出适用于所有库的统一手动冷却时间或每日次数。 | [Keeping Libraries Fresh][fresh]；[Refresh API][refresh] |
| REST 与 CI | refresh 请求接受 `libraryName`、可选 `branch`、私有仓库可选 `gitToken`。成功响应仅表示刷新已开始；接口声明 `429`。官方 GitHub Actions 示例在文档提交 push 后调用该接口，API Key 放在 GitHub Secret，指定分支必须已存在于 Context7。 | [Refresh API][refresh]；[GitHub Actions][actions] |
| 私有 GitHub 自动刷新 | Pro／Enterprise teamspace 可选择 weekly、daily、hourly 或 push，默认关闭，仅支持 github.com 私有库；依赖 GitHub App 安装与授权。GitLab、Bitbucket、其他 Git 和 GitHub Enterprise Server 不在此功能范围。 | [Automatic Refresh][auto] |
| 私有自动刷新冷却 | **Pro：同库至少间隔 3 小时、每日最多 6 次、每 teamspace 最多开启 10 个库。Enterprise：至少 30 分钟、每日最多 48 次、开启库数不限。** 间隔和每日上限同时生效；窗口内 push 合并，Pro 的 hourly 也受 3 小时和 6 次限制。 | [Automatic Refresh][auto] |
| 增量成本与失败处理 | 无新 commit 不启动刷新；新 commit 未改文档时跳过；未改页面复用缓存，仅变更页面产生解析计费。失败按 15 分钟、1 小时、6 小时重试，再暂停并要求修复／恢复。该说明没有公开缓存使用 ETag、内容 hash 或其他特定实现。 | [Automatic Refresh][auto] |
| GitOps | 云端 GitOps 可由仓库 manifest 声明来源及自动刷新模式，通过 GitHub push 对账；它是来源配置管理，与“本地每次请求自动更新索引”不同。 | [GitOps][gitops] |

**官方页面存在范围口径冲突。** 通用页面仍写 “Private libraries are not refreshed automatically.”，同时链接私有库的 Automatic Refresh 专页；后者明确给出付费套餐下可选自动刷新。比较时应表述为：公共库使用访问／热度机制；私有库默认手动，符合条件的私有 GitHub 库可主动开启自动刷新。不能沿用“私有库一律不支持自动刷新”。[Keeping Libraries Fresh][fresh]；[Automatic Refresh][auto]

## 刷新期间的数据与失败边界

| 问题 | 可以确认的公开行为 | 尚不能确认的细节 |
| --- | --- | --- |
| 更新时能否查询 | 后台刷新期间立即返回现有文档。 | 没有据此推导托管可用性 SLA。 |
| 网站刷新失败 | 仅抓取成功后替换；页数不足上一版的 10% 时保留上一版。配置修改后首次刷新跳过该保护；重定向到拒绝抓取的 host 也保留上一版。 | 未披露数据库事务、搜索索引提交及跨存储原子切换实现。 |
| 源仓库消失 | 已有索引继续服务；至少一天后的再次失败确认后显示来源不可达 notice，成功刷新清除。 | 不能据此断言逐文件／逐页面删除检测、tombstone、清理周期。 |
| 新 major 保留旧版本 | 符合条件的公共 Git 仓库跨 major 时保留上一 major 的最新 release；`0.x` 按 minor 处理。 | 此规则有分支及来源等排除条件，不是任意版本永久保留承诺。 |

本表公开行为均来自 [Keeping Libraries Fresh][fresh]。文档证明了部分“旧数据继续服务”和“失败不替换”语义；没有公开全部后端一致性实现。API／MCP 客户端源码不足以补齐这些未知信息。

## 套餐与额度快照

2026-12-24 核查的官网价格如下；价格及配额以 [实时套餐页][plans] 为准，不把此表作为长期固定承诺。[Plans & Pricing][pricing]

| 项目 | Free | Pro | Enterprise |
| --- | --- | --- | --- |
| 月费 | $0 | $10／seat／月 | Custom |
| 含 API calls | 1,000／月 | 2,000／seat／月 | 2,000／seat／月 |
| 超额调用 | 月额度用尽后，每日 20 次 bonus calls | $5／1,000 calls | $5／1,000 calls |
| 私有库解析 | 不含 | $5／100 万 parsed tokens | $5／100 万 parsed tokens |

单次 v3 Search 算一次 request；先解析库再查询文档的两步流程通常产生两次调用。公共库、Search API 和 Library Owners 由 Free 覆盖；私有库自动刷新按解析 tokens 计费。查询配额与刷新冷却是不同限制。[API Guide][api]；[Plans & Pricing][pricing]；[Automatic Refresh][auto]

## 开源范围与自建平台能力

官方仓库说明：公开的是 MCP server，文档解析、索引与抓取等后端不在该仓库中。因此，运行开源 MCP 包仍会调用 Context7 托管 API，不能等同于把公共索引和刷新后端完整部署到本地。[官方仓库 README][repo]；[API 请求源码][api-code]

以下为依据官方能力得到的**自建对齐清单**，是否缺失应结合本项目源码核对：

- 公共目录的持续维护、库名解析、可信来源选择，以及未入库版本的后台采集。[Adding Libraries][add]；[Get Context][context]
- 文档请求触发的新鲜度检查、热度策略、任务排队、去重、冷却、重试暂停及刷新状态可见性。[Keeping Libraries Fresh][fresh]；[Automatic Refresh][auto]
- 远程来源访问、GitHub App／push 事件、CI 与 GitOps 管理入口、私有库访问权限和密钥管理。[Automatic Refresh][auto]；[GitHub Actions][actions]；[GitOps][gitops]
- 刷新期间旧数据服务、抓取质量检查、失败保留、失效来源提示、历史版本管理；数据发布一致性须由自建实现验证。[Keeping Libraries Fresh][fresh]
- 跨库自动路由、全局重排，以及实际服务版本和来源标识，避免版本回退对用户不可见。[Search API][search]；[Get Context][context]
- 多用户身份、teamspace、用量计量、配额与成本预算；这些属于托管平台体验，不能仅用“具有 MCP 接口”代替。[Plans & Pricing][pricing]

## 近期官方资料变动与证据等级

下面是官方仓库的**文档提交日期**，不是功能上线日期；官网对应页未统一展示发布日期。

| 日期 | 可核实的文档变化 | 官方提交 |
| --- | --- | --- |
| 2026-10-23 | v3 Search 结果增加跨 code／info 的 `rank` 说明。 | [1cf9b0e](https://github.com/upstash/context7/commit/1cf9b0ee46b60abe09ae9e103cbec218c65863f0) |
| 2026-11-27 | 文档记录 `query-docs` 的 `version` 入参。 | [873a535](https://github.com/upstash/context7/commit/873a535eb61744b87474129eafd7317a2cb429be) |
| 2026-11-27 | 新增私有 GitHub 自动刷新文档及 Pro 双重限额说明。 | [aa4831d](https://github.com/upstash/context7/commit/aa4831d8313ffc1c58786fd33be811b8d215ad31) |
| 2026-11-28 | 云端 teamspace GitOps 文档与 Sources 页布局更新。 | [2c58674](https://github.com/upstash/context7/commit/2c58674c313d45194ec7333f8ee3c6e811d742fa)；[e8d84b8](https://github.com/upstash/context7/commit/e8d84b8ebcc82866703f7ea86a61c7261dbc07d4) |
| 2026-12-09 | API Guide 补充问题中版本的回退语义。 | [97d5ba8](https://github.com/upstash/context7/commit/97d5ba8f2f30306478c26f368f44facb4ebc29c2) |
| 2026-12-24 | Plans & Pricing 源文件随 Library Owners／Improve 文档变动而更新；该提交日期本身不证明当天改价。 | [6b7f8d0](https://github.com/upstash/context7/commit/6b7f8d017071988558d548a4274f32434302ac54) |

证据应分三层使用：**公开说明**支持产品行为；**实现可见**只支持公开 MCP／SDK 如何传参、发请求和处理返回；**未披露**包括托管解析／索引内部实现、ETag 策略、具体重排模型及完整原子发布协议。本文没有对这些内部细节作实现性推断。[官方仓库 README][repo]；[MCP 注册源码][mcp-code]；[上游请求源码][api-code]

## 官方来源

以下网页与源文件均于 2026-12-24 核查。API Reference 由官网公开 OpenAPI 描述生成；源码链接固定到本次核查的官方仓库提交 `c8bbefa69217bc8a8ca314287bb6ec9cb25f369f`，网页链接指向可继续更新的官方页面。

[api]: https://context7.com/docs/api-guide
[library-search]: https://context7.com/docs/api-reference/search/search-for-libraries
[catalog]: https://context7.com
[search]: https://context7.com/docs/search-api
[context]: https://context7.com/docs/api-reference/context/get-documentation-context
[add]: https://context7.com/docs/adding-libraries
[fresh]: https://context7.com/docs/library-updates
[refresh]: https://context7.com/docs/api-reference/refresh/refresh-a-library
[auto]: https://context7.com/docs/howto/automatic-refresh
[actions]: https://context7.com/docs/integrations/github-actions
[gitops]: https://context7.com/docs/howto/gitops
[pricing]: https://context7.com/docs/plans-pricing
[plans]: https://context7.com/plans
[openapi]: https://context7.com/openapi.json
[repo]: https://github.com/upstash/context7/tree/c8bbefa69217bc8a8ca314287bb6ec9cb25f369f
[mcp-code]: https://github.com/upstash/context7/blob/c8bbefa69217bc8a8ca314287bb6ec9cb25f369f/packages/mcp/src/index.ts
[api-code]: https://github.com/upstash/context7/blob/c8bbefa69217bc8a8ca314287bb6ec9cb25f369f/packages/mcp/src/lib/api.ts
