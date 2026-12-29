import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionError, parseCollectionRequest } from "../pipeline/collection/types";
import { loadConfig } from "../utils/config";
import {
  type CollectionLease,
  type CollectionState,
  createCollectionWorkerIdentity,
} from "./CollectionStore";
import { DocumentRetrieverService } from "./DocumentRetrieverService";
import { DocumentStore } from "./DocumentStore";

const fixture = parseCollectionRequest(
  readFileSync("test/fixtures/github-collection/request.json", "utf8"),
);
const config = loadConfig();
config.app.embeddingModel = "";
const ref = { library: "reliability", version: "1" };
let store: DocumentStore;
let versionId: number;

async function candidate(
  bodies: string[],
  completion: CollectionState["completion"] = {
    reason: "queue-exhausted",
    outcomes: {},
    failures: [],
  },
): Promise<CollectionLease> {
  const state: CollectionState = {
    request: { ...fixture, ...ref, jobId: randomUUID(), attemptId: randomUUID() },
    scraperOptions: fixture.options,
    refresh: false,
    localOnly: true,
    phase: "importing",
    attempts: [],
    staged: true,
    completion,
  };
  const target = await store.claimVersion(ref.library, ref.version, "replace", {
    collection: state,
  });
  versionId = target.versionId;
  const lease = store.collections.acquire(state.request.jobId, "test", 8 * 86400_000);
  if (!lease) throw new Error("No candidate lease");
  bodies.forEach((body, index) => {
    store.stageCollectionPage(lease, {
      url: `https://docs.example/page${index}`,
      title: "Doc",
      depth: 1,
      sourceContentType: "text/markdown",
      contentType: "text/markdown",
      etag: null,
      lastModified: null,
      chunks: body
        ? [{ content: body, types: ["text"], section: { level: 1, path: ["Topic"] } }]
        : [],
    });
  });
  await store.prepareStagedVersion(lease, new AbortController().signal);
  store.assessStagedVersion(lease);
  return lease;
}

async function publish(bodies: string[]): Promise<string> {
  const lease = await candidate(bodies);
  store.publishStagedVersion(lease);
  return store.refresh.get(versionId).batchId;
}

beforeEach(async () => {
  store = new DocumentStore(":memory:", config);
  await store.initialize();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.shutdown();
});

