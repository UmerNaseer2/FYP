// Small pure helpers for the Deploy page: sorting and naming scripts, short
// formatters, the version timeline status of a ledger entry, and the text an
// approval or a rehearsal is compared by. No React and no state in here.

import { compareVersions, versionKey, type LedgerEntry } from "@/lib/versions/script-status";
import { describeChangeType, type ScriptChangeType } from "@/lib/versions/change-type";
import { fingerprintBody } from "@/lib/deploy/approval-fingerprint";
import { listVersions, versionRange } from "@/lib/deploy/rollback-plan";
import type { TimelineStatus } from "@/lib/versions/timeline";
import { shortUtcDate } from "@/lib/ui/format-date";
import { countOf } from "@/lib/ui/plural";
import type { ChangeKind, GitHubScript, RevertedEntry, RollbackCheck, RunCell } from "./types";

// The change_type this page sends with a migration, to the apply route and to
// the approvals route: its stamp when it has one, its SQL's grade otherwise.
// The page's own risk reading (runRisk) is given the same value, so the boxes
// on this page and the server's checks read every migration the same way.
export function changeTypeSent(sql: string): ScriptChangeType {
  return describeChangeType(sql).recorded;
}

// Version comparison + the Applied/Pending ledger live in lib/versions/script-status so
// they can be unit-tested in isolation; compareVersions is imported above.
export function sortGitHubScriptsByVersion(scripts: GitHubScript[]): GitHubScript[] {
  return [...scripts].sort((a, b) => compareVersions(a.version, b.version));
}

// Stable unique key, must include schema_name because two schemas can hold the
// same script_name@version pair.
export function scriptKey(s: GitHubScript): string {
  return `${s.schema_name}@${s.script_name}@${s.version}`;
}

