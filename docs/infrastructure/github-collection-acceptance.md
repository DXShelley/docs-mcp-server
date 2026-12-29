# GitHub 采集验收记录

记录日期：2026-12-24。依据为[需求基线](../github-remote-crawling-requirements.md)与 [OpenSpec 任务](../../openspec/changes/add-github-scrape-fallback/tasks.md)。

## 版本与证据边界

消费端交付版本为 `4.0.0`。采集端使用已发布、受保护的 `collection-v1-20261224.1`，源码 SHA 为 `c2e6a26de8292a6b2f60501a275d47d4fa8dc2de`，producer 为 `3.7.1`。两者通过 `schemaVersion: 1` 交付；producer 用于记录来源，协议校验、请求指纹、run/attempt/head SHA 和 artifact 关联决定是否允许导入。消费端不以旧采集端 CI 作为通过依据。

- [真实 runner](github-collection-runner-evidence.json)：run `51557141297`、job `159343043824` 在 GitHub-hosted runner 使用 Playwright 请求 Python 3.9.7 的公开 base64 文档，生成 1 页、4 chunks；ZIP、payload digest、原 URL 和正文校验通过。
- [本地测试摘要](github-collection-test-evidence.json)：真实数据库、ZIP、管线、暂存、embedding 调用与发布；GitHub API 与来源使用 MSW 夹具。403/429 浏览器响应在 `BrowserFetcher.fetch` 边界提供 typed error。
- [浏览器检查](github-collection-ui-evidence.json)：本地实际应用及受控任务响应，桌面 `1440×1000`、移动 `390×844`；不包含真实 GitHub 调度。
- [资源测量](github-collection-resource-evidence.json)：合成库的本地 SQLite 暂存与原子发布。

用户于 2026-12-24 确认暂不部署，由其在 Mac mini 拉取后重新部署。任务 8.2 保留未完成：本机可达和确需 GitHub 的两个真实来源、Web UI/MCP 发起、自动调度与交付、本机索引及查询的目标环境整链路均未验收。独立 runner、本地夹具和浏览器检查不能代替该项。

后续部署记录：[Mac mini OpenAI 文档回退修复验收](macmini-openai-title-fix-acceptance-20261224.md)验证修复提交 `9d740afe` 的一次真实 MCP 单页链路。本机 403 后自动触发 run `51604601227`，产物交付、1 页 6 分块导入、全部分块向量生成、发布及 OpenAI/Python 查询均通过。该记录补充上述首次交付的证据，不将任务 8.2 的双入口及全部来源范围标记为已完成。

2026-12-25 的[独立自动复测](macmini-github-fallback-retest-20261225.md)再次验证 OpenAI MCP 任务的完整自动回退，run `51696822929` 成功，1 页 6 分块及其向量发布后可检索、阅读。新增的 Python 本机重新采集对照因浏览器导航超时、分类 `PARSE` 而失败，未触发回退；已有 Python 文档查询仍通过，失败对照单独保留在复测记录中。

同日的[旧索引、Python 与网络交付联合诊断](macmini-old-index-python-delivery-diagnosis-20261225.md)进一步区分“GitHub 采集回退”和“更新失败时旧版继续服务”。真机失败替换保留旧正文、向量和查询；隔离测试发现普通 refresh 的 404 可成功发布空集合、短下载正常 EOF 不会自动恢复、auto 渲染超时升级致命 PARSE 三个边界问题。API 503、明确断连及下载空闲超时后的原 run 恢复通过；该记录给出诊断与建议，未部署这些边界问题的修复。

## AC-01 至 AC-11

表中“通过”仅指所列本地测试或独立 runner 检查。涉及部署环境的剩余范围统一见任务 8.2。测试源码位于仓库 `src/` 与 `test/`。

| 需求 | 已执行证据 | 结果与边界 |
| --- | --- | --- |
| AC-01 本机成功 | `github-collection-e2e.test.ts`：`publishes a complete local collection without contacting GitHub` | 通过；正文可检索，GitHub 调用为空。 |
| AC-02 自动远程回退 | 同文件：`replaces the whole version after a child access failure without publishing local partial content`；`GitHubCollectionClient.test.ts` 的 dispatch、丢响应对账和重复运行；真实 run `51557141297` | 自动交付本地通过、runner 独立采集通过；目标链路尚未验收。 |
| AC-03 本机生成索引 | `collect.test.ts`：CLI 不打开数据库/backend、不连接 embedding；GitHub collection E2E：`embeds returned chunks on the deployment process while preserving source and version`；`DocumentStore.test.ts` 的 checkpoint、模型/维度变化、无向量用例 | 通过；部署进程调用 embedding，runner 请求不含本机密钥。 |
| AC-04 来源和版本保留 | GitHub collection E2E 的 URL/contentUrl、Markdown validator、hash route、stored-options；`version-publication-e2e.test.ts` 的显式及自动版本查询 | 通过；原 URL/表示/库版本保留，新版本发布前不进入自动选择。 |
| AC-05 更新与失败保旧 | `DocumentStore.test.ts`：删除旧内容后的事务失败回滚、发布重放、完整性拒绝、`resolves an existing version without superseding its active collection`；GitHub collection partial failure；publication E2E 的发布前后读取与删除 | 通过；正文/FTS/vector/来源/completed 一致，无关版本不变。低于普通失败率阈值的少量错误仍禁止发布。 |
| AC-06 不应回退的错误 | `failures.test.ts`、`BaseScraperStrategy.test.ts`、`WebScraperStrategy.test.ts`；GitHub collection E2E 的 429、认证、本地文件、追加与敏感 query | 通过；混合/不明错误保守拒绝，子页面 404 不增加失败率，入口 404 失败，解析/索引错误不 dispatch。 |
| AC-07 时限与一次重试 | GitHub client 的实际 runner 开始时间、排队不占 60 分钟、startup/timeout 一次重试、Retry-After、有界 API 重试；`workflow.test.ts` | 通过；API/下载/embedding 失败不占采集 attempt。60 分钟路径使用 fake time。 |
| AC-08 重启与网络恢复 | `job-recovery-e2e.test.ts` 的 16 项 managed recovery；`CollectionStore.test.ts` 双连接租约与旧 owner fencing；GitHub client 丢 run ID 对账 | 通过；原 job/run、checkpoint 恢复，正常 stop 不取消。focused run 跳过原有 Windows 跨进程 interrupted-job 5 项。 |
| AC-09 取消与迟到结果 | recovery：取消 API 失败后重启、两种取消/发布提交顺序、过期执行者拒写；CollectionStore：删除 tombstone、隐藏历史后的 fencing；DocumentStore：取消后拒绝暂存 | 通过；先持久 fence，再 abort/尽力远程取消，迟到结果不发布。 |
| AC-10 复用与过期 | GitHub collection：导入失败复用、设置变化重采、过期第一次失败/再次显式刷新；GitHub client：404/410、过期副本、截断和签名地址刷新；recovery 清理用例 | 通过；本地副本不延长七天期限，历史清理不破坏有效产物复用。 |
| AC-11 双入口阶段 | `GetJobInfoTool.test.ts`、`ListJobsTool.test.ts`、tRPC/router、PipelineClient 字段转发；`JobCard.test.tsx`；桌面/移动浏览器 | 本地通过；六阶段、断连、pending publication、Retry import/Collect again/Cancel。真实双入口待验收。 |

