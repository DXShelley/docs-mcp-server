import { createHash } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server } from "../../../test/mock-server";
import { CollectionArtifactWriter } from "./artifact";
import {
  GitHubCollectionClient,
  shouldRetryRemoteCollection,
} from "./GitHubCollectionClient";
import {
  type CollectionManifest,
  collectionFingerprint,
  collectionPageSchema,
  parseCollectionRequest,
} from "./types";

// Vitest controls global timers, while Node's promise timer keeps its native clock.
vi.mock("node:timers/promises", () => ({
  setTimeout: (
    milliseconds: number,
    value?: unknown,
    options?: { signal?: AbortSignal },
  ) =>
    new Promise((resolve, reject) => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const abort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      }, milliseconds);
      signal?.addEventListener("abort", abort, { once: true });
    }),
}));

const request = parseCollectionRequest(
  readFileSync("test/fixtures/github-collection/request.json", "utf8"),
);
const api = "https://api.github.com/repos/owner/repo";
const title = `docs-collection-${request.jobId}-${request.attemptId}`;
const workflow = {
  id: 9,
  name: "Collect public documentation",
  path: ".github/workflows/collect-docs.yml",
  state: "active",
};
function run(id = 123) {
  return {
    id,
    workflow_id: 9,
    path: workflow.path,
    display_title: title,
    event: "workflow_dispatch",
    head_branch: "collection-v1",
    head_sha: "a".repeat(40),
    run_attempt: 1,
    status: "in_progress",
    conclusion: null,
    created_at: new Date(Date.now() - 120_000).toISOString(),
    run_started_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date().toISOString(),
  };
}

