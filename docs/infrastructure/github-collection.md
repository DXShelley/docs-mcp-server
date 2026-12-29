# GitHub 采集与交付协议

当前源码版本为 `4.0.0`；已验收采集 tag 为 `collection-v1-20261224.1`。[验收记录](github-collection-acceptance.md)说明真实 runner、本地测试、资源测量和待完成的目标环境验证。

`collect` 在 GitHub-hosted runner 获取、解析和分块公开文档，输出 collection v1 文件。它不打开数据库，不初始化 embedding，不向部署机器提交采集任务。现有 `worker` 和 `--server-url` 使用另一种模式：采集仍在 worker 所在机器执行。

HTTP(S) 替换和刷新通过共享 `PipelineManager` 登记持久任务。本机第一次采集先写暂存，刷新从已发布页面快照开始；旧正文和来源设置持续可查询。完整性检查和本机索引全部成功后，事务一次发布目标版本。普通 claim/reject/replace 策略继续生效，拒绝新请求不会取消已有任务；接受替换时，旧 managed 任务先失去发布资格。未配置 GitHub、来源带自定义请求头或 URL 凭据、私有地址以及 `clean=false` 的 HTTP(S) 更新也采用仅本机暂存；它们不调度 GitHub。追加从快照开始，恢复时仍只采集追加来源。headers 保留在私有任务选项中，不进入可分发请求、公开任务状态或事件。本地文件和包来源继续使用原流程。

本机终局错误全部属于允许回退的来源访问失败时，`PipelineWorker` 丢弃本次本机暂存，保存原请求的远程 attempt，再调度固定工作流。GitHub 按原来源和规范化选项无条件完整采集；产物通过完整校验后进入暂存，部署机器使用现有 embedding 配置完成索引并原子发布。原始页面 URL、`contentUrl`、库和版本持续保留；GitHub 只收到白名单选项和公开网络策略。导入时再次核对原成功运行、产物有效性和本地文件，已删除或过期的 GitHub 产物不能通过本地副本继续导入。

导入失败后，通过现有 Web 刷新入口或 MCP `refresh_version` 重试。相同来源、库版本、规范化设置和采集仓库/tag 匹配时，新导入任务引用原成功产物；它不重新访问来源，也不 dispatch 新运行。修改采集设置后按新请求采集。首次发现产物过期的重试返回 `ARTIFACT_EXPIRED`，即使本地 ZIP 仍在也不导入；用户再执行一次显式刷新才授权新采集。失败请求的设置保存在任务中，发布前不覆盖版本原来源；重试使用该失败请求的快照。

自定义请求头、URL 凭据或常见凭据查询参数、本地文件、私有 IP/本地域名、`clean=false` 和使用隐式 GitHub 认证的来源不进入第一期回退。入口不增加 DNS 预检，避免在本机 DNS 故障时阻止提交；runner 对公开主机重新解析并执行网络策略。现有远程 worker 仍执行同一套共享入口，GitHub 配置位于处理任务的 worker。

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

`GitHubCollectionClient` 先绑定固定 workflow、原 job/attempt、tag、run ID、run attempt 和 head SHA，再分页寻找唯一的 `docs-collection-<attemptId>`。下载前重新读取产物元数据；404、410、`expired` 或有效期已过均报告 `ARTIFACT_EXPIRED`。有效期取 GitHub `expires_at`、记录的完成时间加七天与 manifest 完成时间加七天的最早值，本地副本不能延长它。

每次下载重新从 GitHub API 获取签名 URL。API 请求携带专用 token；进入 GitHub artifact 存储域后的请求和后续重定向不携带 Authorization。下载有十分钟总期限和三十秒无数据期限，先写私有 `.part` 文件，按实际字节检查 ZIP 上限、GitHub 大小和可用的 ZIP SHA-256，再执行完整 collection v1 校验，最后原子更名。失败删除临时文件并保留已有副本。协议兼容性以 v1 schema 为准，producer 版本记录在验证后的 checkpoint；已明确固定 producer 时另行核对该版本。

重试分为三种范围：

