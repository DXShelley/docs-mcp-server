# docs-mcp-server 4.0.0 与 Context7 功能及刷新机制对比

核查日期：2026-12-24，时区 UTC+08:00。对象为本仓库的定制版本，而非仅比较 npm 上的原版 Grounded。Context7 依据当日公开官方文档和客户端源码；其托管后端没有全部开源，未披露的实现不作猜测。官方链接、配额快照及文档口径冲突见 [Context7 官方参考](context7-official-reference-20261224.md)。

## 1. 结论与本次代码更新

当前项目能够承担固定技术栈的自建文档采集、分块、全文和向量检索、版本管理及 MCP 服务。对于已经建好索引的常用库，它具备替代 Context7 日常查询的基础；对于任意公共库即问即用、自动选库、自动维持新鲜度、跨库检索和托管重排，仍有明显能力差距。**目前不能承诺全面替代 Context7 后同时提高质量、速度和可用性。**

| 更新项 | 本次结果 |
| --- | --- |
| 工作分支 | 保持 `feat/github-scrape-fallback`，不切换、不重写历史 |
| 本地起点 | `0f9e65f0adee7d5d52ab43baf13a08fec97c31f4` |
| 同步后的提交 | `00e5a0c268daa43cccca5be70a3a8a9162875736`，远端 `origin/main` 的最新合并提交 |
| 同步方式 | `git fetch` 后 `git merge --ff-only origin/main`；该合并提交与起点的文件树相同 |
| 原项目核对 | 上游 `arabold/docs-mcp-server` 的 `main` 为 `15163e06ea20dcbd12c808cabd89b5b2b9fa0780`，提交时间 2026-12-22；已经包含在本分支历史中，无待合入上游提交 |
| 定制差异 | 相对上游保留 5 个提交，包括 GitHub 采集回退、暂存索引与原子发布；不将本项目等同于未定制的上游版本 |
| 保留本地改动 | 用户原有 `package.json`、`package-lock.json` 修改及其他未跟踪文件保持原样 |
| 本次最小修正 | 本地文件刷新测试改用 `pathToFileURL` 生成标准文件 URL，修正 Windows 上 7 项测试的预期地址 |
| 本次交付 | 两份比较文档；补充现有刷新架构文档的双路径说明 |
| 发布状态 | 未提交、未推送、未部署；Mac mini 的运行版本、容器或固定采集 tag 不会随本地同步自动更新 |

外网 GitHub 直连失败后，按项目规则使用公开源码加速入口完成 fetch；不向公共代理发送认证凭据。

## 2. 能力分层与总体架构

```mermaid
flowchart TB
    A[编程助手] --> B[Grounded 原生 MCP]
    B --> C[库名与版本解析]
    C --> D[指定库的检索]
    D --> E[SQLite FTS5]
    D --> F[查询 embedding 与 sqlite-vec]
    E --> G[RRF 排序与上下文组装]
    F --> G
    G --> A
    H[Web 或 CLI 或 MCP 发起采集刷新] --> I[PipelineManager]
    I --> J{作业是否满足 managed 条件}
    J -->|否| K[普通采集与逐页写入]
    J -->|是| L[隔离暂存与完整性校验]
    L --> M[本机采集]
    M -->|允许的公开来源访问失败| N[GitHub runner 完整采集]
    N --> O[校验采集结果与本机 embedding]
    M -->|成功| O
    O --> P[事务发布指定版本]
    K --> Q[已发布文档及索引]
    P --> Q
    Q --> E
    Q --> F
```

Context7 另外承担公共目录、来源信誉和选库、版本发现、托管抓取、自动刷新、LLM 重排、团队权限与配额计量。自建服务的主要差距在这些平台层，不是缺少基础向量检索。双方都向助手提供文档上下文；生成最终回答的模型仍由助手侧负责。[C1]、[C2]

## 3. 逐项功能比较

“已实现”表示有明确源码路径，不代表所有部署参数均已验收；“缺失”表示本次在现有接口、配置和调用链中未发现对应实现；“未披露”仅适用于 Context7 无法从公开资料确认的内部细节。

### 3.1 查询与知识覆盖

