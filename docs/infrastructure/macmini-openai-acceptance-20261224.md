# Mac mini v4.0.0：OpenAI 文档采集实测

测试日期：2026-12-24，时间采用 UTC+08:00。结果：**自动回退整链路受阻；同一来源的独立 GitHub runner 采集通过。**

本次通过已部署服务的真实 MCP 发起任务，使用独立测试库，限制一页和零层深度，不修改服务器配置，不覆盖已有库。测试过程没有使用本地模拟响应。

| 检查 | 实际结果 |
| --- | --- |
| Mac mini 版本、写入能力 | MCP 握手及系统状态均为 4.0.0；12 个工具可用，readOnly=false，worker=embedded |
| 已有内容回归 | python@3.9.7 的 b64encode 搜索和原页面阅读通过 |
| Mac mini 请求 OpenAI | 403，约 11.65 秒后 failed |
| 自动 GitHub 调度 | 未触发；多次按 Mac mini jobId 查询均无关联 run |
| 失败任务查询 | search_docs 无结果，list_pages 无页面，没有新文档发布 |
| 独立 GitHub runner 诊断 | success，取得真实 OpenAI 技术文档 |
| 诊断产物校验 | ZIP 摘要、请求指纹、run/attempt/SHA、payload 摘要及 collection v1 校验通过 |
| 自动下载至 Mac mini、embedding、发布和查询 | 被前置配置问题阻塞，未验收 |

## 自动化执行过程

1. 从本机 Codex 配置读取既有 MCP 地址及认证头，在内存中使用认证头。对已获授权的 macmini:8443 入口跳过证书校验，每次 HTTP 请求总期限为 20 秒；不向其他域名转发认证头。
2. 执行 MCP initialize、notifications/initialized、tools/list、list_libraries；读取 Web 使用的 getSystemHealth 和 getJobs。实际服务为 4.0.0，Web/MCP/API/worker 全部启用。embedding 配置为 openai 兼容 provider、docs-bge-m3；这是配置快照，不代表此次已经生成向量。
3. 通过 MCP scrape_docs 提交以下参数。smoke-20261224 是测试版本标签，不是 OpenAI 产品版本。

   ```json
   {
     "library": "acceptance-openai-20261224",
     "version": "smoke-20261224",
     "url": "https://platform.openai.com/docs/guides/text",
     "maxPages": 1,
     "maxDepth": 0
   }
   ```

4. 记录真实 jobId cfee1124-4517-4e13-9864-792ee10fd076。任务从 21:14:58.916 运行至 21:15:10.566，最终 failed，错误原文为：

   ```text
   Browser navigation to https://platform.openai.com/docs/guides/text returned status 403
   ```

5. 用 Web 同一 getJob 接口读取详细状态，任务不含 collection phase、attempt 或 importProgress。通过 GitHub API 按此 jobId 查找 collect-docs.yml 的运行，结果为空。对该库执行 search_docs 和 list_pages，分别返回无搜索结果和无页面。
6. 执行既有 python@3.9.7 的搜索及阅读回归，两者通过。该检查验证已有文档仍可读取，不代表此次新文档索引通过。
7. 为区分来源问题和消费端问题，额外调度一次独立 GitHub runner 诊断。它使用新的 jobId 和 diagnostic-openai-runner-only 库名，不与 Mac mini 失败任务关联，也不导入该任务的数据库。
8. 诊断使用 collect-docs.yml、固定 tag collection-v1-20261224.1、源码 SHA c2e6a26de8292a6b2f60501a275d47d4fa8dc2de。GitHub-hosted ubuntu-latest 上的 Collect on GitHub runner 步骤实际执行 collect，运行成功。
9. 从 GitHub 下载诊断 artifact ZIP，不通用解压。先检查 GitHub ZIP SHA-256 和大小，再复用项目 validateCollectionArtifact、readCollectionPages 校验 v1 协议、请求指纹、完整性、运行身份及页面记录。
10. 校验结果为 complete：页面跳转至 https://developers.openai.com/api/docs/guides/text，标题 Text generation | OpenAI API，1 页、6 chunks、正文 9146 字符，包含 Responses API 技术内容。

## 运行与产物标识

