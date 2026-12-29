import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { ScraperService } from "../scraper";
import {
  allowsGitHubFallback,
  completionFromError,
  type ScrapeCompletion,
} from "../scraper/failures";
import {
  PageOutcome,
  type ScrapeResult,
  type ScraperProgressEvent as ScraperProgress,
  type ScraperProgressEvent,
  type ScrapeSummary,
} from "../scraper/types";
import { DEFAULT_EXCLUSION_PATTERNS } from "../scraper/utils/defaultPatterns";
import { describeLinkRejection } from "../scraper/utils/linkRejection";
import type { DocumentManagementService } from "../store";
import type { CollectionAttempt, CollectionLease } from "../store/CollectionStore";
import { EmbeddingError } from "../store/errors";
import { logger } from "../utils/logger";
import { readCollectionPages, validateCollectionArtifact } from "./collection/artifact";
import {
  type GitHubCollectionClient,
  shouldRetryRemoteCollection,
} from "./collection/GitHubCollectionClient";
import { CollectionError, type CollectionManifest } from "./collection/types";
import { CancellationError } from "./errors";
import type { InternalPipelineJob, JobActivityUpdate } from "./types";

/**
 * Internal callbacks used by PipelineWorker.
 * These work with InternalPipelineJob before conversion to public interface.
 */
interface WorkerCallbacks {
  onJobActivity?: (job: InternalPipelineJob, update: JobActivityUpdate) => void;
  onJobProgress?: (job: InternalPipelineJob, progress: ScraperProgress) => Promise<void>;
  onJobError?: (
    job: InternalPipelineJob,
    error: Error,
    page?: ScrapeResult,
  ) => Promise<void>;
  onJobStatusChange?: (job: InternalPipelineJob) => Promise<void>;
}

/**
 * Executes a single document processing job.
 * Handles scraping, storing documents, and reporting progress/errors via callbacks.
 */
export class PipelineWorker {
  // Dependencies are passed in, making the worker stateless regarding specific jobs
  private readonly store: DocumentManagementService;
  private readonly scraperService: ScraperService;

  // Constructor accepts dependencies needed for execution
  constructor(store: DocumentManagementService, scraperService: ScraperService) {
    this.store = store;
    this.scraperService = scraperService;
  }

