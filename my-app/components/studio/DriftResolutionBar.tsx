"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, ConfirmDialog } from "@/components/ui";
import { CompareIcon } from "@/components/ui/icons";
import { useUser } from "@/hooks/useUser";
import { refusalMessage } from "@/lib/roles/permissions";
import { RecheckDriftButton, useDriftCheckRefusal } from "./RecheckDriftButton";
import { apiFetch } from "@/lib/ui/api-fetch";

/** The check mark on Acknowledge and on the Acknowledged pill. */
function AckCheck() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

type DriftState = "drifted" | "in_sync" | "unreachable" | "no_baseline";

/**
 * The drift resolution actions for one tracked schema. Every action is honest:
 *   • Author a migration — opens Compare with this live schema preloaded (the
 *     bridge to the existing author flow; no fabricated migration is created).
 *   • Re-baseline to live — POST /api/lineage/rebaseline behind a confirm; it
 *     accepts the current structure as the new expected snapshot. It sends the
 *     fingerprint of the differences on screen, and the route refuses when the
 *     live schema no longer shows those: the person agreed to the diff they
 *     read, not to whatever is live at the click.
 *   • Acknowledge — POST /api/lineage/acknowledge; records the drift as reviewed
 *     without changing the database.
 *   • Re-check — re-runs the drift check (shared RecheckDriftButton island).
 *
 * Every write has to make the hero and the diff above re-read, so `onDone` is
 * required rather than falling back to a router refresh — see
 * RecheckDriftButton, which this bar hands it straight through to.
 *
 * Re-baselining and acknowledging both need Drift tracking: Update, and the
 * re-check needs Run. A role without them sees the buttons off, and the
 * reasons once, under the bar.
 */
export function DriftResolutionBar({
  trackedSchemaId,
  state,
  compareHref,
  shownFingerprint = null,
  acknowledged = false,
  onDone,
}: {
  trackedSchemaId: number;
  state: DriftState;
  compareHref: string | null;
  /**
   * Which differences the screen is showing (from GET /api/lineage/drift).
   * Null when the caller shows no diff: the re-baseline is then not checked
   * against one.
   */
  shownFingerprint?: string | null;
  /**
   * True when the differences on screen were already acknowledged. The
   * Acknowledge button then gives way to a chip that says so, because a
   * button that looks the same after the press reads as a press that failed.
   */
  acknowledged?: boolean;
  /** Make the screen re-read after any of the writes below. */
  onDone: () => void;
}) {
  const [confirmRebaseline, setConfirmRebaseline] = useState(false);
  const [busy, setBusy] = useState<null | "rebaseline" | "acknowledge">(null);
  // The nested re-check button runs its own POST, so `busy` above cannot see it.
  // It reports in here instead, and every button in this bar reads `anyBusy`.
  // Without that the three writes overlapped freely on ONE schema: re-baseline
  // replaces the snapshot the re-check is comparing against, so starting both
  // left the recorded answer down to which request returned first — a schema
  // marked in sync with a "drifted" event filed a moment later, or an
  // acknowledgement pointing at an event the re-check had already replaced.
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { roleLabel, loading: sessionLoading, can } = useUser();
  // Both change how the schema is tracked: a new baseline, or a drift marked
  // as reviewed. Their routes ask for the same box.
  const resolveRefusal =
    sessionLoading || can("drift:update") ? null : refusalMessage(roleLabel, "drift:update");
  const checkRefusal = useDriftCheckRefusal();

  async function post(path: string, kind: "rebaseline" | "acknowledge") {
    // The buttons are off already. The route would refuse it too.
    if (resolveRefusal !== null) return;
    setBusy(kind);
    setError(null);
    try {
      const res = await apiFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only a re-baseline says which differences were on screen.
        body: JSON.stringify(
          kind === "rebaseline" && shownFingerprint !== null
            ? { trackedSchemaId, shownFingerprint }
            : { trackedSchemaId }
        ),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setError(data?.error ?? "Action failed.");
        // The live schema moved after the screen read it. Nothing was saved;
        // read it again so the differences on screen are the current ones.
        if (data?.code === "stale_view") onDone();
        return;
      }
      onDone();
    } catch {
      setError("Network error during the action.");
    } finally {
      setBusy(null);
    }
  }

  // Any write to this schema, from this bar or from the re-check inside it.
  const anyBusy = busy !== null || recheckBusy;

  // Resolution actions only make sense when the schema has actually drifted.
  const canResolve = state === "drifted";
  const recheckLabel = state === "in_sync" ? "Re-check" : "Check drift now";

  // Why buttons in this bar are off for this role. The resolve reason only
  // while those buttons are showing.
  const notes = [canResolve ? resolveRefusal : null, checkRefusal].filter(
    (note): note is string => note !== null
  );

  return (
    <div className="flex items-center gap-2 flex-wrap">
      {canResolve && compareHref && (
        <Link href={compareHref} className="btn btn-primary btn-sm">
          <CompareIcon size={13} /> Author a migration
        </Link>
      )}
      {canResolve && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setConfirmRebaseline(true)}
          disabled={anyBusy || resolveRefusal !== null}
          title={resolveRefusal ?? undefined}
        >
          {busy === "rebaseline" ? "Re-baselining…" : "Re-baseline to live"}
        </Button>
      )}
      {canResolve && acknowledged && (
        // Words about the drift, not a control: a status, so a screen reader
        // hears it once the drift is acknowledged. It takes no focus.
        // A green pill and not a button, so nobody tries to press it.
        <span
          className="dr-acked"
          role="status"
          title="This drift is marked as reviewed. Nothing in the database was changed."
        >
          <AckCheck /> Acknowledged
        </span>
      )}
      {canResolve && !acknowledged && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void post("/api/lineage/acknowledge", "acknowledge")}
          disabled={anyBusy || resolveRefusal !== null}
          title={resolveRefusal ?? undefined}
        >
          {busy === "acknowledge" ? (
            "Acknowledging…"
          ) : (
            <>
              <AckCheck /> Acknowledge
            </>
          )}
        </Button>
      )}

      <RecheckDriftButton
        trackedSchemaId={trackedSchemaId}
        variant="secondary"
        label={recheckLabel}
        onDone={onDone}
        disabled={busy !== null}
        onBusyChange={setRecheckBusy}
        explainRefusal={false}
      />

      {error && (
        <span className="text-[11.5px]" style={{ color: "var(--break)" }}>
          {error}
        </span>
      )}

      {/* Said once for the bar, on a line of its own, rather than beside
          each button it turns off. */}
      {notes.length > 0 && (
        <div className="basis-full space-y-0.5">
          {notes.map((note) => (
            <p key={note} className="help">
              {note}
            </p>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={confirmRebaseline}
        onClose={() => setConfirmRebaseline(false)}
        onConfirm={() => void post("/api/lineage/rebaseline", "rebaseline")}
        title="Re-baseline to the live schema?"
        description={
          <>
            This captures the live structure as a new lineage snapshot and marks the schema in
            sync. It does <b>not</b>{" "}
            revert anything. You&apos;re accepting the current structure as the
            new expected baseline.
          </>
        }
        confirmLabel="Re-baseline"
      />
    </div>
  );
}
