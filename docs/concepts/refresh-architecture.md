# Refresh Architecture

A refresh re-indexes a library version that is already indexed and processes only the pages that changed. Its queue starts with every stored page and the validator (ETag) each page was stored with. Scrapes and refreshes share the strategies, fetchers and content pipelines.

## Publication Paths

所有来源的刷新、失败重试和显式重建都写入候选暂存。已有内容先复制为候选快照；页面结果只修改暂存，采集完整、索引完整、非空及质量检查通过后才在一个 SQLite 事务中发布。失败或取消保留旧正文、FTS、向量及来源配置。

When GitHub collection is configured and the source meets its public HTTP(S) requirements, an allowed source-access failure triggers a complete collection on a GitHub runner before local indexing and publication. Custom headers, local files and other ineligible requests use local staging. See [GitHub Collection](../infrastructure/github-collection.md) for eligibility, recovery and artifact checks.

显式开启 `tracking` 后，单 worker 按活跃度每 6 或 24 小时检查，启动时补排到期版本。入口重新发现链接，`maxPages` 到达且仍有队列时保旧。非空页下降超过 20% 或正文字符量下降超过 30% 时需批准指定候选；全空候选始终不能发布。抓取范围仍不代表全站覆盖，历史 [Context7 对比](../guides/context7-feature-and-refresh-comparison-20261224.md) 描述改动前的基线，当前使用方式见 [刷新可靠性](../guides/refresh-reliability.md)。

`RefreshVersionTool` (the CLI `refresh` command and the MCP `refresh_version` tool), the web UI's refresh buttons and [job recovery](pipeline-architecture.md#interrupted-jobs) all start a refresh through the pipeline's `enqueueRefreshJob`.

## Starting a Refresh

`PipelineManager.enqueueRefreshJob` ([src/pipeline/PipelineManager.ts](../../src/pipeline/PipelineManager.ts)) decides what kind of job to run:

