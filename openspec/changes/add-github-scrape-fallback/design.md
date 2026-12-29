# Design

## Context

动机及范围见 [proposal.md](proposal.md)，验收依据见[需求基线](../../../docs/github-remote-crawling-requirements.md)。以下是待实现设计。GitHub 接口依据于 2026-12-24 核对官方文档。

现有 Web 的 `enqueueScrapeJob` 和 MCP 的 `ScrapeTool` 共用 `IPipeline`，`PipelineManager._runJob()` 调用 `PipelineWorker.executeJob()`。`ScraperService.scrape()` 已能单独获取、解析和分块，并通过 `ScraperProgressEvent` 返回结果；embedding 发生在 `DocumentStore.addDocumentsToVersion()`。

必须改变的现状有三处：`PipelineWorker` 的普通重采集先删除旧页面；部分页面及存储失败会被记录后继续；重启恢复只依据 `versions` 状态重新刷新，无法恢复原 GitHub 运行。`ScrapeSummary` 目前只有链接拒绝统计，不能证明采集完整性。现有 `.github/workflows/eval.yml` 可作为 runner 构建和 action 固定版本的参考，但不承担交付。

## Goals / Non-Goals

**Goals:** 用已有采集器和索引链路完成远程回退；把原始采集结果与本机索引解耦；以同一任务身份持久恢复；通过数据库事务保证发布一致性。

**Non-Goals:** 不新增独立管理平台、webhook 接收端、消息队列、对象存储或 GitHub App 安装流程。不复制或合并整库 SQLite，不提供通用导出导入产品。第一期不改变 `clean=false` 追加、认证来源、本地文件和私有仓库的采集方式。

## Decisions

### 1. 共用任务入口，增加受控采集分支

服务配置 `githubCollection.repository`、`githubCollection.ref` 和仅从环境读取的 `DOCS_MCP_GITHUB_COLLECTION_TOKEN`。仓库为空表示未启用；配置不完整在启动校验中报告。`ref` 为部署时固定的受保护发布 tag，工作流名固定为 `collect-docs.yml`，不增加逐任务仓库选择和路由选项。

配置启用且请求为无来源自定义请求头、无 URL 用户凭据的公开 HTTP(S) 替换或刷新时，`PipelineManager` 让 `PipelineWorker` 使用暂存流程，本机成功即发布，来源访问失败才回退。其他请求沿用现有流程。凭据只读入执行任务的服务进程，配置默认值回写、CLI 配置显示、API、事件及产物都不包含它。Web/MCP 通过远程 worker 工作时，由 worker 持有 GitHub 配置并执行协调，coordinator 不另建任务。

不在 Web 或 MCP 中分别实现回退，也不把 runner 的 CLI 指向部署机器的 `--server-url`。首次本机采集同样暂存，才能满足失败保旧要求。

### 2. runner 只使用 ScraperService，交付协议固定为 v1

新增 `collect --request-file <path> --output-dir <path>` CLI，沿用命令工厂注册方式，但不调用 `openBackend`、不创建 `DocumentStore`、不初始化 embedding。命令验证请求后直接使用 `ScraperRegistry` 和 `ScraperService`，将已解析内容写为两份固定文件；工作流上传目录即形成 GitHub artifact ZIP，无需新增 ZIP 写入依赖。工作流使用 `runs-on: ubuntu-latest` 的 GitHub-hosted runner，实际运行采集 CLI，不使用部署机器的 self-hosted runner。

- `manifest.json`：`schemaVersion: 1`、`producerVersion`、`jobId`、`attemptId`、库与规范化版本、原始 `sourceUrl`、有效采集选项的指纹、GitHub `runId/runAttempt/headSha`、开始/结束时间、最终结果、终止原因、各 outcome 计数及 `pages.ndjson` 字节数、记录数和 SHA-256。
- `pages.ndjson`：按事件顺序写入的页面记录。保留 `url` 与 `contentUrl` 的区别、深度、标题、MIME、ETag、Last-Modified、`isAdditionalRepresentation` 和现有 `Chunk` 的正文、类型、section/path。只传解析后的数据，不传 embedding、原始二进制、Cookie、请求头、运行时 signal、旧数据库 pageId 或 Error 对象。
- 完整成功只允许正常耗尽请求范围或达到原 `maxPages/maxDepth` 限制，且终局失败为零。404 子页、排除和不可处理内容单列；入口无可用内容且没有替代种子仍失败。`pipelineFailed` 或解析错误导致缺页时不能写成功 manifest。
- 失败时也尽量写有类型错误的 manifest，但不导入失败产物。超时强制终止而无 manifest 时，根据 GitHub 运行结论报告失败。

