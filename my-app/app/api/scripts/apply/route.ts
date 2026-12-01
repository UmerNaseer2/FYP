import { NextRequest, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth-guard";
import { actorFor } from "@/lib/auth-mode";
import { askToRunRefusal, canExecute, executeRefusal, toExecuteRole } from "@/lib/connection-access";
import { ADMIN_ROLE, hasPermission } from "@/lib/permissions";
import { claimApproval, releaseApproval } from "@/lib/approvals-db";
import type { AttemptContext, AttemptResponseBody } from "@/lib/deploy-attempts";
import { recordDeployAttempt } from "@/lib/deploy-attempts-db";
import pool, { syncMetadataTables } from "@/lib/version-db";
import type { PoolClient } from "pg";
import { getPoolForConfig } from "@/lib/postgres";
import { buildPgConfig } from "@/lib/connection-config";
import { credentialsMessage } from "@/lib/secret-store";
import {
  containsTransactionControl,
  enumAddValueTypeName,
  extractEnumAddValues,
  hasExecutableSql,
} from "@/lib/sql-guard";
import { ScriptEndedTransactionError, currentTransactionId } from "@/lib/script-transaction";
import { applyRunSettings, runSearchPath, type RunSettings } from "@/lib/run-settings";
import { lockScriptFamilies, lockScriptVersion } from "@/lib/family-lock";
import { recordAppliedMigrationToLineage } from "@/lib/lineage-db";
import { loudestChangeLevel, type ScriptChangeType } from "@/lib/change-type";
import { commitOutcomeIsUnknown, describeCommitError } from "@/lib/commit-outcome";
import { checkApplications, readAppliesToHeader } from "@/lib/application-targeting";
import { readApplications } from "@/lib/application-read";
import { archiveAppliedVersions, type ArchivedVersion } from "@/lib/registry-archive";
import { isTrialOrg } from "@/lib/trial-rules";
import { trialSqlProblem, trialSqlRefusal } from "@/lib/trial-sql-guard";
import { retiredRunMessage, retiredVersionsInRun } from "@/lib/github/retired-versions";
import { randomUUID } from "node:crypto";
import { isRunId } from "@/lib/run-id";
import { warningCollector } from "@/lib/deploy/run-warnings";
import {
  REHEARSAL_LOST_ITS_PLACE,
  rehearsalOnlyFailure,
  rollbackKeepsItsEffects,
} from "@/lib/deploy/rollback-rehearsal";
import {
  beginCommit,
  BUSY_CHECK_FAILED_MESSAGE,
  countOtherRuns,
  DUPLICATE_RUN_MESSAGE,
  keepFirstClientError,
  prepareRunTransaction,
  QUERY_CANCELED,
  registerRun,
  runLimits,
  runStopMessage,
  throwIfStopped,
  TRIAL_BUSY_MESSAGE,
  TRIAL_MAX_CONCURRENT_RUNS,
  unregisterRun,
  type RunEntry,
} from "@/lib/run-limits";
import {
  checkForwardOnly,
  readScriptLevel,
  scriptLabel,
  type ForwardOnlyProblem,
} from "@/lib/deploy-risk";

// script_patch.version is VARCHAR(20)
const MAX_VERSION_LENGTH = 20;

/** One migration as a caller sends it — every field still unvalidated. */
type ScriptInput = {
  script_name?: string;
  sql_content?: string;
  down_sql?: string;
  version?: string;
  title?: string;
  description?: string;
  change_type?: string;
  source_ref?: string;
};

/** One migration in a run, after validation and normalising. */
type ScriptJob = {
  scriptName: string;
  version: string;
  sqlContent: string;
  downSql: string | null;
  title: string;
  description: string | null;
  /**
   * The level stored in script_patch.change_type and handed to lineage: the
   * SQL's own level, raised to the caller's change_type when that is louder
   * (lib/deploy/risk's readScriptLevel). Never "unknown".
   */
  changeType: ScriptChangeType;
  sourceRef: string | null;
};

/** What happened to one migration in a run, as reported back to the caller. */
type ScriptOutcome = {
  script_name: string;
  version: string;
  /**
   * "unknown" is the honest answer to exactly one question: the COMMIT itself
   * threw. Everything else here is something this route watched happen, but a
   * COMMIT that errors on the client end may still have succeeded on the
   * server — a dropped connection during the commit looks identical from here
   * whether the server committed or not. Reporting those rows "skipped" would
   * be the route asserting something it cannot see.
   */
  status: "applied" | "rehearsed" | "failed" | "skipped" | "unknown";
  /** How many statements PostgreSQL ran for it. */
  statements?: number;
  error?: string;
  /**
   * What PostgreSQL warned about while it ran, such as an owner change the
   * login may not make (see lib/deploy/run-warnings.ts). Left out when it
   * raised none.
   */
  warnings?: string[];
  /** How many warnings came after the ones listed. */
  moreWarnings?: number;
  /**
   * Dry runs only: how this version's rollback (down) script did when the
   * rehearsal tried it. "none" means the version carries no rollback, and
   * "not_checked" means the rehearsal stopped at a later version first.
   * A warning only: it never fails the dry run. See rehearseRollbacks.
   */
  rollbackCheck?: RollbackCheck;
  /** What PostgreSQL said when the rollback failed in the rehearsal. */
  rollbackError?: string;
  /** What PostgreSQL warned about while the rollback ran in the rehearsal. */
  rollbackWarnings?: string[];
  /**
   * Why a rollback is "not_checked", in plain words, when the reason is its
   * own: it was not safe to try, or the try was cut short. Left out for a
   * rollback that was simply never reached.
   */
  rollbackNote?: string;
};

type RollbackCheck = "ok" | "failed" | "none" | "not_checked";

/**
 * Errors that say the run itself was cut short, not that a rollback script is
 * wrong: a statement someone cancelled, or a session the database ended.
 * rehearseRollbacks hands these on to the route's catch block, which already
 * knows how to word each one.
 *
 * A lock that never came free (55P03) and the statement time limit (57014,
 * "statement timeout") are NOT in this list. Inside the rehearsal they end
 * the rehearsal only: the migrations themselves ran, so the dry run's result
 * stands. See rehearsalOnlyFailure.
 */
const RUN_CUT_SHORT_CODES = new Set(["25P03", "57P01", "57P02", "57P03"]);

/** True when this failure of a rollback script means the whole run must stop. */
function rehearsalCutShort(failure: unknown): boolean {
  const code = (failure as { code?: string } | null)?.code;
  if (!code) return false;
  if (RUN_CUT_SHORT_CODES.has(code)) return true;
  // 57014 with any wording but the time limit's: Stop, maybe pressed on
  // another copy of the app, or an administrator's cancel.
  const said = failure instanceof Error ? failure.message : String(failure);
  return code === QUERY_CANCELED && !/statement timeout/i.test(said);
}

/**
 * Dry runs only: try each version's rollback (down) script, newest first.
 *
 * A real run stores the rollback beside the version and nothing changes it
 * afterwards, so a rollback that cannot run is otherwise found on the day
 * someone needs it. The dry run has just run every migration inside its
 * transaction, which is the one moment the rollbacks can be tried against the
 * schema they will meet.
 *
 * Everything here happens inside a SAVEPOINT that is rolled back, and the
 * caller rolls the whole transaction back straight after. The savepoint's
 * name ends in random letters, so a rollback script cannot name it. The
 * checks are the ones the migrations get: the same script check, the same
 * run settings before each script, and the same transaction id check
 * afterwards. A rollback that ends the transaction throws
 * ScriptEndedTransactionError and the route reports it the way it reports a
 * migration that did.
 *
 * It stops at the first rollback that fails or cannot be checked, and at the
 * first version with no rollback, because the versions before it would then
 * be tried against a schema their rollback will never meet. Those stay
 * "not_checked".
 *
 * A rollback is "not_checked", with the reason in rollbackNote, when:
 *   - it calls something a ROLLBACK does not undo, such as setval (it is
 *     then not run at all);
 *   - it waited too long for a lock, or hit the statement time limit;
 *   - it failed for a reason that only exists inside the dry run's
 *     transaction (lib/deploy/rollback-rehearsal.ts).
 *
 * Whatever happens to a rollback is written on its outcome and nothing else:
 * the dry run still succeeds. Only a run that was stopped, a session that
 * ended, or a rollback that ended the transaction fails it.
 */
async function rehearseRollbacks(
  client: PoolClient,
  queue: ScriptJob[],
  outcomes: ScriptOutcome[],
  check: {
    runSettings: RunSettings;
    runTransactionId: string | null;
    entry: RunEntry;
    clientError: () => unknown;
  }
): Promise<void> {
  queue.forEach((job, index) => {
    outcomes[index].rollbackCheck = job.downSql ? "not_checked" : "none";
  });

  // Hex only, so the name needs no quoting.
  const savepoint = `rollback_rehearsal_${randomUUID().replace(/-/g, "")}`;
  const endedTransaction = (job: ScriptJob) =>
    new ScriptEndedTransactionError(
      `The rollback of ${scriptLabel(job.scriptName, job.version)} ended this run's transaction ` +
        `itself (with a COMMIT, END or ROLLBACK the script check did not recognise).`
    );

  await client.query(`SAVEPOINT ${savepoint}`);
  for (let index = queue.length - 1; index >= 0; index--) {
    const job = queue[index];
    const outcome = outcomes[index];
    if (!job.downSql) break;
    throwIfStopped(check.entry);

    // Step 3 already refused a rollback with a COMMIT in it. Asked again
    // here so this function is safe whoever calls it.
    if (containsTransactionControl(job.downSql)) {
      outcome.rollbackCheck = "failed";
      outcome.rollbackError = "It contains a COMMIT, END or ROLLBACK statement.";
      break;
    }

    // A call the dry run's ROLLBACK would not take back. Not run at all.
    const keeps = rollbackKeepsItsEffects(job.downSql);
    if (keeps) {
      outcome.rollbackNote = keeps;
      break;
    }

    await applyRunSettings(client, check.runSettings);
    const collector = warningCollector();
    client.on("notice", collector.listener);
    let failure: unknown = null;
    try {
      await client.query(job.downSql);
    } catch (error) {
      failure = error;
    } finally {
      client.off("notice", collector.listener);
    }

    if (failure) {
      if (check.entry.stopReason || check.clientError() || rehearsalCutShort(failure)) {
        throw failure;
      }
      const notTheScript = rehearsalOnlyFailure(failure);
      if (notTheScript) {
        outcome.rollbackNote = notTheScript;
      } else {
        outcome.rollbackCheck = "failed";
        outcome.rollbackError = failure instanceof Error ? failure.message : String(failure);
      }
      // The failed statement left the transaction refusing every statement.
      // Going back to the savepoint is what makes it usable again, so the id
      // check below it can be asked. If the savepoint is gone, nothing can be
      // asked: the rollback either ended the transaction before it failed or
      // released a savepoint from before the rehearsal, and the two cannot be
      // told apart from here. So that is reported as the first, the careful
      // answer.
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } catch (savepointError) {
        if (check.clientError()) throw savepointError;
        throw endedTransaction(job);
      }
      if ((await currentTransactionId(client)) !== check.runTransactionId) throw endedTransaction(job);
      return;
    }

    if ((await currentTransactionId(client)) !== check.runTransactionId) throw endedTransaction(job);
    outcome.rollbackCheck = "ok";
    const warned = collector.result();
    if (warned.warnings?.length) outcome.rollbackWarnings = warned.warnings;
  }

  // Every rollback that ran had its transaction id checked just above, so
  // this is still the run's own transaction. If the savepoint is gone all the
  // same, a rollback released a savepoint from before the rehearsal. The
  // caller's ROLLBACK undoes everything either way, so this is a rehearsal
  // that can't be trusted, not a failed dry run.
  try {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
  } catch (savepointError) {
    if (check.clientError()) throw savepointError;
    outcomes.forEach((outcome) => {
      if (outcome.rollbackCheck !== "ok") return;
      outcome.rollbackCheck = "not_checked";
      outcome.rollbackNote = REHEARSAL_LOST_ITS_PLACE;
      delete outcome.rollbackWarnings;
    });
  }
}

