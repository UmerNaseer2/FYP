import { NextRequest, NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { requirePermission } from "@/lib/auth-guard";
import { askToRunRefusal, canExecute, executeRefusal, toExecuteRole } from "@/lib/connection-access";
import { ADMIN_ROLE, hasPermission } from "@/lib/permissions";
import { actorFor } from "@/lib/auth-mode";
import pool, { syncMetadataTables } from "@/lib/version-db";
import { getPoolForConfig } from "@/lib/postgres";
import { buildPgConfig } from "@/lib/connection-config";
import { credentialsMessage } from "@/lib/secret-store";
import { containsTransactionControl } from "@/lib/sql-guard";
import { ScriptEndedTransactionError, currentTransactionId } from "@/lib/script-transaction";
import { applyRunSettings, runSearchPath, type RunSettings } from "@/lib/run-settings";
import type { AttemptContext, AttemptResponseBody } from "@/lib/deploy-attempts";
import { recordDeployAttempt } from "@/lib/deploy-attempts-db";
import { compareVersions, isValidSemver, normalizeVersion } from "@/lib/script-status";
import {
  checkNewestFirst,
  listVersions,
  loudestChangeLevel,
  MAX_ROLLBACK_VERSIONS,
  resolveRollback,
  vLabel,
} from "@/lib/rollback-plan";
import { lockScriptFamilies, lockScriptVersion } from "@/lib/family-lock";
import { claimApproval, releaseApproval } from "@/lib/approvals-db";
import { commitOutcomeIsUnknown, describeCommitError } from "@/lib/commit-outcome";
import { recordAppliedMigrationToLineage } from "@/lib/lineage-db";
import type { ChangeLevel } from "@/lib/change-level";
import { isTrialOrg } from "@/lib/trial-rules";
import { trialSqlProblem, trialSqlRefusal } from "@/lib/trial-sql-guard";
import { randomUUID } from "node:crypto";
import { isRunId } from "@/lib/run-id";
import {
  beginCommit,
  BUSY_CHECK_FAILED_MESSAGE,
  countOtherRuns,
  DUPLICATE_RUN_MESSAGE,
  keepFirstClientError,
  prepareRunTransaction,
  registerRun,
  runLimits,
  runStopMessage,
  throwIfStopped,
  TRIAL_BUSY_MESSAGE,
  TRIAL_MAX_CONCURRENT_RUNS,
  unregisterRun,
  type RunEntry,
} from "@/lib/run-limits";

// ---------------------------------------------------------------------------
// POST /api/scripts/revert — undo one or more applied versions of ONE script
// family, newest first, in ONE transaction.
//
// The mirror image of /api/scripts/apply. For each version it runs the
// rollback ("down") SQL, copies the ledger row into script_patch_reverted and
// deletes it from script_patch, so the version shows as pending again and can
// be deployed again. "Roll back to v1.0.0" sends every version above v1.0.0;
// they all come off, or none do.
//
// Which rollback runs (lib/deploy/rollback-plan.ts resolveRollback): the copy stored
// on the ledger row wins, because it was written in the same transaction as
// the migration it undoes. The registry copy the page sends (v<ver>.down.sql)
// is used only when the row has none. This route never calls GitHub.
//
// The rules that keep a target's history honest:
//   1. Only versions this database actually applied can be undone.
//   2. Only the NEWEST applied versions can be undone. Undoing v2 while v3 is
//      still applied would run v2's undo under structure v3 has changed.
//   3. Other families applied after the oldest version being undone are
//      listed, so the screen can warn about them.
//   4. Somebody whose role may not roll back here needs an approval given to
//      them for this exact rollback, exactly like a deploy (deploy_approvals
//      rows with action 'revert').
//
// What it does NOT do: bring data back. A rollback restores structure. Rows
// that a DROP removed are gone, and the Deploy screen says so first.
// ---------------------------------------------------------------------------

// Safely quote a PostgreSQL identifier (schema name, column name).
// Same helper as the apply route — wraps in double-quotes, escapes internal ones.
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// Twins of LOCK_TIMEOUT_MS and LOCK_NOT_AVAILABLE in app/api/scripts/apply/route.ts
// (lines 94-98), repeated here the same way quoteIdent is. A rollback waits
// for a lock exactly as long as a deploy does.
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_NOT_AVAILABLE = "55P03";
// A statement that PostgreSQL will not run inside a transaction block.
const NOT_IN_A_TRANSACTION = "25001";

// script_patch.change_type is a constrained VARCHAR; these are its legal values,
// which are also exactly the ChangeLevel union the lineage helper accepts.
const VALID_CHANGE_TYPES: ChangeLevel[] = ["breaking", "additive", "patch", "unknown"];

function asChangeLevel(value: string | null): ChangeLevel {
  return VALID_CHANGE_TYPES.includes(value as ChangeLevel)
    ? (value as ChangeLevel)
    : "unknown";
}

/** Newest version first, the order rollbacks must run in. */
function newestFirst(left: string, right: string): number {
  return compareVersions(right, left);
}

/** Every refusal has the same shape: ok/success false plus a readable error. */
function fail(status: number, payload: Record<string, unknown> & { error: string }) {
  return NextResponse.json({ ok: false, success: false, ...payload }, { status });
}

// A 500 or 503 given before the target was touched. nothingRan says so in a
// field, the way the apply route does, so the attempt is recorded as "refused
// before anything ran" and not as "failed and rolled back".
function failBeforeRun(status: number, payload: Record<string, unknown> & { error: string }) {
  return fail(status, { ...payload, nothingRan: true });
}

// ─── Request body ──────────────────────────────────────────────────────────

type RevertBody = {
  connectionId?: unknown;
  schemaName?: unknown;
  script_name?: unknown;
  /** The versions to undo. Order does not matter; they run newest first. */
  versions?: unknown;
  /** Legacy single-version form, read only when `versions` is absent. */
  version?: unknown;
  /** Legacy registry rollback for `version`, read only when `versions` is absent. */
  sql_content?: unknown;
  /** v<ver>.down.sql from the registry, per version. Used only when the ledger row has no rollback. */
  registryRollbacks?: unknown;
  /** Run everything, then ROLLBACK: reports what would happen and changes nothing. */
  dryRun?: unknown;
  /** Names this run for the Stop button: see lib/deploy/run-limits.ts. */
  runId?: unknown;
};

type RevertRequest = {
  connectionId: number;
  schemaName: string;
  scriptName: string;
  /** Validated, de-duplicated, newest first. */
  versions: string[];
  registry: { version: string; downSql: string }[];
  dryRun: boolean;
  /** The id Stop knows this run by, sent by the page or made here. */
  runId: string;
};

/**
 * Check the body and turn it into a RevertRequest, or return the reason it
 * cannot be one. Everything here is checked before any database is touched.
 */
function parseRequest(body: RevertBody): RevertRequest | string {
  const connectionId = Number(body.connectionId);
  if (!Number.isInteger(connectionId) || connectionId <= 0) {
    return "Pick a connection first: connectionId must be a positive whole number.";
  }

  const scriptName = typeof body.script_name === "string" ? body.script_name.trim() : "";
  if (!scriptName) return "Say which script to roll back: script_name is required.";
  if (scriptName.length > 150) {
    return "script_name is longer than 150 characters, so it cannot name a script in the ledger.";
  }

  const schemaName =
    typeof body.schemaName === "string" && body.schemaName.trim().length > 0
      ? body.schemaName.trim()
      : "public";

  // The legacy body ({version, sql_content}) is the one-version case of the
  // new one. It is read only when `versions` is absent, so a caller that sends
  // both gets the new meaning.
  const legacy = body.versions === undefined;
  const rawVersions: unknown = legacy
    ? typeof body.version === "string" ? [body.version] : undefined
    : body.versions;
  const rawRegistry: unknown =
    legacy && typeof body.version === "string" && typeof body.sql_content === "string"
      ? [{ version: body.version, down_sql: body.sql_content }]
      : body.registryRollbacks;

  if (!Array.isArray(rawVersions) || rawVersions.length === 0) {
    return `Say which versions to roll back: versions must list 1 to ${MAX_ROLLBACK_VERSIONS} versions, like ["2.0.0", "1.1.0"].`;
  }
  // The cap lives in lib/deploy/rollback-plan.ts, shared with the Deploy page and
  // the approvals route: the page never offers a longer rollback, and no
  // approval is recorded for one this route would refuse. A family further
  // back than the cap is rolled back in several steps.
  if (rawVersions.length > MAX_ROLLBACK_VERSIONS) {
    return (
      `A rollback can undo at most ${MAX_ROLLBACK_VERSIONS} versions at a time, and this request ` +
      `lists ${rawVersions.length}. Nothing was rolled back. Roll back in steps: undo the newest ` +
      `${MAX_ROLLBACK_VERSIONS} first, then roll back again.`
    );
  }

  const versions: string[] = [];
  for (const raw of rawVersions) {
    const version = typeof raw === "string" ? raw.trim() : "";
    if (!isValidSemver(version)) {
      return `"${String(raw)}" is not a version number. Use numbers like 1.2.0.`;
    }
    // "1.2" and "1.2.0" are the same version, as everywhere else.
    if (versions.some((seen) => compareVersions(seen, version) === 0)) {
      return `${vLabel(version)} is listed twice. List each version once.`;
    }
    versions.push(version);
  }
  versions.sort(newestFirst);

  const registry: { version: string; downSql: string }[] = [];
  if (rawRegistry !== undefined && rawRegistry !== null) {
    if (!Array.isArray(rawRegistry)) {
      return "registryRollbacks must be a list of {version, down_sql}.";
    }
    for (const entry of rawRegistry) {
      const item = (entry ?? {}) as { version?: unknown; down_sql?: unknown };
      const version = typeof item.version === "string" ? item.version.trim() : "";
      if (!version || !versions.some((wanted) => compareVersions(wanted, version) === 0)) {
        return (
          `The registry rollback for "${String(item.version)}" is for a version this ` +
          `request does not undo. Send rollbacks only for the versions being rolled back.`
        );
      }
      if (typeof item.down_sql !== "string") {
        return `The registry rollback for ${vLabel(version)} has no down_sql text.`;
      }
      // This route owns the transaction. A COMMIT inside the rollback would end
      // it early and make half of the undo permanent, so refuse before any
      // connection is opened. The stored copy is checked the same way once it
      // is read (resolveRollback).
      if (containsTransactionControl(item.down_sql)) {
        return (
          `The registry rollback for ${vLabel(version)} contains COMMIT or ROLLBACK, so it ` +
          `cannot run inside the transaction that protects this rollback. Nothing was run. ` +
          `Remove those statements from the rollback in the Script Editor, or run it by hand ` +
          `from a SQL console.`
        );
      }
      registry.push({ version, downSql: item.down_sql });
    }
  }

  // dryRun has to be true or false. Anything else ("true", 1, "yes") used to
  // count as false, so a caller who clearly meant a rehearsal got a real
  // rollback.
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
    return "dryRun must be true or false. Nothing was run.";
  }

  // runId names this run for the Stop button (POST /api/scripts/cancel). The
  // Deploy page sends one; a caller that does not gets one made here.
  if (body.runId !== undefined && !isRunId(body.runId)) {
    return "runId must be a UUID, as the Deploy page sends. Nothing was run.";
  }

  return {
    connectionId,
    schemaName,
    scriptName,
    versions,
    registry,
    dryRun: body.dryRun === true,
    runId: isRunId(body.runId) ? body.runId.toLowerCase() : randomUUID(),
  };
}

