# GitHub runner 步骤状态可行性复核

核实日期：2026-12-28（Asia/Shanghai）。本文复核 [任务进度设计中的 Q11](../concepts/job-progress-design.md) 所列 GitHub job/step 观测方案，补充官方依据与联网边界；通用持久进度基础设施正在实现，接入应复用该设计。

**结论：可以展示 GitHub 实际报告的 workflow run、job、step 状态，以及 runner 标识和步骤时间。网络不稳定时，只能诚实展示最后一次成功观测，不能保证持续更新，也不能把观测失败当作远程执行失败。** GitHub REST API 已提供所需字段，无需通过持续下载全文日志推测步骤。[S1]、[S2]

## 1. 证据范围与 API 版本

本次以 GitHub 官方 REST 文档的 `apiVersion=2026-03-10` 为依据，对应项目现有 `X-GitHub-Api-Version: 2026-03-10`。官方版本页列出该版本仍受支持；未显式传版本头的请求默认使用 `2022-11-28`，不能据此混用 dispatch 响应契约。官方还允许在支持版本中增加字段和枚举值，因此解析时宜保留未知原始状态，避免把新值误判为失败。[S3]

下文明确区分“官方事实”“本地检查结果”和“接入建议”。未访问真实仓库运行状态，未提交 dispatch，也未把文档示例当作当前任务数据。

## 2. 官方 API 已提供的观测能力

以下路径均以 `/repos/{owner}/{repo}` 为前缀。[S1]、[S2]

| 请求 | 官方响应中的相关字段 | 能回答的问题 |
| --- | --- | --- |
| `GET /actions/runs/{run_id}` | `id`、`run_attempt`、`status`、`conclusion`、`created_at`、`updated_at`、`run_started_at`、`html_url`、`jobs_url` | 哪个 run/attempt、GitHub 当前报告的整体状态、运行详情入口。 |
| `GET /actions/runs/{run_id}/attempts/{attempt_number}/jobs` | `total_count`、`jobs[]`；job 包含 `id`、`name`、`status`、`conclusion`、`started_at`、`completed_at`、`html_url`、`runner_id`、`runner_name`、`labels`、`steps[]` | 本次 attempt 有哪些 job、分配的 runner、各步骤状态。 |
| `GET /actions/jobs/{job_id}` | 单个 job 及同类 `steps[]`、runner、时间、状态字段 | 已知 job 身份后的定向刷新。 |
| 上述 job 的 `steps[]` | `number`、`name`、`status`、`conclusion`、`started_at`、`completed_at` | 正在执行、已完成、被跳过或失败的是哪个步骤。 |

attempt jobs 接口支持分页，默认每页 30 项、最多 100 项。当前单 job 的采集流程可以直接复用这一响应；只有确定需要定向刷新时再引入单 job GET，不必每轮两个接口都调用。[S2]

**接入建议：**用 `runId + runAttempt + jobId + step.number` 标识一次实际执行中的步骤，名称用于显示。重跑后分开保存 attempt，避免把前次失败步骤拼接进后一次执行。保留字段缺失和空值，runner 尚不可见时显示“尚未观测到 runner”，不伪造机器名或开始时间。

job 时间与 run 时间属于不同层级；run 的 `run_started_at` 不应替代指定采集 job 的 `started_at`。`runner_name`/`runner_id` 是 GitHub 报告的执行标识，不代表可以直连该机器、检查进程或读取 CPU 使用率。[S1]、[S2] 后半项是基于这些接口能力范围的限制判断。

## 3. 状态展示建议

GitHub 将 `status` 与 `conclusion` 分开；文档示例中的排队 run 是 `status: queued`、`conclusion: null`。run 查询还列出 `requested`、`waiting`、`pending` 等状态。[S1] 以下为本项目的展示建议，不是 GitHub 对业务采集阶段的额外保证。