/**
 * The part of a node-postgres result the dry-run report reads.
 *
 * A query with no values array goes over the simple protocol, so one string can
 * hold many statements and the library hands back an ARRAY of results, one per
 * statement — a shape its own QueryResult type does not describe.
 */
type PgExecResult = { command?: string; rowCount?: number | null };

/**
 * PostgreSQL's "unsafe use of new value of enum type" error.
 *
 * Raised when a statement uses a label that ALTER TYPE … ADD VALUE added in the
 * same transaction. A real apply never sees it — those statements are hoisted
 * out and committed first — so under a dry run it means the rehearsal hit a
 * limit of rehearsing, not a fault in the script. The SQLSTATE only exists from
 * PostgreSQL 12, hence the message fallback for older servers.
 */
const UNSAFE_NEW_ENUM_VALUE = "55P04";

/**
 * How long a migration waits for a lock before giving up (see step 8).
 *
 * Fifteen seconds is a judgement call, not a measurement: long enough to ride
 * out the ordinary short transaction that happens to be reading the table when
 * the deploy lands, short enough that a genuinely busy table fails the deploy
 * rather than blocking everyone behind it.
 */
const LOCK_TIMEOUT_MS = 15_000;

/** PostgreSQL's SQLSTATE for "gave up waiting for a lock" (lock_not_available). */
const LOCK_NOT_AVAILABLE = "55P03";

/**
 * PostgreSQL's SQLSTATE for "this statement cannot run inside a transaction
 * block" (active_sql_transaction): CREATE INDEX CONCURRENTLY, VACUUM, CREATE
 * DATABASE and a few more. Checked on PostgreSQL 18.
 */
const NOT_IN_A_TRANSACTION = "25001";

// Safely quote a PostgreSQL identifier (schema name, table name).
// Wraps in double-quotes and escapes any internal double-quotes.
// Prevents SQL injection when the schema name comes from user input.
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * A failure answer, with a sentence added when step 7 had already added enum values.
 *
 * Those statements run before the transaction and PostgreSQL cannot remove an
 * enum value, so they stay when the run fails and is rolled back. A failure
 * answer that only says "nothing was applied" would leave a difference in the
 * database that nobody can explain. Empty when nothing was added early (every
 * dry run, and every run without such a statement).
 */
function withEnumValuesThatStay(text: string, hoisted: string[]): string {
  if (hoisted.length === 0) return text;
  const ran = hoisted.length === 1 ? "One statement" : `${hoisted.length} statements`;
  // PostgreSQL's own messages end without a full stop, the route's end with one.
  const sentence = text.trim().replace(/\.$/, "");
  return (
    `${sentence}. ${ran} of this run did not roll back: an enum value is added before the ` +
    `transaction, and PostgreSQL cannot remove an enum value, so it stays: ${hoisted.join(" ")}`
  );
}

/**
 * Create the ledger table this route writes to, and bring an older one up to
 * date. Idempotent — safe to re-run on every request.
 *
 * Called BEFORE BEGIN deliberately: DDL inside a transaction is fine in
 * PostgreSQL, but running it outside keeps the migration transaction focused on
 * the user's SQL and the audit INSERT. If any step here fails, the caller has
 * not issued BEGIN yet, so its catch block skips ROLLBACK and reports the setup
 * error as-is.
 *
 * Because it commits as it goes, a dry run must not call it — see the dryRun
 * guard at the call site.
 */
async function ensureScriptPatchTable(
  client: PoolClient,
  quotedSchema: string,
  schemaName: string
): Promise<void> {
  // 7a. Create the table if it doesn't exist yet.
  //     Includes script_name so fresh installs get the full schema.
  //
  //     `CREATE TABLE IF NOT EXISTS` is NOT concurrency-safe at the catalog
  //     level: two first-time applies to the same brand-new schema can race
  //     here, and the loser gets a duplicate-key / "already exists" error even
  //     though the table now exists. Swallow exactly that race — the goal
  //     ("ensure the table exists") is met either way, and the real duplicate
  //     guard is the version check + advisory lock further down.
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${quotedSchema}.script_patch (
        id          SERIAL PRIMARY KEY,
        script_name VARCHAR(150) NOT NULL DEFAULT 'unknown',
        version     VARCHAR(20)  NOT NULL,
        title       VARCHAR(150),
        description TEXT,
        change_type VARCHAR(20)  NOT NULL
                      CHECK (change_type IN ('breaking', 'additive', 'patch', 'unknown')),
        source_ref  TEXT,
        sql_content TEXT,
        down_sql    TEXT,
        applied_by  VARCHAR(320),
        applied_at  TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } catch (setupError) {
    const m = (setupError instanceof Error ? setupError.message : String(setupError)).toLowerCase();
    if (!m.includes("already exists") && !m.includes("duplicate key")) {
      throw setupError;
    }
    // benign concurrent-creation race — the table exists, carry on.
  }

  // 7b. Bring a table made by an older version of this app up to date.
  //
  //     The catalog is read first and an ALTER runs only for a column that is
  //     missing. ALTER TABLE ... ADD COLUMN IF NOT EXISTS takes an ACCESS
  //     EXCLUSIVE lock even when the column is already there (checked on
  //     PostgreSQL 18), so running the five of them on every deploy made this
  //     step wait behind any open transaction that had touched the ledger, and
  //     made every new reader of the ledger wait behind this step. The usual
  //     run now finds every column in place and takes no strong lock at all.
  const ledgerColumns = await client.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'script_patch'`,
    [schemaName]
  );
  const columnTypes = new Map(
    ledgerColumns.rows.map((row) => [row.column_name, row.data_type] as const)
  );

  // The columns added after the first version of the ledger, oldest first:
  //   script_name  the script family (before it, a ledger held one family).
  //   source_ref   where the script came from. Nullable, so old rows and
  //                ad-hoc applies need no value.
  //   sql_content  the exact SQL applied, so Version Sync can replay a ledger
  //                onto a schema that is behind.
  //   down_sql     the script that undoes this one, recorded at apply time so
  //                the row carries its own rollback.
  //   applied_by   who ran this version (spec 07, auditing). Nullable, because
  //                rows written before it existed have no honest answer. 320
  //                characters is the longest address RFC 5321 allows.
  const laterColumns: [string, string][] = [
    ["script_name", "VARCHAR(150) NOT NULL DEFAULT 'unknown'"],
    ["source_ref", "TEXT"],
    ["sql_content", "TEXT"],
    ["down_sql", "TEXT"],
    ["applied_by", "VARCHAR(320)"],
  ];
  for (const [column, definition] of laterColumns) {
    if (columnTypes.has(column)) continue;
    // IF NOT EXISTS stays: another deploy may have added it since the read.
    await client.query(`
      ALTER TABLE ${quotedSchema}.script_patch
      ADD COLUMN IF NOT EXISTS ${column} ${definition}
    `);
  }

  // 7b-6. applied_at used to be TIMESTAMP — a wall clock with the offset
  //       thrown away. Postgres wrote it by down-casting CURRENT_TIMESTAMP
  //       through the session's zone, and node-postgres reads a no-zone value
  //       back as local time in the Node process, so the ledger reported an
  //       instant that was wrong by however much those two zones differ. On a
  //       host where both are UTC the two errors cancel, which is why it was
  //       invisible for so long.
  //
  //       No USING clause on purpose: with none, Postgres interprets the stored
  //       wall clock in the session's zone — the same interpretation that wrote
  //       it. Naming a zone would silently move every existing row unless it
  //       happened to match.
  //
  //       Guarded by the catalog, not run blindly: ALTER TYPE rewrites the table
  //       under an ACCESS EXCLUSIVE lock, and this runs at the top of every
  //       deploy.
  if (columnTypes.get("applied_at") === "timestamp without time zone") {
    await client.query(`
      ALTER TABLE ${quotedSchema}.script_patch
      ALTER COLUMN applied_at TYPE TIMESTAMPTZ
    `);
  }

  // 7c. Add a UNIQUE index so the DB itself enforces one row per
  //     (script_name, version) pair — preventing race-condition duplicates
  //     even when two apply calls land simultaneously.
  //     Best-effort: if old rows have duplicate versions under the 'unknown'
  //     family (from before script_name existed), index creation fails here
  //     but uniqueness is still enforced by the SELECT check in step 8.
  //
  //     Asked for only when it is missing, for the same reason as the columns:
  //     CREATE INDEX IF NOT EXISTS locks the table against writers before it
  //     looks for the name, so it too waited behind another deploy's open
  //     transaction.
  const indexThere = await client.query(
    `SELECT 1 FROM pg_indexes
      WHERE schemaname = $1 AND indexname = 'script_patch_name_version_idx'`,
    [schemaName]
  );
  if (indexThere.rows.length > 0) return;
  try {
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS script_patch_name_version_idx
      ON ${quotedSchema}.script_patch (script_name, version)
    `);
  } catch (indexError) {
    // Giving up on a lock is not "old rows have duplicates": let it reach the
    // route's catch block, which answers with the lock timeout message.
    if ((indexError as { code?: string }).code === LOCK_NOT_AVAILABLE) throw indexError;
    console.warn(
      "Apply — could not create unique index on script_patch " +
      "(existing rows may have duplicate versions under 'unknown'). " +
      "Uniqueness is still checked at INSERT time via the SELECT below."
    );
  }
}

