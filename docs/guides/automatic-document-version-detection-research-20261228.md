# 文档版本自动识别与默认版本选择研究

核查日期：2026-12-28。本文研究 `scrape_docs` 省略 `version` 时可以采用的证据与产品规则，不代表本仓库已经实现相关能力。外部事实来自官方文档和官方源码；标为“建议”的内容是基于这些事实提出的设计判断。本次不修改源码、不触发线上采集，也不修改全局文档查询规则。

## 结论

**可以有条件地自动识别，但不能保证任意文档都有可确认的软件／协议版本。** 官方站点的“当前页所属版本”元数据、明确的项目 release，以及与正文相符的固定 release 来源，可以支持自动添加版本；滚动主站、分支、版本选择器中的历史链接、正文中出现的数字，都不足以单独证明当前页对应某个精确 release。[Sphinx 配置][sphinx-config]、[RTD 版本管理][rtd-versions]、[RTD Addons][rtd-addons]、[Docusaurus 版本管理][docusaurus-versioning]

**自动识别回答“这批文档属于什么”，默认查询回答“省略版本时选什么”，两者需要分别定义。** 识别成功会增加可供检索的版本，但不应顺便把“最后采集”“最高版本”“最新稳定版”“站点默认页”合并成一个概念。Docusaurus 允许通过 `lastVersion` 单独配置默认文档版本，甚至让根路径指向指定的历史版本；这是两种决策可以独立的官方实例。[Docusaurus 版本管理][docusaurus-versioning]

推荐最小方案：只对新采集中可靠、无冲突且与当前来源绑定的证据自动填入缺省版本，保留证据和版本粒度；证据不足时保持未知；刷新已存版本时不自动换桶。现有默认查询行为保持独立，并在响应中明确实际选中的版本。不要用 LLM 的推测或当前 npm `latest` 给历史正文补上精确版本。

## 官方证据说明了什么

| 来源 | 已确认事实 | 对自动识别的影响 |
| --- | --- | --- |
| Sphinx `version` / `release` | `version` 是项目短版本，例如 `2.6`；`release` 是项目完整版本，可以包括 prerelease；两者默认均为空。若不区分二者，项目也可以给它们配置相同内容。 | 字段名提供语义，不能替缺失的 patch 补数字。空值表示没有发布者声明，不能从 Sphinx 自己的版本推导项目版本。[Sphinx 配置][sphinx-config] |
| Sphinx 生成的 JS 与 HTML | 官方模板把 `DOCUMENTATION_OPTIONS.VERSION` 的值写为项目 `release`；基础 HTML 模板的页脚则把 `sphinx_version` 用于生成工具说明。 | 当前页实际引用的 `documentation_options.js` 可以提供项目 release 线索；页脚 `Created using Sphinx …` 表示生成器版本。两者不能混用。[JS 模板][sphinx-js]、[HTML 模板][sphinx-layout] |
| Read the Docs 当前版本 | 官方 Addons 的 `readthedocs-addons-data-ready` 事件提供 `versions.current` 与 `versions.active`，并另有 `builds.current.commit`。文档示例中，当前版本的 `slug` 为 `stable`、`type` 为 `tag`、`ref` 为 `11.18.0`。 | 只能从 `versions.current` 获取当前文档版本；`active` 是可选版本目录。`ref`、标签、构建 commit 需要分开保存。这里的 `11.18.0` 是官方接口示例，不是本次实测的站点当前版本。[RTD Addons][rtd-addons] |
| Read the Docs 别名 | `latest` 指向默认开发分支；`stable` 根据符合规则的 tag 维护，并可能受 Git tag 与构建事件影响。分支文档在新提交后重建。 | `latest`、`stable`、分支名是可移动来源标识。若只有别名而无当前 tag／正文版本证据，不能把别名直接变成某个不可变 release。[RTD 版本管理][rtd-versions] |
| Docusaurus 文档版本 | 文档通过快照目录维护历史版本；`current` 是尚未发布的当前文档；`lastVersion` 配置默认版本，`label`、`path` 可以分别定制。 | `current` 不表示最新稳定 release；UI 标签和 URL 路径本身也不一定等于产品版本。识别时需核对当前文档所属版本，而不是从版本菜单挑最高数字。[Docusaurus 版本管理][docusaurus-versioning] |
| React 官方文档 | 官方版本页明确按 major 提供文档归档，不为每个 minor 或 patch 提供独立归档；主文档反映当前 major 的最新内容。 | 软件存在 patch 版本，不表示网站为该 patch 提供了独立正文。识别到 major/minor 文档范围时，应保留范围，不声称正文是某个精确 patch 的快照。[React Versions][react-versions] |
| GitHub 与 npm | GitHub 分支文件会随分支变动，commit 链接固定到该文件版本。npm 的 `name` 与 `version` 标识相应软件包版本，`dist-tag` 则是可移动标签。 | 来源 commit 证明内容快照，包清单证明该包的版本，二者都需要与正在采集的文档建立对应关系；当前 `latest` 不能反向证明历史网页的版本。[GitHub 永久链接][github-permalinks]、[npm package.json][npm-package-json]、[npm dist-tag][npm-dist-tag] |