export function getSqlLineCount(sql: string): number {
  return sql.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

// The version bump a change kind implies, used for the "bump" summary.
export function bumpWord(kind: ChangeKind): "major" | "minor" | "patch" {
  if (kind === "breaking") return "major";
  if (kind === "additive") return "minor";
  return "patch";
}

// The COMMIT/ROLLBACK pre-flight check uses the SAME helper as the server apply
// route (lib/sql/guard), so the advisory warning here can never disagree with
// what the route actually rejects, including the dollar-quoted-body handling.

// "1 statement" / "4 statements": the count PostgreSQL reported for one script.
export function fmtStatements(n: number): string {
  return `${n} statement${n === 1 ? "" : "s"}`;
}

export function fmtSecs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

// Short, safe date for the ledger's applied rows: the UTC day, the same day
// the version timeline on this screen shows for the same row. Returns "" for a
// missing or unparseable timestamp rather than "Invalid Date".
export function fmtDate(iso: string | null): string {
  return shortUtcDate(iso);
}

// Applied / Pending / Skipped / Retired (the version ledger,
// lib/versions/script-status) → the "This database" status in the version
// timeline.
//
// - `current` is the version applied to the target ("v5.0.2"). A skipped
//   version's tooltip names it, so the reason it will not run is one hover
//   away.
// - `rolledBack` is the version's latest rollback, given only when it is not
//   applied now. The status then says when it was rolled back, so "Pending"
//   is not read as "never deployed". The status word stays Pending or
//   Skipped, because that word is what a deploy will do with it.
// - `pullWarned` says part of the registry could not be read. That is a
//   second reason an applied version can have no registry file.
export function ledgerStatus(
  entry: LedgerEntry,
  rolledBack: RevertedEntry | null,
  current: string,
  pullWarned: boolean
): TimelineStatus {
  if (entry.status === "applied") {
    if (entry.retired) {
      return {
        text: "Applied · retired",
        tone: "applied",
        title:
          "Applied to this database, and retired in GitHub. This database keeps it and can still roll it back. " +
          "Deploy no longer offers it to databases that have not run it.",
      };
    }
    if (entry.inRegistry) return { text: "Applied", tone: "applied" };
    return {
      text: "Applied · no registry file",
      tone: "applied",
      title: pullWarned
        ? "Applied to this database, but the registry has no file for it: applied directly, " +
          "replayed here by Version Sync, or its file could not be read (see the top of the page)."
        : "Applied to this database, but the registry has no file for it: applied directly, " +
          "or replayed here by Version Sync.",
    };
  }
  // " · rolled back 3 Sep 2026", or without the date when it is unreadable.
  const undone = rolledBack ? fmtDate(rolledBack.reverted_at) : "";
  const note = rolledBack ? ` · rolled back${undone ? ` ${undone}` : ""}` : "";
  if (entry.status === "retired") {
    return {
      text: `Retired${note}`,
      tone: "retired",
      title: rolledBack
        ? rolledBackTitle(rolledBack, "retired", current)
        : "Retired in GitHub, so Deploy no longer offers it to any database and the versions after it can run. " +
          "Its SQL stays in GitHub. To bring it back, delete its .retired.md note there.",
    };
  }
  if (entry.status === "pending") {
    return {
      text: `Pending${note}`,
      tone: "pending",
      title: rolledBack
        ? rolledBackTitle(rolledBack, "pending", current)
        : "Not applied to this database yet. A deploy that includes it runs it.",
    };
  }
  return {
    text: `Skipped${note}`,
    tone: "skipped",
    title: rolledBack
      ? rolledBackTitle(rolledBack, "skipped", current)
      : `Never applied, and below ${current}, the version applied to the target. ` +
        "Deploys only move forward, so this version will not run.",
  };
}

// The note above the version timeline that explains its Skipped rows: what
// happened, that a deploy will not run them, and how to still ship the change
// (the Script Editor saves a change as the family's next version, above the
// version applied to the target).
export function skippedNote(skipped: ReadonlyArray<string>, current: string): string {
  if (skipped.length === 1) {
    return (
      `Skipped: ${listVersions(skipped)} was never applied and is below ${current}, ` +
      `the version applied to the target. Deploys only move forward, so it will not run. ` +
      `If its change is still needed, save it in the Script Editor as a new version above ${current}.`
    );
  }
  return (
    `Skipped: ${listVersions(skipped)} were never applied and are below ${current}, ` +
    `the version applied to the target. Deploys only move forward, so they will not run. ` +
    `If their changes are still needed, save them in the Script Editor as new versions above ${current}.`
  );
}

// The note that names the versions retired in GitHub that this target has not
// run, so a version Deploy stops offering never disappears without a word.
export function retiredNote(retired: ReadonlyArray<string>): string {
  const many = retired.length > 1;
  return (
    `Retired: ${listVersions(retired)} ${many ? "were" : "was"} retired in GitHub, so Deploy no longer offers ` +
    `${many ? "them" : "it"} and the versions after ${many ? "them" : "it"} can run. To bring ${many ? "them" : "it"} ` +
    `back, delete ${many ? "their" : "its"} .retired.md note${many ? "s" : ""} in GitHub.`
  );
}

// Tooltip for "rolled back <date>" on a version that is not applied now: when
// it ran, when it was undone, and whether a deploy would run it again. A
// pending version is in the next deploy's list; a skipped one is below the
// target's version, and deploys only move forward; a retired one is set aside
// in GitHub.
export function rolledBackTitle(row: RevertedEntry, status: LedgerEntry["status"], current: string): string {
  const applied = fmtDate(row.applied_at);
  const undone = fmtDate(row.reverted_at);
  const history =
    (applied ? `Applied ${applied}, then rolled back` : "Rolled back") +
    (undone ? ` ${undone}` : "") +
    ", so it is not applied now.";
  if (status === "retired") return `${history} It is retired in GitHub, so a deploy will not run it again.`;
  return status === "pending"
    ? `${history} A deploy that includes it runs it again.`
    : `${history} It is below ${current}, the version applied to the target, so a deploy will not run it again.`;
}

// The text an approval of this batch is hashed from (lib/deploy/approval-fingerprint,
// the same text the server hashes). The rehearsal pin and the recovery bar
// compare these strings directly: equal text means the same scripts, in the
// same order, with the same SQL, so no hashing is needed to tell.
export function batchBody(scripts: ReadonlyArray<GitHubScript>): string {
  return fingerprintBody(
    scripts.map((s) => ({ scriptName: s.script_name, version: s.version, sqlContent: s.sql_content }))
  );
}

// How the selected batch differs from one that already ran (a rehearsal, or
// the run on screen), so the page can say why that run no longer speaks for
// the selection. null when it still does (the same body).
// - "nothing": nothing is selected now (a re-read found it all applied).
// - "scripts": the same versions, but the SQL changed (a re-pull).
// - "range":   a different set of versions.
export type SelectionChange = "nothing" | "range" | "scripts";
export function selectionChange(
  ranBody: string | null,
  ran: ReadonlyArray<GitHubScript>,
  selected: ReadonlyArray<GitHubScript>,
  selectedBody: string
): SelectionChange | null {
  if (ranBody !== null && ranBody === selectedBody) return null;
  if (selected.length === 0) return "nothing";
  const sameVersions =
    ran.length === selected.length &&
    ran.every((s, i) => versionKey(s.version) === versionKey(selected[i].version));
  return sameVersions ? "scripts" : "range";
}

// Names for two different runs of one family, so a sentence that sets them
// side by side never prints the same words twice. The range reads
// "v5.0.1 → v6.0.0". If the ranges read the same, the counts tell them apart
// ("(3)" and "(2)" when a version between them was added or removed). Failing
// that, every version is listed.
export function nameTwoRuns(ran: ReadonlyArray<string>, now: ReadonlyArray<string>): [string, string] {
  const a = versionRange(ran);
  const b = versionRange(now);
  if (a !== b) return [a, b];
  if (ran.length !== now.length) return [`${a} (${ran.length})`, `${b} (${now.length})`];
  return [listVersions(ran), listVersions(now)];
}

// The notes a run row shows for the warnings PostgreSQL sent while its version
// ran: one per warning, then a count of any the server did not list. A run
// with warnings still applied (or rehearsed); these say what it left undone.
type CellWarnings = Pick<RunCell, "warnings" | "moreWarnings"> | undefined;

export function warningNotes(cell: CellWarnings): { text: string; warn: boolean }[] {
  const notes = (cell?.warnings ?? []).map((text) => ({ text: `PostgreSQL warned: ${text}`, warn: true }));
  if ((cell?.moreWarnings ?? 0) > 0) {
    notes.push({
      text: `PostgreSQL sent ${countOf(cell?.moreWarnings ?? 0, "more warning")} for this version.`,
      warn: true,
    });
  }
  return notes;
}

/** How many warnings PostgreSQL sent for one version, listed or not. */
export function warningCount(cell: CellWarnings): number {
  return (cell?.warnings?.length ?? 0) + (cell?.moreWarnings ?? 0);
}

// The rollback check on one outcome of an apply answer, as a page reads it.
// Anything else counts as no answer, so a server without the check reads as
// a dry run that did not try the rollbacks.
//
// rollbackNote is the server's reason for a rollback it did not check, and
// rollbackWarnings is what PostgreSQL warned about while a rollback ran. Each
// is kept only beside the answer it belongs to.
export type RollbackCheckAnswer = {
  rollbackCheck?: RollbackCheck;
  rollbackError?: string;
  rollbackNote?: string;
  rollbackWarnings?: string[];
};

export function readRollbackCheck(outcome: unknown): RollbackCheckAnswer {
  const record =
    typeof outcome === "object" && outcome !== null ? (outcome as Record<string, unknown>) : {};
  const check = record.rollbackCheck;
  if (check !== "ok" && check !== "failed" && check !== "none" && check !== "not_checked") return {};
  const note = typeof record.rollbackNote === "string" ? record.rollbackNote.trim() : "";
  const warnings = Array.isArray(record.rollbackWarnings)
    ? record.rollbackWarnings.filter((warning): warning is string => typeof warning === "string" && warning.trim() !== "")
    : [];
  return {
    rollbackCheck: check,
    ...(check === "failed" && typeof record.rollbackError === "string"
      ? { rollbackError: record.rollbackError }
      : {}),
    ...(check === "not_checked" && note ? { rollbackNote: note } : {}),
    ...(check === "ok" && warnings.length > 0 ? { rollbackWarnings: warnings } : {}),
  };
}

// What to say about a rollback the dry run could not check, with the
// server's reason. A warning: nobody has seen this rollback work.
export function rollbackUncheckedText(versionLabel: string, note: string): string {
  return `The rollback of ${versionLabel} was not checked. ${note.trim()}`;
}

// What to say about a rollback that ran in the dry run with warnings from
// PostgreSQL. It ran, but "cleanly" would be the wrong word for it.
export function rollbackWarnedText(versionLabel: string, warnings: ReadonlyArray<string>): string {
  const said = warnings.map((warning) => warning.trim().replace(/[.\s]+$/, "")).join("; ");
  return (
    `The rollback of ${versionLabel} ran in the rehearsal, but PostgreSQL warned: ${said}. ` +
    `Expect the same when it is rolled back for real.`
  );
}

/** How one dry run's rollback checks went, for a screen that sums them up. */
export type RollbackSummary = {
  /** The first version whose rollback failed. */
  broken: { index: number; error?: string } | null;
  /** The first version whose rollback was not checked, with the reason. */
  unchecked: { index: number; note: string } | null;
  /** The first version whose rollback ran with warnings. */
  warned: { index: number; warnings: string[] } | null;
  /** True only when a rollback ran, and none failed, warned or went unchecked. */
  clean: boolean;
};

export function summarizeRollbackChecks(checks: ReadonlyArray<RollbackCheckAnswer>): RollbackSummary {
  let broken: RollbackSummary["broken"] = null;
  let unchecked: RollbackSummary["unchecked"] = null;
  let warned: RollbackSummary["warned"] = null;
  let ran = false;
  let skipped = false;
  checks.forEach((check, index) => {
    if (check.rollbackCheck === "ok") ran = true;
    if (check.rollbackCheck === "not_checked") skipped = true;
    if (!broken && check.rollbackCheck === "failed") broken = { index, error: check.rollbackError };
    if (!unchecked && check.rollbackNote) unchecked = { index, note: check.rollbackNote };
    if (!warned && check.rollbackWarnings?.length) warned = { index, warnings: check.rollbackWarnings };
  });
  return { broken, unchecked, warned, clean: ran && !skipped && !broken && !warned };
}

// What to say about a rollback that failed when the dry run tried it. A
// warning only: the dry run itself is still clean and the real run is open.
// `fixIn` names where the rollback can be changed ("Script Editor" on
// Deploy; Version Sync replays rollbacks it cannot change, so it passes its
// own ending).
export function rollbackFailedText(
  versionLabel: string,
  error: string | undefined,
  ending = "Fix it in Script Editor before the real run. The real run saves the rollback, and it can't be changed afterwards."
): string {
  const said = (error ?? "").trim().replace(/[.\s]+$/, "");
  return `The rollback of ${versionLabel} failed in the rehearsal${said ? `: ${said}` : ""}. ${ending}`;
}

// The note a dry run row shows for its rollback check. Nothing for a row
// that has no rollback: Pre-flight already says which versions carry none.
// "Ran cleanly" is said only of a rollback that ran with no warning.
export function rollbackCheckNotes(
  cell: Pick<RunCell, "rollbackCheck" | "rollbackError" | "rollbackNote" | "rollbackWarnings"> | undefined,
  versionLabel: string
): { text: string; warn: boolean }[] {
  if (cell?.rollbackCheck === "failed") {
    return [{ text: rollbackFailedText(versionLabel, cell.rollbackError), warn: true }];
  }
  if (cell?.rollbackCheck === "not_checked" && cell.rollbackNote) {
    return [{ text: rollbackUncheckedText(versionLabel, cell.rollbackNote), warn: true }];
  }
  if (cell?.rollbackCheck === "ok" && cell.rollbackWarnings?.length) {
    return [{ text: rollbackWarnedText(versionLabel, cell.rollbackWarnings), warn: true }];
  }
  if (cell?.rollbackCheck === "not_checked") {
    return [
      {
        text:
          `The rollback of ${versionLabel} was not tried. The rehearsal tries rollbacks newest first ` +
          `and stops at the first one that fails or is missing.`,
        warn: false,
      },
    ];
  }
  if (cell?.rollbackCheck === "ok") {
    return [{ text: `The rollback of ${versionLabel} also ran cleanly in the rehearsal.`, warn: false }];
  }
  return [];
}