| 功能项 | 当前项目 | Context7 当前能力 | 差距及影响 |
| --- | --- | --- | --- |
| 原生 MCP 查询 | 已实现，`search_docs`、`read_page`、`list_pages`、`list_libraries`、`find_version` 等 | `resolve-library-id`、`query-docs` 两步流程 | 都可供助手使用；工具名、参数和响应不兼容，不能仅替换地址就假设现有 Context7 客户端可用 |
| 公共文档目录 | 仅管理本实例已索引的库 | 托管公共目录与候选库信息 | **显著差距**；新库需要确认官方来源并入库 |
| 模糊选库和来源信誉 | 有本地库名核对、部分名称建议；未形成全网候选排序 | 库名解析、描述、来源信誉、示例数、benchmark 信息 | 本地 `list_libraries` 不等于 Context7 公共库发现 |
| 单库语义检索 | 配置 embedding 后实现 | 已实现 | 基础能力重合；模型、语料和排序不同，不能据接口相同判断等质 |
| 关键词与向量融合 | FTS5、向量候选、加权 RRF | 官方披露向量检索与重排，全部内部融合细节未知 | 本项目检索过程透明，API 名称不证明算法相同 |
| LLM 或 cross-encoder 重排 | 未发现内置实现；RRF 是排名融合 | `/v2/context` 明确有 LLM reranking，`fast=true` 可跳过 | **显著差距**；复杂问题的最终排序需实测，不能将 RRF 当作语义重排器 |
| 单请求跨库检索 | `search_docs` 一次指定一个库；助手可多次调用 | `/api/v3/search` 可自动选多个库、并行检索、去重和全局重排 | 缺少服务端对应能力；v3 是独立 REST 入口，不能把它归给两步 MCP 的单次 `query-docs` |
| 上下文与引用 | URL、正文、按内容类型组装邻近 chunk；可进一步读原页面 | 返回代码或说明片段、来源等 | 已有基础能力；本地 MCP 搜索结果未附实际版本、刷新时间或向量降级标识 |
| 版本精确和范围匹配 | 有标签、semver、X-Range；CLI 有 `--exact-match` | 支持指定版本、分支、问题中的版本识别 | 均需检查实际版本，不能把“传入 version”当成精确命中承诺 |
| 数字版本回退 | 默认可匹配请求版本或更低版本；无匹配时可能使用 unversioned | 未入库数字版本可回退到已就绪版本或 current，并有版本提示 | 本项目可能跨 major 向下匹配；MCP 响应缺少实际版本提示，容易静默误用 |
| 缺失版本后台索引 | 搜索不自动创建采集任务 | 符合条件的公共 GitHub 版本可后台排队 | 部分缺失；可由助手使用已有 `scrape_docs` 编排，但不是服务自动行为 |
| 查询 embedding 故障降级 | 已实现：生成查询向量失败时回退 FTS5 | 全部故障降级细节未披露 | 旧结论“运行时模型故障必然导致检索不可用”已不适用；降级后的语义召回仍可能下降 |
| 输出接口直接替换 | 推荐助手直接连本项目原生 MCP | Context7 客户端还调用托管 API | 复用 Context7 的 MCP 包不会自动摆脱其云端限额；需要改客户端适配或使用原生 MCP |

源码依据：[MCP 工具与输出](../../src/mcp/mcpServer.ts)、[SearchTool](../../src/tools/SearchTool.ts)、[版本解析](../../src/store/DocumentManagementService.ts)、[检索与 FTS 降级](../../src/store/documentSearch.ts)、[上下文组装](../../src/store/DocumentRetrieverService.ts)。Context7 依据：[C1]、[C2]、[C3]。

### 3.2 来源、部署和管理

| 功能项 | 当前项目 | Context7 当前能力 | 评估 |
| --- | --- | --- | --- |
| 网站和动态网页 | HTTP、Playwright、自动选择；依赖可用的浏览器运行时 | 托管网站采集 | 当前具备基础能力；反爬、网络位置和浏览器可用性仍影响覆盖 |
| `llms.txt` 和 Markdown | 重探测 `llms.txt`、加入链接、优先作者发布的 Markdown 表示 | 支持网站与 `llms.txt` 来源 | 已有对应功能；链接文件不等于实时变更日志 |
| GitHub 文档 | 专用策略、仓库 tree、raw 文件与认证支持 | 支持公共和私有 Git 来源及版本 | 已有基础能力；本项目的 GitHub runner 回退只处理符合策略的公开来源 |
| GitLab、Bitbucket 等连接器 | 未发现与 GitHub 对等的专用仓库连接器；可通过公开网站或先拉取至本地处理部分来源 | 官方列出多种 Git 来源 | 部分替代，仓库 API、认证和版本发现不等价 |
| 本地文件和归档 | 支持目录、归档及多种文档格式；受访问策略约束 | 可上传文档；上传内容不能从原本机自动拉取更新 | 本项目适合本地知识和内网工作流；格式支持不代表任意文件均有理想解析质量 |
| PDF、Office 等 | 现有文档管线转换为 Markdown | 官方支持上传文档 | 本项目已有实现，详见 [格式表](../concepts/supported-formats.md)；OCR 和所有复杂排版质量未在本轮验收 |
| OpenAPI、Notion、Confluence | 可抓公开可访问页面或索引 JSON；未发现等价的专用集成 | 官方添加来源流程明确列出这些入口 | 普通网页或 JSON 入库不等于保留 API operation 结构或具备平台授权同步 |
| 自托管与数据控制 | MIT 项目，SQLite、本地或独立 worker、自选 embedding | 公开 MCP 客户端；抓取和索引后端未全部开源 | 自建有控制权，但需自行维护索引、备份、网络和服务 |
| 身份与访问控制 | MCP 支持外部 OAuth JWT；read-only 模式；Web、API、worker 另有边界 | teamspace、私有库和托管套餐管理 | 不能称本项目“完全无鉴权”；也不能把 MCP 鉴权当成全站保护或逐库 ACL |
| 多租户和逐库权限 | 现有鉴权为服务级，未发现团队租户与逐库授权模型 | 具有 teamspace 与私有库管理 | 多用户开放场景是明显差距；个人固定知识库影响较小 |
| 服务配额 | 无 Context7 云端查询月额度 | 按套餐限制 calls；刷新另有限制 | 可消除该供应商月配额，但 embedding provider、GitHub、CPU、磁盘和带宽仍有限额或成本 |
| 服务高可用 | 单实例及远程 worker 可用；未发现内置多副本一致性和自动故障切换 | 由托管方运行；本轮未确认特定可用性 SLA | 减少外部依赖不代表已有更高可用性，停电、磁盘故障和机器休眠仍需运维处理 |