- 单次采集内部的页面请求沿用采集器的有限重试。
- 部署机器的 GitHub 查询、取消和下载最多尝试三次，退避至少一秒、两秒，并尊重 `Retry-After` 和限额重置时间；它们始终使用原 run 或 artifact，不增加采集 attempt。dispatch POST 不自动重发，提交结果不明时只对账原 attempt。
- 已结束的远程采集仅在 DNS、连接、超时或明确的 runner 临时失败时允许一次新的采集 attempt；总数最多两个。GitHub 上仍出现 403、challenge、429、认证、解析、协议或配置错误时不自动重采集。下载、embedding 和索引失败恢复原结果，不占用这个预算。

普通轮询间隔为十秒。六十分钟期限从 `collect` job 的实际 `started_at` 起算，排队时间和本机导入不计入；到期请求取消原运行，再按采集重试预算处理。API 暂时不可达时不能据此创建新的远程运行。

GitHub 刚创建 run 时，`display_title` 可能暂时为工作流名称，随后才更新为包含 job ID 和 attempt ID 的动态标题。对于已绑定 run ID、其他身份字段匹配且仍未结束的运行，客户端每十秒重新查询同一 run，最多等待两分钟；标题通过完整校验前不返回可导入结果。其他身份字段错误、非默认标题错误和终态标题错误立即失败，等待超时不重新 dispatch。

## 采集仓库安装

仓库默认分支和受保护的发布 tag 都包含 `.github/workflows/collect-docs.yml` 及同版本 `collect` 源码。GitHub 只有在默认分支已有工作流时才接受该 workflow 的 dispatch；指定 ref 使用发布 tag，不能使用浮动的 `main` 或 `@latest` 生产包。tag 的保护由仓库管理员在 ruleset 中配置，防止部署后被改指。

runner 使用 `ubuntu-latest` 和 Node 22，依次执行 `npm ci`、`npm run build`、安装匹配 Playwright 的 Chromium 及系统依赖，再执行 `node dist/index.js collect --request-file collection-request.json --output-dir collection-output`。采集子进程只继承 PATH、HOME 和运行关联信息；不配置 embedding secrets 或部署机器 API。公共 GitHub 来源同样不解析环境 token 或本机 `gh` 登录状态。

工作流 job 执行上限 60 分钟，队列时间不计入。完成后上传 `docs-collection-<attemptId>`，保留 7 天；仓库和组织的 artifact 保留策略需要允许该期限。工作流自身仅有 `contents: read`，checkout 不持久保存凭据。部署机器后续通过出站访问 GitHub API 及 artifact 存储域取得文件，不需要入站回调端口。

安装验收在 GitHub 执行实际公开文档请求，记录 run ID、源码 tag/head SHA、原 `sourceUrl`、manifest 结果和 digest 校验。通过本地 `collect` 测试不等于已通过 runner 验收；独立 runner 验收也不代替目标部署环境中自动调度、交付、暂存和发布的整链路验收。

安装顺序：

1. 将采集 CLI 和工作流合并至默认分支，运行仓库 CI。
2. 在仓库 Rulesets 为发布 tag 启用更新和删除限制，再从通过 CI 的提交创建该 tag。tag 包含与默认分支兼容的工作流和 CLI。
3. 使用 collection v1 请求触发 `collect-docs.yml`，dispatch 的 `ref` 指向该 tag。工作流在 GitHub-hosted runner 构建、安装 Chromium 并执行采集。
4. 下载该 run 的 `docs-collection-<attemptId>`，校验完整 manifest、原 URL、请求指纹、run/attempt/head SHA、页面记录和 digest，并确认 `expires_at` 对应七天保留期。

2026-12-24 的[真实 runner 证据](github-collection-runner-evidence.json)记录仓库 `DXShelley/docs-mcp-server`、受保护 tag `collection-v1-20261224.1`、run `51557141297`。Playwright 从 Python 3.9.7 的公开 `base64` 文档取得 1 页、4 个分块，结果为 `complete`；下载后的 collection v1 校验及 GitHub ZIP digest 校验均通过。该记录验收独立采集和文件交付，自动回退及本机索引仍由后续阶段验收。

## 恢复、取消与回滚

