# 文档缺少具体版本的根因诊断

核对时间：2026-12-28 16:17–16:24，Asia/Shanghai。范围为 Mac mini 已部署服务的只读库清单、版本匹配 API，以及当前工作区的采集入口、存储、展示和版本契约。此次不修改线上索引或应用逻辑。

## 结论

系统把 `version` 当成调用者提供的文档分组标签，而不是自动识别、验证过的软件发行版本。采集请求省略版本或提供空值时，后端保存空标签，列表显示 `unversioned`；系统不从文档 URL、页面正文或上游 release 自动补齐版本。时间戳和 `smoke-*` 则是既有验收使用的自定义标签。

这是版本标注流程与现有产品契约的限制，不能通过修改列表文案解决。没有发现页面隐藏已有标签，或现有迁移把非空版本清空的证据。补充历史追查已核对 11 个库的原始调用及返回任务 ID，确认由 Codex 在其他任务中通过 MCP 补库时省略 `version`；另外 4 个库尚缺原始调用证据。

## 线上清单

只读请求 `GET /docs-mcp/api/listLibraries` 返回 33 个库、33 个版本分组，与截图数量一致。

| 类别 | 数量 | 已存示例 |
| --- | ---: | --- |
| 空版本标签 | 15 | `react`、`playwright`、`typescript`、`cloudflare-wrangler` |
| 验收库标签 | 8 | `acceptance-*` 下的 `20261225t004906z`、`smoke-20261224` |
| 其余明确标签 | 10 | Python `3.9.7`、Tauri `2`、MCP `2025-11-25`、GitHub API `2026-03-10` |

排除 8 个验收库，25 个其余库中有 15 个未标版本，占 60%。列表的“33 versions”统计的是存储分组数量，不是识别成功的软件发行版本数量；日期形式的协议/API 版本标签也有实际含义，不要求所有标签都是 semver。

15 个空标签库为：`claude-code-plugins`、`cloudflare-workers`、`cloudflare-workers-limits`、`cloudflare-wrangler`、`floccus`、`git-http-protocol`、`git-remote`、`github-actions-self-hosted`、`github-git-authentication`、`openai-codex-app-server`、`openai-codex-config-schema`、`playwright`、`react`、`rustup`、`typescript`。

其中 Codex 的两个来源 URL 指向 GitHub `main`，React、Playwright 等记录的来源也没有固定发行标签。现有记录不足以反推出采集正文准确对应哪个发行版本，不能直接填入当前最新版本冒充已核实结果。

## 产生空版本的链路

1. [Web 表单](../../src/web/client/components/AddEditDocumentationDrawer.tsx)把 Version 标为 optional，初始值为空，提交 `trimmedVersion || undefined`；[MCP schema](../../src/mcp/mcpServer.ts)的 `version` 同样可选。[CLI](../../src/cli/commands/scrape.ts)也允许省略。
2. [ScrapeTool](../../src/tools/ScrapeTool.ts)调用共享的 [normalizeVersionLabel](../../src/store/types.ts)，只执行 `(version ?? "").trim().toLowerCase()`。
3. [PipelineManager](../../src/pipeline/PipelineManager.ts)在抓取之前按传入标签创建、预留版本；[DocumentStore](../../src/store/DocumentStore.ts)保存该标签。后续 [PipelineWorker](../../src/pipeline/PipelineWorker.ts)按已确定的 `versionId` 写入内容，不通过抓取正文重命名版本。
4. [列表格式化](../../src/web/client/pages/library-detail/format.ts)使用 `version || "unversioned"`。详情页同一空值却显示为 `Latest`；这一名称不能证明文档与上游最新发行版一致。
5. [版本规范](../../openspec/specs/version-resolution/spec.md)明确约定省略/空值代表 unversioned，其他标签仅去空白、转小写并原样保留。现有迁移 [002](../../db/migrations/002-normalize-library-table.sql)、[007](../../db/migrations/007-dedupe-unversioned-versions.sql)、[008](../../db/migrations/008-case-insensitive-names.sql)分别处理结构化、空标签去重和大小写，不将已有非空版本改成空值。