源码与文档依据：[来源与格式](../concepts/supported-formats.md)、[鉴权范围](../infrastructure/authentication.md)、[部署模式](../infrastructure/deployment-modes.md)、[GitHub 采集协议](../infrastructure/github-collection.md)。Context7 依据：[C4]、[C5]。

## 4. 差距与偏差的优先级

| 优先级 | 问题 | 证据与后果 | 最小处理方式 |
| --- | --- | --- | --- |
| P0：当前可用性 | 部署端 GitHub 自动回退尚未验收 | 既有 Mac mini 真实任务遇到 403 后没有 collection 阶段或关联 run；独立 runner 成功不能证明自动下载、embedding、发布成功 | 核对运行进程的 repository、ref、token 和构建身份；以同一 jobId 完整验收，先复用现有功能 |
| P1：数据保护 | 普通刷新缺少版本级原子发布 | 单页成功立即可见；后续失败可能留下新旧混合；失败版本再次刷新会走完整重建路径，默认 clean 可能先清理旧内容 | 明确路径和恢复策略；扩展原子路径前先评估私有来源、headers、clean 的边界 |
| P1：数据质量 | 没有网站大幅缩水保护 | managed 将无失败的 `max-pages` 视为完整结果，发布不比较上版页数；站点异常但返回 200 空正文也可能减少有效内容 | 在现有发布边界增加页数、有效 chunk 数等保护；配置有意缩小范围需可辨识 |
| P1：新鲜度 | 没有内置 TTL、定时或 push 自动刷新编排 | 搜索流程不检查文档陈旧时间；采集 workflow 仅 `workflow_dispatch`，benchmark 的 cron 不是刷新 | 固定常用库先使用现有 CLI 配合机器的任务调度，不先造调度平台 |
| P1：版本正确性 | 搜索可能静默使用较旧版本 | MCP 固定 `exactMatch:false`；返回只展示 URL 和正文，没有实际版本 | 助手先 `find_version` 核对；后续可让搜索响应显示实际版本，再考虑暴露严格匹配 |
| P1：接口语义 | `refresh_version` 的省略版本说明有偏差 | schema 写“省略刷新 latest”，实际按 unversioned 精确查桶，不会解析为最高 semver | 使用明确已存在的版本；对齐接口说明及测试，避免更改语义引起误刷 |
| P2：任务语义 | 等待取消可能被 CLI 视为成功 | `waitForJobCompletion` 对取消 resolve，`RefreshVersionTool` 未校验最终 status，CLI 会打印成功及页数 | 后续在工具边界按最终状态报告；不把取消当成刷新成功。本轮为源码确认，未增加取消专项用例 |
| P2：结果质量 | 缺少语义重排和跨库路由 | 目前 RRF 排序，一次一个 library | 先运行已有检索评测；仅对低分问题补重排，不默认引入生成式大模型 |
| P2：知识覆盖 | 公共库和版本发现依赖人工或助手 | 未建索引时无法享有 Context7 目录的现成覆盖 | 维护常用来源清单及明确版本，复用已有采集工具逐步补库 |
| P2：授权 | 服务级 JWT 不等于逐库 ACL | 文档明确有效 token 获得全部开放的 MCP 工具，Web/API 不在该鉴权范围 | 个人使用沿用现有反向代理和访问边界；多用户再选成熟授权方案 |