相对于传 Markdown 后再次爬取或重新解析，传现有分块保留现有解析与页面身份语义；相对于传数据库，不携带向量模型、版本外数据和跨平台 SQLite 状态。消费端只接受 v1 和经验证的字段，未来不兼容升级必须变更协议号。runner 使用配置 tag 对应源码构建，禁止 `npx ...@latest`。

### 3. 直接 dispatch，持久关联，不依赖回调

采用 GitHub REST API，请求头固定 `X-GitHub-Api-Version: 2026-03-10`，显式发送 `return_run_details: true`；当前官方 dispatch 接口返回 `workflow_run_id` 和运行 URL，不再依赖按时间猜测哪个运行属于请求。客户端采用 Node 标准 HTTP/stream 能力，不新增 SDK，也不使用会对 POST 自动重试的爬虫 fetcher。服务凭据采用限定到单个采集仓库的 fine-grained PAT，授予 `Actions: write`，覆盖 dispatch、查询、artifact 读取与取消；无需仓库内容写权限。工作流自身为 `contents: read`，checkout 关闭持久凭据，采集子进程不接收服务 PAT、来源凭据及 embedding 环境变量。[官方 dispatch 文档](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)、[artifact 权限文档](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact)。

dispatch 前先提交 `attemptId`、完整请求指纹和 `dispatchPending`，响应中的 run ID 再持久保存。`run-name` 固定包含 `jobId/attemptId`，工作流 concurrency group 使用 `attemptId` 且 `cancel-in-progress: false`。若请求已被 GitHub 接收但响应丢失，恢复流程按该 workflow 的 `workflow_dispatch` 运行分页查询精确 `display_title`，绑定匹配的运行后再继续；不能因未知是否提交成功而直接再 dispatch。查询有界后仍无法确认则报告“无法确认远程提交”，允许显式重试；旧 attempt 失效，迟到结果不能发布。同一 attempt 若观察到多个运行，只认首次绑定的 run ID，取消其他运行。

工作流在仓库默认分支存在，指定 tag 也包含同一工作流和兼容采集 CLI；这是一次性配置步骤。输入只有 `request_json`，经环境变量写入请求文件，禁止将输入插入 shell 源码。协议校验限制编码后输入不超过 48 KiB，超限明确失败。官方 workflow dispatch 总输入上限为 65,535 字符；本设计的更小限制为实现余量。[工作流语法](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_dispatchinputs)。

服务轮询既有 run，不增设公网入站端口。GitHub GET/下载请求用有界退避，普通轮询间隔初始 10 秒，遇限流尊重 `Retry-After` 和 API 限额头。API 中断不消耗远程采集重试预算。每个 API 请求总等待上限 30 秒；大 artifact 使用支持 streaming 的独立下载期限 10 分钟及 30 秒无数据超时，失败保留可恢复状态。上述值是实现默认值，不是用户验收时限。

### 4. 本机暂存后使用现有触发器原子发布

新增 `collection_jobs`、`collection_pages`、`collection_chunks` 普通表，无 FTS/vector 触发器，不作为任何检索入口的查询来源。由现有 `openDatabase` 打开的连接使用它们。暂存先接收解析结果，再通过现有 `VectorIndex.embedPageChunks()` 生成 embedding；复用现有分块过滤、维度检测、padding、重试和模型身份检查，不建立第二套 embedding 客户端。

发布使用现有 `DocumentStore` 的单个同步 `IMMEDIATE` 事务：验证任务执行权和版本、删除目标版本旧 documents/pages、写入新 pages/documents 及 embedding BLOB、更新原始来源与可复现设置、持久标记任务 completed。现有 FTS、vector 和 page chunk count 触发器在同一事务内维护索引。事务内无外部请求、无 embedding await；异常整体回滚。事件仅在提交后发出。