Sphinx 的 JS 是 **HTML 之外的独立静态资源**。实现若只保留转换后的 Markdown，可能已经丢失页面引用及原始元数据；建议在页面下载／解析阶段记录证据，之后再执行正文转换。上述依据是官方模板的字段映射，不是本次对任意线上 Sphinx 站点的全面兼容性实测。[Sphinx JS 模板][sphinx-js]、[Sphinx HTML 模板][sphinx-layout]

## 建议的证据优先级与自动采用条件

下表是建议规则，优先级不表示低位证据可以覆盖高位证据或忽略矛盾。

| 优先级 | 证据 | 自动采用条件 | 不满足时 |
| --- | --- | --- | --- |
| 0 | 调用者显式传入的 `version` | 作为目标版本的明确意图；仍核对是否与来源存在已确认冲突。 | 不自动修改用户参数；可靠证据显示冲突时报告并阻止错误发布，而非静默换桶。 |
| 1 | 官方来源声明的当前文档所属 release | 项目身份匹配；证据属于当前页面／构建；值表示产品或协议版本；保留原始字符串与粒度；不存在冲突。例：当前页引用的 Sphinx JS 中非空项目 `release`。 | 空值、仅有生成工具版本、无法绑定当前页面时不采用。 |
| 2 | 当前文档的结构化版本信息与固定来源 | 例如 RTD 当前版本是 tag 且 `ref` 可核实；或已解析到明确 release tag，并能核对文档与该 release 的关系。保留解析后的 commit。 | 分支、别名或任意 tag 名只先作为来源标识；不能无条件认作软件 release。 |
| 3 | URL、标题、页首说明的版本信息 | 官方站点明确使用该版本组织当前文档；最终 URL、正文／当前版本元数据相互一致；限制在对应版本范围采集。 | 单独的 `/v2/` 可能只有 major 粒度，单独的 `v2` 字样也可能是 API 路径；只保留其已证实含义。 |
| 4 | 普通正文、代码、链接、LLM 提取候选 | 只用于发现待核对的证据位置，不作为直接写入版本桶的依据。 | 保持未知，并给出可解释的未采用原因。 |

建议的自动采用门槛同时满足以下条件：

1. **身份明确**：版本属于正在索引的软件／协议，而非依赖、工具链、运行时或文中比较对象。
2. **来源对应**：证据指向当前采集页／文档集合／构建，不是站点中另一个历史版本或发布公告。
3. **粒度忠实**：只声明来源实际给出的值。`19.2` 不自动补成 `19.2.3`，`v2` 不自动补成 `2.0.0`；日期式协议版本也不强制转换为 SemVer。
4. **冲突可见**：同批来源出现相互矛盾的确定性证据时，不按多数投票、不取最大数字，也不让 LLM 裁决。
5. **范围受控**：版本目录、同站历史文档与跨版本跳转不混入同一批版本正文；索引页上的其他版本链接只用作导航。