P0 使用已有的 [Mac mini 验收记录](../infrastructure/macmini-openai-acceptance-20261224.md)，本轮没有重跑、修改其状态或操作线上索引。该记录优先怀疑实际运行配置未启用 GitHub collection，也保留旧构建等可能；**未读取远端有效配置，因此不把推测写成已确定根因。**

## 5. 本项目刷新：普通路径

入口为 Web、CLI `refresh` 和 MCP `refresh_version`，共享 `PipelineManager.enqueueRefreshJob`。MCP 默认后台返回 jobId，CLI 默认等待结束。刷新不自动选择新发布版本，也不自动把本地来源清单中的新 URL 或范围同步到已经入库的版本。

```mermaid
flowchart TD
    A[请求刷新明确的库和版本] --> B{目标桶存在吗}
    B -->|否| C[报错且不创建新版本]
    B -->|是| D{版本状态为 completed 吗}
    D -->|否| E[使用保存的来源参数完整重建]
    D -->|是| F[所有已存页面入队并携带 ETag 和 depth]
    F --> G[补入根页和 llms.txt 或来源清单]
    G --> H[请求页面]
    H -->|304 或相同 mtime| I[保留页面且不跟随页面链接]
    H -->|内容变化| J[解析分块并先生成 embedding]
    J --> K[单页事务替换正文及元数据]
    K --> L[跟随变化页发现的新链接]
    H -->|404 或当前规则排除| M[删除该页面]
    H -->|解析或访问失败| N[保留该页旧内容并按失败策略结束]
    I --> O[逐页完成]
    L --> O
    M --> O
    N --> O
```

### 5.1 增量更新究竟节省什么

- HTTP 使用旧 ETag 发 `If-None-Match`；304 节省正文下载、解析和 embedding。**仍会请求所有已存页面**，不是只请求变化页面。
- `Last-Modified` 被保存，但未用于 `If-Modified-Since`。没有 ETag 的站点通常需要重新取得正文。
- 需要浏览器的页面不使用这条条件请求路径，每轮重新渲染；浏览器性能与 HTTP 304 不应混算。
- GitHub tree 每轮重列，文件从 raw 地址带 ETag 请求；本地目录每轮重列，文件以 mtime 判断变化；归档成员通常没有同等 validator。
- 新页面从变化页的链接、重探测的 `llms.txt`、仓库 tree 或本地目录出现。没有入链、未列在这些来源中的新页可能漏掉。

### 5.2 删除、失败和一致性

已存页面明确返回 404 或被当前规则排除时删除；正文确实变空时删除其 chunks 并保留页面记录。解析失败不冒充空文档，保留旧正文和旧 ETag。若 Markdown 表示下线但网页仍存在，会先尝试页面本身，避免把一种表示消失当成整页删除。

仍返回 200 或 304、但已从导航和来源清单消失的孤儿页面会继续保留。当前机制不是按完整来源清单对账的垃圾回收。

普通路径的事务范围为单页：A 页更新成功后可立即被查询，B 页随后失败不会回滚 A 页。若版本被标记为失败，下次 refresh 进入 `reindexWithStoredOptions`；普通 clean 重建会在采集前清理目标版本。因此，“刷新失败总能完整保持上一版”不适用于普通路径及其所有重试。

源码：[刷新调度](../../src/pipeline/PipelineManager.ts)、[页面处理](../../src/pipeline/PipelineWorker.ts)、[HTTP 条件请求](../../src/scraper/fetcher/HttpFetcher.ts)、[单页持久化](../../src/store/DocumentStore.ts)。

## 6. 本项目刷新：managed 暂存及 GitHub 回退路径

**该路径并非默认覆盖所有刷新。** 必须有效启用 GitHub collection；来源满足公开 HTTP(S)、无 URL 凭据和敏感 query、没有自定义 headers、`clean` 未关闭等条件。私有网络、本地文件，以及携带已有 GitHub 认证的 GitHub 来源等继续使用普通路径。仅启动 v4.0.0 不证明该路径生效。

```mermaid
sequenceDiagram
    participant U as Web CLI MCP
    participant P as PipelineManager
    participant S as 已发布索引
    participant T as SQLite 暂存区
    participant L as 本机采集器
    participant G as GitHub runner
    participant E as 本机 embedding
    U->>P: refresh_version
    P->>T: 保存持久任务与旧页面快照
    Note over S: 刷新期间继续查询上一版
    P->>L: 本机条件采集
    alt 本机完整成功
        L->>T: 304 保留快照 变更写暂存
    else 所有终局失败均允许远端回退
        P->>T: 丢弃本轮本机暂存
        P->>G: 固定 workflow 和 tag 完整采集
        G-->>P: manifest 与 pages.ndjson
        P->>P: 校验请求指纹 摘要及运行身份
        P->>T: 导入完整远端结果
    else 存在不允许回退的失败
        break 终止采集
            P-->>U: 失败且保留已发布版本
        end
    end
    P->>E: 处理未索引的暂存页面
    E->>T: 保存向量及恢复检查点
    P->>S: 校验全部成功后事务发布
    P-->>U: completed
```

