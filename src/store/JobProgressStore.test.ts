import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PipelineJob, PipelineJobStatus } from "../pipeline/types";
import { loadConfig } from "../utils/config";
import { DocumentStore } from "./DocumentStore";
import { progressSource } from "./JobProgressStore";

let store: DocumentStore;
const job: PipelineJob = {
  id: "progress-job",
  library: "example",
  version: "1",
  status: PipelineJobStatus.RUNNING,
  phase: "local_collecting",
  createdAt: new Date(1000),
  startedAt: new Date(1000),
  finishedAt: null,
  sourceUrl: "https://user:password@example.com/docs?token=secret#private",
  scraperOptions: null,
  progress: null,
  error: null,
};

beforeEach(async () => {
  const config = loadConfig();
  config.app.embeddingModel = "";
  store = new DocumentStore(":memory:", config);
  await store.initialize();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.shutdown();
});

describe("persisted job progress", () => {
  it("coalesces repeated remote observations without treating polling as business progress", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const update = {
      action: "Installing dependencies",
      actor: "github" as const,
      remoteObservedAt: 1000,
      remoteStep: {
        number: 4,
        status: "in_progress",
        conclusion: null,
        startedAt: 1000,
        completedAt: null,
      },
    };
    store.jobProgress.observe(job, update);
    clock.mockReturnValue(20_000);
    store.jobProgress.observe(job, { ...update, remoteObservedAt: 20_000 });
    expect(store.jobProgress.get(job.id)?.activity).toMatchObject({
      lastProgressAt: 1000,
      remoteObservedAt: 20_000,
      observedAt: 20_000,
    });
    expect(store.jobProgress.events(job.id)).toHaveLength(1);
  });

  it("updates page counts without retaining per-page logs, bodies or credentials", () => {
    store.jobProgress.observe(job);
    store.jobProgress.observe(
      { ...job, progressPages: 7 },
      { action: "Fetching source", source: job.sourceUrl ?? "", record: false },
    );
    expect(store.jobProgress.events(job.id)).toHaveLength(1);
    expect(store.jobProgress.get(job.id)?.activity).toMatchObject({
      counts: { pages: 7 },
      source: "https://example.com/docs",
    });
    const json = JSON.stringify(store.jobProgress.list());
    expect(json).not.toMatch(/password|secret|token|private|user:/);
  });

  it("preserves old stage counters and starts a separate recovered execution segment", () => {
    store.jobProgress.observe({ ...job, progressPages: 7 });
    store.jobProgress.observe(
      { ...job, progressPages: 0 },
      { action: "Resuming saved execution", newSegment: true },
    );
    const history = store.jobProgress.events(job.id);
    expect(history[1]).toMatchObject({
      action: "Previous execution segment ended",
      segment: 1,
      counts: { pages: 7 },
    });
    expect(history[2]).toMatchObject({ segment: 2, counts: { pages: 0 } });
  });

  it("expires only ended display records and cascades their timelines", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    store.jobProgress.observe({ ...job, status: PipelineJobStatus.COMPLETED });
    store.jobProgress.observe({ ...job, id: "still-running" });
    clock.mockReturnValue(1000 + 31 * 86400_000);
    expect(store.jobProgress.cleanup()).toBe(1);
    expect(store.jobProgress.get(job.id)).toBeUndefined();
    expect(store.jobProgress.events(job.id)).toEqual([]);
    expect(store.jobProgress.get("still-running")?.status).toBe("running");
  });

  it("paginates timelines in sequence order without embedding them in snapshots", () => {
    for (let index = 0; index < 105; index++)
      store.jobProgress.observe(job, { action: `Action ${index}` });
    const first = store.jobProgress.events(job.id);
    const next = store.jobProgress.events(job.id, first.at(-1)?.sequence);
    expect(first).toHaveLength(100);
    expect(next).toHaveLength(5);
    expect(next[0].action).toBe("Action 100");
    expect(store.jobProgress.get(job.id)).not.toHaveProperty("history");
  });

  it("keeps the last trusted step when observation fails", () => {
    store.jobProgress.observe(job, {
      action: "Uploading collection artifact",
      actor: "github",
      remoteObservedAt: 1000,
    });
    store.jobProgress.observe(job, { observationError: true });
    expect(store.jobProgress.get(job.id)?.activity).toMatchObject({
      action: "Uploading collection artifact",
      remoteObservedAt: 1000,
      observationError: true,
    });
  });

  it("retains a failure code without persisting arbitrary exception messages", () => {
    store.jobProgress.observe({
      ...job,
      status: PipelineJobStatus.FAILED,
      failure: {
        code: "EMBEDDING",
        stage: "import",
        retryable: true,
        message: "token=secret",
      },
    });
    expect(store.jobProgress.events(job.id)[0].failureCode).toBe("EMBEDDING");
    expect(store.jobProgress.get(job.id)?.failure?.code).toBe("EMBEDDING");
    expect(JSON.stringify(store.jobProgress.list())).not.toContain("secret");
  });

  it.each([
    ["https://name:pass@example.com/docs?sig=abc#private", "https://example.com/docs"],
    ["file:///C:/private/docs/guide.md", "guide.md"],
    ["C:\\private\\docs\\guide.md", "guide.md"],
  ])("sanitizes %s", (source, expected) => expect(progressSource(source)).toBe(expected));
});
