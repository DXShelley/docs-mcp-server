/**
 * PipelineManager orchestrates a queue of scraping/indexing jobs.
 * - Controls concurrency, recovery, and job lifecycle
 * - Bridges in-memory job state with the persistent store
 * - Delegates execution to PipelineWorker and emits callbacks
 * Note: completionPromise has an attached no-op catch to avoid unhandled
 * promise rejection warnings when a job fails before a consumer awaits it.
 */

import { readdir, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { v4 as uuidv4 } from "uuid";
import type { EventBusService } from "../events/EventBusService";
import { EventType } from "../events/types";
import { ScraperRegistry, ScraperService } from "../scraper";
import { classifySourceFailure } from "../scraper/failures";
import { resolveGitHubAuth } from "../scraper/strategies/github-auth";
import type { ScraperOptions, ScraperProgressEvent } from "../scraper/types";
import { ScrapeMode } from "../scraper/types";
import type { DocumentManagementService } from "../store";
import {
  type CollectionJobRecord,
  CollectionLeaseError,
  type CollectionState,
  createCollectionWorkerIdentity,
} from "../store/CollectionStore";
import { EmbeddingError, formatVersionLabel } from "../store/errors";
import {
  type DbVersionWithLibrary,
  libraryNamesMatch,
  msSinceWritten,
  normalizeLibraryName,
  normalizeVersionLabel,
  type RefreshStatus,
  UPDATED_AT_RESOLUTION_MS,
  type VersionRef,
  VersionStatus,
} from "../store/types";
import { ScraperAccessPolicy } from "../utils/accessPolicy";
import { type AppConfig, getGitHubCollectionConfig } from "../utils/config";
import { logger } from "../utils/logger";
import {
  GitHubApiError,
  GitHubCollectionClient,
} from "./collection/GitHubCollectionClient";
import {
  CollectionError,
  type CollectionRequest,
  collectionFingerprint,
  parseCollectionRequest,
  publicCollectionOptions,
} from "./collection/types";
import { CancellationError, PipelineStateError } from "./errors";
import { PipelineWorker } from "./PipelineWorker"; // Import the worker
import type { EnqueueScrapeOptions, IPipeline } from "./trpc/interfaces";
import type {
  InternalPipelineJob,
  InterruptedJobs,
  JobActivityUpdate,
  PipelineJob,
} from "./types";
import { PipelineJobStatus } from "./types";

/** The states of a job that has ended; in any other, it may still write. */
const FINISHED_JOB_STATUSES: ReadonlySet<PipelineJobStatus> = new Set([
  PipelineJobStatus.COMPLETED,
  PipelineJobStatus.CANCELLED,
  PipelineJobStatus.FAILED,
]);

/**
 * How many heartbeats a job may miss before its version counts as interrupted.
 * Several, so a process whose event loop is busy for a while keeps its jobs.
 */
const HEARTBEATS_BEFORE_INTERRUPTED = 4;

/** A version's label for logs, such as `react@18.0` or `react@latest`. */
function labelOf(version: DbVersionWithLibrary): string {
  return formatVersionLabel(version.library_name, version.name ?? "");
}

/**
 * How long a RUNNING or QUEUED version may go unwritten before it counts as
 * interrupted.
 *
 * @param jobHeartbeatMs How often running jobs mark their version alive.
 * @returns The bound in milliseconds.
 */
export function interruptedAfterMs(jobHeartbeatMs: number): number {
  return HEARTBEATS_BEFORE_INTERRUPTED * jobHeartbeatMs + UPDATED_AT_RESOLUTION_MS;
}

/**
 * Manages a queue of document processing jobs, controlling concurrency and tracking progress.
 */
export class PipelineManager implements IPipeline {
  private jobMap: Map<string, InternalPipelineJob> = new Map();
  /** The last enqueue or removal per library version; see `withVersionLock`. */
  private readonly versionLocks = new Map<string, Promise<void>>();
  private jobQueue: string[] = [];
  private activeWorkers: Set<string> = new Set();
  private isRunning = false;
  private concurrency: number;
  private store: DocumentManagementService;
  private scraperService: ScraperService;
  private interruptedJobs: InterruptedJobs;
  private eventBus: EventBusService;
  private appConfig: AppConfig;
  private readonly githubClient: GitHubCollectionClient | null;
  private readonly artifactDirectory: string;
  private readonly cancellingRuns = new Map<string, Promise<void>>();
  private heartbeatTask: Promise<void> | undefined;
  private lastCollectionCleanup = 0;
  private readonly workerId = createCollectionWorkerIdentity();
  private schedulerTask: Promise<void> | undefined;
  /** Marks this manager's unfinished jobs alive while it runs. */
  private heartbeatTimer: NodeJS.Timeout | undefined;
  /** Decides on versions that were alive at start, once they could be silent. */
  private recheckTimer: NodeJS.Timeout | undefined;

  constructor(
    store: DocumentManagementService,
    eventBus: EventBusService,
    options: { interruptedJobs: InterruptedJobs; appConfig: AppConfig },
  ) {
    this.store = store;
    this.eventBus = eventBus;
    this.appConfig = options.appConfig;
    this.concurrency = 1;
    this.interruptedJobs = options.interruptedJobs;
    const github = this.appConfig.app.readOnly
      ? null
      : getGitHubCollectionConfig(this.appConfig);
    this.githubClient = github ? new GitHubCollectionClient(github) : null;
    this.artifactDirectory =
      this.appConfig.app.storePath === ":memory:"
        ? path.join(os.tmpdir(), `docs-mcp-collections-${uuidv4()}`)
        : path.join(this.appConfig.app.storePath, "collections");
    // ScraperService needs a registry. We create one internally for the manager.
    const registry = new ScraperRegistry(this.appConfig);
    this.scraperService = new ScraperService(registry);
  }

  /**
   * Converts internal job representation to public job interface.
   * The processed page content (`progress.result`) stays on the internal job: it
   * can weigh hundreds of kilobytes per job and no consumer of the public job reads it.
   * The custom request headers stay internal too: they often carry credentials,
   * and the job returned here reaches every caller of `getJob`/`getJobs` and
   * every job event subscriber.
   */
  private toPublicJob(job: InternalPipelineJob): PipelineJob {
    if (job.managed) {
      const record = this.store.collections.get(job.id);
      if (record) return this.toPublicCollection(record);
    }
    const { headers: _headers, ...reportedScraperOptions } = job.scraperOptions;
    return {
      id: job.id,
      activity: this.store.jobProgress.get(job.id)?.activity,
      library: job.library,
      version: job.version || null, // Convert empty string to null for public API
      status: job.status,
      progress: job.progress ? { ...job.progress, result: null } : null,
      error: job.error ? { message: job.error.message } : null,
      warning: job.warning ?? null,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      versionId: job.versionId,
      versionStatus: job.versionStatus,
      progressPages: job.progressPages,
      progressPagesIndexed: job.progressPagesIndexed,
      progressMaxPages: job.progressMaxPages,
      errorMessage: job.errorMessage,
      updatedAt: job.updatedAt,
      sourceUrl: job.sourceUrl,
      scraperOptions: reportedScraperOptions,
    };
  }

  private toPublicCollection(record: CollectionJobRecord): PipelineJob {
    const { state } = record;
    const { headers: _headers, ...reportedScraperOptions } = state.scraperOptions;
    const status = record.status as PipelineJobStatus;
    const progress = this.jobMap.get(record.id)?.progress;
    return {
      id: record.id,
      activity: this.store.jobProgress.get(record.id)?.activity,
      library: state.request.library,
      version: state.request.version || null,
      status,
      progress: progress ? { ...progress, result: null } : null,
      error:
        record.status === "failed" && state.failure
          ? { message: state.failure.message }
          : null,
      warning:
        record.status === "cancelled"
          ? null
          : (state.warning ??
            (record.status === "completed" && state.importProgress?.chunksIndexed === 0
              ? "No searchable content was stored for this version."
              : null)),
      createdAt: new Date(record.createdAt),
      startedAt: record.startedAt === null ? null : new Date(record.startedAt),
      finishedAt: record.finishedAt === null ? null : new Date(record.finishedAt),
      updatedAt: new Date(record.updatedAt),
      ...(record.versionId === null ? {} : { versionId: record.versionId }),
      versionStatus: this.mapJobStatusToVersionStatus(status),
      sourceUrl: state.request.sourceUrl,
      scraperOptions: {
        ...reportedScraperOptions,
        url: state.request.sourceUrl,
        library: state.request.library,
        version: state.request.version,
      },
      phase: state.phase,
      attempt: state.attempts.length,
      importProgress: state.importProgress,
      failure: state.failure,
      quality: state.quality,
      candidateExpiresAt: Math.min(
        state.candidateExpiresAt ?? record.createdAt + 7 * 86400_000,
        state.artifact?.expiresAt ?? Infinity,
      ),
      automatic: state.automatic,
      progressPages: state.progress?.pagesScraped ?? 0,
      progressMaxPages: state.progress?.totalPages ?? 0,
      progressPagesIndexed: state.progress?.pagesIndexed ?? null,
      errorMessage: record.status === "failed" ? (state.failure?.message ?? null) : null,
    };
  }

  private createJob(
    id: string,
    library: string,
    version: string,
    versionId: number,
    scraperOptions: ScraperOptions,
  ): InternalPipelineJob {
    let resolveCompletion: () => void = () => {};
    let rejectCompletion: (reason?: unknown) => void = () => {};
    const completionPromise = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    completionPromise.catch(() => {});
    return {
      id,
      library,
      version,
      versionId,
      status: PipelineJobStatus.QUEUED,
      progress: null,
      error: null,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
      abortController: new AbortController(),
      completionPromise,
      resolveCompletion,
      rejectCompletion,
      progressPages: 0,
      progressPagesIndexed: 0,
      progressMaxPages: 0,
      errorMessage: null,
      updatedAt: new Date(),
      sourceUrl: scraperOptions.url,
      scraperOptions,
    };
  }

  private normalizeScraperOptions(options: ScraperOptions): ScraperOptions {
    const normalizedOptions: ScraperOptions = {
      ...options,
      scrapeMode: options.scrapeMode ?? ScrapeMode.Auto,
      preserveHashes: options.preserveHashes ?? this.appConfig.scraper.preserveHashes,
    };

    if (
      normalizedOptions.preserveHashes &&
      normalizedOptions.scrapeMode === ScrapeMode.Fetch
    ) {
      logger.warn(
        `⚠️  Upgrading scrape mode to '${ScrapeMode.Playwright}' for ${options.url} because preserved hash routes are incompatible with '${ScrapeMode.Fetch}'.`,
      );
      normalizedOptions.scrapeMode = ScrapeMode.Playwright;
    }

    normalizedOptions.maxConcurrency = 1;
    return normalizedOptions;
  }

  private async collectionState(
    jobId: string,
    library: string,
    version: string,
    options: ScraperOptions,
  ): Promise<CollectionState | undefined> {
    let url: URL;
    try {
      url = new URL(options.url);
    } catch {
      return undefined;
    }
    const isHttp = ["http:", "https:"].includes(url.protocol);
    const hasCredentials =
      Boolean(url.username || url.password) ||
      [...url.searchParams.keys()].some((key) =>
        /^(access_token|token|api_key|apikey|password|secret|authorization)$/i.test(key),
      );
    let remoteEligible =
      isHttp &&
      Boolean(this.githubClient) &&
      !hasCredentials &&
      options.clean !== false &&
      Object.keys(options.headers ?? {}).length === 0;
    if (
      ["github.com", "www.github.com"].includes(url.hostname) &&
      Object.keys(await resolveGitHubAuth()).length
    )
      remoteEligible = false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      (!hostname.includes(".") && !hostname.includes(":")) ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(hostname)
    )
      remoteEligible = false;
    // Do not add a DNS preflight: a failed local resolver is a reason to use runner DNS.
    if (net.isIP(hostname)) {
      try {
        await new ScraperAccessPolicy({
          ...this.appConfig.scraper.security,
          publicOnly: true,
        }).assertNetworkUrlAllowed(options.url);
      } catch (error) {
        if (classifySourceFailure(error).code === "POLICY") remoteEligible = false;
      }
    }
    // Every source uses staging; remote eligibility still excludes local/private inputs.
    const request: CollectionRequest = {
      schemaVersion: 1,
      jobId,
      attemptId: uuidv4(),
      library,
      version,
      sourceUrl: options.url,
      options: publicCollectionOptions(options, this.appConfig),
      networkPolicy: {
        ...this.appConfig.scraper.security.network,
        allowPrivateNetworks: false,
        allowInvalidTls: false,
      },
    };
    // Local-only checkpoints retain the actual source for restart. The portable
    // public protocol is validated only for requests eligible for dispatch.
    if (remoteEligible) parseCollectionRequest(JSON.stringify(request));
    const {
      url: _url,
      library: _library,
      version: _version,
      initialQueue: _queue,
      isRefresh: _refresh,
      ...persistedOptions
    } = options;
    return {
      request,
      github: remoteEligible ? { ...this.appConfig.githubCollection } : undefined,
      localOnly: !remoteEligible,
      scraperOptions: remoteEligible
        ? request.options
        : { ...persistedOptions, ...request.options },
      refresh: options.isRefresh === true,
      append: options.clean === false,
      phase: "local_collecting",
      attempts: [],
    };
  }

  /**
   * Starts the pipeline manager's worker processing.
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn("⚠️  PipelineManager is already running.");
      return;
    }
    if (this.appConfig.app.readOnly) {
      this.isRunning = true;
      return;
    }
    if (
      !this.store.collections.claimWorker(
        this.workerId,
        interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs),
      )
    )
      throw new PipelineStateError(
        "Another collection worker owns this store. Connect other entrypoints using --server-url.",
      );
    this.isRunning = true;
    this.store.setQueryObserver(() => {
      this.scheduleRefreshes();
    });
    logger.debug(
      `PipelineManager started with concurrency ${this.concurrency}, interrupted jobs: ${this.interruptedJobs}.`,
    );

    // Other processes on the store can tell this manager's jobs from interrupted ones
    this.heartbeatTimer = setInterval(() => {
      if (this.heartbeatTask) return;
      this.heartbeatTask = this.markJobsAlive()
        .catch(() =>
          logger.warn("⚠️  Collection heartbeat will retry on the next interval."),
        )
        .finally(() => {
          this.heartbeatTask = undefined;
        });
    }, this.appConfig.scraper.jobHeartbeatMs).unref();

    if (this.interruptedJobs !== "leave") {
      await this.cleanupCollections();
      await this.recoverCollections();
      const recentlyWritten = await this.handleInterruptedJobs();
      if (recentlyWritten.length > 0) this.checkAgainLater(recentlyWritten);
    }

    this._processQueue().catch((error) => {
      logger.error(`❌ Error in processQueue during start: ${error}`);
    }); // Start processing any existing jobs
    if (this.interruptedJobs !== "leave") this.scheduleRefreshes();
  }

  private scheduleRefreshes(): void {
    if (
      this.schedulerTask ||
      !this.isRunning ||
      this.interruptedJobs === "leave" ||
      this.appConfig.app.readOnly
    )
      return;
    this.schedulerTask = (async () => {
      if (this.unfinishedJobs().length) return;
      const target = this.store.refresh.due()[0];
      if (!target) return;
      try {
        this.store.assertUpdateResources();
        await this.enqueueRefreshJob(target.library, target.version, undefined, true);
      } catch (error) {
        const failure =
          error instanceof CollectionError
            ? error.failure
            : {
                code: "INDEX" as const,
                stage: "import" as const,
                retryable: true,
                message: "Automatic refresh could not be enqueued.",
              };
        this.store.refresh.failed(target.versionId, failure);
        logger.warn(
          `⚠️ Automatic refresh admission failed for version ${target.versionId}: ${failure.code}`,
        );
      }
    })().finally(() => {
      this.schedulerTask = undefined;
    });
  }

  /** @param ref Exact version. @param mode Explicit source policy. @param resume Clear a persisted pause. @returns Saved freshness policy. */
  async configureRefresh(
    ref: VersionRef,
    mode: RefreshStatus["mode"],
    resume = false,
  ): Promise<RefreshStatus> {
    const target = await this.store.requireVersion(ref);
    if (!["manual", "fixed", "tracking"].includes(mode))
      throw new PipelineStateError("Invalid refresh mode.");
    this.store.refresh.configure(target.versionId, mode, resume);
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
    this.scheduleRefreshes();
    return this.store.refresh.get(target.versionId);
  }

  /** @param jobId Candidate to approve. @param fingerprint Exact assessment shown to the operator. @returns The requeued job ID. */
  async approveCollection(jobId: string, fingerprint: string): Promise<string> {
    const record = this.store.collections.get(jobId);
    if (!record) throw new PipelineStateError("Candidate does not exist.");
    return this.withVersionLock(
      record.state.request.library,
      record.state.request.version,
      async () => {
        this.store.assertUpdateResources();
        this.store.collections.approve(jobId, fingerprint);
        this.jobMap.delete(jobId);
        await this.recoverCollections();
        await this._processQueue();
        return jobId;
      },
    );
  }

  /** The jobs that have not ended and may still write to their version. */
  private unfinishedJobs(): InternalPipelineJob[] {
    return Array.from(this.jobMap.values()).filter(
      (job) => !FINISHED_JOB_STATUSES.has(job.status),
    );
  }

  /**
   * Marks the versions of this manager's unfinished jobs alive, so a server
   * starting on the same store leaves them alone. Logs a failed write.
   */
  private async markJobsAlive(): Promise<void> {
    if (
      !this.store.collections.claimWorker(
        this.workerId,
        interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs),
      )
    ) {
      for (const job of this.unfinishedJobs())
        job.abortController.abort(new CollectionLeaseError());
      return;
    }
    for (const job of this.unfinishedJobs()) {
      if (
        job.collectionLease &&
        !this.store.collections.renew(
          job.collectionLease,
          interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs),
        )
      )
        job.abortController.abort(new CollectionLeaseError());
    }
    if (this.interruptedJobs !== "leave" && this.isRunning) {
      await this.recoverCollections();
      await this.cleanupCollections();
      await this._processQueue();
      this.scheduleRefreshes();
    }
    const versionIds = this.unfinishedJobs()
      .filter((job) => !job.managed)
      .map((job) => job.versionId);
    if (versionIds.length === 0) return;
    try {
      await this.store.markVersionsAlive(versionIds);
    } catch (error) {
      logger.warn(`⚠️  Failed to mark running jobs alive: ${error}`);
    }
  }

  private async recoverCollections(): Promise<void> {
    for (const record of this.store.collections.list(true)) {
      if (!this.isRunning) return;
      if (record.status === "cancelled" && record.state.remoteCancellationPending)
        void this.cancelCollectionRuns(record);
      if (
        record.versionId === null ||
        !["queued", "running"].includes(record.status) ||
        this.jobMap.has(record.id) ||
        (record.owner !== null && (record.leaseUntil ?? 0) > Date.now())
      )
        continue;
      if (record.state.phase === "local_collecting" && this.interruptedJobs === "fail") {
        if (
          Date.now() - record.updatedAt <
          interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs)
        )
          continue;
        const lease = this.store.collections.acquire(
          record.id,
          this.workerId,
          interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs),
        );
        if (lease) {
          this.store.collections.fail(lease, {
            code: "UNKNOWN",
            stage: "source",
            retryable: false,
            message:
              "Job interrupted. Refresh to retry collection; the published version is unchanged.",
          });
          const failed = this.store.collections.get(record.id);
          if (failed && this.store.jobProgress.get(record.id))
            this.store.jobProgress.observe(this.toPublicCollection(failed));
        }
        continue;
      }
      const { request, scraperOptions } = record.state;
      const options: ScraperOptions = {
        ...scraperOptions,
        url: request.sourceUrl,
        library: request.library,
        version: request.version,
      };
      if (record.state.refresh && record.state.phase === "local_collecting") {
        const pages = await this.store.getPagesByVersionId(record.versionId);
        options.isRefresh = true;
        options.initialQueue = pages.map((page) => ({
          url: page.content_url ?? page.url,
          depth: page.depth ?? 0,
          pageId: page.id,
          etag: page.etag,
          identityUrl: page.content_url ? page.url : undefined,
        }));
      }
      if (!this.isRunning) return;
      const job = this.createJob(
        record.id,
        request.library,
        request.version,
        record.versionId,
        options,
      );
      job.managed = true;
      job.createdAt = new Date(record.createdAt);
      this.jobMap.set(job.id, job);
      this.reportActivity(job, { action: "Resuming saved execution", newSegment: true });
      this.jobQueue.push(job.id);
      logger.info(`🔄 Resuming collection ${job.id} at ${record.state.phase}.`);
    }
  }

  private cancelCollectionRuns(record: CollectionJobRecord): Promise<void> {
    const pending = this.cancellingRuns.get(record.id);
    if (pending) return pending;
    const client = this.githubClient;
    if (!client) return Promise.resolve();
    const origin = record.state.github;
    if (
      origin &&
      (origin.repository !== this.appConfig.githubCollection.repository ||
        origin.ref !== this.appConfig.githubCollection.ref)
    )
      return Promise.resolve();
    const observeCancellation = (action: string, waiting: boolean) => {
      const current = this.store.collections.get(record.id);
      if (current && this.store.jobProgress.get(record.id))
        this.store.jobProgress.observe(this.toPublicCollection(current), {
          action,
          actor: "server",
          waiting,
        });
      this.eventBus.emit(EventType.JOB_LIST_CHANGE, undefined);
    };
    const operation = (async () => {
      try {
        const signal = AbortSignal.timeout(5_000);
        observeCancellation("Requesting GitHub cancellation", true);
        for (const attempt of record.state.attempts) {
          if (attempt.conclusion) continue;
          const runId =
            attempt.runId ??
            (attempt.dispatchPending
              ? (await client.findDispatchedRun(attempt.request, signal))?.runId
              : undefined);
          if (runId !== undefined) await client.cancelRun(runId, signal);
          else if (attempt.dispatchPending) {
            observeCancellation("GitHub cancellation awaiting confirmation", true);
            return;
          }
        }
        this.store.collections.confirmRemoteCancellation(record.id);
        observeCancellation("GitHub cancellation request confirmed", false);
      } catch {
        observeCancellation("GitHub cancellation awaiting confirmation", true);
        logger.warn(
          `⚠️  Remote cancellation for collection ${record.id} is pending; its publication is already fenced.`,
        );
      }
    })().finally(() => {
      this.cancellingRuns.delete(record.id);
    });
    this.cancellingRuns.set(record.id, operation);
    return operation;
  }

  private async cleanupCollections(): Promise<void> {
    if (Date.now() - this.lastCollectionCleanup < 60_000) return;
    this.lastCollectionCleanup = Date.now();
    this.store.jobProgress.cleanup();
    this.store.collections.cleanStaging();
    const jobs = this.store.collections.list(true);
    for (const record of jobs) {
      const saved = this.store.jobProgress.get(record.id);
      if (
        saved &&
        FINISHED_JOB_STATUSES.has(record.status as PipelineJobStatus) &&
        saved.status !== record.status
      )
        this.store.jobProgress.observe(this.toPublicCollection(record));
    }
    const versionIds = new Set(
      jobs.flatMap((job) => (job.versionId === null ? [] : [job.versionId])),
    );
    const latest = new Set(
      [...versionIds].map((id) => this.store.collections.listByVersion(id)[0]?.id),
    );
    const retained = new Set(
      jobs.flatMap((job) =>
        latest.has(job.id) &&
        job.status === "failed" &&
        job.state.artifact?.localPath &&
        Math.min(
          job.state.artifact.expiresAt,
          job.state.candidateExpiresAt ?? job.createdAt + 7 * 86400_000,
        ) > Date.now()
          ? [path.resolve(job.state.artifact.localPath)]
          : [],
      ),
    );
    const active = new Set(
      jobs
        .filter((job) => ["queued", "running"].includes(job.status))
        .map((job) => job.id),
    );
    let files: string[];
    try {
      files = await readdir(this.artifactDirectory);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return;
      throw error;
    }
    for (const name of files) {
      const match = /^([0-9a-f-]{36})\.zip(?:\.[0-9a-f-]{36}\.part)?$/i.exec(name);
      if (!match || active.has(match[1])) continue;
      const file = path.join(this.artifactDirectory, name);
      if (retained.has(path.resolve(file))) continue;
      const info = await stat(file).catch(() => null);
      if (info?.isFile() && Date.now() - info.mtimeMs > 60_000)
        await rm(file, { force: true });
    }
  }

  /**
   * Recovers or fails the RUNNING and QUEUED versions that nothing has written
   * within the bound, and returns those written more recently: they may belong
   * to a job another live process runs, which marks its version alive on every
   * heartbeat. The versions of this manager's own unfinished jobs are skipped.
   *
   * @param only Limits the check to these versions.
   * @returns The versions written within the bound; none when the check fails,
   *   which it logs.
   */
  private async handleInterruptedJobs(
    only?: ReadonlySet<number>,
  ): Promise<DbVersionWithLibrary[]> {
    try {
      const ownVersionIds = new Set(this.unfinishedJobs().map((job) => job.versionId));
      for (const record of this.store.collections.list(true))
        if (record.versionId !== null && ["queued", "running"].includes(record.status))
          ownVersionIds.add(record.versionId);
      const versions = (
        await this.store.getVersionsByStatus([
          VersionStatus.RUNNING,
          VersionStatus.QUEUED,
        ])
      ).filter(
        (version) =>
          !ownVersionIds.has(version.id) && (only === undefined || only.has(version.id)),
      );
      const now = Date.now();
      const bound = interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs);
      const interrupted: DbVersionWithLibrary[] = [];
      const recentlyWritten: DbVersionWithLibrary[] = [];
      for (const version of versions) {
        (msSinceWritten(version, now) >= bound ? interrupted : recentlyWritten).push(
          version,
        );
      }

      // An interrupted read is older than a second, so a claim changes updated_at
      // and another process acting on the same read finds nothing to claim
      const claimed: DbVersionWithLibrary[] = [];
      for (const version of interrupted) {
        if (await this.store.claimInterruptedVersion(version.id, version.updated_at)) {
          claimed.push(version);
        } else {
          logger.debug(`Leaving ${labelOf(version)}: another process took it over`);
        }
      }

      if (this.interruptedJobs === "recover") {
        await this.recoverPendingJobs(claimed);
      } else {
        await this.markInterruptedJobsAsFailed(claimed);
      }
      return recentlyWritten;
    } catch (error) {
      logger.error(`❌ Failed to handle interrupted jobs: ${error}`);
      return [];
    }
  }

  /**
   * Checks versions written shortly before start once more, when they could
   * have gone unwritten for the whole bound: a crashed process's versions are
   * handled then, and a live process's are left to it for good.
   */
  private checkAgainLater(versions: DbVersionWithLibrary[]): void {
    const bound = interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs);
    logger.debug(
      `Checking ${versions.length} recently written job(s) again in ${bound} ms`,
    );
    const ids = new Set(versions.map((version) => version.id));
    this.recheckTimer = setTimeout(async () => {
      for (const version of await this.handleInterruptedJobs(ids)) {
        logger.debug(`Leaving ${labelOf(version)} to the process that runs it`);
      }
    }, bound).unref();
  }

  /**
   * Recovers interrupted jobs. Uses enqueueRefreshJob() to properly continue
   * them, leveraging existing pages and ETags when available.
   */
  private async recoverPendingJobs(versions: DbVersionWithLibrary[]): Promise<void> {
    if (versions.length === 0) return;

    logger.info(`📥 Recovering ${versions.length} pending job(s) from database`);

    for (const version of versions) {
      const versionLabel = labelOf(version);
      try {
        // Use enqueueRefreshJob for recovery - it handles:
        // - Completed versions: incremental refresh with ETags
        // - Incomplete versions: falls back to enqueueJobWithStoredOptions()
        await this.enqueueRefreshJob(version.library_name, version.name);
        logger.info(`🔄 Recovering job: ${versionLabel}`);
      } catch (error) {
        // If recovery fails (e.g., no stored options), mark as failed
        const errorMessage = `Recovery failed: ${error instanceof Error ? error.message : String(error)}`;
        await this.store.updateVersionStatus(
          version.id,
          VersionStatus.FAILED,
          errorMessage,
        );
        logger.warn(`⚠️  Failed to recover job ${versionLabel}: ${error}`);
      }
    }
  }

  /** Marks interrupted jobs FAILED, so users can retry them via the UI. */
  private async markInterruptedJobsAsFailed(
    versions: DbVersionWithLibrary[],
  ): Promise<void> {
    for (const version of versions) {
      await this.store.updateVersionStatus(
        version.id,
        VersionStatus.FAILED,
        "Job interrupted",
      );
      logger.info(`❌ Marked interrupted job as failed: ${labelOf(version)}`);
    }
  }

  /**
   * Stops the pipeline manager and attempts to gracefully shut down workers.
   * Currently, it just stops processing new jobs. Cancellation of active jobs
   * needs explicit `cancelJob` calls.
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      logger.warn("⚠️  PipelineManager is not running.");
      return;
    }
    this.isRunning = false;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.recheckTimer);
    await this.heartbeatTask;
    await this.schedulerTask;
    this.store.setQueryObserver(undefined);
    await Promise.allSettled(this.cancellingRuns.values());
    const managed = this.unfinishedJobs().filter((job) => job.managed);
    for (const job of managed) {
      if (job.collectionLease) this.store.collections.release(job.collectionLease);
      job.abortController.abort(
        new PipelineStateError(
          "Collection executor stopped; the task remains recoverable.",
        ),
      );
      if (!this.activeWorkers.has(job.id))
        job.rejectCompletion(job.abortController.signal.reason);
    }
    await Promise.allSettled(managed.map((job) => job.completionPromise));
    for (const job of managed) this.jobMap.delete(job.id);
    this.store.collections.releaseWorker(this.workerId);
    if (this.appConfig.app.storePath === ":memory:")
      await rm(this.artifactDirectory, { recursive: true, force: true });
    logger.debug("PipelineManager stopping. No new jobs will be started.");

    // Note: Strategy cleanup now happens per-scrape in ScraperService.scrape()
    // No cleanup call needed here since strategies are not cached.

    // Note: Does not automatically cancel active jobs.
  }

  /**
   * Cancels a library version's unfinished jobs and waits until each has ended,
   * including one already being cancelled: it can still be storing its last
   * page, which would create the version again after a removal.
   *
   * The library name and the version are matched the way the store buckets
   * them: comparing names exactly let `Docs` and `docs` run as two jobs against
   * one bucket, where the second one's clean-before-scrape deleted pages the
   * first had already written.
   */
  private async stopJobsFor(library: string, normalizedVersion: string): Promise<void> {
    const jobs = this.unfinishedJobs().filter(
      (job) =>
        libraryNamesMatch(job.library, library) &&
        normalizeVersionLabel(job.version) === normalizedVersion,
    );
    for (const job of jobs) {
      logger.info(
        `🚫 Stopping job ${job.id} for ${formatVersionLabel(job.library, normalizedVersion)}`,
      );
      await this.cancelJob(job.id);
      // How the job ended does not matter, only that it no longer writes
      await this.waitForJobCompletion(job.id).catch(() => {});
    }
  }

  /**
   * Runs `work` once any earlier enqueue or removal of the same library version
   * has finished, so the two never interleave.
   */
  private async withVersionLock<T>(
    library: string,
    normalizedVersion: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `${normalizeLibraryName(library)}\u0000${normalizedVersion}`;
    const previous = this.versionLocks.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.versionLocks.set(key, settled);
    try {
      return await result;
    } finally {
      if (this.versionLocks.get(key) === settled) {
        this.versionLocks.delete(key);
      }
    }
  }

  /**
   * Removes a library version once its jobs have stopped (see
   * {@link stopJobsFor}), and the library with its last version. A job enqueued
   * for the same version meanwhile is registered only after the removal is done.
   */
  async removeVersion(
    library: string,
    version: string | undefined | null,
  ): Promise<void> {
    const normalizedVersion = normalizeVersionLabel(version);
    await this.withVersionLock(library, normalizedVersion, async () => {
      await this.stopJobsFor(library, normalizedVersion);
      await this.store.removeVersion(library, version);
    });
  }

  /**
   * Enqueues a new document processing job.
   *
   * The target library and version are claimed first: by default an existing
   * version is rejected rather than cleared (`onExisting: "reject-version"`).
   * Only a claim that succeeds goes on to stop the version's other jobs (see
   * {@link stopJobsFor}), so none of them writes into it after the new job starts.
   *
   * @throws {LibraryAlreadyExistsError | VersionAlreadyExistsError} When the policy rejects the target.
   * @throws {InvalidLibraryNameError} When a new library's name fails validation.
   */
  async enqueueScrapeJob(
    library: string,
    version: string | undefined | null,
    options: ScraperOptions,
    enqueue: EnqueueScrapeOptions = {},
  ): Promise<string> {
    const normalizedVersion = normalizeVersionLabel(version);
    // A removal of this version cannot run between the claim and the job it
    // registers, so it either sees the job and cancels it, or runs first.
    return this.withVersionLock(library, normalizedVersion, () =>
      this.registerScrapeJob(library, normalizedVersion, options, enqueue),
    );
  }

  /**
   * Claims the library version and registers a job for it. Callers hold the
   * version's lock (see {@link withVersionLock}).
   */
  private async registerScrapeJob(
    library: string,
    normalizedVersion: string,
    options: ScraperOptions,
    enqueue: EnqueueScrapeOptions,
    retryFrom?: CollectionJobRecord,
    automatic = false,
  ): Promise<string> {
    // Claim the target before touching any job, so a rejected request cannot
    // cancel the job it conflicts with. Appending clears nothing, so it is not an
    // overwrite and may write into an existing version.
    const requested = enqueue.onExisting ?? "reject-version";
    const policy =
      options.clean === false && requested === "reject-version" ? "replace" : requested;
    const jobId = uuidv4();
    const normalizedOptions = this.normalizeScraperOptions(options);
    const collection = await this.collectionState(
      jobId,
      library,
      normalizedVersion,
      normalizedOptions,
    );
    if (collection) collection.automatic = automatic;
    const previousAttempt = retryFrom?.state.attempts.at(-1);
    const resumeDelivery =
      retryFrom?.state.phase === "downloading" &&
      !retryFrom.state.manifest &&
      previousAttempt?.runId !== undefined &&
      previousAttempt.conclusion === "success" &&
      (!retryFrom.state.artifact ||
        previousAttempt.runId === retryFrom.state.artifact.runId);
    if (
      collection &&
      retryFrom &&
      ((retryFrom.state.artifact && retryFrom.state.manifest?.result === "complete") ||
        resumeDelivery) &&
      retryFrom.state.failure?.code !== "ARTIFACT_EXPIRED" &&
      retryFrom.state.failure?.code !== "EMPTY_COLLECTION" &&
      collectionFingerprint(collection.request) ===
        collectionFingerprint(
          retryFrom.state.artifact?.request ?? retryFrom.state.request,
        ) &&
      JSON.stringify(collection.github) === JSON.stringify(retryFrom.state.github)
    ) {
      collection.phase =
        retryFrom.state.manifest?.result === "complete" ? "importing" : "downloading";
      collection.artifact = retryFrom.state.artifact;
      collection.manifest = retryFrom.state.manifest;
      collection.attempts = retryFrom.state.attempts;
      collection.staged = false;
    }
    // Reserve the version as queued inside the claim transaction, so a rename
    // racing the enqueue sees an active status and refuses. If the enqueue
    // fails before the job is registered, the catch below puts the previous
    // status back.
    const claimed = await this.store.claimVersion(library, normalizedVersion, policy, {
      markQueued: true,
      collection,
    });
    if (claimed.activeJobId) return claimed.activeJobId;

    let registered = false;
    try {
      await this.stopJobsFor(library, normalizedVersion);
      const label = formatVersionLabel(claimed.library, normalizedVersion);

      const job = this.createJob(
        jobId,
        claimed.library,
        normalizedVersion,
        claimed.versionId,
        collection
          ? { ...normalizedOptions, ...collection.request.options }
          : normalizedOptions,
      );
      job.managed = collection !== undefined;

      this.jobMap.set(jobId, job);
      if (retryFrom)
        this.reportActivity(job, {
          action: "Retry queued",
          relatedJobId: retryFrom.id,
          waiting: true,
        });
      this.jobQueue.push(jobId);
      registered = true;
      logger.info(`📝 Job enqueued: ${jobId} for ${label}`);

      // Update database status to QUEUED
      await this.updateJobStatus(job, PipelineJobStatus.QUEUED);

      // Trigger processing if manager is running
      if (this.isRunning) {
        this._processQueue().catch((error) => {
          logger.error(`❌ Error in processQueue during enqueue: ${error}`);
        });
      }

      return jobId;
    } catch (error) {
      // The claim reserved the version as queued; without a registered job
      // behind it the reservation must not stick, or the library stays busy
      // forever. A registered job owns the status from here on. The status is put
      // back only while it is still queued: a job that stopJobsFor cancelled has
      // already written its own final status, which must stay. A restore that
      // itself fails is logged, never swallowed: the version then stays queued
      // until interrupted-job recovery at startup, and the log line is the only
      // sign of why.
      if (!registered && claimed.previousStatus) {
        await this.store
          .restoreVersionStatusIfQueued(claimed.versionId, claimed.previousStatus)
          .catch((restoreError) => {
            logger.error(
              `❌ Failed to restore the version status for ${formatVersionLabel(claimed.library, normalizedVersion)} (version ${claimed.versionId}) after the enqueue failed: ${restoreError}`,
            );
          });
      }
      throw error;
    }
  }

  /**
   * Enqueues a refresh job for an existing library version by re-scraping all pages
   * and using ETag comparison to skip unchanged content.
   *
   * If the version was never completed (interrupted or failed scrape), performs a
   * full re-scrape from scratch instead of a refresh to ensure completeness.
   */
  async enqueueRefreshJob(
    library: string,
    version: string | undefined | null,
    options?: Pick<ScraperOptions, "preserveHashes">,
    automatic = false,
  ): Promise<string> {
    const normalizedVersion = normalizeVersionLabel(version);

    // Held from the first read until the job is registered, so a removal of
    // this version runs before the refresh reads it or after its job exists
    return this.withVersionLock(library, normalizedVersion, async () => {
      try {
        // Look the version up without creating it: refreshing an unknown library
        // or version fails with a not-found error and leaves nothing behind. From
        // here on, the library is named as it is stored.
        const { versionId, library: displayName } = await this.store.requireVersion({
          library,
          version: normalizedVersion,
        });
        const label = formatVersionLabel(displayName, normalizedVersion);
        const active = this.store.collections
          .listByVersion(versionId)
          .find((job) => ["queued", "running"].includes(job.status));
        if (active) {
          if (
            options?.preserveHashes !== undefined &&
            options.preserveHashes !== active.state.scraperOptions.preserveHashes
          )
            throw new PipelineStateError(
              "A refresh with different options is already active.",
            );
          return active.id;
        }
        if (automatic && this.store.refresh.get(versionId).pausedReason)
          throw new PipelineStateError(
            "Automatic refresh is paused; resume it explicitly.",
          );

        // Check the version's status to detect incomplete scrapes
        const versionInfo = await this.store.getVersionById(versionId);
        if (!versionInfo) {
          throw new Error(`Version ID ${versionId} not found`);
        }

        // If the version is not completed, it means the previous scrape was interrupted
        // or failed. In this case, perform a full re-scrape instead of a refresh.
        if (versionInfo && versionInfo.status !== VersionStatus.COMPLETED) {
          logger.info(
            `⚠️  Version ${label} has status "${versionInfo.status}". Performing full re-scrape instead of refresh.`,
          );
          return this.reindexWithStoredOptions(
            displayName,
            normalizedVersion,
            options,
            automatic,
          );
        }

        // Get all pages for this version with their ETags and depths
        const pages = await this.store.getPagesByVersionId(versionId);

        // Debug: Log first page to see what data we're getting
        if (pages.length > 0) {
          logger.debug(
            `Sample page data: url=${pages[0].url}, etag=${pages[0].etag}, depth=${pages[0].depth}`,
          );
        }

        if (pages.length === 0) {
          throw new Error(
            `No pages found for ${label}. Use scrape_docs to index it first.`,
          );
        }

        logger.info(`🔄 Preparing refresh job for ${label} with ${pages.length} page(s)`);

        // Build initialQueue from pages with original depth values.
        //
        // Requests go to where the content actually came from, which differs from
        // the page's URL when a representation lives elsewhere — a published
        // Markdown file recorded under the page it represents. Asking for the URL
        // instead would retrieve a different representation, and would send the
        // stored validator to a resource that never issued it. `content_url` is
        // NULL for pages retrieved from their own address, including every row
        // written before representations were resolved to a shared identity.
        const initialQueue = pages.map((page) => ({
          url: page.content_url ?? page.url,
          depth: page.depth ?? 0, // Use original depth, fallback to 0 for old data
          pageId: page.id,
          etag: page.etag,
          // Carried so a withdrawn representation does not read as a withdrawn
          // page: the scraper asks this address before deleting anything.
          identityUrl: page.content_url ? page.url : undefined,
        }));
        // Get stored scraper options to retrieve the source URL and other options
        const storedOptions = await this.store.getScraperOptions(versionId);

        // Build scraper options with initialQueue and isRefresh flag
        const scraperOptions = {
          url: storedOptions?.sourceUrl || pages[0].url, // Required but not used when initialQueue is set
          library: displayName,
          version: normalizedVersion,
          ...(storedOptions?.options || {}), // Include stored options if available (spread first)
          ...(options?.preserveHashes !== undefined
            ? { preserveHashes: options.preserveHashes }
            : {}),
          // Override with refresh-specific options (these must come after the spread)
          initialQueue, // Pre-populated queue with existing pages
          isRefresh: true, // Mark this as a refresh operation
        };

        // Enqueue as a standard scrape job with the initialQueue
        logger.info(`📝 Enqueueing refresh job for ${label}`);
        // A refresh acts on an existing version by definition, so it replaces
        // rather than being rejected; isRefresh keeps the worker from clearing it.
        return this.registerScrapeJob(
          displayName,
          normalizedVersion,
          scraperOptions,
          {
            onExisting: "replace",
          },
          undefined,
          automatic,
        );
      } catch (error) {
        logger.error(`❌ Failed to enqueue refresh job: ${error}`);
        throw error;
      }
    });
  }

  /**
   * Enqueues a job using stored scraper options from a previous indexing run.
   * If no stored options are found, throws an error.
   */
  async enqueueJobWithStoredOptions(
    library: string,
    version: string | undefined | null,
    options?: Pick<ScraperOptions, "preserveHashes">,
  ): Promise<string> {
    const normalizedVersion = normalizeVersionLabel(version);
    return this.withVersionLock(library, normalizedVersion, () =>
      this.reindexWithStoredOptions(library, normalizedVersion, options),
    );
  }

  /**
   * Re-indexes a version with its stored options. Callers hold the version's
   * lock (see {@link withVersionLock}).
   */
  private async reindexWithStoredOptions(
    library: string,
    normalizedVersion: string,
    options?: Pick<ScraperOptions, "preserveHashes">,
    automatic = false,
  ): Promise<string> {
    try {
      // Get the version ID to retrieve stored options, without creating it
      const { versionId, library: displayName } = await this.store.requireVersion({
        library,
        version: normalizedVersion,
      });
      const label = formatVersionLabel(displayName, normalizedVersion);
      const latest = this.store.collections.listByVersion(versionId)[0];
      const retryFrom = latest?.status === "failed" ? latest : undefined;
      if (
        retryFrom &&
        options?.preserveHashes === undefined &&
        this.store.collections.retryImport(retryFrom.id, automatic)
      ) {
        this.jobMap.delete(retryFrom.id);
        await this.recoverCollections();
        await this._processQueue();
        return retryFrom.id;
      }
      const stored = retryFrom
        ? {
            sourceUrl: retryFrom.state.request.sourceUrl,
            options: retryFrom.state.scraperOptions,
          }
        : await this.store.getScraperOptions(versionId);

      if (!stored) {
        throw new Error(`No stored scraper options found for ${label}`);
      }

      const storedOptions = stored.options;

      // Reconstruct complete scraper options
      const completeOptions: ScraperOptions = {
        url: stored.sourceUrl,
        library: displayName,
        version: normalizedVersion,
        ...storedOptions,
        ...(options?.preserveHashes !== undefined
          ? { preserveHashes: options.preserveHashes }
          : {}),
      };

      logger.info(`🔄 Re-indexing ${label} with stored options from ${stored.sourceUrl}`);

      // Re-indexes an existing version (refresh fall-back, recovery), so it replaces
      return this.registerScrapeJob(
        displayName,
        normalizedVersion,
        completeOptions,
        {
          onExisting: "replace",
        },
        retryFrom,
        automatic,
      );
    } catch (error) {
      logger.error(`❌ Failed to enqueue job with stored options: ${error}`);
      throw error;
    }
  }

  /**
   * Retrieves the current state of a specific job.
   */
  async getJob(jobId: string): Promise<PipelineJob | undefined> {
    const internalJob = this.jobMap.get(jobId);
    if (internalJob) return this.toPublicJob(internalJob);
    const record = this.store.collections.get(jobId);
    if (record) return record.hidden ? undefined : this.toPublicCollection(record);
    return this.store.jobProgress.get(jobId);
  }

  /** Reads a page of significant transitions. @param jobId Task identity. @param after Last sequence read. @returns Ordered timeline. */
  async getJobHistory(jobId: string, after = 0) {
    return this.store.jobProgress.events(jobId, after);
  }

  private reportActivity(job: InternalPipelineJob, update: JobActivityUpdate = {}): void {
    if (job.collectionLease) this.store.collections.assertLease(job.collectionLease);
    const snapshot = this.toPublicJob(job);
    this.store.jobProgress.observe(snapshot, update);
    this.eventBus.emit(EventType.JOB_STATUS_CHANGE, this.toPublicJob(job));
  }

  /**
   * Retrieves the current state of all jobs (or a subset based on status).
   */
  async getJobs(status?: PipelineJobStatus): Promise<PipelineJob[]> {
    const allJobs = [
      ...Array.from(this.jobMap.values())
        .filter((job) => !job.managed)
        .map((job) => this.toPublicJob(job)),
      ...this.store.collections.list().map((record) => this.toPublicCollection(record)),
    ];
    const known = new Set(allJobs.map((job) => job.id));
    allJobs.push(
      ...this.store.jobProgress
        .list()
        .filter(
          (job) => !known.has(job.id) && !this.store.collections.get(job.id)?.hidden,
        ),
    );
    const filteredJobs = status
      ? allJobs.filter((job) => job.status === status)
      : allJobs;
    return filteredJobs.filter(
      (job) =>
        !FINISHED_JOB_STATUSES.has(job.status) ||
        !job.finishedAt ||
        job.finishedAt.getTime() >= Date.now() - 30 * 86400_000,
    );
  }

  /**
   * Returns a promise that resolves when the specified job completes, fails, or is cancelled.
   * For cancelled jobs, this resolves successfully rather than rejecting.
   */
  async waitForJobCompletion(jobId: string): Promise<void> {
    if (this.store.collections.get(jobId)) {
      while (true) {
        const record = this.store.collections.get(jobId);
        if (!record) throw new PipelineStateError(`Job not found: ${jobId}`);
        if (record.status === "completed" || record.status === "cancelled") return;
        if (record.status === "failed")
          throw new CollectionError(
            record.state.failure ?? {
              code: "UNKNOWN",
              stage: "source",
              retryable: false,
              message: "Collection failed. Refresh to retry.",
            },
          );
        if (!this.isRunning)
          throw new PipelineStateError(
            "Collection executor stopped; the task remains recoverable.",
          );
        await delay(100);
      }
    }
    const job = this.jobMap.get(jobId);
    if (!job) {
      throw new PipelineStateError(`Job not found: ${jobId}`);
    }

    try {
      await job.completionPromise;
    } catch (error) {
      // If the job was cancelled, treat it as successful completion
      if (
        error instanceof CancellationError ||
        job.status === PipelineJobStatus.CANCELLED
      ) {
        return; // Resolve successfully for cancelled jobs
      }
      // Re-throw other errors (failed jobs)
      throw error;
    }
  }

  /**
   * Attempts to cancel a queued or running job.
   */
  async cancelJob(jobId: string): Promise<void> {
    const job = this.jobMap.get(jobId);
    if (this.store.collections.get(jobId)) {
      const record = this.store.collections.cancel(jobId);
      if (record?.publishedAt !== null && record?.status === "completed") return;
      if (record?.state.automatic && record.versionId !== null)
        this.store.refresh.pause(record.versionId, "USER_CANCELLED");
      if (job) {
        job.abortController.abort();
        this.jobQueue = this.jobQueue.filter((id) => id !== jobId);
        if (!this.activeWorkers.has(jobId)) {
          await this.updateJobStatus(job, PipelineJobStatus.CANCELLED);
          job.rejectCompletion(new CancellationError("Collection cancelled"));
        } else {
          await this.updateJobStatus(job, PipelineJobStatus.CANCELLING);
        }
      }
      if (record?.state.remoteCancellationPending)
        await this.cancelCollectionRuns(record);
      return;
    }
    if (!job) {
      logger.warn(`❓ Attempted to cancel non-existent job: ${jobId}`);
      return;
    }

    switch (job.status) {
      case PipelineJobStatus.QUEUED:
        // Remove from queue and mark as cancelled
        this.jobQueue = this.jobQueue.filter((id) => id !== jobId);
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLED);
        job.finishedAt = new Date();
        logger.info(`🚫 Job cancelled (was queued): ${jobId}`);
        job.rejectCompletion(new PipelineStateError("Job cancelled before starting"));
        break;

      case PipelineJobStatus.RUNNING:
        // Signal cancellation via AbortController
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLING);
        job.abortController.abort();
        logger.info(`🚫 Signalling cancellation for running job: ${jobId}`);
        // The worker is responsible for transitioning to CANCELLED and rejecting
        break;

      case PipelineJobStatus.CANCELLING:
        logger.debug(`Job ${jobId} is already being cancelled`);
        break;

      case PipelineJobStatus.COMPLETED:
      case PipelineJobStatus.FAILED:
      case PipelineJobStatus.CANCELLED:
        logger.warn(
          `⚠️  Job ${jobId} cannot be cancelled in its current state: ${job.status}`,
        );
        break;

      default:
        logger.error(`❌ Unhandled job status for cancellation: ${job.status}`);
        break;
    }
  }

  /**
   * Removes all jobs that are in a final state (completed, cancelled, or failed).
   * Only removes jobs that are not currently in the queue or actively running.
   * @returns The number of jobs that were cleared.
   */
  async clearCompletedJobs(): Promise<number> {
    const clearedCount = (await this.getJobs()).filter((job) =>
      FINISHED_JOB_STATUSES.has(job.status),
    ).length;
    const jobsToRemove: string[] = [];

    // Find all jobs that can be cleared
    for (const [jobId, job] of this.jobMap.entries()) {
      if (FINISHED_JOB_STATUSES.has(job.status)) {
        jobsToRemove.push(jobId);
      }
    }
    this.store.collections.hideFinished();
    this.store.jobProgress.cleanup(true);

    // Remove the jobs from the map
    for (const jobId of jobsToRemove) {
      this.jobMap.delete(jobId);
    }

    if (clearedCount > 0) {
      logger.info(`🧹 Cleared ${clearedCount} completed job(s) from the queue`);
      // Emit event to notify clients that the job list has changed
      this.eventBus.emit(EventType.JOB_LIST_CHANGE, undefined);
    } else {
      logger.debug("No completed jobs to clear");
    }

    return clearedCount;
  }

  // --- Private Methods ---

  /**
   * Processes the job queue, starting new workers if capacity allows.
   */
  private async _processQueue(): Promise<void> {
    if (!this.isRunning) return;
    if (
      !this.appConfig.app.readOnly &&
      !this.store.collections.claimWorker(
        this.workerId,
        interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs),
      )
    )
      return;

    while (this.activeWorkers.size < this.concurrency && this.jobQueue.length > 0) {
      const jobId = this.jobQueue.shift();
      if (!jobId) continue; // Should not happen, but safety check

      const job = this.jobMap.get(jobId);
      if (!job || job.status !== PipelineJobStatus.QUEUED) {
        logger.warn(`⏭️ Skipping job ${jobId} in queue (not found or not queued).`);
        continue;
      }

      this.activeWorkers.add(jobId);
      if (job.managed) {
        const lease = this.store.collections.acquire(
          job.id,
          this.workerId,
          interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs),
        );
        if (!lease) {
          this.activeWorkers.delete(jobId);
          this.jobMap.delete(jobId);
          job.rejectCompletion(new CollectionLeaseError());
          continue;
        }
        job.collectionLease = lease;
      }
      await this.updateJobStatus(job, PipelineJobStatus.RUNNING);
      job.startedAt = new Date();

      // Start the actual job execution asynchronously
      this._runJob(job).catch(async (error) => {
        // Catch unexpected errors during job setup/execution not handled by _runJob itself
        logger.error(`❌ Unhandled error during job ${jobId} execution: ${error}`);
        if (
          job.status !== PipelineJobStatus.FAILED &&
          job.status !== PipelineJobStatus.CANCELLED
        ) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          await this.updateJobStatus(job, PipelineJobStatus.FAILED, errorMessage);
          job.error = error instanceof Error ? error : new Error(String(error));
          job.finishedAt = new Date();
          job.rejectCompletion(job.error);
        }
        this.activeWorkers.delete(jobId);
        this._processQueue().catch((error) => {
          logger.error(`❌ Error in processQueue after job completion: ${error}`);
        }); // Check if another job can start
      });
    }
  }

  /**
   * Executes a single pipeline job by delegating to a PipelineWorker.
   * Handles final status updates and promise resolution/rejection.
   */
  private async _runJob(job: InternalPipelineJob): Promise<void> {
    const { id: jobId, abortController } = job;
    const signal = abortController.signal; // Get signal for error checking

    // Instantiate a worker for this job.
    // Dependencies (store, scraperService) are held by the manager.
    const worker = new PipelineWorker(this.store, this.scraperService);

    try {
      if (job.managed) {
        await this.runCollection(job, worker);
        return;
      }
      // Delegate the actual work to the worker
      // The worker works with InternalPipelineJob, we convert to public when needed
      const warning = await worker.executeJob(job, {
        onJobActivity: (internal, update) => this.reportActivity(internal, update),
        onJobProgress: async (internalJob, progress) => {
          await this.updateJobProgress(internalJob, progress);
        },
        onJobError: async (internalJob, error, document) => {
          // Log job errors
          logger.warn(
            `⚠️  Job ${internalJob.id} error ${document ? `on document ${document.url}` : ""}: ${error.message}`,
          );
        },
      });

      // If executeJob completes without throwing, and we weren't cancelled meanwhile...
      if (signal.aborted) {
        // Check signal again in case cancellation happened *during* the very last await in executeJob
        throw new CancellationError("Job cancelled just before completion");
      }

      // Set before the status change, so whoever the change wakes sees it.
      job.warning = warning;
      await this.updateJobStatus(job, PipelineJobStatus.COMPLETED);
      job.finishedAt = new Date();
      job.resolveCompletion();

      if (warning) {
        logger.warn(`⚠️  Job completed with a warning: ${jobId}: ${warning}`);
      } else {
        logger.info(`✅ Job completed: ${jobId}`);
      }
    } catch (error) {
      // Handle errors thrown by the worker, including CancellationError
      if (error instanceof CancellationError || signal.aborted) {
        // Explicitly check for CancellationError or if the signal was aborted
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLED);
        job.finishedAt = new Date();
        // Don't set job.error for cancellations - cancellation is not an error condition
        const cancellationError =
          error instanceof CancellationError
            ? error
            : new CancellationError("Job cancelled by signal");
        logger.info(`🚫 Job execution cancelled: ${jobId}: ${cancellationError.message}`);
        job.rejectCompletion(cancellationError);
      } else {
        // Handle other errors
        const errorMessage = error instanceof Error ? error.message : String(error);
        await this.updateJobStatus(job, PipelineJobStatus.FAILED, errorMessage);
        job.error = error instanceof Error ? error : new Error(String(error));
        job.finishedAt = new Date();
        logger.error(`❌ Job failed: ${jobId}: ${job.error}`);
        job.rejectCompletion(job.error);
      }
    } finally {
      // Ensure worker slot is freed and queue processing continues
      this.activeWorkers.delete(jobId);
      this._processQueue().catch((error) => {
        logger.error(`❌ Error in processQueue after job cleanup: ${error}`);
      });
    }
  }

  private async runCollection(
    job: InternalPipelineJob,
    worker: PipelineWorker,
  ): Promise<void> {
    const lease = job.collectionLease;
    if (!lease) throw new CollectionLeaseError();
    const recordAtStart = this.store.collections.assertLease(lease);
    const remainingMs =
      (recordAtStart.startedAt ?? Date.now()) + 2 * 3600_000 - Date.now();
    const timeout = new CollectionError({
      code: "TIMEOUT",
      stage: "source",
      retryable: true,
      message:
        "Automatic execution exceeded its two-hour deadline; published documentation is unchanged.",
    });
    const deadline = recordAtStart.state.automatic
      ? setTimeout(
          () => job.abortController.abort(timeout),
          Math.max(0, remainingMs),
        ).unref()
      : undefined;
    try {
      if (recordAtStart.state.automatic && remainingMs <= 0) throw timeout;
      this.store.assertUpdateResources();
      if (
        recordAtStart.versionId !== null &&
        recordAtStart.state.phase === "local_collecting"
      )
        this.store.refresh.checking(recordAtStart.versionId);
      if (
        !this.githubClient &&
        !this.store.collections.assertLease(lease).state.localOnly
      )
        throw new CollectionError({
          code: "GITHUB_CONFIG",
          stage: "github",
          retryable: false,
          message:
            "Configure the original GitHub collection repository and release tag to resume this job.",
        });
      const origin = this.store.collections.assertLease(lease).state.github;
      if (
        origin &&
        (origin.repository !== this.appConfig.githubCollection.repository ||
          origin.ref !== this.appConfig.githubCollection.ref)
      )
        throw new CollectionError({
          code: "GITHUB_CONFIG",
          stage: "github",
          retryable: false,
          message:
            "Restore the job's original GitHub repository and release tag before resuming its collection.",
        });
      while (true) {
        try {
          job.warning = await worker.executeCollection(
            job,
            {
              onJobActivity: (internal, update) => this.reportActivity(internal, update),
              onJobProgress: (internal, progress) =>
                this.updateJobProgress(internal, progress),
              onJobStatusChange: async () => {
                this.store.jobProgress.observe(this.toPublicJob(job));
                this.eventBus.emit(EventType.JOB_STATUS_CHANGE, this.toPublicJob(job));
              },
            },
            this.githubClient,
            path.join(this.artifactDirectory, `${job.id}.zip`),
          );
          break;
        } catch (error) {
          if (!(error instanceof GitHubApiError) || !error.failure.retryable) throw error;
          const state = this.store.collections.assertLease(lease).state;
          const deliveryRound =
            state.phase === "downloading" ||
            error.failure.stage === "delivery" ||
            (state.phase === "importing" && state.artifact !== undefined);
          const deliveryFailures =
            (state.deliveryFailures ?? 0) + (deliveryRound ? 1 : 0);
          this.store.collections.save(lease, {
            failure: error.failure,
            deliveryFailures,
            warning: await this.publishedIndexWarning(job),
          });
          this.reportActivity(job, {
            action: "Waiting to retry GitHub communication",
            waiting: true,
          });
          this.eventBus.emit(EventType.JOB_STATUS_CHANGE, this.toPublicJob(job));
          // Each delivery operation already retries three times. Stop after
          // three exhausted rounds; an explicit retry retains the remote run.
          if (deliveryRound && deliveryFailures >= 3) throw error;
          await delay(Math.max(30_000, error.retryAfterMs), undefined, {
            signal: job.abortController.signal,
          });
        }
      }
      await this.updateJobStatus(job, PipelineJobStatus.COMPLETED);
      job.finishedAt = new Date();
      job.resolveCompletion();
    } catch (error) {
      const record = this.store.collections.get(job.id);
      if (record?.publishedAt !== null && record?.status === "completed") {
        await this.updateJobStatus(job, PipelineJobStatus.COMPLETED);
        job.resolveCompletion();
      } else if (record?.status === "cancelled") {
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLED);
        job.rejectCompletion(new CancellationError("Collection cancelled"));
      } else if (
        !this.isRunning ||
        error instanceof CollectionLeaseError ||
        job.abortController.signal.reason instanceof CollectionLeaseError
      ) {
        this.jobMap.delete(job.id);
        job.rejectCompletion(
          new PipelineStateError(
            "Collection execution stopped; its durable task remains available.",
          ),
        );
      } else {
        const cause =
          job.abortController.signal.reason instanceof CollectionError
            ? job.abortController.signal.reason
            : error;
        const failure =
          cause instanceof CollectionError
            ? cause.failure
            : {
                code:
                  cause instanceof EmbeddingError
                    ? ("EMBEDDING" as const)
                    : ("INDEX" as const),
                stage: "import" as const,
                retryable: true,
                message:
                  cause instanceof EmbeddingError
                    ? "Embedding failed; retry the import with the existing collection result."
                    : "Collection staging or indexing failed; the published version is unchanged.",
              };
        this.store.collections.save(lease, {
          warning: [
            await this.publishedIndexWarning(job),
            failure.code === "EMPTY_COLLECTION"
              ? this.store.collections.get(job.id)?.state.warning
              : null,
          ]
            .filter(Boolean)
            .join(" "),
        });
        this.store.collections.fail(lease, failure);
        if (record?.state.automatic && record.versionId !== null)
          this.store.refresh.failed(record.versionId, failure);
        logger.info(
          `📋 Collection result ${JSON.stringify({ jobId: job.id, versionId: record?.versionId, outcome: "kept-published", code: failure.code, refresh: record?.versionId == null ? undefined : this.store.refresh.get(record.versionId) })}`,
        );
        job.error = new CollectionError(failure);
        await this.updateJobStatus(job, PipelineJobStatus.FAILED, failure.message);
        job.rejectCompletion(job.error);
      }
      job.finishedAt = new Date();
    } finally {
      clearTimeout(deadline);
      this.store.collections.release(lease);
      job.collectionLease = undefined;
    }
  }

  /** Reports an available published index without masking the original job error. */
  private async publishedIndexWarning(job: InternalPipelineJob): Promise<string | null> {
    try {
      if (job.versionId != null) {
        return (await this.store.countChunksByVersionId(job.versionId)) > 0
          ? "Previously published documentation remains available for search and reading."
          : "No previously published documentation is available for this version.";
      }
    } catch {
      logger.debug(
        "Could not check the previous index while reporting a collection failure.",
      );
    }
    return null;
  }

  /**
   * Maps PipelineJobStatus to VersionStatus for database storage.
   */
  private mapJobStatusToVersionStatus(jobStatus: PipelineJobStatus): VersionStatus {
    switch (jobStatus) {
      case PipelineJobStatus.QUEUED:
        return VersionStatus.QUEUED;
      case PipelineJobStatus.RUNNING:
        return VersionStatus.RUNNING;
      case PipelineJobStatus.COMPLETED:
        return VersionStatus.COMPLETED;
      case PipelineJobStatus.FAILED:
        return VersionStatus.FAILED;
      case PipelineJobStatus.CANCELLED:
        return VersionStatus.CANCELLED;
      case PipelineJobStatus.CANCELLING:
        return VersionStatus.RUNNING; // Keep as running in DB until actually cancelled
      default:
        return VersionStatus.NOT_INDEXED;
    }
  }

  /**
   * Updates both in-memory job status and database version status (write-through).
   */
  private async updateJobStatus(
    job: InternalPipelineJob,
    newStatus: PipelineJobStatus,
    errorMessage?: string,
  ): Promise<void> {
    // Update in-memory status
    job.status = newStatus;
    if (errorMessage) {
      job.errorMessage = errorMessage;
    }
    job.updatedAt = new Date();

    this.store.jobProgress.observe(this.toPublicJob(job));

    // Update database status
    try {
      if (job.managed) {
        this.eventBus.emit(EventType.JOB_STATUS_CHANGE, this.toPublicJob(job));
        return;
      }
      // The version was claimed when the job was enqueued
      const { versionId } = job;

      // Update job object with database fields (single source of truth)
      job.versionStatus = this.mapJobStatusToVersionStatus(newStatus);

      const dbStatus = this.mapJobStatusToVersionStatus(newStatus);
      await this.store.updateVersionStatus(versionId, dbStatus, errorMessage);

      // Store scraper options when job is first queued
      if (newStatus === PipelineJobStatus.QUEUED && job.scraperOptions) {
        try {
          // Pass the complete scraper options (DocumentStore will filter runtime fields)
          await this.store.storeScraperOptions(versionId, job.scraperOptions);
          logger.debug(
            `Stored scraper options for ${job.library}@${job.version}: ${job.sourceUrl}`,
          );
        } catch (optionsError) {
          // Log warning but don't fail the job - options storage is not critical
          logger.warn(
            `⚠️  Failed to store scraper options for job ${job.id}: ${optionsError}`,
          );
        }
      }
    } catch (error) {
      logger.error(`❌ Failed to update database status for job ${job.id}: ${error}`);
      // Don't throw - we don't want to break the pipeline for database issues
    }

    // Emit events to EventBusService
    const publicJob = this.toPublicJob(job);

    // The store's status write has already emitted LIBRARY_CHANGE
    this.eventBus.emit(EventType.JOB_STATUS_CHANGE, publicJob);

    // Logging
    logger.debug(`Job ${job.id} status changed to: ${job.status}`);
  }

  /**
   * Updates both in-memory job progress and database progress (write-through).
   * Also emits progress events to the EventBusService.
   */
  async updateJobProgress(
    job: InternalPipelineJob,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    // Update in-memory progress
    if (job.collectionLease)
      this.store.collections.save(job.collectionLease, {
        progress: {
          pagesScraped: progress.pagesScraped,
          totalPages: progress.totalPages,
          pagesIndexed: progress.pagesIndexed,
        },
      });
    job.progress = progress;
    job.progressPages = progress.pagesScraped;
    job.progressMaxPages = progress.totalPages;
    job.progressPagesIndexed = progress.pagesIndexed;
    job.updatedAt = new Date();
    this.store.jobProgress.observe(this.toPublicJob(job), {
      action: "Page processing finished",
      source: progress.currentUrl,
      record: false,
      waiting: false,
    });

    // Update database progress if we have a version ID
    if (job.versionId && !job.managed) {
      try {
        await this.store.updateVersionProgress(
          job.versionId,
          progress.pagesScraped,
          progress.totalPages,
          progress.pagesIndexed,
        );
      } catch (error) {
        logger.error(`❌ Failed to update database progress for job ${job.id}: ${error}`);
        // Don't throw - we don't want to break the pipeline for database issues
      }
    }

    // Emit progress event to EventBusService
    const publicJob = this.toPublicJob(job);

    // The event reaches every web client over the event stream, so it leaves
    // out the page content like the public job does.
    this.eventBus.emit(EventType.JOB_PROGRESS, {
      job: publicJob,
      progress: { ...progress, result: null },
    });

    // Logging
    logger.debug(
      `Job ${job.id} progress: ${progress.pagesScraped}/${progress.totalPages} processed, ${progress.pagesIndexed} indexed`,
    );
  }
}
