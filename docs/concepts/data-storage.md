# Data Storage

All indexed documentation lives in one SQLite database file, `documents.db`, opened with better-sqlite3 and the sqlite-vec extension. `DocumentStore` ([src/store/DocumentStore.ts](../../src/store/DocumentStore.ts)) owns the SQL. `DocumentManagementService` ([src/store/DocumentManagementService.ts](../../src/store/DocumentManagementService.ts)) wraps it for the rest of the application: version resolution, page reads, removal, and the events that tell views the stored documentation changed.

The schema is defined by the migrations in [db/migrations/](../../db/migrations/). Read them for tables, columns, indexes and triggers.

## Location

`resolveStorePath` ([src/utils/paths.ts](../../src/utils/paths.ts)) picks the directory. The `--store-path` option or `DOCS_MCP_STORE_PATH` wins when set. Otherwise a `.store/` directory in the project root is used if it already holds a database, which is the legacy location. Otherwise the store goes to the operating system's data directory for `docs-mcp-server`, for example `~/Library/Application Support/docs-mcp-server/` on macOS.

## Data model

```mermaid
erDiagram
    libraries ||--|{ versions : has
    versions ||--o{ pages : contains
    pages ||--o{ documents : "split into"
    documents ||--|| documents_fts : "indexed in"
    documents ||--o| documents_vec : "embedded in"
```

A library has versions, a version has pages, and a page has chunks, stored in the `documents` table. Two search indexes follow the chunks. A separate key-value table, `metadata`, records the embedding model.

### Libraries and versions

A library's `name` is its lookup key: the name as entered, trimmed and lowercased, so `React` and ` react ` reach the same library. `display_name` keeps the name as first entered, trimmed only, and is what users see. Names are opaque; no character in them carries meaning. A library exists only while it has a version. Creating a library inserts its first version in the same transaction, and removing its last version removes the library.

Version labels are trimmed and lowercased too (`normalizeVersionLabel` in [src/store/types.ts](../../src/store/types.ts)). The empty label holds unversioned documentation. Labels are otherwise kept as given, so `stable` is as valid as `1.2.0`. Matching a requested version to a stored label is `DocumentManagementService.findBestVersion`'s job; the [version-resolution spec](../../openspec/specs/version-resolution/spec.md) has the rules.

`DocumentStore.claimVersion` creates or claims a library and version in one transaction and applies the caller's policy for an existing target (`ExistingTargetPolicy`): fail when the version exists, fail when the library exists (the web UI's "Add library"), or replace.

