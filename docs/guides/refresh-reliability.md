# 刷新、自动新鲜度与保旧发布

本项目把一个文档库的一个明确版本作为发布单位。HTTP(S)、认证来源、GitHub、本地文件、目录和归档都先写候选暂存，索引及检查完成后在 SQLite 同一事务替换正文、FTS、向量和批次状态。查询始终读取已发布内容；失败、取消、采集不完整或异常缩水均保留原内容。

```mermaid
flowchart LR
  Query[助手查询] --> Published[已发布批次]
  Query -->|到期时后台排队| Queue[单 worker 队列]
  Timer[启动补排和心跳检查] --> Queue
  Manual[Web MCP CLI] --> Queue
  Queue --> Crawl[重新发现入口并检查已有页]
  Crawl --> Stage[候选正文及向量暂存]
  Stage --> Check{完整且质量通过}
  Check -->|通过| Commit[SQLite 原子发布]
  Commit --> Published
  Check -->|不通过| Keep[保留已发布内容]
  Check -->|完整但缩水| Approval[指定候选人工批准]
  Approval --> Check
```

## 自动更新策略

新版本和迁移的存量版本默认 `manual`。系统不根据 `latest`、版本号或 URL 猜测策略。

| 策略 | 检查规则 |
| --- | --- |
| `manual` | 仅显式刷新 |
| `fixed` | 固定历史版本，仅显式刷新 |
| `tracking` | 最近 14 天查询过的版本每 6 小时检查，其余每 24 小时检查 |

活跃版本超过 24 小时、低频版本超过 7 天没有成功验证时显示超期。检查时间、验证时间和发布时间各自独立；内容完全未变化时更新验证时间及 HTTP validators，保留原批次与发布时间。队列积压、访问限制和模型故障可能使目标超期，这些间隔不构成时效 SLA。

Web 库详情的 **Freshness** 面板设置策略、查看时间和批次，并显式恢复暂停。短命 CLI 不持续执行定时调度；自动更新需要常驻 server 或 worker。

```powershell
# 从本地构建启动常驻服务
node dist/index.js --host 127.0.0.1

# 其他入口连接同一常驻服务的 API
node dist/index.js refresh react --mode tracking --server-url http://127.0.0.1:6280/api
node dist/index.js refresh react --server-url http://127.0.0.1:6280/api
node dist/index.js refresh react --mode tracking --resume --server-url http://127.0.0.1:6280/api

# 有明确文档版本时附加 --version；不指定版本表示未版本化桶
node dist/index.js refresh react --version 19 --mode fixed --server-url http://127.0.0.1:6280/api
```

同一数据库只允许一个采集 worker，任务并发与页面并发都为 1。第二个本地 worker 明确报错；它的 Web、MCP 和 CLI 入口使用 `--server-url` 转发。同库同版本、相同配置的活动请求复用任务，不同配置返回冲突；显式取消后才能提交另一配置。

MCP 使用现有 `refresh_version` 设置策略或恢复：

```json
{"library":"react","mode":"tracking"}
```

```json
{"library":"react","mode":"tracking","resume":true}
```

## 完整性与缩水确认

采集重新获取入口以发现新增链接，其他已知页继续使用条件请求。入口自身的 304 不代表全库不变。`maxPages` 耗尽且仍有待处理项时，候选不发布；提高上限或缩小来源范围后重新采集。

完整候选与已发布基线比较，计入复用的未变化页面。非空正文页数下降 **超过 20%**，或正文字符总量下降 **超过 30%**，会产生 `SHRINKAGE`。恰好等于门槛不拦截；小库采用同样规则。chunk 数量只作诊断。全空候选不能发布，首次采集同样必须非空。

Web 的失败任务卡显示前后页数、字符量和候选期限。检查内容后选择 **Approve this candidate**，并确认对话框。MCP 先用 `get_job_info` 读取 `quality.fingerprint`，再提交：

```json
{"library":"react","approveJobId":"<job-id>","fingerprint":"<quality.fingerprint>"}
```

CLI 使用 `--approve-job <job-id> --fingerprint <quality.fingerprint>`。批准只重新排队该候选；通过最终检查才发布。内容、发布基线或有效期限改变后需要重新检查。批准不能绕过完整性、向量完整性、全空、磁盘或租约校验，也不代表自动更新的暂停已解除。直接再次刷新会重新检查来源，不自动批准缩水。