| 成功观测到的事实 | 推荐展示 | 应保留的边界 |
| --- | --- | --- |
| dispatch 返回有效 run 身份，尚未读取状态 | 已提交 GitHub，等待首次状态 | 接收不等于 runner 已启动。 |
| run 为 `queued` / `requested` / `waiting` / `pending` | GitHub 排队中 / 请求中 / 等待中 / 待处理，同时保留原值 | 未知具体原因时不猜测额度、审批或机器资源。 |
| job 或 step 为 `in_progress` | GitHub 执行中，并展示真实步骤名 | “准备环境”“采集”“上传”应由实际步骤映射，不按 elapsed 推断。 |
| step 为 `completed` | 按其 `conclusion` 标记成功、失败、取消、超时或跳过 | 完成不自动等于成功；跳过不自动等于失败。 |
| run/job 为 `completed` 且 `conclusion: success` | GitHub 执行成功；继续显示本地下载、校验、导入阶段 | GitHub 成功不代表本地索引已发布。 |
| run/job 为 `completed` 且非成功 conclusion | 展示 GitHub 报告的真实结果 | 保留各步骤及产物校验结果，不能被“上传完成”覆盖。 |
| 未知状态或缺少步骤 | 显示原始状态 / 暂无步骤信息 | 不自行归入“采集中”或“失败”。 |
| 观测请求失败或超时 | 保留最后快照，叠加“状态更新中断”与最后观测时间 | 不修改远端 `status`/`conclusion`。 |

本地检查表明，现有 [collect-docs.yml](../../.github/workflows/collect-docs.yml) 把主要采集工作放在 `Collect on GitHub runner` 一个 step 内；上传步骤可在已有 manifest 时继续执行。因此步骤列表能区分环境准备、采集和上传，但上传成功本身不证明采集成功。

**明确限制：**上述结构化字段没有逐页计数、采集百分比、最近一次处理 URL 或业务心跳。持续 `in_progress` 只能说明最后观测时 GitHub 仍将该 step 标为运行中，不能证明采集器正在前进。[S2] 这是对响应字段范围的判断。需要逐页进度时必须另加 runner 内的业务观测协议，属于后续任务；本次不扩大到全文日志同步或逐页回调。

## 4. 断网、观测异常与提交确认

### 已知 run 的断网处理

GitHub-hosted runner 在 GitHub 提供的环境执行 job。[S4] 因此，在工作流不依赖部署机持续在线的前提下，本机到 GitHub 断网并不意味着远端执行已经停止；这是执行位置与观测通道分离的工程推论，不是对任意 workflow 可用性的保证。

建议复用已有 activity 字段，以 `remoteObservedAt` 表达快照的 `observedAt`，并保留 `observationError`。最低需要区分：

- **远端事实：**run/attempt/job/step 身份、原始状态与 conclusion、GitHub 时间、详情链接。
- **本地观测：**最后成功观测时间、最近观测错误、是否过期（`stale`）。run 与 jobs 分别刷新时，分别记录观测时间；run 查询成功不能替步骤快照刷新时间。
- **本地结果：**下载、校验、导入、发布是否完成，以及本地取消或等待期限是否到达。

成功获得有效响应后更新相应 `observedAt`；超时、TLS/连接错误、限流或鉴权错误只更新观测错误，保留原快照及原观测时间。界面可显示“最后观测：采集步骤执行中，已 N 秒未更新”。`stale` 的时间阈值属于产品策略，不是 GitHub 提供的状态；确认终态后停止轮询时，不应仅因时间流逝把终态变成“失联”。

重复观测同一 `in_progress` step 只证明又成功查询一次，不能刷新业务 `lastProgressAt` 或生成重复进展事件。run、job、step 可以分别过期；jobs 查询失败而 run 仍可读取时，应显示“步骤状态更新中断”，不能整体宣称与 GitHub 失联。

run 读取成功但 steps 读取失败时，保留已知 run 的新状态与 steps 的旧快照；steps 是补充观测，其失败不应阻断依靠 run 和产物仍可完成的既有路径。恢复联网后继续查询同一个 `runId`/attempt。已知 run 的断网不构成再次 dispatch 的理由；远端可能早已完成，重复提交会产生另一场执行。

### dispatch 尚未确认