A version row is also the durable record of its indexing job. [Pipeline Architecture](pipeline-architecture.md#jobs-and-versions) describes how the pipeline keeps it current.

### Pages

There is one page row per URL per version. It holds what a refresh needs to ask whether the page changed: ETag, Last-Modified and crawl depth. It records the content type before and after processing (`source_content_type` and `content_type`), so a PDF stored as Markdown keeps both. When the content came from a different location than the URL the page is recorded under, `content_url` names that location. [Refresh Architecture](refresh-architecture.md) covers how a refresh uses these fields.

### Chunks

A chunk row holds the chunk's text, its position in the page (`sort_order`, starting at 0), JSON metadata with its `level`, `path` and `types`, and its embedding as a float32 blob. [Splitter Hierarchy](splitter-hierarchy.md) explains the metadata.

## Writing a page

`DocumentStore.addDocuments` writes one page at a time. When vector search is enabled, it computes the embeddings first, outside any transaction, so slow provider calls never hold the write lock. Each chunk is embedded together with a short header naming the page title, URL and section path, which gives the vector context the chunk text lacks. One transaction then writes the page row, validators included, and replaces the page's previous chunks with the new ones, so a stored ETag always describes the stored content.

A page that exists but yields no chunks is recorded without them (`addEmptyPage`), which clears what it held before.

## 受控采集的暂存与发布

`CollectionStore` 使用 `DocumentStore` 的同一个数据库连接，保存任务、远程尝试、执行租约和取消决定。`collection_pages` 与 `collection_chunks` 保存待发布页面和分块，没有 FTS 或 vector 触发器，搜索和页面读取只访问已发布的 `pages` 与 `documents`。新建的受控版本在首次发布前不参与自动版本选择；已有版本继续使用已发布页面。

`resetStagedVersion` 清空本次暂存，刷新时在事务内复制已发布页面、validator、metadata 和 embedding。304 保留快照，删除和排除只修改暂存。`stageCollectionPage` 与普通页面写入使用相同的 Markdown 表示优先级，同一页面重放替换其暂存分块。远程整版本采集重新建立暂存，不携带旧页面 ID 或条件请求 validator。

`prepareStagedVersion` 逐页调用现有 `VectorIndex.embedPageChunks`，沿用 provider、批次、重试、维度检测和 padding 规则。每页的 embedding 与 checkpoint 同事务提交；checkpoint 记录模型身份和数据库向量维度。恢复跳过已完成页面，模型或维度变化后重新生成暂存向量。空 chunk 保留 metadata 与顺序，不生成向量。

`publishStagedVersion` 在一个同步 `IMMEDIATE` 事务内校验完整性、产物有效期、执行租约和索引身份，删除目标版本旧页面及分块，写入新页面、分块和 embedding，更新来源设置，并把同一任务标记为 completed。现有触发器同步更新 FTS、vector 和页面分块计数。事务中没有外部请求或 embedding 等待；任何失败都回滚旧正文、索引、来源与任务状态。成功后清理暂存，再在提交之后发送 `LIBRARY_CHANGE`。重复调用同一已发布任务返回 `already-published`。

暂存期间需要同时容纳旧版本和新正文/向量；刷新快照也占用额外空间。原子发布会增加 WAL 并持有写锁，不能通过分批覆盖旧版本节省空间。应预留暂存、索引和发布 WAL 的磁盘余量；删除暂存会产生可复用空闲页，不立即缩小数据库文件。

## Search indexes

Triggers on `documents` keep both indexes in step with the chunks, so code that writes chunks never touches the indexes directly.

- `documents_fts` is an FTS5 table over chunk text, page title, page URL and section path, using the Porter stemmer over the `unicode61` tokenizer. It keeps its own copy of the text.
- `documents_vec` is a sqlite-vec table with each chunk's embedding. It is partitioned by library and version, so a nearest-neighbour query reads only the version being searched.

The vector table's dimension is fixed when the table is created. On startup `DocumentStore.ensureVectorTable` rebuilds the table when the dimension or the partition columns differ from what the store needs. It keeps vectors of the right dimension and fills in the rest from the embeddings stored with the chunks.

## Search

`DocumentStore.findByContent` finds the chunks that match a query within one library version. With vector search enabled, it runs a full-text query and a nearest-neighbour query and fuses the two rankings with Reciprocal Rank Fusion. A chunk that only one of the two queries returns is scored by that ranking alone. Both sides fetch more candidates than requested (`search.overfetchFactor`, with `search.vectorMultiplier` widening the vector side), and `search.weightVec` and `search.weightFts` weight the two rankings. Without vector search, BM25 ranks the full-text matches alone. The full-text query matches the whole input as a phrase or any of its terms, and quoted text stays one term. The full-text index covers every library, so each match is checked against the version's chunk IDs, read from indexes, before any row is read; a common word therefore costs no lookups in other libraries.

Chunks typed `structural`, the empty anchors the code splitter opens a nested class or similar declaration with, are never returned as matches. The store keeps them without a vector, because they hold no text, and they appear only as context around other matches. [Search Result Reassembly](search-result-reassembly.md) describes how matches become results, and the [hybrid-search spec](../../openspec/specs/hybrid-search/spec.md) has the ranking requirements.

## Embedding model identity

Vectors from different models cannot be compared, so the `metadata` table records the embedding model and dimension the stored vectors were made with. For the OpenAI provider the recorded model also names the request settings that change its vectors (`embeddings.documentRequestParams`); with their defaults, the record is the model name alone. Unless `embeddings.vectorDimension` is set explicitly, the dimension is the model's own: a known value, or the length of a probe vector on first use, and the stored value on later starts. Vectors shorter than the table's dimension are padded with zeros.

On startup `DocumentStore.checkEmbeddingModelChange` compares the configured model and dimension with the stored ones, and on a mismatch the store refuses to open. The default command, `mcp` and `worker` instead accept the change when `--accept-model-change` or `DOCS_MCP_ACCEPT_MODEL_CHANGE` says so, and otherwise ask for confirmation when they run in an interactive terminal (`handleEmbeddingModelChange` in [src/cli/utils.ts](../../src/cli/utils.ts)). A changed model is not probed before confirmation, so the change reports no dimension for a model whose dimension is neither known nor configured. Confirming clears every stored vector and recreates the vector table. Full-text search keeps working, and a library has vectors again once it is scraped again.

[Embedding Models](../guides/embedding-models.md) covers providers and model names. The [embedding-model-change-safety spec](../../openspec/specs/embedding-model-change-safety/spec.md) has the requirements.

## Migrations

`applyMigrations` ([src/store/applyMigrations.ts](../../src/store/applyMigrations.ts)) runs on every start. It applies the files in `db/migrations/` that `_schema_migrations` does not list yet, in file-name order, inside one IMMEDIATE transaction, and retries while another process holds the database. A file can divide itself into labelled steps with `-- @migration-step <label>` lines, and each step is logged with its duration. After applying migrations it runs `VACUUM`.

Migrations only go forward. Returning to an older release means restoring a backup taken before the upgrade.

Migrations run with SQLite's rollback journal, never with `journal_mode = OFF`. Destructive migrations drop and recreate tables and virtual tables, and if a later step fails, the rollback must restore the database as it was. Tuning that keeps rollback intact, such as cache size, memory mapping and `synchronous = NORMAL`, is applied during migrations. Afterwards the store switches to WAL mode with a bounded WAL file, a busy timeout and foreign keys.

Validate large or destructive migrations against a copy of important local databases before running them against the live store. Take the copy with SQLite's backup API or an application-level copy so it is consistent. Run the new version against the copy and check table counts and search results before migrating high-value data. The [database-migrations spec](../../openspec/specs/database-migrations/spec.md) has the requirements.

## Concurrent access

Several processes can open the same database, for example a server and a local CLI `scrape`. WAL mode lets readers continue while one connection writes. Writes are serialized; a writer that finds the database locked waits up to the busy timeout. Operations that read and then write, such as claiming or removing a version, run in IMMEDIATE transactions that take the write lock before they read.

## Disk space

SQLite does not shrink the database file when rows are deleted. Deleted rows become free pages, and in WAL mode the deletes are first written to `documents.db-wal`, so the files on disk can grow after a removal.

After a bulk delete (`removeVersion` and `removeAllDocuments`) the store runs a passive WAL checkpoint. It never waits on readers or writers, so search stays available. It does not shrink `documents.db`. Deleting a single page during a refresh does not checkpoint.

The `compact` command, also available against a remote worker with `--server-url`, reclaims the space. It first merges the full-text index, because FTS5 keeps deleted text in its index until a merge drops it. It then rewrites the file with `VACUUM`. `VACUUM` takes an exclusive lock and blocks readers, so run `compact` while the store is idle. SQLite's temporary copy of the database goes to disk rather than memory, which keeps memory use low but needs enough free disk space for that copy. In-memory databases skip compaction.
