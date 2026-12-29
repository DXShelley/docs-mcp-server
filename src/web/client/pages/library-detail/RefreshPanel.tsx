import type { VersionSummary } from "../../../../store/types";
import { useConfigureRefresh } from "../../api/hooks";
import { trpc } from "../../api/trpc";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { useToast } from "../../components/Toast";
import { useReadOnly } from "../../hooks/useReadOnly";

/** @param props Active exact version. @returns Persistent freshness and policy controls. */
export function RefreshPanel({ version }: { version: VersionSummary }) {
  const change = useConfigureRefresh();
  const utils = trpc.useUtils();
  const toast = useToast();
  const readOnly = useReadOnly();
  const state = version.freshness;
  if (!state) return null;
  const when = (value: number | null) =>
    value === null ? "Not yet verified" : new Date(value).toLocaleString();
  const save = async (mode: "manual" | "tracking" | "fixed", resume = false) => {
    try {
      await change.mutateAsync({ ...version.ref, mode, resume });
      await utils.listLibraries.invalidate();
    } catch (error) {
      toast.error(
        "Refresh policy failed",
        error instanceof Error ? error.message : String(error),
      );
    }
  };
  return (
    <Card className="panel">
      <div className="panel__head">
        <h3>Freshness</h3>
      </div>
      <p role="status">
        {state.pausedReason
          ? `Paused: ${state.pausedReason}`
          : state.mode === "tracking"
            ? state.overdue
              ? "Overdue — published content remains available"
              : "Tracking source"
            : state.mode === "fixed"
              ? "Fixed version — manual updates"
              : "Manual updates"}
      </p>
      <div className="set-grid tight">
        <div className="k">Published</div>
        <div className="v">{when(state.publishedAt)}</div>
        <div className="k">Check started</div>
        <div className="v">{when(state.checkedAt)}</div>
        <div className="k">Source verified</div>
        <div className="v">{when(state.verifiedAt)}</div>
        <div className="k">Next attempt</div>
        <div className="v">
          {state.pausedReason || state.mode !== "tracking"
            ? "Not scheduled"
            : when(state.dueAt)}
        </div>
        <div className="k">Failed runs</div>
        <div className="v">
          {state.retryCount} · {state.lastError ?? "No error"}
        </div>
        <div className="k">Publication</div>
        <div className="v">
          <code>{state.batchId}</code>
        </div>
      </div>
      {readOnly ? null : (
        <div className="detail-actions">
          <label>
            Refresh policy{" "}
            <select
              aria-label="Refresh policy"
              value={state.mode}
              disabled={change.isPending}
              onChange={(event) => {
                void save(event.target.value as "manual" | "tracking" | "fixed");
              }}
            >
              <option value="manual">Manual</option>
              <option value="tracking">Track changes</option>
              <option value="fixed">Fixed history</option>
            </select>
          </label>
          {state.pausedReason ? (
            <Button
              size="sm"
              disabled={change.isPending}
              onClick={() => {
                void save(state.mode, true);
              }}
            >
              Resume automatic updates
            </Button>
          ) : null}
        </div>
      )}
    </Card>
  );
}