官方 `2026-03-10` dispatch 文档列出的成功响应为 HTTP `200`，响应体含 `workflow_run_id`、`run_url`、`html_url`；工作流需要声明 `workflow_dispatch`。[S5] 最小方案直接持久化这个响应中的 run 身份，然后再查询状态。

如果 POST 已发出但响应在途中丢失，客户端只能知道“提交结果未知”，不能仅凭超时证明 GitHub 未受理。建议在发送前持久化关联 ID，通过 workflow input 传入并加入 `run-name`；官方支持 `run-name` 使用 `inputs` 上下文。[S6] 恢复时根据 workflow、事件、分支/时间范围查询候选运行，再核对关联标记；列表查询可按 `event`、`branch`、`created` 等缩小范围。[S1] 该过程是恢复建议，不是 API 自动提供的幂等键，也不能把“暂未查到”当作绝对未提交。尚未确认身份时显示“提交结果待确认”，不要无条件重试 POST。

## 5. 权限、轮询与请求成本

官方事实：上述 run/jobs 读取接口对 fine-grained PAT、GitHub App user/installation token 要求仓库 `Actions: read`；dispatch 要求 `Actions: write`。公开读取可匿名，私有仓库的 classic PAT/OAuth token 读取要求 `repo` scope，dispatch 的 classic token 也要求 `repo`。[S1]、[S2]、[S5] 实际授权应覆盖目标仓库，不应为了展示步骤额外要求 runner 管理权限。

官方普通个人认证额度通常为每小时 5,000 次；匿名公开读取为每 IP 每小时 60 次，另外还有 secondary rate limits；Actions 内的 `GITHUB_TOKEN` 通常为每仓库每小时 1,000 次，不能拿来套算部署机 PAT 的额度。[S7]

本地现有 run 轮询间隔为 10 秒。若每轮增加一次 jobs 请求，忽略请求耗时且不中断时，基础请求速率约为每活跃任务每小时 `360 + 360 = 720 GET`；这是本地设计的算术估计，不含失败重试、分页和产物元数据请求。应按 token 聚合所有活跃任务预算，不为每个前端观察者各开一套 GitHub 轮询。

官方建议优先 webhook；必须轮询时采用固定、必要的频率，若响应有 `x-poll-interval` 就遵守它。限流时遵守 `retry-after`；剩余额度为零时等到 `x-ratelimit-reset`；secondary limit 无明确等待头时至少等待一分钟并逐步退避。[S8] 接入建议沿用现有轮询，终态停止，对观测错误有界重试并退避，保留网络错误与业务失败的区别。

ETag 可作为第二步优化：若目标响应确实返回 `etag`，缓存其值，用 `If-None-Match` 请求；正确认证且得到 `304` 的请求不计 primary rate limit。[S8] 不预先断言每个 Actions endpoint 都支持相同行为；`304` 处理需要保留原 body，并可更新成功确认时间。它仍依赖网络，不提供离线实时状态，也不表示免除所有 secondary limit。

## 6. 纯出站部署与替代方案

| 方案 | 可行性与边界 | 本次建议 |
| --- | --- | --- |
| 部署机出站 REST 轮询 | 直接读取 run/jobs/steps；连不上时保留快照，恢复后补读。 | 最小方案，适合现有部署边界。 |
| GitHub `workflow_run` / `workflow_job` webhook | 官方提供 run/job 事件；GitHub 向配置 URL 发 HTTP 请求，接收方须能被送达。[S9]、[S10] | 有稳定接收入口时再评估；job 事件不自动变成业务逐页心跳。 |
| 公网接收端或可信 relay，部署机出站拉取 | 官方本地 webhook 示例使用代理转发；因此可由外部入口接收，再由本机出站获取。[S10] | 属于部署架构扩展。仅轮询外部 relay 仍会遇到本机到该入口失联。 |
| runner 上报业务进度 | 必须增加回调接收端或可拉取存储，以及关联、鉴权和去重协议。 | 后续确需逐页计数或心跳时另行设计。 |