  /**
   * Collects into isolated staging and publishes only a complete, indexed replacement.
   * @param job The durably registered job and its current execution lease.
   * @param callbacks Progress and phase notifications owned by the manager.
   * @param github The configured collection client, used only after a typed access failure.
   * @param artifactPath Private path for this job's reusable ZIP.
   * @returns An empty-content warning after publication, or null.
   */
  async executeCollection(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    github: GitHubCollectionClient | null,
    artifactPath: string,
  ): Promise<string | null> {
    const lease = job.collectionLease;
    if (!lease) throw new Error("Managed collection requires an execution lease.");
    const signal = job.abortController.signal;
    const collections = this.store.collections;
    let state = collections.assertLease(lease).state;
    if (state.phase === "local_collecting") {
      const completion = await this.collectLocal(job, callbacks);
      signal.throwIfAborted();
      collections.save(lease, { completion });
      if (completion.failures.length || completion.reason !== "queue-exhausted") {
        if (state.localOnly || !github || !allowsGitHubFallback(completion.failures))
          throw this.incomplete(completion);
        this.store.resetStagedVersion(lease);
        state = collections.save(lease, {
          phase: "waiting_github",
          staged: false,
          progress: undefined,
        }).state;
        job.progress = null;
        job.progressPages = 0;
        job.progressMaxPages = 0;
        job.progressPagesIndexed = null;
      } else {
        state = collections.save(lease, { phase: "importing", staged: true }).state;
      }
      await callbacks.onJobStatusChange?.(job);
    }
    if (["waiting_github", "github_collecting", "downloading"].includes(state.phase)) {
      if (!github)
        throw new Error("Remote collection requires a configured GitHub client.");
      await this.collectRemote(job, lease, github, artifactPath, callbacks);
    }
    state = collections.assertLease(lease).state;
    if (state.artifact) {
      if (!github)
        throw new Error("Artifact validation requires a configured GitHub client.");
      const artifact = state.artifact;
      if (artifact.expiresAt <= Date.now()) throw this.expired();
      const run = await github.getRun(
        artifact.request,
        artifact.runId,
        signal,
        artifact.runAttempt,
      );
      if (run.conclusion !== "success") throw this.remoteFailed();
      const current = await github.getArtifact(artifact.request, run, signal);
      if (
        current.repository !== artifact.repository ||
        current.artifactId !== artifact.artifactId ||
        current.headSha !== artifact.headSha
      )
        throw new CollectionError({
          code: "ARTIFACT_INVALID",
          stage: "delivery",
          retryable: false,
          message:
            "The original collection artifact is no longer available for this import.",
        });
      let localPath = artifact.localPath ?? artifactPath;
      try {
        await stat(localPath);
      } catch (error) {
        if (
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "ENOENT"
          )
        )
          throw error;
        const downloaded = await github.downloadArtifact(
          { ...artifact, expiresAt: Math.min(artifact.expiresAt, current.expiresAt) },
          artifactPath,
          signal,
        );
        collections.save(lease, downloaded);
        localPath = artifactPath;
      }
      callbacks.onJobActivity?.(job, {
        action: "Validating collection artifact",
        actor: "server",
        waiting: false,
      });
      const manifest = await validateCollectionArtifact(
        localPath,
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
      if (manifest.result !== "complete") throw this.incomplete(manifest.summary);
      collections.save(lease, {
        artifact: {
          ...artifact,
          localPath,
          producerVersion: manifest.producerVersion,
          expiresAt: Math.min(
            artifact.expiresAt,
            current.expiresAt,
            Date.parse(manifest.completedAt) + 7 * 24 * 60 * 60_000,
          ),
        },
        manifest,
        progress: {
          pagesScraped: manifest.payload.records,
          totalPages: manifest.payload.records,
          pagesIndexed: 0,
        },
      });
      if (!state.staged) {
        this.store.resetStagedVersion(lease);
        for await (const page of readCollectionPages(localPath, signal))
          this.store.stageCollectionPage(lease, page);
        collections.save(lease, { staged: true });
      }
    }
    collections.save(lease, {
      phase: "importing",
      failure: undefined,
      deliveryFailures: 0,
    });
    await callbacks.onJobStatusChange?.(job);
    callbacks.onJobActivity?.(job, {
      action: "Preparing staged index",
      waiting: false,
      actor: "server",
    });
    await this.store.prepareStagedVersion(
      lease,
      signal,
      async () => {
        this.store.assertUpdateResources();
        await callbacks.onJobStatusChange?.(job);
      },
      (action, source) =>
        callbacks.onJobActivity?.(job, { action, source, record: false, waiting: false }),
    );
    const completion = collections.assertLease(lease).state;
    const summary = completion.manifest?.summary ?? completion.completion;
    const warning =
      completion.importProgress?.chunksIndexed === 0
        ? emptyVersionWarning(job, { rejections: summary?.rejections ?? [] })
        : null;
    callbacks.onJobActivity?.(job, { action: "Staged index ready" });
    collections.save(lease, { phase: "publishing", warning });
    await callbacks.onJobStatusChange?.(job);
    callbacks.onJobActivity?.(job, {
      action: "Checking publication conditions",
      waiting: false,
    });
    signal.throwIfAborted();
    this.store.assessStagedVersion(lease);
    callbacks.onJobActivity?.(job, { action: "Publishing staged index atomically" });
    this.store.publishStagedVersion(lease);
    return warning;
  }

  private incomplete(completion: ScrapeCompletion): CollectionError {
    return new CollectionError(
      completion.failures.find((failure) => !allowsGitHubFallback([failure])) ??
        completion.failures[0] ?? {
          code: "INCOMPLETE",
          stage: "source",
          retryable: false,
          message: "Collection is incomplete; the published version is unchanged.",
        },
    );
  }

  private expired(): CollectionError {
    return new CollectionError({
      code: "ARTIFACT_EXPIRED",
      stage: "delivery",
      retryable: false,
      message:
        "Collection artifact expired or was deleted. Refresh again to authorize a new collection.",
    });
  }

  private remoteFailed(): CollectionError {
    return new CollectionError({
      code: "REMOTE_EXECUTION",
      stage: "github",
      retryable: false,
      message:
        "Remote collection failed. Inspect the collection failure and refresh to retry; the published version is unchanged.",
    });
  }