- A library or version that is not indexed, or a version without pages, fails with an error.
- A version that never completed, because its scrape was interrupted or failed, is scraped again from scratch with its stored options. A refresh follows links only from pages that changed (see [Discovering Pages](#discovering-pages)), so it would never reach the pages an incomplete crawl missed.
- Any other version gets a refresh job. Its queue holds each stored page with its URL, crawl depth, page ID and ETag. The job reuses the options the version was scraped with, such as headers, URL patterns and scrape mode, and is marked as a refresh, so the worker does not clear the version first.

The crawl ([src/scraper/strategies/BaseScraperStrategy.ts](../../src/scraper/strategies/BaseScraperStrategy.ts)) starts from that queue and adds the root URL at depth 0 when no stored page has it.

## Change Detection

Each source tells "unchanged" in its own way:

- Web pages, including npm and PyPI documentation and GitHub wiki pages: `HttpFetcher` sends the stored ETag as `If-None-Match`, and a `304` means that page is unchanged. The entry is fetched without its ETag to repeat discovery; a GitHub single-file blob retains its validator. `Last-Modified` is stored but not sent. A page that needs the browser fallback is fetched without a validator, so it comes back in full every time.
- GitHub repository files: stored under their `github.com` blob URL, and fetched with their ETag from `raw.githubusercontent.com`.
- Local files: `FileFetcher` derives the ETag from the file's modification time and compares it without reading the file.
- A stored page without an ETag, such as a file inside a local archive, is always fetched in full.

## Page Outcomes

Every queue item reaches exactly one outcome (`PageOutcome` in [src/scraper/types.ts](../../src/scraper/types.ts)), and `PipelineWorker` turns it into a store action.

```mermaid
flowchart TD
    Q[Stored page from the queue] --> A{Admitted by the current options?}
    A -->|No| X[Excluded: delete the page and its chunks without fetching it]
    A -->|Yes| F[Fetch with the stored ETag]
    F -->|304 or same modification time| U[Unchanged: keep the page and follow no links]
    F -->|200 with chunks| S[Stored: replace chunks and metadata, then follow links]
    F -->|200 without chunks| E[Empty: delete chunks and keep the page row]
    F -->|Content type no pipeline reads| K[Skipped: keep the page]
    F -->|404| R{Content came from another URL?}
    R -->|Yes| I[Fetch the page's own URL without an ETag]
    R -->|No| D[Absent: delete the page and its chunks]
```

- Unchanged: nothing is written. The body is not downloaded, so the page's links are not followed.
- Stored: the parsed chunks and metadata replace that page in staging. A redirect retires the previous staged identity. Embedding runs after collection; the published version changes only in the final transaction.
- Empty: the page exists and holds nothing to index, so its chunks are deleted and its new ETag is stored. That includes a page whose text splits into no chunks, such as a Markdown file holding only an empty front matter block or an HTML comment. When the pipeline failed rather than finding no text, the stored page stays as it was, old ETag included, so the next refresh fetches it again.
- Absent: a confirmed `404` for a stored child page removes its row and chunks and does not count toward `scraper.abortOnFailureRate`. A `404` at the requested root fails the update and preserves the previous index. When the stored content came from another URL than the page's own, such as a Markdown file recorded under its HTML page, the refresh asks the page's own URL before deciding whether the page is absent.
- Excluded: the crawl's current options no longer admit the page, so it is deleted like an absent page, without being fetched. Like a `404`, it does not count toward `scraper.abortOnFailureRate`. See [Admission](#admission).
- Skipped: the staged snapshot retains that page. Failed pages, including failures observed under `ignoreErrors`, make the collection incomplete and prevent publishing any of the candidate.

页面结果均针对候选快照。空页、确认的子页 404 和排除规则可使候选内容减少；最终完整性、非空和缩水检查决定整批能否发布。

## Admission

Stored pages enter the queue without passing the filters a crawl applies to the links it discovers. Before a stored page is fetched, the crawl asks the strategy's admission hook, `getExclusion`, whether the options of this run still admit it. The same hook filters discovered links when they are queued, after the scope check, and it is the only place the patterns apply, so a page is admitted by one rule whether a scrape finds it or a refresh replays it. The hook returns the reason it rejects a page, which the debug log and the empty-job warning report:

- The base strategy applies the include and exclude patterns, including the default exclusions. Exclude globs that start with `**/` are measured from the scrape root. Scope is left out: it is measured from the root after its redirects, which a refresh only knows once the root has been fetched.
- `GitHubScraperStrategy` matches the patterns against a repository file's path in the repository, measuring `**/` exclude globs from the folder a `/tree/` start URL names. Exclude patterns that name the blob URL apply as well.
- `LocalFileStrategy` also excludes files inside a folder or archive that an exclude pattern names, such as `**/private`, since a crawl does not enter it. It excludes paths below the crawl root that have a hidden segment unless `scraper.security.fileAccess.includeHidden` is on, and paths that pass through a symlink below the crawl root unless `scraper.security.fileAccess.followSymlinks` is on.

A page whose content came from another URL, such as a Markdown variant, is excluded only when the options admit neither that URL nor the page's own, because the crawl may have admitted it by either. A link that redirects is stored under its target, so a crawl judges the target by the same rule before storing it; otherwise the next refresh would delete what the crawl stored. The start page is never excluded, under the URL the scrape started from or the URL it redirected to. The root is processed first, and other pages wait for it before they are judged, so a redirect is known by then. A refresh reuses the stored options, so a stored page becomes excluded when those options change, when the default exclusions change, or when a file-access setting is turned off.

## Discovering Pages

Every stored page is checked directly, because the queue starts with all of them. The entry is fetched in full to rediscover links even if its previous validator remains valid. Other unchanged pages retain their snapshot and yield no links; this remains a crawl of the configured scope, not a guarantee of complete website coverage.

Sources with listings read them again on every refresh:

- A local directory is a listing, not a stored page, so it is listed again and its new files are queued.
- A GitHub repository's root reads the repository tree through the GitHub API on every run.
- A website's `llms.txt` is probed again, as in a scrape.

Stored pages keep the depth they were found at, and a new link gets its parent's depth plus one, so `maxDepth` limits a refresh as it limits a scrape. `maxPages` counts the pages a run stores, so unchanged pages do not use it up.

A page that still exists but that nothing links to any more stays indexed, since it is in the queue and answers `304` or `200`.

## Design Decisions

- The queue starts with every stored page. Unchanged pages yield no links, so a crawl from the root alone would stop at the first unchanged page. Checking each stored page with a conditional request costs one small request per unchanged page and finds every deletion.
- Exclusion is a named outcome, not a fake `404`. Strategies report a page they would no longer admit through the admission hook, and the crawl skips the fetch and does not count it as a failure.
- All pipeline refreshes apply deletions in the staged snapshot and publish them atomically after the complete update succeeds. An empty candidate cannot be published, including on the first collection; clearing a version requires the explicit removal operation.
- The ETag lives on the page row ([Data Storage](data-storage.md) has the schema) and is written in the same transaction as the page's chunks. A stored ETag therefore always describes the content the store holds, and a page whose processing failed keeps the ETag of the content that is still stored.

The E2E suites `test/refresh-pipeline-e2e.test.ts`, `test/local-file-refresh-e2e.test.ts`, `test/empty-page-refresh-e2e.test.ts` and `test/markdown-identity-e2e.test.ts` pin these behaviors.

`src/store/RefreshStore.test.ts` 与 `test/refresh-reliability-e2e.test.ts` 验证阈值边界、精确批准、暂停和重试、执行期限、迁移备份及查询期间的发布切换。一次 MCP 调用捕获同批次的命中、上下文和元数据；外部 embedding 不持有读取事务。成功发布后不额外保留上一完整批次，发布后的恢复依靠数据库备份。
