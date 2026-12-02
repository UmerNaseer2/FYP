"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { bestFromAnswer } from "@/lib/schema-default";
import Link from "next/link";
import { AskAdmin } from "@/components/studio/AskAdmin";
import { TargetPicker, TargetPickerPair } from "@/components/studio/TargetPicker";
import { ErrorNotice } from "@/components/ui/ErrorNotice";
import { StatusChip } from "@/components/ui/StatusChip";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal, Skeleton } from "@/components/ui";
import {
  VersionSyncIcon,
  ConnectionsIcon,
  AlertTriangleIcon,
  CheckIcon,
  RefreshIcon,
  InfoIcon,
} from "@/components/ui/icons";
import { HelpHint } from "@/components/ui/HelpHint";
import { PageHeader } from "@/components/studio/PageHeader";
import { RiskGate } from "@/components/studio/RiskGate";
import { ApprovalPanel, sha256Hex, type ApprovalRow } from "@/components/studio/ApprovalPanel";
import { VersionTimeline } from "@/components/studio/VersionTimeline";
import { ChangeLevelPill } from "@/components/studio/ChangeLevelPill";
import { useUser } from "@/hooks/useUser";
import { useOrgHref } from "@/hooks/useOrg";
import { REQUESTS_CHANGED_EVENT } from "@/lib/access-requests";
import { refusalMessage } from "@/lib/permissions";
import { canExecute, executeRefusal, toExecuteRole } from "@/lib/connection-access";
import {
  cutForwardOnly,
  diffLedgers,
  entryKey,
  headsByFamily,
  readReplayAnswer,
  type LedgerEntry,
  type ReplayAnswer,
  type ReplayOutcome,
} from "@/lib/version-sync";
import { describeRegistry, type RegistryNote } from "@/lib/registry-report";
import {
  displayVersion,
  ledgerTimelineEntries,
  mergeTimelines,
  outdatedSideOfEntries,
  versionTitle,
} from "@/lib/version-timeline";
import { analyseRunRisk, readScriptLevel, scriptLabel } from "@/lib/deploy-risk";
import { compareVersions } from "@/lib/script-status";
import { changeLevelWord, normalizeChangeLevel } from "@/lib/change-level";
import { EXECUTE_CANNOT_BE_READ, ROW_DESTROYING_NOT_BREAKING } from "@/lib/sql-guard";
import { fingerprintBody } from "@/lib/approval-fingerprint";
import { countOf } from "@/lib/plural";
import { utcStamp } from "@/lib/format-date";
import { apiFetch } from "@/lib/api-fetch";
import { VersionLine, type LineStep } from "./VersionLine";
import {
  readRollbackCheck,
  rollbackFailedText,
  rollbackUncheckedText,
  rollbackWarnedText,
  summarizeRollbackChecks,
} from "../deploy/helpers";
import "@/app/styles/atelier-versionsync.css";

// Version Sync (version replay). Pick a Source (ahead) and a Target (behind).
// The page compares their applied-script ledgers (lib/versions/sync) and shows:
//   - the versions the Target is missing and can still take, each with the SQL
//     the Source's ledger stored for it (read-only: it is history);
//   - the versions the Target lacks but is already past ("Cannot be replayed
//     forward"): a replay only moves forward, so none of those can run;
//   - the versions only the Target has (the schemas have diverged);
//   - both ledgers side by side, as a Source vs Target timeline.
// Each row's Run button and Run all open the replay check (ReplayDialog, at the
// bottom of this file): what the run risks, a dry run, the Target's last drift
// check, and an approval where one is needed. Confirming it sends the
// versions to /api/scripts/apply as ONE request, which runs them in ONE
// transaction. Every run stops before the first version the route would refuse
//, one with no stored SQL, or one that does not move its script group forward
//, so the screen never offers a run the server is certain to turn down.

type Connection = {
  id: number;
  name: string;
  host: string;
  database_name: string;
  /** Who may run migrations on it (lib/connections/access). */
  execute_role?: string | null;
};
type Phase = "idle" | "loading" | "error" | "ready";

// The UTC stamp every screen prints (utcStamp). A ledger value that isn't a
// timestamp is shown as it is rather than hidden.
const fmtDate = (iso: string) => utcStamp(iso) || iso;