  private async collectRemote(
    job: InternalPipelineJob,
    lease: CollectionLease,
    github: GitHubCollectionClient,
    artifactPath: string,
    callbacks: WorkerCallbacks,
  ): Promise<void> {
    const collections = this.store.collections;
    const signal = job.abortController.signal;
    while (true) {
      let state = collections.assertLease(lease).state;
      let attempt: CollectionAttempt | undefined = state.attempts.at(-1);
      if (!attempt) {
        attempt = { request: state.request, dispatchPending: false };
        state = collections.save(lease, {
          attempts: [attempt],
          phase: "waiting_github",
        }).state;
      }
      const saveAttempt = (patch: Partial<CollectionAttempt>) => {
        const attempts = collections.assertLease(lease).state.attempts;
        const current = attempts.at(-1);
        if (!current) throw new Error("Collection attempt was not persisted.");
        const updated = { ...current, ...patch };
        collections.save(lease, { attempts: [...attempts.slice(0, -1), updated] });
        return updated;
      };
      await callbacks.onJobStatusChange?.(job);
      if (attempt.runId === undefined && !attempt.dispatchPending) {
        callbacks.onJobActivity?.(job, {
          action: "Identifying collection workflow",
          actor: "server",
          waiting: false,
        });
        const workflowId = await github.getWorkflowId(signal);
        attempt = saveAttempt({ dispatchPending: true, workflowId });
        callbacks.onJobActivity?.(job, { action: "Triggering GitHub workflow" });
        try {
          const runId = await github.dispatch(attempt.request, signal);
          attempt = saveAttempt({ runId, runAttempt: 1, dispatchPending: false });
          callbacks.onJobActivity?.(job, { action: "Workflow trigger confirmed" });
        } catch (error) {
          if (
            !(error instanceof CollectionError) ||
            error.failure.code !== "DISPATCH_UNKNOWN"
          )
            throw error;
        }
      }
      if (attempt.runId === undefined) {
        callbacks.onJobActivity?.(job, {
          action: "Confirming workflow trigger and associating run",
          waiting: true,
        });
        for (let check = 0; check < 10; check++) {
          const found = await github.findDispatchedRun(attempt.request, signal);
          if (found) {
            attempt = saveAttempt({
              runId: found.runId,
              runAttempt: found.runAttempt,
              workflowId: found.workflowId,
              headSha: found.headSha,
              dispatchPending: false,
            });
            break;
          }
          if (check < 9) await delay(10_000, undefined, { signal });
        }
      }
      if (attempt.runId === undefined)
        throw new CollectionError({
          code: "DISPATCH_UNKNOWN",
          stage: "github",
          retryable: false,
          message:
            "Cannot confirm the GitHub submission. Refresh explicitly to authorize another attempt; late results cannot publish.",
        });
      callbacks.onJobActivity?.(job, {
        action: "Waiting for GitHub runner",
        actor: "github",
        waiting: true,
      });
      const seenSteps = new Map<number, string>();
      const run = await github.waitForRun(
        attempt.request,
        attempt.runId,
        signal,
        async (run) => {
          if (attempt?.headSha && attempt.headSha !== run.headSha)
            throw this.remoteFailed();
          attempt = saveAttempt({
            workflowId: run.workflowId,
            headSha: run.headSha,
            ...(run.startedAt !== null ? { startedAt: run.startedAt } : {}),
            ...(run.status === "completed"
              ? { finishedAt: run.updatedAt, conclusion: run.conclusion ?? undefined }
              : {}),
          });
          collections.save(lease, {
            phase: run.status === "queued" ? "waiting_github" : "github_collecting",
            failure: undefined,
          });
          await callbacks.onJobStatusChange?.(job);
        },
        attempt.runAttempt,
        (observation) => {
          if (observation.error) {
            callbacks.onJobActivity?.(job, { observationError: true });
            return;
          }
          for (const step of observation.steps.filter(
            (step) => step.status !== "queued",
          )) {
            const key = JSON.stringify(step);
            if (seenSteps.get(step.number) === key) continue;
            seenSteps.set(step.number, key);
            const { action, ...remoteStep } = step;
            callbacks.onJobActivity?.(job, {
              action,
              actor: "github",
              waiting: false,
              remoteStep,
              remoteObservedAt: observation.observedAt,
              observationError: false,
            });
          }
          callbacks.onJobActivity?.(job, {
            record: false,
            remoteObservedAt: observation.observedAt,
            observationError: false,
          });
        },
      );
      saveAttempt({ finishedAt: run.updatedAt, conclusion: run.conclusion ?? undefined });
      let manifest: CollectionManifest | undefined;
      try {
        collections.save(lease, { phase: "downloading" });
        await callbacks.onJobStatusChange?.(job);
        callbacks.onJobActivity?.(job, {
          action: "Finding collection artifact",
          actor: "server",
          waiting: false,
        });
        const artifact = await github.getArtifact(attempt.request, run, signal);
        collections.save(lease, { artifact });
        callbacks.onJobActivity?.(job, {
          action: "Downloading and validating collection artifact",
        });
        const downloaded = await github.downloadArtifact(artifact, artifactPath, signal);
        manifest = downloaded.manifest;
        collections.save(lease, downloaded);
      } catch (error) {
        if (
          !(error instanceof CollectionError) ||
          error.failure.code !== "ARTIFACT_EXPIRED" ||
          run.conclusion === "success"
        )
          throw error;
      }
      state = collections.assertLease(lease).state;
      if (run.conclusion === "success" && manifest?.result === "complete") {
        collections.save(lease, { phase: "importing", staged: false });
        return;
      }
      if (!shouldRetryRemoteCollection(state.attempts.length, run.conclusion, manifest))
        throw manifest ? this.incomplete(manifest.summary) : this.remoteFailed();
      const next: CollectionAttempt = {
        request: { ...state.request, attemptId: randomUUID() },
        dispatchPending: false,
      };
      collections.save(lease, {
        attempts: [...state.attempts, next],
        phase: "waiting_github",
        artifact: undefined,
        manifest: undefined,
        staged: false,
        failure: undefined,
      });
      callbacks.onJobActivity?.(job, {
        action: "Retrying remote collection",
        newSegment: true,
        actor: "server",
        waiting: false,
      });
    }
  }