官方 webhook 文档列出了签名头与 delivery ID。[S9] 如果后续采用 webhook，建议验证签名、按 delivery ID 去重、处理延迟/乱序，并保留 REST 对账。纯出站部署不能直接因为“改用 webhook”就获得 GitHub 到本机的可达路径；完全失联期间也没有方案能凭本地缓存得知新的远端事实。

## 7. 本地接入与最小改动

截至 2026-12-28 本次本地检查，[GitHubCollectionClient.waitForRun](../../src/pipeline/collection/GitHubCollectionClient.ts) 主要轮询 run；首次见到 `in_progress` 且未取得开始时间时，从 attempt jobs 读取采集 job 的 `started_at`，尚未生产完整 steps 快照。[PipelineWorker.collectRemote](../../src/pipeline/PipelineWorker.ts) 当前仅对 `queued` 使用 `waiting_github`，其他状态走 `github_collecting`，因此需要避免把 `requested`、`waiting`、`pending` 统一描述成正在采集。

通用 [JobProgressStore](../../src/store/JobProgressStore.ts)、[JobActivity 与 JobActivityUpdate](../../src/pipeline/types.ts) 中的 `remoteObservedAt`、`observationError`、`remoteStep` 等基础设施正在共享工作区实现，持久记录使用 [023-add-job-progress.sql](../../db/migrations/023-add-job-progress.sql)。这里以检查时的工作区为依据，不代表这些改动已经完成验证或部署。最小接入复用现有链路：

`GitHubCollectionClient → PipelineWorker → CollectionStore/JobProgressStore → PipelineManager → tRPC/EventBus → Web/MCP/CLI`

建议只补三项：

1. 在现有 run 观察过程中读取当前 attempt 的 job/steps，将实际字段转成 Q11 所需的展示快照，附 run/job 详情链接。
2. 通过现有持久进度与通知通道发布快照，分开保存远端观测时间和观测错误；执行身份保持独立，网络恢复继续使用原 run。
3. 展示原始等待状态、当前真实步骤、各步骤结果、最后观测时间与过期提示；steps 观测失败不改变既有 run/产物处理结果。

现有 `runnerStartedAt` 同时服务于 60 分钟执行超时检查；新增展示字段不能弱化或替换这条执行约束。业务无进展、观测失败与执行超时是三种不同证据，应分开表达。

ETag、webhook、relay 与业务心跳可独立后续评估。首版不需要重建进度体系或修改 runner 采集协议。

### 预计影响范围与验证

本次只新增研究文档；下表列出后续接入需要触达的调用链与验证，不表示已修改或已通过。

| 范围 | 现有位置 | 最小接入与检查 |
| --- | --- | --- |
| 远程状态生产 | [GitHubCollectionClient](../../src/pipeline/collection/GitHubCollectionClient.ts)、[PipelineWorker](../../src/pipeline/PipelineWorker.ts) | 解析同一 run attempt 的 job/steps，保留身份校验、runner 启动计时、未知状态和缺失字段；步骤观测失败与执行读取失败分开处理。 |
| 持久化及恢复 | [CollectionStore](../../src/store/CollectionStore.ts)、[JobProgressStore](../../src/store/JobProgressStore.ts)、[PipelineManager](../../src/pipeline/PipelineManager.ts)、[任务类型](../../src/pipeline/types.ts) | 复用正在实现的 activity 和时间线；区分各层观测时间，相同状态合并，重启后继续原 run，展示清理不删除执行身份。 |
| Web 与共享输出 | [JobCard](../../src/web/client/pages/jobs/JobCard.tsx)、[format](../../src/web/client/pages/jobs/format.ts)、[GetJobInfoTool](../../src/tools/GetJobInfoTool.ts)、[ListJobsTool](../../src/tools/ListJobsTool.ts)、[MCP](../../src/mcp/mcpServer.ts)、[CLI 跟随输出](../../src/cli/JobOutputFollower.ts) | 通过现有 tRPC/EventBus 统一展示快照；失败和历史任务也保留真实结果；前端不直接请求 GitHub，不接收 token。复用当前类型导出和序列化路径，不新增依赖或独立状态服务。 |
| workflow 与采集配置 | [collect-docs.yml](../../.github/workflows/collect-docs.yml)、[GitHub 交付协议](github-collection.md) | 补齐步骤名称属于可读性改进，不是读取步骤的前提；若修改 workflow，需要发布并切换实际配置的采集 tag，兼容旧 tag 的步骤名称。 |
| API、恢复与展示测试 | [GitHubCollectionClient.test.ts](../../src/pipeline/collection/GitHubCollectionClient.test.ts)、[JobCard.test.tsx](../../src/web/client/pages/jobs/JobCard.test.tsx)、[交付恢复 E2E](../../test/github-delivery-recovery-e2e.test.ts)、[采集 E2E](../../test/github-collection-e2e.test.ts) | 复用已有 mock/夹具，加入 steps 响应；覆盖等待、准备、采集、上传、终态、steps 单独超时、限流退避、同 run 恢复、不重复 dispatch，以及远端成功而本地未发布。按实际输出改动补充既有工具和 CLI 测试。 |

