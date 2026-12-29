import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { CollectionArtifact } from "../../store/CollectionStore";
import type { getGitHubCollectionConfig } from "../../utils/config";
import type { JobActivityEvent } from "../types";
import { validateCollectionArtifact } from "./artifact";
import {
  COLLECTION_LIMITS,
  CollectionError,
  type CollectionManifest,
  type CollectionRequest,
  parseCollectionRequest,
} from "./types";

const workflowFile = "collect-docs.yml";
const workflowPath = `.github/workflows/${workflowFile}`;
const id = z.number().int().positive().safe();
const timestamp = z.string().datetime({ offset: true });
const runSchema = z.object({
  id,
  workflow_id: id,
  run_attempt: id,
  head_sha: z.string().regex(/^[a-f0-9]{40,64}$/),
  display_title: z.string(),
  path: z.string(),
  event: z.string(),
  head_branch: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  created_at: timestamp,
  run_started_at: timestamp.nullable().optional(),
  updated_at: timestamp,
});
const artifactSchema = z.object({
  id,
  name: z.string(),
  size_in_bytes: z.number().int().nonnegative().safe(),
  expired: z.boolean(),
  expires_at: timestamp,
  digest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  workflow_run: z.object({ id, head_sha: z.string(), head_branch: z.string() }),
});
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const runTitleWaitMs = 2 * 60_000;

// Internal control flow only: an unverified run never escapes getRun().
class PendingRunTitleError extends Error {}

/**
 * Applies the two-attempt budget only to completed remote collection results, never API/import errors.
 * @param attempts Number of already-created remote attempts.
 * @param conclusion Terminal GitHub run conclusion.
 * @param manifest Validated result, when the runner produced one.
 * @returns Whether one new remote collection is allowed.
 */
export function shouldRetryRemoteCollection(
  attempts: number,
  conclusion: string | null,
  manifest?: CollectionManifest,
): boolean {
  if (attempts !== 1) return false;
  if (!manifest) return ["startup_failure", "timed_out"].includes(conclusion ?? "");
  const failures = [
    ...manifest.summary.failures,
    ...(manifest.failure ? [manifest.failure] : []),
  ];
  return (
    manifest.result === "failed" &&
    manifest.summary.reason !== "cancelled" &&
    failures.length > 0 &&
    failures.every(
      (failure) =>
        failure.stage === "source" &&
        ["DNS", "CONNECTION", "TIMEOUT"].includes(failure.code),
    )
  );
}

/** Exact workflow identity and progress; no response headers, credentials or raw bodies. */
export interface RemoteCollectionRun {
  runId: number;
  workflowId: number;
  runAttempt: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
}

/** Safe step observations; these never authorize execution, cancellation or publication. */
export interface RemoteStepObservation {
  observedAt: number;
  steps: Array<NonNullable<JobActivityEvent["remoteStep"]> & { action: string }>;
  error?: boolean;
}

const stepSchema = z.object({
  name: z.string(),
  number: id,
  status: z.enum(["queued", "in_progress", "completed"]),
  conclusion: z
    .enum([
      "success",
      "failure",
      "skipped",
      "cancelled",
      "timed_out",
      "action_required",
      "neutral",
      "stale",
      "startup_failure",
    ])
    .nullable(),
  started_at: timestamp.nullable().optional(),
  completed_at: timestamp.nullable().optional(),
});

function stepAction(name: string, number: number): string {
  const known: Array<[RegExp, string]> = [
    [/^(Set up job|Prepare runner)$/, "Preparing runner"],
    [/^(Check out source|Run actions\/checkout@.+)$/, "Checking out source"],
    [/^(Set up Node.js|Run actions\/setup-node@.+)$/, "Setting up Node.js"],
    [/^(Install dependencies|Run npm ci)$/, "Installing dependencies"],
    [/^(Build application|Run npm run build)$/, "Building application"],
    [
      /^(Prepare browser|Run npx --no-install playwright install .+)$/,
      "Preparing browser",
    ],
    [/^Write request data$/, "Writing collection request"],
    [/^Collect on GitHub runner$/, "Fetching, parsing and splitting on GitHub runner"],
    [/^Upload collection result$/, "Uploading collection artifact"],
    [/^Complete job$/, "Completing runner job"],
  ];
  return known.find(([pattern]) => pattern.test(name))?.[1] ?? `Workflow step ${number}`;
}