  private async collectLocal(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
  ): Promise<ScrapeCompletion> {
    const lease = job.collectionLease;
    if (!lease) throw new Error("Managed collection requires an execution lease.");
    const signal = job.abortController.signal;
    const collections = this.store.collections;
    const record = collections.assertLease(lease);
    let completion: ScrapeCompletion;
    this.store.resetStagedVersion(lease, record.state.refresh || record.state.append);
    let writeFailure: unknown;
    let incompletePage = false;
    try {
      const summary = await this.scraperService.scrape(
        {
          ...job.scraperOptions,
          onActivity: (action, source, waiting) =>
            callbacks.onJobActivity?.(job, {
              action,
              source,
              record: waiting !== undefined,
              waiting: waiting ?? false,
            }),
        },
        async (progress) => {
          signal.throwIfAborted();
          collections.assertLease(lease);
          if (
            progress.outcome === PageOutcome.Failed ||
            (progress.outcome === PageOutcome.Stored && !progress.result) ||
            progress.emptyPage?.pipelineFailed
          )
            incompletePage = true;
          try {
            switch (progress.outcome) {
              case PageOutcome.Stored:
                if (progress.result)
                  this.store.stageScrapeResult(
                    lease,
                    progress.depth,
                    progress.result,
                    progress.pageId,
                  );
                break;
              case PageOutcome.Empty:
                if (progress.emptyPage && !progress.emptyPage.pipelineFailed) {
                  const { pipelineFailed: _failed, ...page } = progress.emptyPage;
                  this.store.stageCollectionPage(
                    lease,
                    { ...page, depth: progress.depth, chunks: [] },
                    progress.pageId,
                  );
                } else if (!progress.emptyPage && progress.deleted && progress.pageId) {
                  this.store.deleteStagedPage(lease, progress.pageId);
                }
                break;
              case PageOutcome.Absent:
              case PageOutcome.Excluded:
                if (progress.deleted && progress.pageId)
                  this.store.deleteStagedPage(lease, progress.pageId);
                break;
              case PageOutcome.Unchanged:
              case PageOutcome.Skipped:
              case PageOutcome.Failed:
                break;
            }
            await callbacks.onJobProgress?.(job, progress);
          } catch (error) {
            writeFailure = error;
            throw error;
          }
        },
        signal,
      );
      completion = summary.completion
        ? { ...summary.completion, rejections: summary.rejections }
        : completionFromError(undefined);
    } catch (error) {
      signal.throwIfAborted();
      if (writeFailure) throw writeFailure;
      completion = completionFromError(error);
    }
    signal.throwIfAborted();
    if (incompletePage && completion.failures.length === 0)
      return {
        ...completion,
        reason: "failed",
        failures: [
          {
            code: "INCOMPLETE",
            stage: "source",
            retryable: true,
            message:
              "One or more pages could not be processed; published documentation is unchanged.",
          },
        ],
      };
    return completion;
  }