## 为什么采集请求没有传版本

继续检查本机 Codex 会话和归档会话的公开工具调用记录后，11 个库的 `scrape_docs` 参数确实没有 `version` 字段，并且服务返回了采集任务 ID。以下为部分直接证据，时间均为 Asia/Shanghai：

| 库 | 请求时间 | 返回任务 ID | 原始参数 |
| --- | --- | --- | --- |
| `claude-code-plugins` | 2026-12-28 11:37:02 | `4645d5ea-a844-4ee0-a76b-d2808b7fc9a0` | 有 `library/url/maxPages/maxDepth/replace`，没有 `version` |
| `cloudflare-wrangler` | 2026-12-24 12:01:26 | `0f303bf2-78f7-4ee0-8e84-0947cc890555` | 同上 |
| `floccus` | 2026-12-24 11:26:35 | `8a6bd623-4db4-4920-928e-c227c496e9d3` | 同上 |
| `cloudflare-workers` | 2026-12-25 14:33:46 | `123a54eb-8b0c-4d91-ade7-d080d2ee9d8b` | 同上 |
| `github-actions-self-hosted` | 2026-12-25 14:54:27 | `ee1fefbf-e7ac-4139-a081-6c9653ab2afc` | 同上 |

以 `claude-code-plugins` 为例，实际传给 `scrape_docs` 的参数是：

```json
{
  "library": "claude-code-plugins",
  "url": "https://code.claude.com/docs/en/plugins-reference",
  "maxPages": 5,
  "maxDepth": 0,
  "replace": false
}
```

线上 `getJobs` 对该任务返回 `version: null`、`scraperOptions.version: ""`、`status: "completed"`，与原始提交、返回任务 ID 和当前空标签一致。`cloudflare-workers`、`github-actions-self-hosted` 也能以同一任务 ID 在线核对。其余较早的任务 ID 来自历史请求的工具返回，不冒充当前仍保留的活动任务。

11 个已找到原始提交的库是：`claude-code-plugins`、`cloudflare-workers`、`cloudflare-workers-limits`、`cloudflare-wrangler`、`floccus`、`git-http-protocol`、`git-remote`、`github-actions-self-hosted`、`github-git-authentication`、`openai-codex-config-schema`、`rustup`。尚未找到原始提交的是 `react`、`typescript`、`playwright`、`openai-codex-app-server`，不能把前 11 个的调用证据直接套用到这 4 个库。

责任环节如下：

1. **补库调用层没有落实版本标注。** 历史助手在取得文档 URL 后发起采集，没有提交版本，也没有随请求记录“已核对但无法对应发行版本”的原因。当前全局 `agent-reference/library-docs.md` 的后台补库规则明确要求提供 `library`、`version`、`url`，并要求标签与来源对应。不能用“服务端允许省略”代替调用侧的版本核对。
2. **服务提供给助手的采集指引没有强化这一前置步骤。** [defaultInstructions](../../src/mcp/defaultInstructions.ts)只在搜索阶段提醒特定项目版本要传 `version`，采集段仅说明可以后台补库；[工具 schema](../../src/mcp/mcpServer.ts)只写 `Library version (optional).`。工具文案不足以引导助手区分“具体发行版本”“滚动来源”与“尚未核实”。
3. **接口将有意不设版本和意外漏传合并处理。** 校验允许省略，后端直接创建空标签，没有要求显式说明 unversioned 的理由。这让调用侧遗漏长期保留为正常的已索引库。

原始参数可以证明省略发生在请求发出之前；它不能证明每次省略的主观原因。来源为滚动页面或 GitHub `main` 时，确实不能凭空填写准确发行版本，但现有流程也没有记录这一判断。问题不应归因成“所有这些上游文档都没有版本”，也不应通过猜测当前版本来补齐。

脱敏后的 11 条原始参数、返回任务 ID、调用时间和会话文件定位保留在 `.cache/version-diagnosis-origin-evidence.json`；线上任务核对保留在 `.cache/version-diagnosis-origin-jobs.json`。这些证据不包含认证信息或模型私有推理。