相对于新增整个版本 generation 指针并修改所有检索查询，暂存表加事务发布的影响更小；代价是切换期间占用写锁并增长 WAL。不能通过先更新 `pages.version_id`“搬家”来发布：现有 vector 分区触发器依赖 document 写入，不覆盖这种移动。

刷新本机路径以事务快照复制目标版本到暂存，保留未变化页面和 ETag；所有增删改都只写暂存。回退后丢弃本机本次暂存，runner 从原 `sourceUrl` 按原范围做完整、无条件采集，不传旧 initialQueue、pageId 和 ETag，不做逐页跨机接力。`preserveHashes`、alternate representation 的 `contentUrl` 及原有来源设置保持准确。需认证及追加任务不进入此分支，避免为第一期引入追加合并协议。

### 5. 分开处理采集重试、网络重连与导入重试

远程工作流 job 设置 `timeout-minutes: 60`，采集 CLI 自身带可取消执行期限。每次 attempt 在 runner 开始后至工作流结束受 60 分钟上限约束；队列和本机导入不算在内。网络类失败及 runner 临时基础设施失败最多新建一个 attempt；同一任务自动尝试总数不超过 2。403 或挑战在 GitHub 仍失败时保留类型、视为访问阻断终局错误；429、登录、404 入口、解析、协议、配置与权限错误不自动新建远程尝试。

每页 fetch 继续沿用现有有限重试，发生在单次远程 attempt 内。部署机器到 GitHub 的瞬时断连只重查原运行；下载与索引失败只恢复原结果。手动重试沿用 Web 的 refresh 与 MCP `refresh_version`：相同请求且有有效完整产物时创建新导入任务引用该 artifact；设置变化时不复用。产物已不可用时，本次恢复明确返回 `ARTIFACT_EXPIRED`，下一次用户显式 refresh 才视为授权重新采集，不自动以新请求掩盖过期。