/** Everything one side (Source or Target) needs: connection + schema + its ledger. */
function useLedgerSource() {
  const [connectionId, setConnectionId] = useState("");
  const [schema, setSchema] = useState("");
  const [schemas, setSchemas] = useState<string[]>([]);
  const [schemasLoading, setSchemasLoading] = useState(false);
  const [schemasError, setSchemasError] = useState("");
  const [entries, setEntries] = useState<LedgerEntry[] | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  // Counts presses of Try again on the schema list, so the list loads again.
  const [schemasRetry, setSchemasRetry] = useState(0);

  useEffect(() => {
    setSchemas([]);
    if (!connectionId) return;
    let active = true;
    setSchemasLoading(true);
    setSchemasError("");
    (async () => {
      try {
        const res = await apiFetch(`/api/scripts/schemas?connectionId=${connectionId}`, { cache: "no-store" });
        const data = await res.json();
        if (!active) return;
        if (Array.isArray(data?.schemas)) {
          const list: string[] = data.schemas;
          setSchemas(list);
          // Nothing chosen yet takes the best default (a schema with tables
          // this login can use), the way the Visualizer and Deploy do.
          setSchema((current) => (current !== "" && list.includes(current) ? current : bestFromAnswer(list, data.ranked)));
        } else {
          setSchemasError(data?.error ?? "Could not load schemas.");
        }
      } catch {
        if (active) setSchemasError("Could not load schemas. Is the database reachable?");
      } finally {
        if (active) setSchemasLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [connectionId, schemasRetry]);

  useEffect(() => {
    setEntries(null);
    setError("");
    if (!connectionId || !schema) {
      setPhase("idle");
      return;
    }
    let active = true;
    setPhase("loading");
    (async () => {
      try {
        const res = await apiFetch(
          `/api/versionsync/ledger?connectionId=${encodeURIComponent(connectionId)}&schema=${encodeURIComponent(schema)}`,
          { cache: "no-store" },
        );
        const data = await res.json();
        if (!active) return;
        if (res.ok) {
          setEntries(Array.isArray(data.entries) ? data.entries : []);
          setPhase("ready");
        } else {
          setError(data?.error ?? "Could not read the ledger.");
          setPhase("error");
        }
      } catch {
        if (active) {
          setError("Could not reach the server. Try again.");
          setPhase("error");
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [connectionId, schema, retry]);

  return {
    connectionId, setConnectionId, schema, setSchema,
    schemas, schemasLoading, schemasError,
    retrySchemas: () => setSchemasRetry((n) => n + 1),
    entries, phase, error, retry: () => setRetry((n) => n + 1),
    // Optimistically mark a version as now-applied (after a successful replay),
    // so the diff/timeline update instantly without a re-fetch + loading flash.
    appendEntry: (e: LedgerEntry) => setEntries((prev) => (prev ? [...prev, e] : [e])),
  };
}

type Side = ReturnType<typeof useLedgerSource>;

/** How far a replay of some versions, in order, gets before the apply route would refuse one. */
type Reach = {
  /** The leading versions that can run. */
  runnable: LedgerEntry[];
  /** The first version the route would refuse, or null when every one can run. */
  stoppedBefore: LedgerEntry | null;
  reason: "no-sql" | "out-of-order" | "retired" | null;
  /** For "out-of-order": the version it would have had to be above. */
  blockedBy: string | null;
};

/**
 * Cut a replay before the first version the apply route would refuse.
 *
 * Three things stop a run, and the route refuses the WHOLE run for any one:
 *   - "no-sql": the Source applied the version before this tool stored the SQL
 *     it ran, so there is nothing to send (the route refuses blank SQL);
 *   - "out-of-order": the version does not move its script group forward
 *     (cutForwardOnly in lib/versions/sync, which follows the route's rule);
 *   - "retired": the version has a retired note in the Target's registry
 *     folder, and a retired version is never run on a database.
 * Whichever comes first in the list is the one the run stops before.
 */
function reachOf(entries: LedgerEntry[], targetEntries: LedgerEntry[], isRetired: IsRetired): Reach {
  const cut = cutForwardOnly(entries, targetEntries);
  const gap = cut.runnable.findIndex((e) => !e.hasSql || isRetired(e));
  if (gap === -1) return cut;
  return {
    runnable: cut.runnable.slice(0, gap),
    stoppedBefore: cut.runnable[gap],
    reason: cut.runnable[gap].hasSql ? "retired" : "no-sql",
    blockedBy: null,
  };
}

/** True for a version the Target's registry folder marks as retired. */
type IsRetired = (entry: LedgerEntry) => boolean;

/** One retired version in the registry, as /api/github/pull lists it. */
type RetiredScript = { database: string; schema: string; scriptName: string; version: string };

/**
 * The retired versions in the GitHub registry, read from the same list Deploy
 * reads (/api/github/pull). `key` says which pair they are read for, so a new
 * pick or a re-read asks again. When the list cannot be read (GitHub is not
 * set up, or did not answer) this is empty and nothing is marked: the apply
 * route makes the same check and refuses a retired version by itself.
 */
function useRetiredScripts(key: string): RetiredScript[] {
  const [retired, setRetired] = useState<RetiredScript[]>([]);
  useEffect(() => {
    if (!key) return;
    let active = true;
    (async () => {
      let found: RetiredScript[] = [];
      try {
        const res = await apiFetch("/api/github/pull", { cache: "no-store" });
        const data = res.ok ? ((await res.json()) as { scripts?: unknown }) : null;
        const scripts = Array.isArray(data?.scripts) ? (data.scripts as Array<Record<string, unknown>>) : [];
        found = scripts
          .filter((script) => script && script.retired === true)
          .map((script) => ({
            database: String(script.database_name ?? ""),
            schema: String(script.schema_name ?? ""),
            scriptName: String(script.script_name ?? ""),
            version: String(script.version ?? ""),
          }));
      } catch {
        found = [];
      }
      if (active) setRetired(found);
    })();
    return () => {
      active = false;
    };
  }, [key]);
  return retired;
}

/** Why a run stops before `reach.stoppedBefore`, as one sentence ("" when it does not stop). */
function stopSentence(reach: Reach): string {
  const stop = reach.stoppedBefore;
  if (!stop) return "";
  const label = scriptLabel(stop.scriptName, stop.version);
  if (reach.reason === "no-sql") {
    return `${label} was applied to the Source before this tool stored the SQL it ran, so there is nothing to replay for it.`;
  }
  if (reach.reason === "retired") {
    return `${label} is retired in the GitHub registry, and a retired version can't be run on a database.`;
  }
  // For a missing version blockedBy is always a version earlier in the same
  // list (the list only holds versions above the Target's head), which is why
  // this can say the Source applied it first.
  const before = scriptLabel(stop.scriptName, reach.blockedBy ?? "");
  return (
    `The Source applied ${label} after ${before}, and ${label} is not above it, ` +
    `so the server would refuse it: a replay only moves forward.`
  );
}

/**
 * Send versions to the apply route as ONE run, which it applies in ONE
 * transaction: every version in it applies, or none does.
 *
 * The answer is read by readReplayAnswer (lib/versions/sync), which reads a
 * failure with readApplyFailure (lib/deploy/apply-failure), the same reading Deploy
 * uses:
 *   refused      a 4xx other than 422: the route turned the run away and none
 *                of its versions were applied;
 *   not-started  a 5xx the route marks nothingRan: it stopped before its
 *                first write, so nothing ran;
 *   rolled-back  the run reached its transaction and did not commit;
 *   unknown      nothing here saw how it ended.
 * A `results` list in the answer says nothing about which: the route's ledger
 * refusals (409) list the run's scripts too, and reading "has results" as
 * "rolled back" used to turn those refusals into "Replay failed".
 */
async function sendReplay({
  connectionId,
  schemaName,
  sourceSchema,
  entries,
  dryRun,
}: {
  connectionId: string;
  schemaName: string;
  sourceSchema: string;
  entries: LedgerEntry[];
  dryRun: boolean;
}): Promise<ReplayOutcome & { brokenRollback?: BrokenRollback | null; rollbackToRead?: string | null }> {
  let res: Response;
  try {
    res = await apiFetch("/api/scripts/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        connectionId: Number(connectionId),
        schemaName,
        dryRun,
        scripts: entries.map((e) => ({
          script_name: e.scriptName,
          version: e.version,
          sql_content: e.sqlContent ?? "",
          // Carried across so the replayed version is revertable on the
          // Target too, not just on the Source it came from.
          down_sql: e.downSql ?? undefined,
          change_type: e.changeType,
          // The Source's own words for the version. Without them the apply
          // route titles the Target's row with the bare version number.
          title: e.title ?? undefined,
          description: e.description ?? undefined,
          source_ref: `version-sync: replayed from ${sourceSchema}`,
        })),
      }),
    });
  } catch {
    return readReplayAnswer(null, null);
  }

  // Read the body as text first: a proxy error or a Next.js error page is
  // HTML, and letting res.json() throw would report "could not reach the
  // server" about a request that reached it.
  let data: ReplayAnswer | null = null;
  try {
    const parsed: unknown = JSON.parse(await res.text());
    data = parsed !== null && typeof parsed === "object" ? (parsed as ReplayAnswer) : null;
  } catch {
    data = null;
  }
  const outcome = readReplayAnswer(res.status, data);
  // A clean dry run also tried each version's rollback. One that failed is a
  // warning beside the clean result, not a failure of the dry run.
  return dryRun && outcome.ok
    ? { ...outcome, brokenRollback: firstBrokenRollback(data), rollbackToRead: rollbackToRead(data) }
    : outcome;
}

/** A version whose rollback failed when the dry run tried it. */
type BrokenRollback = { label: string; error?: string };

/**
 * The newest version whose rollback failed in a dry run, if any. The apply
 * route tries rollbacks newest first and stops at the first failure, so there
 * is at most one.
 */
function firstBrokenRollback(answer: ReplayAnswer | null): BrokenRollback | null {
  const results = Array.isArray(answer?.results) ? (answer.results as unknown[]) : [];
  for (const result of results) {
    const check = readRollbackCheck(result);
    if (check.rollbackCheck !== "failed") continue;
    const row = result as { script_name?: unknown; version?: unknown };
    const name = typeof row.script_name === "string" ? row.script_name : "";
    const version = typeof row.version === "string" ? row.version : "";
    return { label: scriptLabel(name, version), error: check.rollbackError };
  }
  return null;
}

/**
 * What else a clean dry run has to say about the rollbacks it tried: one it
 * could not check, or one that ran with warnings from PostgreSQL. Null when
 * there is nothing to add.
 */
function rollbackToRead(answer: ReplayAnswer | null): string | null {
  const results = Array.isArray(answer?.results) ? (answer.results as unknown[]) : [];
  const labelOf = (index: number) => {
    const row = (results[index] ?? {}) as { script_name?: unknown; version?: unknown };
    return scriptLabel(
      typeof row.script_name === "string" ? row.script_name : "",
      typeof row.version === "string" ? row.version : ""
    );
  };
  const summary = summarizeRollbackChecks(results.map(readRollbackCheck));
  const lines: string[] = [];
  if (summary.unchecked) lines.push(rollbackUncheckedText(labelOf(summary.unchecked.index), summary.unchecked.note));
  if (summary.warned) lines.push(rollbackWarnedText(labelOf(summary.warned.index), summary.warned.warnings));
  return lines.length > 0 ? lines.join(" ") : null;
}

/**
 * A saved connection and schema, named so two databases with the same schema
 * name cannot be mixed up: "Staging, public". Just the schema when the
 * connection's name is not known.
 */
function placeName(connectionName: string, schema: string): string {
  return connectionName ? `${connectionName}, ${schema}` : schema;
}

/** What a failed replay's banner says. Every one offers to read the Target's ledger again. */
type ApplyError = {
  title: string;
  detail: string;
};

/** Ledger entries as the risk checks read them: the same fields the apply route is sent. */
function riskScriptsOf(entries: ReadonlyArray<LedgerEntry>) {
  return entries.map((e) => ({
    scriptName: e.scriptName,
    version: e.version,
    sqlContent: e.sqlContent ?? "",
    changeType: e.changeType,
  }));
}

export default function VersionSyncPage() {
  const orgPath = useOrgHref();
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  const [connectionsFailed, setConnectionsFailed] = useState(false);

  const source = useLedgerSource();
  const target = useLedgerSource();

  // Deploy's Verify step links here with the database it just deployed to
  // (?source=<connection id>&sourceSchema=<schema>), so it arrives picked as
  // the Source. Read once, from the address, when the page opens.
  const { setConnectionId: setSourceConnection, setSchema: setSourceSchema } = source;
  useEffect(() => {
    const asked = new URLSearchParams(window.location.search);
    const connection = asked.get("source") ?? "";
    if (!/^\d+$/.test(connection)) return;
    setSourceConnection(connection);
    const schemaName = asked.get("sourceSchema") ?? "";
    if (schemaName) setSourceSchema(schemaName);
  }, [setSourceConnection, setSourceSchema]);

  // A replay writes to the Target through the same route Deploy uses, so it
  // follows the same rules: "Deploy: Run" and the connection's "who may run".
  // Somebody without them can still ask an Admin to approve one exact replay.
  const { roleLabel, isAdmin, can, loading: sessionLoading } = useUser();

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await apiFetch("/api/connections", { cache: "no-store" });
        // "No connections" is a different answer from "could not read them";
        // only the first one is fixed by visiting the Connections page.
        const data = res.ok ? await res.json() : null;
        if (!active) return;
        if (Array.isArray(data)) setConnections(data);
        else setConnectionsFailed(true);
      } catch {
        if (active) setConnectionsFailed(true);
      } finally {
        if (active) setConnectionsLoaded(true);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const diff = useMemo(() => {
    if (source.entries === null || target.entries === null) return null;
    return diffLedgers(source.entries, target.entries);
  }, [source.entries, target.entries]);

  const targetConnection = connections.find((c) => String(c.id) === target.connectionId) ?? null;
  const targetDatabase = targetConnection?.database_name ?? "";

  // The versions retired in the Target's registry folder. A replay writes to
  // the Target, so its folder is the one the apply route checks.
  const [retiredTry, setRetiredTry] = useState(0);
  const retiredScripts = useRetiredScripts(
    target.connectionId && target.schema ? `${target.connectionId} ${target.schema} ${retiredTry}` : "",
  );
  const isRetired = useMemo<IsRetired>(() => {
    const here = retiredScripts.filter((r) => r.database === targetDatabase && r.schema === target.schema);
    return (entry) =>
      here.some((r) => r.scriptName === entry.scriptName && compareVersions(r.version, entry.version) === 0);
  }, [retiredScripts, targetDatabase, target.schema]);

  // How far a run down the missing list can get before the apply route would
  // refuse a version (reachOf). Run buttons are offered only on rows it reaches.
  const reach = useMemo(() => {
    if (diff === null || target.entries === null) return null;
    return reachOf(diff.missing, target.entries, isRetired);
  }, [diff, target.entries, isRetired]);
  // The Target as sentences name it: the saved connection, then the schema.
  const targetPlace = placeName(targetConnection?.name ?? "", target.schema);
  // Who may replay onto the Target. A role that may not run here by itself
  // gets the Run buttons too, and the check then asks an Admin to approve that
  // exact replay (askToRun). Only a read-only connection has nothing to press.
  const targetExecuteRole = toExecuteRole(targetConnection?.execute_role);
  const mayRunHere = canExecute({ isAdmin, mayDeploy: can("deploy:run") }, targetExecuteRole);
  const askToRun = !sessionLoading && !mayRunHere && targetExecuteRole !== "none";
  const mayRun = mayRunHere || askToRun;
  const runRefusal =
    targetExecuteRole === "none" && targetConnection
      ? executeRefusal(targetConnection.name, roleLabel, targetExecuteRole)
      : refusalMessage(roleLabel, "deploy:run");

  // More than one script group? Then a version is named with its group.
  const multiFamily = useMemo(
    () => new Set((source.entries ?? []).map((e) => e.scriptName)).size > 1,
    [source.entries],
  );

  function swap() {
    const sc = source.connectionId, ss = source.schema;
    source.setConnectionId(target.connectionId);
    source.setSchema(target.schema);
    target.setConnectionId(sc);
    target.setSchema(ss);
  }

  // ── Replay ────────────────────────────────────────────────────────────────
  // The versions the replay check is open for (null = closed).
  const [pendingRun, setPendingRun] = useState<LedgerEntry[] | null>(null);
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState("");
  const [applyError, setApplyError] = useState<ApplyError | null>(null);
  const [applyDone, setApplyDone] = useState("");
  // What the apply route recorded in GitHub for the last replay (spec 07,
  // automatically push approved scripts). Null when there is nothing to say:
  // GitHub not configured, or the Target's registry already had the file.
  const [registryNote, setRegistryNote] = useState<RegistryNote | null>(null);

  // Open the replay check for these versions. The buttons only offer runs that
  // reach their last version, so this refusal only shows if the ledgers moved
  // under the list; it is here so a run the route would refuse is never sent.
  function requestApply(entries: LedgerEntry[]) {
    if (entries.length === 0 || target.entries === null) return;
    const check = reachOf(entries, target.entries, isRetired);
    if (check.stoppedBefore) {
      setApplyDone("");
      setRegistryNote(null);
      setApplyError({ title: "Replay did not start. Nothing ran", detail: stopSentence(check) });
      return;
    }
    setApplyError(null);
    setApplyDone("");
    setRegistryNote(null);
    setPendingRun(entries);
  }

  // Replay the versions onto the Target in ONE request, which the apply route
  // runs in ONE transaction. All of them or none: a replay that failed halfway
  // used to leave the earlier versions applied and the Target stranded
  // mid-chain, which is the exact state Version Sync exists to get a schema
  // out of.
  async function runEntries(entries: LedgerEntry[]) {
    setApplying(true);
    setApplyError(null);
    setApplyDone("");
    setRegistryNote(null);
    setProgress(
      entries.length === 1
        ? `Replaying ${scriptLabel(entries[0].scriptName, entries[0].version)} onto ${targetPlace}…`
        : `Replaying ${entries.length} versions onto ${targetPlace} in one transaction…`,
    );

    const result = await sendReplay({
      connectionId: target.connectionId,
      schemaName: target.schema,
      sourceSchema: source.schema,
      entries,
      dryRun: false,
    });
    setProgress("");
    setApplying(false);
    // However it ended, it may have spent an approval, which the number on the rail counts.
    window.dispatchEvent(new Event(REQUESTS_CHANGED_EVENT));

    if (!result.ok) {
      if (result.failure === "refused") {
        // "None of its versions", not "nothing ran": the route's last
        // forward-only check runs under its locks, after a real run has
        // committed the enum values it adds, and answers 409 too. Its error
        // names the enum values that stay.
        setApplyError({ title: "Replay refused. None of its versions were applied", detail: result.error });
      } else if (result.failure === "not-started") {
        // A 5xx the route marks nothingRan: it stopped before its first write.
        setApplyError({ title: "Replay did not start. Nothing ran", detail: result.error });
      } else if (result.failure === "rolled-back") {
        // The one part of a run that can outlive its rollback.
        const enumNote =
          analyseRunRisk(riskScriptsOf(entries)).enumAdditions.length > 0
            ? " Any enum value the run added before its transaction opened stays: PostgreSQL has no statement that removes one."
            : "";
        setApplyError({
          title: "Replay failed. None of its versions were applied",
          detail: result.error + enumNote,
        });
      } else {
        setApplyError({
          title: "Replay result not known",
          detail:
            `${result.error} Nothing here saw how the run ended. ` +
            `Read the Target's ledger again before you run anything else.`,
        });
      }
      return;
    }

    // Mark the versions applied here, as the route recorded them (trimmed
    // version, graded change type), so the list and timeline update without a
    // re-read and a loading flash.
    const appliedAt = new Date().toISOString();
    for (const e of entries) {
      target.appendEntry({
        ...e,
        version: e.version.trim(),
        changeType: readScriptLevel({ sqlContent: e.sqlContent ?? "", changeType: e.changeType }).stored,
        appliedAt,
      });
    }
    setApplyDone(`Replayed ${countOf(entries.length, "version")} onto ${targetPlace}.`);
    // A replayed version's SQL came from the Source's ledger, so the Target's
    // registry folder had no file for it until the apply route wrote one. This
    // is the case spec 07's automatic push exists for, so say plainly what
    // reached GitHub, and what did not.
    const note = describeRegistry(result.registry);
    setRegistryNote(note.saved || note.problem ? note : null);
  }

  // Clear any apply feedback when the Source/Target selection changes, so a
  // stale "Replayed N versions" / error banner never lingers over a new pair.
  useEffect(() => {
    setApplyDone("");
    setRegistryNote(null);
    setApplyError(null);
    setProgress("");
  }, [source.connectionId, source.schema, target.connectionId, target.schema]);

  const noConnections = connectionsLoaded && connections.length === 0;
  /** A connection's name, for an error that should say which one it is about. */
  const nameOf = (id: string) => connections.find((c) => String(c.id) === id)?.name ?? null;
  const bothPicked = !!(source.connectionId && source.schema && target.connectionId && target.schema);
  const sameTarget =
    bothPicked && source.connectionId === target.connectionId && source.schema === target.schema;
  const anyError = source.phase === "error" || target.phase === "error";
  const bothReady = source.phase === "ready" && target.phase === "ready";

  return (
    <div className="vs-page">
      <PageHeader page="/versionsync" />

      {noConnections ? (
        connectionsFailed ? (
          <EmptyState
            tone="break"
            icon={<VersionSyncIcon size={22} />}
            title="Could not load your connections"
            description="The saved connections could not be read just now. Reload the page to try again."
          />
        ) : (
          <EmptyState
            icon={<VersionSyncIcon size={22} />}
            title="Add a connection first"
            description="Version Sync reads two saved PostgreSQL connections' applied-script ledgers."
            actions={
              <Link href={orgPath("/connections")} className="btn btn-primary btn-sm">
                <ConnectionsIcon size={14} /> Go to Connections
              </Link>
            }
          />
        )
      ) : (
        <div className="vs-stack">
          {/* ---- Source and Target pickers ---- */}
          {/* The same picker as on Compare and Deploy. Locked while a replay
              runs: the run's banner and the ledgers it updates belong to the
              pair it was started on. */}
          <div className="vs-pick" data-tour="sync-pickers">
            {!connectionsLoaded ? (
              <Skeleton width="100%" height={78} radius={12} />
            ) : (
              <TargetPickerPair
                source={<SidePicker side={source} label="Source" hint="ahead" connections={connections} locked={applying} />}
                between={
                  <button
                    type="button"
                    className="vs-swap"
                    data-tour="sync-swap"
                    title="Swap Source and Target"
                    aria-label="Swap source and target"
                    disabled={applying}
                    onClick={swap}
                  >
                    <VersionSyncIcon size={16} />
                  </button>
                }
                target={<SidePicker side={target} label="Target" hint="catch up" connections={connections} locked={applying} />}
                error={
                  sameTarget ? "Source and Target are the same schema. Pick a different Target." : null
                }
              />
            )}
          </div>

          {/* ── Result ───────────────────────────────────────────────────── */}
          <div className="vs-stack">
            {!bothPicked ? (
              <div className="card vs-blank">
                <EmptyState
                  icon={<VersionSyncIcon size={22} />}
                  title="Pick a Source and a Target"
                  description="Choose both schemas above and we'll show the versions the Target is missing."
                />
              </div>
            ) : anyError ? (
              // One notice per side that failed. It names the connection and
              // says what to press: enter the password again, or try again.
              <div className="vs-stack">
                {source.phase === "error" && (
                  <ErrorNotice
                    error={source.error}
                    connectionName={nameOf(source.connectionId)}
                    connectionId={source.connectionId}
                    onRetry={source.retry}
                  />
                )}
                {target.phase === "error" && (
                  <ErrorNotice
                    error={target.error}
                    connectionName={nameOf(target.connectionId)}
                    connectionId={target.connectionId}
                    onRetry={target.retry}
                  />
                )}
              </div>
            ) : !bothReady ? (
              <div className="card vs-wait">
                <Skeleton width="40%" height={16} />
                <Skeleton width="100%" height={44} radius={10} />
                <Skeleton width="70%" height={14} />
                <p className="vs-hint" role="status">Reading both ledgers…</p>
              </div>
            ) : diff && reach ? (
              <>
                <Result
                  diff={diff}
                  source={source}
                  target={target}
                  reach={reach}
                  isRetired={isRetired}
                  multiFamily={multiFamily}
                  apply={{
                    applying,
                    progress,
                    error: applyError,
                    done: applyDone,
                    registry: registryNote,
                    onRun: requestApply,
                    onReread: () => {
                      setApplyError(null);
                      target.retry();
                      // A refusal can also mean a version was retired since.
                      setRetiredTry((n) => n + 1);
                    },
                    mayRun,
                    askToRun,
                    runRefusal,
                  }}
                />
              </>
            ) : null}
          </div>
        </div>
      )}

      <ReplayDialog
        entries={pendingRun}
        onClose={() => setPendingRun(null)}
        onReplay={() => {
          const run = pendingRun;
          setPendingRun(null);
          if (run) void runEntries(run);
        }}
        connectionId={target.connectionId}
        schema={target.schema}
        databaseName={targetDatabase}
        connectionName={targetConnection?.name ?? ""}
        sourceSchema={source.schema}
        diverged={diff?.diverged.length ?? 0}
        askToRun={askToRun}
      />
    </div>
  );
}

// ---- One side's picker: the shared TargetPicker, fed from that side's hook ----
function SidePicker({
  side, label, hint, connections, locked,
}: {
  side: Side; label: string; hint: string; connections: Connection[];
  /** True while a replay runs: the pair cannot change under it. */
  locked: boolean;
}) {
  return (
    <TargetPicker
      label={label}
      hint={hint}
      connections={connections.map((c) => ({ id: c.id, name: c.name, detail: c.database_name }))}
      connectionId={side.connectionId}
      schema={side.schema}
      schemas={side.schemas}
      loading={side.schemasLoading}
      error={side.schemasError || null}
      onRetry={side.retrySchemas}
      disabled={locked}
      onChange={(next) => {
        side.setConnectionId(next.connectionId);
        side.setSchema(next.schema);
      }}
    />
  );
}

type ApplyCtl = {
  applying: boolean;
  progress: string;
  error: ApplyError | null;
  done: string;
  /** What the run added to the GitHub registry, and what it could not. */
  registry: RegistryNote | null;
  /** Open the replay check for these versions. */
  onRun: (entries: LedgerEntry[]) => void;
  /** Read the Target's ledger again, after any failed run: the list may be out of date. */
  onReread: () => void;
  /** The role may replay, by itself or with an approval. Without it no row has a Run button. */
  mayRun: boolean;
  /** The role may replay only once an Admin approves that exact replay. */
  askToRun: boolean;
  /** Why not, in the words the apply route would refuse with. */
  runRefusal: string;
};

// ── The diff result: status, missing list, what cannot run, timeline ────────
function Result({
  diff, source, target, reach, isRetired, multiFamily, apply,
}: {
  diff: ReturnType<typeof diffLedgers>;
  source: Side;
  target: Side;
  reach: Reach;
  isRetired: IsRetired;
  multiFamily: boolean;
  apply: ApplyCtl;
}) {
  const sourceEntries = useMemo(() => source.entries ?? [], [source.entries]);
  const targetEntries = useMemo(() => target.entries ?? [], [target.entries]);
  const sourceEmpty = sourceEntries.length === 0;
  // "Up to date" = nothing is left to replay forward (missing is empty). Any
  // divergence (Target-only versions) is a separate concern, shown in its own
  // banner, it must NOT flip this to the "N behind" branch.
  const inSync = diff.upToDate;

  const missing = diff.missing;
  const total = missing.length;
  // The run buttons: rows 0..reachable-1 can run; the row at `reachable` (if
  // any) is where every run stops, and the rows after it wait behind it.
  const reachable = reach.runnable.length;
  const stop = reach.stoppedBefore;
  const stopLabel = stop ? scriptLabel(stop.scriptName, stop.version) : "";
  const waiting = stop ? total - reachable - 1 : 0;
  // Run all only when it runs the whole list and is not the same as Run, and
  // only for a role that may replay at all.
  const showRunAll = apply.mayRun && reachable === total && total > 1;
  // A version named alone ("v1.2.0") is enough with one script group.
  const runLabel = (e: LedgerEntry) =>
    multiFamily ? scriptLabel(e.scriptName, e.version) : displayVersion(e.version, true);

  const targetHeads = useMemo(() => headsByFamily(targetEntries), [targetEntries]);
  const belowCount = diff.belowTarget.length;

  // The timeline reads the same ledgers the list does, matched by the same key.
  const sourceTimeline = useMemo(() => ledgerTimelineEntries(sourceEntries), [sourceEntries]);
  const targetTimeline = useMemo(() => ledgerTimelineEntries(targetEntries), [targetEntries]);
  const timelineRows = useMemo(
    () => mergeTimelines(sourceTimeline, targetTimeline),
    [sourceTimeline, targetTimeline],
  );
  const outdatedSide = useMemo(
    () => outdatedSideOfEntries(sourceTimeline, targetTimeline),
    [sourceTimeline, targetTimeline],
  );
  const pairKey = JSON.stringify([source.connectionId, source.schema, target.connectionId, target.schema]);

  const upToDateHelp =
    (belowCount === 1
      ? "1 version the Source has is not on the Target, but the Target is already at or past it in that script, so a replay cannot run it. See Cannot be replayed forward below."
      : belowCount > 1
        ? `${belowCount} versions the Source has are not on the Target, but the Target is already at or past them in their scripts, so a replay cannot run them. See Cannot be replayed forward below.`
        : "The Target has every version the Source has.") +
    (diff.diverged.length > 0
      ? ` It also has ${countOf(diff.diverged.length, "version")} the Source does not. See below.`
      : "");

  // Versions only the Target has, in plain words. A client tester read
  // "diverged" as broken, but after Compare then Deploy it is the usual state:
  // the Source was changed by hand, and only a run through this app (Deploy,
  // Quick run or a replay here) records a version.
  const divergedCount = diff.diverged.length;
  const them = divergedCount === 1 ? "it" : "them";
  const divergedTitle = `The Target has ${countOf(divergedCount, "version")} the Source doesn't`;
  const divergedHelp =
    `That is normal when the Target got ${them} from Deploy or Quick run and the Source never ran ${them}, ` +
    "for example because the Source was changed by hand, which records no version. " +
    `Version Sync only copies the Source's versions to the Target, so it never runs or undoes ${them}. ` +
    "To check whether the two schemas match, compare them in Compare & Author.";

  const sourceEmptyHelp =
    "A version is recorded each time Deploy, Quick run or a replay here runs a script on a database. " +
    "Nothing has run on the Source that way, so there is nothing to copy. Changes made by hand record no version. " +
    "Pick a Source that got its changes through Deploy, or compare the two schemas in Compare & Author.";

  // The note behind the "?" beside the list's title. It only describes Run
  // buttons that are on the page. The longer account is in lib/help/versionsync.
  const listHelp =
    "The exact scripts the Source ran, in its order. A replay runs them on the Target as one " +
    "transaction: all apply, or none." +
    (reachable === 0 || !apply.mayRun
      ? ""
      : reachable === 1
        ? " The Run button replays the first version, after a check you confirm."
        : " Each Run button replays from the top down to its own row, after a check you confirm.");

  // What to do about the version every run stops before.
  const stopFix =
    reach.reason === "no-sql"
      ? (reachable > 0
          ? `Replay ${reachable === 1 ? "the version" : "the versions"} before it first; then, if`
          : "If") +
        ` the GitHub registry still has ${stopLabel}, deploy it to the Target from the Deploy screen, and this list moves past it.`
      : reach.reason === "retired"
        ? (reachable > 0 ? `Replay ${reachable === 1 ? "the version" : "the versions"} before it first. ` : "") +
          `To bring ${stopLabel} back, delete its retired note in GitHub, then reload this page.`
      : reach.reason === "out-of-order" && stop
        ? `Replay ${reachable === 1 ? "the version" : "the versions"} listed before it first: once ` +
          `${scriptLabel(stop.scriptName, reach.blockedBy ?? "")} is on the Target, ${stopLabel} moves to ` +
          `Cannot be replayed forward` +
          (waiting > 0 ? ", and the list carries on with the versions after it." : ".")
        : "";

  // The Source's ledger as the steps of the version line: each version once,
  // in the order the Source applied them, with where it stands on the Target.
  const missingAt = new Map(missing.map((e, i) => [entryKey(e), i]));
  const pastKeys = new Set(diff.belowTarget.map(entryKey));
  const lineSteps: LineStep[] = [];
  const drawn = new Set<string>();
  for (const e of sourceEntries) {
    const key = entryKey(e);
    if (drawn.has(key)) continue;
    drawn.add(key);
    const at = missingAt.get(key);
    lineSteps.push({
      key,
      label: runLabel(e),
      state:
        at === undefined
          ? pastKeys.has(key) ? "past" : "has"
          : at < reachable ? "next" : at === reachable ? "stop" : "wait",
    });
  }

  return (
    <div className="vs-stack">
      {/* Apply feedback */}
      {apply.progress && (
        <div className="banner">
          <RefreshIcon size={16} className="ico spin-icon" />
          <div className="body"><div className="title">{apply.progress}</div></div>
        </div>
      )}
      {apply.error && (
        <div className="banner">
          <AlertTriangleIcon size={16} className="ico" />
          <div className="body">
            <div className="title">{apply.error.title}</div>
            <div className="help mt-0.5">{apply.error.detail}</div>
            {/* On every failure, not only an unknown one: a refusal can mean
                the Target moved under this list (another deploy or a
                rollback), and a list read before that offers runs that no
                longer fit. */}
            <button className="btn btn-secondary btn-sm mt-2" onClick={apply.onReread}>
              <RefreshIcon size={13} />{" "}
              Read the Target&apos;s ledger again
            </button>
          </div>
        </div>
      )}
      {apply.done && (
        <div className="banner vs-good">
          <CheckIcon size={16} className="ico" />
          <div className="body">
            <div className="title">{apply.done}</div>
            {/* Inside the success banner, not beside it: the registry write is
                part of what this replay did, and a banner of its own would read
                as a second, separate thing having happened. */}
            {apply.registry?.saved && <div>{apply.registry.saved}</div>}
          </div>
        </div>
      )}
      {/* The other half, and amber rather than green: the replay succeeded, so
          this is not a failure, but the Target now holds a version GitHub does
          not list, which is the drift this feature exists to stop and is worth
          acting on. */}
      {apply.registry?.problem && (
        <div className="warn-inline">
          <AlertTriangleIcon size={16} className="ico" />
          <div className="body">
            <div className="title">Applied, but not recorded in GitHub</div>
            <div>{apply.registry.problem}</div>
          </div>
        </div>
      )}

      {!sourceEmpty && <VersionLine steps={lineSteps} />}

      <div className={`vs-cols${total > 0 ? " vs-cols--two" : ""}`}>
        {/* ── Where things stand, and the one thing to do about it ───────── */}
        <div className="card vs-sd">
          {sourceEmpty ? (
            <div className="vs-calm vs-calm--plain">
              <span className="vs-calm-ico"><InfoIcon size={20} /></span>
              <div>
                <b>The Source has no recorded versions</b>
                <p>{sourceEmptyHelp}</p>
              </div>
            </div>
          ) : inSync ? (
            <div className="vs-calm">
              <span className="vs-calm-ico"><CheckIcon size={20} /></span>
              <div>
                <b>You’re up-to-date!</b>
                <p>{upToDateHelp}</p>
              </div>
            </div>
          ) : (
            <>
              <h2>Catch the Target up</h2>
              <div className="vs-chips">
                <span className="pill pill-pending">{countOf(total, "version")} behind</span>
                {diff.missingWithoutSql > 0 && (
                  <span className="pill pill-drift" title="Applied before SQL was stored, so it can't be replayed">
                    {diff.missingWithoutSql} without stored SQL
                  </span>
                )}
              </div>
              <p className="vs-lead">
                A replay runs the Source&apos;s own scripts on the Target, in the Source&apos;s order, as one
                transaction: all apply, or none.
              </p>
              {showRunAll && (
                <button
                  className="btn btn-primary"
                  disabled={apply.applying}
                  title="Replay every version in this list, in one transaction"
                  onClick={() => apply.onRun(missing)}
                >
                  {apply.applying ? <RefreshIcon size={13} className="spin-icon" /> : null}
                  Run all ({total})…
                </button>
              )}
              {/* Said once, here, rather than as a dead button on every row. */}
              {apply.askToRun && reachable > 0 && (
                <div className="role-note">
                  <InfoIcon size={15} className="ico" />
                  <div>
                    <div className="title">A replay here needs an Admin&apos;s approval</div>
                    <div className="body">
                      Your role may not run migrations on the Target by itself.
                      Press Run, and the check asks an Admin to approve that exact replay. Once they do,
                      you can run it once, within 7 days.
                    </div>
                  </div>
                </div>
              )}
              {!apply.mayRun && reachable > 0 && (
                <div className="role-note">
                  <InfoIcon size={15} className="ico" />
                  <div>
                    <div className="title">You can read this list, but not replay it</div>
                    <div className="body">
                      {apply.runRefusal}
                      <AskAdmin permission="deploy:run" />
                    </div>
                  </div>
                </div>
              )}
              {stop && (
                <div className="warn-inline">
                  <span className="ico"><AlertTriangleIcon size={14} /></span>
                  <span>
                    <b>A run stops before {stopLabel}.</b>{" "}
                    {stopSentence(reach)}
                    {waiting > 0 ? ` The ${countOf(waiting, "version")} after it wait behind it.` : ""}{" "}
                    {stopFix}
                  </span>
                </div>
              )}
            </>
          )}
        </div>

        {/* ── Missing list ─────────────────────────────────────────────────── */}
        {total > 0 && (
          <div className="card vs-hist" data-tour="sync-missing">
            <div className="vs-hist-head">
              <h2>Missing on the Target ({total})</h2>
              <HelpHint label="Missing on the Target">{listHelp}</HelpHint>
            </div>
            <ol>
              {missing.map((e, i) => {
                // The Source's own title for this version, or null when it
                // would only repeat the version number or the script group.
                const title = versionTitle(e.title, e.version, e.scriptName);
                return (
                  <li key={entryKey(e)} className={`vs-row${i < reachable ? " vs-row--run" : ""}`}>
                    <span className="vs-mm" aria-hidden="true">{i + 1}</span>
                    <div className="vs-row-body">
                      <div className="vs-row-top">
                        <b>{displayVersion(e.version, true)}</b>
                        <ChangeLevelPill level={normalizeChangeLevel(e.changeType)} />
                        {isRetired(e) && <span className="pill pill-drift">Retired</span>}
                        {title !== null && <span className="vs-row-title">{title}</span>}
                      </div>
                      <div className="vs-row-meta">
                        {e.scriptName} · applied to Source {fmtDate(e.appliedAt)}
                      </div>
                      {e.hasSql ? (
                        <details className="vs-more">
                          <summary>Read the SQL</summary>
                          <pre className="vs-sql">{e.sqlContent}</pre>
                        </details>
                      ) : (
                        <div className="vs-nosql">
                          <InfoIcon size={14} />
                          No stored script. This version was applied before SQL was tracked, so it can&apos;t be replayed.
                        </div>
                      )}
                      <div className="vs-row-act">
                        {i < reachable ? (
                          // The note beside the list says why there is none.
                          apply.mayRun ? (
                            <button
                              className="btn btn-secondary btn-sm"
                              disabled={apply.applying}
                              title={
                                i === 0
                                  ? `Replay ${runLabel(e)} onto the Target`
                                  : `Replay the first ${i + 1} versions in this list, ${runLabel(missing[0])} ` +
                                    `through ${runLabel(e)}, onto the Target in one transaction`
                              }
                              onClick={() => apply.onRun(missing.slice(0, i + 1))}
                            >
                              {/* Named the way Deploy names its Run buttons: the one
                                  version, or the first and last with how many. */}
                              {i === 0
                                ? `Run ${runLabel(e)}…`
                                : `Run ${runLabel(missing[0])} → ${runLabel(e)} (${i + 1})…`}
                            </button>
                          ) : null
                        ) : i === reachable ? (
                          <span className="vs-stopnote">
                            {reach.reason === "retired"
                              ? "Retired, so it can't be replayed. Runs stop before this version"
                              : "Runs stop before this version"}
                          </span>
                        ) : (
                          <span className="vs-stopnote">Can&apos;t be reached yet: runs stop before {stopLabel}</span>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
      </div>

      {/* Versions the Target lacks but is already past */}
      {belowCount > 0 && (
        <div className="banner vs-amber">
          <AlertTriangleIcon size={16} className="ico" />
          <div className="body">
            <div className="title">Cannot be replayed forward ({belowCount})</div>
            <div className="help mt-0.5">
              The Target is already at or above these versions, and a replay only moves forward.
              To bring one over, write it as a new version in the Script Editor.
            </div>
            {diff.belowTarget.map((e) => (
              <details key={entryKey(e)} className="vs-more">
                <summary>
                  {scriptLabel(e.scriptName, e.version)} · {changeLevelWord(e.changeType)} · the Target runs{" "}
                  {scriptLabel(e.scriptName, targetHeads.get(e.scriptName) ?? "")}
                </summary>
                <pre className="vs-sql">
                  {e.sqlContent ?? "No stored script for this version."}
                </pre>
              </details>
            ))}
          </div>
        </div>
      )}

      {/* Divergence warning */}
      {diff.diverged.length > 0 && (
        <div className="banner vs-amber">
          <AlertTriangleIcon size={16} className="ico" />
          <div className="body">
            <div className="title">{divergedTitle}</div>
            <div className="help mt-0.5">{divergedHelp}</div>
            {/* "Review before syncing" needs something to review, so the
                stored script is one click away here. */}
            {diff.diverged.map((e) => (
              <details key={entryKey(e)} className="vs-more">
                <summary>
                  {scriptLabel(e.scriptName, e.version)} · {changeLevelWord(e.changeType)}
                </summary>
                <pre className="vs-sql">
                  {e.sqlContent ?? "No stored script for this version."}
                </pre>
              </details>
            ))}
          </div>
        </div>
      )}

      {/* Both ledgers, side by side. Keyed on the pair: the table keeps which
          rows are open, and that belongs to one pair. */}
      {(sourceEntries.length > 0 || targetEntries.length > 0) && (
        <div className="vs-sec">
          <h2>Source vs Target</h2>
          <VersionTimeline
            key={pairKey}
            leftLabel="Source"
            rightLabel="Target"
            rows={timelineRows}
            outdatedSide={outdatedSide}
            showHeadVersions
          />
        </div>
      )}
    </div>
  );
}

// ── The replay check ─────────────────────────────────────────────────────────

/** What the Target's tracking record says, as far as a replay cares. */
type TrackingRecord =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; drift: "in_sync" | "drifted" | "unreachable" | null };

type ReplayDialogProps = {
  /** The versions to replay, in order; null while the dialog is closed. */
  entries: LedgerEntry[] | null;
  onClose: () => void;
  /** Confirmed: run it. */
  onReplay: () => void;
  connectionId: string;
  schema: string;
  databaseName: string;
  /** The Target's saved connection name, so the dialog can say which database. */
  connectionName?: string;
  sourceSchema: string;
  /** How many versions only the Target has. */
  diverged: number;
  /** The viewer may not run here by themselves, only with an Admin's approval of this exact replay. */
  askToRun: boolean;
};

/** The approvals read for one target, and the `connectionId schema` they cover. */
type LoadedApprovals = { key: string; rows: ApprovalRow[]; error: string | null };

/**
 * The check a replay goes through before anything runs: what it holds and
 * risks, a dry run, and the approval the apply route will ask for.
 *
 * The body is its own component, mounted each time the dialog opens, so no
 * dry-run result or approval note carries over from one run to the next.
 */
function ReplayDialog(props: ReplayDialogProps) {
  const titleId = useId();
  const { entries, onClose } = props;
  return (
    <Modal open={entries !== null} onClose={onClose} width={640} labelledBy={titleId}>
      {entries !== null && entries.length > 0 && (
        <ReplayBody {...props} entries={entries} titleId={titleId} />
      )}
    </Modal>
  );
}

function ReplayBody({
  entries,
  titleId,
  onClose,
  onReplay,
  connectionId,
  schema,
  databaseName,
  connectionName = "",
  sourceSchema,
  diverged,
  askToRun,
}: Omit<ReplayDialogProps, "entries"> & { entries: LedgerEntry[]; titleId: string }) {
  // Two saved connections can share a schema name, so every sentence here
  // names the connection too.
  const place = placeName(connectionName, schema);
  const { user, roleLabel, bypass, can } = useUser();
  const orgPath = useOrgHref();
  // Each of these is a box an admin ticks for a role on the Admin screen.
  // Without "Approvals: Read" the list is not even asked for: the route would
  // refuse, and the panel says why instead of reporting a 403.
  const mayReadApprovals = can("approvals:read");
  const mayApprove = can("approvals:approve");
  const count = entries.length;
  const first = entries[0];
  const last = entries[count - 1];
  // The script groups this run replays. A run across groups goes through no
  // one version (app_core can reach 3.1.0 while reports reaches 1.0.0), so the
  // approval panel names a target version only when there is a single group.
  const families = [...new Set(entries.map((e) => e.scriptName.trim()))];
  const runName = count === 1 ?scriptLabel(first.scriptName, first.version) : countOf(count, "version");

  // ── The Target's tracking record ──────────────────────────────────────────
  // It holds what the Target's last drift check found, which the drift
  // warning below shows.
  const [record, setRecord] = useState<TrackingRecord>({ state: "loading" });
  const [recordTry, setRecordTry] = useState(0);
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await apiFetch(
          `/api/lineage/lookup?connectionId=${encodeURIComponent(connectionId)}&schemaName=${encodeURIComponent(schema)}`,
          { cache: "no-store" },
        );
        const data = (await res.json()) as {
          tracked?: boolean;
          driftStatus?: string | null;
          error?: string;
        };
        if (!active) return;
        if (!res.ok) {
          setRecord({ state: "error", message: data.error ?? `The tracking lookup answered ${res.status}.` });
          return;
        }
        // An untracked schema has no drift check.
        const tracked = data.tracked === true;
        const drift =
          tracked &&
          (data.driftStatus === "in_sync" || data.driftStatus === "drifted" || data.driftStatus === "unreachable")
            ? data.driftStatus
            : null;
        setRecord({ state: "ready", drift });
      } catch {
        if (active) setRecord({ state: "error", message: "Could not reach the server, or could not read its reply." });
      }
    })();
    return () => {
      active = false;
    };
  }, [connectionId, schema, recordTry]);

  const ready = record.state === "ready";
  // Somebody who may not run here by themselves asks for an approval, and
  // somebody who may approve reads the list to answer such an ask.
  const approvalsWanted = askToRun || mayApprove;
  const drift = record.state === "ready" && (record.drift === "drifted" || record.drift === "unreachable");

  // ── What the run risks (the same reading the route makes) ─────────────────
  const risk = useMemo(() => analyseRunRisk(riskScriptsOf(entries)), [entries]);
  const breakingCount = risk.breaking.length;
  const louderCount = risk.breaking.filter((b) => b.louderNote !== null).length;
  const dataLossCount = risk.dataLoss.length;
  const dataLossKinds = [...new Set(risk.dataLoss.flatMap((d) => d.kinds))];
  // "EXECUTE (cannot be read)" is a DO block that runs SQL from a string. That
  // SQL may delete rows or may not, so it is worded apart from the statements
  // that do (TRUNCATE, DELETE, a DROP).
  const namedLossKinds = dataLossKinds.filter((kind) => kind !== EXECUTE_CANNOT_BE_READ);
  const unreadSql = dataLossKinds.includes(EXECUTE_CANNOT_BE_READ);
  // False when all that was found is SQL that could not be read: the box then
  // says "may delete rows", not "deletes rows".
  const dataLossSure = namedLossKinds.length > 0;
  const unflaggedKinds = dataLossKinds.filter((kind) => ROW_DESTROYING_NOT_BREAKING.includes(kind));
  const mightFailKinds = [...new Set(risk.mightFail.flatMap((m) => m.kinds))].join(", ");
  const enumCount = risk.enumAdditions.length;
  const listed = (e: LedgerEntry, list: ReadonlyArray<{ scriptName: string; version: string }>) =>
    list.some((r) => r.scriptName === e.scriptName && r.version === e.version);

  // ── Approval ──────────────────────────────────────────────────────────────
  // The route claims an approval by the run's fingerprint: these exact
  // scripts, in this order, on this schema. Worked out here the same way
  // (lib/deploy/approval-fingerprint), so the panel can say whether one covers it.
  const fingerprint = useMemo(
    () =>
      fingerprintBody(
        entries.map((e) => ({
          scriptName: e.scriptName.trim(),
          version: e.version.trim(),
          sqlContent: e.sqlContent ?? "",
        })),
      ),
    [entries],
  );
  const [runHash, setRunHash] = useState<string | null>(null);
  const [hashError, setHashError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    sha256Hex(fingerprint).then(
      (hash) => {
        if (active) setRunHash(hash);
      },
      () => {
        if (active) {
          setHashError(
            "This browser could not hash the run to check its approval. Reload the page and try again.",
          );
        }
      },
    );
    return () => {
      active = false;
    };
  }, [fingerprint]);

  // The approvals, together with the `connectionId schema` they were read for.
  // They used to be a bare list with the error beside it, and neither was reset
  // when the target changed: the previous target's rows stayed on screen while
  // the new ones were being read, and a run is matched to an approval by its
  // fingerprint, which is built from the SCRIPTS alone (see `runHash` above),
  // not the target, so the old target's "approved" row went on matching and
  // this panel went on saying the run was cleared for a target nobody had
  // approved. The server scopes its own claim by connection and schema and
  // would have refused the run, so what this cost was the truth of the screen,
  // not the gate itself: you were told to press Deploy and then refused.
  //
  // Those leftover rows also kept `unreadable` false when the new read FAILED,
  // that test asks for an empty list, so a target whose approvals could not be
  // read at all was reported using another target's answer.
  //
  // Same {key, …} shape the Performance tabs use, and the key doubles as the
  // race guard: a reply for the older target no longer matches.
  const [loadedApprovals, setLoadedApprovals] = useState<LoadedApprovals | null>(null);
  const [approvalsReloading, setApprovalsReloading] = useState(false);
  const [approvalsTry, setApprovalsTry] = useState(0);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalNotice, setApprovalNotice] = useState("");
  const [approvalNote, setApprovalNote] = useState("");

  // "" when no approval is wanted. Nothing is read then, so no stored
  // key can match and the panel falls back to an empty list on its own.
  const approvalsKey = approvalsWanted ? `${connectionId} ${schema}` : "";
  const currentApprovals =
    loadedApprovals && loadedApprovals.key === approvalsKey ? loadedApprovals : null;
  const approvals = mayReadApprovals ? (currentApprovals?.rows ?? []) : [];
  // A role that may not see approvals gets the reason in place of a read
  // error. The panel then calls the state unknown rather than "nothing
  // requested yet", which is the truth.
  const approvalsReadError = mayReadApprovals
    ? (currentApprovals?.error ?? null)
    : refusalMessage(roleLabel, "approvals:read");
  // Derived, not stored. Changing target makes the key stop matching, which is
  // the same instant the old answer stops counting, so this turns true again
  // with no reset to forget. `approvalsReloading` covers the other case: a
  // re-read of the SAME target, where the key still matches.
  const approvalsLoading =
    mayReadApprovals && (approvalsReloading || (approvalsWanted && currentApprovals === null));

  // Read only when an approval is wanted, and only for a role that may see
  // the list.
  useEffect(() => {
    if (!approvalsWanted || !mayReadApprovals) return;
    const asked = `${connectionId} ${schema}`;
    let active = true;
    (async () => {
      try {
        const res = await apiFetch(
          `/api/deploy/approvals?connectionId=${encodeURIComponent(connectionId)}&schemaName=${encodeURIComponent(schema)}`,
          { cache: "no-store" },
        );
        const data = (await res.json()) as { approvals?: ApprovalRow[]; error?: string };
        if (!active) return;
        if (res.ok && Array.isArray(data.approvals)) {
          setLoadedApprovals({ key: asked, rows: data.approvals, error: null });
        } else {
          // Rows go empty on a failure rather than keeping the last good read.
          // That is what makes `unreadable` true, and "Approval state unknown"
          // is the honest answer for a list that could not be read:
          // showing an older list would report it as read when it was not.
          setLoadedApprovals({
            key: asked,
            rows: [],
            error: data.error ?? "Could not read the approvals for this target.",
          });
        }
      } catch {
        if (active) {
          setLoadedApprovals({
            key: asked,
            rows: [],
            error: "Network error reading the approvals for this target.",
          });
        }
      } finally {
        if (active) setApprovalsReloading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [approvalsWanted, connectionId, schema, approvalsTry, mayReadApprovals]);

  function reloadApprovals() {
    setApprovalsReloading(true);
    setApprovalsTry((t) => t + 1);
    // Whatever moved this on may have changed the number beside Requests on the rail.
    window.dispatchEvent(new Event(REQUESTS_CHANGED_EVENT));
  }

  const runApprovals =
    runHash === null
      ? []
      : approvals.filter(
          (a) =>
            (a.action ?? "deploy") === "deploy" &&
            a.run_fingerprint === runHash &&
            a.run_by_requester === true
        );
  const viewerEmailLower = (user?.email ?? "").toLowerCase();
  // The approvals the route would let this viewer spend: their own one-off
  // asks, when they may not run here by themselves.
  const ownApprovals = askToRun
    ? runApprovals.filter((a) => a.requested_by.toLowerCase() === viewerEmailLower)
    : [];
  const approved = ownApprovals.find((a) => a.status === "approved") ?? null;
  const pending = ownApprovals.find((a) => a.status === "pending") ?? null;
  const latest = ownApprovals[0] ?? null;
  // Somebody else's waiting ask for this exact replay, for a viewer who may answer it.
  const answerableAsk = mayApprove
    ? (runApprovals.find(
        (a) => a.status === "pending" && a.requested_by.toLowerCase() !== viewerEmailLower
      ) ?? null)
    : null;

  async function requestApproval() {
    setApprovalBusy(true);
    setApprovalError(null);
    setApprovalNotice("");
    // The script name only labels the request. The route claims an approval by
    // its connection, schema and run fingerprint (claimApproval never reads
    // script_name), and this dialog finds its approvals by fingerprint too. A
    // run across script groups is labelled "version-sync", not a list of every
    // group's name joined into one, which read as one long script name.
    try {
      const res = await apiFetch("/api/deploy/approvals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deploy",
          connectionId: Number(connectionId),
          schemaName: schema,
          scriptName: families.length === 1 ? families[0] : "version-sync",
          targetVersion: last.version.trim(),
          note: approvalNote.trim() || undefined,
          scripts: entries.map((e) => ({
            script_name: e.scriptName,
            version: e.version,
            sql_content: e.sqlContent ?? "",
            change_type: e.changeType,
          })),
        }),
      });
      const data = (await res.json().catch(() => null)) as { approval?: ApprovalRow; error?: string } | null;
      if (!res.ok || !data?.approval) {
        setApprovalError(data?.error ?? "Could not record the approval request.");
        return;
      }
      setApprovalNote("");
      setApprovalNotice("Asked for approval. Once an Admin says yes, you can run it.");
      reloadApprovals();
    } catch {
      setApprovalError("Network error requesting the approval.");
    } finally {
      setApprovalBusy(false);
    }
  }

  async function decide(id: number, decision: "approve" | "reject") {
    setApprovalBusy(true);
    setApprovalError(null);
    setApprovalNotice("");
    try {
      const res = await apiFetch(`/api/deploy/approvals/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, note: approvalNote.trim() || undefined }),
      });
      const data = (await res.json().catch(() => null)) as { approval?: ApprovalRow; error?: string } | null;
      if (!res.ok || !data?.approval) {
        setApprovalError(data?.error ?? "Could not record the decision.");
        return;
      }
      setApprovalNote("");
      setApprovalNotice(decision === "approve" ? "Run approved." : "Run rejected.");
      reloadApprovals();
    } catch {
      setApprovalError("Network error recording the decision.");
    } finally {
      setApprovalBusy(false);
    }
  }

  // ── Dry run ───────────────────────────────────────────────────────────────
  const [dryRunning, setDryRunning] = useState(false);
  const [dryResult, setDryResult] = useState<{ ok: boolean; title: string; detail: string; warn?: boolean } | null>(null);
  // The result lands at the bottom of a long, scrolling dialog, so it is
  // brought into view when it arrives.
  const dryResultRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (dryResult) dryResultRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [dryResult]);

  async function rehearse() {
    setDryRunning(true);
    setDryResult(null);
    const result = await sendReplay({ connectionId, schemaName: schema, sourceSchema, entries, dryRun: true });
    setDryRunning(false);
    if (result.ok) {
      const broken = result.brokenRollback ?? null;
      setDryResult({
        ok: true,
        title: `Dry run clean: rehearsed ${countOf(count, "version")} on ${place}. Nothing was written.`,
        // A replay carries the Source's rollback as it is, so there is no
        // script to fix here. The reader still needs to know before the
        // real run saves it.
        detail: broken
          ? rollbackFailedText(
              broken.label,
              broken.error,
              "The replay saves this rollback on the Target as it is, and it can't be changed afterwards. " +
                "Rolling this version back there later would fail the same way."
            )
          : (result.rollbackToRead ?? ""),
        warn: broken !== null || Boolean(result.rollbackToRead),
      });
      return;
    }
    setDryResult({
      ok: false,
      title:
        result.failure === "refused"
          ? "Dry run refused. Nothing was run"
          : result.failure === "not-started"
            ? "Dry run did not start. Nothing was run"
            : result.failure === "rolled-back"
              ? "Dry run failed. Nothing was written"
              : "Dry run result not known",
      detail:
        result.failure === "unknown"
          ? `${result.error} A dry run never commits, so the Target is unchanged. Try it again.`
          : result.error,
    });
  }

  // ── What the buttons may do ───────────────────────────────────────────────
  // The same rule as Deploy: somebody who may not run here by themselves
  // needs an approval for exactly this run before Replay.
  const runBlocked = !ready || dryRunning || approvalBusy;
  const awaitingApproval = askToRun && approved === null;
  // A dry run executes the SQL too, so it is not open to somebody who may run
  // here only with an approval.
  const dryRunBlocked = runBlocked || askToRun;
  const replayBlocked = runBlocked || awaitingApproval;
  const replayLabel = `Replay ${countOf(count, "version")}`;
  const hint =
    record.state === "loading"
      ? "Both buttons wait for the Target's tracking record."
      : record.state === "error"
        ? "Both buttons stay off until the Target's tracking record can be read."
        : askToRun
          ? awaitingApproval
            ? "Replay needs an Admin's approval first. A dry run runs the same SQL on the live database, " +
              "so your role can't start one here either."
            : "A dry run runs the same SQL on the live database, so your role can't start one here. " +
              "The approved replay is open to you."
          : "";

  const louderSentence =
    louderCount === 0
      ? ""
      : breakingCount === 1
        ? " It is marked less than breaking but has a statement that is always breaking, so it is counted here."
        : louderCount === 1
          ? " One of them is marked less than breaking but has a statement that is always breaking, so it is counted here."
          : ` ${louderCount} of them are marked less than breaking but have a statement that is always breaking, so they are counted here.`;
  const unflaggedSentence =
    unflaggedKinds.length === 0
      ? ""
      : unflaggedKinds.length === 1
        ? `A ${unflaggedKinds[0]} changes no structure, so it is never graded breaking and gets no breaking pill. This box is the only warning it gets. `
        : `${unflaggedKinds.join(" and ")} change no structure, so they are never graded breaking and get no breaking pill. This box is the only warning they get. `;
  const oneEnum = enumCount === 1;

  return (
    <div className="vs-dialog">
      <div className="vs-dialog-head">
        <h4 id={titleId}>
          Replay {runName} onto {place}?
        </h4>
        <p>
          {"This runs on "}
          {connectionName ? <b>{connectionName}</b> : <b className="mono">{schema}</b>}
          {`${
            connectionName
              ? ` (${databaseName ? `${databaseName}.` : ""}${schema})`
              : databaseName
                ? ` (${databaseName})`
                : ""
          }, a live database, as one transaction: every version in it applies, or none does${
            enumCount > 0 ? ", apart from the enum values named below" : ""
          }.`}
        </p>
        {diverged > 0 && (
          <p className="vs-warn-text">
            {`The Target has ${countOf(diverged, "version")} the Source does not, so a replayed script may clash with the Target's own changes.`}
          </p>
        )}
      </div>

      <div className="vs-dialog-body">
        <div className="vs-dialog-sub">What runs, in order</div>
        <div className="vs-runlist">
          {entries.map((e, i) => {
            // The level the Target records: the Source's, raised to what the
            // SQL itself reads as when that is louder (the apply route's rule,
            // readScriptLevel). The Source may have recorded less, so the line
            // says so rather than listing "patch" for a row that lands as
            // "additive".
            const recorded = readScriptLevel({ sqlContent: e.sqlContent ?? "", changeType: e.changeType }).stored;
            const sourceLevel = normalizeChangeLevel(e.changeType);
            return (
              <details key={entryKey(e)} open={listed(e, risk.breaking) || listed(e, risk.dataLoss)}>
                <summary>
                  {i + 1}. <span className="mono">{scriptLabel(e.scriptName, e.version)}</span> · {recorded}
                  {sourceLevel === "unknown"
                    ? " (the Source recorded no level, so the Target records what its SQL reads as)"
                    : sourceLevel !== recorded
                      ? ` (the Source recorded ${sourceLevel}, but its SQL reads as ${recorded}, so the Target records ${recorded})`
                      : null}
                </summary>
                <pre className="vs-sql">{e.sqlContent}</pre>
              </details>
            );
          })}
        </div>

        <div className="vs-gates">
          {record.state === "loading" && (
            <p className="help">{"Checking the Target's tracking record…"}</p>
          )}
          {record.state === "error" && (
            <div className="banner">
              <AlertTriangleIcon size={16} className="ico" />
              <div className="body">
                <div className="title">{"Could not read the Target's tracking record"}</div>
                <div className="help mt-0.5">
                  {`${record.message} Dry run and Replay stay off until it can be read, because the record says what the last drift check on ${schema} found. Nothing has run.`}
                </div>
                <button
                  className="btn btn-secondary btn-sm mt-2"
                  onClick={() => {
                    setRecord({ state: "loading" });
                    setRecordTry((t) => t + 1);
                  }}
                >
                  <RefreshIcon size={13} /> Try again
                </button>
              </div>
            </div>
          )}

          {breakingCount > 0 && (
            <RiskGate
              tone="break"
              title={`${breakingCount} breaking migration${breakingCount === 1 ? "" : "s"}`}
              body={
                "A breaking migration drops or rewrites structure that is already there. Anything " +
                "reading the old shape (an app, a view, a report) stops working the moment this " +
                "commits. The breaking ones are open in the list above, showing the statements they " +
                "will run." +
                louderSentence
              }
            />
          )}

          {dataLossCount > 0 && (
            <RiskGate
              tone="break"
              title={
                dataLossSure
                  ? `${dataLossCount} ${dataLossCount === 1 ? "migration deletes" : "migrations delete"} rows`
                  : `${dataLossCount} ${dataLossCount === 1 ? "migration" : "migrations"} may delete rows`
              }
              body={
                (dataLossSure
                  ? `This replay contains ${namedLossKinds.join(", ")}. Those take rows out of a live table, ` +
                    "and no rollback puts them back: a down script rebuilds structure, not data. "
                  : "") +
                (unreadSql
                  ? "Part of the SQL could not be read: an EXECUTE inside a DO block runs SQL " +
                    "that is put together while it runs. It may delete rows. "
                  : "") +
                (dataLossSure ? "" : "No rollback puts deleted rows back: a down script rebuilds structure, not data. ") +
                unflaggedSentence +
                "Have a backup you can restore from before running this."
              }
            >
              <ul className="prod-gate__body" style={{ paddingLeft: 18, listStyle: "disc" }}>
                {risk.dataLoss.map((d) => (
                  <li key={d.label}>
                    <span className="mono">{d.label}</span>: {d.kinds.join(", ")}
                  </li>
                ))}
              </ul>
            </RiskGate>
          )}

          {risk.mightFail.length > 0 && (
            // A quieter line: the replay is one transaction, so this is the risk that
            // costs nothing when it happens.
            <div className="warn-inline">
              <span className="ico">
                <AlertTriangleIcon size={14} />
              </span>
              <span>
                <b>{countOf(risk.mightFail.length, "version")} may be refused by the data already in the table.</b>{" "}
                {`This replay contains ${mightFailKinds}. Those are valid SQL that PostgreSQL checks against every existing row: one NULL, one duplicate or one value that will not cast and the statement stops. Nothing is half-applied if that happens: the replay is one transaction, so it rolls back and the Target is left as it is now. A dry run finds this out without writing anything.`}
              </span>
            </div>
          )}

          {enumCount > 0 && (
            <RiskGate
              tone="drift"
              title={oneEnum ? "1 enum value runs before the transaction" : `${enumCount} enum values run before the transaction`}
              body={
                "PostgreSQL will not let a value added by ALTER TYPE … ADD VALUE be used by another " +
                "statement in the same transaction, so the run adds " +
                (oneEnum ? "this one first, on its own. It commits" : "these first, on their own. They commit") +
                " straight away. If the run then fails, everything else is rolled back and " +
                (oneEnum ? "this stays" : "these stay") +
                ": there is no statement in PostgreSQL that removes an enum value, so it cannot be " +
                "undone by hand either. A label nothing uses does no harm; it is simply the one part " +
                "of the run that is not all-or-nothing. A dry run cannot lift them out without leaving " +
                "them behind, so it runs them inside the transaction instead, which is why rehearsing " +
                "a script that uses its own new value fails where the real run succeeds."
              }
            >
              <ul className="prod-gate__body" style={{ paddingLeft: 18, listStyle: "disc" }}>
                {risk.enumAdditions.map((value) => (
                  <li key={value} className="mono">{value}</li>
                ))}
              </ul>
            </RiskGate>
          )}

          {drift && record.state === "ready" && (
            <RiskGate
              tone="drift"
              title={
                record.drift === "drifted"
                  ? "The last drift check found the target drifted"
                  : "The last drift check could not reach the target"
              }
              body={
                `The last drift check on record ${
                  record.drift === "drifted"
                    ? `found ${schema} different from the snapshot it is tracked against`
                    : `could not reach ${schema}`
                }. ` +
                "Run the drift check again on the Drift screen if you want to be sure."
              }
            >
              <p className="prod-gate__body">
                {/* The same chip the Drift page uses for this state. */}
                <StatusChip status={record.drift} size="sm" />{" "}
                <Link href={orgPath("/drift")} style={{ textDecoration: "underline" }}>
                  Open the Drift screen
                </Link>
              </p>
            </RiskGate>
          )}

          {/* The asker's own panel, and the answer panel for somebody
              else's ask of this exact replay. */}
          {[
            askToRun ? { key: "own", own: true, approved, pending, latest } : null,
            answerableAsk
              ? { key: "ask", own: false, approved: null, pending: answerableAsk, latest: answerableAsk }
              : null,
          ].map(
            (panel) =>
              panel && (
                <ApprovalPanel
                  key={panel.key}
                  migrationCount={count}
                  targetVersion={families.length === 1 ? last.version.trim() : ""}
                  hashReady={runHash !== null}
                  hashError={hashError}
                  loading={approvalsLoading}
                  error={approvalError ?? approvalsReadError}
                  unreadable={approvalsReadError !== null && approvals.length === 0}
                  busy={approvalBusy}
                  approved={panel.approved}
                  pending={panel.pending}
                  latest={panel.latest}
                  viewerEmail={user?.email ?? ""}
                  roleLabel={roleLabel}
                  mayApprove={mayApprove}
                  bypass={bypass}
                  askToRun={panel.own}
                  note={approvalNote}
                  onNoteChange={setApprovalNote}
                  onRequest={() => void requestApproval()}
                  onDecide={(id, decision) => void decide(id, decision)}
                  runButton={replayLabel}
                />
              )
          )}
          {approvalNotice && (
            <p className="vs-note-good">{approvalNotice}</p>
          )}

          {dryResult &&
            (dryResult.ok ? (
              <div className="banner vs-good" role="status" ref={dryResultRef}>
                <CheckIcon size={16} className="ico" />
                <div className="body">
                  <div className="title">{dryResult.title}</div>
                  {dryResult.detail && (
                    <div className={dryResult.warn ? "help mt-0.5 vs-warn-text" : "help mt-0.5"}>
                      {dryResult.detail}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="banner" role="alert" ref={dryResultRef}>
                <AlertTriangleIcon size={16} className="ico" />
                <div className="body">
                  <div className="title">{dryResult.title}</div>
                  <div className="help mt-0.5">{dryResult.detail}</div>
                </div>
              </div>
            ))}
        </div>
      </div>

      <div className="vs-dialog-foot">
        {hint && <p className="vs-hint">{hint}</p>}
        <div className="vs-dialog-acts">
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-secondary btn-sm"
            disabled={dryRunBlocked}
            title="Rehearse the replay: it runs inside a transaction that is always rolled back, so nothing is written"
            onClick={() => void rehearse()}
          >
            {dryRunning ? (
              <>
                <RefreshIcon size={13} className="spin-icon" /> Rehearsing…
              </>
            ) : (
              "Dry run"
            )}
          </button>
          <button
            className="btn btn-sm btn-primary"
            disabled={replayBlocked}
            onClick={() => onReplay()}
          >
            {replayLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
