# Mac mini 旧版兜底、Python 渲染及 GitHub 交付联合诊断

日期：2026-12-25，Asia/Shanghai。部署提交为 `9d740afe`。本轮核对相关源码与部署版本一致，通过真实 MCP 更新及隔离故障注入验证。业务代码与服务配置均保持原样，本记录给出诊断和修复建议。

## 结论

旧索引在普通更新失败和可重试交付错误中得到保留，但不能将“旧版兜底”判定为所有场景均通过。普通 refresh 的 404 删除语义允许发布空集合；Python 可选渲染错误会升级为致命 PARSE；网络短下载正常 EOF 会成为不可重试错误，手工刷新还会重新抓取。

| 场景 | 旧文档 | 更新结果 | 验证方式 |
| --- | --- | --- | --- |
| 替换更新最终 404 / NOT_FOUND | 页面、正文、向量、设置摘要一致；可搜索、阅读 | failed，旧版继续服务 | Mac mini 真实 MCP，39 个过程采样 |
| 同源普通 refresh 遇到 429 | 旧正文和搜索保留 | failed / RATE_LIMITED | 隔离共享管线 |
| 同源普通 refresh 遇到 404，原库仅 1 页 | 旧页被删除，搜索为空 | completed，0 页 | 隔离共享管线，保护期望断言失败 |
| GitHub 下载 API 503 | 旧文档可读、可搜索，新内容不可见 | 恢复后原 run 导入成功 | 隔离实际下载器与共享管线 |
| ZIP 流式断连 | 同上 | 恢复后原 run 导入成功 | 同上 |
| ZIP 下载空闲超时 | 同上 | 恢复后原 run 导入成功 | 同上，30 秒空闲计时在测试内缩短 |
| ZIP 正常 EOF，但仅下载到 10 字节 | 旧文档仍保留，坏包不发布 | failed / ARTIFACT_INVALID，网络恢复也不继续 | 同上，恢复期望断言失败 |
| auto 模式渲染超时、静态 HTML 有效 | 新内容不能发布 | failed / PARSE，不触发 GitHub | 真实管线受控 TimeoutError，期望断言失败 |

诊断套件共 15 个用例：12 个对照通过，3 个保护或恢复期望断言失败。三个失败分别捕获空库刷新、短下载恢复和可选渲染升级致命错误，不代表修复已完成，也不是仓库全量测试结果。

## 1. 旧文档保留：正常保护与 404 边界

真实 MCP 使用前轮独立测试库 `acceptance-github-auto-openai@20261225t004906z`。首次重试 Python 页面这次在本机成功发布，无 GitHub attempt；因此将已发布的 Python base64 文档作为旧版基线（1 页、4 分块、4 个向量），再对同一库和版本提交一个不存在的来源 URL。

更新任务为 `9c416e1a-a15e-4ac1-825b-8ac3fcedb5c9`，GitHub run 为 `51698633432`。本机来源访问触发远程采集后，最终结果为来源 404 / NOT_FOUND。全过程约 117 秒、39 个采样中，旧页面摘要、正文摘要、向量 BLOB 摘要和采集设置摘要完全一致；旧页面搜索、阅读均成功。更新失败后，不指定版本的 MCP 搜索与阅读同样成功。

这一保护来自 `DocumentStore.publishStagedVersion()`：新数据先暂存并生成索引，完整性和关联检查通过后才在事务中替换已发布页面。失败路径不删除已发布数据。

普通 refresh 存在不同边界：`BaseScraperStrategy.ts:702-753` 将已有页面的 404 视为确认删除，记录 absent，不追加 failure。`DocumentStore.ts:1501-1510` 的完成条件接受无 failure 的 queue-exhausted，且没有阻止已有库发布零页；`DocumentStore.ts:1557` 随后删除旧页面和文档。因此单页 refresh 的 404 会变成“成功清空”，不是更新失败，也就不进入旧版保留路径。这是当前删除策略与本次“始终保留最后可用版本”目标的冲突。

建议优先增加已有版本的空集合发布保护：已有可用文档而新集合为空时默认阻止发布并保留旧版；根入口 404 默认视为更新失败。合法子页删除仍须依赖完整采集结果；确需清空时通过显式授权选项或删除入口完成。补充单页根 404、多页全部 404、部分子页删除和人工允许清空的回归测试。

## 2. Python 超时升级为 PARSE 的程序层根因

最小反馈回路通过实际 `HtmlPlaywrightMiddleware`、HTML 管线、BaseScraperStrategy 和 PipelineManager，在有效静态 HTML 上注入 Playwright TimeoutError；一次用例约 170 毫秒，稳定得到 failed / PARSE，虽然 completion.outcomes.stored 为 1。

调用链：

1. `HtmlPlaywrightMiddleware.ts:1139` 在 auto 模式保留已抓取 HTML，同时把可选渲染错误放入 `context.errors`。
2. `HtmlPipeline` 将这份错误列表传至结果。
3. `BaseScraperStrategy.ts:848-854` 将任意内容错误统一记录为致命 PARSE，不保留渲染超时的类别。
4. `failures.ts:164-170` 的 GitHub 回退白名单不包含 PARSE，因此既无法发布静态回退结果，也不会转远程采集。