  /**
   * Executes the given pipeline job.
   * @param job - The job to execute.
   * @param callbacks - Internal callbacks provided by the manager for reporting.
   * @returns A warning when the job leaves its version without searchable
   *   content, naming why links were rejected; otherwise null.
   */
  async executeJob(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
  ): Promise<string | null> {
    const { id: jobId, library, version, scraperOptions, abortController } = job;
    const signal = abortController.signal;

    logger.debug(`[${jobId}] Worker starting job for ${library}@${version}`);

    try {
      // Clear existing documents for this library/version before scraping.
      // The clear addresses the claimed version by ID: the library can have
      // been renamed since the claim, and resolving by name would silently
      // clear nothing.
      // Skip this step for refresh operations or if clean is explicitly false
      if (!scraperOptions.isRefresh && scraperOptions.clean !== false) {
        await this.store.removeAllDocumentsByVersionId(job.versionId);
        logger.info(
          `💾 Cleared store for ${library}@${version || "latest"} before scraping.`,
        );
      } else {
        const message = scraperOptions.isRefresh
          ? `🔄 Refresh operation - preserving existing data for ${library}@${version || "latest"}.`
          : `💾 Appending to store for ${library}@${version || "latest"} (clean=false).`;
        logger.info(message);
      }

      // --- Core Job Logic ---
      const summary = await this.scraperService.scrape(
        {
          ...scraperOptions,
          onActivity: (action, source, waiting) =>
            callbacks.onJobActivity?.(job, {
              action,
              source,
              record: waiting !== undefined,
              waiting: waiting ?? false,
            }),
        },
        async (progress: ScraperProgressEvent) => {
          // Check for cancellation signal before processing each document
          if (signal.aborted) {
            throw new CancellationError("Job cancelled during scraping progress");
          }

          // Update job object directly (manager holds the reference)
          // Report progress via manager's callback (single source of truth)
          await callbacks.onJobProgress?.(job, progress);

          // Branch on the reported outcome rather than inferring one from a null
          // result: `Unchanged` and `Empty` both arrive without content but mean
          // opposite things — one says keep what is stored, the other says the
          // page is now empty. The switch is exhaustive, so adding an outcome
          // becomes a compile error here rather than a silent no-op.
          switch (progress.outcome) {
            case PageOutcome.Empty:
              await this.recordEmptyPage(job, callbacks, progress);
              break;
            case PageOutcome.Absent:
              await this.removeDeletedPage(job, callbacks, progress);
              break;
            case PageOutcome.Excluded:
              await this.removeDeletedPage(job, callbacks, progress);
              logger.info(
                `🧹 [${job.id}] Removed page no longer admitted by the scrape options: ${progress.currentUrl}`,
              );
              break;
            case PageOutcome.Stored:
              await this.storeResult(job, callbacks, progress);
              break;
            // Nothing to persist: unchanged content stays, a skipped resource was
            // never downloaded, and a failure has already been reported. Listed
            // explicitly so this reads as a decision rather than an omission.
            case PageOutcome.Unchanged:
            case PageOutcome.Skipped:
            case PageOutcome.Failed:
              break;
            default: {
              const unhandled: never = progress.outcome;
              logger.error(`❌ [${job.id}] Unhandled page outcome: ${unhandled}`);
            }
          }
        },
        signal, // Pass signal to scraper service
      );
      // --- End Core Job Logic ---

      // Check signal one last time after scrape finishes
      if (signal.aborted) {
        throw new CancellationError("Job cancelled");
      }

      // If successful and not cancelled, the manager will handle status update
      logger.debug(`[${jobId}] Worker finished job successfully.`);

      const chunks = await this.store.countChunksByVersionId(job.versionId);
      return chunks === 0 ? emptyVersionWarning(job, summary) : null;
    } catch (error) {
      // Re-throw error to be caught by the manager in _runJob
      logger.warn(`⚠️  [${jobId}] Worker encountered error: ${error}`);
      throw error;
    }
    // Note: The manager (_runJob) is responsible for updating final job status (COMPLETED/FAILED/CANCELLED)
    // and resolving/rejecting the completion promise based on the outcome here.
  }