/** Retry scheduling metadata stays separate from the safe failure shown to users. */
export class GitHubApiError extends CollectionError {
  /** @param failure Sanitized failure. @param retryAfterMs Server-requested backoff. */
  constructor(
    failure: CollectionError["failure"],
    readonly retryAfterMs = 0,
  ) {
    super(failure);
  }
}

/** Calls one configured GitHub collection workflow without retrying dispatch side effects. */
export class GitHubCollectionClient {
  private readonly repository: string;
  private readonly ref: string;
  #token: string;
  private workflowId?: number;
  private workflowName?: string;

  /** @param config Validated repository/tag and the execution-only credential. */
  constructor(config: NonNullable<ReturnType<typeof getGitHubCollectionConfig>>) {
    this.repository = config.repository;
    this.ref = config.ref;
    this.#token = config.token;
  }

  private async request(
    path: string,
    signal: AbortSignal,
    method = "GET",
    body?: unknown,
  ): Promise<Response> {
    try {
      const response = await fetch(
        `https://api.github.com/repos/${this.repository}/${path}`,
        {
          method,
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${this.#token}`,
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "docs-mcp-server",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
      );
      if (response.ok || (response.status === 302 && path.endsWith("/zip")))
        return response;
      void response.body?.cancel().catch(() => {});
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.has("retry-after")));
      const retryAfter = response.headers.get("retry-after");
      const retryAt = retryAfter
        ? /^\d+$/.test(retryAfter)
          ? Date.now() + Number(retryAfter) * 1000
          : Date.parse(retryAfter)
        : Number(response.headers.get("x-ratelimit-reset")) * 1000;
      const permission = response.status === 401 || response.status === 403;
      throw new GitHubApiError(
        {
          code: rateLimited
            ? "RATE_LIMITED"
            : permission
              ? "GITHUB_PERMISSION"
              : response.status === 404
                ? "GITHUB_CONFIG"
                : "REMOTE_EXECUTION",
          stage: "github",
          retryable: rateLimited || response.status >= 500,
          statusCode: response.status,
          message: rateLimited
            ? "GitHub API rate limit reached; resume the existing collection after the limit resets."
            : permission
              ? "GitHub denied access. Check the collection token's repository and Actions: write permission."
              : response.status === 404
                ? "GitHub collection workflow or run is unavailable. Check the configured repository and release tag."
                : "GitHub API request failed. Resume the existing collection after connectivity recovers.",
        },
        Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 0,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CollectionError) throw error;
      throw new GitHubApiError({
        code: "REMOTE_EXECUTION",
        stage: "github",
        retryable: true,
        message:
          "Cannot reach GitHub. Resume the existing collection after connectivity recovers.",
      });
    }
  }