一个结构化、可信且能绑定当前来源的直接声明可以是足够证据；不必机械要求两份相互复制的文本。相反，两个弱线索相加也不能自动变成强证据。建议记录 `rawValue`、`normalizedValue`、`precision`（exact／major／minor／channel／unknown）、`sourceUrl`、`evidenceType`、原始证据片段、解析时间及可选的 `sourceRevision`。这些是建议字段，不是本仓库已有 schema。

## 不应采用的信号

| 信号 | 误判原因 | 建议处理 |
| --- | --- | --- |
| 代码示例中的 `npm install foo@1.2.3`、`package.json` 依赖号、运行时要求 | 只能描述示例或依赖；npm 包的版本标识属于对应包，不能外推为页面主题软件的版本。 | 排除自动填入；必要时回到当前文档的项目元数据核对。[npm package.json][npm-package-json] |
| `Sphinx 8.x`、Docusaurus 自身包版本或生成工具的页脚 | 生成器有自己的版本，与被文档化项目是不同对象。 | 归为 generator 元数据。[Sphinx HTML 模板][sphinx-layout] |
| 网页更新时间、构建时间、抓取时间 | 时间描述页面或采集事件，不证明产品 release。 | 作为 freshness／provenance 保存；不自动充当软件版本。 |
| 版本菜单里同时存在 `1.x`、`2.x`、`3.x` | 可选版本列表不等于当前页所属版本；RTD 明确区分 `current` 与 `active`。 | 只读取当前选择及其来源，不从所有链接取最大值。[RTD Addons][rtd-addons] |
| `latest`、`stable`、`current`、`main` | 这些标识可能随发布或提交变化；Docusaurus 的 `current` 还可表示未发布文档。 | 单独记录 channel／branch；只有额外证据才附加精确 release。[RTD 版本管理][rtd-versions]、[Docusaurus 版本管理][docusaurus-versioning]、[GitHub 永久链接][github-permalinks] |
| 采集时注册表的最新版本、网上搜索到的最新 release | 最新软件版本并不证明某个历史或滚动页面对应它；npm `dist-tag` 可移动，React 文档也不逐 patch 归档。 | 不用当前 release 给历史内容补标签。[npm dist-tag][npm-dist-tag]、[React Versions][react-versions] |

对于标题、URL、结构化元数据或多个页面给出不同版本的情况，建议返回“版本未确认／版本冲突”并附证据。可以继续准备未发布的采集产物，但不把有冲突的材料静默写入某个已确认 release。若来源确实包含多版文档，需按明确边界拆分采集，不能给整站选一个最大版本。

## 省略 version 时的查询规则

本节是产品建议。**本仓库当前实际匹配顺序由后续代码分析章节给出，不能把建议写成现状。**

1. 显式 `version` 优先，响应保留请求版本与实际匹配版本；范围匹配与精确匹配需要可区分。
2. 省略 `version` 时，自动识别只改变可选数据集的标签，不隐式改动原有默认选择策略；响应应明确显示 `resolvedVersion` 及其来源。
3. 若以后新增库级默认版本策略，可显式配置 `defaultVersion` 或某个 channel 到已成功发布版本的映射。该映射是查询策略，不由最近抓取时间自动决定，也不把失败／未完成任务当可服务版本。
4. 若产品选择“最高已索引版本”，需要另行定义是否包含 prerelease、怎样比较版本范围／不完整版本、opaque tag 无可比较版本时如何处理，并把规则写入接口契约。“最高已索引版本”不等于“软件当前最新发布版”。
5. 仅有日期、时间戳或任意字符串标签时，不能假定默认查询会选最新时间；除非实现并明示相应规则，否则这些是不可据普通 SemVer 排序的标签。列表排序也不证明搜索的版本选择顺序。

