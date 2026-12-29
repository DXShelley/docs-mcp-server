# Mac mini GitHub 自动回退复测

验收日期：2026-12-25，Asia/Shanghai。当前运行修复提交 `9d740afe2393c50ab7187ee46a6a26df7ec4f426`，服务版本 `4.0.0`。本轮通过真实 MCP 请求自动提交新任务，持续观察服务的持久化状态，并在发布后执行搜索、页面阅读及已有文档回归。

## 结论

OpenAI 文档的自动 GitHub 回退及后续导入、向量生成、发布、查询通过。另加的 Python 本机成功路径对照失败，原因是浏览器导航超时后任务分类为 `PARSE`；本轮不将该对照计为通过。已有 Python 文档的搜索、阅读仍通过。

## OpenAI 自动回退

- 请求 URL：`https://platform.openai.com/docs/guides/text`。
- 文档库：`acceptance-github-auto-openai`；版本：`20261225t004906z`；限制：`maxPages=1`、`maxDepth=0`。
- MCP 任务：`d49bc3de-2671-4022-80d5-7fc04cdee9a0`。
- 自动 GitHub run：[51696822929](https://github.com/DXShelley/docs-mcp-server/actions/runs/51696822929)，固定 tag `collection-v1-20261224.1`，仅一个 attempt，最近运行列表中只有一个匹配该任务的 run。
- 开始：`2026-12-25T00:49:06.425000+00:00`；完成：`2026-12-25T00:51:06.998000+00:00`；耗时约 120.573 秒。

| 检查项 | 结果 |
| --- | --- |
| MCP 握手与任务提交 | 成功，服务 4.0.0 |
| 本机访问 | 403，`PUBLIC_FORBIDDEN` |
| GitHub 调度 | 服务自动 dispatch，原任务绑定的 run 成功 |
| 标题与运行绑定 | 未出现原有标题校验失败，完整任务成功结束 |
| ZIP 摘要 | SHA-256 与 GitHub artifact digest 相同 |
| collection v1 | manifest 为 `complete`，协议版本 1 |
| 本机导入、发布 | completed，publishedAt 已持久化，1 页、6 分块 |
| 本机向量生成 | 6/6 分块，向量每块 4096 字节 |
| OpenAI 搜索、阅读 | 均通过 |
| 已有 Python 3.9.7 base64 搜索、阅读 | 均通过 |

入库规范 URL 为 `https://developers.openai.com/api/docs/guides/text`，请求和 manifest 保留原始来源 URL。ZIP 摘要为 `sha256:2482bb47e6067a0ef2e55b6f0b9401b3793c34b33279f33932982e52f7a68b45`；核验对象为 application downloaded ZIP。

## Python 本机重新采集对照

- URL：`https://docs.python.org/release/3.9.7/library/base64.html`。
- 独立测试任务：`26b45651-5556-4b7b-b0e6-2292f512d651`，文档库 `acceptance-github-auto-python`。
- 实际结果：failed，错误分类 `PARSE`，未创建 GitHub attempt，未发布页面。
- 服务日志：`Playwright failed to render ... TimeoutError: page.goto: Timeout 30000ms exceeded`，等待条件为 `load`。

初始双来源编排脚本因此返回非零。随后继续自动跟踪原 OpenAI 任务至完成，没有重新提交 OpenAI 任务，也没有手工 dispatch 独立 runner。既定策略禁止 `PARSE` 触发 GitHub 回退；本次记录该次分类与行为，不进一步判断浏览器超时的根因或分类是否需要调整。

## 范围与复核

本轮验收使用 Mac mini 本机 loopback Streamable HTTP MCP；不将结果扩展为 Web UI 或跨机器认证访问验收。测试文档库均保留，既有 Python 文档未被替换。

原始自动化脚本和过程记录位于 `/var/folders/v4/tghlx1zj31121ls7_3d5h28m0000gn/T/macmini-github-fallback-retest-nd8fov59`。结构化摘要见 [JSON](macmini-github-fallback-retest-20261225.json)。此前修复验收见 [2026-12-24 记录](macmini-openai-title-fix-acceptance-20261224.md)。