单变量实验：原 auto 路径失败；仅使用 fetch 成功；保持原 auto 路径、仅把该条可选渲染错误从致命列表分离后也成功。原始 TimeoutError 在中间件仍保留，分类丢失发生在上层统一生成 PARSE 时。

加载策略实验进一步说明触发机制：当前 `HtmlPlaywrightMiddleware.ts:1279` 等待 load。局部受控浏览器中，只有样式表被故意挂起，DOM 和正文已可用；等待 load 仍超时，改成 domcontentloaded 并保留后续有界等待后正常提取。这验证了更宽的 load 等待可造成可避免的失败。

本轮真实 Python 页面重试成功，独立渲染探针也成功（总耗时约 24 秒）。历史 30 秒超时的具体慢资源没有当时的 trace，不能据此认定某个 CDN、图片或脚本就是根因。探针中的图片请求失败还可能来自既有的非必要资源阻止策略，不能当成网络故障证明。

建议把可选渲染 warning 与致命解析 error 分离：auto 在静态正文通过质量检查且没有认证、反爬、策略等致命错误时允许发布；明确要求 playwright 的动态页仍保持严格失败。为渲染超时保留结构化类型和 cause。auto 可采用 domcontentloaded 加有界正文就绪等待，不单纯放大超时，也不把所有 PARSE 放入 GitHub 回退白名单。

## 3. GitHub 到服务器的网络交付

故障注入使用真实 ZIP、下载器、校验器、SQLite 及共享管线，替换来源与 GitHub HTTP 边界，并在隔离测试内缩短重试和空闲计时。生产网络、PAT 和服务配置不作故障注入。

API 503、明确流式错误和空闲超时均产生可重试错误；任务在 downloading 阶段保留旧文档，恢复后获取新的签名地址，仍绑定原 job/run，dispatch 只有一次。故障期间不能检索到未发布的新内容。

短下载存在恢复能力缺口：相同前 10 字节，流式错误会重试，正常 EOF 则在 `GitHubCollectionClient.ts:760-768` 被统一记录为不可重试的 ARTIFACT_INVALID。摘要校验拒绝残缺文件是正确的；问题在于短传输与永久协议错误混为一类。

`PipelineManager.ts:1465` 还要求错误是 GitHubApiError 且 retryable 为 true，因此仅修改布尔标志仍失败。隔离实验将同一短下载转换为现有可重试错误类型后，网络恢复即能沿用原 run、重新取得签名地址并完成，dispatch 仍为 1。临时 .part 文件已清理，坏 ZIP 未装为最终产物。

另外，手工 refresh 虽能完成，但实际创建新 job 和第二个 GitHub run。原因是 `PipelineManager.ts:851-854` 的复用入口要求完整 manifest；下载尚未校验成功的交付没有这份 manifest，无法进入已有产物导入复用路径。

建议：

1. 将 receivedBytes 小于 GitHub 声明值的短下载分为可重试的交付中断，接入现有重试入口；每次用新的签名 URL 下载至独立临时文件，实行有限重试和退避。
2. 完整长度但摘要不符、越界大小、错误 run/attempt、非法 manifest 等继续严格拒绝，不放宽完整性验证。
3. 增加恢复原交付任务的入口，保留原 job/run/artifact 绑定、租约、取消 fencing 和有效期验证；避免因服务器下载失败而重新采集网站。
4. UI 区分“更新等待网络”“更新失败但旧文档可用”和“没有可用索引”，显示最近成功发布与本次失败阶段。

这证明一个可复现的网络恢复缺口；在没有线上具体错误堆栈或传输记录时，不能把所有历史网络报错都归因于短下载。

## 复现与建议顺序

诊断文件目录：`/var/folders/v4/tghlx1zj31121ls7_3d5h28m0000gn/T/docs-old-index-and-python-diagnosis-wo5gd_0f`。

在 `/Users/dxshelley/git/docs-mcp-server-title-fix` 执行：

```sh
fnm exec --using 22.23.2 env -u OPENAI_API_BASE -u OPENAI_BASE_URL -u OPENAI_API_KEY npx vitest run --config /var/folders/v4/tghlx1zj31121ls7_3d5h28m0000gn/T/docs-old-index-and-python-diagnosis-wo5gd_0f/final-diagnostics.config.ts --reporter=verbose --silent=false
```

预期三个失败断言分别展示待修复的旧版保护、短传输恢复和可选渲染问题。受控分类改动只存在于诊断进程，不是已应用的生产修复。

建议顺序：先阻止异常空集合覆盖旧索引，再完善下载恢复并避免重复抓取，随后修复 auto 渲染的错误严重度和加载策略。结构化证据见 [JSON](macmini-old-index-python-delivery-diagnosis-20261225.json)。服务保持运行，业务代码未修改。