describe("GitHub collection dispatch and reconciliation", () => {
  let client: GitHubCollectionClient;
  let signal: AbortSignal;
  beforeEach(() => {
    client = new GitHubCollectionClient({
      repository: "owner/repo",
      ref: "collection-v1",
      token: "execution-secret",
    });
    signal = new AbortController().signal;
    server.use(
      http.get(`${api}/actions/workflows/collect-docs.yml`, () =>
        HttpResponse.json(workflow),
      ),
    );
  });
  afterEach(() => {
    server.resetHandlers();
  });

  it("observes terminal steps with real timing and sanitizes unrecognized step names", async () => {
    const at = new Date().toISOString();
    server.use(
      http.get(`${api}/actions/runs/123`, () =>
        HttpResponse.json({ ...run(), status: "completed", conclusion: "success" }),
      ),
      http.get(`${api}/actions/runs/123/attempts/1/jobs`, () =>
        HttpResponse.json({
          jobs: [
            {
              name: "collect",
              steps: [
                {
                  number: 1,
                  name: "Install dependencies",
                  status: "completed",
                  conclusion: "success",
                  started_at: at,
                  completed_at: at,
                },
                {
                  number: 2,
                  name: "secret=https://user:password@example.com/?token=secret",
                  status: "completed",
                  conclusion: "skipped",
                  started_at: null,
                  completed_at: null,
                },
              ],
            },
          ],
        }),
      ),
    );
    const observe = vi.fn();
    expect(
      await client.waitForRun(request, 123, signal, undefined, 1, observe),
    ).toMatchObject({ conclusion: "success" });
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        steps: [
          {
            number: 1,
            action: "Installing dependencies",
            status: "completed",
            conclusion: "success",
            startedAt: Date.parse(at),
            completedAt: Date.parse(at),
          },
          {
            number: 2,
            action: "Workflow step 2",
            status: "completed",
            conclusion: "skipped",
            startedAt: null,
            completedAt: null,
          },
        ],
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toMatch(/password|token|secret/);
  });

  it("keeps the verified run result when display step observations are malformed", async () => {
    server.use(
      http.get(`${api}/actions/runs/123`, () =>
        HttpResponse.json({ ...run(), status: "completed", conclusion: "failure" }),
      ),
      http.get(`${api}/actions/runs/123/attempts/1/jobs`, () =>
        HttpResponse.json({ invalid: "private response" }),
      ),
    );
    const observe = vi.fn();
    expect(
      await client.waitForRun(request, 123, signal, undefined, 1, observe),
    ).toMatchObject({ conclusion: "failure" });
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ error: true, steps: [] }),
    );
  });

  it("uses the explicit dispatch run ID and passes request data without source credentials", async () => {
    let body: unknown;
    let authorization: string | null = null;
    server.use(
      http.post(
        `${api}/actions/workflows/collect-docs.yml/dispatches`,
        async ({ request: httpRequest }) => {
          body = await httpRequest.json();
          authorization = httpRequest.headers.get("authorization");
          expect(httpRequest.headers.get("x-github-api-version")).toBe("2026-03-10");
          return HttpResponse.json({ workflow_run_id: 123 });
        },
      ),
    );
    expect(await client.dispatch(request, signal)).toBe(123);
    expect(authorization).toBe("Bearer execution-secret");
    expect(body).toEqual({
      ref: "collection-v1",
      return_run_details: true,
      inputs: { request_json: JSON.stringify(request) },
    });
    expect(JSON.stringify(body)).not.toContain("execution-secret");
    expect(JSON.stringify(client)).not.toContain("execution-secret");
  });

  it.each([401, 403])(
    "sanitizes a %s permission error and never retries the dispatch",
    async (status) => {
      let posts = 0;
      server.use(
        http.post(`${api}/actions/workflows/collect-docs.yml/dispatches`, () => {
          posts++;
          return HttpResponse.json(
            { message: "private-response execution-secret" },
            { status },
          );
        }),
      );
      const error = await client
        .dispatch(request, signal)
        .catch((error: unknown) => error);
      expect(error).toMatchObject({
        failure: { code: "GITHUB_PERMISSION", retryable: false },
      });
      expect(String(error)).not.toContain("private-response");
      expect(String(error)).not.toContain("execution-secret");
      expect(posts).toBe(1);
    },
  );

  it("reconciles a received dispatch whose response was lost without issuing a second POST", async () => {
    let posts = 0;
    server.use(
      http.post(`${api}/actions/workflows/collect-docs.yml/dispatches`, () => {
        posts++;
        return HttpResponse.error();
      }),
      http.get(`${api}/actions/workflows/9/runs`, () =>
        HttpResponse.json({ total_count: 1, workflow_runs: [run()] }),
      ),
    );
    await expect(client.dispatch(request, signal)).rejects.toMatchObject({
      failure: { code: "DISPATCH_UNKNOWN" },
    });
    expect(await client.findDispatchedRun(request, signal)).toMatchObject({
      runId: 123,
      runAttempt: 1,
      workflowId: 9,
    });
    expect(posts).toBe(1);
  });

  it("treats delayed visibility as unknown and reconciles the same attempt later", async () => {
    let queries = 0;
    server.use(
      http.get(`${api}/actions/workflows/9/runs`, () => {
        queries++;
        return HttpResponse.json({
          total_count: queries === 1 ? 0 : 1,
          workflow_runs: queries === 1 ? [] : [run()],
        });
      }),
    );
    expect(await client.findDispatchedRun(request, signal)).toBeNull();
    expect(await client.findDispatchedRun(request, signal)).toMatchObject({ runId: 123 });
  });

  it("pages through runs and compares the exact job and attempt title", async () => {
    const requestedPages: string[] = [];
    server.use(
      http.get(`${api}/actions/workflows/9/runs`, ({ request: httpRequest }) => {
        const url = new URL(httpRequest.url);
        const page = url.searchParams.get("page") ?? "";
        requestedPages.push(page);
        expect(url.searchParams.get("event")).toBe("workflow_dispatch");
        const firstPage = Array.from({ length: 100 }, (_, i) => ({
          ...run(i + 1),
          display_title: `${title}-different`,
        }));
        return HttpResponse.json({
          total_count: 101,
          workflow_runs: page === "1" ? firstPage : [run(123)],
        });
      }),
    );
    expect(await client.findDispatchedRun(request, signal)).toMatchObject({ runId: 123 });
    expect(requestedPages).toEqual(["1", "2"]);
  });

  it("keeps a previously bound run and cancels other live matches", async () => {
    const cancelled: string[] = [];
    server.use(
      http.get(`${api}/actions/workflows/9/runs`, () =>
        HttpResponse.json({ total_count: 2, workflow_runs: [run(122), run(123)] }),
      ),
      http.post(`${api}/actions/runs/:runId/cancel`, ({ params }) => {
        cancelled.push(String(params.runId));
        return new HttpResponse(null, { status: 202 });
      }),
    );
    expect(await client.findDispatchedRun(request, signal, 123)).toMatchObject({
      runId: 123,
    });
    expect(cancelled).toEqual(["122"]);
  });

  it.each([
    { workflow_id: 10 },
    { event: "push" },
    { head_branch: "main" },
    { run_attempt: 2 },
    { path: ".github/workflows/another.yml" },
    { display_title: `${title}-different` },
    { id: 999 },
  ])("rejects a run with a mismatched association (%j)", async (override) => {
    server.use(
      http.get(`${api}/actions/runs/123`, () =>
        HttpResponse.json({ ...run(), ...override }),
      ),
    );
    await expect(client.getRun(request, 123, signal)).rejects.toMatchObject({
      failure: { code: "REMOTE_EXECUTION", retryable: false },
    });
  });

  it("does not interpret a body-less dispatch response as permission to submit again", async () => {
    let posts = 0;
    server.use(
      http.post(`${api}/actions/workflows/collect-docs.yml/dispatches`, () => {
        posts++;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await expect(client.dispatch(request, signal)).rejects.toMatchObject({
      failure: { code: "DISPATCH_UNKNOWN" },
    });
    expect(posts).toBe(1);
  });

  it("accepts cancellation when GitHub says the run has already finished", async () => {
    server.use(
      http.post(
        `${api}/actions/runs/123/cancel`,
        () => new HttpResponse(null, { status: 409 }),
      ),
    );
    await expect(client.cancelRun(123, signal)).resolves.toBeUndefined();
  });
});

describe("GitHub retry scopes and runner deadlines", () => {
  let client: GitHubCollectionClient;
  let controller: AbortController;
  beforeEach(() => {
    vi.useFakeTimers();
    controller = new AbortController();
    client = new GitHubCollectionClient({
      repository: "owner/repo",
      ref: "collection-v1",
      token: "execution-secret",
    });
    server.use(
      http.get(`${api}/actions/workflows/collect-docs.yml`, () =>
        HttpResponse.json(workflow),
      ),
    );
  });
  afterEach(() => {
    controller.abort();
    vi.useRealTimers();
    server.resetHandlers();
  });

  it.each(["queued", "in_progress"])(
    "waits for the dynamic title of a newly dispatched %s run without redispatching",
    async (status) => {
      let posts = 0;
      let reads = 0;
      server.use(
        http.post(`${api}/actions/workflows/collect-docs.yml/dispatches`, () => {
          posts++;
          return HttpResponse.json({ workflow_run_id: 123 });
        }),
        http.get(`${api}/actions/runs/123`, () =>
          HttpResponse.json({
            ...run(),
            display_title: ++reads === 1 ? workflow.name : title,
            status: reads === 1 ? status : "completed",
            conclusion: reads === 1 ? null : "success",
          }),
        ),
      );
      const runId = await client.dispatch(request, controller.signal);
      const pending = client.waitForRun(request, runId, controller.signal);
      const result = expect(pending).resolves.toMatchObject({
        runId: 123,
        status: "completed",
        conclusion: "success",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await result;
      expect(posts).toBe(1);
      expect(reads).toBe(2);
    },
  );

  it("bounds the wait for a default title to two minutes", async () => {
    let reads = 0;
    server.use(
      http.get(`${api}/actions/runs/123`, () => {
        reads++;
        return HttpResponse.json({
          ...run(),
          status: "queued",
          display_title: workflow.name,
        });
      }),
    );
    const pending = client.getRun(request, 123, controller.signal);
    const result = expect(pending).rejects.toMatchObject({
      failure: {
        code: "REMOTE_EXECUTION",
        retryable: false,
        message:
          "GitHub run title did not become available within two minutes; its result cannot be imported.",
      },
    });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(reads).toBe(12);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(reads).toBe(13);
  });

  it.each([
    { workflow_id: 10 },
    { path: ".github/workflows/another.yml" },
    { event: "push" },
    { head_branch: "main" },
    { run_attempt: 2 },
    { id: 999 },
    { status: "completed", conclusion: "success" },
    { display_title: `${title}-different` },
  ])(
    "does not defer a real identity mismatch while the title is pending (%j)",
    async (override) => {
      let reads = 0;
      server.use(
        http.get(`${api}/actions/runs/123`, () => {
          reads++;
          return HttpResponse.json({
            ...run(),
            status: "queued",
            display_title: workflow.name,
            ...override,
          });
        }),
      );
      await expect(client.getRun(request, 123, controller.signal)).rejects.toMatchObject({
        failure: { code: "REMOTE_EXECUTION", retryable: false },
      });
      expect(reads).toBe(1);
    },
  );

  it("stops waiting for a title when cancelled", async () => {
    let reads = 0;
    server.use(
      http.get(`${api}/actions/runs/123`, () => {
        reads++;
        return HttpResponse.json({
          ...run(),
          status: "queued",
          display_title: workflow.name,
        });
      }),
    );
    const pending = client.getRun(request, 123, controller.signal);
    const result = expect(pending).rejects.toThrow("Title wait cancelled");
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("Title wait cancelled"));
    await result;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(1);
  });

  it("respects GitHub Retry-After without creating a collection attempt", async () => {
    let calls = 0;
    server.use(
      http.get(`${api}/actions/workflows/collect-docs.yml`, () => {
        calls++;
        return calls === 1
          ? new HttpResponse(null, { status: 429, headers: { "retry-after": "10" } })
          : HttpResponse.json(workflow);
      }),
    );
    const pending = client.getWorkflowId(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe(9);
    expect(calls).toBe(2);
    expect(shouldRetryRemoteCollection(1, "success")).toBe(false);
  });

  it("bounds recoverable API retries and preserves a retryable failure", async () => {
    let calls = 0;
    server.use(
      http.get(`${api}/actions/workflows/collect-docs.yml`, () => {
        calls++;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    const pending = client.getWorkflowId(controller.signal);
    const checked = expect(pending).rejects.toMatchObject({
      failure: { code: "REMOTE_EXECUTION", retryable: true },
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await checked;
    expect(calls).toBe(3);
  });

  it("times out from the actual runner job start and requests cancellation at sixty minutes", async () => {
    const startedAt = Date.now() - 60 * 60_000 + 10_000;
    let cancellations = 0;
    server.use(
      http.get(`${api}/actions/runs/123`, () => HttpResponse.json(run())),
      http.get(`${api}/actions/runs/123/attempts/1/jobs`, () =>
        HttpResponse.json({
          jobs: [{ name: "collect", started_at: new Date(startedAt).toISOString() }],
        }),
      ),
      http.post(`${api}/actions/runs/123/cancel`, () => {
        cancellations++;
        return new HttpResponse(null, { status: 202 });
      }),
    );
    const pending = client.waitForRun(request, 123, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancellations).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({
      status: "completed",
      conclusion: "timed_out",
      startedAt,
    });
    expect(cancellations).toBe(1);
  });

  it("excludes queued time even when workflow timestamps are already older than an hour", async () => {
    const now = Date.now();
    let calls = 0;
    const states: Array<{ status: string; startedAt: number | null }> = [];
    server.use(
      http.get(`${api}/actions/runs/123`, () => {
        const base = {
          ...run(),
          run_started_at: new Date(now - 2 * 60 * 60_000).toISOString(),
        };
        return HttpResponse.json({
          ...base,
          status: ++calls === 1 ? "queued" : calls === 2 ? "in_progress" : "completed",
          conclusion: calls >= 3 ? "success" : null,
        });
      }),
      http.get(`${api}/actions/runs/123/attempts/1/jobs`, () =>
        HttpResponse.json({
          jobs: [{ name: "collect", started_at: new Date(now).toISOString() }],
        }),
      ),
    );
    const pending = client.waitForRun(request, 123, controller.signal, (run) => {
      states.push({ status: run.status, startedAt: run.startedAt });
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pending).toMatchObject({ conclusion: "success" });
    expect(states).toEqual([
      { status: "queued", startedAt: null },
      { status: "in_progress", startedAt: now },
      { status: "completed", startedAt: now },
    ]);
  });
});

describe("remote collection attempt budget", () => {
  function failed(
    code: CollectionManifest["summary"]["failures"][number]["code"],
  ): CollectionManifest {
    return {
      schemaVersion: 1,
      jobId: request.jobId,
      attemptId: request.attemptId,
      library: request.library,
      version: request.version,
      sourceUrl: request.sourceUrl,
      requestFingerprint: collectionFingerprint(request),
      producerVersion: "3.7.1",
      runId: 123,
      runAttempt: 1,
      headSha: "a".repeat(40),
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      result: "failed",
      payload: {
        file: "pages.ndjson",
        bytes: 0,
        records: 0,
        sha256: createHash("sha256").digest("hex"),
      },
      summary: {
        reason: "failed",
        outcomes: { failed: 1 },
        failures: [{ code, stage: "source", retryable: true, message: "Source failed" }],
      },
    };
  }

  it.each(["DNS", "CONNECTION", "TIMEOUT"] as const)(
    "allows one new remote attempt for %s",
    (code) => {
      expect(shouldRetryRemoteCollection(1, "failure", failed(code))).toBe(true);
      expect(shouldRetryRemoteCollection(2, "failure", failed(code))).toBe(false);
    },
  );
  it.each([
    "PUBLIC_FORBIDDEN",
    "CHALLENGE",
    "AUTH_REQUIRED",
    "NOT_FOUND",
    "RATE_LIMITED",
    "PARSE",
    "POLICY",
    "EMBEDDING",
    "INDEX",
    "UNKNOWN",
  ] as const)("does not retry a remote collection for %s", (code) => {
    expect(shouldRetryRemoteCollection(1, "failure", failed(code))).toBe(false);
  });
  it("retries known runner startup failure and timeout only once", () => {
    expect(shouldRetryRemoteCollection(1, "startup_failure")).toBe(true);
    expect(shouldRetryRemoteCollection(1, "timed_out")).toBe(true);
    expect(shouldRetryRemoteCollection(2, "timed_out")).toBe(false);
    expect(shouldRetryRemoteCollection(1, "failure")).toBe(false);
    expect(shouldRetryRemoteCollection(1, "cancelled")).toBe(false);
  });
});

describe("GitHub artifact delivery", () => {
  let directory: string;
  let client: GitHubCollectionClient;
  let signal: AbortSignal;
  const blob = "https://collection.blob.core.windows.net/artifact";
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "collection-download-"));
    client = new GitHubCollectionClient({
      repository: "owner/repo",
      ref: "collection-v1",
      token: "execution-secret",
    });
    signal = new AbortController().signal;
    server.use(
      http.get(`${api}/actions/workflows/collect-docs.yml`, () =>
        HttpResponse.json(workflow),
      ),
      http.get(`${api}/actions/runs/123`, () =>
        HttpResponse.json({ ...run(), status: "completed", conclusion: "success" }),
      ),
    );
  });
  afterEach(async () => {
    server.resetHandlers();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });

  async function fixture(manifestOverride: Record<string, unknown> = {}) {
    const output = path.join(directory, "output");
    const writer = await CollectionArtifactWriter.create(output);
    for (const line of readFileSync(
      "test/fixtures/github-collection/pages.ndjson",
      "utf8",
    )
      .trim()
      .split("\n")) {
      await writer.append(collectionPageSchema.parse(JSON.parse(line)));
    }
    const manifest = await writer.finish(
      request,
      {
        runId: 123,
        runAttempt: 1,
        headSha: "a".repeat(40),
        producerVersion: "3.7.1",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { reason: "queue-exhausted", outcomes: { stored: 1, empty: 1 }, failures: [] },
    );
    const zip = path.join(directory, "fixture.zip");
    const stream = createWriteStream(zip);
    const archive = new ZipArchive();
    await new Promise<void>((resolve, reject) => {
      stream.on("close", resolve);
      stream.on("error", reject);
      archive.on("error", reject);
      archive.pipe(stream);
      archive.append(JSON.stringify({ ...manifest, ...manifestOverride }), {
        name: "manifest.json",
      });
      archive.file(path.join(output, "pages.ndjson"), { name: "pages.ndjson" });
      void archive.finalize();
    });
    const bytes = await readFile(zip);
    const metadata = {
      id: 456,
      name: `docs-collection-${request.attemptId}`,
      size_in_bytes: bytes.length,
      expired: false,
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      workflow_run: { id: 123, head_branch: "collection-v1", head_sha: "a".repeat(40) },
    };
    server.use(
      http.get(`${api}/actions/runs/123/artifacts`, () =>
        HttpResponse.json({ total_count: 1, artifacts: [metadata] }),
      ),
      http.get(`${api}/actions/artifacts/456`, () => HttpResponse.json(metadata)),
      http.get(
        `${api}/actions/artifacts/456/zip`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: `${blob}?signature=secret-url` },
          }),
      ),
      http.get(blob, () => new HttpResponse(new Uint8Array(bytes))),
    );
    const remote = await client.getRun(request, 123, signal);
    const artifact = await client.getArtifact(request, remote, signal);
    return { bytes, metadata, artifact, target: path.join(directory, "download.zip") };
  }

  it("downloads and validates the ZIP without forwarding Authorization to the signed host", async () => {
    const { bytes, artifact, target } = await fixture();
    let authorization: string | null = "not-called";
    server.use(
      http.get(blob, ({ request: httpRequest }) => {
        authorization = httpRequest.headers.get("authorization");
        return new HttpResponse(new Uint8Array(bytes));
      }),
    );
    const result = await client.downloadArtifact(artifact, target, signal);
    expect(authorization).toBeNull();
    expect(result.manifest.result).toBe("complete");
    expect(result.artifact).toMatchObject({
      localPath: target,
      producerVersion: "3.7.1",
    });
    expect(JSON.stringify(result)).not.toContain("secret-url");
    expect(await readFile(target)).toEqual(bytes);
  });

  it("uses artifact pagination and ignores similarly named artifacts", async () => {
    const { metadata } = await fixture();
    const queried: string[] = [];
    server.use(
      http.get(`${api}/actions/runs/123/artifacts`, ({ request: httpRequest }) => {
        const page = new URL(httpRequest.url).searchParams.get("page") ?? "";
        queried.push(page);
        return HttpResponse.json({
          total_count: 101,
          artifacts:
            page === "1"
              ? Array.from({ length: 100 }, (_, i) => ({
                  ...metadata,
                  id: i + 1,
                  name: "another-attempt",
                }))
              : [metadata],
        });
      }),
    );
    expect(
      await client.getArtifact(
        request,
        await client.getRun(request, 123, signal),
        signal,
      ),
    ).toMatchObject({ artifactId: 456 });
    expect(queried).toEqual(["1", "2"]);
  });

  it("gets a fresh signed URL when the same artifact is resumed after a network interruption", async () => {
    const { bytes, artifact, target } = await fixture();
    let urls = 0;
    server.use(
      http.get(`${api}/actions/artifacts/456/zip`, () => {
        urls++;
        return new HttpResponse(null, {
          status: 302,
          headers: { location: `${blob}?generation=${urls}` },
        });
      }),
      http.get(blob, ({ request: httpRequest }) =>
        new URL(httpRequest.url).searchParams.get("generation") === "1"
          ? HttpResponse.error()
          : new HttpResponse(new Uint8Array(bytes)),
      ),
    );
    await expect(
      client.downloadArtifact(artifact, target, signal),
    ).resolves.toMatchObject({ manifest: { result: "complete" } });
    expect(urls).toBe(2);
  });

  it("retries a short clean EOF using a fresh URL for the same artifact", async () => {
    const { bytes, artifact, target } = await fixture();
    let redirects = 0;
    let downloads = 0;
    server.use(
      http.get(`${api}/actions/artifacts/456/zip`, () => {
        redirects++;
        return HttpResponse.redirect(`${blob}?delivery=${redirects}`, 302);
      }),
      http.get(blob, () => {
        downloads++;
        return new HttpResponse(
          new Uint8Array(downloads === 1 ? bytes.subarray(0, 10) : bytes),
        );
      }),
    );
    const result = await client.downloadArtifact(artifact, target, signal);
    expect(result.manifest.result).toBe("complete");
    expect(await readFile(target)).toEqual(bytes);
    expect(redirects).toBe(2);
    expect(downloads).toBe(2);
    expect((await readdir(directory)).some((file) => file.endsWith(".part"))).toBe(false);
  });

  it.each([404, 410])(
    "reports removed metadata (%s) as artifact expiry",
    async (status) => {
      const { artifact, target } = await fixture();
      server.use(
        http.get(
          `${api}/actions/artifacts/456`,
          () => new HttpResponse(null, { status }),
        ),
      );
      await expect(
        client.downloadArtifact(artifact, target, signal),
      ).rejects.toMatchObject({
        failure: { code: "ARTIFACT_EXPIRED", retryable: false },
      });
    },
  );

  it("rejects an expired artifact before considering its local copy", async () => {
    const { artifact, target } = await fixture();
    await writeFile(target, "cached artifact");
    artifact.expiresAt = Date.now() - 1;
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      { failure: { code: "ARTIFACT_EXPIRED" } },
    );
    expect(await readFile(target, "utf8")).toBe("cached artifact");
  });

  it.each([
    { runAttempt: 2 },
    { jobId: "a18bef05-43d3-49b5-9575-04e21be5828c" },
    { headSha: "b".repeat(40) },
  ])("rejects a ZIP belonging to another attempt or request (%j)", async (override) => {
    const { artifact, target } = await fixture(override);
    await writeFile(target, "previous validated artifact");
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      { failure: { code: "ARTIFACT_INVALID" } },
    );
    expect(await readFile(target, "utf8")).toBe("previous validated artifact");
  });

  it("checks the actual downloaded byte count rather than trusting response headers", async () => {
    const { bytes, artifact, target } = await fixture();
    server.use(
      http.get(
        blob,
        () => new HttpResponse(new Uint8Array(Buffer.concat([bytes, Buffer.from("x")]))),
      ),
    );
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      { failure: { code: "ARTIFACT_INVALID" } },
    );
  });

  it("rejects a corrupted ZIP digest before its contents can be staged", async () => {
    const { bytes, metadata, artifact, target } = await fixture();
    let downloads = 0;
    server.use(
      http.get(blob, () => {
        downloads++;
        return new HttpResponse(new Uint8Array(bytes));
      }),
    );
    metadata.digest = `sha256:${"b".repeat(64)}`;
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      { failure: { code: "ARTIFACT_INVALID" } },
    );
    expect(downloads).toBe(1);
  });

  it("bounds repeated short EOF retries and leaves an earlier validated file intact", async () => {
    const { bytes, artifact, target } = await fixture();
    await writeFile(target, "previous validated artifact");
    let downloads = 0;
    server.use(
      http.get(blob, () => {
        downloads++;
        return new HttpResponse(new Uint8Array(bytes.subarray(0, 10)));
      }),
    );
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      {
        failure: { stage: "delivery", retryable: true },
      },
    );
    expect(downloads).toBe(3);
    expect(await readFile(target, "utf8")).toBe("previous validated artifact");
    expect((await readdir(directory)).some((file) => file.endsWith(".part"))).toBe(false);
  });

  it("cleans up a truncated stream and preserves an earlier local artifact", async () => {
    const { bytes, artifact, target } = await fixture();
    await writeFile(target, "previous validated artifact");
    server.use(
      http.get(
        blob,
        () =>
          new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 10));
              },
              pull(controller) {
                controller.error(new Error("signed-url private-error"));
              },
            }),
          ),
      ),
    );
    const error = await client
      .downloadArtifact(artifact, target, signal)
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ failure: { stage: "delivery", retryable: true } });
    expect(String(error)).not.toContain("private-error");
    expect(await readFile(target, "utf8")).toBe("previous validated artifact");
    expect((await readdir(directory)).some((file) => file.endsWith(".part"))).toBe(false);
  });

  it("rejects metadata from another run and untrusted redirect destinations", async () => {
    const { metadata, artifact, target } = await fixture();
    metadata.workflow_run.id = 999;
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      { failure: { code: "ARTIFACT_INVALID" } },
    );
    metadata.workflow_run.id = 123;
    server.use(
      http.get(
        `${api}/actions/artifacts/456/zip`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: "http://127.0.0.1/private" },
          }),
      ),
    );
    await expect(client.downloadArtifact(artifact, target, signal)).rejects.toMatchObject(
      { failure: { code: "ARTIFACT_INVALID" } },
    );
  });
});
