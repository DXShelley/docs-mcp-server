# Mac mini OpenAI 文档回退修复验收

2026-12-24，修复提交 `9d740afe2393c50ab7187ee46a6a26df7ec4f426` 在 Mac mini 通过一次真实的 MCP 采集、自动 GitHub 回退、产物交付、本机索引、发布和查询验收。

服务由 `com.dxshelley.docs-mcp-local` 管理，运行目录为 `/opt/storage/samsung/docs-mcp-local/releases/v4.0.0-run-title-9d740afe2393`。用户为 Node 授予 macOS 磁盘访问权限后，服务重启并返回 HTTP 200。部署前的数据库和启动配置备份、旧版本目录均保留。

## 修复行为

GitHub 新建 run 的 `display_title` 可暂时为工作流默认名称。已绑定 run ID、其他身份字段匹配、仍未结束且标题为默认名称时，客户端每十秒重新查询同一 run，最多等待两分钟；只有完整身份通过校验的运行才返回后续流程。其他身份错误、终态标题错误及等待超时仍失败，不重复 dispatch。

## 真实验收

- 原始 URL：`https://platform.openai.com/docs/guides/text`。
- 参数：`maxPages=1`、`maxDepth=0`，文档库 `acceptance-openai-title-fix`，版本 `20261224t142712z`。
- Mac mini 任务：`50c37f2b-494e-4c15-b8d1-5ff3070caa39`。
- GitHub run：[51604601227](https://github.com/DXShelley/docs-mcp-server/actions/runs/51604601227)，固定 tag `collection-v1-20261224.1`，仅一个远程 attempt、一个匹配的运行。
- 开始：`2026-12-24T14:27:12.857000+00:00`；完成：`2026-12-24T14:28:44.315000+00:00`；总耗时约 91.458 秒。

| 验证步骤 | 实际结果 |
| --- | --- |
| MCP 初始化 | 4.0.0，成功提交任务 |
| 本机来源访问 | 403，`PUBLIC_FORBIDDEN` |
| 自动回退 | 触发原任务绑定的 GitHub run，成功完成 |
| ZIP 摘要 | 本机文件 SHA-256 与 GitHub artifact digest 一致 |
| collection v1 | manifest 为 `complete`，来源和 run/attempt 绑定通过 |
| 本机导入与发布 | 1 页、6 个分块，任务 completed，持久化 publishedAt |
| 本机向量生成 | 6/6 分块有向量，每个 4096 字节，服务模型 `openai:docs-bge-m3` |
| OpenAI 搜索、阅读 | 均通过 MCP 成功返回正文 |
| 已有 Python 3.9.7 base64 搜索、阅读 | 均通过 |

来源页面重定向后的入库 URL 是 `https://developers.openai.com/api/docs/guides/text`。页面阅读使用该规范 URL，原始来源 URL 在采集请求和 manifest 中保留。

ZIP SHA-256：`sha256:8968661240c8cd816347851ba4bd69e2f9961e8790dbc2842b78c8f872abf91a`。

## 自动检查与范围

`lint`、清除增量缓存后的 `typecheck` 和生产构建通过。GitHub client 与共享管线两个相关测试文件共 77 项通过，覆盖标题延迟、两分钟超时、取消、真实身份错误及后续导入发布。原始完整响应回放通过：首次默认标题后等待更新，仍绑定原 run，不 dispatch 新运行。

全量测试为 2044 项通过、4 项失败、3 项 skipped、3 项 todo。四项失败位于 `src/pipeline/PipelineClient.test.ts`，表现为超时；其中一项在未修改的部署基线上独立重现。本次不声明全量测试全部通过。测试进程清除外部 OpenAI 地址并使用本机已安装的 Chromium。

本次真实验收走本机 loopback MCP，查询会使用部署进程现有的 embedding 配置。`https://macmini:8443/docs-mcp/` 未携带凭据请求返回 401；跨机器认证访问未重复验收。本次记录覆盖 MCP 单页自动回退链路，不扩展为 Web UI 或批量采集验收。

结构化证据见 [JSON](macmini-openai-title-fix-evidence-20261224.json)。测试库保留供复核。