/**
 * Run the script's `ALTER TYPE … ADD VALUE IF NOT EXISTS` statements on their
 * own, in autocommit, before the migration transaction opens.
 *
 * PostgreSQL will not let a value added by `ALTER TYPE … ADD VALUE` be USED
 * by another statement in the same transaction — it raises "unsafe use of
 * new value". Since step 8 runs the whole script as one transaction, a
 * perfectly correct migration that adds an enum label and then, say, builds
 * an index whose WHERE clause mentions it would fail halfway through.
 *
 * So those statements run first, on their own, in autocommit. Only the
 * ones written with IF NOT EXISTS qualify, which means the copy left in the
 * script turns into a no-op instead of an "already exists" error. Nothing
 * is lost if the migration later rolls back: an enum label nothing
 * references is inert, and the next run finds it already there.
 *
 * Committing is the whole point, so a dry run must not call it — see the dryRun
 * guard at the call site.
 */
async function addEnumValuesOutsideTransaction(
  client: PoolClient,
  quotedSchema: string,
  sqlContent: string,
  /** Each statement is added here the moment it has run (and so committed). */
  hoisted: string[]
): Promise<void> {
  const enumAdditions = extractEnumAddValues(sqlContent);
  if (enumAdditions.length > 0) {
    // These statements name their type unqualified, so search_path has to
    // point at the target schema — and this is outside any transaction, so
    // SET LOCAL is not available and the session setting must be put back by
    // hand before the client returns to the pool.
    await client.query(`SET search_path TO ${quotedSchema}`);
    try {
      for (const statement of enumAdditions) {
        if (!(await enumTypeAlreadyExists(client, statement))) continue;
        await client.query(statement);
        hoisted.push(statement);
      }
    } finally {
      await client.query("RESET search_path");
    }
  }
}

/**
 * Whether the type an ADD VALUE names is already on the server.
 *
 * A run that CREATEs an enum and then adds values to it names a type that does
 * not exist yet. Hoisting that statement ahead of the transaction failed with
 * "type … does not exist" and took the whole run down before a single line of
 * the migration had run — the ordinary "add an enum, then extend it later in
 * the same file" script, refused outright.
 *
 * Such a statement does not need hoisting either. PostgreSQL only refuses a new
 * label to the transaction that added it when the TYPE is older than that
 * transaction; a type created inside the same transaction can have labels added
 * and used straight away. So leaving it in the script is both necessary and
 * correct, and the hoist is now for pre-existing types only.
 *
 * to_regtype answers NULL rather than raising for a name that is not there, and
 * resolves an unqualified name through search_path, which the caller has just
 * pointed at the target schema. A name it cannot parse at all does raise, and
 * that is answered with "not there" so the statement stays in the script and
 * fails — if it fails — inside the migration where the reader can see it.
 */
async function enumTypeAlreadyExists(client: PoolClient, statement: string): Promise<boolean> {
  const typeName = enumAddValueTypeName(statement);
  if (!typeName) return false;
  try {
    const result = await client.query<{ present: boolean }>(
      "SELECT to_regtype($1) IS NOT NULL AS present",
      [typeName]
    );
    return result.rows[0]?.present === true;
  } catch {
    return false;
  }
}

/**
 * Name a run in one phrase, for the messages and for the lineage node.
 *
 * A run of one keeps the wording the route has always used, so the screens that
 * show these messages read exactly as they did before runs of several existed.
 */
function describeRun(queue: ScriptJob[]): string {
  const last = queue[queue.length - 1];
  // scriptLabel, so a version stored as "v1.2.0" reads "v1.2.0", not "vv1.2.0".
  const tail = scriptLabel(last.scriptName, last.version);
  return queue.length === 1 ? tail : `${queue.length} migrations (through ${tail})`;
}

/**
 * Whether this schema has a script_patch table yet. A schema that has never
 * been deployed to has none: a real apply creates it in step 7, a dry run
 * never does.
 *
 * Asked rather than found out from a failing read: inside an open
 * transaction PostgreSQL marks the WHOLE transaction aborted on any error,
 * so every later statement would fail with 25P02.
 */