describe("published documentation protection", () => {
  it.each([
    {
      old: Array(5).fill("a".repeat(100)),
      next: Array(4).fill("b".repeat(100)),
      blocked: false,
      name: "exactly 20% fewer pages",
    },
    {
      old: ["a".repeat(100)],
      next: ["b".repeat(70)],
      blocked: false,
      name: "exactly 30% fewer characters",
    },
    {
      old: Array(5).fill("a".repeat(100)),
      next: Array(3).fill("b".repeat(100)),
      blocked: true,
      name: "more than 20% fewer pages",
    },
    {
      old: ["a".repeat(100)],
      next: ["b".repeat(69)],
      blocked: true,
      name: "more than 30% fewer characters in a small library",
    },
  ])("checks $name", async ({ old, next, blocked }) => {
    const baseline = await publish(old);
    const lease = await candidate(next);
    if (blocked) {
      expect(() => store.publishStagedVersion(lease)).toThrow(/Candidate lost/);
      expect(store.refresh.get(versionId).batchId).toBe(baseline);
      expect(
        (
          await store.findChunksByUrl(
            ref.library,
            ref.version,
            "https://docs.example/page0",
          )
        )[0].content,
      ).toBe(old[0]);
    } else {
      store.publishStagedVersion(lease);
      expect(store.refresh.get(versionId).batchId).not.toBe(baseline);
    }
  });

  it("rejects an empty initial candidate", async () => {
    const lease = await candidate([""]);
    expect(() => store.publishStagedVersion(lease)).toThrow(/empty update/);
    expect(await store.countChunksByVersionId(versionId)).toBe(0);
  });

  it("retains every published page when the page limit leaves work unprocessed", async () => {
    const baseline = await publish(["old content"]);
    const lease = await candidate(["new content"], {
      reason: "max-pages",
      outcomes: {},
      failures: [],
    });
    expect(() => store.publishStagedVersion(lease)).toThrow(/incomplete/);
    expect(store.refresh.get(versionId).batchId).toBe(baseline);
  });

  it("allows one exact shrinkage approval through a new execution lease", async () => {
    await publish(["a".repeat(100)]);
    const lease = await candidate(["b".repeat(50)]);
    try {
      store.publishStagedVersion(lease);
      throw new Error("Should be blocked");
    } catch (error) {
      if (!(error instanceof CollectionError)) throw error;
      store.collections.fail(lease, error.failure);
    }
    const fingerprint = store.collections.get(lease.jobId)?.state.quality?.fingerprint;
    if (!fingerprint) throw new Error("Missing assessment");
    store.collections.approve(lease.jobId, fingerprint);
    const approved = store.collections.acquire(lease.jobId, "approver", 60_000);
    if (!approved) throw new Error("Missing approval lease");
    store.publishStagedVersion(approved);
    expect(
      (
        await store.findChunksByUrl(
          ref.library,
          ref.version,
          "https://docs.example/page0",
        )
      )[0].content,
    ).toBe("b".repeat(50));
    expect(() => store.collections.approve(lease.jobId, fingerprint)).toThrow(
      /cannot be approved/,
    );
  });

  it("invalidates approval after candidate mutation", async () => {
    await publish(["a".repeat(100)]);
    const lease = await candidate(["b".repeat(50)]);
    const quality = store.assessStagedVersion(lease);
    store.collections.fail(lease, {
      code: "SHRINKAGE",
      stage: "import",
      retryable: true,
      message: "blocked",
    });
    store.collections.approve(lease.jobId, quality.fingerprint);
    const approved = store.collections.acquire(lease.jobId, "approver", 60_000);
    if (!approved) throw new Error("Missing approval lease");
    store.stageCollectionPage(approved, {
      url: "https://docs.example/page0",
      title: "Changed",
      depth: 1,
      sourceContentType: "text/markdown",
      contentType: "text/markdown",
      etag: null,
      lastModified: null,
      chunks: [
        {
          content: "c".repeat(40),
          types: ["text"],
          section: { level: 1, path: ["Topic"] },
        },
      ],
    });
    await store.prepareStagedVersion(approved, new AbortController().signal);
    expect(() => store.publishStagedVersion(approved)).toThrow(/Candidate lost/);
  });

  it("expires a failed local candidate without deleting its execution identity", async () => {
    await publish(["a".repeat(100)]);
    const lease = await candidate(["b".repeat(50)]);
    const quality = store.assessStagedVersion(lease);
    store.collections.fail(lease, {
      code: "SHRINKAGE",
      stage: "import",
      retryable: true,
      message: "blocked",
    });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 7 * 86400_000 + 1);
    expect(() => store.collections.approve(lease.jobId, quality.fingerprint)).toThrow(
      /expired/,
    );
    expect(store.collections.cleanStaging()).toBeGreaterThan(0);
    expect(store.collections.get(lease.jobId)?.status).toBe("failed");
    expect(await store.countChunksByVersionId(versionId)).toBe(1);
  });

  it("keeps one publication across search and asynchronous context assembly", async () => {
    const batch = await publish(["old zebra content"]);
    const capture = store.captureSearch.bind(store);
    vi.spyOn(store, "captureSearch").mockImplementationOnce(async (...args) => {
      const snapshot = await capture(...args);
      await publish(["new zebra content"]);
      return snapshot;
    });
    const result = await new DocumentRetrieverService(store, config).searchWithMetadata(
      ref.library,
      ref.version,
      "zebra",
    );
    expect(result.metadata.batchId).toBe(batch);
    expect(result.results.map((row) => row.content)).toEqual(["old zebra content"]);
    expect(store.refresh.get(versionId).batchId).not.toBe(batch);
  });

  it("does not invent a publication when a complete check finds identical content", async () => {
    const batch = await publish(["stable zebra content"]);
    const first = store.refresh.get(versionId);
    await publish(["stable zebra content"]);
    expect(store.refresh.get(versionId)).toMatchObject({
      batchId: batch,
      publishedAt: first.publishedAt,
    });
    expect(await store.countChunksByVersionId(versionId)).toBe(1);
  });
});