例如：已存在 `19.1`、`19.2`，后来采集的旧文档被正确识别为 `18`。自动识别保证它归到 `18`，不代表下一次省略版本就应查询 `18`。同样，新增一个时间戳来源 revision 并不意味着它自动变成默认查询对象。若需要“当前主站”的查询体验，建议把它建模为明确 channel 及其成功快照，不把“刚采集的内容”伪装成最高软件 release。

## 新采集、刷新和滚动站点

以下均为建议：

- **新采集且缺省版本**：先在受控范围内收集最终 URL、当前页元数据、必要静态资源及少量同版本页面的证据，在正式提交索引前确定候选标签。自动采用后仍保存证据，并在提交前复核是否发生跳转或版本变化。
- **显式版本**：只核验，不自动改写目标桶。真实冲突应有可见错误；例如请求旧 release 的 URL 最终跳到新 release 时，不把新正文写入旧版本。
- **刷新已有版本**：版本桶身份保持不变。来源指向了其他 release 时，报告冲突、保留旧版；若需要新版本，另建采集。不能因为重识别成功就顺便移动旧数据。
- **滚动主站／分支**：没有确定 release 时保持未知，或单独记录 channel 加 `sourceRevision`。Git commit 固定内容；抓取时间只能表示快照时间，不能替代产品版本。[GitHub 永久链接][github-permalinks]
- **结果不确定**：返回 `unknown` 或候选列表及原因；不要为了做到“每次都填版本”而自动套用 `latest`。未知版本与已确认 release 应当可以区分。

“先探索、后提交”不要求为识别版本完整抓取两遍。可以在现有下载／解析流程保留证据，以隔离的采集产物承接后续页面；只有目标版本与内容一致时才发布。具体接入点、事务边界和并发限制需要仓库代码分析确认。

## 方案比较与推荐

| 方案 | 行为 | 成本与风险 | 适用性 |
| --- | --- | --- | --- |
| A：保持显式版本／未知版本 | 缺省版本不自动判定；可显示候选证据。 | 改动小，可解释；需要调用者更多参与。 | 适合作为回退与首阶段只读诊断。 |
| B：确定性证据适配器 | 少量规则提取当前文档元数据、项目 release、固定来源；无冲突才自动采用，否则未知。 | 需要证据保留、当前页绑定、冲突处理和提交前检查；覆盖有限但边界清楚。 | **推荐最小可落地方案。** 先覆盖 Sphinx／RTD 等明确元数据，不追求任意站点都成功。 |
| C：通用 LLM 判版 | 模型从页面中猜测软件及版本。 | 容易混淆依赖版本、版本菜单、生成器与正文对象；置信度不等于发布者声明。 | 只用于找线索或解释候选；输出经确定性规则或人工核对后再采用。 |

方案 B 的第一版建议只做四件事：提取少量高可信证据、保留原始粒度、冲突回退未知、在查询结果中显示实际版本。默认查询排序、站点专用规则扩展、跨版本自动拆分与人工确认 UI 是独立增量，不应成为首版版本识别的隐含行为。

建议后续验证至少包含这些可观察行为：缺省版本且证据充分时归入对应版本；版本缺失时保持未知；生成器／依赖版本不被采用；`19.2` 不补 patch；元数据冲突不发布错桶；刷新不换桶；历史菜单不导致跨版归类；省略版本的查询仍遵循已声明策略。本次没有实现自动识别，上述识别用例尚未执行；对现有默认查询行为的实际验证见下文。

## 本仓库现状与接入点

### 现有采集没有自动识别