async function ledgerExists(client: PoolClient, quotedSchema: string): Promise<boolean> {
  const probe = await client.query<{ present: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL AS present`,
    [`${quotedSchema}.script_patch`]
  );
  return probe.rows[0]?.present === true;
}

/**
 * Check the run against the versions this schema has already applied: each
 * version of a script must be above every version of it in script_patch.
 * The rule itself is lib/deploy/risk's checkForwardOnly; this only reads the
 * ledger for it, and only the run's own scripts. The caller makes sure the
 * table exists.
 */
async function checkAgainstLedger(
  client: PoolClient,
  quotedSchema: string,
  queue: ScriptJob[]
): Promise<ForwardOnlyProblem | null> {
  const applied = await client.query<{ script_name: string; version: string | null }>(
    `SELECT script_name, version
     FROM ${quotedSchema}.script_patch
     WHERE script_name = ANY($1::text[])`,
    [[...new Set(queue.map((job) => job.scriptName))]]
  );
  // A Map while it is being filled, because a script name is whatever the
  // author typed: "constructor" reads a built-in function off a plain object
  // rather than the list being gathered, and "__proto__" assigns the object's
  // prototype instead of storing anything at all. fromEntries then makes each
  // name an own property, the same way version-timeline builds its heads.
  const byFamily = new Map<string, string[]>();
  for (const row of applied.rows) {
    if (typeof row.version !== "string") continue;
    const versions = byFamily.get(row.script_name) ?? [];
    versions.push(row.version);
    byFamily.set(row.script_name, versions);
  }
  return checkForwardOnly(queue, Object.fromEntries(byFamily));
}

/**
 * Report a run that rolled back: the migration that failed, and every other one
 * in the run marked skipped.
 *
 * Every other one — including the ones that had already run before the failure.
 * The run is a single transaction, so the ROLLBACK undid those too, and calling
 * them "applied" would send the reader looking for changes that are not there.
 */
function rolledBackOutcomes(
  queue: ScriptJob[],
  failed: ScriptJob | null,
  error: string
): ScriptOutcome[] {
  return queue.map((job) =>
    job === failed
      ? {
          script_name: job.scriptName,
          version: job.version,
          status: "failed" as const,
          error,
        }
      : {
          script_name: job.scriptName,
          version: job.version,
          status: "skipped" as const,
        }
  );
}

// Bare COMMIT / ROLLBACK detection lives in lib/sql/guard so the deploy page's
// client-side pre-check uses the exact same rule (and the dollar-quote-aware
// stripping) as this server route — see containsTransactionControl import above.

/**
 * Every answer the route gives before step 7, its first write to the target.
 *
 * nothingRan says so in a field as well as in words, because the status does
 * not: a 4xx always means nothing ran, but a 500 or 503 here looks the same as
 * a run that reached its transaction and rolled back (a lock timeout after
 * BEGIN is a 503 too). A screen that cannot tell them apart sends the operator
 * looking for a ledger table or an enum value that was never written.
 * lib/deploy/apply-failure is the reading of it.
 */
function answerBeforeRun(body: Record<string, unknown>, init: { status: number }) {
  return NextResponse.json({ ...body, nothingRan: true }, init);
}

/**
 * The route proper. Wrapped by POST below, which records the attempt.
 *
 * `attempt` is filled in as this function learns each fact, rather than
 * returned at the end: most of the ways a run can end are early returns from
 * the middle of the validation, and a context assembled only on the happy path
 * would be empty in exactly the cases the audit trail exists for.
 */
async function runApply(request: NextRequest, attempt: AttemptContext) {
  // Anyone who may see deployments gets this far. Whether they may run THIS
  // run is step 4a: with "Deploy: Run" (and the connection's "who may run")
  // they may, and without it only a run an Admin approved for them.
  const gate = await requirePermission("deploy:read");
  if (!gate.ok) return gate.response;
  attempt.actor = actorFor(gate.principal);
  // The caller's organization. Everything this route reads or writes in the
  // app's own database is inside it: the saved connection, the tracked schema,
  // the approval it spends and the lineage it advances. A local rather than
  // gate.principal.orgId at each use, because releaseClaimedApproval below is
  // a nested function, and TypeScript does not carry the gate.ok check into one.
  const orgId = gate.principal.orgId;
  attempt.orgId = orgId;

  // ─── 1. Parse the request body ───────────────────────────────────────────
  //
  // Two shapes are accepted. `scripts: [...]` is a run of several migrations
  // applied together; the flat single-script fields are the original shape and
  // still the only one Version Sync's replay sends. Everything below treats the
  // flat form as a run of one, so there is a single code path from here down.
  let body: {
    connectionId: number;
    schemaName?: string;
    scripts?: ScriptInput[];
    script_name?: string;
    sql_content?: string;
    down_sql?: string;
    version?: string;
    title?: string;
    description?: string;
    change_type?: string;
    // The GitHub path the SQL came from (e.g. finance/public/add_invoices/v1.0.0.sql),
    // recorded so an applied row can point back to its source file. Optional —
    // applying ad-hoc SQL with no GitHub origin is still allowed.
    source_ref?: string;
    /**
     * Run the scripts and then throw the work away instead of committing it.
     *
     * A rehearsal, not a review: the SQL really executes against the real target
     * inside the transaction that always ends in ROLLBACK, so what it reports is
     * what the database itself said, not what a parser guessed. Nothing is
     * written — no ledger rows, no lineage advance, and none of the setup DDL a
     * real apply does outside the transaction.
     */
    dryRun?: boolean;
    /** Names this run for the Stop button: see lib/deploy/run-limits.ts. */
    runId?: unknown;
  };

  try {
    body = await request.json();
  } catch {
    return answerBeforeRun(
      { error: "Invalid JSON in request body." },
      { status: 400 }
    );
  }

  const { connectionId } = body;

  // schemaName defaults to "public" but also guard against explicit empty string
  const schemaName =
    typeof body.schemaName === "string" && body.schemaName.trim().length > 0
      ? body.schemaName.trim()
      : "public";

  // A dry run rehearses the run and rolls it back. Absent or false means a real
  // apply — the flag has to be asked for explicitly, so a caller that knows
  // nothing about it keeps committing exactly as before.
  const dryRun = body.dryRun === true;

  attempt.connectionId = typeof connectionId === "number" ? connectionId : null;
  attempt.schemaName = schemaName;
  attempt.dryRun = dryRun;

  // ─── 2. Validate every script in the run ─────────────────────────────────
  if (connectionId === undefined || connectionId === null) {
    return answerBeforeRun(
      { error: "connectionId is required." },
      { status: 400 }
    );
  }

  // A whole number and nothing else. The string "12" used to work, because
  // PostgreSQL reads it as 12 wherever it is bound, but the record of the
  // attempt was then filed under no connection and never showed in that
  // database's history.
  if (typeof connectionId !== "number" || !Number.isInteger(connectionId) || connectionId <= 0) {
    return answerBeforeRun(
      { error: "connectionId must be a whole number, for example 12 and not \"12\"." },
      { status: 400 }
    );
  }

  // dryRun has to be true or false. Anything else ("true", 1, "yes") used to
  // count as false, so a caller who clearly meant a rehearsal got a real
  // deploy.
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
    return answerBeforeRun(
      { error: "dryRun must be true or false. Nothing was run." },
      { status: 400 }
    );
  }

  // runId names this run for the Stop button (POST /api/scripts/cancel). The
  // Deploy page sends one; a caller that does not gets one made here.
  if (body.runId !== undefined && !isRunId(body.runId)) {
    return answerBeforeRun(
      { error: "runId must be a UUID, as the Deploy page sends. Nothing was run." },
      { status: 400 }
    );
  }
  const runId = isRunId(body.runId) ? body.runId.toLowerCase() : randomUUID();

  const rawScripts: ScriptInput[] = Array.isArray(body.scripts)
    ? body.scripts
    : [body];

  if (rawScripts.length === 0) {
    return answerBeforeRun(
      { error: "scripts must contain at least one migration." },
      { status: 400 }
    );
  }

  const queue: ScriptJob[] = [];

  for (let index = 0; index < rawScripts.length; index++) {
    const raw = rawScripts[index];
    // Only a multi-script run needs to say WHICH one is wrong; a run of one has
    // no ambiguity and the older message is what existing callers expect.
    const at = rawScripts.length > 1 ? ` (script ${index + 1} of ${rawScripts.length})` : "";

    if (!raw?.script_name?.trim()) {
      return answerBeforeRun(
        { error: `script_name is required${at}.` },
        { status: 400 }
      );
    }
    if (!raw.sql_content?.trim()) {
      return answerBeforeRun(
        { error: `sql_content is required and cannot be empty${at}.` },
        { status: 400 }
      );
    }
    if (!raw.version?.trim()) {
      return answerBeforeRun(
        { error: `version is required (e.g. '1.2.0')${at}.` },
        { status: 400 }
      );
    }
    // script_patch.version is VARCHAR(20) — catch this before hitting the DB
    if (raw.version.trim().length > MAX_VERSION_LENGTH) {
      return answerBeforeRun(
        { error: `version must be ${MAX_VERSION_LENGTH} characters or fewer${at}.` },
        { status: 400 }
      );
    }

    // ─── 3. Guard against embedded COMMIT / ROLLBACK in the script ─────────
    if (containsTransactionControl(raw.sql_content)) {
      return answerBeforeRun(
        {
          error:
            `sql_content must not contain COMMIT, END or ROLLBACK statements, or change ` +
            `standard_conforming_strings${at}. ` +
            "The apply route wraps the run in its own transaction automatically.",
        },
        { status: 400 }
      );
    }
    // The rollback is stored, not run, but it is stored so the revert route can
    // run it later — and the revert route opens its own transaction too. Reject
    // it now rather than at revert time, when the user needs it to work.
    if (raw.down_sql && containsTransactionControl(raw.down_sql)) {
      return answerBeforeRun(
        {
          error:
            `down_sql must not contain COMMIT, END or ROLLBACK statements, or change ` +
            `standard_conforming_strings${at}. ` +
            "The revert runs it in its own transaction.",
        },
        { status: 400 }
      );
    }

    // ─── 3b. In the trial, nothing that reaches every other visitor ────────
    // Every trial visitor runs as one shared database user, so a script that
    // changes that user or its session settings breaks the trial for everyone
    // (lib/trial-sql-guard.ts). The rollback is read too: the revert route
    // runs it as the same user.
    if (isTrialOrg(gate.principal.orgSlug)) {
      const name = raw.script_name.trim();
      const problem = trialSqlProblem(raw.sql_content);
      if (problem) {
        return answerBeforeRun(
          { code: "trial_refused", error: trialSqlRefusal(`The script "${name}"${at}`, problem) },
          { status: 400 }
        );
      }
      const rollbackProblem = raw.down_sql ? trialSqlProblem(raw.down_sql) : null;
      if (rollbackProblem) {
        return answerBeforeRun(
          {
            code: "trial_refused",
            error: trialSqlRefusal(`The rollback of "${name}"${at}`, rollbackProblem),
          },
          { status: 400 }
        );
      }
    }

    const scriptName = raw.script_name.trim();
    const scriptVersion = raw.version.trim();

    queue.push({
      scriptName,
      version: scriptVersion,
      sqlContent: raw.sql_content,
      // Kept beside the SQL that ran so a schema this migration is later
      // replayed onto — by Version Sync, which reads this ledger — inherits the
      // rollback instead of becoming permanently non-revertable.
      //
      // Only a rollback with a statement that runs is kept. A comment-only one
      // changes nothing when it runs, so it is stored as NULL: that is what
      // every reader of this column (preflight, the revert route, Version
      // Sync, an older build of this app) understands as "no rollback".
      // hasExecutableSql is the one test for that, used at every boundary.
      downSql:
        raw.down_sql && hasExecutableSql(raw.down_sql) ? raw.down_sql.trim() : null,
      // title is VARCHAR(150) — truncate before INSERT so an over-long title
      // cannot roll back an otherwise-successful migration.
      title: (raw.title?.trim() || scriptVersion).slice(0, 150),
      description: raw.description?.trim() || null,
      // The SQL's own level (its stamp, else what its statements read as),
      // raised to the caller's change_type when that is louder and never
      // lowered by it; a missing or "unknown" change_type is ignored. The rule
      // lives in lib/deploy/risk, so the Deploy page's warning and this row agree.
      changeType: readScriptLevel({
        sqlContent: raw.sql_content,
        changeType: raw.change_type,
      }).stored,
      // Normalise source_ref — trim, and treat a blank string as "no source".
      sourceRef: raw.source_ref?.trim() || null,
    });
  }

  // ─── 2b. Versions of one script run once each, oldest first ─────────────
  //
  // Checked on the run alone, before anything is opened. The same version
  // twice ("1.2" and "1.2.0" count as the same) would hit the ledger's unique
  // index halfway through; a lower version listed after a higher one would
  // run on top of structure the higher one already changed. The target's own
  // ledger is checked against the same rule in steps 6c and 8a.
  const orderProblem = checkForwardOnly(queue, {});
  if (orderProblem) {
    return answerBeforeRun({ error: orderProblem.message }, { status: 400 });
  }

  // Used by every message that names the run as a whole.
  const lastJob = queue[queue.length - 1];

  attempt.scripts = queue.map((job) => ({
    script_name: job.scriptName,
    version: job.version,
  }));

  // ─── 4. Look up the saved connection from the app metadata database ───────
  // version-db is the same pool the Connections screen saves to, so a connection
  // created in the UI always resolves here. connection_string + ssl are read so
  // URI and SSL-required hosts (Neon, Supabase, RDS) can be deployed to.
  let connRow: {
    name: string;
    host: string;
    port: number;
    database_name: string;
    username: string;
    password: string;
    connection_string: string | null;
    ssl: boolean | null;
    ssl_mode: string | null;
    application_table: string | null;
    execute_role: string | null;
  };

  try {
    // The ssl_mode column is added lazily; make sure it exists before selecting it.
    await syncMetadataTables();
    const result = await pool.query(
      `SELECT name, host, port, database_name, username, password, connection_string, ssl, ssl_mode,
              application_table, execute_role
       FROM connections
       WHERE id = $1 AND org_id = $2`,
      [connectionId, orgId]
    );

    // Another organization's connection reads as missing, the same answer a
    // deleted one gets, so this cannot be used to learn which ids exist, and
    // nothing ever runs against a database another organization saved.
    if (result.rows.length === 0) {
      return answerBeforeRun(
        { error: `No saved connection found with id ${connectionId}.` },
        { status: 404 }
      );
    }

    connRow = result.rows[0];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Apply — failed to fetch connection record:", message);
    return answerBeforeRun(
      {
        error:
          "Could not read the saved connection, so nothing ran. Try again in a moment; if it " +
          "keeps failing, check that the app's metadata database is running.",
      },
      { status: 500 }
    );
  }

  // ─── 4a. Refuse a target this caller may not execute against ──────────────
  //
  // The gate at the top of this route asked whether the caller may run
  // migrations at all. This asks whether they may run one against THIS
  // database, which is the question spec feature 02 is about: the same person
  // is trusted on one database and not on another, and a role alone cannot
  // say so.
  //
  // Before opening a connection to the target, because a read-only connection
  // is refused for a dry run too. A rehearsal really
  // executes the script and only then rolls back, so exempting it would make
  // the quiet way to write to a read-only database the one nobody checks.
  //
  // Somebody whose role may not run here can still run one exact run an Admin
  // approved for them (step 4b claims it). Never on a read-only connection,
  // and never as a dry run: a rehearsal executes the SQL too.
  let onlyWithOwnApproval = false;
  {
    const required = toExecuteRole(connRow.execute_role);
    const who = {
      isAdmin: gate.principal.role === ADMIN_ROLE,
      mayDeploy: hasPermission(gate.principal, "deploy:run"),
    };
    if (!canExecute(who, required)) {
      if (required === "none") {
        return answerBeforeRun(
          { error: executeRefusal(connRow.name, gate.principal.roleLabel, required) },
          { status: 403 }
        );
      }
      if (dryRun) {
        return answerBeforeRun(
          { error: askToRunRefusal(connRow.name, true), askToRun: true },
          { status: 403 }
        );
      }
      onlyWithOwnApproval = true;
    }
  }

  // ─── 5. Build the target DB config (SSL/URI-aware via buildPgConfig) ──────
  //
  // Before the approval claim in 4b, although it is numbered after it.
  // buildPgConfig decrypts the saved password, and that throws when this
  // server's APP_ENCRYPTION_KEY is missing or is not the key the password was
  // saved with. After the claim, that throw left the approval spent on a run
  // that never started, and the bare 500 it gave had no message to show.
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
    console.error("Apply — could not read the saved connection's credentials:", message);
    return answerBeforeRun(
      // The instruction every route gives for this (credentialsMessage).
      { error: `Nothing ran. ${credentialsMessage(error)}` },
      { status: 500 }
    );
  }
  const targetPool = getPoolForConfig(targetConfig);

  // ─── 4a-2. A retired version is never run ────────────────────────────────
  //
  // Retiring a version (POST /api/github/retire) leaves a note beside it in
  // the registry. Deploy stops offering it, but a screen is a courtesy, so the
  // rule is kept here: a request that names a retired version is refused, dry
  // run or real, whichever screen or tool sent it. Asked before the approval is
  // claimed and before the target is touched. When the registry cannot be read
  // the run goes on (retiredVersionsInRun says why). Rollback has no such
  // check: a database that ran a retired version may still undo it.
  const retiredInRun = await retiredVersionsInRun({
    owner: gate.principal,
    database: connRow.database_name,
    schema: schemaName,
    versions: queue.map((job) => ({ scriptName: job.scriptName, version: job.version })),
  });
  if (retiredInRun.length > 0) {
    return answerBeforeRun(
      { code: "version_retired", error: retiredRunMessage(retiredInRun), retired: retiredInRun },
      { status: 409 }
    );
  }

  // ─── 4b. Somebody who may not run here needs their own approval ─────────────
  //
  // Somebody whose role may run here just runs: nothing waits for anyone.
  // Anybody else (step 4a) may run only with an approval given to them, for
  // this exact run. See lib/deploy/approvals-db for the rule, and for the CHECK
  // constraint that stops anyone approving their own ask.
  //
  // Claimed BEFORE the run, not after. An approval authorises one run, so the
  // claim is what stops the same approved request being spent twice; taking it
  // first also means two people pressing Deploy together cannot both proceed.
  // If the run does not commit, the claim is handed back in the finally block.
  let claimedApprovalId: number | null = null;
  if (onlyWithOwnApproval) {
    try {
      const claimed = await claimApproval({
        // Only an approval given in the caller's organization. The connection
        // is already known to be theirs (step 4), so this is the same set of
        // approvals, and it stays right even if a check above ever moves.
        orgId,
        connectionId,
        schemaName,
        scripts: queue.map((job) => ({
          scriptName: job.scriptName,
          version: job.version,
          sqlContent: job.sqlContent,
        })),
        // Only a deploy approval can clear a deploy. A rollback approval for
        // the same scripts has action 'revert' and a different fingerprint.
        action: "deploy",
        requestedBy: gate.principal.email,
      });
      if (!claimed) {
        return answerBeforeRun(
          {
            error: askToRunRefusal(connRow.name, false),
            needsApproval: true,
            askToRun: true,
          },
          { status: 403 }
        );
      }
      claimedApprovalId = claimed.id;
    } catch (error) {
      console.error("Apply — could not claim a deploy approval:", error);
      return answerBeforeRun(
        {
          error:
            "Could not check the approval for this run, so nothing ran. " +
            "Try again in a moment; if it keeps failing, check that the app's metadata " +
            "database is running.",
        },
        { status: 500 }
      );
    }
  }

  /**
   * Give a claimed approval back after a run that did not commit.
   *
   * Best-effort on purpose: the caller is already returning an error, and
   * failing to un-claim an approval must not turn a clear message about the
   * real problem into a confusing one about bookkeeping. The cost of a missed
   * release is that the approver is asked once more.
   */
  async function releaseClaimedApproval(): Promise<void> {
    if (claimedApprovalId === null) return;
    const id = claimedApprovalId;
    claimedApprovalId = null;
    try {
      await releaseApproval(orgId, id);
    } catch (error) {
      console.error("Apply — could not release deploy approval", id, error);
    }
  }

  // ─── 6. Connect to the target database ───────────────────────────────────
  //
  // Every release of this connection below is release(true), which closes it
  // instead of handing it back to the pool. The scripts it runs are written by
  // people, and a plain SET in one (not SET LOCAL) outlives the transaction:
  // search_path, role, a timeout or standard_conforming_strings would sit on
  // the pooled connection and change what the next deploy or compare does.
  // A deploy is rare, so a fresh connection for the next one costs nothing.
  let client;
  try {
    client = await targetPool.connect();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Apply — could not connect to target DB:", message);
    // This return is outside the try/finally below, so the claim taken in 4b
    // would otherwise stay spent on a run that never opened a connection.
    await releaseClaimedApproval();
    return answerBeforeRun(
      {
        error:
          `Could not connect to target database ` +
          `(${connRow.host}:${connRow.port}/${connRow.database_name}), so nothing ran. ` +
          `Check that the database is running and the credentials are correct, then try again. ` +
          `Details: ${message}`,
      },
      { status: 503 }
    );
  }

  // Errors the connection reports on its own, such as the database ending the
  // session between two queries. Without a listener one would crash the whole
  // server. The first is kept, and the run reports it (lib/deploy/run-limits.ts).
  const clientError = keepFirstClientError(client);

  // Derive the quoted schema identifier once — used in every query below.
  const quotedSchema = quoteIdent(schemaName);

  // ─── 6b. The schema has to be there ──────────────────────────────────────
  //
  // A real apply used to discover this on its way through the ledger, which
  // happens to produce a readable message. A dry run skips the ledger, so it
  // got as far as `SET search_path` — which PostgreSQL happily accepts for a
  // schema that does not exist — and then failed on the first CREATE with "no
  // schema has been selected to create in", which tells the reader nothing.
  // One check, before either path, so both say the same understandable thing.
  try {
    const exists = await client.query(
      "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
      [schemaName]
    );
    if (exists.rows.length === 0) {
      client.release(true);
      await releaseClaimedApproval();
      return answerBeforeRun(
        {
          success: false,
          dryRun,
          schema: schemaName,
          results: queue.map((job) => ({
            script_name: job.scriptName,
            version: job.version,
            status: "skipped" as const,
          })),
          error:
            `Schema "${schemaName}" does not exist on ` +
            `${connRow.host}:${connRow.port}/${connRow.database_name}, so ` +
            `nothing was run. Create it first, or pick a different schema.`,
        },
        { status: 400 }
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Apply — could not check the target schema:", message);
    client.release(true);
    await releaseClaimedApproval();
    return answerBeforeRun(
      {
        error:
          `Could not check whether schema "${schemaName}" exists, so nothing ran. Try again; ` +
          `if it keeps failing, check that the target database is reachable. Details: ${message}`,
      },
      { status: 503 }
    );
  }

  // ─── 6c. Forward only, against what the target has already run ──────────
  //
  // Each version of a script must be above every version of it already in
  // this schema's script_patch. Pre-flight worked the pending list out when
  // the screen loaded, but that list can be stale, and another caller can
  // send any versions it likes. Checked here, before step 7 writes anything
  // outside the transaction (the ledger table, hoisted enum values), so a
  // refused run leaves the target exactly as it was. Step 8a checks again
  // under the family locks, where the answer can no longer change.
  // ─── 6c. Per-application restrictions (spec feature 11) ──────────────────
  //
  // A script whose header names the applications it is for only runs against
  // a database that hosts one of them. Checked here, before anything is
  // written and before BEGIN, so a refusal leaves the target untouched — and
  // on the server rather than only on the deploy screen, because the screen is
  // a courtesy and this is the rule.
  //
  // The whole run is refused when any one migration in it is not allowed,
  // rather than that one being dropped and the rest going ahead. A run is one
  // transaction and the operator asked for these versions together; quietly
  // applying a subset would leave the target at a version whose predecessor
  // never ran.
  {
    const applications = await readApplications(
      client,
      schemaName,
      connRow.application_table
    );
    for (const job of queue) {
      const verdict = checkApplications(readAppliesToHeader(job.sqlContent), applications);
      if (verdict.allowed) continue;
      client.release(true);
      await releaseClaimedApproval();
      return answerBeforeRun(
        {
          success: false,
          dryRun,
          schema: schemaName,
          results: rolledBackOutcomes(queue, job, verdict.reason ?? "Restricted to other applications."),
          error:
            `${scriptLabel(job.scriptName, job.version)} cannot run against this database. ` +
            `${verdict.reason ?? ""} No migration in this run ran.`,
        },
        { status: 409 }
      );
    }
  }

  try {
    const problem = (await ledgerExists(client, quotedSchema))
      ? await checkAgainstLedger(client, quotedSchema, queue)
      : null;
    if (problem) {
      client.release(true);
      await releaseClaimedApproval();
      return answerBeforeRun(
        {
          success: false,
          dryRun,
          schema: schemaName,
          results: rolledBackOutcomes(queue, queue[problem.index], problem.reason),
          error: problem.message,
        },
        { status: 409 }
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Apply — could not read the versions already applied:", message);
    client.release(true);
    await releaseClaimedApproval();
    return answerBeforeRun(
      {
        error:
          `Could not read which versions schema "${schemaName}" has already applied, so ` +
          `nothing ran. Try again; if it keeps failing, check that the target database is ` +
          `reachable. Details: ${message}`,
      },
      { status: 503 }
    );
  }

  // Track whether BEGIN has been issued so the catch block only ROLLBACK-s
  // when there is actually an active transaction to roll back.
  let transactionStarted = false;
  // Track whether the target-pool client has already been released, so the
  // finally block doesn't double-release it.
  let clientReleased = false;
  // Which migration was running when something threw, so the catch block can
  // name it instead of reporting the failure against the run as a whole. Null
  // means the run failed outside any single migration (setup, BEGIN, COMMIT).
  let failedJob: ScriptJob | null = null;
  // Whether the run actually committed. Only a commit spends the approval
  // claimed in step 4b; every other outcome gives it back.
  let runCommitted = false;
  // Whether COMMIT was issued. Between this going true and runCommitted going
  // true there is a window where the run's outcome is genuinely unknown to
  // this process, and the catch block has to say so rather than guess.
  let commitAttempted = false;
  // Set in the catch below: the COMMIT threw and the server never said
  // whether it landed. The finally block reads it to decide the approval.
  let commitOutcomeUnknown = false;
  // Set in the catch below: a script ended the run's transaction itself, so
  // part of it may be committed. Like an unknown COMMIT, the approval stays spent.
  let scriptEndedTransaction = false;
  // The enum additions step 7 actually ran and committed. Only the ones whose
  // type already existed are hoisted, so this is shorter than what the scripts
  // ask for whenever a run creates a type and extends it in the same breath.
  // Filled one statement at a time, so it is right even when a later addition
  // fails and step 7 throws.
  const hoistedEnumAdditions: string[] = [];
  // The time limits this run goes by, and its entry in the list of runs the
  // Stop button can reach (lib/run-limits.ts). Null until registered.
  const trial = isTrialOrg(gate.principal.orgSlug);
  const limits = runLimits({ trial, dryRun });
  let run: RunEntry | null = null;

  try {
    // ─── 6c. Note the run, so Stop and its time limit can reach it ──────────
    //
    // The trial's demo database is shared by every visitor, so it takes only
    // a few runs at once: counted here in this server, then on the database
    // itself, which also sees the runs going on other instances of the app.
    const entry = registerRun(
      {
        runId,
        orgId,
        connectionId,
        actor: actorFor(gate.principal),
        kind: "deploy",
        trial,
        pool: targetPool,
      },
      limits
    );
    if (entry === "duplicate") {
      return answerBeforeRun({ code: "duplicate_run", error: DUPLICATE_RUN_MESSAGE }, { status: 409 });
    }
    if (entry === "busy") {
      return answerBeforeRun({ code: "trial_busy", error: TRIAL_BUSY_MESSAGE }, { status: 429 });
    }
    run = entry;
    if (trial) {
      let others: number;
      try {
        others = await countOtherRuns(client);
      } catch (error) {
        console.error(
          "Apply: could not count the trial's runs:",
          error instanceof Error ? error.message : String(error)
        );
        return answerBeforeRun({ error: BUSY_CHECK_FAILED_MESSAGE }, { status: 503 });
      }
      if (others >= TRIAL_MAX_CONCURRENT_RUNS) {
        return answerBeforeRun({ code: "trial_busy", error: TRIAL_BUSY_MESSAGE }, { status: 429 });
      }
    }

    // ─── 7. Prepare the ledger and hoist enum additions ─────────────────────
    //
    // Both of these run OUTSIDE the run's transaction, which is exactly why a
    // dry run skips them: whatever they do is committed the moment it runs and
    // no ROLLBACK can take it back. See each function for what it does and why
    // it has to sit out here. The enum hoist reads every script in the run at
    // once, because a value added by script 1 and used by script 3 has the same
    // problem as one added and used by a single script.
    //
    // They need locks too (a missing ledger column, an enum value), and out
    // here the transaction's SET LOCAL lock_timeout does not exist yet. So the
    // session gets the same limit for these two calls, and a wait behind
    // another deploy ends in the same 503 as a wait inside the transaction
    // instead of hanging with no message. Put back in the finally.
    if (!dryRun) {
      await client.query(`SET lock_timeout = ${LOCK_TIMEOUT_MS}`);
      try {
        await ensureScriptPatchTable(client, quotedSchema, schemaName);
        await addEnumValuesOutsideTransaction(
          client,
          quotedSchema,
          queue.map((job) => job.sqlContent).join("\n"),
          hoistedEnumAdditions
        );
      } finally {
        await client.query("RESET lock_timeout");
      }
    }

    // ─── 8. Run every migration inside ONE transaction ──────────────────────
    //
    // All of them or none of them. The route used to open a transaction per
    // script, which meant a run that failed on script 3 left scripts 1 and 2
    // committed and no way back except a hand-written down script for each. One
    // transaction around the whole run makes a failure a non-event: PostgreSQL
    // undoes the DDL as readily as the DML, and the target is exactly as it was.
    //
    // The cost is honest and worth naming: the run holds its locks until the
    // last script commits rather than releasing them step by step, so a long run
    // blocks other writers for longer than it used to.
    await client.query("BEGIN");
    transactionStarted = true;
    // Name the session after the run and give it its idle limit, so Stop and
    // the run's time limit can find it; a Stop pressed before this point ends
    // the run here.
    entry.pid = await prepareRunTransaction(client, runId, limits);
    throwIfStopped(entry);

    // Fail fast instead of queueing behind someone else's lock.
    //
    // ALTER TABLE needs ACCESS EXCLUSIVE, and PostgreSQL's default is to wait
    // for it indefinitely. That wait is not quiet: the request holding the lock
    // may be a thirty-second report, but every statement that arrives after our
    // ALTER queues behind IT, so one blocked migration can stall writes to the
    // table for as long as the deploy is willing to wait — which, by default,
    // is forever. Giving up after fifteen seconds turns that into a clean
    // ROLLBACK and an error the deploy screen can show, and the operator
    // retries when the table is quiet.
    //
    // statement_timeout goes alongside it, generous on purpose: a migration
    // that rewrites a large table legitimately takes minutes, so a real run
    // allows each statement half an hour (lib/deploy/run-limits.ts). The limit is
    // there only so that a statement that never ends, such as
    // pg_sleep(100000) or a runaway query, cannot hold the connection for
    // good. A dry run is rolled back whatever happens, so it gets a shorter
    // limit, and the trial, whose demo database every visitor shares,
    // shorter still.
    //
    // SET LOCAL, so the pooled connection goes back to the pool unchanged.
    //
    // (The settings themselves are put in place a few lines down, by
    // applyRunSettings, once the search_path below is known.)

    // Scope unqualified names in the migration SQL to the target schema ONLY.
    // `public` is deliberately NOT on the path: with it, an unqualified DROP/RENAME/
    // ALTER of a relation that is absent from the target would fall through and hit
    // public's same-named table — silent cross-schema data loss, especially on a
    // Version Sync replay to a schema that lacks the object. Target-only means a
    // missing relation cleanly no-ops under IF EXISTS instead. Built-in types
    // resolve via pg_catalog (always implicit). A schema that holds nothing but
    // installed extensions (Supabase's "extensions") is added after the target,
    // so an unqualified citext or gin_trgm_ops resolves; a schema that also
    // holds the user's own objects is not, for the reason above, and a
    // migration needing an extension type from such a schema must
    // schema-qualify it. See runSearchPath. SET LOCAL lasts only this transaction.
    const runSettings: RunSettings = {
      searchPath: await runSearchPath(client, schemaName),
      lockTimeoutMs: LOCK_TIMEOUT_MS,
      statementTimeoutMs: limits.statementMs,
    };

    // Put the settings in place (lock_timeout, statement_timeout,
    // search_path, and reading strings the way lib/sql/guard did when it
    // checked the scripts), then note which transaction this is. Each script
    // is checked against that id after it runs: see lib/script-transaction.
    await applyRunSettings(client, runSettings);
    const runTransactionId = await currentTransactionId(client);

    // A dry run may be rehearsing against a schema that has never been deployed
    // to, where script_patch does not exist yet: a real apply would have created
    // it in step 7 and a dry run deliberately did not. So the dry run asks first
    // rather than letting the read fail. Asking is not squeamishness — inside an
    // open transaction PostgreSQL marks the WHOLE transaction aborted on any
    // error, so a failed read would leave every later statement returning 25P02
    // and the rehearsal would report nothing at all. A real apply skips the
    // question: step 7 just created the table.
    const ledgerReady = dryRun ? await ledgerExists(client, quotedSchema) : true;

    // Lock every script family in the run: one lock per family, sorted, before
    // any per-version lock (lib/versions/family-lock explains both rules). A deploy and
    // a rollback of the same family name different versions, so only this
    // lock makes one wait for the other. failedJob is still null here, so a
    // lock timeout reads as "This run" rather than blaming one migration.
    await lockScriptFamilies(
      client,
      schemaName,
      queue.map((job) => job.scriptName)
    );

    // ─── 8a. Forward only, now that nobody else can change the answer ──────
    //
    // Step 6c checked this before anything ran, but another deploy or
    // rollback of the same script could have committed between that read and
    // the family locks above. Under the locks the ledger cannot change until
    // this transaction ends, so this is the check that counts. The per-version
    // check in the loop below stays as a second guard.
    if (ledgerReady) {
      const problem = await checkAgainstLedger(client, quotedSchema, queue);
      if (problem) {
        failedJob = queue[problem.index];
        await client.query("ROLLBACK");
        transactionStarted = false;
        // Step 7 ran before 6c's answer went stale, so on a real run the enum
        // values it added are already committed, and PostgreSQL cannot remove
        // an enum value. Say so rather than claim nothing changed at all:
        // problem.message ends "Nothing ran.", which is not true then, so the
        // refusal gets an ending that says what did happen. No migration ran:
        // this check comes before the first one. This is what step 7 actually
        // ran rather than what the scripts ask for — an addition to a type the
        // run has yet to create was never hoisted, so nothing of it stays. The
        // statements are whole, so they are quoted last, after the sentence.
        const leftBehind = hoistedEnumAdditions;
        const added =
          leftBehind.length === 1
            ? "the enum value it adds was added before this check and stays"
            : `the ${leftBehind.length} enum values it adds were added before this check and stay`;
        return NextResponse.json(
          {
            success: false,
            dryRun,
            schema: schemaName,
            results: rolledBackOutcomes(queue, failedJob, problem.reason),
            error:
              leftBehind.length > 0
                ? `${problem.refusal} No migration in this run ran, but ${added}, because PostgreSQL ` +
                  `cannot remove an enum value: ${leftBehind.join(" ")}`
                : problem.message,
          },
          { status: 409 }
        );
      }
    }

    const outcomes: ScriptOutcome[] = [];
    let lastAppliedAt: string | null = null;

    for (const job of queue) {
      // Serialize concurrent runs of the SAME (schema, script_name, version).
      // The unique index in step 7c is best-effort (it can fail to create on
      // legacy tables with duplicate 'unknown' versions), so it cannot be the
      // ONLY guard against a double-apply race. This transaction-scoped advisory
      // lock makes the duplicate-check + INSERT below atomic regardless: a second
      // request for the same key blocks here until the first commits/rolls back,
      // then sees the committed row and returns a clean 409. Different scripts or
      // versions hash to different keys, so they never block each other. The lock
      // is released automatically when the transaction ends.
      failedJob = job;
      // A Stop that landed between two scripts ends the run before the next.
      throwIfStopped(entry);

      // Every script starts from the same settings. The script before this one
      // may have run a plain SET search_path (a pg_dump header does), SET
      // lock_timeout or SET ROLE, and inside a transaction that replaces the
      // SET LOCAL above for everything that follows. Without this line the
      // next script's unqualified DROP TABLE could land in another schema.
      await applyRunSettings(client, runSettings);

      await lockScriptVersion(client, schemaName, job.scriptName, job.version);

      // Duplicate check scoped to this script family.
      // Two different script families can legitimately share the same version
      // number (e.g. users_migration v1.0.0 and products_migration v1.0.0
      // are completely independent — blocking one because of the other would
      // be wrong).
      if (ledgerReady) {
        const duplicateCheck = await client.query<{ id: number }>(
          `SELECT id
           FROM ${quotedSchema}.script_patch
           WHERE script_name = $1
             AND version     = $2
           LIMIT 1`,
          [job.scriptName, job.version]
        );

        if (duplicateCheck.rows.length > 0) {
          // The whole run comes back out. Committing the migrations before this
          // one and refusing this one would be the partial deploy the single
          // transaction exists to prevent.
          await client.query("ROLLBACK");
          transactionStarted = false;
          return NextResponse.json(
            {
              success: false,
              dryRun,
              schema: schemaName,
              results: rolledBackOutcomes(
                queue,
                job,
                "Already applied to this schema."
              ),
              error: withEnumValuesThatStay(
                `Version ${job.version} of "${job.scriptName}" has already been applied ` +
                  `to schema "${schemaName}". ` +
                  (queue.length > 1
                    ? "Nothing in this run was applied."
                    : "Check the script_patch table to confirm."),
                hoistedEnumAdditions
              ),
            },
            { status: 409 }
          );
        }
      }

      // ─── Preconditions passed — run this migration's SQL ─────────────────
      //
      // No values array, so this goes over the simple query protocol and
      // PostgreSQL runs every statement in the string. node-postgres then hands
      // back one result per statement instead of a single result object, which
      // is what the statement count below reads.
      //
      // A failure here throws to the catch block, which rolls the whole run back
      // — including every migration already run in this loop.
      //
      // The warnings PostgreSQL sends meanwhile go on this version's outcome
      // (see lib/deploy/run-warnings.ts). The listener is on for this one query
      // only, so nothing the route itself runs is put on a version, and it is
      // off again before the connection goes back to the pool.
      const collector = warningCollector();
      client.on("notice", collector.listener);
      let execution: PgExecResult | PgExecResult[];
      try {
        execution = (await client.query(job.sqlContent)) as unknown as
          | PgExecResult
          | PgExecResult[];
      } finally {
        client.off("notice", collector.listener);
      }
      const statements = Array.isArray(execution) ? execution.length : 1;

      // The script passed the COMMIT check, but if it still ended the run's
      // transaction, the connection is now in a different one, or in none.
      if ((await currentTransactionId(client)) !== runTransactionId) {
        throw new ScriptEndedTransactionError(
          `${scriptLabel(job.scriptName, job.version)} ended this run's transaction itself ` +
            `(with a COMMIT, END or ROLLBACK the script check did not recognise).`
        );
      }

      if (dryRun) {
        outcomes.push({
          script_name: job.scriptName,
          version: job.version,
          status: "rehearsed",
          statements,
          ...collector.result(),
        });
        continue;
      }

      // Record this migration in the audit log.
      const insertResult = await client.query<{ applied_at: string }>(
        `INSERT INTO ${quotedSchema}.script_patch
           (script_name, version, title, description, change_type, source_ref,
            sql_content, down_sql, applied_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING applied_at`,
        [
          job.scriptName,
          job.version,
          job.title,
          job.description,
          job.changeType,
          job.sourceRef,
          job.sqlContent, // the exact SQL just executed — what version replay re-runs
          job.downSql, // and the script that undoes it, carried to wherever it is replayed
          // Who ran it. actorFor rather than the email, because with the auth
          // bypass on there is no signed-in person to name.
          actorFor(gate.principal),
        ]
      );
      lastAppliedAt = insertResult.rows[0].applied_at;

      outcomes.push({
        script_name: job.scriptName,
        version: job.version,
        status: "applied",
        statements,
        ...collector.result(),
      });
    }

    failedJob = null;
    // The database may have ended the session between two queries (it then
    // says so on the connection, not in a query's answer), and Stop may have
    // landed after the last statement. Either way the run goes no further.
    if (clientError()) throw clientError();
    throwIfStopped(entry);

    // ─── 8b. A dry run throws the work away instead of committing it ────────
    //
    // Everything above ran against the real target; nothing below it does. The
    // ROLLBACK undoes every script in the run, the advisory locks are released
    // with the transaction, and the two steps that would have outlived it — the
    // ledger INSERTs and the lineage advance — are simply never reached.
    if (dryRun) {
      // Try the rollbacks while the migrations are still in place. A rollback
      // that fails is a warning on its version, not a failed dry run.
      await rehearseRollbacks(client, queue, outcomes, {
        runSettings,
        runTransactionId,
        entry,
        clientError,
      });
      if (clientError()) throw clientError();
      throwIfStopped(entry);
      const brokenRollback = outcomes.find((outcome) => outcome.rollbackCheck === "failed");
      const uncheckedRollback = outcomes.find((outcome) => outcome.rollbackNote !== undefined);

      await client.query("ROLLBACK");
      transactionStarted = false;
      client.release(true);
      clientReleased = true;

      const totalStatements = outcomes.reduce((sum, o) => sum + (o.statements ?? 0), 0);
      return NextResponse.json({
        success: true,
        dryRun: true,
        version: lastJob.version,
        schema: schemaName,
        results: outcomes,
        // False means script_patch does not exist in this schema yet, so a real
        // apply would create it and this run would write its first rows.
        ledgerReady,
        // A real apply hoists these OUT of the transaction and commits them on
        // their own, because PostgreSQL refuses to let a value added by
        // ALTER TYPE … ADD VALUE be used in the transaction that added it. A dry
        // run cannot do that without leaving the values behind, so it ran them
        // inline — which is also why a run that USES one of its own new values
        // fails here and would succeed for real. See the 55P04 branch below.
        deferredEnumAdditions: extractEnumAddValues(
          queue.map((job) => job.sqlContent).join("\n")
        ).length,
        message:
          `Dry run of ${describeRun(queue)} completed on schema "${schemaName}" — ` +
          `${totalStatements} statement${totalStatements === 1 ? " was" : "s were"} ` +
          `run and rolled back. Nothing was written. Sequence numbers the script ` +
          `used are the one thing a rollback does not give back.` +
          (brokenRollback
            ? ` The rollback of ${scriptLabel(brokenRollback.script_name, brokenRollback.version)} ` +
              `failed in the rehearsal: ${brokenRollback.rollbackError ?? "no reason given"}. ` +
              `Fix it before the real run. The real run saves the rollback, and it can't be changed afterwards.`
            : "") +
          (uncheckedRollback
            ? ` The rollback of ${scriptLabel(uncheckedRollback.script_name, uncheckedRollback.version)} ` +
              `was not checked. ${uncheckedRollback.rollbackNote}`
            : ""),
      });
    }

    // Commit: only reached if every migration in the run succeeded.
    // From this point Stop answers "too late": a COMMIT is never cancelled.
    beginCommit(entry);
    commitAttempted = true;
    await client.query("COMMIT");
    transactionStarted = false;
    // The approval has now been spent on a run that really happened, so the
    // finally block must leave it marked used.
    runCommitted = true;
    // The run no longer holds a transaction, so it stops counting towards the
    // trial's limit and a late Stop hears that it has finished.
    unregisterRun(entry);

    // Release the target-pool connection BEFORE the lineage advance below: that
    // step re-introspects the target (drawing its own connection), so holding this
    // one meanwhile needlessly occupies a slot on the max-4 pool.
    client.release(true);
    clientReleased = true;

    // ─── 9. Advance lineage for TRACKED schemas (issue #12) ──────────────────
    // A sanctioned deploy must update the schema's expected baseline; otherwise
    // the next drift check compares live-vs-stale-snapshot and reports the tool's
    // own deploy as drift. Strictly best-effort: the run is already committed, so
    // a bookkeeping failure here must not fail the response. Skips itself (no-op)
    // when the schema isn't tracked.
    //
    // One advance for the whole run, named after the last migration in it: the
    // baseline it records is a re-introspection of the target, which already
    // reflects every script that just committed. Advancing once per script would
    // write a chain of nodes that all describe the same final state.
    try {
      const lineage = await recordAppliedMigrationToLineage({
        orgId,
        connectionId,
        schemaName,
        targetConfig,
        // The loudest level in the run wins: a run holding one breaking
        // migration is a breaking run, and averaging it down would record a
        // minor bump over a change that broke something. The ranking lives in
        // lib/change-type.
        changeLevel: loudestChangeLevel(queue.map((job) => job.changeType)),
        name: describeRun(queue),
        sqlRef: lastJob.sourceRef,
      });
      if (lineage.advanced) {
        console.log(
          `Apply — lineage advanced to ${lineage.version} (seq ${lineage.seq}) ` +
          `for tracked schema "${schemaName}".`
        );
      }
    } catch (lineageError) {
      console.error(
        "Apply — lineage advance failed (run already applied, response unaffected):",
        lineageError
      );
    }

    // ─── 10. Record the run in the GitHub registry (spec 07) ─────────────────
    // "Automatically push approved scripts to GitHub." Every version that just
    // committed is written to the registry if the registry has no file for it.
    //
    // For a Deploy run this does nothing at all: those scripts were PULLED from
    // the registry, so their files are already there and each one comes back
    // "already-saved". The case it exists for is a version that reached this
    // database some other way — a Version Sync replay, whose SQL comes from
    // another database's ledger — which used to land in script_patch with
    // nothing in GitHub to say so. Deploy showed exactly that as "Applied — no
    // registry file".
    //
    // Best-effort, like the lineage advance above and for the same reason: the
    // transaction has committed, so a registry that could not be written is
    // something to TELL the user about, never a reason to report a successful
    // deploy as a failure. archiveAppliedVersions never throws and never
    // refuses; it answers null when GitHub is not set up for the organization.
    let archived: ArchivedVersion[] | null = null;
    try {
      archived = await archiveAppliedVersions({
        // The run's organization is the caller's: the connection was looked
        // up with orgId above, so its versions go in that organization's
        // repository and its folder there.
        owner: gate.principal,
        database: connRow.database_name,
        schema: schemaName,
        versions: queue.map((job) => ({
          scriptName: job.scriptName,
          version: job.version,
          sql: job.sqlContent,
          downSql: job.downSql,
          changeType: job.changeType,
          description: job.description,
        })),
      });
      const saved = archived?.filter((entry) => entry.status === "saved") ?? [];
      if (saved.length > 0) {
        console.log(
          `Apply — recorded ${saved.map((entry) => `v${entry.version} of "${entry.script_name}"`).join(", ")} ` +
          `in the GitHub registry.`
        );
      }
    } catch (archiveError) {
      console.error(
        "Apply — registry archive failed (run already applied, response unaffected):",
        archiveError
      );
    }

    return NextResponse.json({
      success: true,
      dryRun: false,
      version: lastJob.version,
      appliedAt: lastAppliedAt,
      schema: schemaName,
      results: outcomes,
      // Only the versions this run ADDED to the registry, and the ones it could
      // not. The ordinary "already-saved" answer is left out on purpose: every
      // Deploy run would otherwise carry a list saying nothing happened, which
      // is noise the screen would have to filter back out.
      ...(archived && archived.some((entry) => entry.status !== "already-saved")
        ? { registry: archived.filter((entry) => entry.status !== "already-saved") }
        : {}),
      message:
        `${describeRun(queue)} applied successfully to schema "${schemaName}".`,
    });

  } catch (error) {
    // A COMMIT that threw is the one failure this route may not be able to
    // report on.
    //
    // Every other error happened while the transaction was open, so a ROLLBACK
    // settles it and "nothing was applied" is a fact. A COMMIT that never came
    // back is different: the server may have committed and then lost the
    // connection on the way, in which case the run IS applied and the ledger
    // has the rows to prove it. From here the two look the same. Rolling back
    // is still worth attempting below — it is a no-op if the commit landed —
    // but the answer sent to the screen has to be "go and look".
    //
    // Only when the server did not answer, though. A DEFERRABLE constraint is
    // checked at COMMIT, and a COMMIT the server refuses is rolled back by the
    // server, which then says why. That is not unknown, and reporting it as
    // unknown sent the reader to inspect script_patch over a constraint the
    // error had already named. See commitOutcomeIsUnknown.
    commitOutcomeUnknown =
      commitAttempted && !runCommitted && commitOutcomeIsUnknown(error);
    // The other half of the same question: the COMMIT threw and the server DID
    // answer, so it refused the commit and rolled the run back itself.
    const commitRefused = commitAttempted && !runCommitted && !commitOutcomeUnknown;
    scriptEndedTransaction = error instanceof ScriptEndedTransactionError;
    // Only ROLLBACK if we actually issued a BEGIN — otherwise the database
    // is not in a transaction and ROLLBACK would just log a warning.
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Apply — ROLLBACK itself failed:", rollbackError);
      }
    }

    const message = error instanceof Error ? error.message : String(error);
    console.error(
      dryRun ? "Apply — dry run failed:" : "Apply — script execution failed:",
      message
    );

    // The script committed part of itself, so "nothing was applied" may be
    // false and re-running it could apply that part twice.
    if (scriptEndedTransaction) {
      return NextResponse.json(
        {
          success: false,
          dryRun,
          outcomeUnknown: true,
          schema: schemaName,
          results: queue.map((job) => ({
            script_name: job.scriptName,
            version: job.version,
            status: "unknown" as const,
            error: "A script ended the run's transaction itself.",
          })),
          error:
            `${message} Anything it ran before that point may already be committed to ` +
            `schema "${schemaName}"${dryRun ? ", even though this was a dry run" : ""}, and ` +
            `the script_patch table has no row for it. Do not re-run this. Compare the ` +
            `schema to see what changed, and take the COMMIT, END or ROLLBACK out of the script.`,
        },
        { status: 500 }
      );
    }

    if (commitOutcomeUnknown) {
      return NextResponse.json(
        {
          success: false,
          dryRun,
          outcomeUnknown: true,
          schema: schemaName,
          results: queue.map((job) => ({
            script_name: job.scriptName,
            version: job.version,
            status: "unknown" as const,
            error: "The commit did not report back.",
          })),
          error:
            `The COMMIT for ${describeRun(queue)} did not report back, so this ` +
            `run's outcome is not known: PostgreSQL may have committed it and ` +
            `lost the connection on the way back, or may never have committed ` +
            `at all. Do not re-run this blindly. Read the script_patch table in ` +
            `schema "${schemaName}" — a row for ${scriptLabel(lastJob.scriptName, lastJob.version)} means the ` +
            `run landed and there is nothing left to do. PostgreSQL said: ${message}`,
        },
        { status: 500 }
      );
    }

    // A dry run that tripped over its own enum hoist has to say so, or the
    // reader reasonably concludes the script is broken when it is not. This is
    // only true when the script actually carries hoistable additions: a bare
    // ALTER TYPE … ADD VALUE without IF NOT EXISTS is never hoisted, so a real
    // apply would fail on it in exactly the same way and the caveat would be a
    // lie.
    const pgCode = (error as { code?: string }).code;
    if (
      dryRun &&
      (pgCode === UNSAFE_NEW_ENUM_VALUE ||
        message.toLowerCase().includes("unsafe use of new value")) &&
      extractEnumAddValues(queue.map((job) => job.sqlContent).join("\n")).length > 0
    ) {
      return NextResponse.json(
        {
          success: false,
          dryRun: true,
          dryRunLimitation: true,
          schema: schemaName,
          results: rolledBackOutcomes(queue, failedJob, message),
          error:
            `Dry run could not rehearse this script: it adds an enum value and then ` +
            `uses it, and PostgreSQL refuses that inside one transaction. A real ` +
            `apply adds the value first, on its own, so this is a limit of the ` +
            `rehearsal and not a fault in the script. PostgreSQL said: ${message}`,
        },
        { status: 422 }
      );
    }

    // Catch race-condition duplicates: two concurrent requests for the same
    // (script_name, version) can both pass the SELECT check above but then
    // race to INSERT.  The second INSERT hits the script_patch UNIQUE index and
    // throws 23505.  Translate ONLY that into a 409 (the script WAS applied, just
    // not by this request). A unique violation from the USER'S OWN migration DML
    // (a different constraint) means the script actually FAILED and rolled back —
    // it must surface as a 500 with the real message, not a misleading "already
    // applied".
    const constraint = (error as { constraint?: string }).constraint;
    if (pgCode === "23505" && constraint === "script_patch_name_version_idx") {
      const raced = failedJob
        ? `Version ${failedJob.version} of "${failedJob.scriptName}"`
        : "One of these migrations";
      return NextResponse.json(
        {
          success: false,
          dryRun,
          schema: schemaName,
          results: rolledBackOutcomes(queue, failedJob, "Applied by a concurrent request."),
          error: withEnumValuesThatStay(
            `${raced} was just applied by a concurrent request. ` +
              (queue.length > 1 ? "Nothing in this run was applied. " : "") +
              `Check the script_patch table to confirm.`,
            hoistedEnumAdditions
          ),
        },
        { status: 409 }
      );
    }

    // A COMMIT the server refused. It answered, so it did the rollback itself
    // and nothing in the run survived — that is a fact, not a guess, and it is
    // worth saying plainly because the reason arrives at the END of the run
    // rather than at the statement that caused it. A DEFERRABLE constraint is
    // the usual reason: PostgreSQL holds the check until COMMIT, so a script
    // that looked like it ran cleanly fails here instead.
    if (commitRefused) {
      const said = describeCommitError(error) || message;
      return NextResponse.json(
        {
          success: false,
          dryRun,
          schema: schemaName,
          // Every job, not just one: the check runs over the whole
          // transaction's work at once, so there is no single statement to
          // blame, and "skipped" would suggest some of them never ran.
          results: queue.map((job) => ({
            script_name: job.scriptName,
            version: job.version,
            status: "failed" as const,
            error: "The COMMIT was refused, so the whole run was rolled back.",
          })),
          error: withEnumValuesThatStay(
            `PostgreSQL refused the COMMIT for ${describeRun(queue)} and rolled ` +
              `the whole run back, so nothing was applied to schema "${schemaName}". ` +
              `A constraint marked DEFERRABLE is checked at this point rather than ` +
              `at the statement that tripped it, which is why this surfaced only at ` +
              `the end. PostgreSQL said: ${said}`,
            hoistedEnumAdditions
          ),
        },
        { status: 500 }
      );
    }

    // A run that hit one of its time limits, was stopped with the Stop
    // button, or had its session ended by the database is not a broken
    // script either, and "canceling statement due to user request" does not
    // say which of those happened. See lib/deploy/run-limits.ts.
    const stopped = runStopMessage([error, clientError()], run, {
      kind: "deploy",
      dryRun,
      trial,
      limits,
      subject: failedJob ? `Version ${failedJob.version} of "${failedJob.scriptName}"` : null,
    });
    if (stopped) {
      return NextResponse.json(
        {
          success: false,
          dryRun,
          code: "run_stopped",
          schema: schemaName,
          results: rolledBackOutcomes(queue, failedJob, "Stopped before it finished."),
          error: withEnumValuesThatStay(stopped, hoistedEnumAdditions),
        },
        { status: 503 }
      );
    }

    // A lock timeout is not a broken script, and "canceling statement due to
    // lock timeout" does not tell the operator that. Say what actually
    // happened, and that trying again is the right response.
    if (pgCode === LOCK_NOT_AVAILABLE) {
      const blocked = failedJob
        ? `Version ${failedJob.version} of "${failedJob.scriptName}"`
        : "This run";
      return NextResponse.json(
        {
          success: false,
          dryRun,
          schema: schemaName,
          results: rolledBackOutcomes(queue, failedJob, "Timed out waiting for a lock."),
          error: withEnumValuesThatStay(
            `${blocked} waited ${LOCK_TIMEOUT_MS / 1000} seconds for a lock in ` +
              `"${schemaName}" and gave up, so nothing was applied. Something else ` +
              `is holding it — a long query, an open transaction, or a deploy or ` +
              `rollback of the same script that is still running. Try again once ` +
              `it finishes.`,
            hoistedEnumAdditions
          ),
        },
        { status: 503 }
      );
    }

    // A statement PostgreSQL will not run inside a transaction. Its own words
    // ("CREATE INDEX CONCURRENTLY cannot run inside a transaction block") do
    // not tell the reader that the transaction is this route's and not theirs,
    // or what to do about it.
    if (pgCode === NOT_IN_A_TRANSACTION) {
      const which = failedJob
        ? `Version ${failedJob.version} of "${failedJob.scriptName}"`
        : "This run";
      return NextResponse.json(
        {
          success: false,
          dryRun,
          schema: schemaName,
          results: rolledBackOutcomes(queue, failedJob, message),
          error: withEnumValuesThatStay(
            `${which} has a statement that PostgreSQL will not run inside a transaction, ` +
              `such as CREATE INDEX CONCURRENTLY or VACUUM. Schema Studio runs a whole ` +
              `${dryRun ? "dry run" : "deploy"} as one transaction so that a failed run can be undone, ` +
              `so this statement cannot be run from here. Take the word CONCURRENTLY out, or ` +
              `run that one statement yourself and leave it out of the script. ` +
              `The run was rolled back and nothing was applied. PostgreSQL said: ${message}`,
            hoistedEnumAdditions
          ),
        },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        dryRun,
        schema: schemaName,
        results: rolledBackOutcomes(queue, failedJob, message),
        error: withEnumValuesThatStay(message, hoistedEnumAdditions),
      },
      { status: 500 }
    );

  } finally {
    // The run is over whichever way it ended: Stop and its timer let go of it.
    if (run) unregisterRun(run);
    // Always release — whether we succeeded, failed, or hit the 409 branch —
    // unless the success path already released it before the lineage advance.
    // Without this the pool eventually runs out of connections and hangs.
    if (!clientReleased) client.release(true);
    // Every exit from here that is not a commit rolled the whole run back, so
    // the approval was not spent. Hand it back rather than making the
    // approver read the same migrations again.
    //
    // Except when the COMMIT itself did not report back. The approval may have
    // been spent on a run that landed, and handing it back would leave a
    // one-click re-run of migrations that might already be applied sitting
    // under a screen that has just said it does not know. Keeping it spent
    // costs the approver one more look and buys a deliberate decision.
    //
    // A COMMIT the server REFUSED is not that case: it rolled the run back and
    // said so, so the approval was not spent and goes back like any other
    // failure. Hence commitOutcomeUnknown here rather than commitAttempted.
    if (!runCommitted && !commitOutcomeUnknown && !scriptEndedTransaction) {
      await releaseClaimedApproval();
    }
  }
}

