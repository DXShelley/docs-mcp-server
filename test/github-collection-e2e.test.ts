import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { EmbeddingError, VersionAlreadyExistsError } from "../src/store/errors";
import { BrowserFetcher } from "../src/scraper/fetcher/BrowserFetcher";
import { HttpStatusError } from "../src/utils/errors";
import { hubPage, llmsTxt, mockSite } from "./mock-site";
import { server } from "./mock-server";
import { usePipelineHarness } from "./pipeline-harness";
import { mockCollectionRunner } from "./github-collection-fixture";
import type { ScrapeCompletion } from "../src/scraper/failures";

describe("GitHub collection through the shared pipeline", () => {
  const site = mockSite("https://collection.example.com");
  const harness = usePipelineHarness({
    library: "collection-docs", version: "1.0",
    defaults: { url: "https://collection.example.com/docs" },
    configure(config) {
      config.githubCollection = { repository: "owner/collection", ref: "collection-v1" };
      vi.stubEnv("DOCS_MCP_GITHUB_COLLECTION_TOKEN", "test-collection-token");
    },
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  function githubRequests(): string[] {
    const requests: string[] = [];
    server.use(http.all("https://api.github.com/*", ({ request }) => {
      requests.push(request.url);
      return new HttpResponse(null, { status: 500 });
    }));
    return requests;
  }

  async function seed() {
    site.page("/docs", "<h1>Published</h1><p>Original durable text.</p>", { etag: '"old"' });
    const job = await harness.scrape();
    expect(job.status).toBe(PipelineJobStatus.COMPLETED);
    return job;
  }

  it("publishes a complete local collection without contacting GitHub", async () => {
    const requests = githubRequests();
    site.page("/docs", '<h1>Documentation</h1><a href="/docs/guide">Guide</a>');
    site.page("/docs/guide", "<h1>Guide</h1><p>Local indexing succeeds.</p>");
    const job = await harness.scrape();
    expect(job.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await harness.search("succeeds")).not.toHaveLength(0);
    expect(harness.docService.collections.get(job.id)?.publishedAt).not.toBeNull();
    const events = await harness.pipelineManager.getJobHistory(job.id);
    expect(events.at(-1)?.action).toBe("Publication committed");
    expect(events.map(event => event.action)).toContain("Staged index ready");
    expect(requests).toEqual([]);
  });

  it("keeps the published root searchable when an ordinary refresh returns 404", async () => {
    await seed();
    site.notFound("/docs");
    const job = await harness.refresh();
    expect(job.status).toBe(PipelineJobStatus.FAILED);
    expect(harness.docService.collections.get(job.id)?.state.failure?.code).toBe("NOT_FOUND");
    expect(job.warning).toContain("Previously published documentation");
    expect(await harness.contentOf(site.url("/docs"))).toContain("Original durable text");
    expect(await harness.search("durable")).not.toHaveLength(0);
  });

  it("imports the same remote run after its initial workflow title becomes available", async () => {
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(
      new HttpStatusError("Public source denied access", false, 403),
    );
    const runner = await mockCollectionRunner();
    const api = "https://api.github.com/repos/owner/collection";
    let reads = 0;
    server.use(
      http.get(`${api}/actions/workflows/collect-docs.yml`, () =>
        HttpResponse.json({
          id: 9, name: "Collect public documentation",
          path: ".github/workflows/collect-docs.yml", state: "active",
        }),
      ),
      http.get(`${api}/actions/runs/:id`, ({ params }) => {
        const id = Number(params.id);
        const remote = runner.runs.get(id);
        if (!remote) return new HttpResponse(null, { status: 404 });
        const pending = ++reads === 1;
        return HttpResponse.json({
          id, workflow_id: 9, path: ".github/workflows/collect-docs.yml",
          event: "workflow_dispatch", head_branch: "collection-v1",
          head_sha: "a".repeat(40), run_attempt: 1,
          status: pending ? "queued" : "completed", conclusion: pending ? null : "success",
          display_title: pending ? "Collect public documentation"
            : `docs-collection-${remote.request.jobId}-${remote.request.attemptId}`,
          created_at: remote.completedAt, updated_at: remote.completedAt,
        });
      }),
    );
    const job = await harness.scrape();
    expect(job.status, job.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(runner.requests).toHaveLength(1);
    expect(reads).toBeGreaterThanOrEqual(2);
    const history = await harness.pipelineManager.getJobHistory(job.id);
    expect(history.map(event => event.action)).toEqual(expect.arrayContaining(["Triggering GitHub workflow", "Workflow trigger confirmed", "Installing dependencies", "Fetching, parsing and splitting on GitHub runner", "Uploading collection artifact", "Downloading and validating collection artifact", "Publication committed"]));
    expect(await harness.search("remotequartz")).not.toHaveLength(0);
    expect(harness.docService.collections.get(job.id)?.publishedAt).not.toBeNull();
  });

  it("keeps all published content and settings after partial local failure", async () => {
    await seed();
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(new HttpStatusError("Source rate limited", false, 429));
    const requests = githubRequests();
    site.page("/replacement", '<h1>Partial</h1><a href="/replacement/limited">More</a>');
    site.respond("/replacement/limited", () => new HttpResponse(null, { status: 429 }));
    const job = await harness.scrape({ url: site.url("/replacement"), ignoreErrors: true }, { onExisting: "replace" });
    expect(job.status).toBe(PipelineJobStatus.FAILED);
    expect(job.error?.message).toContain("rate limited");
    expect(await harness.storedUrls()).toEqual([site.url("/docs")]);
    expect(await harness.contentOf(site.url("/docs"))).toContain("Original durable text");
    expect(await harness.search("Partial")).toEqual([]);
    expect((await harness.docService.getScraperOptions(job.versionId ?? 0))?.sourceUrl).toBe(site.url("/docs"));
    expect(requests).toEqual([]);
  });

  it("reserves the version without changing its published source before completion", async () => {
    const old = await seed();
    site.stall("/replacement");
    const id = await harness.enqueueScrape({ url: site.url("/replacement") }, { onExisting: "replace" });
    await site.waitForRequest("/replacement");
    expect(await harness.search("durable")).not.toHaveLength(0);
    expect((await harness.docService.getScraperOptions(old.versionId ?? 0))?.sourceUrl).toBe(site.url("/docs"));
    await expect(harness.enqueueScrape()).rejects.toBeInstanceOf(VersionAlreadyExistsError);
    expect(harness.docService.collections.get(id)?.status).toBe("running");
    await harness.pipelineManager.cancelJob(id);
    expect((await harness.finish(id)).status).toBe(PipelineJobStatus.CANCELLED);
    expect(await harness.contentOf(site.url("/docs"))).toContain("Original durable text");
  });

  it("replaces the whole version after a child access failure without publishing local partial content", async () => {
    await seed();
    site.page("/replacement", '<h1>Local partial</h1><a href="/replacement/blocked">More</a>');
    site.respond("/replacement/blocked", () => new HttpResponse(null, { status: 403 }));
    // The source's browser response is isolated from this host's Chromium installation.
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(new HttpStatusError("Public source denied access", false, 403));
    const runner = await mockCollectionRunner(async (request) => {
      const state = harness.docService.collections.get(request.jobId)?.state;
      expect(state?.attempts).toMatchObject([{ dispatchPending: true, request }]);
      expect(await harness.contentOf(site.url("/docs"))).toContain("Original durable text");
      expect(await harness.search("partial")).toEqual([]);
    });
    const job = await harness.scrape({ url: site.url("/replacement"), ignoreErrors: true }, { onExisting: "replace" });
    expect(job.status, job.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]).toMatchObject({ library: "collection-docs", version: "1.0", sourceUrl: site.url("/replacement") });
    expect(JSON.stringify(runner.requests)).not.toContain("test-collection-token");
    expect(JSON.stringify(runner.requests)).not.toMatch(/initialQueue|pageId|embedding|headers/);
    expect(await harness.storedUrls()).toEqual([site.url("/replacement"), site.url("/replacement/guide")]);
    expect(await harness.search("remotequartz")).toEqual(expect.arrayContaining([expect.objectContaining({ contentUrl: expect.stringContaining(".md") })]));
    expect(await harness.contentOf(site.url("/replacement/guide"))).toContain("remotequartz complete content 1");
  });

  it.each([
    { headers: { Authorization: "source-secret" } },
    { url: "file:///public-guide.md" },
    { url: "http://127.0.0.1/docs" },
    { url: "https://collection.example.com/docs?token=source-secret" },
    { url: "https://github.com/owner/private" },
  ])("stages excluded remote source modes locally: %j", async (options) => {
    vi.stubEnv("GITHUB_TOKEN", "source-github-secret");
    await harness.pipelineManager.stop();
    const id = await harness.enqueueScrape(options);
    expect(harness.docService.collections.get(id)?.state.localOnly).toBe(true);
    expect((await harness.pipelineManager.getJob(id))?.status).toBe(PipelineJobStatus.QUEUED);
  });

  it("stages appends locally without runner dispatch", async () => {
    await harness.pipelineManager.stop();
    const id = await harness.enqueueScrape({ clean: false });
    expect(harness.docService.collections.get(id)?.state).toMatchObject({ localOnly: true });
    expect((await harness.pipelineManager.getJob(id))?.status).toBe(PipelineJobStatus.QUEUED);
  });

  it("refreshes Markdown from its content URL with the original validator and deletes only after success", async () => {
    site.page("/llms.txt", llmsTxt([site.url("/docs/guide.md")]), { type: "text/plain" });
    site.page("/docs", hubPage(["/docs/guide", "/docs/removed"]), { etag: '"home"' });
    site.page("/docs/guide.md", "# Guide\n\nPublished Markdown.", { type: "text/markdown", etag: '"markdown"' });
    site.page("/docs/guide", "<h1>Guide</h1><p>HTML alternative.</p>");
    site.page("/docs/removed", "<h1>Removed</h1><p>Old page.</p>");
    expect((await harness.scrape()).status).toBe(PipelineJobStatus.COMPLETED);
    site.notFound("/docs/removed");
    const smaller = await harness.refresh();
    expect(smaller.failure?.code).toBe("SHRINKAGE");
    expect((await harness.approve(smaller)).status).toBe(PipelineJobStatus.COMPLETED);
    expect(site.requestsTo("/docs/guide.md").at(-1)?.ifNoneMatch).toBe('"markdown"');
    expect(await harness.contentOf(site.url("/docs/guide"))).toContain("Published Markdown");
    expect((await harness.storedPage(site.url("/docs/guide")))?.content_url).toBe(site.url("/docs/guide.md"));
    expect(await harness.storedUrls()).toEqual([site.url("/docs"), site.url("/docs/guide")]);
  });

  it("uses the same managed branch when re-collecting with stored options", async () => {
    await seed();
    site.page("/docs", "<h1>Updated</h1><p>Stored options replacement.</p>");
    const id = await harness.pipelineManager.enqueueJobWithStoredOptions("collection-docs", "1.0");
    expect((await harness.finish(id)).status).toBe(PipelineJobStatus.COMPLETED);
    expect(harness.docService.collections.get(id)?.status).toBe("completed");
    expect(await harness.contentOf(site.url("/docs"))).toContain("Stored options replacement");
  });

  it("preserves hash route identities and their effective browser mode through remote import", async () => {
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(new HttpStatusError("Public source denied access", false, 403));
    const runner = await mockCollectionRunner();
    const sourceUrl = site.url("/docs#/alpha");
    const job = await harness.scrape({ url: sourceUrl, preserveHashes: true });
    expect(job.status, job.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(runner.requests[0].options).toMatchObject({ preserveHashes: true, scrapeMode: "playwright" });
    expect(await harness.storedUrls()).toEqual([sourceUrl, `${sourceUrl}/guide`]);
  });

  async function failedImport() {
    await seed();
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(new HttpStatusError("Public source denied access", false, 403));
    const runner = await mockCollectionRunner();
    vi.spyOn(harness.docService, "prepareStagedVersion").mockRejectedValueOnce(new EmbeddingError("private provider response"));
    const job = await harness.scrape({}, { onExisting: "replace" });
    expect(job.status).toBe(PipelineJobStatus.FAILED);
    expect(job.error?.message).not.toContain("private provider response");
    return { job, runner };
  }

  it("reuses a successful artifact on refresh after an import failure without collecting again", async () => {
    const { job, runner } = await failedImport();
    const sourceRequests = site.requests.length;
    const retried = await harness.refresh();
    expect(retried.status, retried.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(retried.id).toBe(job.id);
    expect(site.requests).toHaveLength(sourceRequests);
    expect(runner.requests).toHaveLength(1);
    expect(harness.docService.collections.get(retried.id)?.state.artifact?.runId).toBe(101);
    expect(await harness.contentOf(site.url("/docs/guide"))).toContain("remotequartz");
  });

  it("retries delivery of the original successful run without recollecting the source", async () => {
    await seed();
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(
      new HttpStatusError("Public source denied access", false, 403),
    );
    const runner = await mockCollectionRunner();
    let corrupt = true;
    server.use(http.get("https://collection.blob.core.windows.net/:file", ({ params }) => {
      const run = runner.runs.get(Number(String(params.file).replace(".zip", "")));
      if (!run) return new HttpResponse(null, { status: 404 });
      const bytes = new Uint8Array(run.zip);
      if (corrupt) bytes[0] ^= 1;
      return new HttpResponse(bytes);
    }));
    const failed = await harness.scrape({}, { onExisting: "replace" });
    expect(failed.status).toBe(PipelineJobStatus.FAILED);
    expect(harness.docService.collections.get(failed.id)?.state.failure?.code).toBe("ARTIFACT_INVALID");
    expect(await harness.search("durable")).not.toHaveLength(0);
    const requests = site.requests.length;
    corrupt = false;
    const retried = await harness.refresh();
    expect(retried.status, retried.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(retried.id).not.toBe(failed.id);
    expect(runner.requests).toHaveLength(1);
    expect(site.requests).toHaveLength(requests);
    expect(harness.docService.collections.get(retried.id)?.state.artifact?.runId).toBe(101);
    expect(await harness.search("remotequartz")).not.toHaveLength(0);
  });

  it("recollects after a failed source result instead of reusing its delivered artifact", async () => {
    await seed();
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(
      new HttpStatusError("Public source denied access", false, 403),
    );
    const behavior: { completion?: ScrapeCompletion } = {
      completion: { reason: "failed", outcomes: {}, failures: [{ code: "NOT_FOUND", stage: "source", retryable: false, message: "Source missing.", statusCode: 404 }] },
    };
    const runner = await mockCollectionRunner(undefined, behavior);
    expect((await harness.scrape({}, { onExisting: "replace" })).status).toBe(PipelineJobStatus.FAILED);
    expect(await harness.search("durable")).not.toHaveLength(0);
    behavior.completion = undefined;
    expect((await harness.refresh()).status).toBe(PipelineJobStatus.COMPLETED);
    expect(runner.requests).toHaveLength(2);
  });

  it("does not reuse an artifact after the user changes collection settings", async () => {
    const { runner } = await failedImport();
    const id = await harness.pipelineManager.enqueueRefreshJob("collection-docs", "1.0", { preserveHashes: true });
    const job = await harness.finish(id);
    expect(job.status, job.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1].options.preserveHashes).toBe(true);
  });

  it("rejects an expired local artifact and starts a new collection only on the next explicit refresh", async () => {
    const { runner } = await failedImport();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * 24 * 60 * 60_000 });
    const expired = await harness.refresh();
    expect(expired.status).toBe(PipelineJobStatus.FAILED);
    expect(harness.docService.collections.get(expired.id)?.state.failure?.code).toBe("ARTIFACT_EXPIRED");
    expect(runner.requests).toHaveLength(1);
    expect(await harness.contentOf(site.url("/docs"))).toContain("Original durable text");
    const fresh = await harness.refresh();
    expect(fresh.status, fresh.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(runner.requests).toHaveLength(2);
  });
});

describe("remote collection with local embeddings", () => {
  const site = mockSite("https://collection.example.com");
  const harness = usePipelineHarness({
    library: "remote-embeddings", version: "1.0", embeddingModel: "openai:text-embedding-3-small",
    defaults: { url: "https://collection.example.com/docs" },
    configure(config) {
      config.githubCollection = { repository: "owner/collection", ref: "collection-v1" };
      vi.stubEnv("DOCS_MCP_GITHUB_COLLECTION_TOKEN", "test-collection-token");
      vi.stubEnv("OPENAI_API_KEY", "local-only-embedding-secret");
    },
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("embeds returned chunks on the deployment process while preserving source and version", async () => {
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(new HttpStatusError("Public source denied access", false, 403));
    const runner = await mockCollectionRunner();
    const embeddingInputs: unknown[] = [];
    server.use(http.post("https://api.openai.com/v1/embeddings", async ({ request }) => {
      embeddingInputs.push(await request.clone().json());
    }));
    const job = await harness.scrape();
    expect(job.status, job.error?.message).toBe(PipelineJobStatus.COMPLETED);
    expect(JSON.stringify(embeddingInputs)).toContain("remotequartz");
    expect(JSON.stringify(runner.requests)).not.toContain("local-only-embedding-secret");
    const results = await harness.search("remotequartz");
    expect(results[0]).toMatchObject({ url: site.url("/docs"), contentUrl: site.url("/docs.md") });
    expect(harness.docService.collections.get(job.id)?.state.importProgress).toMatchObject({ pagesProcessed: 2, pagesTotal: 2, chunksIndexed: 2 });
  });
});
