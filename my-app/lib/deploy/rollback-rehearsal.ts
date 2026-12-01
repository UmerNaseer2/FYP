// When a dry run cannot say whether a rollback (down) script works.
//
// The dry run tries each rollback inside its own transaction (the apply
// route's rehearseRollbacks). Two kinds of rollback cannot be judged there:
//
//   1. One that calls something a ROLLBACK does not take back, such as
//      setval. Trying it would change the database for real, so it is not run.
//   2. One that fails for a reason that only exists inside the dry run, such
//      as a lock another session holds, or an enum value added in the same
//      transaction.
//
// Both are reported as "not checked" with a plain reason. Neither one means
// the rollback is broken, and neither one fails the dry run.
import { maskNonCode } from "@/lib/sql-guard";

const UNSAFE_NEW_ENUM_VALUE = "55P04";
const LOCK_NOT_AVAILABLE = "55P03";
const QUERY_CANCELED = "57014";
const OBJECT_IN_USE = "55006";
const NO_SUCH_SAVEPOINT = "3B001";
const NOT_IN_A_TRANSACTION = "25001";

// Calls whose effect stays after a ROLLBACK. Each pattern is tried on the
// script with its comments and strings blanked, and with the code inside
// $$ bodies kept, so a call inside a DO block is seen too.
const CALLS_A_ROLLBACK_KEEPS: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\bsetval\s*\(/i,
    reason: "It sets a sequence value (setval), and a dry run can't undo that. So it was not run.",
  },
  {
    pattern: /\bpg_(?:try_)?advisory_(?:lock|unlock)(?:_shared|_all)?\s*\(/i,
    reason: "It takes or frees a session lock (pg_advisory_lock), and a dry run can't undo that. So it was not run.",
  },
  {
    pattern: /\bdblink\w*\s*\(/i,
    reason: "It calls another database (dblink), and a dry run can't undo that. So it was not run.",
  },
  {
    pattern: /\bpg_(?:terminate|cancel)_backend\s*\(/i,
    reason: "It stops another session's work, and a dry run can't undo that. So it was not run.",
  },
];

/**
 * Why this rollback must not be run in a dry run, or null when it is safe to
 * try. This reads the script's own text only: a call hidden inside a function
 * the script calls, or inside SQL built from a string, is not seen.
 */
export function rollbackKeepsItsEffects(downSql: string): string | null {
  const code = maskNonCode(downSql, { readDollarBodies: true });
  return CALLS_A_ROLLBACK_KEEPS.find(({ pattern }) => pattern.test(code))?.reason ?? null;
}

function saidBy(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.trim().replace(/[.\s]+$/, "");
}

/**
 * Why a rollback's failure in the dry run says nothing about the rollback
 * itself, or null when the failure is the script's own (and is reported as
 * "failed"). The caller has already ruled out a run that was stopped and a
 * connection that died.
 */
export function rehearsalOnlyFailure(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  const said = saidBy(error);

  if (code === LOCK_NOT_AVAILABLE) {
    return (
      "The rollback could not be checked, because it waited too long for a lock. " +
      "Another session was using something it needs. Run the dry run again later."
    );
  }
  // 57014 covers Stop as well. Only the time limit is the rehearsal's own.
  if (code === QUERY_CANCELED && /statement timeout/i.test(said)) {
    return "The rollback could not be checked, because it took too long and hit the time limit of a dry run.";
  }
  if (code === UNSAFE_NEW_ENUM_VALUE) {
    return (
      "The rollback could not be checked, because it uses an enum value that this same run adds. " +
      "PostgreSQL allows that only after the value is saved, which a dry run never does."
    );
  }
  if (code === OBJECT_IN_USE && /pending trigger events/i.test(said)) {
    return (
      "The rollback could not be checked, because a table it changes still has trigger work waiting " +
      "from this same run. That only happens in a dry run."
    );
  }
  if (code === NO_SUCH_SAVEPOINT) {
    return (
      "The rollback could not be checked, because it uses a savepoint that it did not make itself. " +
      `PostgreSQL said: ${said}.`
    );
  }
  if (code === NOT_IN_A_TRANSACTION) {
    return (
      "The rollback could not be checked, because it has a statement that PostgreSQL will not run inside " +
      "a transaction, such as DROP INDEX CONCURRENTLY. A rollback from Deploy runs inside a transaction " +
      `too, so look at that statement before you rely on it. PostgreSQL said: ${said}.`
    );
  }
  // The rest of class 25: the statement was refused because of the state of
  // the dry run's transaction, not because of what it says.
  if (typeof code === "string" && code.startsWith("25")) {
    return (
      "The rollback could not be checked, because PostgreSQL would not run it at this point of the " +
      `dry run's transaction. PostgreSQL said: ${said}.`
    );
  }
  return null;
}

/** Said when the rehearsal's savepoint was gone at the end, so its answers can't be trusted. */
export const REHEARSAL_LOST_ITS_PLACE =
  "The rollback could not be checked, because a rollback in this run released a savepoint the dry run " +
  "was using. Nothing was written.";
