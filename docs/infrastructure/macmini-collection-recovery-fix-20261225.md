# Mac mini 更新保护与交付恢复修复

本轮实现以 [诊断记录](macmini-old-index-python-delivery-diagnosis-20261225.md) 为依据。历史诊断描述保留原测试时点的行为；当前行为以本记录及源码为准。

## 实现

- HTTP(S) 替换和刷新先暂存，失败保留旧正文、FTS、向量和来源设置。根 404 失败；已有可检索正文时，空集合以 `EMPTY_COLLECTION` 拒绝发布。其他页面仍有正文时，正常空页和已确认子页删除仍可发布；原本为空的版本允许 304 刷新。显式清空使用删除版本入口。
- 未配置 GitHub、带 headers 或 URL 凭据、私有地址和追加模式的 HTTP(S) 更新使用仅本机暂存。追加复制旧快照，服务恢复时只采集追加来源。认证头保留在私有状态，不进入公开 job、任务列表或事件。本地文件和包来源的原流程不在本轮原子保护范围内。
- `auto` 使用 `domcontentloaded` 和有界后续等待。只有结构化渲染超时可降为 warning，且原始 HTML 必须有可提取正文；空壳、Loading、纯图片和认证页面拒绝降级。未知导航异常、认证、限流和访问策略错误仍失败；真实浏览器中被策略阻止的主页面导航优先报告策略错误。显式 `playwright` 保持严格。
- 短 ZIP 的正常 EOF 与断连同属可重试交付错误。每轮最多三次，最多三轮耗尽预算，使用新签名地址及独立 `.part`；元数据 API 和导入时补下载同样计数。完整坏摘要、越界和协议错误仍拒绝。人工重试复用成功 run，即使尚无 artifact 元数据也不重复采集。
- 任务卡区分下载、导入和重新采集，并根据实际旧分块是否存在提示可否继续检索。最近成功发布时间尚未增加专门展示字段。

## 代码审查

以 `358e3aaa` 为固定基线，分别按仓库规范和诊断需求审查。复审发现并修正：公开 headers 泄漏、带凭据 URL 绕过保护、追加恢复被当作刷新、导入阶段补下载绕过预算。真实 Chromium 回归还发现并修正主页面策略拒绝未被保留。两条审查轴最终均无剩余阻塞问题。

## 自动验证

使用 Node.js `22.23.2`，清除 TypeScript 增量缓存，隔离外部 OpenAI 配置，复用本机既有 Chromium。

- `npm run lint`、`npm run typecheck`、`npm run build` 通过。
- `npm test -- --exclude src/pipeline/PipelineClient.test.ts`：200 个文件、2060 项通过；3 skip、3 todo。
- `PipelineClient` 的 14 项单元用例另行通过；worker 集成组的 4 项 30 秒超时在既有基线已存在。本轮全量运行仍复现这些超时，因此不声称整个 `npm test` 全绿。
- 新故障回归覆盖 API 503、流重置、空闲超时、短 EOF、耗尽预算、原 run 人工恢复、缺失本地 ZIP、无 GitHub 配置、认证来源和追加任务恢复。原失败复现转绿；完整摘要不符仍不重试。

## 真机部署与 MCP 验收

2026-12-25 以代码提交 `5ab71053d253` 构建并部署至 `/opt/storage/samsung/docs-mcp-local/releases/v4.0.0-recovery-5ab71053d253`。数据库使用 SQLite backup API 备份；启动配置先复制到带时间戳的私有临时目录。launchd 重启后健康检查通过，进程工作目录与新 release 一致。

`macmini` 能解析，但服务的 `6280` 仅监听 `127.0.0.1`，不是局域网端口；验收通过同机回环 MCP 完成，没有改写服务访问域名或监听地址。公网/跨机认证未在本轮复测。

| 检查 | 结果 |
| --- | --- |
| Python 新采集 | 任务 `208e566d-c2c7-48f7-a066-57273c8020f5`：本机来源请求 `TIMEOUT` 后自动触发 GitHub run `51713856354`；完成下载、导入与发布，1 页、4 分块、4 向量；搜索、阅读和默认版本查询通过 |
| 更新失败保留旧版 | 任务 `8ce4479c-f791-4123-b079-8116452942fc` 更新到不存在的 Python 页面，以 `NOT_FOUND`/404 失败，不触发 runner；16 个采样中旧页面、正文/向量及配置摘要完全一致，指定版本和默认版本查询、阅读持续通过，任务提示旧文档仍可用 |
| OpenAI 自动回退 | 任务 `5b66b928-60d2-4b65-8bd0-b0e4492fb7eb`：本机来源拒绝访问后自动触发 GitHub run `51714186306`；完成产物下载校验、本机导入与发布，1 页、6 分块、6 向量；指定版本和默认版本搜索及阅读通过 |

OpenAI 请求来源为 `https://platform.openai.com/docs/guides/text`，实际页面重定向至 `https://developers.openai.com/api/docs/guides/text`。验收脚本最初使用旧地址读取，被正确提示页面不存在；改用实际存储 URL 后通过。版本来源设置仍保留原请求 URL，验收没有重新采集来规避该断言。

Python 本轮真实失败属于来源请求超时，未复现历史的渲染 `PARSE`；可选渲染超时降级通过受控回归和真实 Chromium 策略测试验证。真实 GitHub 交付成功；503、断流、短 EOF、空闲超时等网络恢复由隔离故障注入覆盖，生产服务不注入断网，也不据此推定全部历史网络错误已归因。

两个独立验收库保留：`acceptance-recovery-python@20261225t030159z`、`acceptance-recovery-openai@20261225t030159z`。验收后无活动 collection jobs。机器可读的任务、run、摘要和查询证据见 [JSON](macmini-collection-recovery-fix-20261225.json)。

## 再次部署

2026-12-25 11:15（Asia/Shanghai）按用户要求重新构建并部署提交 `cb15f539d8f6`，release 为 `/opt/storage/samsung/docs-mcp-local/releases/v4.0.0-redeploy-cb15f539d8f6`，继续包含修复提交 `5ab71053`。启动配置及数据库在重启前备份；launchd 启动的新进程工作目录与该 release 一致。

HTTP 健康检查返回 200，MCP 握手返回 `4.0.0`，12 个工具发现正常。Python 和 OpenAI 的默认版本搜索、指定版本阅读均通过；两个验收库的正文、元数据和向量摘要在重启前后一致。数据库继续保留 30 个库、30 个版本、36 页、657 个分块和 657 个向量，无活动采集任务。本次不重复触发 GitHub 抓取。部署回执见 [JSON](macmini-collection-redeploy-20261225.json)。