图中的发布步骤仅由成功分支到达；来源失败、产物错误、embedding 失败、取消或执行租约失效均不能继续发布。

### 6.1 已实现的保护

1. 刷新快照包含旧页面、validator、chunk；同模型且向量有效的 304 页面可复用索引。
2. 完整采集后再做本机 embedding；发表内容、FTS、向量、来源设置和完成状态在同一 SQLite 事务中切换。
3. 任务使用持久阶段、租约和 revision fencing，旧执行者、取消任务和被替换任务不能发布迟到结果。
4. artifact 校验请求指纹、摘要、run、attempt、SHA、producer 身份等；不是下载 ZIP 即信任。
5. embedding 按页留检查点；同条件重试可复用有效成功产物，减少重新抓取和重复向量计算。
6. GitHub 不生成 embedding，也不持有部署数据库或 embedding 密钥；本机需能访问 embedding 服务。

### 6.2 回退边界与尚缺保护

允许的来源失败包括 DNS、连接、超时、公开访问拒绝和 challenge 等受控类型；认证失败、429、404、解析错误、策略拒绝及未知错误不自动触发远端重采。一次任务混有不允许回退的终局失败时，不通过 GitHub 隐藏该错误。

远端以同一来源和规范化范围**无条件完整重采**，不继续使用本机逐页 ETag 快照；回退本身的成本高于成功的本机增量刷新。产物保留至多 7 天；导入重试还核对 GitHub 上的原产物，过期后本地 ZIP 存在也不能继续导入。首次过期重试报错，再次明确刷新才授权新采集。

`queue-exhausted` 和 `max-pages` 都可以被判定为完整；`maxDepth` 同样定义采集范围。**complete 代表在当前协议与范围内完成，不等于官网全部文档被覆盖。** 尚未发现类似 Context7 的上版页数 10% 保护，也没有用正文有效量阻止所有软失败页面。

原子发布防止半成品可见，但无法单独防止“完整提交了错误或不完整范围的数据”。该路径也没有补齐后台定时、访问触发刷新或 push webhook。

源码：[路径启用条件](../../src/pipeline/PipelineManager.ts)、[managed 执行](../../src/pipeline/PipelineWorker.ts)、[暂存与发布](../../src/store/DocumentStore.ts)、[租约](../../src/store/CollectionStore.ts)、[产物校验](../../src/pipeline/collection/artifact.ts)、[workflow](../../.github/workflows/collect-docs.yml)。

## 7. Context7 刷新如何工作

```mermaid
flowchart TD
    A[公共库的文档请求] --> B[立即返回当前已索引文档]
    A --> C{超过该来源和热度阈值吗}
    C -->|是| D[后台刷新]
    C -->|否| E[继续使用现有索引]
    F[用户手动或 REST 或 CI] --> D
    G[符合条件的私有 GitHub 库] --> H{主动开启自动刷新吗}
    H -->|否| I[默认手动刷新]
    H -->|是| J[周期或 push 触发]
    J --> K[冷却 每日上限 变更检查]
    K --> D
    D --> L{抓取成功且通过质量保护吗}
    L -->|是| M[更新可服务内容]
    L -->|否| N[保留旧版并按对应策略报告或重试]
```

### 7.1 公共库不是普遍每日更新

官方以请求活跃度和热度分层决定陈旧阈值：排名前 100、1,000、5,000、其余的公共库分别为 1、15、30、45 天，网站和 `llms.txt` 来源额外加 10 天。达到阈值且被请求时后台刷新，当前调用继续获得旧索引。[C6]

所以“Context7 最新文档”表示托管平台持续更新的能力，不保证每个库、每次查询均读取上游最新提交。一个低热度网站可能经过更长周期才自动刷新；实时性要求高时仍需手动或 CI 触发。

### 7.2 私有 GitHub 有可选自动刷新

通用页仍有“私有库不自动刷新”的句子，但专页已经明确：Pro 和 Enterprise 的私有 github.com 库可 opt-in 周、日、小时或 push 自动刷新，默认关闭；需要 GitHub App 授权，不覆盖所有 Git 服务。[C7]

- Pro：同库至少间隔 3 小时、每日最多 6 次，每 teamspace 最多开启 10 库。
- Enterprise：至少间隔 30 分钟、每日最多 48 次，开启库数不限。
- 两类限制同时生效；选择 hourly 不会绕过 Pro 的 3 小时冷却。
- 无新 commit 或 commit 未改文档时跳过；未改页复用缓存。失败按 15 分钟、1 小时、6 小时重试，再暂停。[C7]