## 时间戳标签的来源

[GitHub 回退验收](macmini-github-fallback-retest-20261225.md)明确使用 `acceptance-github-auto-openai@20261225t004906z`；[恢复验收](macmini-collection-recovery-fix-20261225.md)保留 `acceptance-recovery-*`；[OpenAI 初始验收](macmini-openai-acceptance-20261224.md)明确说明 `smoke-20261224` 是测试标签。这些记录解释了截图中的非发行版本标签，不是系统自动推断的软件版本。

线上 `acceptance-github-auto-openai` 当前指向 Python `3.9.7` 来源，也是[旧索引保护诊断](macmini-old-index-python-delivery-diagnosis-20261225.md)中复用验收库的结果，不能根据该库名称把内容当成 OpenAI 文档。

## 对查询的实际影响

线上只读 `findBestVersion` 返回：

| 请求 | HTTP | 结果 |
| --- | ---: | --- |
| `react@18.2.0` | 200 | `bestMatch: null, hasUnversioned: true` |
| `playwright@1.50.0` | 200 | `bestMatch: null, hasUnversioned: true` |
| `python@3.9.7` | 200 | `bestMatch: "3.9.7", hasUnversioned: false` |
| `acceptance-github-auto-python@3.9.7` | 500 | 无法解析为该软件版本；存储标签实际是时间戳 |

[SearchTool](../../src/tools/SearchTool.ts)在没有匹配标签而存在 unversioned 时继续搜索空版本分组。[MCP search_docs](../../src/mcp/mcpServer.ts)使用 `exactMatch: false`，返回正文和 URL，没有在响应正文中说明此次回退。因此，请求了具体版本不代表检索结果已经核实属于该版本。

## 验证与边界

最小复现使用实际 `ScrapeTool → PipelineManager → DocumentManagementService → SQLite`，仅在临时数据库排队，不启动抓取，不向线上提交任务。三个输入使用相同来源 `https://docs.python.org/release/3.9.7/library/base64.html`：

| 输入 version | 数据库存储 | 结果 |
| --- | --- | --- |
| 省略 | `""` | 已复现，即使 URL 明示版本也不补齐 |
| `3.9.7` | `3.9.7` | 对照通过 |
| `20261225T004906Z` | `20261225t004906z` | 对照通过，只做小写转换 |

复现命令为 `npx vite-node .cache/version-diagnosis-repro.ts`，本次运行前仅对该命令清空 `OPENAI_API_KEY`，确保临时库不启用 embedding。全部断言通过，临时数据库已删除。

另外尝试 `npx vitest run test/version-resolution-e2e.test.ts src/utils/version.test.ts src/store/types.test.ts src/tools/ScrapeTool.test.ts`。现有全局 setup 因 `dist` 较旧调用 `execFileSync("npm", ...)`，在本机 Windows 返回 `spawnSync npm ENOENT`，用例尚未执行；不能记为通过，也不据此认定应用构建本身失败。没有绕过该步骤或修改现有构建脚本。

本次原始只读清单、匹配结果、复现脚本和结果保留在工作区 `.cache/version-diagnosis-*`，不含认证信息。未执行全量测试、部署或历史采集审计。

## 建议

1. 对需要版本保证的补库，在采集前确认文档来源对应的 release、tag 或 API/协议版本，并显式提交 `version`。无法确认的来源继续标为未标版本，不能仅按采集日期或当前软件版本补标签。
2. 统一空版本的展示为“未标版本”，避免 `Latest` 暗示已核实上游最新版本；查询回退时返回实际标签与提示。
3. 将验收库从日常库列表中隔离或按明确清理范围处置；本次不删除既有验收证据。
4. 对现有 15 个库逐一核对来源和正文；仅有标签缺失且内容可核实时才补齐，否则从已确认的版本来源另建版本。若要增加自动识别，需要明确版本证据与冲突处理，不能只用 URL 中任意数字猜版本。
