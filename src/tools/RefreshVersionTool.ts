import type { IPipeline } from "../pipeline/trpc/interfaces";
import { normalizeLibraryName, normalizeVersionLabel } from "../store/types";
import { logger } from "../utils/logger";

export interface RefreshVersionToolOptions {
  library: string;
  version?: string | null; // Make version optional
  preserveHashes?: boolean;
  mode?: "manual" | "tracking" | "fixed";
  resume?: boolean;
  approveJobId?: string;
  fingerprint?: string;
  /** If false, returns jobId immediately without waiting. Defaults to true. */
  waitForCompletion?: boolean;
  /** Called with the job's id once it is enqueued, before any waiting. */
  onJobEnqueued?: (jobId: string) => void;
}

export interface RefreshResult {
  /** Indicates the number of pages refreshed if waitForCompletion was true and the job succeeded. May be 0 or inaccurate if job failed or waitForCompletion was false. */
  pagesRefreshed: number;
}

/** Return type for RefreshVersionTool.execute */
export type RefreshExecuteResult =
  | RefreshResult
  | { jobId: string }
  | { freshness: import("../store/types").RefreshStatus };

/**
 * Tool for refreshing an existing library version by re-scraping all pages
 * and using ETag comparison to skip unchanged content.
 */
export class RefreshVersionTool {
  private pipeline: IPipeline;

  constructor(pipeline: IPipeline) {
    this.pipeline = pipeline;
  }

  async execute(options: RefreshVersionToolOptions): Promise<RefreshExecuteResult> {
    const {
      library,
      version,
      preserveHashes,
      waitForCompletion = true,
      onJobEnqueued,
    } = options;

    // Labels that are not semantic versions, such as "stable", are legitimate.
    const internalVersion = normalizeVersionLabel(version);

    // Use the injected pipeline instance
    const pipeline = this.pipeline;

    // Normalize pipeline version argument: use null for unversioned to be explicit cross-platform
    const refreshVersion: string | null = internalVersion === "" ? null : internalVersion;
    if (options.approveJobId) {
      if (!options.fingerprint)
        throw new Error(
          "Approval requires the exact candidate fingerprint from get_job_info.",
        );
      const candidate = await pipeline.getJob(options.approveJobId);
      if (
        !candidate ||
        normalizeLibraryName(candidate.library) !== normalizeLibraryName(library) ||
        normalizeVersionLabel(candidate.version) !== internalVersion
      )
        throw new Error("Candidate does not belong to the requested library version.");
      return {
        jobId: await pipeline.approveCollection(
          options.approveJobId,
          options.fingerprint,
        ),
      };
    }
    if (options.mode || options.resume)
      return {
        freshness: await pipeline.configureRefresh(
          { library, version: internalVersion },
          options.mode ?? "tracking",
          options.resume,
        ),
      };

    // Enqueue the refresh job using the injected pipeline
    const jobId = await pipeline.enqueueRefreshJob(library, refreshVersion, {
      preserveHashes,
    });
    onJobEnqueued?.(jobId);

    // Conditionally wait for completion
    if (waitForCompletion) {
      try {
        await pipeline.waitForJobCompletion(jobId);
        // Fetch final job state to get status and potentially final page count
        const finalJob = await pipeline.getJob(jobId);
        const finalPagesRefreshed = finalJob?.progress?.pagesScraped ?? 0; // Get count from final job state
        logger.debug(
          `Refresh job ${jobId} finished with status ${finalJob?.status}. Pages refreshed: ${finalPagesRefreshed}`,
        );
        return {
          pagesRefreshed: finalPagesRefreshed,
        };
      } catch (error) {
        logger.error(`❌ Refresh job ${jobId} failed or was cancelled: ${error}`);
        throw error; // Re-throw so the caller knows it failed
      }
    }

    // If not waiting, return the job ID immediately
    return { jobId };
  }
}
