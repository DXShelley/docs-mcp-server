import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBusService, EventType } from "../src/events";
import { collectionPageSchema, parseCollectionRequest } from "../src/pipeline/collection/types";
import type { CollectionLease } from "../src/store/CollectionStore";
import { DocumentManagementService } from "../src/store/DocumentManagementService";
import { ReadPageTool } from "../src/tools/ReadPageTool";
import { SearchTool } from "../src/tools/SearchTool";
import { loadConfig } from "../src/utils/config";

const fixture = parseCollectionRequest(readFileSync("test/fixtures/github-collection/request.json", "utf8"));
const pages = readFileSync("test/fixtures/github-collection/pages.ndjson", "utf8")
  .trim().split("\n").map((line) => collectionPageSchema.parse(JSON.parse(line)));

describe("version publication through document tools", () => {
  let service: DocumentManagementService;
  let search: SearchTool;
  let read: ReadPageTool;
  let bus: EventBusService;

  beforeEach(async () => {
    const config = loadConfig();
    config.app.storePath = ":memory:";
    config.app.embeddingModel = "";
    bus = new EventBusService();
    service = new DocumentManagementService(bus, config);
    await service.initialize();
    search = new SearchTool(service);
    read = new ReadPageTool(service);
  });
  afterEach(async () => { await service.shutdown(); });

  async function seed(version = "1.0"): Promise<void> {
    await service.addScrapeResult("example", version, 0, {
      url: fixture.sourceUrl, title: "Published", textContent: "publishedquartz",
      sourceContentType: "text/markdown", contentType: "text/markdown", links: [], errors: [],
      chunks: [{ content: "publishedquartz", types: ["text"], section: { level: 1, path: ["Published"] } }],
    });
  }

  async function collection(version = "1.0", refresh = false): Promise<CollectionLease> {
    const versionId = await service.ensureVersion({ library: "example", version });
    const request = { ...fixture, jobId: randomUUID(), attemptId: randomUUID(), version };
    service.collections.create(versionId, {
      request, scraperOptions: request.options, refresh, phase: "local_collecting", attempts: [],
    });
    const lease = service.collections.acquire(request.jobId, "publisher", 60_000);
    if (!lease) throw new Error("Expected execution lease");
    service.resetStagedVersion(lease, refresh);
    return lease;
  }

  async function stage(lease: CollectionLease): Promise<void> {
    for (const page of pages) service.stageCollectionPage(lease, page);
    service.collections.save(lease, { completion: { reason: "queue-exhausted", outcomes: { stored: 1, empty: 1 }, failures: [] } });
    await service.prepareStagedVersion(lease, new AbortController().signal);
  }

  it("keeps the old version searchable and readable until the whole replacement is published", async () => {
    await seed();
    const lease = await collection();
    await stage(lease);
    for (const version of [undefined, "1.0"]) {
      expect((await search.execute({ library: "example", version, query: "publishedquartz" })).results).toHaveLength(1);
      expect((await search.execute({ library: "example", version, query: "original chunk metadata" })).results).toEqual([]);
      expect((await read.execute({ library: "example", version, pathOrUrl: fixture.sourceUrl })).content).toContain("publishedquartz");
    }
    expect(service.publishStagedVersion(lease)).toBe("published");
    for (const version of [undefined, "1.0"]) {
      expect((await search.execute({ library: "example", version, query: "publishedquartz" })).results).toEqual([]);
      const result = (await search.execute({ library: "example", version, query: "original chunk metadata" })).results;
      expect(result).toMatchObject([{ url: fixture.sourceUrl, contentUrl: `${fixture.sourceUrl}.md` }]);
      expect((await read.execute({ library: "example", version, pathOrUrl: fixture.sourceUrl })).content).toContain("original chunk metadata");
    }
  });

  it("keeps a new managed version out of automatic selection until publication", async () => {
    await seed();
    const lease = await collection("2.0");
    await stage(lease);
    expect((await search.execute({ library: "example", query: "publishedquartz" })).results).toHaveLength(1);
    expect((await search.execute({ library: "example", version: "2.0", exactMatch: true, query: "original chunk metadata" })).results).toEqual([]);
    expect((await service.findBestVersion("example")).bestMatch).toBe("1.0");
    service.publishStagedVersion(lease);
    expect((await service.findBestVersion("example")).bestMatch).toBe("2.0");
    expect((await search.execute({ library: "example", query: "original chunk metadata" })).results).toHaveLength(1);
    expect((await search.execute({ library: "example", version: "1.0", exactMatch: true, query: "publishedquartz" })).results).toHaveLength(1);
  });

  it("exposes no partial content for a new library", async () => {
    const lease = await collection();
    await stage(lease);
    expect(await service.searchStore("example", "1.0", "original chunk metadata")).toEqual([]);
    expect((await service.listLibraries())[0].versions[0].counts.documents).toBe(0);
    service.publishStagedVersion(lease);
    expect((await search.execute({ library: "example", query: "original chunk metadata" })).results).toHaveLength(1);
    expect((await service.listLibraries())[0].versions[0].counts).toEqual({ documents: 1, uniqueUrls: 2 });
  });

  it("emits a library change only after durable completion and never on publication replay", async () => {
    await seed();
    const lease = await collection();
    const notifications: string[] = [];
    bus.on(EventType.LIBRARY_CHANGE, () => {
      notifications.push(service.collections.get(lease.jobId)?.status ?? "missing");
    });
    await stage(lease);
    expect(notifications).toEqual([]);
    service.publishStagedVersion(lease);
    expect(notifications).toEqual(["completed"]);
    service.publishStagedVersion(lease);
    expect(notifications).toEqual(["completed"]);
  });

  it("publishes refresh deletions while unchanged snapshot pages retain their content", async () => {
    await seed();
    await service.addEmptyPage("example", "1.0", 1, { url: `${fixture.sourceUrl}/removed`, title: "Removed", sourceContentType: "text/html", contentType: "text/markdown", etag: null, lastModified: null });
    const lease = await collection("1.0", true);
    const versionId = service.collections.get(lease.jobId)?.versionId;
    if (versionId == null) throw new Error("Expected target");
    const removed = (await service.getPagesByVersionId(versionId)).find((page) => page.url.endsWith("/removed"));
    if (!removed) throw new Error("Expected removed page");
    service.deleteStagedPage(lease, removed.id);
    service.collections.save(lease, { completion: { reason: "queue-exhausted", outcomes: { unchanged: 1, absent: 1 }, failures: [] } });
    await service.prepareStagedVersion(lease, new AbortController().signal);
    expect(await service.getPagesByVersionId(versionId)).toHaveLength(2);
    service.publishStagedVersion(lease);
    expect(await service.getPagesByVersionId(versionId)).toHaveLength(1);
    expect((await search.execute({ library: "example", query: "publishedquartz" })).results).toHaveLength(1);
  });
});