根入口在刷新时返回 404 同样使更新失败，已发布内容继续可检索。已有文档的版本不能被空集合覆盖：没有可用分块的新集合以 `EMPTY_COLLECTION` 失败，正文、向量和原设置保留。明确清空文档使用删除版本入口；成功采集中的已确认子页删除仍在发布时生效。

下载字节数少于 GitHub 声明值时，客户端将其作为交付中断处理，每轮最多尝试三次，每次取得新的签名 URL 并使用独立临时文件。任务最多进行三轮交付尝试，轮间至少等待三十秒，已耗尽的轮数持久化以便重启后继续计数；三轮耗尽后保留旧索引并允许人工重试。产物元数据、签名地址 API 和导入时重新校验或补下载都纳入交付预算。完整长度的摘要错误、大小越界和协议或请求关联错误仍严格拒绝，不降级校验。等待远程运行时的生命周期 API 暂时不可用仍沿用等待策略，不因此重新 dispatch。

对成功远程 run 的下载失败进行重试时，刷新创建新的本机任务，复用原 run、原请求关联与 artifact，不重新抓取网站；尚未取得产物元数据时也复用已确认成功的原 run。有效期、来源指纹和仓库/tag 必须匹配；源采集本身失败、产物过期或请求设置变化时需要重新采集。界面区分 Retry download、Retry import 和 Collect again，并在确认旧索引存在时说明其仍可搜索和阅读。

处理任务的服务启动时先接管未取消的远程运行、下载和导入，再处理普通 interrupted jobs。远程恢复不依赖 `--resume`；一次性 CLI 和只读服务不接管其他任务。相同 job ID、attempt 和原 run 持续可查询。API 暂时断连保留最后阶段和脱敏诊断，至少三十秒后重试，遵守 GitHub 的更长退避；恢复连接不 dispatch 新采集。

执行权存储为 owner、到期时间和 revision。心跳续租；另一进程仅在无 owner 或租约到期后接管，每次暂存、checkpoint 和发布事务重新校验执行权。索引按页保留 checkpoint；相同模型和维度恢复已完成页，模型变化重新索引。正常 shutdown 释放租约并中止本机执行，保留任务、产物和 checkpoint，不标记用户取消。发布和 durable completed 同事务提交，发布后通知丢失不重写文档。

用户取消先提交取消决定并撤销发布资格，然后才中止本机执行和尽力取消 GitHub。取消 API 失败不撤销本机决定，服务恢复后继续尽力取消原运行。目标删除留下取消 tombstone；接受替换撤销旧任务发布资格。取消事务先提交时，迟到结果不能写入；发布事务先提交时，后续取消保留已完成状态。

`clearCompletedJobs` 仅隐藏终态展示，按 job ID 查询、失败产物复用和取消 fencing 继续有效。服务启动和随后每分钟清理终态暂存及无引用、过期的本机 ZIP、孤儿 `.part`；文件至少静置一分钟且不属于活动任务才删除。有效失败导入的暂存与产物保留，同一 ZIP 被另一有效导入引用时保留。清理只扫描应用私有 `collections/` 的受控文件名，不按数据库中的任意路径执行删除。导入每次即时检查七天有效期，周期清理间隔不延长有效期。

启用前备份数据库，并为旧正文、暂存、向量和 WAL 留足磁盘。磁盘或事务错误使导入失败，旧版本持续可检索；系统不降级为分批覆盖。回滚程序前停止任务处理进程，取消或完成全部活动 managed jobs，确认没有运行中的租约，备份数据库后再操作。旧程序不了解 managed jobs、暂存和取消 fencing，不能在存在活动 managed jobs 的数据库上恢复写入；仅更换二进制不构成安全回滚。

Web 的任务卡片和 MCP `get_job_info`、`list_jobs` 使用相同 durable 状态，包含 `phase`、远程 `attempt`、本机 `importProgress` 和脱敏 `failure`。GitHub 采集中不虚构页数或百分比；本机索引达到页数总量仍显示等待发布。导入失败的 Retry 走刷新入口复用有效产物；`ARTIFACT_EXPIRED` 显示 Collect again，下一次显式刷新授权重新采集。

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