上述是私有自动刷新限制，不是所有公共库和手动 refresh 的统一冷却规则。手动 REST 文档确认存在 429 与所有者限制，但没有公开统一数值。[C8]

### 7.3 已公开的数据保护及未知范围

网站抓取成功后才替换；若页数低于上一版的 10%，保留上一版。配置修改后的首次刷新跳过该检查。源仓库删除或暂时不可达时继续服务最后索引，之后的再次失败可显示来源不可达提示。符合条件的公共 Git 库跨 major 更新时保留上一 major 的最新 release，存在来源和分支等排除条件。[C6]

可以确认这些产品行为，但不能进一步断言其使用 SQLite、ETag、特定内容 hash、特定向量库，或实现了怎样的跨存储事务。逐页删除对账和底层索引原子性也未公开。

## 8. 刷新能力详细对照

| 维度 | 本项目普通路径 | 本项目 managed 路径 | Context7 |
| --- | --- | --- | --- |
| 谁触发 | Web、CLI、MCP 或外部脚本 | 同左，满足配置后自动选择此路径 | 公共访问与热度策略、手动、API、CI；符合条件的私有自动刷新 |
| 搜索是否自行刷新 | 不会 | 不会 | 公共库文档请求可触发陈旧检查 |
| 周期及 push | 无内置业务调度 | workflow 是被调度执行器，不是自动刷新计划 | 有公开策略和私有 opt-in；CI 可显式触发 |
| 目标版本 | 精确定位已有桶，省略为 unversioned | 同左 | 当前库或已有分支；历史版本另有规则 |
| 新版本自动发现 | refresh 不负责创建新版本 | 同左 | 部分 Git 版本发现与保留由平台负责 |
| 检查旧页面 | 全部已存页入队 | 本机刷新继承快照与条件检查 | 全部内部策略未披露 |
| 304 | HTTP ETag 支持 | 本机路径支持 | 未披露具体协议实现 |
| Last-Modified | 存储但不发送条件头 | 继承本机行为 | 未披露 |
| 浏览器页 | 重新渲染 | 本机或 runner 渲染 | 托管实现未披露 |
| 没有文档变化 | 避免不变页重复解析和 embedding，仍有请求开销 | 本机 304 可复用；远端回退完整重采 | 私有自动刷新公开了 commit 和文档变更检查 |
| 404 与排除页 | 删除对应页面 | 从暂存快照删除，发布后可见 | 逐页检测和删除规则未披露；整源失败有保旧行为 |
| 断开入链但仍可访问 | 旧页继续保留 | 本机快照刷新同样保留；远端完整结果依其发现范围 | 未披露，不能宣称已解决 |
| 新页面发现 | 变化页链接、`llms.txt`、tree、目录 | 同左；远端回退重新按范围发现 | 平台维护，完整发现细节未披露 |
| 全版本更新可见性 | 单页事务，可能出现新旧混合 | 版本级 SQLite 事务发布 | 公开成功替换及保旧行为，底层原子协议未知 |
| 后续失败 | 已完成页不回滚 | 已发布版持续可用 | 网站失败和来源失效有保旧规则 |
| 失败后再刷新 | 非 completed 可完整重建，普通 clean 有清理风险 | 同条件可恢复或复用有效产物 | 私有自动刷新有重试和暂停规则 |
| 大幅缩水保护 | 没有与上版比例比较 | 没有；complete 并非质量充分条件 | 网站小于上版 10% 时保旧，有例外 |
| 限制页面数量 | `maxPages`、`maxDepth` 等 | 相同；max-pages 可以发布 | 平台限制及来源配置；大库手动刷新有特殊流程 |
| embedding 失败 | 新页向量未生成前不替换该页，但其他页可能已更新 | 不发布整版，保留旧版 | 具体内部行为未披露 |
| 源访问失败回退 | 无 runner 回退 | 允许的公开访问失败自动调度 runner | 平台网络和容错内部实现未披露 |
| 配置变更 | 复用保存参数，refresh 不是清单同步 | 保存请求指纹，重试核对一致性 | 有库设置及 GitOps 来源管理 |
| 调试可见性 | 可直接查看页面、日志和源码 | 还有 phase、attempt、产物与恢复状态 | 有平台状态；内部执行不可完全观察 |
| 成本控制 | 自选范围、并发和 embedding | 有暂存、WAL、runner、完整重采成本 | 套餐调用量、私有解析量及刷新冷却 |