  /**
   * Records a page that exists but holds no content, replacing what was stored.
   *
   * When the pipeline failed rather than genuinely finding nothing, the stored
   * content is left alone: we learned nothing about the page, and overwriting it
   * would discard good content on a transient fault.
   */
  private async recordEmptyPage(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    const { emptyPage } = progress;
    if (!emptyPage) {
      // A container, not a page: nothing to record, and a row stored for it
      // by an older version is deleted.
      await this.removeDeletedPage(job, callbacks, progress);
      return;
    }

    if (emptyPage.pipelineFailed) {
      logger.debug(
        `[${job.id}] Extraction failed with no content, leaving stored page untouched: ${progress.currentUrl}`,
      );
      return;
    }

    try {
      // A redirect can move a refreshed page to a different URL, in which case
      // `pageId` names the old one and the by-URL cleanup would not reach it.
      // The store retires it as part of the same transaction that decides
      // whether this write lands: deleting it up front would erase a stronger
      // representation before anything could compare the two.
      await this.store.addEmptyPageByVersionId(
        job.versionId,
        progress.depth,
        {
          url: emptyPage.url,
          contentUrl: emptyPage.contentUrl,
          title: emptyPage.title,
          sourceContentType: emptyPage.sourceContentType,
          contentType: emptyPage.contentType,
          etag: emptyPage.etag,
          lastModified: emptyPage.lastModified,
          isAdditionalRepresentation: emptyPage.isAdditionalRepresentation,
        },
        progress.pageId,
      );
      logger.debug(`[${job.id}] Stored empty page: ${progress.currentUrl}`);
    } catch (docError) {
      logger.error(
        `❌ [${job.id}] Failed to record empty page ${progress.currentUrl}: ${docError}`,
      );
      // Reported like the other persistence paths, so a job cannot complete
      // looking successful while its store write failed.
      await callbacks.onJobError?.(
        job,
        docError instanceof Error ? docError : new Error(String(docError)),
      );
    }
  }

  /**
   * Removes a page the source no longer serves.
   *
   * Only refresh items carry a `pageId`; a broken link found mid-crawl has
   * nothing stored to remove.
   */
  private async removeDeletedPage(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    if (!progress.deleted || !progress.pageId) return;

    try {
      await this.store.deletePage(progress.pageId);
      logger.debug(`[${job.id}] Deleted page ${progress.pageId}: ${progress.currentUrl}`);
    } catch (docError) {
      logger.error(
        `❌ [${job.id}] Failed to delete page ${progress.pageId}: ${docError}`,
      );
      const error = docError instanceof Error ? docError : new Error(String(docError));
      await callbacks.onJobError?.(job, error);
      // Deletion failures indicate serious database issues, and leaving orphaned
      // documents would compromise index accuracy.
      throw error;
    }
  }

  /**
   * Stores processed content, replacing the page's previous content on refresh.
   */
  private async storeResult(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    if (!progress.result) return;

    try {
      // The old row is retired inside the store's write transaction rather than
      // here. Deleting it first would hide it from the precedence check, so a
      // refresh that re-fetches both representations of one page would keep
      // whichever finished last instead of the better one.
      await this.store.addScrapeResultByVersionId(
        job.versionId,
        progress.depth,
        progress.result,
        progress.pageId,
      );
      logger.debug(`[${job.id}] Stored processed content: ${progress.currentUrl}`);
    } catch (docError) {
      logger.error(
        `❌ [${job.id}] Failed to process content ${progress.currentUrl}: ${docError}`,
      );
      await callbacks.onJobError?.(
        job,
        docError instanceof Error ? docError : new Error(String(docError)),
        progress.result,
      );
      // A failed embedding usually means the provider is down or misconfigured,
      // so the remaining pages would fail too. The job fails at once instead of
      // completing with nothing stored. Any other error is logged and the job
      // continues.
      if (docError instanceof EmbeddingError) {
        throw docError;
      }
    }
  }
}

/**
 * Words the warning for a job that left its version without searchable
 * content, naming the most frequent reason links were rejected.
 *
 * @param job The finished job.
 * @param summary What the scrape reported about rejected links.
 * @returns The warning text.
 */
function emptyVersionWarning(job: InternalPipelineJob, summary: ScrapeSummary): string {
  const name = `${job.library}@${job.version || "latest"}`;
  const top = summary.rejections[0];
  if (!top) {
    return `No documents were stored for ${name}: the source yielded no indexable content.`;
  }
  const links = top.count === 1 ? "1 link was" : `${top.count} links were`;
  const defaultsNote =
    top.rejection.check === "exclude" &&
    (job.scraperOptions.excludePatterns === undefined ||
      DEFAULT_EXCLUSION_PATTERNS.includes(top.rejection.pattern))
      ? "; default exclude patterns apply unless excludePatterns is set"
      : "";
  return `No documents were stored for ${name}. ${links} skipped as ${describeLinkRejection(top.rejection)}${defaultsNote}.`;
}
