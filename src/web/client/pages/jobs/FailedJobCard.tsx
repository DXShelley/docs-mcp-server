/**
 * A single row in the "Needs attention" section: a failed job with its error
 * message and recovery actions. Matches the mockup's `.jobc.jobc--failed`.
 *
 * There is no per-job "dismiss" procedure in the API (only `clearCompletedJobs`,
 * which clears every finished job at once) — see the page-level "Clear
 * completed" button for that. This card intentionally has no per-job dismiss
 * action rather than faking one.
 */
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { Icon } from "../../components/Icon";
import { LibIcon } from "../../components/LibIcon";
import { Pill } from "../../components/Pill";
import {
  collectionPhaseLabel,
  collectionProgressText,
  formatRelative,
  jobPageCounts,
} from "./format";
import { JobActivity } from "./JobActivity";
import type { Job } from "./types";

export interface FailedJobCardProps {
  job: Job;
  now: number;
  /** Retries the job; omit, with `onEditAndRetry`, to leave both buttons out. */
  onRetry?: (job: Job) => void;
  onEditAndRetry?: (job: Job) => void;
  retryPending?: boolean;
  onApprove?: (job: Job) => void;
  approvePending?: boolean;
}

/**
 * @example
 * <FailedJobCard job={job} now={Date.now()} onRetry={retry} onEditAndRetry={editAndRetry} />
 */
export function FailedJobCard({
  job,
  now,
  onRetry,
  onEditAndRetry,
  retryPending = false,
  onApprove,
  approvePending = false,
}: FailedJobCardProps) {
  const { processed, expected, indexed } = jobPageCounts(job);
  const depth = job.progress?.depth;

  return (
    <div className="jobc jobc--failed">
      <div className="jobc__head">
        <Pill variant="err">failed</Pill>
        <LibIcon name={job.library} url={job.sourceUrl} />
        <span className="jobc__title">{job.library}</span>
        <Chip>{job.version || "unversioned"}</Chip>
        <div className="jobc__right">
          {onApprove && job.failure?.code === "SHRINKAGE" && job.quality ? (
            <Button
              size="sm"
              disabled={approvePending || (job.candidateExpiresAt ?? 0) <= now}
              onClick={() => onApprove(job)}
            >
              Approve this candidate
            </Button>
          ) : null}
          <span className="jobc__elapsed">{formatRelative(now, job.finishedAt)}</span>
          {onRetry ? (
            <Button
              variant="primary"
              size="sm"
              disabled={retryPending}
              onClick={() => onRetry(job)}
            >
              <Icon name="i-refresh" size="sm" />
              {job.failure?.code === "ARTIFACT_EXPIRED" ||
              job.failure?.code === "EMPTY_COLLECTION"
                ? "Collect again"
                : job.phase === "importing"
                  ? "Retry import"
                  : job.phase === "downloading" && job.failure?.stage !== "source"
                    ? "Retry download"
                    : "Retry"}
            </Button>
          ) : null}
          {onEditAndRetry ? (
            <Button variant="ghost" size="sm" onClick={() => onEditAndRetry(job)}>
              Edit &amp; retry
            </Button>
          ) : null}
        </div>
      </div>
      <div className="jobc__error">
        <span className="t">Error</span> —{" "}
        {job.failure?.message ??
          job.errorMessage ??
          job.error?.message ??
          "Unknown error"}
        {job.phase ? (
          <span className="m">
            {collectionPhaseLabel(job)} · {collectionProgressText(job)}
          </span>
        ) : (
          <span className="m">
            Failed at depth {depth ?? 0} ·{" "}
            {indexed !== null
              ? `${indexed.toLocaleString()} pages indexed`
              : "pages indexed unknown"}{" "}
            after {processed.toLocaleString()} of{" "}
            {expected ? expected.toLocaleString() : "?"} processed
          </span>
        )}
      </div>
      {job.warning ? (
        <div className="jobc__stats" role="status">
          {job.warning}
        </div>
      ) : null}
      {job.quality?.blocked ? (
        <p className="jobc__stats">
          Nonempty pages {job.quality.previousPages} → {job.quality.pages}; body
          characters {job.quality.previousChars} → {job.quality.chars}. Candidate expires{" "}
          {new Date(job.candidateExpiresAt ?? 0).toLocaleString()}.
        </p>
      ) : null}
      <JobActivity job={job} now={now} />
    </div>
  );
}
