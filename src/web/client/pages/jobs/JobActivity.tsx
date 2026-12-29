import { useEffect, useState } from "react";
import type { JobActivityEvent, PipelineJob } from "../../../../pipeline/types";
import { useJobHistory } from "../../api/hooks";
import { Button } from "../../components/Button";
import { formatElapsed } from "./format";

function Timeline({ id }: { id: string }) {
  const [after, setAfter] = useState(0);
  const [events, setEvents] = useState<JobActivityEvent[]>([]);
  const query = useJobHistory(id, after);
  useEffect(() => {
    if (query.data)
      setEvents((previous) => [
        ...new Map(
          [...previous, ...query.data].map((event) => [event.sequence, event]),
        ).values(),
      ]);
  }, [query.data]);
  return (
    <div className="job-activity__timeline">
      {query.isLoading ? <p>Loading timeline…</p> : null}
      {query.isError ? (
        <p role="status">
          Timeline unavailable.{" "}
          <Button size="sm" variant="ghost" onClick={() => query.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      {!query.isLoading && !query.isError && events.length === 0 ? (
        <p>Progress history not recorded.</p>
      ) : null}
      <ol>
        {events.map((event) => (
          <li key={event.sequence}>
            <time dateTime={new Date(event.at).toISOString()}>
              {new Date(event.at).toLocaleString()}
            </time>
            {" · "}
            segment {event.segment} · {event.status} · {event.phase ?? "collection"} ·{" "}
            {event.actor} · {event.action}
            {event.failureCode ? ` · ${event.failureCode}` : ""}
            {event.remoteStep
              ? ` · ${event.remoteStep.conclusion ?? event.remoteStep.status}${event.remoteStep.startedAt !== null ? ` · started ${new Date(event.remoteStep.startedAt).toLocaleString()}` : ""}${event.remoteStep.completedAt !== null ? ` · finished ${new Date(event.remoteStep.completedAt).toLocaleString()}` : ""}`
              : ""}
            {event.source ? ` · ${event.source}` : ""}
            {` · ${event.counts.pages} pages${event.counts.chunks === undefined ? "" : ` · ${event.counts.chunks} chunks`}`}
            {event.relatedJobId ? ` · previous task ${event.relatedJobId}` : ""}
            {event.observationError ? " · step observation unavailable" : ""}
          </li>
        ))}
      </ol>
      {query.data?.length === 100 ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setAfter(events.at(-1)?.sequence ?? after)}
        >
          Load more
        </Button>
      ) : null}
    </div>
  );
}

/** Shows a persisted summary and loads its key timeline on expansion.
 * @param props Current task and the display clock.
 * @returns Summary with accessible, on-demand history.
 */
export function JobActivity({ job, now }: { job: PipelineJob; now: number }) {
  const [open, setOpen] = useState(false);
  const activity = job.activity;
  const terminal = ["completed", "failed", "cancelled"].includes(job.status);
  const elapsedUntil = terminal
    ? (job.finishedAt?.getTime() ?? activity?.observedAt ?? now)
    : now;
  const stalled =
    !terminal &&
    job.status === "running" &&
    activity?.actor === "server" &&
    !activity.waiting &&
    now - activity.lastProgressAt >= 300_000;
  return (
    <div className="job-activity">
      {activity ? (
        <>
          <div>
            {activity.actor} · {activity.action}
            {activity.failureCode ? ` · ${activity.failureCode}` : ""}
            {activity.remoteStep
              ? ` · ${activity.remoteStep.conclusion ?? activity.remoteStep.status}`
              : ""}
          </div>
          <div className="muted">
            Segment {activity.segment} ·{" "}
            {formatElapsed(Math.max(0, elapsedUntil - activity.segmentStartedAt))} · stage{" "}
            {formatElapsed(Math.max(0, elapsedUntil - activity.phaseStartedAt))} · action{" "}
            {formatElapsed(Math.max(0, elapsedUntil - activity.actionStartedAt))} · last
            progress {formatElapsed(Math.max(0, now - activity.lastProgressAt))} ago
          </div>
          <div className="muted">
            {activity.counts.pages} pages
            {activity.counts.total === undefined ? "" : ` of ${activity.counts.total}`}
            {activity.counts.indexed === undefined
              ? ""
              : ` · ${activity.counts.indexed} collected with content`}
            {activity.counts.chunks === undefined
              ? ""
              : ` · ${activity.counts.chunks} chunks indexed`}
            {activity.waiting ? " · waiting" : ""}
          </div>
          {activity.source ? (
            <div className="job-activity__source">{activity.source}</div>
          ) : null}
          {activity.remoteObservedAt ? (
            <div className="muted">
              GitHub last observed {new Date(activity.remoteObservedAt).toLocaleString()}
            </div>
          ) : null}
          {activity.observationError ? (
            <div role="status">
              GitHub step observation unavailable; showing the last confirmed action.
            </div>
          ) : null}
          {stalled ? (
            <div role="status">
              No visible business progress for 5 minutes. Execution continues.
            </div>
          ) : null}
        </>
      ) : (
        <div className="muted">Detailed progress not recorded.</div>
      )}
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>Progress timeline</summary>
        {open ? <Timeline id={job.id} /> : null}
      </details>
    </div>
  );
}
