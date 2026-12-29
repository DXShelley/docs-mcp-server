import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBusService } from "../src/events";
import { PipelineManager } from "../src/pipeline/PipelineManager";
import { BrowserFetcher } from "../src/scraper/fetcher/BrowserFetcher";
import { ScrapeMode } from "../src/scraper/types";
import { HttpStatusError } from "../src/utils/errors";
import { server } from "./mock-server";
import { mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";

describe("published HTTP index without a GitHub client", () => {
  const site = mockSite("https://local-index.example.com");
  const harness = usePipelineHarness({
    library: "local-index", version: "1",
    defaults: { url: site.url("/docs"), scrapeMode: ScrapeMode.Fetch },
  });

  async function seed() {
    site.page("/docs", "<h1>Published</h1><p>localquartz durable documentation.</p>");
    expect((await harness.scrape()).status).toBe("completed");
  }

  it("keeps the original index after a failed replacement without runner configuration", async () => {
    await seed();
    site.notFound("/docs");
    const job = await harness.scrape({}, { onExisting: "replace" });
    expect(job.status).toBe("failed");
    expect(harness.docService.collections.get(job.id)?.state.localOnly).toBe(true);
    expect(await harness.search("localquartz")).not.toHaveLength(0);
  });

  it("rejects an empty refresh without deleting the last published page", async () => {
    await seed();
    site.page("/docs", "<html><body></body></html>");
    const job = await harness.refresh();
    expect(job.status).toBe("failed");
    expect(harness.docService.collections.get(job.id)?.state.failure?.code).toBe("EMPTY_COLLECTION");
    expect(await harness.search("localquartz")).not.toHaveLength(0);
  });

  it("stages an append while retaining previously published pages", async () => {
    await seed();
    site.page("/extra", "<h1>Extra</h1><p>appendzircon additional documentation.</p>");
    const job = await harness.scrape({ url: site.url("/extra"), clean: false });
    expect(job.status).toBe("completed");
    expect(await harness.search("localquartz")).not.toHaveLength(0);
    expect(await harness.search("appendzircon")).not.toHaveLength(0);
  });

  it("resumes an append without turning the old pages into a refresh queue", async () => {
    await seed();
    site.page("/extra", "<h1>Extra</h1><p>appendzircon additional documentation.</p>");
    await harness.pipelineManager.stop();
    const id = await harness.enqueueScrape({ url: site.url("/extra"), clean: false });
    const previousRequests = site.requestsTo("/docs").length;
    const restarted = new PipelineManager(harness.docService, new EventBusService(), {
      interruptedJobs: "recover", appConfig: harness.config,
    });
    try {
      await restarted.start();
      await restarted.waitForJobCompletion(id);
      expect((await restarted.getJob(id))?.status).toBe("completed");
      expect(await harness.search("localquartz")).not.toHaveLength(0);
      expect(await harness.search("appendzircon")).not.toHaveLength(0);
      expect(site.requestsTo("/docs")).toHaveLength(previousRequests);
    } finally {
      await restarted.stop();
    }
  });

  it.each([
    "https://user:password@local-index.example.com/docs",
    "https://local-index.example.com/docs?token=source-secret",
  ])("keeps the published index when a credential-bearing URL fails: %s", async (url) => {
    await seed();
    site.notFound("/docs");
    site.notFound("/docs?token=source-secret");
    const job = await harness.scrape({ url }, { onExisting: "replace" });
    expect(job.status).toBe("failed");
    expect(harness.docService.collections.get(job.id)?.state.localOnly).toBe(true);
    expect(await harness.search("localquartz")).not.toHaveLength(0);
  });
});

describe("authenticated HTTP replacement", () => {
  const site = mockSite("https://private-docs.example.com");
  const harness = usePipelineHarness({
    library: "private-index", version: "1",
    defaults: { url: site.url("/docs"), scrapeMode: ScrapeMode.Fetch },
    configure(config) {
      config.githubCollection = { repository: "owner/collection", ref: "collection-v1" };
      vi.stubEnv("DOCS_MCP_GITHUB_COLLECTION_TOKEN", "test-collection-token");
    },
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("keeps old content without dispatching a credential-bearing replacement", async () => {
    site.page("/docs", "<h1>Private</h1><p>privatequartz existing documentation.</p>");
    expect((await harness.scrape()).status).toBe("completed");
    const emitted = vi.spyOn(EventBusService.prototype, "emit");
    let dispatches = 0;
    server.use(http.all("https://api.github.com/*", () => {
      dispatches++;
      return new HttpResponse(null, { status: 500 });
    }));
    site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
    vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(new HttpStatusError("Access denied", false, 403));
    const job = await harness.scrape({ headers: { Authorization: "Bearer test-private-value" } }, { onExisting: "replace" });
    expect(job.status).toBe("failed");
    expect(harness.docService.collections.get(job.id)?.state.localOnly).toBe(true);
    expect(JSON.stringify(harness.docService.collections.get(job.id)?.state.request)).not.toContain("test-private-value");
    expect(JSON.stringify(job)).not.toContain("test-private-value");
    expect(JSON.stringify(await harness.pipelineManager.getJobs())).not.toContain("test-private-value");
    expect(JSON.stringify(emitted.mock.calls)).not.toContain("test-private-value");
    expect(dispatches).toBe(0);
    expect(await harness.search("privatequartz")).not.toHaveLength(0);
  });
});