// ─── Ledger rows ───────────────────────────────────────────────────────────

type LedgerRow = {
  id: number;
  version: string;
  title: string | null;
  change_type: string | null;
  applied_at: Date | string | null;
  down_sql: string | null;
  /** Who applied it. Null on rows written before the column existed. */
  applied_by: string | null;
};

type OtherScript = { script_name: string; version: string; applied_at: Date | string | null };

/** One version that passed every check, with the rollback that will run for it. */
type PlannedStep = { row: LedgerRow; sql: string; source: "ledger" | "registry" };

/**
 * The route proper. Wrapped by POST at the bottom of this file, which records
 * the attempt. `attempt` is filled in as each fact about the run is learned,
 * so a rollback refused at step 2 still leaves a row with what was known.
 */
async function runRevert(request: NextRequest, attempt: AttemptContext): Promise<NextResponse> {
  // ─── 1. Only roles that may run deployments ──────────────────────────────
  // As in the apply route: anyone who may see deployments gets this far, and
  // the check below decides whether they may roll back by themselves or only
  // with an approval given to them.
  const gate = await requirePermission("deploy:read");
  if (!gate.ok) return gate.response;
  attempt.action = "revert";
  attempt.orgId = gate.principal.orgId;
  attempt.actor = actorFor(gate.principal);
  // In the trial every rollback is read before it runs (step 8), as every
  // script is in the apply route: all visitors share one database user.
  const trialOrg = isTrialOrg(gate.principal.orgSlug);

  // ─── 2. Parse and validate the body ──────────────────────────────────────
  let body: RevertBody;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return fail(400, { error: "The request body is not valid JSON. Nothing was changed." });
  }

  const parsed = parseRequest(body);
  if (typeof parsed === "string") return fail(400, { error: parsed });

  const { connectionId, schemaName, scriptName: name, versions, dryRun, runId } = parsed;
  // The time limits this run goes by: see lib/run-limits.ts.
  const limits = runLimits({ trial: trialOrg, dryRun });
  attempt.connectionId = connectionId;
  attempt.schemaName = schemaName;
  attempt.dryRun = dryRun;
  attempt.scripts = versions.map((version) => ({ script_name: name, version }));
  const registryCopyFor = (version: string): string | null =>
    parsed.registry.find((entry) => compareVersions(entry.version, version) === 0)?.downSql ??
    null;

  // ─── 3. Saved connection, then who may run on it ─────────────────────────
  let connRow: {
    host: string;
    port: number;
    database_name: string;
    username: string;
    password: string;
    connection_string: string | null;
    ssl: boolean | null;
    ssl_mode: string | null;
    name: string | null;
    execute_role: string | null;
  };

  try {
    // The ssl_mode column is added lazily; make sure it exists before selecting it.
    await syncMetadataTables();
    const result = await pool.query(
      `SELECT host, port, database_name, username, password, connection_string, ssl, ssl_mode, name,
              execute_role
       FROM connections
       WHERE id = $1 AND org_id = $2`,
      [connectionId, gate.principal.orgId]
    );
    // Another organization's connection reads as missing, the same answer a
    // deleted one gets, so this cannot be used to learn which ids exist, and
    // nothing is ever rolled back on a database another organization saved.
    if (result.rows.length === 0) {
      return fail(404, { error: `No saved connection found with id ${connectionId}.` });
    }
    connRow = result.rows[0];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Revert — failed to fetch connection record:", message);
    return failBeforeRun(500, {
      error: "Could not read the saved connection, so nothing was run. Is the app database reachable?",
    });
  }

  // Same rule as the apply route (step 4a): may this caller run anything at all
  // against this particular database? A rollback is an execution like any
  // other — it is the one that drops what a migration added — so a connection
  // marked read-only refuses it for the same reason and with the same sentence.
  //
  // Somebody whose role may not roll back here can still do one exact
  // rollback an Admin approved for them (step 10 claims it), but never on a
  // read-only connection and never as a dry run.
  let onlyWithOwnApproval = false;
  {
    const required = toExecuteRole(connRow.execute_role);
    const who = {
      isAdmin: gate.principal.role === ADMIN_ROLE,
      mayDeploy: hasPermission(gate.principal, "deploy:run"),
    };
    if (!canExecute(who, required)) {
      const shown = connRow.name ?? `connection ${connectionId}`;
      if (required === "none") {
        return fail(403, { error: executeRefusal(shown, gate.principal.roleLabel, required) });
      }
      if (dryRun) {
        return fail(403, { error: askToRunRefusal(shown, true, true), askToRun: true });
      }
      onlyWithOwnApproval = true;
    }
  }

  // ─── 4. Connect, and start collecting NOTICEs ────────────────────────────
  // buildPgConfig decrypts the saved password, and throws when this server's
  // APP_ENCRYPTION_KEY is missing or is not the key it was saved with. Left
  // uncaught, that was a bare 500 with no word on whether anything ran.
  let targetConfig: ReturnType<typeof buildPgConfig>;
  try {
    targetConfig = buildPgConfig({
      host: connRow.host,
      port: connRow.port,
      database: connRow.database_name,
      user: connRow.username,
      password: connRow.password,
      connectionString: connRow.connection_string,
      ssl: Boolean(connRow.ssl),
      sslMode: connRow.ssl_mode,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Revert — could not read the saved connection's credentials:", message);
    return failBeforeRun(500, { error: `Nothing was run. ${credentialsMessage(error)}` });
  }

  // The pool is kept by name: Stop borrows a second connection from it.
  const targetPool = getPoolForConfig(targetConfig);
  let connected: PoolClient;
  try {
    connected = await targetPool.connect();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Revert — could not connect to target DB:", message);
    return failBeforeRun(503, {
      error:
        `Could not connect to target database ` +
        `(${connRow.host}:${connRow.port}/${connRow.database_name}). ` +
        `Check that the database is running and the credentials are correct. ` +
        `Details: ${message}`,
    });
  }
  const client = connected;
  // Errors the connection reports on its own, such as the database ending the
  // session between two queries. Without a listener one would crash the whole
  // server. The first is kept, and the run reports it (lib/deploy/run-limits.ts).
  const clientError = keepFirstClientError(client);

  // PostgreSQL reports cascaded drops ("drop cascades to view x") and skipped
  // IF EXISTS drops as NOTICEs, which are exactly what an operator wants to see
  // after a rollback, or before one in a dry run. Only notices raised while a
  // version's rollback runs are kept; the route's own bookkeeping (CREATE TABLE
  // IF NOT EXISTS says "already exists, skipping") is not the operator's news.
  const notices: { version: string | null; message: string }[] = [];
  let runningVersion: string | null = null;
  const onNotice = (notice: { message?: string }) => {
    if (runningVersion !== null) {
      notices.push({ version: runningVersion, message: notice.message ?? "" });
    }
  };
  client.on("notice", onNotice);

  const quotedSchema = quoteIdent(schemaName);
  const connectionName = connRow.name?.trim() || `${connRow.host}/${connRow.database_name}`;

  let transactionStarted = false;
  let clientReleased = false;
  // Approval bookkeeping: a claimed approval goes back to "approved" unless a
  // COMMIT was attempted. Once COMMIT was sent, the rollback may have taken
  // effect, and the approval must not be spent a second time.
  let claimedApprovalId: number | null = null;
  // Set once the COMMIT came back cleanly, and set when it threw without the
  // server saying what became of it. Between them they decide whether the
  // approval goes back — see the finally block.
  let runCommitted = false;
  let commitOutcomeUnknown = false;
  // This run's entry in the list of runs the Stop button and the time limit
  // can reach (lib/deploy/run-limits.ts). Null until registered.
  let run: RunEntry | null = null;

  // Refuse from inside the transaction: undo it (nothing ran yet), then answer.
  const refuse = async (status: number, payload: Record<string, unknown> & { error: string }) => {
    await client.query("ROLLBACK");
    transactionStarted = false;
    return fail(status, payload);
  };

  try {
    // ─── 4c. Note the run, so Stop and its time limit can reach it ─────────
    //
    // The trial's demo database is shared by every visitor, so it takes only
    // a few runs at once: counted here in this server, then on the database
    // itself, which also sees the runs going on other instances of the app.
    const entry = registerRun(
      {
        runId,
        orgId: gate.principal.orgId,
        connectionId,
        actor: actorFor(gate.principal),
        kind: "rollback",
        trial: trialOrg,
        pool: targetPool,
      },
      limits
    );
    if (entry === "duplicate") {
      return failBeforeRun(409, { code: "duplicate_run", error: DUPLICATE_RUN_MESSAGE });
    }
    if (entry === "busy") {
      return failBeforeRun(429, { code: "trial_busy", error: TRIAL_BUSY_MESSAGE });
    }
    run = entry;
    if (trialOrg) {
      let others: number;
      try {
        others = await countOtherRuns(client);
      } catch (error) {
        console.error(
          "Revert: could not count the trial's runs:",
          error instanceof Error ? error.message : String(error)
        );
        return failBeforeRun(503, { error: BUSY_CHECK_FAILED_MESSAGE });
      }
      if (others >= TRIAL_MAX_CONCURRENT_RUNS) {
        return failBeforeRun(429, { code: "trial_busy", error: TRIAL_BUSY_MESSAGE });
      }
    }

    // ─── 5. The schema has to exist ────────────────────────────────────────
    // Checked before BEGIN so the "no ledger" message below is only ever about
    // a real schema that has no ledger, never about a typo.
    const schemaCheck = await client.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [
      schemaName,
    ]);
    if (schemaCheck.rows.length === 0) {
      return fail(404, {
        code: "no_schema",
        error: `Schema "${schemaName}" does not exist on "${connectionName}". Pick another schema.`,
      });
    }

    // ─── 6. Transaction, lock timeout, locks, search_path ──────────────────
    await client.query("BEGIN");
    transactionStarted = true;
    // Name the session after the run and give it its idle limit, so Stop and
    // the run's time limit can find it; a Stop pressed before this point ends
    // the run here.
    entry.pid = await prepareRunTransaction(client, runId, limits);
    throwIfStopped(entry);

    // Bounded waits: without this a rollback queues forever behind any open
    // transaction on the tables it touches. It also bounds the advisory-lock
    // waits below. 55P03 is turned into a readable message in the catch.
    await client.query(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`);

    // The family lock is the same key the apply route takes (lib/versions/family-lock.ts),
    // so a deploy and a rollback of the same script never interleave. The
    // per-version locks match apply's per-version keys too; they are taken only
    // while the family lock is held, in sorted order, so they cannot deadlock.
    await lockScriptFamilies(client, schemaName, [name]);
    for (const version of [...versions].sort(compareVersions)) {
      await lockScriptVersion(client, schemaName, name, normalizeVersion(version) ?? version);
    }

    // Scope unqualified names in the rollback SQL to the target schema ONLY —
    // `public` is deliberately off the path for the same reason as apply: an
    // unqualified DROP of a relation missing from the target must no-op, not
    // fall through and hit public's same-named table. A schema that holds
    // nothing but installed extensions is added after it, so an unqualified
    // citext still resolves: see runSearchPath.
    const runSettings: RunSettings = {
      searchPath: await runSearchPath(client, schemaName),
      lockTimeoutMs: LOCK_TIMEOUT_MS,
      // Generous, as for a deploy: there only so that a statement that never
      // ends cannot hold the connection for good. See lib/deploy/run-limits.ts.
      statementTimeoutMs: limits.statementMs,
    };

    // Put the settings in place (search_path, and reading strings the way
    // lib/sql/guard did), then note which transaction this is, so a down
    // script that ends it is noticed. See lib/script-transaction.
    await applyRunSettings(client, runSettings);
    const runTransactionId = await currentTransactionId(client);

    // ─── 7. Ledger checks ──────────────────────────────────────────────────
    // 7a. A schema with no script_patch has had nothing applied by this tool.
    const tableCheck = await client.query<{ reg: string | null }>(
      `SELECT to_regclass($1) AS reg`,
      [`${quotedSchema}.script_patch`]
    );
    if (!tableCheck.rows[0]?.reg) {
      return await refuse(409, {
        code: "no_ledger",
        error:
          `Schema "${schemaName}" has no script_patch ledger, so no migration ` +
          `has been applied there. Nothing to revert.`,
      });
    }

    // 7b. down_sql and applied_by are added lazily by the apply route, so ask
    //     the catalog before selecting them. applied_by is read only to carry
    //     it into the archive below: the ledger row is deleted by a rollback,
    //     so if it is not copied across, who applied the version is lost the
    //     moment it is undone — which is the one time an audit trail is asked
    //     to account for it.
    const colCheck = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'script_patch'
          AND column_name IN ('down_sql', 'applied_by')`,
      [schemaName]
    );
    const present = new Set(colCheck.rows.map((row) => row.column_name));
    const downExpr = present.has("down_sql") ? "down_sql" : "NULL::text AS down_sql";
    const byExpr = present.has("applied_by") ? "applied_by" : "NULL::text AS applied_by";

    // 7c. Read the whole family once: the newest-first check needs every
    //     applied version, not only the requested ones. Read inside the
    //     transaction, under the family lock, so nothing changes it until COMMIT.
    const family = await client.query<LedgerRow>(
      `SELECT id, version, title, change_type, applied_at, ${downExpr}, ${byExpr}
         FROM ${quotedSchema}.script_patch
        WHERE script_name = $1`,
      [name]
    );

    const findRow = (version: string) =>
      family.rows.find((row) => compareVersions(row.version, version) === 0);

    const missing = versions.filter((version) => !findRow(version));
    if (missing.length > 0) {
      return await refuse(409, {
        code: "not_applied",
        notApplied: missing,
        // From the Deploy page this means its copy of the ledger is out of
        // date; the page reads it again when it gets this code.
        error:
          `${listVersions(missing)} of "${name}" ${missing.length === 1 ? "is" : "are"} not ` +
          `applied to schema "${schemaName}", so ${missing.length === 1 ? "it" : "they"} can't be ` +
          `rolled back. Nothing was rolled back. Someone may have rolled ` +
          `${missing.length === 1 ? "it" : "them"} back already: check the database again and ` +
          `plan the rollback from what is applied now.`,
      });
    }

    // 7d. Newest first: the request must be exactly the top N applied versions.
    const order = checkNewestFirst(
      family.rows.map((row) => row.version),
      versions
    );
    if (!order.ok && order.mustAlsoUndo.length > 0) {
      const lowest = versions[versions.length - 1];
      const many = order.mustAlsoUndo.length > 1;
      return await refuse(409, {
        code: "not_newest",
        mustAlsoUndo: order.mustAlsoUndo,
        // The Deploy page always sends the newest versions of the ledger it
        // read, so from there this means someone deployed since; the page
        // reads the ledger again when it gets this code.
        error:
          `${listVersions(order.mustAlsoUndo)} of "${name}" ${many ? "are" : "is"} newer than ` +
          `${vLabel(lowest)} and ${many ? "were" : "was"} built on top of it, so ` +
          `${many ? "they have" : "it has"} to be rolled back too, in the same rollback. Nothing ` +
          `was rolled back. This usually means the list of applied versions was out of date: ` +
          `check the database again and plan the rollback from what is applied now.`,
      });
    }

    // ─── 8. Which rollback runs for each version ───────────────────────────
    const plan: PlannedStep[] = [];
    for (const version of versions) {
      const row = findRow(version) as LedgerRow;
      const resolved = resolveRollback(row.down_sql, registryCopyFor(version));
      if ("problem" in resolved) {
        if (resolved.problem === "transaction_control") {
          return await refuse(409, {
            code: "transaction_control",
            version: row.version,
            error:
              `The rollback stored for ${vLabel(row.version)} contains COMMIT or ROLLBACK, so it ` +
              `cannot run inside the transaction that protects this rollback. Run it by hand ` +
              `from a SQL console.`,
          });
        }
        return await refuse(409, {
          code: "no_rollback",
          version: row.version,
          error:
            `${vLabel(row.version)} of "${name}" has no rollback to run. If it is in the GitHub ` +
            `registry, add one in the Script Editor (Add a missing rollback), then reload ` +
            `Deploy. If it was replayed here by Version Sync without one, undo it by hand or ` +
            `fix it forward with a new version.`,
        });
      }
      // Whichever copy runs, the stored one or the registry's, in the trial it
      // runs as the one database user every visitor shares (lib/trial-sql-guard.ts).
      const trialProblem = trialOrg ? trialSqlProblem(resolved.sql) : null;
      if (trialProblem) {
        return await refuse(400, {
          code: "trial_refused",
          version: row.version,
          error: trialSqlRefusal(`The rollback for ${vLabel(row.version)}`, trialProblem),
        });
      }
      plan.push({ row, sql: resolved.sql, source: resolved.source });
    }

    // ─── 9. Later scripts from other families ──────────────────────────────
    // Another family applied after the oldest version being undone may use
    // what this rollback removes, and a DROP ... CASCADE takes its objects
    // with it. They are listed in the answer, so the screen can warn about
    // them.
    //
    // "After" is decided in SQL from the ledger ids being undone: a later
    // applied_at, or the same applied_at and a higher id. Every row one deploy
    // run writes shares one applied_at (the transaction's start time), so a
    // family deployed in the same run would be missed by applied_at alone, and
    // a timestamp sent back from JS would lose its microseconds. The
    // pre-flight route uses the same rule, so its list and this one agree.
    // When none of the rows has an applied_at, "oldest" is empty and nothing
    // is listed.
    const later = await client.query<OtherScript>(
      `SELECT other.script_name, other.version, other.applied_at
         FROM ${quotedSchema}.script_patch AS other
         JOIN (SELECT applied_at, id
                 FROM ${quotedSchema}.script_patch
                WHERE id = ANY($2::int[]) AND applied_at IS NOT NULL
                ORDER BY applied_at, id
                LIMIT 1) AS oldest ON true
        WHERE other.script_name <> $1
          AND (other.applied_at > oldest.applied_at
               OR (other.applied_at = oldest.applied_at AND other.id > oldest.id))
        ORDER BY other.applied_at, other.id
        LIMIT 200`,
      [name, plan.map((step) => step.row.id)]
    );
    const otherScripts: OtherScript[] = later.rows;
    // ─── 10. Somebody who may not roll back here spends their approval ─────
    // After the ledger read, because the approved text is the resolved,
    // ledger-first rollback SQL, newest version first — the same list the
    // Deploy screen hashes with rollbackFingerprintBody when it asks.
    //
    // Somebody whose role may roll back here just does it. Anybody else may
    // only with an approval given to them, for this exact rollback.
    if (onlyWithOwnApproval) {
      let claimed;
      try {
        claimed = await claimApproval({
          // Only an approval given in the caller's organization, which is the
          // one that owns this connection (looked up above inside it).
          orgId: gate.principal.orgId,
          connectionId,
          schemaName,
          scripts: plan.map((step) => ({
            scriptName: name,
            version: step.row.version,
            sqlContent: step.sql,
          })),
          action: "revert",
          requestedBy: gate.principal.email,
        });
      } catch (claimError) {
        console.error("Revert — could not read the approval:", claimError);
        return await refuse(500, {
          error:
            "Could not check the approval for this rollback, so nothing was run and nothing " +
            "changed. Is the app database reachable? Try again.",
        });
      }
      if (!claimed) {
        return await refuse(403, {
          needsApproval: true,
          askToRun: true,
          error: askToRunRefusal(connRow.name ?? `connection ${connectionId}`, false, true),
        });
      }
      claimedApprovalId = claimed.id;
    }

    // ─── 11. Run the rollbacks ─────────────────────────────────────────────
    // The audit table: the DELETE below is what makes a version deployable
    // again (apply's duplicate check and the UNIQUE (script_name, version)
    // index would both refuse it otherwise), but deleting outright would erase
    // the fact that it was ever applied. So each row is copied here first.
    // Deploy's "Rolled back" history reads this table through
    // /api/scripts/preflight.
    //
    // Created here, after every check, so a refused rollback leaves no trace.
    // Rollbacks of two DIFFERENT families in one schema can reach this at the
    // same time, and IF NOT EXISTS is not race-proof in the catalog. The
    // SAVEPOINT matters: swallowing an error inside a transaction would leave
    // it aborted (25P02) without it.
    await client.query("SAVEPOINT script_patch_reverted_setup");
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${quotedSchema}.script_patch_reverted (
          id          SERIAL PRIMARY KEY,
          script_name VARCHAR(150),
          version     VARCHAR(20),
          title       VARCHAR(150),
          change_type VARCHAR(20),
          applied_at  TIMESTAMPTZ,
          applied_by  VARCHAR(320),
          reverted_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          reverted_by VARCHAR(320),
          down_sql    TEXT
        )
      `);
      await client.query("RELEASE SAVEPOINT script_patch_reverted_setup");
    } catch (setupError) {
      const m = (setupError instanceof Error ? setupError.message : String(setupError)).toLowerCase();
      if (!m.includes("already exists") && !m.includes("duplicate key")) throw setupError;
      await client.query("ROLLBACK TO SAVEPOINT script_patch_reverted_setup");
    }

    // applied_by and reverted_by came later than the table, so a schema that
    // has rolled something back before now has neither. Added rather than
    // required: the rows already in there were archived when nothing recorded
    // a name, and NULL says that honestly where a default would invent one.
    await client.query(`
      ALTER TABLE ${quotedSchema}.script_patch_reverted
      ADD COLUMN IF NOT EXISTS applied_by VARCHAR(320)
    `);
    await client.query(`
      ALTER TABLE ${quotedSchema}.script_patch_reverted
      ADD COLUMN IF NOT EXISTS reverted_by VARCHAR(320)
    `);

    // Both columns were TIMESTAMP in earlier builds — a wall clock with the
    // offset discarded — so an audit table meant to say WHEN something was
    // undone could be off by the zone difference. No USING clause: Postgres
    // reads the stored wall clock in the session's zone, the zone that wrote it.
    const oldTypes = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'script_patch_reverted'
          AND column_name IN ('applied_at', 'reverted_at')
          AND data_type = 'timestamp without time zone'`,
      [schemaName]
    );
    for (const { column_name } of oldTypes.rows) {
      await client.query(
        `ALTER TABLE ${quotedSchema}.script_patch_reverted
         ALTER COLUMN ${quoteIdent(column_name)} TYPE TIMESTAMPTZ`
      );
    }

    // Newest first. Every row of one batch gets the same reverted_at, because
    // CURRENT_TIMESTAMP is the start of the transaction — which is also how the
    // history can tell that they came off together.
    for (const step of plan) {
      runningVersion = step.row.version;
      // A Stop that landed between two versions ends the run before the next.
      throwIfStopped(entry);
      // Every down script starts from the same settings. The one before it may
      // have run a plain SET search_path, SET lock_timeout or SET ROLE, which
      // inside a transaction replaces the SET LOCAL for everything after it.
      await applyRunSettings(client, runSettings);
      await client.query(step.sql);
      if ((await currentTransactionId(client)) !== runTransactionId) {
        throw new ScriptEndedTransactionError(
          `The down script for ${vLabel(step.row.version)} ended the rollback's transaction ` +
            `itself (with a COMMIT, END or ROLLBACK the script check did not recognise).`
        );
      }

      await client.query(
        `INSERT INTO ${quotedSchema}.script_patch_reverted
           (script_name, version, title, change_type, applied_at, applied_by,
            reverted_at, reverted_by, down_sql)
         VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP, $7, $8)`,
        [
          name,
          step.row.version,
          step.row.title,
          step.row.change_type,
          step.row.applied_at,
          // Copied from the ledger row, not from whoever is reverting: the
          // archive has to say who put the version there as well as who took
          // it out, and those are usually two different people. ?? null because
          // a ledger without the column hands back no key at all, and an
          // undefined bound value is left to the driver to interpret.
          step.row.applied_by ?? null,
          actorFor(gate.principal),
          step.sql,
        ]
      );

      const deleted = await client.query(`DELETE FROM ${quotedSchema}.script_patch WHERE id = $1`, [
        step.row.id,
      ]);
      if (deleted.rowCount !== 1) {
        // Should be unreachable — the family lock is held and this id was read
        // in the same transaction. Fail loudly rather than commit a rollback
        // that left the version still marked as applied.
        throw new Error(
          `Expected to remove 1 ledger row for ${vLabel(step.row.version)}, removed ${deleted.rowCount}.`
        );
      }
    }
    runningVersion = null;

    const undone = plan.map((step) => step.row.version);
    const results = plan.map((step) => ({ version: step.row.version, source: step.source }));
    const noticeNote =
      notices.length > 0
        ? ` PostgreSQL also reported: ${notices
            .slice(0, 10)
            .map((n) => (n.version ? `${vLabel(n.version)}: ${n.message}` : n.message))
            .join("; ")}${notices.length > 10 ? `; and ${notices.length - 10} more` : ""}.`
        : "";

    // The database may have ended the session between two queries (it then
    // says so on the connection, not in a query's answer), and Stop may have
    // landed after the last statement. Either way the run goes no further.
    if (clientError()) throw clientError();
    throwIfStopped(entry);

    // ─── 12. Dry run: undo everything and report ───────────────────────────
    if (dryRun) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return NextResponse.json({
        ok: true,
        success: true,
        dryRun: true,
        schema: schemaName,
        versions: undone,
        results,
        notices,
        otherScripts,
        message:
          `Dry run passed: the rollback of ${listVersions(undone)} ran without errors and was ` +
          `then undone. Nothing changed, except that sequence numbers the script used ` +
          `are not given back.${noticeNote}`,
      });
    }

    // ─── 13. Real run: COMMIT ──────────────────────────────────────────────
    // A COMMIT that throws splits in two, and the split matters to the reader.
    //
    // If the connection dropped, the server may or may not have committed and
    // nothing on this side can tell. Saying "nothing was changed" could be
    // false, so say what is known and keep the approval spent.
    //
    // If the server ANSWERED, it refused the commit and rolled the rollback
    // back itself — definitely, and it said why. Telling that reader to go and
    // check the Deploy screen for themselves hides an error that already names
    // the problem. See lib/commit-outcome.
    //
    // From this point Stop answers "too late": a COMMIT is never cancelled.
    beginCommit(entry);
    try {
      await client.query("COMMIT");
    } catch (commitError) {
      transactionStarted = false;
      if (commitOutcomeIsUnknown(commitError)) {
        commitOutcomeUnknown = true;
        console.error("Revert — COMMIT failed, outcome unknown:", commitError);
        return fail(500, {
          outcomeUnknown: true,
          error:
            `The connection dropped while committing the rollback, so it is not known whether ` +
            `it took effect. Reload Deploy - if ${vLabel(undone[undone.length - 1])} shows as ` +
            `pending, the rollback went through.`,
        });
      }
      // A refusal leaves the connection perfectly usable, so it is NOT marked
      // broken here: destroying a healthy pooled connection over a constraint
      // error costs the next request a fresh connect for nothing.
      const said =
        describeCommitError(commitError) ||
        (commitError instanceof Error ? commitError.message : String(commitError));
      console.error("Revert — the server refused the COMMIT:", commitError);
      return fail(500, {
        results,
        error:
          `PostgreSQL refused to commit the rollback of ${listVersions(undone)} and undid it, ` +
          `so nothing was changed and every version in this rollback is still applied. A ` +
          `constraint marked DEFERRABLE is checked at the commit rather than at the statement ` +
          `that tripped it, which is why this surfaced only at the end. PostgreSQL said: ${said}`,
      });
    }
    transactionStarted = false;
    runCommitted = true;
    // The run no longer holds a transaction, so it stops counting towards the
    // trial's limit and a late Stop hears that it has finished.
    unregisterRun(entry);

    // ─── 14. Release the client, then advance lineage ──────────────────────
    // Released BEFORE the lineage advance, which re-introspects the target on
    // its own connection. The notice listener comes off first: the client goes
    // back to a pool, and the listener must not follow it to the next request.
    client.off("notice", onNotice);
    // Closed, not pooled: the down script may have run a plain SET, which
    // outlives the transaction. See step 6 of the apply route.
    client.release(true);
    clientReleased = true;

    // A rollback changes the live structure as much as a deploy does, so a
    // tracked baseline moves with it — otherwise the next drift check reports
    // our own rollback as drift. One lineage entry for the whole batch. Its
    // bump is graded from the structure itself: the level stored on each
    // version describes the forward change, and undoing it is the opposite one
    // (undoing an added column drops it). The loudest stored level is only the
    // fallback for a lineage HEAD with no snapshot to compare with.
    // Best-effort: the rollback is already committed, so a bookkeeping failure
    // must not fail the response.
    let lineageNote = "";
    try {
      const lineage = await recordAppliedMigrationToLineage({
        orgId: gate.principal.orgId,
        connectionId,
        schemaName,
        targetConfig,
        changeLevel: loudestChangeLevel(plan.map((step) => asChangeLevel(step.row.change_type))),
        levelFromStructure: true,
        name: `Revert ${name} ${undone.map(vLabel).join(", ")}`,
        sqlRef: null,
      });
      // The number counts saved snapshots. It is not a script version, so
      // the sentence says "snapshot" and never puts it beside a "v".
      if (lineage.advanced) {
        lineageNote = ` A new snapshot of the schema (snapshot ${lineage.version}) was saved as its tracked baseline.`;
      }
    } catch (lineageError) {
      console.error(
        "Revert — lineage advance failed (rollback already committed, response unaffected):",
        lineageError
      );
    }

    // ─── 15. Tell the operator where the script stands now ─────────────────
    const remaining = family.rows
      .map((row) => row.version)
      .filter((version) => !undone.some((gone) => compareVersions(gone, version) === 0))
      .sort(newestFirst);
    const where =
      undone.length === 1
        ? `Rolled back ${vLabel(undone[0])} of "${name}" in schema "${schemaName}". It shows as ` +
          `pending again and can be deployed.`
        : `Rolled back ${listVersions(undone)} of "${name}" in schema "${schemaName}" - ` +
          (remaining.length > 0
            ? `this script is back at ${vLabel(remaining[0])}.`
            : `no version of this script is applied now.`);

    return NextResponse.json({
      ok: true,
      success: true,
      dryRun: false,
      // The oldest version undone: the one the page shows as pending first.
      version: undone[undone.length - 1],
      versions: undone,
      schema: schemaName,
      results,
      notices,
      message: `${where}${lineageNote}${noticeNote}`,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Revert — ROLLBACK itself failed:", rollbackError);
      }
      transactionStarted = false;
    }

    const message = error instanceof Error ? error.message : String(error);
    const pgCode = (error as { code?: string }).code;
    console.error("Revert — rollback failed:", message);

    // Part of the down script may be committed, so "nothing was changed" may
    // be false. Like a COMMIT that never reported back, the approval stays spent.
    if (error instanceof ScriptEndedTransactionError) {
      commitOutcomeUnknown = true;
      return fail(500, {
        outcomeUnknown: true,
        error:
          `${message} Anything it ran before that point may already be committed to ` +
          `schema "${schemaName}"${dryRun ? ", even though this was a dry run" : ""}, and ` +
          `the ledger was not updated. Do not run this again. Compare the schema to see ` +
          `what changed, and take the COMMIT, END or ROLLBACK out of the down script.`,
      });
    }

    // A run that hit one of its time limits, was stopped with the Stop
    // button, or had its session ended by the database is not a broken
    // rollback either. See lib/deploy/run-limits.ts.
    const stopped = runStopMessage([error, clientError()], run, {
      kind: "rollback",
      dryRun,
      trial: trialOrg,
      limits,
      subject: runningVersion ? `The rollback of ${vLabel(runningVersion)} of "${name}"` : null,
    });
    if (stopped) return fail(503, { code: "run_stopped", error: stopped });

    // A lock timeout is not a broken rollback, and "canceling statement due to
    // lock timeout" does not tell the operator that trying again is the fix.
    if (pgCode === LOCK_NOT_AVAILABLE) {
      return fail(503, {
        error:
          `The rollback waited ${LOCK_TIMEOUT_MS / 1000} seconds for another session to ` +
          `release a table it needs and gave up. Nothing was changed. Try again when the ` +
          `database is quiet, or check whether a deploy or rollback of this script is running.`,
      });
    }

    // A statement PostgreSQL will not run inside a transaction, such as DROP
    // INDEX CONCURRENTLY. Its own words do not say that the transaction is
    // this route's, or what to do about it.
    if (pgCode === NOT_IN_A_TRANSACTION) {
      return fail(500, {
        error:
          `The down script for ${vLabel(runningVersion ?? versions[0])} has a statement that ` +
          `PostgreSQL will not run inside a transaction, such as DROP INDEX CONCURRENTLY or ` +
          `VACUUM. Schema Studio runs a whole rollback as one transaction so that a failed ` +
          `one can be undone, so this statement cannot be run from here. Take the word ` +
          `CONCURRENTLY out of the down script, or run that one statement yourself. Nothing ` +
          `was changed - every version in this rollback is still applied. PostgreSQL said: ${message}`,
      });
    }

    // Before any rollback SQL ran, name the first (newest) version.
    // Say which run this was, a dry run or the real one, and what to do next.
    const failedVersion = vLabel(runningVersion ?? versions[0]);
    const said = message.replace(/[.\s]+$/, "");
    return fail(500, {
      error:
        (dryRun
          ? `The dry run of the rollback failed at ${failedVersion}. A dry run writes nothing, so nothing was changed. `
          : `The real rollback failed at ${failedVersion}, so nothing was changed. `) +
        `Every version in this rollback is still applied. PostgreSQL said: ${said}. ` +
        `What to do next: if the database was changed by hand after the deploy, undo that ` +
        `change and try again. If the rollback SQL itself is wrong, it can't be edited. ` +
        `Deploy a new version from Script Editor that makes the change instead.`,
    });
  } finally {
    // The run is over whichever way it ended: Stop and its timer let go of it.
    if (run) unregisterRun(run);
    // An approval spent on a run that did not commit goes back to "approved",
    // so the operator can fix the problem and press Roll back again without
    // asking a second time. Best-effort.
    //
    // The one exception is a COMMIT that never reported back: the rollback may
    // have landed, and handing the approval back would leave a one-click re-run
    // of work that might already be done under a screen that has just said it
    // does not know.
    if (claimedApprovalId !== null && !runCommitted && !commitOutcomeUnknown) {
      try {
        await releaseApproval(gate.principal.orgId, claimedApprovalId);
      } catch (releaseError) {
        console.error("Revert — could not return the approval:", releaseError);
      }
    }
    if (!clientReleased) {
      client.off("notice", onNotice);
      // Always closed, for the reason at step 14, and also when its ROLLBACK
      // failed and it may still be inside the transaction.
      client.release(true);
    }
  }
}

/**
 * Run the rollback, then record that it was attempted, the way the apply
 * route does (see the note above its POST).
 *
 * A rollback that worked leaves a row in the target's script_patch_reverted
 * table. One that was refused, failed half way or ended with an unknown
 * commit left nothing at all, and those are the ones somebody has to be able
 * to look up later. The row goes to the metadata database, on its own
 * connection, so the rollback's ROLLBACK cannot take it away.
 *
 * Recording cannot change the answer: it reads a clone of the response and
 * swallows its own errors.
 */
export async function POST(request: NextRequest) {
  const attempt: AttemptContext = {};
  const response = await runRevert(request, attempt);

  let body: AttemptResponseBody | null = null;
  try {
    // A clone, because a response body can only be read once. Some answers
    // (the sign-in gate's) carry no JSON at all.
    body = (await response.clone().json()) as AttemptResponseBody;
  } catch {
    body = null;
  }
  await recordDeployAttempt(attempt, response.status, body);

  return response;
}