工作流 `retention-days: 7`。实际可用期限取 GitHub `expires_at` 和本机记录的完成后 7 天中较早者，不能通过留一份本地副本绕过过期；部署前核对仓库保留策略允许 7 天。取消和正常完成可提前清理本机暂存，但不立即删除 GitHub 产物；导入失败保留可复用记录。[artifact 存储文档](https://docs.github.com/en/actions/tutorials/store-and-share-data#configuring-a-custom-artifact-retention-period)、[下载接口](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact)。

## Program Design

### 文件变更范围

下列均为 apply 阶段的拟议文件；本轮只创建 OpenSpec 文档。`+` 新增，`~` 修改；不删除现有文件。

```text
+ .github/workflows/collect-docs.yml            # runner 真正采集、超时和七天 artifact
+ src/cli/commands/collect.ts                  # 无 store/embedding 的采集命令
~ src/cli/index.ts                          # 注册 collect 命令工厂
+ src/pipeline/collection/
+   types.ts                                  # 请求、产物、阶段及错误协议
+   artifact.ts                               # 固定文件读写、指纹、校验与流式读取
+   GitHubCollectionClient.ts                 # dispatch、运行、artifact 与取消 API
~ src/pipeline/types.ts                     # 兼容扩展公共阶段与结构化错误
~ src/pipeline/errors.ts                    # 采集不完整、协议、执行权错误
~ src/pipeline/PipelineManager.ts           # durable 调度、回退、恢复、取消与重试
~ src/pipeline/PipelineWorker.ts            # 暂存本机结果及导入，保留原流程分支
+ src/store/CollectionStore.ts                 # 任务、执行权和暂存数据持久化
~ src/store/DocumentStore.ts                # 暂存 embedding、原子发布，复用原有写入规则
~ src/store/DocumentManagementService.ts    # 内部写入接口及提交后事件
~ src/store/types.ts                        # 持久任务和暂存数据的类型
+ db/migrations/021-add-collection-staging.sql # 增量建表及任务执行权索引
~ src/scraper/types.ts                      # typed failure 和完整采集汇总
~ src/scraper/strategies/BaseScraperStrategy.ts # 汇总终局错误、404 子页不计失败
~ src/scraper/ScraperService.ts              # 默认汇总结构跟随类型
~ src/scraper/fetcher/HttpFetcher.ts         # 保留底层网络及认证状态而非仅 message
~ src/scraper/fetcher/BrowserFetcher.ts      # 浏览器网络与登录错误采用相同分类
~ src/utils/errors.ts                      # 不丢失 HTTP/网络/登录等结构化依据
~ src/utils/config.ts                      # 可选仓库和 ref 校验，凭据只从环境读取
~ src/tools/GetJobInfoTool.ts               # 输出阶段、attempt 和可操作错误
~ src/tools/ListJobsTool.ts                 # 列表展示相同任务阶段
~ src/web/client/pages/jobs/JobCard.tsx      # 阶段及采集/导入计数
~ src/web/client/pages/jobs/FailedJobCard.tsx # 失败原因和复用/重新采集建议
~ src/web/client/pages/jobs/types.ts        # 承载新增可选字段
~ src/web/client/pages/jobs/format.ts       # 旧任务 fallback 与阶段格式
~ README.md                                # 配置入口和功能边界
~ ARCHITECTURE.md                          # 实际 runner 采集及本机发布职责
~ docs/setup/configuration.md              # 环境变量、仓库和受保护 tag
~ docs/infrastructure/deployment-modes.md  # 与现有 remote worker 区别及部署步骤
+ test/github-collection-e2e.test.ts           # 共享入口、回退、产物导入端到端
+ test/version-publication-e2e.test.ts         # 发布一致性、保旧及并发故障
+ test/fixtures/github-collection/             # 正常、损坏、过期及错误产物夹具
~ test/job-recovery-e2e.test.ts              # 持久 remote 状态恢复及取消
```

修改的非平凡逻辑对应邻近 `*.test.ts`；尤其 `GitHubCollectionClient.test.ts`、`artifact.test.ts`、`CollectionStore.test.ts`、现有 `DocumentStore.test.ts`、`applyMigrations.test.ts`、`PipelineManager.test.ts`、fetcher/strategy/config/tool 测试及 `src/cli/commands/collect.test.ts`。复用 `test/mock-site.ts`、`test/pipeline-harness.ts`、`test/mock-server.ts` 和已有 embedding 夹具，不添加平行测试框架。共享 `IPipeline`、路由和 client 的方法签名不增加；需覆盖序列化转发测试以确认新增字段未被裁剪。

### 类型和关键签名

以下签名是新增或调整的形状约束，不含实现。未列出的委托方法沿用现有命名和调用方式。

```ts
type CollectionPhase =
  | "local_collecting" | "waiting_github" | "github_collecting"
  | "downloading" | "importing" | "publishing";

type CollectionFailureCode =
  | "DNS" | "CONNECTION" | "TIMEOUT" | "PUBLIC_FORBIDDEN" | "CHALLENGE"
  | "AUTH_REQUIRED" | "NOT_FOUND" | "RATE_LIMITED" | "PARSE" | "POLICY"
  | "GITHUB_CONFIG" | "GITHUB_PERMISSION" | "REMOTE_EXECUTION"
  | "DISPATCH_UNKNOWN" | "ARTIFACT_INVALID" | "ARTIFACT_EXPIRED"
  | "EMBEDDING" | "INDEX";

interface CollectionFailure {
  code: CollectionFailureCode;
  message: string;
  stage: "source" | "github" | "delivery" | "import";
  retryable: boolean;
  statusCode?: number;
}

interface CollectionRequest {
  schemaVersion: 1;
  jobId: string;
  attemptId: string;
  sourceUrl: string;
  library: string;
  version: string;
  options: PublicCollectionOptions;
  networkPolicy: PublicCollectionNetworkPolicy;
}

interface CollectionManifest {
  schemaVersion: 1;
  jobId: string;
  attemptId: string;
  producerVersion: string;
  library: string;
  version: string;
  sourceUrl: string;
  requestFingerprint: string;
  runId: number;
  runAttempt: number;
  headSha: string;
  result: "complete" | "failed";
  summary: CollectionSummary;
  payload: { file: "pages.ndjson"; bytes: number; records: number; sha256: string };
  failure?: CollectionFailure;
}

interface CollectionLease {
  jobId: string;
  revision: number;
  owner: string;
}

// GitHubCollectionClient
dispatch(request: CollectionRequest, signal: AbortSignal): Promise<RemoteRunRef>;
findDispatchedRun(attemptId: string, signal: AbortSignal): Promise<RemoteRunRef | null>;
downloadArtifact(ref: RemoteArtifactRef, target: string, signal: AbortSignal): Promise<void>;

// DocumentStore，经 DocumentManagementService 供 pipeline 调用
stageScrapeResult(lease: CollectionLease, depth: number, result: ScrapeResult): Promise<void>;
prepareStagedVersion(lease: CollectionLease, signal: AbortSignal): Promise<void>;
publishStagedVersion(lease: CollectionLease): Promise<"published" | "already-published">;
```

`PublicCollectionOptions` 是显式白名单：页面/深度上限、scope、重定向开关、有效并发、scrapeMode、preserveHashes、包含/排除 pattern 和 excludeSelectors；以 `withoutRunOnlyOptions()` 为基础后再挑选，不能整体序列化 `ScraperOptions`。effective 默认值在本机归一化后进入指纹，避免两端默认配置不同。`PublicCollectionNetworkPolicy` 只包含公开目标的网络策略，不包含文件 roots、凭据或部署机器路径；保留网络 allowlist 限制，远程始终禁止私有/回环/特殊地址。DNS 在 runner 重新解析并验证，部署机 DNS 失败不能阻止发送原本公开的合法主机名。

`CollectionSummary` 在 `ScrapeSummary` 的拒绝统计外增加 outcome 计数、终局失败分类和 `queue-exhausted/max-pages/failed/cancelled` 结束原因；不把 `ignoreErrors` 变成“完整成功”。本机同次出现多种错误时，认证/429/解析/策略等不可回退错误优先；仅允许列表内的来源失败可触发回退。不通过错误消息关键词决定路由。HTTP 状态、Node 网络 `cause.code`、Playwright 的结构化响应/失败事件用于分类；已识别登录挑战优先于 403，429 优先于 challenge；无可判定依据的错误保守不回退。TLS 证书错误和浏览器运行时故障不默认为网络可回退错误。

网络 API 抛出带脱敏 `CollectionFailure` 的异常；`findDispatchedRun()` 的 `null` 仅表示本次查询未找到，不证明未提交。协议读写拒绝未知 schema、非法字段和不匹配关联。暂存/发布异常不吞掉：embedding 沿用 `EmbeddingError`，存储沿用 `StoreError`；执行权过期、取消或目标删除抛出 pipeline 状态错误并禁止重试发布。`already-published` 仅针对同一已持久完成任务，不允许发布另一任务的结果。

`PipelineJob` 保留 `status` 和 `error.message`，新增可选 `phase`、`attempt`、`importProgress`、脱敏 failure `code/stage/retryable`。阶段值缺失的历史任务按现有方式展示；GitHub 网络中断作为附加诊断，不能伪造任务终态。采集计数可以说明“已处理/已产出”，仅发布后显示“已可检索”；远程无实时页面推送，`github_collecting` 可显示阶段和耗时而不虚构页数。

### 调用树和顺序不变量

```text
Web enqueueScrapeJob / MCP ScrapeTool.execute
  IPipeline.enqueueScrapeJob / enqueueRefreshJob
    [可选进程边界] PipelineClient → worker 的同一 PipelineManager
    PipelineManager.registerScrapeJob
      [事务] 现有 claimVersion 策略 + 创建 durable collection_jobs 和执行权
      # 先成功 claim 再取消被替代任务；拒绝请求不能取消现有采集
    PipelineManager._runJob
      PipelineWorker.executeJob [受控分支]
-       清空目标版本 → 逐页写入目标版本
+       初始化暂存；refresh 从目标快照开始
+       ScraperService.scrape → 暂存正文和 typed outcome
+       检查完整性及回退分类
+       [GitHub 进程边界；最多两个采集 attempt]
+         持久 dispatchPending → GitHubCollectionClient.dispatch
+         collect CLI → ScraperService → 固定产物文件 → upload-artifact
+         轮询原 run → 校验 manifest 和 ZIP → 暂存完整结果
+       prepareStagedVersion → 既有 VectorIndex.embedPageChunks
+       [单个 IMMEDIATE 发布事务]
+         再验证执行权/取消/目标/模型 → 替换 pages/documents
+         触发器更新 FTS/vector → 更新来源设置与任务 completed
+       提交后发布事件和完成 promise
```

`enqueueRefreshJob`、`enqueueJobWithStoredOptions` 及替换路径都进入同一分支；恢复不是重新调用 enqueue 后生成另一个远程任务。`PipelineManager.start()` 先恢复 durable remote/import 任务并从普通版本恢复列表排除它们，再执行现有 interrupted jobs 策略。`interruptedJobs: leave` 和 read-only 不接管他人任务。

### 持久化、事务和取消

`collection_jobs` 保存稳定 job UUID、目标 version ID、库版本快照、原始来源/有效选项和指纹、阶段及状态、attempt UUID/次数、dispatch 意图、run ID/runAttempt/headSha、artifact ID/digest/expiresAt、最后错误及计数、取消时间、是否当前有效任务、执行租约及 revision。远程编号用经范围校验的整数，时间用 UTC；不保存下载签名 URL 或 GitHub token。

`collection_pages` 和 `collection_chunks` 以 job ID 关联，页面身份按规范化 URL 唯一；chunk 有固定顺序、metadata、可空 embedding BLOB 和生成模型身份。重放先校验整份产物，再清理并重建该 job 的暂存，按已有 representation 优先规则合并，不向目标表逐页重放。重复回调/下载不能追加出第二份 chunk。重新索引可按页面 checkpoint 复用已完成 embedding；若配置模型或维度已变，清除该暂存中的旧向量，用当前配置重建，发布前再次验证身份。

每个目标版本最多一个有效 managed job，由部分唯一索引及事务保证；进程内继续使用 `withVersionLock()`，跨进程使用数据库租约、heartbeat 和单调递增 revision。接管仅允许租约过期，任何进度写入、阶段变更、暂存写入及发布都校验 lease revision。版本现有 queued/running 状态仍阻止改名；新作业 claim 不得被旧作业的 late status 写回覆盖。

受控分支不在 QUEUED 时覆盖 `versions.source_url/scraper_options/indexed_at`，而是先存在 job 记录，发布时一起更新。既有内容查询不因任务处于 running/failed 而隐藏旧页面；用显式版本、版本自动选择和 FTS/vector 搜索测试这一点。失败消息与新任务进度从 durable job 投影，不把失败的采集设置写成已发布来源。持久化失败必须在执行 GitHub 副作用前失败，不能沿用当前状态更新只记录错误后继续的处理。

用户取消先在事务中记录 `cancelRequestedAt` 并撤销发布资格，再 abort 本机工作、尽力调用 GitHub cancel；取消请求与发布事务以数据库提交顺序决定先后：取消先提交则绝不能发布，发布先提交则任务已完成。远程取消接口不可达不影响本机的持久取消决定。删除版本先取消任务，tombstone/任务快照保留到迟到运行处理完；目标 FK 使用删除置空，不能因删除版本而丢失取消记录。新任务取代旧任务时同样撤销旧发布资格，旧导入不得重建被删除版本。

正常 shutdown 只释放执行租约及停止轮询，不设置用户取消；恢复取得新 revision 后继续原 run/产物。终态及 publication 标记与数据提交在同一事务完成，进程在提交后事件发送前退出也能据此返回完成。`clearCompletedJobs` 清理展示历史时不能删除仍有效的失败产物复用记录、取消 fencing 或尚待清理的运行关联。

### 下载与信任边界

只从配置仓库、已绑定 workflow/run/attempt 获取命名为 `docs-collection-<attemptId>` 的 artifact；校验 API 运行结论和 manifest 中的关联、指纹、兼容版本、完整结果与 digest，不只相信文件名。workflow artifact 列表、运行查询与取消接口均使用已持久编号，枚举必须分页。[运行查询和取消接口](https://docs.github.com/en/rest/actions/workflow-runs)。

artifact 下载 API 返回 302，签名 URL 一分钟有效；每次恢复重新向 GitHub 取地址，不持久化它。跟随到存储域时去除 Authorization，不向第三方存储转发 PAT。ZIP 仅接受两个固定普通文件，拒绝重复项、额外路径、绝对路径、`..`、symlink 和未知记录，不通过通用文档爬虫重新抓取产物。复用已安装 `yauzl` / archive reader 流式读取固定成员，暂存文件仅在应用私有目录内创建，不扩大用户文件访问权限。[artifact 下载响应](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact)。

默认资源预算：manifest 不超过 1 MiB、单行记录不超过 16 MiB、ZIP 不超过 512 MiB、解压总量不超过 2 GiB；边读边检查实际字节而非只信 ZIP header，超限报告产物过大并保旧。下载到临时文件，digest 和记录完整性检查成功后 rename 为可复用文件。`pagesIndexed` 是内容产出计数，不替代实际 distinct 页面数与完整性检查。上述预算属于第一期保护值，未做性能测量；通过夹具和大版本发布计时后再调整设计默认值，不增加用户配置面。

## Risks / Trade-offs

- [部署机仍需访问 GitHub API 和 artifact 存储域] → 启用前验证两段出站连通性；来源网络问题被隔离，但若交付通道本身不可达，显示等待/下载错误并恢复，不宣称已解决。
- [runner 也可能遭遇站点阻断] → 真实运行验收，永久失败明确显示；不承诺规避登录、限流或站点访问策略。
- [暂存与原子替换增加磁盘、WAL 和写锁成本] → 流式处理、页面级 embedding checkpoint、设置资源预算；大版本验收测量切换时间和峰值磁盘，不改成分批提交旧版本替换。
- [登录页面识别有歧义] → 仅根据认证状态或明确登录响应归类，未知错误保守不自动回退；用 403 登录、403 公共阻断、200 登录页与 429 challenge 夹具校验。
- [dispatch 响应丢失不能得到跨服务 exactly-once 保证] → 持久 attempt、精确 run-name 对账，未知时停止自动重发，任务 fencing 保证至多一次发布。
- [其他进行中的 embedding registry 和 Markdown alternate 变更] → 复用当前 `VectorIndex` 与 `url/contentUrl` 约定；本方案不改 provider registry 结构或网页表示选择策略，apply 合并后运行相应回归。
- [GitHub 托管保留策略与费用受仓库配置影响] → 部署说明核对 7 天保留和 Actions 用量；本计划不创建仓库、不购买资源、不包含长期备份。

## Migration Plan

1. 先发布 `collect` 协议、fixture 和 runner 工作流到受信任采集仓库默认分支及匹配发布 tag，action 沿用项目固定 SHA 的模式；部署机器尚未配置时行为保持原样。
2. 通过现有 `applyMigrations` 添加下一序号迁移（当前为 `021`；若已被其他变更占用，顺延）。仅创建新表/索引，不迁移、重写或重建已有正文、FTS 和向量表。现有版本无 job 记录，继续使用历史恢复规则；没有历史任务 backfill。
3. 部署消费端，在 worker 环境设置仓库、tag 和 PAT，验证 dispatch/查询/下载/取消权限及仓库 artifact 保留策略。文档说明精确配置、所需出站域和无 embedding secrets 的 runner 设置。
4. 用本机可达与确需 GitHub 的真实公开文档各一个覆盖 Web/MCP；在可控夹具验证失败、重启和取消，再启用日常任务。执行全套项目强制门禁和相关浏览器交互验证。
5. 回滚时先停止新任务接入，持久取消/处理现有 managed jobs，再移除远程配置；已发布内容和原表兼容旧版本，新增表可暂留。存在未处理 managed jobs 时不可直接用旧程序接管该数据库，否则其普通恢复可能误重采集；需要回退时先确认没有这类活动记录。无需反向删除用户文档或执行破坏性 down migration。
