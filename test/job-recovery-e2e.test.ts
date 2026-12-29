/**
 * E2E test for jobs a process leaves unfinished when it crashes, and for jobs
 * another live process still runs.
 *
 * Spawns a worker, starts a scrape of a slow local site, kills the worker with
 * SIGKILL mid-scrape, and starts a new server on the same store. With job
 * recovery (the worker's default) the new worker scrapes the version again to
 * the end; with `--no-resume`, or as `web`, it marks the version failed. A
 * local `scrape` that runs on the store in between leaves the crashed job to
 * the next worker. A `web` started beside a worker that is still scraping
 * leaves that job running.
 *
 * Every process marks its running jobs alive every 200 ms, so a server finds a
 * crashed job about two seconds after the crash.
 */

import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBusService } from "../src/events";
import { GitHubCollectionClient } from "../src/pipeline/collection/GitHubCollectionClient";
import { PipelineManager, interruptedAfterMs } from "../src/pipeline/PipelineManager";
import { ScrapeMode } from "../src/scraper/types";
import { createApiClient } from "../src/services/apiClient";
import { DocumentManagementService } from "../src/store/DocumentManagementService";
import { CollectionLeaseError } from "../src/store/CollectionStore";
import { loadConfig, type AppConfig } from "../src/utils/config";
import { mockCollectionRunner } from "./github-collection-fixture";
import { server } from "./mock-server";
import {
  HTML_FIXTURE_URL,
  runCli,
  startRunningSlowJob,
  startSlowSite,
  startWeb,
  startWorker,
  stopChildProcess,
  withStore,
  writeTestConfig,
} from "./test-helpers";

const JOB_HEARTBEAT_MS = 200;