| 字段 | 值 |
| --- | --- |
| Mac mini jobId | cfee1124-4517-4e13-9864-792ee10fd076 |
| 独立诊断 jobId | a27a82f9-b46c-4e0e-800b-dbb1f8840b17 |
| 独立诊断 attemptId | 9040d604-6c9e-49d5-949f-8db7b367b12b |
| GitHub run | 51593007153 |
| GitHub collect job | 159462743093 |
| Artifact ID | 17770996337 |
| Artifact 名称 | docs-collection-9040d604-6c9e-49d5-949f-8db7b367b12b |
| ZIP 大小 | 4502 bytes |
| ZIP SHA-256 | 856ab67c7b59016d3259bcabd4ebb93daf9c22db19b11eedac97b8edf28e9688 |
| Payload 大小 | 10287 bytes |
| Payload SHA-256 | 6d1582b45aef94b3316f6a4b74f3a05a678e58759893b15871313e06c20bcfb2 |
| Artifact 过期时间 | 2026-12-31 21:18:22 UTC+08:00 |

运行链接：https://github.com/DXShelley/docs-mcp-server/actions/runs/51593007153 。采集 producerVersion 为 3.7.1，消费端为 4.0.0，通过 collection v1 协议兼容。

## 当前阻塞与继续方式

根据本次任务没有 collection 状态、没有 dispatch，结合 PipelineManager.collectionState 和 getGitHubCollectionConfig 的实现，优先判断为实际服务进程没有有效启用 githubCollection.repository/ref。此结论是行为与源码交叉判断；尚未读取部署机器的实际环境或配置文件，也需排除启动了旧构建产物的可能。

已尝试本机现有 SSH macmini 别名，免密认证返回 Permission denied (publickey,password,keyboard-interactive)。没有尝试密码登录，没有修改远端环境、网络或服务。

实际服务进程需要具备以下配置；token 只放在既有 secret 管理或服务环境中，不发送给聊天或提交到 Git。

```text
DOCS_MCP_GITHUB_COLLECTION_REPOSITORY=DXShelley/docs-mcp-server
DOCS_MCP_GITHUB_COLLECTION_REF=collection-v1-20261224.1
DOCS_MCP_GITHUB_COLLECTION_TOKEN=<专用 fine-grained PAT，目标仓库 Actions: write>
```

按现有部署方式使配置生效后，重新发起测试采集，继续核对同一 Mac mini jobId 的真实 GitHub run、downloading/importing/publishing/completed，再用 search_docs 和 read_page 验证来源与版本。单独 SSH shell 的 export 不保证服务进程读取配置。

## 可复核的自动化文件

- [测试脚本](../../.cache/macmini-openai-acceptance.mjs)：preflight、submit、status、github、baseline、failed-query、dispatch-runner、diagnostic-status、verify。
- [机器可读验收摘要](macmini-openai-acceptance-evidence.json)：通过本地断言核对两个任务身份和实际结论，不包含认证凭据。
- [完整脱敏事件](../../.cache/macmini-openai-acceptance-20261224/evidence.json)：MCP 发现、系统状态、请求参数、任务状态和 GitHub 状态快照。
- [独立产物校验脚本](../../.cache/validate-openai-runner-artifact.ts)：复用项目生产校验器，使用断言验证下载和正文。
- [独立产物校验结果](../../.cache/macmini-openai-acceptance-20261224/diagnostic-artifact-validation.json)。
- [下载的 ZIP](../../.cache/macmini-openai-acceptance-20261224/diagnostic-runner-artifact.zip)。

在 Windows 项目目录中，可重复执行以下只读复核命令。submit 和 dispatch-runner 对已有任务有防重复保护；不删除历史证据以绕过保护。

```powershell
node .cache/macmini-openai-acceptance.mjs status
node .cache/macmini-openai-acceptance.mjs github
node .cache/macmini-openai-acceptance.mjs baseline
node .cache/macmini-openai-acceptance.mjs diagnostic-status
npx --no-install vite-node .cache/validate-openai-runner-artifact.ts
```

本次只新增测试脚本和验收记录，不改产品逻辑。未运行开发全量测试；脚本执行了语法检查、JSON/SSE 解析和认证脱敏断言，产物校验实际通过。OpenSpec 任务 8.2 仍保持未完成。

未检查 Web UI 浏览器交互、自动导入后的 embedding、失败更新保旧、取消和重启恢复。本次测试库保留用于后续复测；GitHub 诊断成功不代表 Mac mini 自动交付通过。
