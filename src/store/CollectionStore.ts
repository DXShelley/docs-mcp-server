import { randomUUID } from "node:crypto";
import { readlinkSync } from "node:fs";
import { hostname } from "node:os";
import type { Database } from "better-sqlite3";
import type {
  CollectionManifest,
  CollectionPhase,
  CollectionRequest,
} from "../pipeline/collection/types";
import type { CollectionFailure, ScrapeCompletion } from "../scraper/failures";
import { StoreError } from "./errors";
import type { VersionScraperOptions } from "./types";

function processNamespace(): string | null {
  if (process.platform !== "linux") return process.platform;
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return null;
  }
}

/**
 * Creates an opaque worker identity with its local process scope for crash recovery.
 * @returns A unique identity including the host, process namespace and PID.
 */
export function createCollectionWorkerIdentity(): string {
  return JSON.stringify([hostname(), processNamespace(), process.pid, randomUUID()]);
}

function workerHasExited(owner: string): boolean {
  try {
    const identity: unknown = JSON.parse(owner);
    if (
      !Array.isArray(identity) ||
      identity.length !== 4 ||
      identity[0] !== hostname() ||
      identity[1] === null ||
      identity[1] !== processNamespace() ||
      !Number.isSafeInteger(identity[2]) ||
      identity[2] <= 0
    )
      return false;
    try {
      process.kill(identity[2], 0);
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ESRCH";
    }
  } catch {
    // Legacy identities and unknown process scopes wait for normal lease expiry.
  }
  return false;
}

/** An execution token; every managed write checks all three fields and its expiry. */
export interface CollectionLease {
  jobId: string;
  owner: string;
  revision: number;
}

/** A remote attempt survives a lost dispatch response without guessing which run belongs to it. */
export interface CollectionAttempt {
  request: CollectionRequest;
  dispatchPending: boolean;
  runId?: number;
  runAttempt?: number;
  workflowId?: number;
  headSha?: string;
  startedAt?: number;
  finishedAt?: number;
  conclusion?: string;
}

/** A successful artifact retains its original request when a later job reuses it. */
export interface CollectionArtifact {
  repository: string;
  artifactId: number;
  workflowId: number;
  request: CollectionRequest;
  runId: number;
  runAttempt: number;
  headSha: string;
  producerVersion?: string;
  completedAt: number;
  expiresAt: number;
  localPath?: string;
}

/** Serializable checkpoints; local-only options stay private and never enter a remote request. */
export interface CollectionState {
  /** Automatic executions retain their original start deadline through takeover. */
  automatic?: boolean;
  candidateExpiresAt?: number;
  quality?: {
    fingerprint: string;
    pages: number;
    chars: number;
    previousPages: number;
    previousChars: number;
    blocked: boolean;
  };
  approvedFingerprint?: string;
  request: CollectionRequest;
  github?: { repository: string; ref: string };
  scraperOptions: VersionScraperOptions;
  refresh: boolean;
  /** Copy the published snapshot without refreshing its existing pages on restart. */
  append?: boolean;
  /** Staging is local-only when credentials or source policy prohibit runner dispatch. */
  localOnly?: boolean;
  phase: CollectionPhase;
  attempts: CollectionAttempt[];
  artifact?: CollectionArtifact;
  completion?: ScrapeCompletion;
  manifest?: CollectionManifest;
  staged?: boolean;
  failure?: CollectionFailure;
  /** Consecutive exhausted delivery retry rounds, retained across worker restarts. */
  deliveryFailures?: number;
  importProgress?: { pagesProcessed: number; pagesTotal: number; chunksIndexed: number };
  progress?: { pagesScraped: number; totalPages: number; pagesIndexed: number };
  cancellationReason?: "user" | "superseded" | "target-deleted";
  remoteCancellationPending?: boolean;
  warning?: string | null;
}

/** Durable job identity and fencing remain available after its target or display history disappears. */
export interface CollectionJobRecord {
  id: string;
  versionId: number | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  state: CollectionState;
  revision: number;
  owner: string | null;
  leaseUntil: number | null;
  cancelRequestedAt: number | null;
  invalidatedAt: number | null;
  publishedAt: number | null;
  hidden: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

/** A stale, cancelled or deleted execution cannot write or publish. */
export class CollectionLeaseError extends StoreError {
  constructor() {
    super("Collection execution no longer owns its target version.");
  }
}

const columns = `id, version_id AS versionId, status, state, revision, owner,
  lease_until AS leaseUntil, cancel_requested_at AS cancelRequestedAt,
  invalidated_at AS invalidatedAt, published_at AS publishedAt, hidden,
  created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
  updated_at AS updatedAt`;
type Row = Omit<CollectionJobRecord, "state" | "hidden"> & {
  state: string;
  hidden: number;
};
type StatePatch = Partial<
  Omit<CollectionState, "request" | "scraperOptions" | "refresh">
>;

function decode(row: Row): CollectionJobRecord {
  return {
    ...row,
    state: JSON.parse(row.state) as CollectionState,
    hidden: row.hidden !== 0,
  };
}

/** Persists managed jobs on the existing DocumentStore connection without touching published indexes. */
export class CollectionStore {
  /** @param db The connection opened and migrated by the owning store. */
  constructor(private readonly db: Database) {}