describe("Managed collection recovery", () => {
  let config: AppConfig;
  let service: DocumentManagementService;
  let bus: EventBusService;
  let runner: Awaited<ReturnType<typeof mockCollectionRunner>>;
  const managers: PipelineManager[] = [];
  const connections: DocumentManagementService[] = [];
  const signal = () => new AbortController().signal;
  const client = () => new GitHubCollectionClient({ repository: "owner/collection", ref: "collection-v1", token: "test-token" });

  async function connect() {
    bus = new EventBusService();
    const connection = new DocumentManagementService(bus, config);
    await connection.initialize();
    connections.push(connection);
    return connection;
  }
  function manager(policy: "fail" | "recover" | "leave" = "fail", connection = service) {
    const instance = new PipelineManager(connection, bus, { interruptedJobs: policy, appConfig: config });
    managers.push(instance);
    return instance;
  }
  beforeEach(async () => {
    vi.stubEnv("DOCS_MCP_GITHUB_COLLECTION_TOKEN", "test-token");
    config = loadConfig();
    config.app.storePath = mkdtempSync(path.join(tmpdir(), "managed-recovery-"));
    config.app.embeddingModel = "";
    config.githubCollection = { repository: "owner/collection", ref: "collection-v1" };
    config.scraper.jobHeartbeatMs = 200;
    service = await connect();
    runner = await mockCollectionRunner();
  });
  afterEach(async () => {
    for (const instance of managers.splice(0)) await instance.stop();
    for (const connection of connections.splice(0)) await connection.shutdown();
    rmSync(config.app.storePath, { recursive: true, force: true, maxRetries: 3 });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function checkpoint(phase: "waiting_github" | "dispatch_pending" | "github_collecting" | "downloading" | "importing" | "publishing") {
    const id = await manager().enqueueScrapeJob("recoverable", "1", { library: "recoverable", version: "1", url: "https://recovery.example.com/docs", scrapeMode: ScrapeMode.Fetch });
    const lease = service.collections.acquire(id, "previous-process", 60_000);
    if (!lease) throw new Error("Expected initial lease");
    const request = service.collections.assertLease(lease).state.request;
    service.collections.save(lease, { phase: "waiting_github" });
    if (phase !== "waiting_github") {
      const runId = await client().dispatch(request, signal());
      service.collections.save(lease, { phase: "github_collecting", attempts: [{ request, dispatchPending: phase === "dispatch_pending", ...(phase === "dispatch_pending" ? {} : { runId, runAttempt: 1, workflowId: 9 }) }] });
      if (["downloading", "importing", "publishing"].includes(phase)) {
        const run = await client().getRun(request, runId, signal());
        const artifact = await client().getArtifact(request, run, signal());
        service.collections.save(lease, { phase: "downloading", artifact });
        if (["importing", "publishing"].includes(phase)) {
          const downloaded = await client().downloadArtifact(artifact, path.join(config.app.storePath, "collections", `${id}.zip`), signal());
          service.collections.save(lease, { ...downloaded, phase: "importing" });
        }
      }
    }
    service.collections.release(lease);
    return id;
  }
  async function reopen() {
    await service.shutdown();
    connections.splice(connections.indexOf(service), 1);
    service = await connect();
  }

  it.each(["waiting_github", "dispatch_pending", "github_collecting", "downloading", "importing"] as const)("resumes %s under the original job without --resume or a duplicate dispatch", async (phase) => {
    const id = await checkpoint(phase);
    await reopen();
    const restarted = manager();
    await restarted.start();
    await restarted.waitForJobCompletion(id);
    expect(await restarted.getJob(id)).toMatchObject({ id, status: "completed", phase: "publishing", attempt: 1, importProgress: { pagesProcessed: 2, pagesTotal: 2 } });
    expect(runner.requests).toHaveLength(1);
    expect(await service.getPagesByVersionId(service.collections.get(id)?.versionId ?? 0)).toHaveLength(2);
  });

  it.each(["leave", "readonly"] as const)("does not take over managed work in %s mode", async (mode) => {
    const id = await checkpoint("github_collecting");
    const before = service.collections.get(id);
    if (mode === "readonly") config.app.readOnly = true;
    const reader = manager(mode === "leave" ? "leave" : "fail");
    await reader.start();
    expect(service.collections.get(id)).toEqual(before);
    expect(await reader.getJob(id)).toMatchObject({ id, phase: "github_collecting" });
    expect(runner.requests).toHaveLength(1);
  });

  it("rejects a second worker while allowing its connection to read the first worker's job", async () => {
    const id = await checkpoint("dispatch_pending");
    const second = await connect();
    const firstManager = manager();
    const secondManager = manager("fail", second);
    await firstManager.start();
    await expect(secondManager.start()).rejects.toThrow("Another collection worker owns this store");
    await firstManager.waitForJobCompletion(id);
    expect((await secondManager.getJob(id))?.status).toBe("completed");
    expect(runner.requests).toHaveLength(1);
    expect(await second.getPagesByVersionId(service.collections.get(id)?.versionId ?? 0)).toHaveLength(2);
  });

  it("fences all writes from an expired executor when another connection takes its lease", async () => {
    const id = await checkpoint("importing");
    const old = service.collections.acquire(id, "expired", 1);
    if (!old) throw new Error("Expected old lease");
    await sleep(5);
    const second = await connect();
    const current = second.collections.acquire(id, "current", 60_000);
    if (!current) throw new Error("Expected takeover");
    const page = { url: "https://recovery.example.com/docs", title: "Late", depth: 0, sourceContentType: "text/markdown", contentType: "text/markdown", etag: null, lastModified: null, chunks: [] };
    expect(() => service.stageCollectionPage(old, page)).toThrow(CollectionLeaseError);
    expect(() => service.resetStagedVersion(old)).toThrow(CollectionLeaseError);
    expect(() => service.publishStagedVersion(old)).toThrow(CollectionLeaseError);
    expect(() => service.collections.save(old, { phase: "publishing" })).toThrow(CollectionLeaseError);
    expect(() => service.collections.fail(old, { code: "INDEX", stage: "import", retryable: true, message: "Late error" })).toThrow(CollectionLeaseError);
    expect(second.collections.assertLease(current).owner).toBe("current");
    second.collections.release(current);
  });

  it.each(["cancel", "publish"] as const)("preserves the first committed decision when %s commits first", async (first) => {
    const id = await checkpoint("waiting_github");
    const lease = service.collections.acquire(id, "publisher", 60_000);
    if (!lease) throw new Error("Expected lease");
    service.stageCollectionPage(lease, { url: "https://recovery.example.com/docs", title: "Ready", depth: 0, sourceContentType: "text/markdown", contentType: "text/markdown", etag: null, lastModified: null, chunks: [{ content: "Ready documentation", types: ["text"], section: { level: 0, path: [] } }] });
    service.collections.save(lease, { completion: { reason: "queue-exhausted", outcomes: { empty: 1 }, failures: [] } });
    await service.prepareStagedVersion(lease, signal());
    if (first === "cancel") {
      service.collections.cancel(id);
      expect(() => service.publishStagedVersion(lease)).toThrow(CollectionLeaseError);
      expect(await service.getPagesByVersionId(service.collections.get(id)?.versionId ?? 0)).toEqual([]);
    } else {
      service.publishStagedVersion(lease);
      expect(service.collections.cancel(id)?.status).toBe("completed");
      expect(await service.getPagesByVersionId(service.collections.get(id)?.versionId ?? 0)).toHaveLength(1);
    }
  });

  it("keeps hidden failed artifacts reusable while cleaning expired files and orphan downloads", async () => {
    const id = await checkpoint("importing");
    const lease = service.collections.acquire(id, "importer", 60_000);
    if (!lease) throw new Error("Expected lease");
    service.stageCollectionPage(lease, { url: "https://recovery.example.com/docs", title: "Checkpoint", depth: 0, sourceContentType: "text/markdown", contentType: "text/markdown", etag: null, lastModified: null, chunks: [] });
    service.collections.fail(lease, { code: "INDEX", stage: "import", retryable: true, message: "Retry import." });
    const artifact = service.collections.get(id)?.state.artifact;
    if (!artifact?.localPath) throw new Error("Expected downloaded artifact");
    const orphan = path.join(path.dirname(artifact.localPath), "00000000-0000-4000-8000-000000000000.zip.00000000-0000-4000-8000-000000000001.part");
    writeFileSync(orphan, "incomplete");
    utimesSync(orphan, 0, 0);
    const reader = manager("leave");
    expect(await reader.clearCompletedJobs()).toBe(1);
    expect((await reader.getJobs())).toEqual([]);
    const restarted = manager();
    await restarted.start();
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(artifact.localPath)).toBe(true);
    expect(service.collections.cleanStaging()).toBe(0);
    const retryId = await restarted.enqueueRefreshJob("recoverable", "1");
    await restarted.waitForJobCompletion(retryId);
    expect(runner.requests).toHaveLength(1);
    await restarted.stop();
    const expired = artifact.localPath;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86400_000);
    utimesSync(expired, 0, 0);
    await manager().start();
    expect(existsSync(expired)).toBe(false);
    expect(service.collections.cleanStaging()).toBe(0);
    expect(service.collections.get(id)?.status).toBe("failed");
  });

  it("preserves indexing work across a normal shutdown and resumes the same import", async () => {
    const id = await checkpoint("importing");
    let entered = false;
    vi.spyOn(service, "prepareStagedVersion").mockImplementationOnce(async (_lease, abort) => {
      entered = true;
      await new Promise<void>((_resolve, reject) => abort.addEventListener("abort", () => reject(abort.reason), { once: true }));
    });
    const first = manager();
    await first.start();
    await vi.waitFor(() => expect(entered).toBe(true));
    await first.stop();
    expect(service.collections.get(id)).toMatchObject({ status: "running", owner: null, cancelRequestedAt: null, state: { staged: true, phase: "importing" } });
    await reopen();
    const restarted = manager();
    await restarted.start();
    await restarted.waitForJobCompletion(id);
    expect(runner.requests).toHaveLength(1);
    expect((await restarted.getJob(id))?.status).toBe("completed");
  });

  it("keeps publication completed when the process loses its notification after commit", async () => {
    const id = await checkpoint("importing");
    const publish = service.publishStagedVersion.bind(service);
    vi.spyOn(service, "publishStagedVersion").mockImplementationOnce((lease) => {
      publish(lease);
      throw new Error("Notification transport lost after commit");
    });
    const first = manager();
    await first.start();
    await first.waitForJobCompletion(id);
    await first.stop();
    await reopen();
    const restarted = manager();
    await restarted.start();
    expect(await restarted.getJob(id)).toMatchObject({ status: "completed" });
    expect(await service.getPagesByVersionId(service.collections.get(id)?.versionId ?? 0)).toHaveLength(2);
    expect(runner.requests).toHaveLength(1);
  });

  it("fences cancellation before a failing GitHub request and keeps late results cancelled after restart", async () => {
    const id = await checkpoint("dispatch_pending");
    server.use(http.post("https://api.github.com/repos/owner/collection/actions/runs/:id/cancel", () => {
      expect(service.collections.get(id)?.status).toBe("cancelled");
      return new HttpResponse(null, { status: 403 });
    }));
    await manager("leave").cancelJob(id);
    expect(service.collections.get(id)).toMatchObject({ status: "cancelled", state: { remoteCancellationPending: true } });
    await reopen();
    server.use(http.post("https://api.github.com/repos/owner/collection/actions/runs/:id/cancel", () => new HttpResponse(null, { status: 409 })));
    const restarted = manager();
    await restarted.start();
    await vi.waitFor(() => expect(service.collections.get(id)?.state.remoteCancellationPending).toBe(false));
    expect(await restarted.getJob(id)).toMatchObject({ status: "cancelled" });
    expect(await service.getPagesByVersionId(service.collections.get(id)?.versionId ?? 0)).toEqual([]);
    expect(runner.requests).toHaveLength(1);
  });

  it("preserves the last phase during a connection failure and resumes the original run after restart", async () => {
    const id = await checkpoint("github_collecting");
    let offline = true;
    server.use(http.get("https://api.github.com/repos/owner/collection/actions/runs/:id", () => offline ? new HttpResponse(null, { status: 503 }) : undefined));
    const first = manager();
    await first.start();
    await vi.waitFor(async () => expect(await first.getJob(id)).toMatchObject({ status: "running", phase: "github_collecting", attempt: 1, failure: { retryable: true } }), { timeout: 10_000 });
    await first.stop();
    offline = false;
    const restarted = manager();
    await restarted.start();
    await restarted.waitForJobCompletion(id);
    expect(service.collections.get(id)?.state.attempts).toHaveLength(1);
    expect(runner.requests).toHaveLength(1);
  });
});

