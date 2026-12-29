import type { Database } from "better-sqlite3";
import type { CollectionFailure } from "../scraper/failures";
import type { RefreshStatus } from "./types";

const HOUR = 3600_000;
const RETRIES = [15 * 60_000, HOUR, 6 * HOUR];

/** Durable freshness policy; the collection worker alone schedules writes. */
export class RefreshStore {
  /** @param db The owning store's migrated connection. */
  constructor(private readonly db: Database) {}

  /** @param versionId Resolved target. @returns Public policy and publication metadata. */
  get(versionId: number): RefreshStatus {
    const row = this.db
      .prepare(`SELECT mode, batch_id AS batchId, published_at AS publishedAt,
      checked_at AS checkedAt, verified_at AS verifiedAt, queried_at AS queriedAt,
      next_attempt_at AS nextAttemptAt, retry_count AS retryCount,
      paused_reason AS pausedReason, last_error AS lastError FROM version_refresh WHERE version_id = ?`)
      .get(versionId) as Omit<RefreshStatus, "dueAt" | "overdue"> | undefined;
    if (!row) throw new Error("Refresh target no longer exists.");
    const active = row.queriedAt !== null && row.queriedAt >= Date.now() - 14 * 24 * HOUR;
    const dueAt =
      row.mode === "tracking"
        ? (row.nextAttemptAt ?? (row.checkedAt ?? 0) + (active ? 6 : 24) * HOUR)
        : null;
    return {
      ...row,
      dueAt,
      overdue:
        row.mode === "tracking" &&
        (row.verifiedAt === null ||
          Date.now() - row.verifiedAt > (active ? 24 : 7 * 24) * HOUR),
    };
  }

  /** @param versionId Resolved target. @param mode Explicit tracking policy. @param resume Clear a persisted pause only on explicit user action. */
  configure(versionId: number, mode: RefreshStatus["mode"], resume = false): void {
    this.db
      .prepare(`UPDATE version_refresh SET mode = ?,
      paused_reason = CASE WHEN ? THEN NULL ELSE paused_reason END,
      retry_count = CASE WHEN ? THEN 0 ELSE retry_count END,
      next_attempt_at = CASE WHEN ? THEN NULL ELSE next_attempt_at END WHERE version_id = ?`)
      .run(mode, Number(resume), Number(resume), Number(resume), versionId);
  }

  /** @param versionId Queried published target. */
  queried(versionId: number): void {
    this.db
      .prepare("UPDATE version_refresh SET queried_at = ? WHERE version_id = ?")
      .run(Date.now(), versionId);
  }

  /** @param versionId Target whose source check starts now. */
  checking(versionId: number): void {
    this.db
      .prepare("UPDATE version_refresh SET checked_at = ? WHERE version_id = ?")
      .run(Date.now(), versionId);
  }

  /** @param versionId Failed automatic target. @param failure Sanitized failure classification. */
  failed(versionId: number, failure: CollectionFailure): void {
    const row = this.get(versionId);
    if (row.pausedReason) return;
    const delay = failure.retryable ? RETRIES[row.retryCount] : undefined;
    this.db
      .prepare(`UPDATE version_refresh SET last_error = ?, retry_count = retry_count + 1,
      next_attempt_at = ?, paused_reason = ? WHERE version_id = ?`)
      .run(
        failure.code,
        delay === undefined ? null : Date.now() + delay,
        delay === undefined ? failure.code : null,
        versionId,
      );
  }

  /** @param versionId Target explicitly paused by an operator. @param reason Safe reason code. */
  pause(versionId: number, reason: string): void {
    this.db
      .prepare(
        "UPDATE version_refresh SET paused_reason = ?, next_attempt_at = NULL WHERE version_id = ?",
      )
      .run(reason, versionId);
  }

  /** @returns Due targets in oldest-check order; one is admitted per scheduler tick. */
  due(): Array<{ versionId: number; library: string; version: string }> {
    const rows = this.db
      .prepare(`SELECT v.id AS versionId, l.display_name AS library, COALESCE(v.name, '') AS version
      FROM version_refresh r JOIN versions v ON v.id = r.version_id JOIN libraries l ON l.id = v.library_id
      WHERE r.mode = 'tracking' AND r.paused_reason IS NULL
      AND v.source_url IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM collection_jobs j WHERE j.version_id = v.id AND j.status IN ('queued', 'running'))
      ORDER BY COALESCE(r.next_attempt_at, r.checked_at, 0), v.id`)
      .all() as Array<{ versionId: number; library: string; version: string }>;
    return rows.filter(
      (row) => (this.get(row.versionId).dueAt ?? Infinity) <= Date.now(),
    );
  }
}