  /**
   * Records a request before any remote side effect; the active-version index rejects competing jobs.
   * @param versionId Claimed target version.
   * @param state Credential-free request and initial checkpoint.
   * @returns The newly queued record.
   */
  create(versionId: number, state: CollectionState): CollectionJobRecord {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO collection_jobs(id, version_id, status, state, created_at, updated_at)
      VALUES (?, ?, 'queued', ?, ?, ?)`)
      .run(
        state.request.jobId,
        versionId,
        JSON.stringify({ candidateExpiresAt: now + 7 * 86400_000, ...state }),
        now,
        now,
      );
    this.db
      .prepare(`DELETE FROM collection_pages WHERE job_id IN
      (SELECT id FROM collection_jobs WHERE version_id = ? AND id != ? AND status NOT IN ('queued', 'running')
       AND (owner IS NULL OR lease_until <= ?))`)
      .run(versionId, state.request.jobId, now);
    return this.required(state.request.jobId);
  }

  /** @param id Stable job ID. @returns Its persisted checkpoint, including hidden history. */
  get(id: string): CollectionJobRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${columns} FROM collection_jobs WHERE id = ?`)
      .get(id) as Row | undefined;
    return row ? decode(row) : undefined;
  }

  /** @param includeHidden Include records retained for cancellation and artifact reuse. @returns Persisted jobs. */
  list(includeHidden = false): CollectionJobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${columns} FROM collection_jobs ${includeHidden ? "" : "WHERE hidden = 0"} ORDER BY created_at, id`,
      )
      .all() as Row[];
    return rows.map(decode);
  }

  /** @param versionId Claimed target. @returns Its checkpoints, newest first, including reusable hidden history. */
  listByVersion(versionId: number): CollectionJobRecord[] {
    const rows = this.db
      .prepare(`SELECT ${columns} FROM collection_jobs
    WHERE version_id = ? ORDER BY created_at DESC, rowid DESC`)
      .all(versionId) as Row[];
    return rows.map(decode);
  }

  private required(id: string): CollectionJobRecord {
    const job = this.get(id);
    if (!job) throw new CollectionLeaseError();
    return job;
  }

  /**
   * Takes an unowned or expired execution with a new revision.
   * @param jobId Durable job ID.
   * @param owner Unique process/execution ID.
   * @param durationMs Lease duration.
   * @returns The new token, or null while another executor or terminal decision owns it.
   */
  acquire(jobId: string, owner: string, durationMs: number): CollectionLease | null {
    return this.db
      .transaction(() => {
        const now = Date.now();
        const result = this.db
          .prepare(`UPDATE collection_jobs SET owner = ?, lease_until = ?, revision = revision + 1,
        status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ? AND version_id IS NOT NULL AND status IN ('queued', 'running')
        AND cancel_requested_at IS NULL AND (owner IS NULL OR lease_until <= ?)`)
          .run(owner, now + durationMs, now, now, jobId, now);
        if (result.changes)
          this.db
            .prepare(`UPDATE versions SET status = 'running', updated_at = CURRENT_TIMESTAMP
          WHERE id = (SELECT version_id FROM collection_jobs WHERE id = ?)`)
            .run(jobId);
        return result.changes
          ? { jobId, owner, revision: this.required(jobId).revision }
          : null;
      })
      .immediate();
  }

  /** @param lease Current execution. @returns Its record, or throws before any stale write. */
  assertLease(lease: CollectionLease): CollectionJobRecord {
    const job = this.required(lease.jobId);
    const worker = this.db
      .prepare("SELECT owner, lease_until FROM collection_worker WHERE id = 1")
      .get() as { owner: string; lease_until: number } | undefined;
    if (
      job.owner !== lease.owner ||
      job.revision !== lease.revision ||
      job.leaseUntil === null ||
      job.leaseUntil <= Date.now() ||
      job.versionId === null ||
      job.cancelRequestedAt !== null ||
      !["queued", "running"].includes(job.status) ||
      (worker && (worker.owner !== lease.owner || worker.lease_until <= Date.now()))
    )
      throw new CollectionLeaseError();
    return job;
  }

  /**
   * Serializes a write with cancellation and takeover on the same SQLite connection.
   * @param lease Current execution.
   * @param write Synchronous staging or publication operation; never performs external I/O.
   * @returns The operation's result after commit.
   */
  transaction<T>(lease: CollectionLease, write: (job: CollectionJobRecord) => T): T {
    return this.db.transaction(() => write(this.assertLease(lease))).immediate();
  }

  /** @param lease Current execution. @param patch Changed checkpoint fields. @returns The committed record. */
  save(lease: CollectionLease, patch: StatePatch): CollectionJobRecord {
    return this.transaction(lease, (job) => {
      this.db
        .prepare("UPDATE collection_jobs SET state = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify({ ...job.state, ...patch }), Date.now(), job.id);
      return this.required(job.id);
    });
  }

  /** @param lease Current execution. @param durationMs Lease duration. @returns False if execution was fenced. */
  renew(lease: CollectionLease, durationMs: number): boolean {
    const now = Date.now();
    return (
      this.db
        .prepare(`UPDATE collection_jobs SET lease_until = ?, updated_at = ?
      WHERE id = ? AND owner = ? AND revision = ? AND lease_until > ?
      AND version_id IS NOT NULL AND cancel_requested_at IS NULL AND status = 'running'`)
        .run(now + durationMs, now, lease.jobId, lease.owner, lease.revision, now)
        .changes === 1
    );
  }

  /** @param lease Stopping execution. @returns Nothing; unfinished work remains recoverable. */
  release(lease: CollectionLease): void {
    this.db
      .prepare(`UPDATE collection_jobs SET owner = NULL, lease_until = NULL, revision = revision + 1
      WHERE id = ? AND owner = ? AND revision = ?`)
      .run(lease.jobId, lease.owner, lease.revision);
  }

  /**
   * Commits cancellation before an executor or GitHub is told to stop.
   * @param id Durable job ID.
   * @param reason Explicit user cancellation or replacement.
   * @returns The terminal record, or the completed publication when it committed first.
   */
  cancel(
    id: string,
    reason: "user" | "superseded" = "user",
  ): CollectionJobRecord | undefined {
    return this.db
      .transaction(() => {
        const job = this.get(id);
        if (!job || job.publishedAt !== null || job.cancelRequestedAt !== null)
          return job;
        const now = Date.now();
        this.db
          .prepare(`UPDATE collection_jobs SET status = 'cancelled', cancel_requested_at = ?,
        invalidated_at = ?, finished_at = ?, updated_at = ?, state = ?,
        owner = NULL, lease_until = NULL, revision = revision + 1 WHERE id = ?`)
          .run(
            now,
            reason === "superseded" ? now : null,
            now,
            now,
            JSON.stringify({
              ...job.state,
              cancellationReason: reason,
              remoteCancellationPending: job.state.attempts.some(
                (attempt) =>
                  attempt.dispatchPending || (attempt.runId && !attempt.conclusion),
              ),
            }),
            id,
          );
        if (["queued", "running"].includes(job.status))
          this.db
            .prepare(`UPDATE versions SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND NOT EXISTS (SELECT 1 FROM collection_jobs
          WHERE version_id = ? AND status IN ('queued', 'running'))`)
            .run(job.versionId, job.versionId);
        return this.required(id);
      })
      .immediate();
  }

  /** @param id Cancelled job whose remote runs have ended or accepted cancellation. @returns Nothing; never restores execution rights. */
  confirmRemoteCancellation(id: string): void {
    this.db
      .prepare(`UPDATE collection_jobs SET state = json_set(state, '$.remoteCancellationPending', json('false'))
    WHERE id = ? AND status = 'cancelled'`)
      .run(id);
  }

  /** @param lease Current execution. @param failure Sanitized terminal failure. @returns The failed checkpoint. */
  fail(lease: CollectionLease, failure: CollectionFailure): CollectionJobRecord {
    return this.transaction(lease, (job) => {
      const now = Date.now();
      this.db
        .prepare(`UPDATE collection_jobs SET status = 'failed', state = ?, finished_at = ?, updated_at = ?,
        owner = NULL, lease_until = NULL, revision = revision + 1 WHERE id = ?`)
        .run(JSON.stringify({ ...job.state, failure }), now, now, job.id);
      this.db
        .prepare(`UPDATE versions SET status = 'failed', error_message = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(failure.message, job.versionId);
      return this.required(job.id);
    });
  }

  /** @returns Nothing; display cleanup preserves artifacts, checkpoints and cancellation fences. */
  hideFinished(): void {
    this.db
      .prepare(
        "UPDATE collection_jobs SET hidden = 1 WHERE status NOT IN ('queued', 'running')",
      )
      .run();
  }

  /** @returns The number of terminal staging pages removed; durable identities and valid failed imports remain. */
  cleanStaging(): number {
    return this.db
      .prepare(`DELETE FROM collection_pages WHERE job_id IN (
      SELECT id FROM collection_jobs WHERE status NOT IN ('queued', 'running')
      AND (owner IS NULL OR lease_until <= ?)
      AND (status != 'failed' OR
        MIN(COALESCE(json_extract(state, '$.artifact.expiresAt'), 9223372036854775807),
            COALESCE(json_extract(state, '$.candidateExpiresAt'), created_at + 604800000)) <= ?
        OR EXISTS (SELECT 1 FROM collection_jobs newer WHERE newer.version_id = collection_jobs.version_id
          AND (newer.created_at > collection_jobs.created_at OR
            (newer.created_at = collection_jobs.created_at AND newer.rowid > collection_jobs.rowid)))))`)
      .run(Date.now(), Date.now()).changes;
  }

  /** @param owner Unique manager identity. @param durationMs Worker lease duration. @returns Whether this is the sole collection worker. */
  claimWorker(owner: string, durationMs: number): boolean {
    const current = this.db
      .prepare("SELECT owner FROM collection_worker WHERE id = 1")
      .get() as { owner: string } | undefined;
    const exitedOwner =
      current && current.owner !== owner && workerHasExited(current.owner)
        ? current.owner
        : null;
    return (
      this.db
        .prepare(`INSERT INTO collection_worker(id, owner, lease_until) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, lease_until = excluded.lease_until
        WHERE collection_worker.owner = excluded.owner OR collection_worker.lease_until <= ?
          OR collection_worker.owner = ?`)
        .run(owner, Date.now() + durationMs, Date.now(), exitedOwner).changes === 1
    );
  }

  /** @param owner Stopped manager's identity; other owners cannot be released. */
  releaseWorker(owner: string): void {
    this.db.prepare("DELETE FROM collection_worker WHERE owner = ?").run(owner);
  }

  /** @param id Failed candidate. @param fingerprint Exact quality assessment approved by the operator. @returns Requeued candidate. */
  approve(id: string, fingerprint: string): CollectionJobRecord {
    return this.db
      .transaction(() => {
        const job = this.required(id);
        if (
          job.status !== "failed" ||
          job.versionId === null ||
          job.cancelRequestedAt !== null ||
          job.state.failure?.code !== "SHRINKAGE" ||
          job.state.quality?.fingerprint !== fingerprint ||
          Math.min(
            job.state.candidateExpiresAt ?? job.createdAt + 7 * 86400_000,
            job.state.artifact?.expiresAt ?? Infinity,
          ) <= Date.now() ||
          !this.db.prepare("SELECT 1 FROM collection_pages WHERE job_id = ?").get(id) ||
          this.listByVersion(job.versionId)[0]?.id !== id
        )
          throw new StoreError(
            "Candidate changed, expired, or cannot be approved. Refresh and inspect it again.",
          );
        this.db
          .prepare(`UPDATE collection_jobs SET status = 'queued', owner = NULL, lease_until = NULL, started_at = NULL,
        state = ?, revision = revision + 1, finished_at = NULL, updated_at = ? WHERE id = ?`)
          .run(
            JSON.stringify({
              ...job.state,
              automatic: false,
              approvedFingerprint: fingerprint,
              phase: "publishing",
            }),
            Date.now(),
            id,
          );
        return this.required(id);
      })
      .immediate();
  }

  /** @param id Failed import with reusable local checkpoints. @param automatic Whether this is an automatic task retry. @returns Whether it was requeued. */
  retryImport(id: string, automatic: boolean): boolean {
    return this.db
      .transaction(() => {
        const job = this.get(id);
        if (
          job?.status !== "failed" ||
          !job.state.staged ||
          job.cancelRequestedAt !== null ||
          [
            "SHRINKAGE",
            "EMPTY_COLLECTION",
            "ARTIFACT_EXPIRED",
            "ARTIFACT_INVALID",
          ].includes(job.state.failure?.code ?? "") ||
          Math.min(
            job.state.candidateExpiresAt ?? job.createdAt + 7 * 86400_000,
            job.state.artifact?.expiresAt ?? Infinity,
          ) <= Date.now()
        )
          return false;
        this.db
          .prepare(`UPDATE collection_jobs SET status = 'queued', started_at = NULL, finished_at = NULL,
        state = ?, owner = NULL, lease_until = NULL, revision = revision + 1, updated_at = ? WHERE id = ?`)
          .run(
            JSON.stringify({ ...job.state, automatic, approvedFingerprint: undefined }),
            Date.now(),
            id,
          );
        return true;
      })
      .immediate();
  }
}
