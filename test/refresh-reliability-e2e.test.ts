import fs from "node:fs";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { HttpResponse, http } from "msw";
import * as sqliteVec from "sqlite-vec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { PipelineManager } from "../src/pipeline/PipelineManager";
import { EventBusService } from "../src/events";
import { DocumentStore } from "../src/store/DocumentStore";
import { openDatabase } from "../src/store/openDatabase";
import { loadConfig } from "../src/utils/config";
import { leafPage, mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";
import { server } from "./mock-server";

describe("automatic refresh over the shared pipeline", () => {
  const site = mockSite("https://freshness.example.com");
  const h = usePipelineHarness({ library: "freshness", version: "latest", defaults: { url: site.url("/"), maxDepth: 0 } });

  async function seed() {
    site.page("/", leafPage("Reference", "Stable zebra documentation."));
    const job = await h.scrape();
    expect(job.status).toBe(PipelineJobStatus.COMPLETED);
    if (job.versionId === undefined) throw new Error("Missing version");
    return job.versionId;
  }

  function makeDue(id: number) {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - 25 * 3600_000);
    h.docService.refresh.checking(id);
    clock.mockRestore();
  }

  it("serves the published snapshot immediately while an expired source check runs", async () => {
    const id = await seed();
    const batch = h.docService.refresh.get(id).batchId;
    await h.pipelineManager.configureRefresh({ library: "freshness", version: "latest" }, "tracking");
    makeDue(id);
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    site.respond("/", async () => { await gate; return HttpResponse.html(leafPage("Reference", "New zebra documentation.")); });
    try {
      const result = await h.docService.searchPublished("freshness", "latest", "zebra");
      expect(result.metadata.batchId).toBe(batch);
      expect(result.results[0].content).toContain("Stable zebra");
      await vi.waitFor(() => expect(h.docService.collections.list().some(job => job.state.automatic && job.status === "running")).toBe(true));
      release();
      await vi.waitFor(() => expect(h.docService.refresh.get(id).batchId).not.toBe(batch));
      expect(await h.contentOf(site.url("/"))).toContain("New zebra");
    } finally { release(); }
  });

  it("pauses a manually cancelled automatic task until explicit resume", async () => {
    const id = await seed();
    makeDue(id);
    site.stall("/");
    await h.pipelineManager.configureRefresh({ library: "freshness", version: "latest" }, "tracking");
    await vi.waitFor(() => expect(h.docService.collections.list().some(job => job.state.automatic && job.status === "running")).toBe(true));
    const automatic = h.docService.collections.list().find(job => job.state.automatic);
    if (!automatic) throw new Error("Missing automatic task");
    await h.pipelineManager.cancelJob(automatic.id);
    await h.finish(automatic.id);
    expect(h.docService.refresh.get(id).pausedReason).toBe("USER_CANCELLED");
    await h.docService.searchPublished("freshness", "latest", "zebra");
    expect(h.docService.refresh.due()).toEqual([]);
    site.page("/", leafPage("Reference", "Stable zebra documentation."));
    await h.pipelineManager.configureRefresh({ library: "freshness", version: "latest" }, "tracking", true);
    expect(h.docService.refresh.get(id).pausedReason).toBeNull();
  });

  it("does not reset the two-hour execution deadline when a worker restarts", async () => {
    const id = await seed();
    await h.pipelineManager.stop();
    const previous = h.docService.collections.list()[0];
    const jobId = randomUUID();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - 2 * 3600_000 - 1);
    try {
      await h.docService.claimVersion("freshness", "latest", "replace", { collection: {
        ...previous.state, request: { ...previous.state.request, jobId, attemptId: randomUUID() },
        phase: "local_collecting", automatic: true, refresh: true, staged: false, attempts: [],
      } });
      const lease = h.docService.collections.acquire(jobId, "previous-worker", 1);
      if (!lease) throw new Error("Missing previous execution");
      h.docService.collections.release(lease);
    } finally { clock.mockRestore(); }
    const requestsBeforeRecovery = site.requests.length;
    const restarted = new PipelineManager(h.docService, new EventBusService(), { appConfig: h.config, interruptedJobs: "recover" });
    try {
      await restarted.start();
      await expect(restarted.waitForJobCompletion(jobId)).rejects.toThrow("two-hour deadline");
      expect((await restarted.getJob(jobId))?.failure?.code).toBe("TIMEOUT");
      expect(h.docService.refresh.get(id).retryCount).toBe(1);
      expect(site.requests).toHaveLength(requestsBeforeRecovery);
      expect(await h.contentOf(site.url("/"))).toContain("Stable zebra");
    } finally { await restarted.stop(); }
  });
});

describe("embedding failure at query and publication boundaries", () => {
  const site = mockSite("https://embedding-freshness.example.com");
  const h = usePipelineHarness({ library: "vectors", version: "1", embeddingModel: "openai:text-embedding-3-small", defaults: { url: site.url("/"), maxDepth: 0 }, configure: () => { vi.stubEnv("OPENAI_API_KEY", "offline-fixture-only"); } });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("marks FTS fallback explicitly and retains the vector publication when indexing fails", async () => {
    site.page("/", leafPage("Vectors", "Stable zebra reference."));
    const initial = await h.scrape();
    expect(initial.status).toBe(PipelineJobStatus.COMPLETED);
    const before = await h.docService.searchPublished("vectors", "1", "zebra");
    expect(before.metadata.searchMode).toBe("hybrid");
    server.use(http.post("https://api.openai.com/v1/embeddings", () => HttpResponse.json({ error: { message: "Fixture unavailable" } }, { status: 401 })));
    const degraded = await h.docService.searchPublished("vectors", "1", "zebra");
    expect(degraded.metadata.searchMode).toBe("fts-fallback");
    expect(degraded.results[0].content).toContain("Stable zebra");
    site.page("/", leafPage("Vectors", "Changed zebra reference."));
    const failed = await h.refresh();
    expect(failed.failure?.code).toBe("EMBEDDING");
    expect((await h.docService.searchPublished("vectors", "1", "zebra")).metadata.batchId).toBe(before.metadata.batchId);
    expect(await h.contentOf(site.url("/"))).toContain("Stable zebra");
  });
});

