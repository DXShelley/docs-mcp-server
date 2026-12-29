import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../../../../pipeline/types";
import { FailedJobCard } from "./FailedJobCard";
import { JobCard } from "./JobCard";
import type { Job } from "./types";

const job: Job = {
  id: "collection-job",
  library: "example",
  version: "1",
  status: PipelineJobStatus.RUNNING,
  progress: null,
  error: null,
  createdAt: new Date(0),
  startedAt: new Date(0),
  finishedAt: null,
  sourceUrl: "https://example.com/docs",
  scraperOptions: null,
};

describe("collection job cards", () => {
  it("shows queued work without a collection action or an invented percentage", () => {
    const html = renderToStaticMarkup(
      <JobCard
        job={{ ...job, status: PipelineJobStatus.QUEUED, phase: "local_collecting" }}
        now={1000}
      />,
    );
    expect(html).toContain("queued");
    expect(html).not.toContain("Collecting locally");
    expect(html).not.toContain('class="pct"');
  });

  it.each([false, true])(
    "only warns about stalled local work outside known waits: waiting=%s",
    (waiting) => {
      const html = renderToStaticMarkup(
        <JobCard
          job={{
            ...job,
            activity: {
              segment: 1,
              segmentStartedAt: 0,
              action: "Fetching source",
              actor: "server",
              phaseStartedAt: 0,
              actionStartedAt: 0,
              lastProgressAt: 0,
              observedAt: 0,
              waiting,
              counts: { pages: 2 },
            },
          }}
          now={300_000}
        />,
      );
      expect(html.includes("No visible business progress")).toBe(!waiting);
    },
  );

  it("keeps a remote action visible when step observation is unavailable", () => {
    const html = renderToStaticMarkup(
      <JobCard
        job={{
          ...job,
          activity: {
            segment: 1,
            segmentStartedAt: 0,
            action: "Installing dependencies",
            actor: "github",
            phaseStartedAt: 0,
            actionStartedAt: 0,
            lastProgressAt: 0,
            observedAt: 0,
            remoteObservedAt: 1000,
            observationError: true,
            counts: { pages: 0 },
          },
        }}
        now={300_000}
      />,
    );
    expect(html).toContain("Installing dependencies");
    expect(html).toContain("step observation unavailable");
    expect(html).not.toContain("No visible business progress");
  });

  it.each(["waiting_github", "github_collecting", "downloading"] as const)(
    "shows %s without inventing remote percentages",
    (phase) => {
      const html = renderToStaticMarkup(
        <JobCard job={{ ...job, phase, attempt: 1 }} now={1000} onCancel={vi.fn()} />,
      );
      expect(html).toContain("attempt 1 of 2");
      expect(html).not.toContain('class="pct"');
      expect(html).not.toContain("pages indexed");
      expect(html).not.toContain("0 pages collected");
      expect(html).toContain("Cancel");
    },
  );

  it("shows local indexing completion as pending publication", () => {
    const html = renderToStaticMarkup(
      <JobCard
        job={{
          ...job,
          phase: "importing",
          attempt: 1,
          importProgress: { pagesProcessed: 2, pagesTotal: 2, chunksIndexed: 7 },
        }}
        now={1000}
      />,
    );
    expect(html).toContain("2 / 2 pages indexed locally");
    expect(html).toContain("publication pending");
    expect(html).toContain("Indexing on this server");
    expect(html).not.toContain(">completed<");
  });

  it("keeps a connection diagnostic beside the last remote phase", () => {
    const html = renderToStaticMarkup(
      <JobCard
        job={{
          ...job,
          phase: "github_collecting",
          attempt: 1,
          failure: {
            code: "REMOTE_EXECUTION",
            stage: "github",
            retryable: true,
            message: "Cannot reach GitHub; the original run is retained.",
          },
        }}
        now={1000}
      />,
    );
    expect(html).toContain("Collecting on GitHub");
    expect(html).toContain("Cannot reach GitHub");
  });

  it.each(["EMBEDDING", "ARTIFACT_EXPIRED", "EMPTY_COLLECTION"] as const)(
    "offers the appropriate recovery action for %s",
    (code) => {
      const html = renderToStaticMarkup(
        <FailedJobCard
          job={{
            ...job,
            status: PipelineJobStatus.FAILED,
            phase: "importing",
            failure: {
              code,
              stage: "import",
              retryable: code === "EMBEDDING",
              message:
                code !== "EMBEDDING"
                  ? "Artifact expired. Refresh again to collect."
                  : "Embedding failed; retry import.",
            },
          }}
          now={1000}
          onRetry={vi.fn()}
        />,
      );
      expect(html).toContain(code !== "EMBEDDING" ? "Collect again" : "Retry import");
      expect(html).not.toContain("Failed at depth");
    },
  );

  it("shows the surviving index and offers delivery retry for a failed download", () => {
    const html = renderToStaticMarkup(
      <FailedJobCard
        job={{
          ...job,
          status: PipelineJobStatus.FAILED,
          phase: "downloading",
          warning:
            "Previously published documentation remains available for search and reading.",
          failure: {
            code: "REMOTE_EXECUTION",
            stage: "delivery",
            retryable: true,
            message: "Download interrupted.",
          },
        }}
        now={1000}
        onRetry={vi.fn()}
      />,
    );
    expect(html).toContain("Retry download");
    expect(html).toContain("Previously published documentation remains available");
  });
});