describe("durable automatic refresh policy", () => {
  beforeEach(async () => {
    await publish(["document body"]);
  });
  it("recovers a confirmed exited local process without waiting for its worker lease", () => {
    const identity: unknown[] = JSON.parse(createCollectionWorkerIdentity());
    identity[2] = 2147483647;
    const exited = JSON.stringify(identity);
    expect(store.collections.claimWorker(exited, 60_000)).toBe(true);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    expect(store.collections.claimWorker("replacement", 60_000)).toBe(true);
  });

  it("keeps an unexpired worker lease when process liveness cannot be established", () => {
    expect(store.collections.claimWorker(createCollectionWorkerIdentity(), 60_000)).toBe(
      true,
    );
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("Access denied"), { code: "EPERM" });
    });
    expect(store.collections.claimWorker("replacement", 60_000)).toBe(false);
  });

  it("keeps a live local process's worker lease", () => {
    expect(store.collections.claimWorker(createCollectionWorkerIdentity(), 60_000)).toBe(
      true,
    );
    expect(store.collections.claimWorker("replacement", 60_000)).toBe(false);
  });

  it.each([
    { name: "host", index: 0, value: "different-host.example" },
    { name: "process namespace", index: 1, value: "different-process-namespace" },
  ])(
    "never interprets another $name's process id as local liveness",
    ({ index, value }) => {
      const identity: unknown[] = JSON.parse(createCollectionWorkerIdentity());
      identity[index] = value;
      expect(store.collections.claimWorker(JSON.stringify(identity), 60_000)).toBe(true);
      const probe = vi.spyOn(process, "kill");
      expect(store.collections.claimWorker("replacement", 60_000)).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    },
  );
  it("uses explicit policies and six-hour active versus daily inactive checks", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(store.refresh.due()).toEqual([]);
    store.refresh.configure(versionId, "tracking");
    store.refresh.checking(versionId);
    expect(store.refresh.get(versionId).dueAt).toBe(now + 24 * 3600_000);
    store.refresh.queried(versionId);
    expect(store.refresh.get(versionId).dueAt).toBe(now + 6 * 3600_000);
    store.refresh.configure(versionId, "fixed");
    expect(store.refresh.get(versionId).dueAt).toBeNull();
  });

  it("persists bounded retry deadlines and requires explicit resume", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    store.refresh.configure(versionId, "tracking");
    const failure = {
      code: "TIMEOUT" as const,
      stage: "source" as const,
      retryable: true,
      message: "temporary",
    };
    for (const delay of [15 * 60_000, 3600_000, 6 * 3600_000]) {
      store.refresh.failed(versionId, failure);
      expect(store.refresh.get(versionId).nextAttemptAt).toBe(now + delay);
    }
    store.refresh.failed(versionId, failure);
    store.refresh.queried(versionId);
    expect(store.refresh.get(versionId).pausedReason).toBe("TIMEOUT");
    expect(store.refresh.due()).toEqual([]);
    store.refresh.configure(versionId, "tracking", true);
    expect(store.refresh.get(versionId)).toMatchObject({
      pausedReason: null,
      retryCount: 0,
    });
  });

  it("pauses permanent failures without spending retries", () => {
    store.refresh.configure(versionId, "tracking");
    store.refresh.failed(versionId, {
      code: "AUTH_REQUIRED",
      stage: "source",
      retryable: false,
      message: "login required",
    });
    expect(store.refresh.get(versionId)).toMatchObject({
      pausedReason: "AUTH_REQUIRED",
      nextAttemptAt: null,
    });
  });

  it("rejects a second collection worker until the first lease expires", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(store.collections.claimWorker("first", 1000)).toBe(true);
    expect(store.collections.claimWorker("second", 1000)).toBe(false);
    vi.spyOn(Date, "now").mockReturnValue(now + 1001);
    expect(store.collections.claimWorker("second", 1000)).toBe(true);
    expect(store.collections.claimWorker("first", 1000)).toBe(false);
  });

  it("fences an old execution after the global worker is taken over", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const lease = await candidate(["new document body"]);
    expect(store.collections.claimWorker("test", 1000)).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(now + 1001);
    expect(store.collections.claimWorker("replacement", 1000)).toBe(true);
    expect(() => store.publishStagedVersion(lease)).toThrow(/no longer owns/);
    expect(await store.countChunksByVersionId(versionId)).toBe(1);
  });
});
