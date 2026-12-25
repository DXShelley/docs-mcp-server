import { HttpResponse, http } from "msw";
import { afterEach, expect, it, vi } from "vitest";
import { GitHubApiError, GitHubCollectionClient } from "../src/pipeline/collection/GitHubCollectionClient";
import { BrowserFetcher } from "../src/scraper/fetcher/BrowserFetcher";
import { ScrapeMode } from "../src/scraper/types";
import { HttpStatusError } from "../src/utils/errors";
import { EmbeddingError } from "../src/store/errors";
import { mockCollectionRunner } from "./github-collection-fixture";
import { server } from "./mock-server";
import { mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";

// Keep real network/SQLite scheduling; shorten only the explicit retry waits.
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) =>
      actual.setTimeout(ms >= 30_000 ? 20 : Math.min(ms, 5), value, options),
  };
});

const site = mockSite("https://delivery-recovery.example.com");
const harness = usePipelineHarness({
  library: "delivery-recovery", version: "1",
  defaults: { url: site.url("/docs"), scrapeMode: ScrapeMode.Fetch },
  configure(config) {
    config.githubCollection = { repository: "owner/collection", ref: "collection-v1" };
    vi.stubEnv("DOCS_MCP_GITHUB_COLLECTION_TOKEN", "test-collection-token");
  },
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function publishedThenBlocked() {
  site.page("/docs", "<h1>Published</h1><p>oldquartz retained content.</p>");
  expect((await harness.scrape()).status).toBe("completed");
  site.respond("/docs", () => new HttpResponse(null, { status: 403 }));
  vi.spyOn(BrowserFetcher.prototype, "fetch").mockRejectedValue(
    new HttpStatusError("Public source denied access", false, 403),
  );
  return mockCollectionRunner();
}

it.each(["api-503", "stream-reset", "idle-timeout", "short-eof"])(
  "keeps the old index and resumes the same run after %s",
  async (mode) => {
    const nativeTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(
      ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        nativeTimeout(fn, ms === 30_000 ? 50 : ms, ...args)) as typeof setTimeout,
    );
    const runner = await publishedThenBlocked();
    let offline = true;
    let notify = () => {};
    const fault = new Promise<void>((resolve) => { notify = resolve; });
    server.use(
      http.get("https://api.github.com/repos/owner/collection/actions/artifacts/:id/zip", () => {
        if (mode === "api-503" && offline) {
          notify();
          return new HttpResponse(null, { status: 503 });
        }
      }),
      http.get("https://collection.blob.core.windows.net/:file", ({ params, request }) => {
        if (mode === "api-503" || !offline) return;
        const bytes = runner.runs.get(Number(String(params.file).replace(".zip", "")))?.zip;
        if (!bytes) throw new Error("Missing fixture artifact");
        notify();
        if (mode === "short-eof") return new HttpResponse(new Uint8Array(bytes.subarray(0, 10)));
        return new HttpResponse(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(bytes.subarray(0, 10)));
            if (mode === "idle-timeout") request.signal.addEventListener("abort", () => {
              controller.error(new DOMException("Download aborted", "AbortError"));
            }, { once: true });
          },
          pull(controller) {
            if (mode === "stream-reset") controller.error(new Error("Socket reset"));
          },
        }));
      }),
    );
    const id = await harness.enqueueScrape({}, { onExisting: "replace" });
    await fault;
    await vi.waitFor(() => expect(harness.docService.collections.get(id)?.state.failure?.retryable).toBe(true), { interval: 5, timeout: 2000 });
    expect(await harness.search("oldquartz")).not.toHaveLength(0);
    expect(await harness.search("remotequartz")).toHaveLength(0);
    expect((await harness.pipelineManager.getJob(id))?.warning).toContain("Previously published");
    offline = false;
    expect((await harness.finish(id)).status).toBe("completed");
    expect(runner.requests).toHaveLength(1);
    expect(harness.docService.collections.get(id)?.state.attempts).toMatchObject([{ runId: 101 }]);
    expect(harness.docService.collections.get(id)?.state.deliveryFailures).toBe(0);
    expect(await harness.search("remotequartz")).not.toHaveLength(0);
  },
);

it("bounds exhausted delivery rounds and retries the original artifact after manual recovery", async () => {
  const runner = await publishedThenBlocked();
  const download = vi.spyOn(GitHubCollectionClient.prototype, "downloadArtifact")
    .mockRejectedValue(new GitHubApiError({ code: "REMOTE_EXECUTION", stage: "delivery", retryable: true, message: "Download interrupted." }));
  const failed = await harness.scrape({}, { onExisting: "replace" });
  expect(failed.status).toBe("failed");
  expect(download).toHaveBeenCalledTimes(3);
  expect(harness.docService.collections.get(failed.id)?.state.deliveryFailures).toBe(3);
  expect(await harness.search("oldquartz")).not.toHaveLength(0);
  download.mockRestore();
  expect((await harness.refresh()).status).toBe("completed");
  expect(runner.requests).toHaveLength(1);
  expect(await harness.search("remotequartz")).not.toHaveLength(0);
});
import { rm } from "node:fs/promises";

it("bounds artifact metadata failures and resumes the successful run without an artifact checkpoint", async () => {
  const runner = await publishedThenBlocked();
  let offline = true;
  let requests = 0;
  server.use(http.get("https://api.github.com/repos/owner/collection/actions/runs/:id/artifacts", () => {
    if (!offline) return;
    requests++;
    return new HttpResponse(null, { status: 503 });
  }));
  const failed = await harness.scrape({}, { onExisting: "replace" });
  expect(failed.status).toBe("failed");
  expect(requests).toBe(9);
  expect(harness.docService.collections.get(failed.id)?.state.artifact).toBeUndefined();
  expect(harness.docService.collections.get(failed.id)?.state.deliveryFailures).toBe(3);
  expect(await harness.search("oldquartz")).not.toHaveLength(0);
  offline = false;
  expect((await harness.refresh()).status).toBe("completed");
  expect(runner.requests).toHaveLength(1);
});

it("bounds redownload failures during an import retry when the local ZIP has disappeared", async () => {
  const runner = await publishedThenBlocked();
  vi.spyOn(harness.docService, "prepareStagedVersion").mockRejectedValueOnce(new EmbeddingError("Provider offline"));
  const imported = await harness.scrape({}, { onExisting: "replace" });
  expect(imported.status).toBe("failed");
  const zip = harness.docService.collections.get(imported.id)?.state.artifact?.localPath;
  if (!zip) throw new Error("Expected a validated local artifact");
  await rm(zip);
  const download = vi.spyOn(GitHubCollectionClient.prototype, "downloadArtifact")
    .mockRejectedValue(new GitHubApiError({ code: "REMOTE_EXECUTION", stage: "delivery", retryable: true, message: "Download interrupted." }));
  const id = await harness.pipelineManager.enqueueRefreshJob("delivery-recovery", "1");
  await vi.waitFor(async () => expect((await harness.pipelineManager.getJob(id))?.status).toBe("failed"), { interval: 5, timeout: 2000 });
  expect(download).toHaveBeenCalledTimes(3);
  expect(harness.docService.collections.get(id)?.state.deliveryFailures).toBe(3);
  expect(await harness.search("oldquartz")).not.toHaveLength(0);
  download.mockRestore();
  expect((await harness.refresh()).status).toBe("completed");
  expect(runner.requests).toHaveLength(1);
});
