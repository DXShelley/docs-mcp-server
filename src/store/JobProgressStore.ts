import path from "node:path";
import type { Database } from "better-sqlite3";
import type {
  JobActivity,
  JobActivityEvent,
  JobActivityUpdate,
  PipelineJob,
} from "../pipeline/types";

const finished = new Set(["completed", "failed", "cancelled"]);

/** Returns a source locator without credentials, query strings or absolute local roots.
 * @param source Runtime source, never a request body or log message.
 * @returns Safe display locator.
 */
export function progressSource(source: string): string {
  try {
    const url = new URL(source);
    if (url.protocol === "http:" || url.protocol === "https:")
      return `${url.protocol}//${url.host}${url.pathname}`;
    if (url.protocol === "file:") return path.posix.basename(url.pathname);
  } catch {
    /* Local filesystem sources need no URL parsing. */
  }
  return path.win32.basename(source.split(/[?#]/, 1)[0]);
}

/** Stores display snapshots and significant transitions without execution credentials. */
export class JobProgressStore {
  constructor(private readonly db: Database) {}

  /** Reads the latest safe snapshot. @param id Job identity. @returns Snapshot if recorded. */
  get(id: string): PipelineJob | undefined {
    const row = this.db
      .prepare("SELECT snapshot, activity FROM job_progress WHERE job_id = ?")
      .get(id) as { snapshot: string; activity: string } | undefined;
    if (!row) return undefined;
    const job = JSON.parse(row.snapshot) as PipelineJob;
    return {
      ...job,
      createdAt: new Date(job.createdAt),
      startedAt: job.startedAt ? new Date(job.startedAt) : null,
      finishedAt: job.finishedAt ? new Date(job.finishedAt) : null,
      activity: JSON.parse(row.activity) as JobActivity,
    };
  }

  /** Lists persisted snapshots. @returns Jobs without full timelines. */
  list(): PipelineJob[] {
    const rows = this.db
      .prepare("SELECT job_id FROM job_progress ORDER BY rowid DESC")
      .all() as { job_id: string }[];
    return rows.flatMap((row) => {
      const job = this.get(row.job_id);
      return job ? [job] : [];
    });
  }

  /** Reads bounded timeline pages. @param id Job identity. @param after Last sequence seen. @returns Ordered transitions. */
  events(id: string, after = 0): JobActivityEvent[] {
    const rows = this.db
      .prepare(
        "SELECT sequence, event FROM job_progress_events WHERE job_id = ? AND sequence > ? ORDER BY sequence LIMIT 100",
      )
      .all(id, after) as { sequence: number; event: string }[];
    return rows.map((row) => ({
      ...(JSON.parse(row.event) as JobActivityEvent),
      sequence: row.sequence,
    }));
  }

  /** Records observed work, coalescing repeated observations and per-page actions.
   * @param job Public execution state; only selected metadata is retained.
   * @param update Observed action and timing.
   * @returns Current display summary.
   */
  observe(job: PipelineJob, update: JobActivityUpdate = {}): JobActivity {
    return this.db.transaction(() => {
      const previous = this.get(job.id);
      const old = previous?.activity;
      const now = Date.now();
      const terminal = finished.has(job.status);
      const statusChanged = previous?.status !== job.status;
      const phase = job.status === "queued" ? undefined : job.phase;
      const phaseChanged = old?.phase !== phase || update.newSegment;
      const action =
        update.action ??
        (statusChanged
          ? {
              queued: "Waiting for execution",
              running: "Preparing collection",
              completed: "Publication committed",
              failed: "Execution failed",
              cancelling: "Cancelling execution",
              cancelled: "Execution cancelled",
            }[job.status]
          : phaseChanged
            ? {
                local_collecting: "Collecting locally",
                waiting_github: "Preparing remote collection",
                github_collecting: "Observing GitHub workflow",
                downloading: "Preparing artifact delivery",
                importing: "Preparing staged index",
                publishing: "Checking publication conditions",
              }[phase ?? "local_collecting"]
            : (old?.action ?? "Preparing collection"));
      const counts: JobActivity["counts"] =
        job.importProgress && job.phase === "importing"
          ? {
              pages: job.importProgress.pagesProcessed,
              total: job.importProgress.pagesTotal,
              chunks: job.importProgress.chunksIndexed,
            }
          : {
              pages: job.progressPages ?? 0,
              indexed: job.progressPagesIndexed ?? undefined,
            };
      const changed =
        !old ||
        statusChanged ||
        phaseChanged ||
        old.action !== action ||
        JSON.stringify(old.counts) !== JSON.stringify(counts) ||
        (update.remoteStep !== undefined &&
          JSON.stringify(update.remoteStep) !== JSON.stringify(old.remoteStep));
      const activity: JobActivity = {
        failureCode: job.failure?.code,
        segment: (old?.segment ?? 1) + (update.newSegment && old ? 1 : 0),
        action,
        segmentStartedAt: !old || update.newSegment ? now : old.segmentStartedAt,
        actor: update.actor ?? (statusChanged ? "server" : (old?.actor ?? "server")),
        phase,
        phaseStartedAt: !old || phaseChanged ? now : old.phaseStartedAt,
        actionStartedAt:
          update.remoteStep?.startedAt ??
          (!old || old.action !== action || update.newSegment
            ? now
            : old.actionStartedAt),
        lastProgressAt: changed ? now : old.lastProgressAt,
        observedAt: now,
        remoteObservedAt: update.remoteObservedAt ?? old?.remoteObservedAt,
        observationError: update.observationError ?? old?.observationError,
        waiting:
          update.waiting ?? (statusChanged ? job.status === "queued" : old?.waiting),
        source: update.source ? progressSource(update.source) : old?.source,
        counts,
        remoteStep:
          update.remoteStep ??
          (update.actor === "server" || statusChanged ? undefined : old?.remoteStep),
      };
      const snapshot: PipelineJob = {
        id: job.id,
        library: job.library,
        version: job.version,
        status: job.status,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: terminal ? (job.finishedAt ?? new Date(now)) : null,
        sourceUrl: job.sourceUrl ? progressSource(job.sourceUrl) : null,
        scraperOptions: null,
        progress: null,
        error:
          job.status === "failed"
            ? { message: "Execution failed; inspect the task failure." }
            : null,
        failure: job.failure
          ? {
              code: job.failure.code,
              stage: job.failure.stage,
              retryable: job.failure.retryable,
              message: `Task failure: ${job.failure.code}`,
            }
          : undefined,
        phase: job.phase,
        progressPages: job.progressPages,
        progressPagesIndexed: job.progressPagesIndexed,
        importProgress: job.importProgress,
      };
      this.db
        .prepare(`INSERT INTO job_progress(job_id, snapshot, activity, finished_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET snapshot=excluded.snapshot, activity=excluded.activity, finished_at=excluded.finished_at`)
        .run(
          job.id,
          JSON.stringify(snapshot),
          JSON.stringify(activity),
          terminal ? (snapshot.finishedAt?.getTime() ?? now) : null,
        );
      const last = this.db
        .prepare(
          "SELECT event FROM job_progress_events WHERE job_id = ? ORDER BY sequence DESC LIMIT 1",
        )
        .get(job.id) as { event: string } | undefined;
      const prior = last ? (JSON.parse(last.event) as JobActivityEvent) : undefined;
      const significant =
        !prior ||
        statusChanged ||
        phaseChanged ||
        update.newSegment ||
        (update.record !== false &&
          ((update.action !== undefined && prior.action !== action) ||
            prior.waiting !== activity.waiting ||
            prior.observationError !== activity.observationError ||
            (update.remoteStep !== undefined &&
              JSON.stringify(prior.remoteStep) !== JSON.stringify(update.remoteStep))));
      if (significant) {
        if (old && phaseChanged)
          this.db
            .prepare("INSERT INTO job_progress_events(job_id, event) VALUES (?, ?)")
            .run(
              job.id,
              JSON.stringify({
                ...old,
                at: now,
                status: previous?.status,
                action: update.newSegment
                  ? "Previous execution segment ended"
                  : "Previous stage ended",
              }),
            );
        const event = {
          ...activity,
          at: now,
          status: job.status,
          relatedJobId: update.relatedJobId,
        };
        this.db
          .prepare("INSERT INTO job_progress_events(job_id, event) VALUES (?, ?)")
          .run(job.id, JSON.stringify(event));
      }
      return activity;
    })();
  }

  /** Removes terminal display history only. @param all Clear all finished history instead of 30-day expiry. @returns Removed snapshot count. */
  cleanup(all = false): number {
    return this.db
      .prepare(
        "DELETE FROM job_progress WHERE finished_at IS NOT NULL AND finished_at < ?",
      )
      .run(all ? Number.MAX_SAFE_INTEGER : Date.now() - 30 * 86400_000).changes;
  }
}