## 验证结果

Windows 10.0.19045 x64，Node `v24.19.0`。测试前执行 `npm run build`，避免 Windows 测试 global setup 的 `npm` spawn `ENOENT`。本地管线浏览器通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 使用已安装 Chrome；部分历史 helper 固定使用 Playwright Chromium，不受该设置影响。

| 检查 | 实际结果 |
| --- | --- |
| `npm run lint` | 通过。 |
| 删除 `.tsbuildinfo` 后 `npm run typecheck` | 通过。 |
| `npm run build` | 通过。 |
| 17 个相关测试文件 | 407 passed、5 skipped、0 failed；包含 17 项 GitHub collection E2E、5 项 publication E2E、16 项 managed recovery、47 项 GitHub client。 |
| `npm test` 最终全量 | 已执行，未通过；199 files：174 passed、22 failed、3 skipped；1940 passed、75 failed、23 skipped、3 todo。 |
| 较早全量记录 | 修复前 1970 passed、48 failed、19 skipped、3 todo，摘要单独保留，不作为最终结果。 |
| 修复后 focused 回归 | 版本解析误取消任务和 429 浏览器夹具隔离修复后，17 文件 407 项通过；这些 407 项在最终全量中也全部通过。 |
| 原有 PipelineClient worker 4 项 | 干净基线与当前工作树均复现：3 个 timeout、1 个 job not found。 |
| `openspec validate add-github-scrape-fallback --strict` | 通过。 |

全量其他失败包含缺少测试专用 Chromium、Windows file URL/path/symlink/gitignore 差异、临时目录 `EPERM`、CLI/worker 与 setup timeout；最终复跑还出现 MCP stdio、read-only 和 telemetry 的子进程失败。未逐项基线复现，不能全部断言为既有问题。失败文件、断言及后续覆盖关系见测试摘要。普通来源/fetcher 的通过结果来自全量报告。本次消费端 Linux CI 以本次 PR checks 为准，旧 SHA `c2e6a26d` 的 CI `51554073336` 仅覆盖采集端。

focused 命令：

```powershell
npx vitest run src/store/DocumentStore.test.ts test/github-collection-e2e.test.ts src/store/CollectionStore.test.ts test/version-publication-e2e.test.ts test/job-recovery-e2e.test.ts src/pipeline/collection/GitHubCollectionClient.test.ts src/tools/GetJobInfoTool.test.ts src/tools/ListJobsTool.test.ts src/web/client/pages/jobs/JobCard.test.tsx src/pipeline/PipelineManager.test.ts src/pipeline/trpc/router.test.ts src/store/DocumentManagementService.test.ts src/store/applyMigrations.test.ts src/utils/config.test.ts src/pipeline/collection/types.test.ts src/pipeline/collection/artifact.test.ts test/refresh-pipeline-e2e.test.ts --testNamePattern='^(?!Interrupted jobs on a shared store)'
```

## 资源与发布限制

合成库 1000 页、8000 chunks、正文约 `17,128,000` bytes，FTS5 启用、embedding 禁用。本地 SSD 测得数据库峰值 `101,994,496` bytes、WAL 峰值 `70,336,672` bytes，含 SHM 的 SQLite 目录峰值 `172,495,008` bytes，进程 RSS 峰值 `744,448,000` bytes；同步发布 `4621.6309 ms`。发布前旧文可查询，发布后页数及 durable completed 断言通过。

测量与全量测试并行，不是隔离性能基准；未包含 artifact ZIP，未测生产语料、Mac mini 或向量启用后的峰值。同步发布约 4.6 秒占用写锁和该进程事件循环。发布保持单事务，不以分批覆盖降级。目标机器需为旧内容、暂存、向量和 WAL 留足空间，并按[部署说明](github-collection.md)升级与回滚。