[ScrapeTool](../../src/tools/ScrapeTool.ts)将省略版本规范化为 `""`，传给共享 [PipelineManager](../../src/pipeline/PipelineManager.ts)。`enqueueScrapeJob` 按规范化版本加锁；`registerScrapeJob` 创建 collection request，再调用 `claimVersion` 预留该版本，创建带固定 `versionId` 的任务。[PipelineWorker](../../src/pipeline/PipelineWorker.ts)随后按该身份暂存／写入，完整的 managed collection 由事务发布。这条链路没有从 URL 或正文补版本的步骤。[现有版本契约](../../openspec/specs/version-resolution/spec.md)也把省略／空标签定义为 unversioned，自动识别将是需要明确更新契约的新行为。

[HtmlPipeline](../../src/scraper/pipelines/HtmlPipeline.ts)已经在清洗正文前运行 Cheerio 解析、metadata、link 提取；但 [HtmlMetadataExtractorMiddleware](../../src/scraper/middleware/HtmlMetadataExtractorMiddleware.ts)目前只提取标题，结果没有项目 release。它是提取页面证据的现成接入位置，不是更改存储版本的完整接入点。当前 [NpmScraperStrategy](../../src/scraper/strategies/NpmScraperStrategy.ts)与 [PyPiScraperStrategy](../../src/scraper/strategies/PyPiScraperStrategy.ts)只委托 Web 抓取，没有读取注册表发行元数据来建立文档版本对应关系。

### 不传查询版本时，当前到底选哪一版

[SearchTool](../../src/tools/SearchTool.ts)把缺省参数原样交给 `findBestVersion`，得到一个标签后，只搜索该版本。`read_page`、`list_pages` 的版本解析也复用这个解析器。[DocumentManagementService](../../src/store/DocumentManagementService.ts)的实际优先级如下：

1. 显式参数先按标签字面匹配；因此显式 `"latest"` 可以命中同名桶，省略版本却不会先去找这个桶。
2. 省略版本时，在可参与解析的数字版本标签中取最高 SemVer；`major`／`major.minor` 可参与比较，返回时保留原标签。[版本分类](../../src/utils/version.ts)不会把任意字符串里的数字抽成发行号。
3. **包含预发布版**：`matchSemanticVersion` 使用 `range = "*"` 和 `includePrerelease: true`。`1.0.0` 与 `2.0.0-beta` 并存时选后者；`2.0.0` 与 `2.0.0-beta` 并存时选正式的 `2.0.0`。这不是“只选最高稳定版”。
4. 没有数字版本、且只有一个非空 opaque tag 时，选该 tag。日期 `2025-11-25`、时间戳、`stable`、`main` 都属于此类标签。
5. 多个 opaque tag 不能决定默认版本：有含文档的 unversioned 桶时回退它；否则抛出 `VersionNotFoundInStoreError`，不按日期、采集时间或字母顺序猜一个。

| 库中分组 | 查询不传 `version` 的结果 |
| --- | --- |
| `1.9.0`、`1.10.0` | `1.10.0` |
| `1.0.0`、`2.0.0-beta` | `2.0.0-beta` |
| unversioned、`1.0.0` | `1.0.0` |
| 只有 unversioned | unversioned |
| 只有 `main` | `main` |
| `2025-01-01`、`2026-01-01` | 报版本无法匹配，列出可用标签 |
| 上述两个日期标签，另有 unversioned 文档 | unversioned |
| `latest`、`2.0.0` | `2.0.0`；显式请求 `latest` 才选同名桶 |

这些规则按存储标签选择，不去查询上游发行信息，也不比较抓取时间。[列表排序](../../src/utils/version.ts)把 unversioned 放在最前，只是展示顺序，不能据此判断默认搜索会优先它。

还需区分“库中有多个版本桶”和“同一份正文提到多个历史版本”：如果多版正文已经混在一个 unversioned 桶里，解析器只能选择这个桶，不会在查询时识别、分离正文中的历史版本。选定桶后搜索无命中，也不会回到较旧桶补搜；[SearchTool](../../src/tools/SearchTool.ts)只执行一次该桶的 `searchPublished`。