观察步骤通常只多一个 jobs GET；整体接入仍涉及生产、持久化、读取和展示，不能只改卡片文案。具体实现与正在推进的进度功能合并后再确定最终 diff。实现后按实际范围验证；推送前完成项目要求的 lint、清除 `.tsbuildinfo` 后的 typecheck 和测试，部署后再验收对应版本。

## 8. 实际核查与未完成项

- 已读取 research 技能和网络、文档查询规则；共享月度状态为 `2026-12`、`disabled`、`monthly_quota_exhausted`，未调用 Context7。
- 当前没有原生 `docs-mcp-server` 工具。安全读取全局配置后只发起一次有界 Streamable HTTP 握手（单请求超时 20 秒），以 `HttpRequestException` 失败，未取得 `tools/list`，未输出或写入认证信息。未对同一服务反复重连。
- 文档服务可用性和写工具能力未获确认，未提交后台补库，也没有采集任务 ID。当前依据来自直接读取的 GitHub 官方文档。
- 已使用网页工具核对本文官方页面、所列 API 版本与字段。没有调用真实账号的 Actions API，没有创建/取消 run，没有修改部署或实现代码。
- 本次为文档研究，验证限于来源、链接、内容与差异；没有执行功能测试，本文不声称已实现或已验证真实 runner 的端到端状态展示。

## 官方资料

- [S1]：Workflow runs，run 状态、时间、详情链接与筛选条件。
- [S2]：Workflow jobs，job、step、runner 字段与 attempt jobs 分页。
- [S3]：GitHub REST API 版本与兼容性。
- [S4]：GitHub-hosted runners 执行环境。
- [S5]：Workflow dispatch 请求与 `2026-03-10` 响应。
- [S6]：Workflow `run-name` 与 `inputs` 上下文。
- [S7]：REST API primary / secondary rate limits。
- [S8]：轮询、退避与条件请求最佳实践。
- [S9]：Webhook run/job 事件及交付请求头。
- [S10]：Webhook 接收端与本地转发示例。

[S1]: https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10 "Workflow runs：Get a workflow run / List workflow runs"
[S2]: https://docs.github.com/en/rest/actions/workflow-jobs?apiVersion=2026-03-10 "Workflow jobs：Get a job / List jobs for a workflow run attempt"
[S3]: https://docs.github.com/en/rest/about-the-rest-api/api-versions "GitHub REST API versions"
[S4]: https://docs.github.com/en/actions/concepts/runners/github-hosted-runners "GitHub-hosted runners"
[S5]: https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event "Create a workflow dispatch event"
[S6]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#run-name "Workflow syntax：run-name"
[S7]: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api "REST API rate limits"
[S8]: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api "REST API best practices：polling / rate limits / conditional requests"
[S9]: https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_job "Webhook events and payloads：workflow_job / workflow_run / delivery headers"
[S10]: https://docs.github.com/en/webhooks/using-webhooks/handling-webhook-deliveries "Handling webhook deliveries"