  private async *chunks(response: Response): AsyncGenerator<Uint8Array> {
    if (!response.body) throw new Error();
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      // A tee consumer can delay cancellation indefinitely; abort/cleanup must still proceed.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async retry<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await operation();
      } catch (error) {
        signal.throwIfAborted();
        if (
          attempt >= 2 ||
          !(error instanceof GitHubApiError) ||
          !error.failure.retryable
        )
          throw error;
        await delay(Math.max(1000 * 2 ** attempt, error.retryAfterMs), undefined, {
          signal,
        });
      }
    }
  }

  private async getJson(path: string, signal: AbortSignal): Promise<unknown> {
    return this.retry(async () => this.json(await this.request(path, signal)), signal);
  }

  private async json(response: Response): Promise<unknown> {
    try {
      const buffers: Buffer[] = [];
      let size = 0;
      if (!response.body) throw new Error();
      for await (const bytes of this.chunks(response)) {
        size += bytes.length;
        if (size > 16 * 1024 * 1024) throw new Error();
        buffers.push(Buffer.from(bytes));
      }
      return JSON.parse(Buffer.concat(buffers).toString("utf8"));
    } catch {
      throw new GitHubApiError({
        code: "REMOTE_EXECUTION",
        stage: "github",
        retryable: true,
        message:
          "GitHub returned an unreadable response. Reconcile the existing collection before retrying.",
      });
    }
  }

  /** @param signal Cancellation signal. @returns The fixed collection workflow's numeric ID. */
  async getWorkflowId(signal: AbortSignal): Promise<number> {
    if (this.workflowId !== undefined) return this.workflowId;
    const workflow = z
      .object({
        id,
        name: z.string().min(1).optional(),
        path: z.literal(workflowPath),
        state: z.literal("active"),
      })
      .safeParse(await this.getJson(`actions/workflows/${workflowFile}`, signal));
    if (!workflow.success)
      throw new CollectionError({
        code: "GITHUB_CONFIG",
        stage: "github",
        retryable: false,
        message:
          "Install and enable collect-docs.yml on the repository default branch and configured release tag.",
      });
    this.workflowId = workflow.data.id;
    this.workflowName = workflow.data.name;
    return this.workflowId;
  }

  /**
   * Dispatches once; the caller must persist dispatchPending before entering this method.
   * @param request Bound v1 attempt.
   * @param signal Cancellation signal.
   * @returns GitHub's explicit run ID; an uncertain response requires reconciliation, never an automatic POST retry.
   */
  async dispatch(request: CollectionRequest, signal: AbortSignal): Promise<number> {
    const validated = parseCollectionRequest(JSON.stringify(request));
    await this.getWorkflowId(signal);
    try {
      const response = await this.request(
        `actions/workflows/${workflowFile}/dispatches`,
        signal,
        "POST",
        {
          ref: this.ref,
          return_run_details: true,
          inputs: { request_json: JSON.stringify(validated) },
        },
      );
      const parsed = z
        .object({ workflow_run_id: id })
        .safeParse(await this.json(response));
      if (!parsed.success) throw new Error();
      return parsed.data.workflow_run_id;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof CollectionError &&
        ["GITHUB_PERMISSION", "GITHUB_CONFIG", "RATE_LIMITED"].includes(
          error.failure.code,
        )
      )
        throw error;
      throw new CollectionError({
        code: "DISPATCH_UNKNOWN",
        stage: "github",
        retryable: false,
        message:
          "Cannot confirm the GitHub submission. Reconcile this attempt before explicitly retrying collection.",
      });
    }
  }

  private run(
    value: unknown,
    request: CollectionRequest,
    workflowId: number,
    runAttempt: number,
    pendingRunId?: number,
  ): RemoteCollectionRun {
    const parsed = runSchema.safeParse(value);
    const mismatch = () =>
      new CollectionError({
        code: "REMOTE_EXECUTION",
        stage: "github",
        retryable: false,
        message:
          "GitHub run does not match this collection workflow, tag and attempt. Its result cannot be imported.",
      });
    if (
      !parsed.success ||
      parsed.data.workflow_id !== workflowId ||
      parsed.data.path !== workflowPath ||
      parsed.data.event !== "workflow_dispatch" ||
      parsed.data.head_branch !== this.ref ||
      parsed.data.run_attempt !== runAttempt
    ) {
      throw mismatch();
    }
    const run = parsed.data;
    if (run.display_title !== `docs-collection-${request.jobId}-${request.attemptId}`) {
      // GitHub initially exposes the workflow name before evaluating run-name.
      // Only a known, bound, non-terminal run may wait for that metadata update.
      if (
        run.id === pendingRunId &&
        run.display_title === this.workflowName &&
        run.conclusion === null &&
        ["queued", "requested", "waiting", "pending", "in_progress"].includes(run.status)
      ) {
        throw new PendingRunTitleError();
      }
      throw mismatch();
    }
    return {
      runId: run.id,
      workflowId: run.workflow_id,
      runAttempt: run.run_attempt,
      headSha: run.head_sha,
      status: run.status,
      conclusion: run.conclusion,
      createdAt: Date.parse(run.created_at),
      startedAt: run.run_started_at ? Date.parse(run.run_started_at) : null,
      updatedAt: Date.parse(run.updated_at),
    };
  }

  /**
   * Reads a bound run, waiting up to two minutes for its initial dynamic title.
   * @param request Bound attempt.
   * @param runId Persisted run.
   * @param signal Cancellation.
   * @param runAttempt Expected original attempt.
   * @returns Run progress after its full identity has been verified.
   */
  async getRun(
    request: CollectionRequest,
    runId: number,
    signal: AbortSignal,
    runAttempt = 1,
  ): Promise<RemoteCollectionRun> {
    const workflowId = await this.getWorkflowId(signal);
    const titleDeadline = Date.now() + runTitleWaitMs;
    while (true) {
      try {
        const run = this.run(
          await this.getJson(`actions/runs/${runId}`, signal),
          request,
          workflowId,
          runAttempt,
          runId,
        );
        if (run.runId !== runId)
          throw new CollectionError({
            code: "REMOTE_EXECUTION",
            stage: "github",
            retryable: false,
            message: "GitHub returned another run; this result cannot be imported.",
          });
        return run;
      } catch (error) {
        if (!(error instanceof PendingRunTitleError)) throw error;
        const remaining = titleDeadline - Date.now();
        if (remaining <= 0)
          throw new CollectionError({
            code: "REMOTE_EXECUTION",
            stage: "github",
            retryable: false,
            message:
              "GitHub run title did not become available within two minutes; its result cannot be imported.",
          });
        await delay(Math.min(10_000, remaining), undefined, { signal });
      }
    }
  }

  /**
   * Finds an uncertain dispatch by its exact title, retaining the first bound run and cancelling duplicates.
   * @param request Persisted original attempt, never a newly generated attempt ID.
   * @param signal Cancellation signal.
   * @param boundRunId Previously bound run, when known.
   * @returns Its verified run, or null when not visible yet; null never authorizes another dispatch.
   */
  async findDispatchedRun(
    request: CollectionRequest,
    signal: AbortSignal,
    boundRunId?: number,
  ): Promise<RemoteCollectionRun | null> {
    const workflowId = await this.getWorkflowId(signal);
    const matches: RemoteCollectionRun[] = [];
    for (let page = 1; page <= 10; page++) {
      const result = z
        .object({
          workflow_runs: z.array(z.unknown()),
          total_count: z.number().int().nonnegative(),
        })
        .safeParse(
          await this.getJson(
            `actions/workflows/${workflowId}/runs?event=workflow_dispatch&branch=${encodeURIComponent(this.ref)}&per_page=100&page=${page}`,
            signal,
          ),
        );
      if (!result.success)
        throw new CollectionError({
          code: "DISPATCH_UNKNOWN",
          stage: "github",
          retryable: false,
          message:
            "Cannot reconcile the GitHub submission. Keep this attempt for an explicit retry.",
        });
      for (const value of result.data.workflow_runs) {
        if (
          typeof value === "object" &&
          value !== null &&
          "display_title" in value &&
          value.display_title === `docs-collection-${request.jobId}-${request.attemptId}`
        ) {
          matches.push(this.run(value, request, workflowId, 1));
        }
      }
      if (result.data.workflow_runs.length < 100 || page * 100 >= result.data.total_count)
        break;
      if (page === 10)
        throw new CollectionError({
          code: "DISPATCH_UNKNOWN",
          stage: "github",
          retryable: false,
          message:
            "GitHub reconciliation exceeded its query bound. Keep this attempt for an explicit retry.",
        });
    }
    const chosen =
      boundRunId === undefined
        ? matches.sort((a, b) => a.runId - b.runId)[0]
        : matches.find((run) => run.runId === boundRunId);
    if (!chosen) return null;
    for (const duplicate of matches)
      if (duplicate.runId !== chosen.runId && duplicate.status !== "completed")
        await this.cancelRun(duplicate.runId, signal);
    return chosen;
  }

  /** @param runId Persisted or reconciled run. @param signal Cancellation-request deadline. @returns Resolves after GitHub accepts cancellation or the run is already finished. */
  async cancelRun(runId: number, signal: AbortSignal): Promise<void> {
    try {
      const response = await this.retry(
        () => this.request(`actions/runs/${runId}/cancel`, signal, "POST"),
        signal,
      );
      void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (error instanceof CollectionError && error.failure.statusCode === 409) return;
      throw error;
    }
  }

  private artifact(
    value: unknown,
    request: CollectionRequest,
    run: Pick<RemoteCollectionRun, "runId" | "headSha">,
  ): z.infer<typeof artifactSchema> {
    const parsed = artifactSchema.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.name !== `docs-collection-${request.attemptId}` ||
      parsed.data.workflow_run.id !== run.runId ||
      parsed.data.workflow_run.head_sha !== run.headSha ||
      parsed.data.workflow_run.head_branch !== this.ref ||
      parsed.data.size_in_bytes > COLLECTION_LIMITS.zip
    ) {
      throw new CollectionError({
        code: "ARTIFACT_INVALID",
        stage: "delivery",
        retryable: false,
        message:
          "Artifact metadata does not match this collection run or exceeds its size limit.",
      });
    }
    if (parsed.data.expired || Date.parse(parsed.data.expires_at) <= Date.now())
      throw this.expired();
    return parsed.data;
  }

  private expired(): CollectionError {
    return new CollectionError({
      code: "ARTIFACT_EXPIRED",
      stage: "delivery",
      retryable: false,
      message:
        "The collection artifact is unavailable or expired. Refresh again to authorize a new collection.",
    });
  }

  /**
   * Finds the exact named artifact of a verified run, with bounded pagination and effective expiry.
   * @param request Original attempt.
   * @param run Verified run identity and completion timestamp.
   * @param signal Cancellation signal.
   * @returns Metadata to persist before downloading; producer version is established by ZIP validation.
   */
  async getArtifact(
    request: CollectionRequest,
    run: RemoteCollectionRun,
    signal: AbortSignal,
  ): Promise<CollectionArtifact> {
    if (run.workflowId !== (await this.getWorkflowId(signal)))
      throw new CollectionError({
        code: "ARTIFACT_INVALID",
        stage: "delivery",
        retryable: false,
        message: "Artifact run belongs to another workflow.",
      });
    const matches: z.infer<typeof artifactSchema>[] = [];
    for (let page = 1; page <= 10; page++) {
      const result = z
        .object({
          total_count: z.number().int().nonnegative(),
          artifacts: z.array(z.unknown()),
        })
        .safeParse(
          await this.getJson(
            `actions/runs/${run.runId}/artifacts?per_page=100&page=${page}`,
            signal,
          ),
        );
      if (!result.success)
        throw new CollectionError({
          code: "ARTIFACT_INVALID",
          stage: "delivery",
          retryable: false,
          message: "GitHub returned invalid artifact metadata.",
        });
      for (const value of result.data.artifacts) {
        if (
          typeof value === "object" &&
          value !== null &&
          "name" in value &&
          value.name === `docs-collection-${request.attemptId}`
        )
          matches.push(this.artifact(value, request, run));
      }
      if (result.data.artifacts.length < 100 || page * 100 >= result.data.total_count)
        break;
      if (page === 10)
        throw new CollectionError({
          code: "ARTIFACT_INVALID",
          stage: "delivery",
          retryable: false,
          message: "Artifact listing exceeds its query bound.",
        });
    }
    if (matches.length === 0) throw this.expired();
    if (matches.length !== 1)
      throw new CollectionError({
        code: "ARTIFACT_INVALID",
        stage: "delivery",
        retryable: false,
        message: "Multiple artifacts match this attempt; refusing an ambiguous import.",
      });
    const artifact = matches[0];
    const expiresAt = Math.min(
      Date.parse(artifact.expires_at),
      run.updatedAt + retentionMs,
    );
    if (expiresAt <= Date.now()) throw this.expired();
    return {
      repository: this.repository,
      request,
      artifactId: artifact.id,
      workflowId: run.workflowId,
      runId: run.runId,
      runAttempt: run.runAttempt,
      headSha: run.headSha,
      completedAt: run.updatedAt,
      expiresAt,
    };
  }

  private signedUrl(value: string): URL {
    try {
      const url = new URL(value);
      if (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        [".blob.core.windows.net", ".githubusercontent.com"].some((suffix) =>
          url.hostname.endsWith(suffix),
        )
      )
        return url;
    } catch {
      /* Invalid locations never become network requests. */
    }
    throw new CollectionError({
      code: "ARTIFACT_INVALID",
      stage: "delivery",
      retryable: false,
      message: "GitHub returned an unsupported artifact download destination.",
    });
  }

  /**
   * Downloads to a private temporary file, validates all content and atomically installs the local artifact.
   * @param artifact Persisted association; even a local copy cannot bypass its expiry.
   * @param target Private artifact path owned by this job.
   * @param signal Cancellation signal.
   * @returns The verified manifest and reusable checkpoint, without signed download URLs.
   */
  async downloadArtifact(
    artifact: CollectionArtifact,
    target: string,
    signal: AbortSignal,
  ): Promise<{ artifact: CollectionArtifact; manifest: CollectionManifest }> {
    return this.retry(() => this.downloadOnce(artifact, target, signal), signal);
  }

  private async downloadOnce(
    artifact: CollectionArtifact,
    target: string,
    signal: AbortSignal,
  ): Promise<{ artifact: CollectionArtifact; manifest: CollectionManifest }> {
    if (
      artifact.repository !== this.repository ||
      artifact.workflowId !== (await this.getWorkflowId(signal))
    ) {
      throw new CollectionError({
        code: "ARTIFACT_INVALID",
        stage: "delivery",
        retryable: false,
        message: "Artifact belongs to another repository or workflow.",
      });
    }
    if (artifact.expiresAt <= Date.now()) throw this.expired();
    const temporary = `${target}.${randomUUID()}.part`;
    try {
      const metadata = this.artifact(
        await this.json(
          await this.request(`actions/artifacts/${artifact.artifactId}`, signal),
        ),
        artifact.request,
        artifact,
      );
      if (metadata.id !== artifact.artifactId)
        throw new CollectionError({
          code: "ARTIFACT_INVALID",
          stage: "delivery",
          retryable: false,
          message: "GitHub returned another artifact.",
        });
      const download = await this.request(
        `actions/artifacts/${artifact.artifactId}/zip`,
        signal,
      );
      const location = download.headers.get("location");
      void download.body?.cancel().catch(() => {});
      if (!location || download.status !== 302)
        throw new CollectionError({
          code: "ARTIFACT_INVALID",
          stage: "delivery",
          retryable: false,
          message: "GitHub did not return a signed artifact download.",
        });
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const file = await open(temporary, "wx", 0o600);
      const controller = new AbortController();
      const downloadSignal = AbortSignal.any([
        signal,
        controller.signal,
        AbortSignal.timeout(10 * 60_000),
      ]);
      let idle = setTimeout(() => controller.abort(), 30_000);
      try {
        let url = this.signedUrl(location);
        let response: Response | undefined;
        for (let redirects = 0; redirects < 5; redirects++) {
          response = await fetch(url, { redirect: "manual", signal: downloadSignal });
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          const next = response.headers.get("location");
          void response.body?.cancel().catch(() => {});
          if (!next) throw new Error();
          url = this.signedUrl(new URL(next, url).href);
        }
        if (!response?.ok || !response.body) throw new Error();
        const declared = Number(response.headers.get("content-length"));
        if (declared > COLLECTION_LIMITS.zip || declared > metadata.size_in_bytes)
          throw new CollectionError({
            code: "ARTIFACT_INVALID",
            stage: "delivery",
            retryable: false,
            message: "Artifact download exceeds its declared size limit.",
          });
        const hash = createHash("sha256");
        let bytes = 0;
        for await (const chunk of this.chunks(response)) {
          clearTimeout(idle);
          idle = setTimeout(() => controller.abort(), 30_000);
          bytes += chunk.length;
          if (bytes > COLLECTION_LIMITS.zip || bytes > metadata.size_in_bytes)
            throw new CollectionError({
              code: "ARTIFACT_INVALID",
              stage: "delivery",
              retryable: false,
              message: "Artifact download exceeds its actual byte limit.",
            });
          hash.update(chunk);
          await file.writeFile(chunk);
        }
        if (bytes < metadata.size_in_bytes)
          throw new GitHubApiError({
            code: "REMOTE_EXECUTION",
            stage: "delivery",
            retryable: true,
            message:
              "Artifact download ended before all bytes arrived. Retry the same artifact with a fresh signed URL; the published index is unchanged.",
          });
        if (metadata.digest && metadata.digest !== `sha256:${hash.digest("hex")}`)
          throw new CollectionError({
            code: "ARTIFACT_INVALID",
            stage: "delivery",
            retryable: false,
            message: "Artifact ZIP byte count or digest does not match GitHub metadata.",
          });
        await file.sync();
      } finally {
        clearTimeout(idle);
        controller.abort();
        await file.close();
      }
      const manifest = await validateCollectionArtifact(
        temporary,
        artifact.request,
        {
          runId: artifact.runId,
          runAttempt: artifact.runAttempt,
          headSha: artifact.headSha,
          ...(artifact.producerVersion
            ? { producerVersion: artifact.producerVersion }
            : {}),
        },
        signal,
      );
      const completedAt = Date.parse(manifest.completedAt);
      const expiresAt = Math.min(
        artifact.expiresAt,
        Date.parse(metadata.expires_at),
        completedAt + retentionMs,
      );
      if (expiresAt <= Date.now()) throw this.expired();
      await rename(temporary, target);
      return {
        manifest,
        artifact: {
          ...artifact,
          completedAt,
          expiresAt,
          producerVersion: manifest.producerVersion,
          localPath: target,
        },
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CollectionError) {
        if ([404, 410].includes(error.failure.statusCode ?? 0)) throw this.expired();
        throw error;
      }
      throw new GitHubApiError({
        code: "REMOTE_EXECUTION",
        stage: "delivery",
        retryable: true,
        message:
          "Artifact download was interrupted. Resume the same artifact to obtain a fresh signed URL.",
      });
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async runnerStartedAt(
    run: RemoteCollectionRun,
    signal: AbortSignal,
  ): Promise<number | null> {
    const result = z
      .object({
        jobs: z.array(z.object({ name: z.string(), started_at: timestamp.nullable() })),
      })
      .safeParse(
        await this.getJson(
          `actions/runs/${run.runId}/attempts/${run.runAttempt}/jobs?per_page=100`,
          signal,
        ),
      );
    if (!result.success)
      throw new CollectionError({
        code: "REMOTE_EXECUTION",
        stage: "github",
        retryable: false,
        message: "GitHub returned invalid runner timing information.",
      });
    const job = result.data.jobs.find((job) => job.name === "collect");
    return job?.started_at ? Date.parse(job.started_at) : null;
  }

  private async observeSteps(
    run: RemoteCollectionRun,
    signal: AbortSignal,
  ): Promise<RemoteStepObservation> {
    try {
      const observationSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      const result = z
        .object({
          jobs: z.array(
            z.object({ name: z.string(), steps: z.array(stepSchema).optional() }),
          ),
        })
        .parse(
          await this.json(
            await this.request(
              `actions/runs/${run.runId}/attempts/${run.runAttempt}/jobs?per_page=100`,
              observationSignal,
            ),
          ),
        );
      const job = result.jobs.find((job) => job.name === "collect");
      if (!job?.steps) return { observedAt: Date.now(), steps: [], error: true };
      return {
        observedAt: Date.now(),
        steps: job.steps.map((step) => ({
          action: stepAction(step.name, step.number),
          number: step.number,
          status: step.status,
          conclusion: step.conclusion,
          startedAt: step.started_at ? Date.parse(step.started_at) : null,
          completedAt: step.completed_at ? Date.parse(step.completed_at) : null,
        })),
      };
    } catch {
      signal.throwIfAborted();
      return { observedAt: Date.now(), steps: [], error: true };
    }
  }

  /**
   * Polls the same run, enforcing sixty minutes from the actual collection job start, excluding queue time.
   * @param request Original attempt.
   * @param runId Bound run ID.
   * @param signal Execution shutdown or cancellation.
   * @param onProgress Persists or reports each observed state before waiting again.
   * @param runAttempt Bound original attempt, including during recovery.
   * @param onObservation Optional step observation; failures leave execution decisions unchanged.
   * @returns The terminal run, including a locally enforced timed_out conclusion.
   */
  async waitForRun(
    request: CollectionRequest,
    runId: number,
    signal: AbortSignal,
    onProgress?: (run: RemoteCollectionRun) => Promise<void> | void,
    runAttempt = 1,
    onObservation?: (observation: RemoteStepObservation) => Promise<void> | void,
  ): Promise<RemoteCollectionRun> {
    let startedAt: number | null = null;
    while (true) {
      const run = await this.getRun(request, runId, signal, runAttempt);
      if (run.status === "in_progress" && startedAt === null)
        startedAt = await this.runnerStartedAt(run, signal);
      run.startedAt = startedAt;
      await onProgress?.(run);
      if (onObservation) await onObservation(await this.observeSteps(run, signal));
      if (run.status === "completed") return run;
      if (startedAt !== null && Date.now() - startedAt >= 60 * 60_000) {
        await this.cancelRun(runId, signal);
        return { ...run, status: "completed", conclusion: "timed_out" };
      }
      await delay(10_000, undefined, { signal });
    }
  }
}