当前返回结构也有可解释性缺口：[FindVersionResult](../../src/store/types.ts)给出 `bestMatch`，但 `search_docs` 的结果是内容、URL 和发布／freshness 元数据，没有明确返回统一的 `resolvedVersion`。因此建议未来识别与查询返回同时带出实际标签，让调用者能发现版本选择与预期的差异。

### 默认选择的实际验证

使用独立内存 SQLite、现有 `DocumentManagementService` 和真实 `SearchTool` 完成 **12 个场景自检，通过**；未 mock 版本解析，没有网络抓取或线上写入。[临时自检脚本](../../.cache/version-default-selection-repro.ts)与 [结果](../../.cache/version-default-selection-repro.json)保留在 `.cache/`。

验证覆盖：数字排序、预发布优先于较低正式版、数字版优先于 unversioned、仅 unversioned、单一 tag、多日期标签的错误与回退、省略参数与显式 `latest` 的差异、部分版本比较、不跨版本补搜，以及历史空版本行的边界。

最后一个边界是：不能把候选集简单称为“全部已成功发布且有正文的版本”。[DocumentStore.queryVersions](../../src/store/DocumentStore.ts)允许有页面的行，或没有未发布 collection job 的版本行进入候选；仅通过 `ensureVersion` 建出的历史空行也可能参与选择。自检中 `1.0.0` 有正文而 `9.0.0` 只有版本行，默认解析仍选 `9.0.0`，搜索返回空。因此若以后要求“最高可用稳定版”，还需要单独定义并验证可服务条件。

### 为什么不能在抓完后直接改标签

[collection/types.ts](../../src/pipeline/collection/types.ts)的 request 与 manifest 均携带 `version`；`collectionFingerprint` 对包括版本在内的请求设置计算指纹。[artifact.ts](../../src/pipeline/collection/artifact.ts)校验 manifest 的版本、来源、请求指纹和 run 身份。版本锁、并发冲突、恢复／重试、已有桶处理及发布目标也已经绑定原版本。因此在页面处理末尾改 `options.version`，既不会自动搬迁固定的 `versionId`，也会使远端产物与原请求不一致。

建议在共享任务准入流程增加有界的版本探索，先确定目标，再按最终标签执行现有版本锁和 claim。提取规则应放在共享抓取／解析能力中，覆盖 MCP、CLI、Web 和远程 worker，而不是只在某个工具入口猜值。刷新和显式覆盖既有桶时，应保留既有目标，只核验来源是否漂移。

**探索发生在哪里仍有架构约束。** [现有 GitHub 回退](../../ARCHITECTURE.md)允许部署机器无法访问来源、由 runner 抓取后返回产物。不能把“部署机器必须成功访问源站才能入队”设为新增前提，否则会破坏这条链路。完整的服务端自动识别需要让能访问来源的执行端返回探索证据，并在最终 claim 前交接；若发现阶段进入远端协议，则需要显式扩展协议和任务状态。当前 v1 manifest 不能直接接受采集器自行更换版本。首版若只支持本机可达来源，必须说明远端路径识别不覆盖，不能宣称所有补库入口都已支持。

### 实现时预计影响范围与验证

以下是后续实现范围，不是本次修改清单：