## 失败、恢复与资源

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Collecting
  Collecting --> Indexing
  Indexing --> Publishing
  Publishing --> Completed
  Collecting --> KeptPublished: 失败或取消
  Indexing --> KeptPublished: 失败
  Publishing --> KeptPublished: 检查不通过
  KeptPublished --> Queued: 有界重试或显式重试
  KeptPublished --> Paused: 永久错误或重试用尽
  Paused --> Queued: 修复并显式恢复
```

自动更新的临时故障最多追加 3 次执行，分别等待 15 分钟、1 小时和 6 小时；计数和下次时间保存于 SQLite，重启不重置。每次自动执行最多 2 小时，接管沿用已记录的开始时间；排队时间不计入。认证、权限、策略拒绝、根 404、坏协议或产物摘要不符立即暂停。人工取消自动任务同样暂停，查询和定时检查不能解除。

同库只允许一个采集 worker。租约持有者记录本机、进程命名空间、PID 和随机身份；确认同一作用域中的进程已经退出后，可提前接管其全局 worker 租约，兼容 MCP SDK 的短命 stdio 探测进程。活进程、权限不足、其他作用域或旧格式身份继续等待租约过期；任务自身的执行令牌和发布校验继续生效。

`retryCount` 记录当前失败周期内已失败的执行次数，包含首次执行；首次失败为 1，三次追加执行均失败后为 4 并暂停。它不表示已经额外执行了四次重试。

失败的导入优先复用仍有效的采集产物和已完成索引，避免重复 embedding。缩水需要重新检查来源或批准指定候选。每版本只保留一个可恢复候选，最长 7 天；远程 artifact 的原期限更早时取更早值。任务身份、取消记录和租约信息继续保留。

候选正文、元数据及向量采用全局 10 GiB 软预算；空闲磁盘至少保留 5 GiB，发布前再预留候选与基线估算事务空间。运行中持续检查，资源不足保旧。数据库、WAL、下载 ZIP、备份、运行时和模型文件需要另算；删除暂存行不会立即缩小 SQLite 文件。迁移前自动创建并验证一致备份；只有元数据的迁移不触发全库 VACUUM。

这项改动沿用当前 embedding 模型、维度、批量和限流，没有新增生成式模型或 GPU 要求。未配置模型时使用 FTS；启用向量时，查询 embedding 失败可明确标记 `fts-fallback`，候选发布不能带缺失向量。

`auto` 模式在本地浏览器无法启动或可选渲染超时时，只有已获取的 HTML 包含可用静态正文才继续处理。空应用壳、加载占位或认证页面仍使候选失败；明确的访问策略和认证错误不降为警告。`playwright` 模式要求渲染成功。

## 读取与运维边界

每次 `search_docs` 的命中、上下文和批次元数据来自同一读取视图，外部 embedding 调用不持有 SQLite 事务。`read_page`、`list_pages` 也返回批次与新鲜度信息。MCP 文本和 `_meta` 同时提供可识别状态；独立工具调用允许切换批次，失效页面引用要求重新列举。

```mermaid
sequenceDiagram
  participant A as 助手
  participant Q as 检索及上下文
  participant W as 采集 worker
  A->>Q: 查询
  Q->>Q: 请求 query embedding
  Q->>Q: 短事务捕获批次 A 的命中及页面 chunks
  W->>W: 原子发布批次 B
  Q-->>A: 批次 A 的完整响应及元数据
  A->>Q: 下一次工具调用
  Q-->>A: 批次 B 的完整响应及元数据
```

成功发布后不额外保留上一完整批次。发布后的回退依靠数据库备份，可能影响其他库及备份之后的更新。体量门槛不证明语义正确、文档官方性或全站覆盖；小幅累计缩水仍可能通过。

性能复现命令为 `npm run evaluate:refresh`。它使用仓库已有离线 embedding 夹具，构建 1000 页、10000 chunks、1536 维真实 SQLite 向量及 FTS 索引，记录更新前、更新中和更新后的延迟及资源。它不测真实模型推理、浏览器采集或网络 SLA；实际结果见 [验收报告](../infrastructure/refresh-reliability-acceptance.md)。