describe("file-backed migration and durable policy", () => {
  const directories: string[] = [];
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  function fixture() {
    const directory = mkdtempSync(path.join(tmpdir(), "docs-refresh-durable-"));
    directories.push(directory);
    const config = loadConfig();
    config.app.embeddingModel = "";
    return { directory, config, dbPath: path.join(directory, "documents.db") };
  }

  it("keeps the retry cycle and pause after reopening the database", async () => {
    const { config, dbPath } = fixture();
    let store = new DocumentStore(dbPath, config);
    await store.initialize();
    const id = await store.resolveVersionId("persisted", "latest");
    store.refresh.configure(id, "tracking");
    store.refresh.failed(id, { code: "TIMEOUT", stage: "source", retryable: true, message: "temporary" });
    const state = store.refresh.get(id);
    await store.shutdown();
    store = new DocumentStore(dbPath, config);
    try {
      await store.initialize();
      expect(store.refresh.get(id)).toEqual(state);
      store.refresh.pause(id, "USER_CANCELLED");
    } finally { await store.shutdown(); }
    store = new DocumentStore(dbPath, config);
    try {
      await store.initialize();
      expect(store.refresh.get(id)).toMatchObject({ pausedReason: "USER_CANCELLED", retryCount: 1, nextAttemptAt: null });
    } finally { await store.shutdown(); }
  });

  it("verifies a readable backup before migrating an existing unverified baseline", async () => {
    const { directory, config, dbPath } = fixture();
    let store = new DocumentStore(dbPath, config);
    await store.initialize();
    const id = await store.resolveVersionId("legacy", "1");
    await store.addDocumentsByVersionId(id, 0, {
      url: "https://example.com/legacy", title: "Legacy", sourceContentType: "text/plain", contentType: "text/plain", textContent: "Legacy zebra text", links: [], errors: [],
      chunks: [{ content: "Legacy zebra text", types: ["text"], section: { level: 1, path: ["Legacy"] } }],
    });
    await store.shutdown();
    const old = openDatabase(dbPath);
    try {
      sqliteVec.load(old);
      old.exec("DROP TRIGGER refresh_after_version_insert; DROP TABLE version_refresh; DROP TABLE collection_worker; DELETE FROM _schema_migrations WHERE id = '022-add-refresh-reliability.sql'");
    } finally { old.close(); }
    store = new DocumentStore(dbPath, config);
    try {
      await store.initialize();
      expect(await store.countChunksByVersionId(id)).toBe(1);
      expect(store.refresh.get(id)).toMatchObject({ mode: "manual", publishedAt: null, verifiedAt: null, checkedAt: null });
      const backups = readdirSync(directory).filter(file => file.endsWith(".bak"));
      expect(backups).toHaveLength(1);
      const backup = openDatabase(path.join(directory, backups[0]), { readonly: true });
      try {
        sqliteVec.load(backup);
        expect(backup.pragma("quick_check", { simple: true })).toBe("ok");
        expect(backup.prepare("SELECT content FROM documents").get()).toEqual({ content: "Legacy zebra text" });
        expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'version_refresh'").get()).toBeUndefined();
      } finally { backup.close(); }
    } finally { await store.shutdown(); }
  });

  it("leaves the old schema unchanged when backup disk space is unavailable", async () => {
    const { directory, config, dbPath } = fixture();
    const original = new DocumentStore(dbPath, config);
    await original.initialize();
    await original.resolveVersionId("legacy", "1");
    await original.shutdown();
    const old = openDatabase(dbPath);
    try {
      old.exec("DROP TRIGGER refresh_after_version_insert; DROP TABLE version_refresh; DROP TABLE collection_worker; DELETE FROM _schema_migrations WHERE id = '022-add-refresh-reliability.sql'");
    } finally { old.close(); }
    const disk = fs.statfsSync(directory);
    vi.spyOn(fs, "statfsSync").mockReturnValue({ ...disk, bavail: 0 } as ReturnType<typeof fs.statfsSync>);
    syncBuiltinESMExports();
    const store = new DocumentStore(dbPath, config);
    try {
      await expect(store.initialize()).rejects.toThrow(/Insufficient free disk space for the pre-migration backup/);
    } finally { await store.shutdown(); }
    const unchanged = openDatabase(dbPath, { readonly: true });
    try {
      expect(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE name = 'version_refresh'").get()).toBeUndefined();
      expect(unchanged.prepare("SELECT count(*) AS count FROM versions").get()).toEqual({ count: 1 });
      expect(readdirSync(directory).filter(file => file.endsWith(".bak"))).toEqual([]);
    } finally { unchanged.close(); }
  });

  it("rejects new collection admission when the disk reserve is unavailable", async () => {
    const { directory, config, dbPath } = fixture();
    const store = new DocumentStore(dbPath, config);
    await store.initialize();
    try {
      const disk = fs.statfsSync(directory);
      vi.spyOn(fs, "statfsSync").mockReturnValue({ ...disk, bavail: 0 } as ReturnType<typeof fs.statfsSync>);
      syncBuiltinESMExports();
      expect(() => store.assertUpdateResources(1)).toThrow(/Insufficient free disk/);
    } finally { await store.shutdown(); }
  });
});