/**
 * Run the apply, then record that it was attempted — spec feature 07, "Track
 * SQL execution history for auditing".
 *
 * A wrapper rather than a line at each of the route's twenty-odd exits, and
 * that is the point of it. The ledger this route writes lives in the target's
 * script_patch table, INSIDE the run's transaction and after the DDL, so every
 * way a run can go wrong takes the evidence away with it: a script that threw,
 * a COMMIT the server refused and a lock timeout are all rolled back together
 * with the row that would have described them, and a refusal never opened a
 * transaction to begin with. What survived was a record of successes only —
 * enough to answer "what version is this database at", and no use at all for
 * answering "what has anyone tried to do to it".
 *
 * The row goes to the METADATA database, on a different connection from the
 * target. That is what makes it survive: a ROLLBACK cannot reach across a
 * connection it does not own, and an attempt refused because the target could
 * not be opened still leaves a row. lib/deploy/attempts explains the four
 * outcomes and why "failed" and "unknown" must not be collapsed together.
 *
 * Recording cannot change the answer. It happens after the response exists,
 * reads a clone of it so the original body is still unread when it is
 * returned, and swallows its own errors — an audit trail that can turn a
 * committed deploy into a 500 would be worse than the gap it fills.
 */
export async function POST(request: NextRequest) {
  const attempt: AttemptContext = {};
  const response = await runApply(request, attempt);

  let body: AttemptResponseBody | null = null;
  try {
    // A clone, because a response body can only be read once and this one is
    // about to be sent. Some answers (the auth gate's) carry no JSON at all.
    body = (await response.clone().json()) as AttemptResponseBody;
  } catch {
    body = null;
  }
  await recordDeployAttempt(attempt, response.status, body);

  return response;
}
