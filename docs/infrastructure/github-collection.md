# GitHub 采集与交付协议

`collect` 在 GitHub-hosted runner 获取、解析和分块公开文档，输出 collection v1 文件。它不打开数据库，不初始化 embedding，不向部署机器提交采集任务。现有 `worker` 和 `--server-url` 使用另一种模式：采集仍在 worker 所在机器执行。

## collection v1

请求使用 `schemaVersion: 1`，包含 `jobId`、`attemptId`、`library`、`version`、`sourceUrl`、`options` 和 `networkPolicy`。未知字段、未知版本、非公开 HTTP(S) URL、URL 用户凭据和超出 48 KiB 的请求被拒绝。

`options` 白名单为 `maxPages`、`maxDepth`、`scope`、`followRedirects`、`maxConcurrency`、`scrapeMode`、`preserveHashes`、`includePatterns`、`excludePatterns` 和 `excludeSelectors`。所有默认值在部署机器归一化。`networkPolicy` 保留网络 allowlist；runner 始终拒绝私有、回环和特殊用途地址，禁止无效 TLS 证书，不接收本机文件 roots。请求不携带 headers、Cookie、signal、initialQueue、数据库 ID 或 embedding 配置。

产物 ZIP 恰好包含两个普通文件：

| 文件 | 内容 |
| --- | --- |
| `manifest.json` | 协议和 producer 版本、请求/库版本关联、原始来源、设置指纹、GitHub run ID/attempt/head SHA、开始结束时间、完整性和终局失败、payload 记录数/字节数/SHA-256 |
| `pages.ndjson` | 一行一个页面事件，保留 `url`、`contentUrl`、深度、标题、MIME、ETag、Last-Modified、附加表示标记及已有 `Chunk` 的正文、types、section |

设置指纹是规范化请求中除 `jobId`、`attemptId` 外各字段的 SHA-256。它标识相同来源、目标及设置；manifest 同时校验原 job/attempt 和实际运行身份。`url` 是页面身份，`contentUrl` 是实际获取内容的位置，两者不使用产物下载地址替代。空页使用空 chunks；同一页面的多个表示保留事件顺序，由存储层复用既有 Markdown 优先规则。

只有正常耗尽范围或达到原页面/深度限制，且终局失败为空，结果才是 `complete`。低于普通采集失败率阈值的错误仍使交付不完整。子页面 404、明确排除和不可处理内容不算缺页；入口 404 且无替代种子仍失败。失败或取消产物不用于发布。

读入时先扫描整份产物并检查关联、UTF-8、JSON schema、digest、字节数及记录数，再允许进入暂存。未知成员、重复成员、路径、symlink、加密成员及截断的 NDJSON 均被拒绝，不使用通用解压路径写文件。限制为 manifest 1 MiB、单行 16 MiB、ZIP 512 MiB、解压总量 2 GiB；解压过程还检查实际字节。

协议夹具位于 `test/fixtures/github-collection/`，校验代码位于 `src/pipeline/collection/`。

## 采集仓库安装

仓库默认分支和受保护的发布 tag 都包含 `.github/workflows/collect-docs.yml` 及同版本 `collect` 源码。GitHub 只有在默认分支已有工作流时才接受该 workflow 的 dispatch；指定 ref 使用发布 tag，不能使用浮动的 `main` 或 `@latest` 生产包。tag 的保护由仓库管理员在 ruleset 中配置，防止部署后被改指。

runner 使用 `ubuntu-latest` 和 Node 22，依次执行 `npm ci`、`npm run build`、安装匹配 Playwright 的 Chromium 及系统依赖，再执行 `node dist/index.js collect --request-file collection-request.json --output-dir collection-output`。采集子进程只继承 PATH、HOME 和运行关联信息；不配置 embedding secrets 或部署机器 API。公共 GitHub 来源同样不解析环境 token 或本机 `gh` 登录状态。

工作流 job 执行上限 60 分钟，队列时间不计入。完成后上传 `docs-collection-<attemptId>`，保留 7 天；仓库和组织的 artifact 保留策略需要允许该期限。工作流自身仅有 `contents: read`，checkout 不持久保存凭据。部署机器后续通过出站访问 GitHub API 及 artifact 存储域取得文件，不需要入站回调端口。

安装验收在 GitHub 执行实际公开文档请求，记录 run ID、源码 tag/head SHA、原 `sourceUrl`、manifest 结果和 digest 校验。通过本地 `collect` 测试不等于已通过 runner 验收；服务端自动调度、交付、暂存和发布还需按 OpenSpec 后续任务实现并验收。

## 失败分类

| 来源依据 | code | GitHub 回退 |
| --- | --- | --- |
| DNS cause code | `DNS` | 允许 |
| 连接 cause code | `CONNECTION` | 允许 |
| 网络超时 cause code | `TIMEOUT` | 允许 |
| 公共页面 403 | `PUBLIC_FORBIDDEN` | 允许 |
| 已识别反爬响应 | `CHALLENGE` | 允许 |
| 401 或明确密码登录表单 | `AUTH_REQUIRED` | 禁止，优先于 403 |
| 429，包括 challenge | `RATE_LIMITED` | 禁止，优先于 challenge |
| 入口 404 | `NOT_FOUND` | 禁止 |
| 解析失败 | `PARSE` | 禁止 |
| 访问策略拒绝 | `POLICY` | 禁止 |
| TLS、浏览器运行时及无结构化依据的异常 | `UNKNOWN` | 禁止 |

混合失败中存在任一不可回退原因时，整次采集不回退。路由依据结构化 HTTP 状态、网络 cause code 和采集完整性，错误消息中的关键词不决定路由。对外错误仅返回 code、stage、retryable、HTTP 状态和固定说明，不包含凭据、正文或内部路径。