/** The status and error message of a library's only version, as stored. */
function storedVersion(storePath: string, library: string) {
  return withStore(storePath, async (store) => {
    const libraries = await store.listLibraries();
    return libraries.find((entry) => entry.library === library)?.versions[0];
  });
}

describe("Interrupted jobs on a shared store", () => {
  let storePath: string;
  let configPath: string;
  let site: Awaited<ReturnType<typeof startSlowSite>>;
  const processes: ChildProcess[] = [];

  const crashedVersion = () => storedVersion(storePath, "crashed");

  /**
   * Starts a worker, has it scrape three slow pages as `crashed@1.0`, and kills
   * it with SIGKILL once the first page is stored, as a crash would.
   */
  async function crashDuringScrape(): Promise<void> {
    const worker = await startWorker(storePath, configPath);
    processes.push(worker.process);
    const { api, close } = createApiClient(worker.url, { subscriptions: false });
    try {
      const jobId = await startRunningSlowJob(api, site.url, "crashed", "1.0", 3);
      await vi.waitFor(
        async () => {
          const job = await api.getJob.query({ id: jobId });
          expect(job?.progressPages ?? 0).toBeGreaterThanOrEqual(1);
        },
        { timeout: 30_000, interval: 100 },
      );
    } finally {
      close();
    }
    const exited = once(worker.process, "exit");
    worker.process.kill("SIGKILL");
    await exited;
    expect((await crashedVersion())?.status).toBe("running");
    await sleep(interruptedAfterMs(JOB_HEARTBEAT_MS) + 100);
  }

  /** Waits until the next server has marked the crashed version failed. */
  async function expectCrashedVersionFailed(): Promise<void> {
    await vi.waitFor(
      async () =>
        expect(await crashedVersion()).toMatchObject({
          status: "failed",
          errorMessage: expect.stringContaining("Job interrupted"),
        }),
      { timeout: 30_000, interval: 200 },
    );
  }

  beforeEach(async () => {
    storePath = mkdtempSync(path.join(tmpdir(), "job-recovery-e2e-"));
    configPath = writeTestConfig(storePath, {
      allowPrivateNetworks: true,
      jobHeartbeatMs: JOB_HEARTBEAT_MS,
    });
    site = await startSlowSite(300, 3);
  });

  afterEach(async () => {
    for (const child of processes.splice(0)) await stopChildProcess(child);
    await site.close();
    rmSync(storePath, { recursive: true, force: true });
  });

  it("scrapes the version again to the end when the next worker recovers jobs", async () => {
    await crashDuringScrape();

    const restarted = await startWorker(storePath, configPath);
    processes.push(restarted.process);

    await vi.waitFor(async () => expect((await crashedVersion())?.status).toBe("completed"), {
      timeout: 30_000,
      interval: 200,
    });
    expect((await crashedVersion())?.counts.uniqueUrls).toBe(3);
  }, 90_000);

  it("leaves the crashed job to the next worker when a local scrape runs first", async () => {
    await crashDuringScrape();

    const scraped = await runCli(
      [
        "scrape",
        "other",
        HTML_FIXTURE_URL,
        "--store-path",
        storePath,
        "--config",
        configPath,
        "--scrape-mode",
        "fetch",
      ],
      40_000,
    );
    expect(scraped.code, scraped.stderr).toBe(0);
    expect((await crashedVersion())?.status).toBe("running");

    const restarted = await startWorker(storePath, configPath);
    processes.push(restarted.process);
    await vi.waitFor(async () => expect((await crashedVersion())?.status).toBe("completed"), {
      timeout: 30_000,
      interval: 200,
    });
  }, 90_000);

  it("marks the version failed when the next worker does not recover jobs", async () => {
    await crashDuringScrape();

    const restarted = await startWorker(storePath, configPath, ["--no-resume"]);
    processes.push(restarted.process);

    await expectCrashedVersionFailed();
  }, 90_000);

  it("marks the version failed when web starts on the store", async () => {
    await crashDuringScrape();

    processes.push((await startWeb(storePath, configPath)).process);

    await expectCrashedVersionFailed();
  }, 90_000);

  it("leaves the job of a live worker running when web starts on the store", async () => {
    // The first page never arrives within the test, so the job writes nothing
    // after it starts and only its heartbeat shows that it is alive
    const hangingSite = await startSlowSite(120_000);
    const worker = await startWorker(storePath, configPath);
    processes.push(worker.process);
    const { api, close } = createApiClient(worker.url, { subscriptions: false });
    try {
      const jobId = await startRunningSlowJob(api, hangingSite.url, "busy", "1.0");

      processes.push((await startWeb(storePath, configPath, ["--server-url", worker.url])).process);
      // Past the bound after which web decides on the version it found running
      await sleep(interruptedAfterMs(JOB_HEARTBEAT_MS) + 1000);

      expect((await storedVersion(storePath, "busy"))?.status).toBe("running");
      expect((await api.getJob.query({ id: jobId }))?.status).toBe("running");
    } finally {
      close();
      await hangingSite.close();
    }
  }, 90_000);
});