| 范围 | 现有接入点 | 必须保持的行为 |
| --- | --- | --- |
| 页面证据 | `src/scraper/middleware/HtmlMetadataExtractorMiddleware.ts`、`src/scraper/pipelines/HtmlPipeline.ts`、对应 middleware／pipeline 类型 | 原始元数据在清洗前取得；链接菜单和生成器版本不能误标；新增请求遵守既有网络策略与超时。 |
| 共享任务准入 | `src/pipeline/PipelineManager.ts`、`PipelineWorker.ts`、`types.ts` | 最终版本锁和已有桶策略一致；发现失败可解释；取消、恢复和刷新不串桶。 |
| 远端产物 | `src/pipeline/collection/types.ts`、`artifact.ts`、collector／client | request、证据、manifest、指纹和目标身份一致；旧版协议兼容性需显式决定。 |
| 对外接口与展示 | MCP schema、CLI、Web drawer、pipeline tRPC、`src/tools/ScrapeTool.ts`、`SearchTool.ts`、store 返回类型 | 缺省与显式意图区分；各入口行为一致；返回真实采用版本。 |
| 证据持久化 | 现有版本／collection 存储、必要迁移 | 明确区分产品版本、channel、来源 revision 和采集时间；证据随结果可追溯。 |
| 契约与用例 | `openspec/specs/version-resolution/spec.md`、相应同名测试、`test/github-collection-e2e.test.ts` 与刷新用例 | 先覆盖误标、冲突、跨版跳转、远端识别与既有刷新；改共享协议／并发时做必要集成回归。 |

既有空版本库的回填应单独处理：对已存内容重新核对来源快照与证据，不能读取今天的滚动主站后把新的 release 标签套给旧正文。本次不回填、不重命名任何线上版本。

## 研究范围与缺口

本次读取官方网页和源码，不声称对任意站点完成了版本识别实测。本月 Context7 因额度耗尽停用；此前已核对的库清单未包含所需站点生成器资料，研究回退官方来源，未触发补库。主任务再次读取 Sphinx 配置、RTD Addons 和 React Versions，确认版本字段语义、当前版本与版本目录的区别，以及 major 归档粒度。

为核对真实 Sphinx 静态资源，本机以 20 秒总超时、5 秒连接超时执行以下公开请求：

| 原始地址 | 实际结果 |
| --- | --- |
| `https://docs.python.org/release/3.9.7/library/base64.html` | TLS 连接超时。 |
| `https://docs.python.org/release/3.9.7/_static/documentation_options.js` | TLS 连接超时。 |
| `https://www.sphinx-doc.org/en/master/_static/documentation_options.js` | DNS 解析超时。 |

当前公开加速目录没有上述文档站映射，因此未绕过证书校验或改走未经确认的代理。模板字段映射已经由 Sphinx 官方源码核实，但本文不把失败的线上请求记成成功验证。

## 一手来源

- [Sphinx 配置：version 与 release][sphinx-config]
- [Sphinx documentation_options.js 官方模板][sphinx-js]
- [Sphinx 基础 HTML 官方模板][sphinx-layout]
- [Read the Docs：Versions][rtd-versions]
- [Read the Docs：Addons 当前版本与构建数据][rtd-addons]
- [Docusaurus：Versioning][docusaurus-versioning]
- [React：React Versions][react-versions]
- [GitHub：Getting permanent links to files][github-permalinks]
- [npm：package.json][npm-package-json]
- [npm：dist-tag][npm-dist-tag]

[sphinx-config]: https://www.sphinx-doc.org/en/master/usage/configuration.html#confval-version
[sphinx-js]: https://github.com/sphinx-doc/sphinx/blob/master/sphinx/themes/basic/static/documentation_options.js.jinja
[sphinx-layout]: https://github.com/sphinx-doc/sphinx/blob/master/sphinx/themes/basic/layout.html
[rtd-versions]: https://docs.readthedocs.com/platform/stable/versions.html
[rtd-addons]: https://docs.readthedocs.com/platform/stable/addons.html#custom-event-integration
[docusaurus-versioning]: https://docusaurus.io/docs/versioning
[react-versions]: https://react.dev/versions
[github-permalinks]: https://docs.github.com/en/repositories/working-with-files/using-files/getting-permanent-links-to-files
[npm-package-json]: https://docs.npmjs.com/cli/v11/configuring-npm/package-json
[npm-dist-tag]: https://docs.npmjs.com/cli/v11/commands/npm-dist-tag