Context7 栏依据 [C6]、[C7]、[C8]、[C9]；本项目栏依据第 5、6 节列出的源码和第 11 节测试。表中的“未披露”不等于没有实现，也不构成本项目优势的证据。

## 9. 速度、质量、资源和可用性的实际判断

### 9.1 已建好的固定库：可能更快，但要量出来

本机或局域网持久 MCP 服务可减少公网往返；不启用重排时也减少一段模型推理。但每次查询仍可能请求 embedding provider，复杂查询的排序质量也不同。不能拿本地 FTS 的延迟与云端 embedding 加 LLM 重排的延迟直接比较。

仓库已有 Mac mini 验收记录包含 Python 单页搜索成功，说明现有索引可被查询；不代表当前主流库已经完整入库，或并发负载下 p95 达标。本轮没有新做线上性能压测。

检索基准工具每题启动独立进程的耗时含打开数据库和进程启动成本，不能当成常驻 MCP 的单次延迟。现有本地与 Context7 baseline 分别记录于 2026-05-19 和 2026-09-20，数据集状态为 draft、共 59 题；采集时间和语料不同，**不能据此宣布当前 4.0.0 胜过当前 Context7**。见 [已有评测工具](benchmarking.md)。

### 9.2 刷新频率可自己决定，代价是自己承担请求和算力

对 N 个已存 HTTP 页面、并发 C、平均检查时延 r，理想网络检查时间可粗估为 `ceil(N / C) × r`，另加限速、重试、浏览器、解析和索引时间。仅为量纲示例：N=10,000、C=3、r=100 ms，则检查部分约 333 秒，即约 5.6 分钟。**这是估算，不是本机实测。** 即使全部 304，请求数量仍接近 N，外加探测等请求。

对于有可靠 ETag 的站点，当前普通和 managed 本机刷新已经避免不变页面重复 embedding；对于依赖浏览器或没有 validator 的来源，每天刷新未必便宜；GitHub 回退还需完整重采。优先以实际来源的 validator 命中率决定刷新频率。

### 9.3 模型和磁盘影响

基础采集、全文检索不要求生成式大模型；向量检索需要 embedding 模型，已有本地兼容端点方案。RRF 本身不需要 LLM。若要对齐 Context7 的 LLM reranking，需要另选重排器或模型，追加延迟、内存和成本，并通过质量评测证明值得引入；不应直接上一个大型生成模型。

向量原始容量可按 `chunk 数 × 维数 × 4 bytes` 估算。以 100 万 chunk、1024 维 float32 为例，**单份向量约 3.81 GiB**。当前 published 文档的 embedding 及向量检索表均需存储，managed 刷新还增加暂存向量；正文、FTS、元数据、旧空闲页、WAL 和 artifact 都另计。因此不能把 3.81 GiB 当成整个数据库容量，也不能据磁盘有此剩余量就判断刷新足够。

managed 换取保旧和恢复能力，要求额外磁盘与发布事务时间。可先按现有数据库之外预留约一到两倍数据库大小作为粗略运维余量，再以真实刷新峰值校准；此比例不构成容量保证。内存峰值和并发吞吐取决于浏览器数量、embedding 运行位置和批量参数，本轮没有新增硬件容量测试。

### 9.4 自建消除一种配额，但不自动消除可用性瓶颈

Context7 当前 Free 套餐页面为每月 1,000 calls，用尽后每天 20 次 bonus；两步解析加查询与 v3 单请求的计数路径不同。它与手动或私有自动刷新的限制不是同一指标，详见 [官方参考](context7-official-reference-20261224.md)。[C5]

使用本项目原生 MCP 可避开 Context7 该月配额；若 embedding 仍是外部服务，仍可能受其限速和费用影响。GitHub 采集也受 runner 可用性、执行时长、artifact 有效期等影响。自建稳定性最终依赖机器在线、数据库备份、磁盘余量、网络、模型服务、任务告警与恢复演练。

## 10. 推荐路线：复用现有能力，按缺口补齐

| 阶段 | 处理内容 | 复用方式 | 完成标准 |
| --- | --- | --- | --- |
| 先恢复实际可用性 | 核对 Mac mini 有效 GitHub collection 配置与构建；完成一次自动回退 | 现有 MCP、任务 phase、固定 tag、产物校验、搜索与读页 | 同一 jobId 经 runner、导入、embedding、发布后能检索；已有库无回归 |
| 固定常用库覆盖 | 维护来源、实际版本、范围；确认页面和 chunk 覆盖 | 现有 Web、CLI、`scrape_docs`、`list_pages`、`find_version` | 常用问题能命中官方文档，版本和来源可复核 |
| 自动刷新 | 在已有常驻机器按库分散运行 refresh，带超时、日志、互斥和失败通知 | macOS `launchd`、Windows 任务计划等现成调度器调用现有 CLI；使用明确版本 | 无重叠作业，任务失败可被发现，有可核对的最后成功时间 |
| 刷新数据保护 | 优先处理缩水、有效内容量、普通路径重建和取消语义 | 复用现有 staging、发布事务及任务状态，不新建第二套采集器 | 模拟失败、空结果和数量异常时，查询仍返回正确旧数据 |
| 版本可见性 | 对齐省略版本说明、实际匹配结果及需要时的严格匹配 | 现有版本解析器与 MCP 响应 | 请求版本不匹配时助手能明确知道，不默默使用旧 major |
| 质量优化 | 先跑现有 benchmark，再决定是否补重排或多库编排 | 现有 `evaluate:search`、`evaluate:accuracy` | 相同语料和版本下，质量达标且延迟成本可接受 |

调度示例可以采用 `docs-mcp-server refresh react --version <已入库的版本>`。省略 `--version` 刷新 unversioned，不自动更新所有版本；CLI 如通过 `--server-url` 使用 worker，目标是项目 worker RPC 而非直接把 `/mcp` URL 传给该参数。身份信息沿用部署环境，不写进任务日志。

刷新策略建议区分：高变化且常用的库提高频率；稳定历史版本降低频率；有源码仓库和 push 信号时优先以变更驱动调用现有入口。每晚扫描全部网站通常浪费请求。此处为后续设计建议，本轮没有创建计划任务或改线上配置。

若目标是少量常用库、个人助手使用、消除云端查询额度，本项目适合继续采用。若要求任意库即问即用、自动选库和版本发现、多用户私有知识平台、对当前 Context7 等质及高可用，应将这些列为独立平台能力，不能视为“换一个 MCP 地址”即可完成。

## 11. 本轮验证证据

范围为代码同步、刷新直接调用链、已存在的采集及发布测试、检索故障降级和版本行为。没有新增外网采集，也没有重置、刷新或删除线上索引。

| 检查 | 结果 | 范围或限制 |
| --- | --- | --- |
| 初轮选定刷新及工具测试 | 81 项中 69 通过、12 失败 | 7 项标准文件 URL 预期在 Windows 不一致；5 项依赖未安装的 Playwright 浏览器 |
| 文件 URL 修正和浏览器配置后复测 | 3 个文件，46 项通过 | 复用本机 Chrome，设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`；未下载新浏览器 |
| 首轮其他有效通过结果 | 5 个文件，35 项通过 | 测试修正未影响产品源码及这些套件，复用有效结果 |
| 检索与版本专项 | 2 个文件，28 项通过 | 包括 query embedding 失败回退 FTS，以及版本解析 |
| 最终覆盖 | **10 个测试文件，109 项通过** | 是上述有效结果合计，不是全量测试结果 |
| Lint | 通过 | `npm run lint`，未自动修改文件 |
| 类型检查 | 通过 | 删除 `.tsbuildinfo` 后执行 `npm run typecheck` |
| 文档核验 | 内容、相对链接、引用、Mermaid fence、空白与 Git 差异 | 不执行纯文档部署 |

核心复测命令：

```powershell
$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
npx vitest run test/local-file-refresh-e2e.test.ts test/markdown-identity-e2e.test.ts test/refresh-pipeline-e2e.test.ts --maxWorkers=2
npx vitest run test/empty-page-refresh-e2e.test.ts test/github-collection-e2e.test.ts test/version-publication-e2e.test.ts src/tools/RefreshVersionTool.test.ts src/tools/SearchTool.test.ts --maxWorkers=2
npx vitest run src/store/documentSearch.test.ts test/version-resolution-e2e.test.ts --maxWorkers=2
```

原项目构建配置有 Vite 未来 native config loader 的兼容性警告；未阻断本次测试。未为该提示扩大改造范围。

未执行全量 `npm test`、live/Docker/Clerk 验证、当前 Context7 实际调用、双方同语料检索 A/B、线上并发压测、取消专项，以及新的 Mac mini 自动回退验收。本月 Context7 查询配额状态为停用，官方资料研究不消耗该账户查询次数。

## 官方来源

所有链接核查于 2026-12-24；完整引用和源码固定提交见 [官方参考](context7-official-reference-20261224.md)。

[C1]: https://context7.com/docs/api-guide
[C2]: https://context7.com/docs/search-api
[C3]: https://context7.com/docs/api-reference/context/get-documentation-context
[C4]: https://context7.com/docs/adding-libraries
[C5]: https://context7.com/plans
[C6]: https://context7.com/docs/library-updates
[C7]: https://context7.com/docs/howto/automatic-refresh
[C8]: https://context7.com/docs/api-reference/refresh/refresh-a-library
[C9]: https://context7.com/docs/integrations/github-actions
