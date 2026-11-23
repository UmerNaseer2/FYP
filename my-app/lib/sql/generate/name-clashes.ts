// Names the script needs while the target still has them on something else.
//
// PostgreSQL keeps index names unique across a whole schema, not per table, and
// every primary key, unique and exclusion constraint is backed by an index with
// the constraint's own name. Sequences share that set of names too. So a name
// the script creates can still belong to another table in the target. Two ways
// it happens:
//
// - a key or index moves between tables ("orders_code_key" now belongs to
//   "orders", not "orders_old");
// - a table was renamed in the source database after it was made, so its key
//   and its sequence kept their first names ("b_pkey" and "b_id_seq" on table
//   "a"), while the target still has the old table with both.
//
// The script creates and adds before it drops, which is the right order for
// everything else, so the new table or key was refused with
// 'relation "..." already exists' and the whole deploy rolled back. A client
// tester hit it with a table renamed in a staging database.
//
// The fix moves the old holder out of the way before anything is created.
// These statements run before the table renames, so they name tables the way
// the target does. Renaming an index that backs a constraint renames the
// constraint with it, and every foreign key that leans on it keeps working.
// Each holder is one of these kinds:
//
// - a key the script drops further down: it gets a parked name ("..._old"),
//   and the drop later in the script uses that name;
// - a key or index on a table the script drops: it gets a parked name too, so
//   it does not matter whether that drop runs or safe mode keeps the table;
// - a key the script keeps: it takes the name the source gives it, which is
//   where it belongs anyway, or a parked name when that one is taken as well;
// - a sequence that belongs to a table the script drops, when the source uses
//   its name: parked when the new owner cannot take it over (an identity
//   column, or a serial that would quietly pick another name), untied from the
//   old table when the source keeps it as a sequence of its own (so dropping
//   that table no longer takes the sequence with it, nor the defaults of other
//   tables that read it), and otherwise left for the new column to take over,
//   counter and all;
// - a sequence of its own (tied to no column) whose name the source gives to
//   an identity or serial column: parked, and its drop further down uses the
//   parked name.
//
// Tables, views, indexes, sequences and composite types all share one set of
// names, and a table or view also has a type of its own name. So the same goes
// for any of them: a new table can need the name of an old index, a new key
// the name of an old table. Whatever goes away and holds a name something new
// needs is renamed first, and its drop further down uses the new name. A table
// the script drops is renamed like the rest, rows and all, so safe mode (which
// keeps it) and the full script (which drops it) both leave the name free.
//
// Safe mode keeps the old tables and columns, so some of these renames stay.
// The list of them goes to the rollback, which renames each one back: see
// ParkedName and restoreNameStatement. For the same reason safe mode never
// takes a sequence away from a table it keeps. It moves the old sequence aside
// and makes a new one.
//
// A sequence of its own that the source ties to a new column is not in the
// way: the column takes it over, so the script keeps it instead of dropping
// it. Wherever an old sequence lives on like this, its bounds are brought in
// line with the source's.

import type { ChangeSeverity, CompareReport, ConstraintDiff, TableMatch } from "../../compare/types";
import type { ConstraintSnapshot, SchemaSnapshot, SequenceSnapshot, TableSnapshot } from "../../postgres";
import { sequenceOwnerTable } from "../../postgres/snapshot-facts";
import { q } from "./basics";
import { nonFkConstraints } from "./column-changes";
import { dropTypeStatement } from "./custom-types";
import { dropIndexMakingRoomStatement, dropIndexStatement } from "./indexes";
import { dropViewStatement } from "./views";
import type { SequencePlan } from "./columns";
import { usesSerialShorthand } from "./columns";
import { ownedSequenceRenamePairs } from "./alter-helpers";
import { sequencesTiedToColumns } from "./object-phase-types";
import { alterSequenceStatement, nextvalSequenceName } from "./sequences";
import { literal, objectStatement, onlyIfPresent, ownedSequenceQuery, tableIndexQuery } from "./statement-helpers";
import type { SqlStatement } from "./types";

/**
 * One thing the script moved to a parked name. Safe mode leaves some of them
 * in place under that name, and the rollback then has to move them back.
 */
export type ParkedName = {
  kind: "table" | "index" | "sequence" | "looseSequence" | "view" | "matview" | "type";
  /** For an index or a tied sequence: the table it sits on, by its name in the target. */
  tableName?: string;
  /** For a tied sequence: its column, when the script drops only that column. */
  columnName?: string | null;
  from: string;
  to: string;
  /**
   * The statement further down that drops it under its parked name. Not set
   * when it goes with its table. It stays when safe mode holds that statement
   * back.
   */
  dropSql?: string;
};

export type NameClashPlan = {
  /** The moves. They run before the table renames and before anything is created. */
  statements: SqlStatement[];
  /**
   * For each matched table, by its name in the source: the target's name of a
   * key the script drops, mapped to the name it was moved to first. The drop
   * further down has to use the new name.
   */
  parkedKeys: Map<string, Map<string, string>>;
  /** Sequence names moved away, so a matched table's own sequence can take them. */
  freedNames: Set<string>;
  /** Sequences parked so the script builds or names them afresh: their grants are written in full. */
  parkedSequences: Set<string>;
  /** Sequences of their own moved aside for a new column, mapped to the name their drop has to use. */
  parkedDrops: Map<string, string>;
  /** Sequences of their own that a new column takes over, so the script keeps them. */
  adoptedSequences: Set<string>;
  /** Tables the script drops, mapped to the name they were moved to first. Their drop uses it. */
  parkedTables: Map<string, string>;
  /** The drop of a view, type or index as it is written elsewhere, mapped to the same drop under the parked name. */
  parkedDropSql: Map<string, string>;
  /** Everything moved to a parked name that safe mode may leave in place. */
  parked: ParkedName[];
  /** How many of `statements` safe mode holds back. */
  heldBack: number;
  /** Sequences safe mode leaves tied to a table or column it keeps. No statement may untie them. */
  staysTied: Set<string>;
  warnings: string[];
};

/** Whether two sequences have the same type and bounds, so an old one can stand in for the source's. */
function sameSequenceOptions(a: SequenceSnapshot, b: SequenceSnapshot): boolean {
  return (
    a.dataType === b.dataType &&
    a.startValue === b.startValue &&
    a.increment === b.increment &&
    a.minValue === b.minValue &&
    a.maxValue === b.maxValue &&
    a.cycles === b.cycles &&
    a.cacheSize === b.cacheSize
  );
}

/** PostgreSQL cuts every name to 63 bytes, so a longer one would quietly become another. */
const MAX_NAME_BYTES = 63;
const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * `base` with `suffix` on the end, cutting `base` short to fit in 63 bytes.
 * The cut is between characters, never inside one, the same way PostgreSQL
 * cuts a name that is too long.
 */
export function withSuffix(base: string, suffix: string): string {
  const chars = Array.from(base);
  while (chars.length > 0 && byteLength(chars.join("")) + byteLength(suffix) > MAX_NAME_BYTES) {
    chars.pop();
  }
  return chars.join("") + suffix;
}

/** The first of "<name>_old", "<name>_old2", ... that nothing has. Marked as taken. */
function parkingName(name: string, taken: Set<string>): string {
  for (let n = 1; ; n++) {
    const candidate = withSuffix(name, n === 1 ? "_old" : `_old${n}`);
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** The keys backed by an index of their own name: primary key, unique and exclusion. */
function indexedKeys(table: TableSnapshot): { kind: ConstraintDiff["kind"]; constraint: ConstraintSnapshot }[] {
  return nonFkConstraints(table).filter(({ kind }) => kind !== "CHECK");
}

/** Every relation name: tables, key indexes, plain indexes, views and their indexes, sequences, types. */
function addRelationNamesIn(snapshot: SchemaSnapshot, into: Set<string>): void {
  for (const table of snapshot.tables) {
    into.add(table.name);
    for (const { constraint } of indexedKeys(table)) into.add(constraint.name);
    for (const index of table.indexes ?? []) into.add(index.name);
  }
  for (const view of snapshot.views ?? []) {
    into.add(view.name);
    for (const index of view.indexes ?? []) into.add(index.name);
  }
  for (const sequence of snapshot.sequences ?? []) into.add(sequence.name);
  for (const type of snapshot.types ?? []) into.add(type.name);
}

/** The relation names plus every constraint name, which a parked name must also avoid on its table. */
function addNamesIn(snapshot: SchemaSnapshot, into: Set<string>): void {
  addRelationNamesIn(snapshot, into);
  for (const table of snapshot.tables) {
    for (const { constraint } of nonFkConstraints(table)) into.add(constraint.name);
    for (const fk of table.foreignKeys) into.add(fk.name);
  }
}

/**
 * Every index-backed name the script creates, mapped to the table (by its
 * source name) that gets it. `early` names are made before the old tables are
 * dropped: the keys of new tables and the keys added to matched ones. `late`
 * names come after every drop: plain indexes. A foreign key or a CHECK is left
 * out, as their names only have to be unique on their own table.
 */
function namesTheScriptCreates(report: CompareReport): { early: Map<string, string>; late: Map<string, string> } {
  const early = new Map<string, string>();
  const late = new Map<string, string>();
  for (const table of report.tablesOnlyInA) {
    for (const { constraint } of indexedKeys(table)) early.set(constraint.name, table.name);
    for (const index of table.indexes ?? []) late.set(index.name, table.name);
  }
  for (const match of report.matchedTables) {
    for (const diff of match.constraintDiffs) {
      if (diff.status === "onlyB" || !diff.leftName) continue;
      if (diff.kind === "FOREIGN KEY" || diff.kind === "CHECK") continue;
      early.set(diff.leftName, match.left.name);
    }
    for (const diff of match.objectDiffs) {
      if (diff.kind === "INDEX" && diff.status !== "onlyB") late.set(diff.name, match.left.name);
    }
  }
  return { early, late };
}

/** The target's names of the keys this matched table drops further down. */
function keysTheTableDrops(match: TableMatch): Set<string> {
  const names = new Set<string>();
  for (const diff of match.constraintDiffs) {
    if (diff.status === "onlyA" || !diff.rightName) continue;
    if (diff.kind === "FOREIGN KEY" || diff.kind === "CHECK") continue;
    names.add(diff.rightName);
  }
  return names;
}

/**
 * What the source calls a key the comparison found on both sides. A primary
 * key is paired whatever its name; a unique or exclusion constraint under
 * another name was paired by its definition.
 */
function sourceNameOfKeptKey(
  match: TableMatch,
  kind: ConstraintDiff["kind"],
  key: ConstraintSnapshot
): string | null {
  if (kind === "PRIMARY KEY") return match.left.primaryKey?.name ?? null;
  const candidates = kind === "UNIQUE" ? match.left.uniqueConstraints : match.left.excludeConstraints;
  return candidates.find((c) => c.normalizedDefinition === key.normalizedDefinition)?.name ?? null;
}

function renameIndexStatement(
  tableName: string,
  from: string,
  to: string,
  why: string,
  severity: ChangeSeverity
): SqlStatement {
  return objectStatement({
    // Guarded by the table it sits on: on a second run of the same script the
    // old name may already belong to the new key, which must stay as it is.
    // Skipped, not failed, if the new name has been taken by then.
    sql: onlyIfPresent(
      `${tableIndexQuery(tableName, from)} AND NOT EXISTS ` +
        `(SELECT 1 FROM pg_class o WHERE o.relnamespace = c.relnamespace AND o.relname = ${literal(to)})`,
      `ALTER INDEX ${q(from)} RENAME TO ${q(to)};`
    ),
    description: `Rename "${from}" on "${tableName}" to "${to}" (${why})`,
    kind: "RENAME_INDEX",
    severity,
    tableName,
  });
}

/** "t", or "t"."c" when the holder is one column the script drops. */
function holderLabel(tableName: string, columnName: string | null): string {
  return columnName === null ? `"${tableName}"` : `"${tableName}"."${columnName}"`;
}

function parkSequenceStatement(
  tableName: string,
  from: string,
  to: string,
  why: string,
  severity: ChangeSeverity,
  columnName: string | null = null
): SqlStatement {
  return objectStatement({
    // Guarded by the table it belongs to, for the same reason as an index.
    sql: onlyIfPresent(
      `${ownedSequenceQuery(from, tableName, "'a', 'i'", columnName)} AND to_regclass(${literal(q(to))}) IS NULL`,
      `ALTER SEQUENCE ${q(from)} RENAME TO ${q(to)};`
    ),
    description: `Rename sequence "${from}" of ${holderLabel(tableName, columnName)} to "${to}" (${why})`,
    kind: "ALTER_SEQUENCE",
    severity,
    tableName,
  });
}

function untieSequenceStatement(tableName: string, name: string, columnName: string | null = null): SqlStatement {
  return objectStatement({
    sql: onlyIfPresent(
      ownedSequenceQuery(name, tableName, "'a'", columnName),
      `ALTER SEQUENCE ${q(name)} OWNED BY NONE;`
    ),
    description:
      `Untie sequence "${name}" from ${holderLabel(tableName, columnName)}, which the source no longer has, ` +
      `so the sequence outlives that ${columnName === null ? "table" : "column"} as it does in the source`,
    kind: "ALTER_SEQUENCE",
    severity: "info",
    tableName,
  });
}

/** The schema the script runs in, as a pg_namespace oid. */
const THIS_SCHEMA = "(SELECT oid FROM pg_namespace WHERE nspname = current_schema())";

/** True while no table, view, index, sequence or type has `name`. */
function nameIsFree(name: string): string {
  return (
    `to_regclass(${literal(q(name))}) IS NULL AND NOT EXISTS (SELECT 1 FROM pg_type f ` +
    `WHERE f.typname = ${literal(name)} AND f.typnamespace = ${THIS_SCHEMA})`
  );
}

/** Rename a table, a view or a materialized view, only while it is still that kind of thing. */
function renameRelationStatement(
  kind: "table" | "view" | "matview",
  from: string,
  to: string,
  description: string,
  severity: ChangeSeverity
): SqlStatement {
  const relkinds = kind === "table" ? "'r', 'p'" : kind === "view" ? "'v'" : "'m'";
  const keyword = kind === "table" ? "TABLE" : kind === "view" ? "VIEW" : "MATERIALIZED VIEW";
  return objectStatement({
    // On a second run of the same script the old name may already belong to
    // the new thing, which must stay as it is. Skipped, not failed, if the new
    // name has been taken by then.
    sql: onlyIfPresent(
      `SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(${literal(q(from))}) ` +
        `AND c.relkind IN (${relkinds}) AND ${nameIsFree(to)}`,
      `ALTER ${keyword} ${q(from)} RENAME TO ${q(to)};`
    ),
    description,
    kind: "RENAME_TABLE",
    severity,
    tableName: from,
  });
}

/** Rename an enum, a domain, a range or a composite type. Never the type a table or view has of its own. */
function renameTypeStatement(from: string, to: string, description: string): SqlStatement {
  return objectStatement({
    sql: onlyIfPresent(
      `SELECT 1 FROM pg_type t WHERE t.typname = ${literal(from)} AND t.typnamespace = ${THIS_SCHEMA} ` +
        `AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c')) ` +
        `AND ${nameIsFree(to)}`,
      `ALTER TYPE ${q(from)} RENAME TO ${q(to)};`
    ),
    description,
    kind: "ALTER_TYPE",
    severity: "info",
    tableName: from,
  });
}

/** The drop of a sequence of its own, the way object-phases.ts writes it. */
function dropSequenceSql(name: string): string {
  return `DROP SEQUENCE IF EXISTS ${q(name)};`;
}

function parkLooseSequenceStatement(from: string, to: string, newOwner: string): SqlStatement {
  return renameLooseSequenceStatement(
    from,
    to,
    `Rename sequence "${from}" to "${to}" (the source gives the name to ${newOwner}, ` +
      `and the old sequence is dropped further down)`
  );
}

function renameLooseSequenceStatement(from: string, to: string, description: string): SqlStatement {
  return objectStatement({
    // Only while it is still a sequence of its own. On a second run of the same
    // script the name already belongs to the new column's sequence, which must
    // stay as it is. Skipped, not failed, if the new name has been taken by then.
    sql: onlyIfPresent(
      `SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(${literal(q(from))}) AND c.relkind = 'S' ` +
        `AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass ` +
        `AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')) ` +
        `AND to_regclass(${literal(q(to))}) IS NULL`,
      `ALTER SEQUENCE ${q(from)} RENAME TO ${q(to)};`
    ),
    description,
    kind: "ALTER_SEQUENCE",
    severity: "info",
    tableName: from,
  });
}

/**
 * The statement that gives something safe mode kept its own name back. For the
 * rollback of a safe mode run: see ParkedName. Skipped, not failed, when the
 * thing is not there under its parked name or its own name is still taken.
 */
export function restoreNameStatement(parked: ParkedName): SqlStatement {
  const { from, to } = parked;
  const why = "safe mode kept it, and this is the name it had before the migration";
  switch (parked.kind) {
    case "index":
      return renameIndexStatement(parked.tableName ?? "", to, from, why, "info");
    case "sequence":
      return parkSequenceStatement(parked.tableName ?? "", to, from, why, "info", parked.columnName ?? null);
    case "looseSequence":
      return renameLooseSequenceStatement(to, from, `Rename sequence "${to}" back to "${from}" (${why})`);
    case "type":
      return renameTypeStatement(to, from, `Rename type "${to}" back to "${from}" (${why})`);
    default: {
      const noun = parked.kind === "table" ? "table" : parked.kind === "view" ? "view" : "materialized view";
      return renameRelationStatement(parked.kind, to, from, `Rename ${noun} "${to}" back to "${from}" (${why})`, "info");
    }
  }
}

/**
 * The moves that free every name the script needs while the target still has
 * it on something else. See the top of this file. It also takes an identity
 * column's own sequence name back out of `plan` when that name stays taken.
 */
export function freeReusedNames(
  report: CompareReport,
  allowDataLoss: boolean,
  plan: SequencePlan,
  // What a safe mode run left under a parked name, when this script is the
  // rollback of that run. Their own names are freed like any other name the
  // script needs, and their parked names are not handed out again.
  restoring: ParkedName[] = []
): NameClashPlan {
  const result: NameClashPlan = {
    statements: [],
    parkedKeys: new Map(),
    freedNames: new Set(),
    parkedSequences: new Set(),
    parkedDrops: new Map(),
    adoptedSequences: new Set(),
    parkedTables: new Map(),
    parkedDropSql: new Map(),
    parked: [],
    heldBack: 0,
    staysTied: new Set(),
    warnings: [],
  };
  const { early, late } = namesTheScriptCreates(report);
  // Who else needs a name, in words. `first` names are made or renamed before
  // the tables change: new tables, the new names of renamed tables, new
  // sequences and composite types, and the names a rollback gives back. `last`
  // names are views and their indexes, made after every drop. `rowTypes` are
  // the names that come with a type: tables and views. `otherTypes` are new
  // enums, domains and ranges, which only clash with those.
  const first = new Map<string, string>();
  const last = new Map<string, string>();
  const rowTypes = new Map<string, string>();
  const otherTypes = new Map<string, string>();
  for (const table of report.tablesOnlyInA) {
    first.set(table.name, `the new table "${table.name}"`);
    rowTypes.set(table.name, `the new table "${table.name}"`);
  }
  for (const match of report.matchedTables) {
    if (match.exact) continue;
    first.set(match.left.name, `the table renamed to "${match.left.name}"`);
    rowTypes.set(match.left.name, `the table renamed to "${match.left.name}"`);
  }
  for (const diff of report.objectDiffs) {
    if (diff.status !== "onlyA") continue;
    if (diff.kind === "SEQUENCE") first.set(diff.name, `the new sequence "${diff.name}"`);
    else if (diff.kind === "COMPOSITE TYPE") first.set(diff.name, `the new type "${diff.name}"`);
    else if (diff.kind === "ENUM" || diff.kind === "DOMAIN" || diff.kind === "RANGE TYPE") {
      otherTypes.set(diff.name, `the new type "${diff.name}"`);
    } else if (diff.kind === "VIEW" || diff.kind === "MATERIALIZED VIEW") {
      const wanter = `the new view "${diff.name}"`;
      last.set(diff.name, wanter);
      rowTypes.set(diff.name, wanter);
      for (const index of report.left.views?.find((view) => view.name === diff.name)?.indexes ?? []) {
        last.set(index.name, wanter);
      }
    }
  }
  // The sequence behind a new serial or identity column counts too.
  const sequencesInTarget = new Set((report.right.sequences ?? []).map((sequence) => sequence.name));
  for (const sequence of report.left.sequences ?? []) {
    if (sequencesInTarget.has(sequence.name) || first.has(sequence.name)) continue;
    first.set(sequence.name, `the new sequence "${sequence.name}"`);
  }
  const restoringNames = new Set(restoring.map((parked) => parked.from));
  for (const parked of restoring) {
    const wanter = `"${parked.from}", which safe mode kept as "${parked.to}"`;
    first.set(parked.from, wanter);
    if (parked.kind === "table" || parked.kind === "view" || parked.kind === "matview") rowTypes.set(parked.from, wanter);
  }
  const quoted = (name: string | undefined) => (name === undefined ? undefined : `"${name}"`);
  /** Whoever needs a relation name, in words for a description. */
  const wanterOf = (name: string) =>
    quoted(early.get(name) ?? late.get(name)) ?? first.get(name) ?? last.get(name);

  // A parked name must be new to both sides, so it can neither collide now nor
  // with anything the script creates later.
  const taken = new Set<string>();
  addNamesIn(report.left, taken);
  addNamesIn(report.right, taken);
  // What the target has right now. A kept key can only take its source name
  // when nothing here has it.
  const inTarget = new Set<string>();
  addNamesIn(report.right, inTarget);
  // The target's relation names once these moves are done, for the identity
  // sequence names at the end.
  const relations = new Set<string>();
  addRelationNamesIn(report.right, relations);
  for (const parked of restoring) {
    taken.add(parked.to);
    inTarget.add(parked.to);
    relations.add(parked.to);
  }

  const move = (statement: SqlStatement, from: string, to: string) => {
    result.statements.push(statement);
    inTarget.delete(from);
    inTarget.add(to);
    relations.delete(from);
    relations.add(to);
    taken.add(to);
  };

  for (const match of report.matchedTables) {
    // These run before the table renames, so the table still has its target name.
    const tableName = match.right.name;
    const dropping = keysTheTableDrops(match);
    for (const { kind, constraint } of indexedKeys(match.right)) {
      const name = constraint.name;
      if (dropping.has(name)) {
        // A table drops its own keys before it adds any, and plain indexes are
        // made after every drop, so only a key another table adds needs the
        // name this early. So does anything made before the tables change.
        const other = early.get(name);
        const wanter = other !== undefined && other !== match.left.name ? quoted(other) : first.get(name);
        if (wanter === undefined) continue;
        const parked = parkingName(name, taken);
        move(
          renameIndexStatement(tableName, name, parked, `it is dropped further down, and ${wanter} needs the name first`, "info"),
          name,
          parked
        );
        const parkedHere = result.parkedKeys.get(match.left.name) ?? new Map<string, string>();
        parkedHere.set(name, parked);
        result.parkedKeys.set(match.left.name, parkedHere);
        continue;
      }
      const wanter = wanterOf(name);
      if (wanter === undefined) continue;
      // A key the script keeps. The comparison pairs keys by what they do, not
      // by name, so the source can give this name to another key, even one on
      // this same table.
      const sourceName = sourceNameOfKeptKey(match, kind, constraint);
      const to =
        sourceName !== null && sourceName !== name && !inTarget.has(sourceName)
          ? sourceName
          : parkingName(name, taken);
      move(
        renameIndexStatement(
          tableName,
          name,
          to,
          `${to === sourceName ? "its name in the source" : "a free name"}, so ${wanter} can have "${name}"`,
          // The key stays, under a new name. Code that names it, as
          // ON CONFLICT ON CONSTRAINT does, has to follow.
          "breaking"
        ),
        name,
        to
      );
    }
    // A plain index the script drops goes after the table changes: too late
    // for a name that something made before them needs.
    for (const diff of match.objectDiffs) {
      if (diff.kind !== "INDEX" || diff.status !== "onlyB") continue;
      const index = match.right.indexes?.find((candidate) => candidate.name === diff.name);
      const wanter = first.get(diff.name);
      if (!index || wanter === undefined) continue;
      const parked = parkingName(diff.name, taken);
      move(
        renameIndexStatement(tableName, diff.name, parked, `it is dropped further down, and ${wanter} needs the name first`, "info"),
        diff.name,
        parked
      );
      const moved = { ...index, name: parked };
      for (const drop of [dropIndexStatement, dropIndexMakingRoomStatement]) {
        result.parkedDropSql.set(drop(index, match.left.name).sql, drop(moved, match.left.name).sql);
      }
    }
  }

  // Tables the script drops that have a name something new needs. Renamed
  // after everything else here, because the other renames find their table by
  // its old name.
  const tableParks: SqlStatement[] = [];
  for (const table of report.tablesOnlyInB) {
    const wanter = wanterOf(table.name) ?? otherTypes.get(table.name);
    if (wanter === undefined) continue;
    const parked = parkingName(table.name, taken);
    tableParks.push(
      renameRelationStatement(
        "table",
        table.name,
        parked,
        `Rename table "${table.name}" to "${parked}" ("${table.name}" is not in the source, and ${wanter} needs the name)`,
        allowDataLoss ? "info" : "breaking"
      )
    );
    for (const names of [inTarget, relations]) {
      names.delete(table.name);
      names.add(parked);
    }
    result.parkedTables.set(table.name, parked);
    result.parked.push({ kind: "table", from: table.name, to: parked });
    if (!allowDataLoss) {
      result.warnings.push(
        `"${table.name}" is not in the source, but safe mode keeps it, so it is renamed to ` +
          `"${parked}" to free the name for ${wanter}. Its rows stay.`
      );
    }
  }

  for (const table of report.tablesOnlyInB) {
    const names = [
      ...indexedKeys(table).map(({ constraint }) => constraint.name),
      ...(table.indexes ?? []).map((index) => index.name),
    ];
    for (const name of names) {
      const wanter = wanterOf(name);
      if (wanter === undefined) continue;
      // Moved even when the table is dropped further down: safe mode, or a
      // view still reading it, can hold that drop back.
      const parked = parkingName(name, taken);
      move(
        renameIndexStatement(
          table.name,
          name,
          parked,
          `"${table.name}" is not in the source, and ${wanter} needs the name`,
          allowDataLoss ? "info" : "breaking"
        ),
        name,
        parked
      );
      result.parked.push({ kind: "index", tableName: table.name, from: name, to: parked });
      if (!allowDataLoss) {
        result.warnings.push(
          `"${table.name}" is not in the source, but safe mode keeps it, so its "${name}" is ` +
            `renamed to "${parked}" to free the name for ${wanter}.`
        );
      }
    }
  }

  // Views the script drops and does not make again, and their indexes. A plain
  // view is gone early, but not before the new sequences and types are made,
  // and safe mode keeps a materialized view where it is.
  for (const diff of report.objectDiffs) {
    if (diff.status !== "onlyB" || (diff.kind !== "VIEW" && diff.kind !== "MATERIALIZED VIEW")) continue;
    const view = report.right.views?.find((candidate) => candidate.name === diff.name);
    if (!view) continue;
    const kind = view.materialized ? "matview" : "view";
    const noun = view.materialized ? "materialized view" : "view";
    const wanter = wanterOf(view.name) ?? otherTypes.get(view.name);
    const parkedView = wanter === undefined ? null : parkingName(view.name, taken);
    const dropSql = dropViewStatement({ ...view, name: parkedView ?? view.name }, "").sql;
    for (const index of view.indexes ?? []) {
      const indexWanter = wanterOf(index.name);
      if (indexWanter === undefined) continue;
      const parked = parkingName(index.name, taken);
      move(
        renameIndexStatement(
          view.name,
          index.name,
          parked,
          `"${view.name}" is not in the source, and ${indexWanter} needs the name`,
          "info"
        ),
        index.name,
        parked
      );
      result.parked.push({ kind: "index", tableName: view.name, from: index.name, to: parked, dropSql });
    }
    if (wanter === undefined || parkedView === null) continue;
    move(
      renameRelationStatement(
        kind,
        view.name,
        parkedView,
        `Rename ${noun} "${view.name}" to "${parkedView}" (it is dropped further down, and ${wanter} needs the name first)`,
        "info"
      ),
      view.name,
      parkedView
    );
    result.parkedDropSql.set(dropViewStatement(view, "").sql, dropSql);
    result.parked.push({ kind, from: view.name, to: parkedView, dropSql });
  }

  // Types the script drops. An enum, a domain or a range only shares its name
  // with tables and views. A composite type shares it with everything.
  for (const diff of report.objectDiffs) {
    if (diff.status !== "onlyB") continue;
    const composite = diff.kind === "COMPOSITE TYPE";
    if (!composite && diff.kind !== "ENUM" && diff.kind !== "DOMAIN" && diff.kind !== "RANGE TYPE") continue;
    const type = report.right.types?.find((candidate) => candidate.name === diff.name);
    const wanter = rowTypes.get(diff.name) ?? (composite ? wanterOf(diff.name) : undefined);
    if (!type || wanter === undefined) continue;
    const parked = parkingName(type.name, taken);
    move(
      renameTypeStatement(
        type.name,
        parked,
        `Rename type "${type.name}" to "${parked}" (it is dropped further down, and ${wanter} needs the name first)`
      ),
      type.name,
      parked
    );
    const dropSql = dropTypeStatement({ ...type, name: parked }).sql;
    result.parkedDropSql.set(dropTypeStatement(type).sql, dropSql);
    result.parked.push({ kind: "type", from: type.name, to: parked, dropSql });
  }

  // Sequences of tables the script drops, or of columns it drops from tables
  // it keeps, when the source uses the same name.
  const doomed = new Map(report.tablesOnlyInB.map((table) => [table.name, table] as const));
  const newTables = new Map(report.tablesOnlyInA.map((table) => [table.name, table] as const));
  const sourceSequences = report.left.sequences ?? [];
  const targetSequences = report.right.sequences ?? [];
  for (const held of targetSequences) {
    const holderName = sequenceOwnerTable(held, report.right.schema);
    if (holderName === null) continue;
    const doomedTable = doomed.get(holderName);
    const keptTable = doomedTable
      ? undefined
      : report.matchedTables.find(
          (m) => m.right.name === holderName && m.columnsOnlyInB.some((col) => col.name === held.ownedByColumn)
        )?.right;
    const holder = doomedTable ?? keptTable;
    if (!holder) continue;
    // Set when the holder is one column the script drops: its table stays.
    const droppedColumn = keptTable ? held.ownedByColumn : null;
    const wanted = sourceSequences.find((sequence) => sequence.name === held.name);
    if (!wanted) {
      // No sequence in the source has the name, but something else there may.
      const wanter = wanterOf(held.name);
      if (wanter === undefined) continue;
      const parked = parkingName(held.name, taken);
      const label = holderLabel(holder.name, droppedColumn);
      move(
        parkSequenceStatement(
          holder.name,
          held.name,
          parked,
          `${label} is not in the source, and ${wanter} needs the name`,
          allowDataLoss ? "info" : "breaking",
          droppedColumn
        ),
        held.name,
        parked
      );
      result.parked.push({ kind: "sequence", tableName: holder.name, columnName: droppedColumn, from: held.name, to: parked });
      if (!allowDataLoss) {
        result.warnings.push(
          `${label} is not in the source, but safe mode keeps it, so its sequence ` +
            `"${held.name}" is renamed to "${parked}" to free the name for ${wanter}.`
        );
      }
      continue;
    }
    // Something else in the target reads it too.
    const readByAnother = report.right.tables.some((other) =>
      other.columns.some(
        (col) =>
          nextvalSequenceName(col.columnDefault) === held.name &&
          (other.name !== holder.name || (droppedColumn !== null && col.name !== droppedColumn))
      )
    );
    const holderIsIdentity = Boolean(holder.columns.find((col) => col.name === held.ownedByColumn)?.identity);
    const ownerName = sequenceOwnerTable(wanted, report.left.schema);

    let action: "park" | "untie" | "free" | null = null;
    if (ownerName === null) {
      // The source keeps it as a sequence of its own. Untied, it outlives the
      // old table, and so does every default that reads it. An identity
      // sequence cannot be untied, so a new one is made, unless another table
      // still reads the old one: moving it would change what that table reads.
      if (!holderIsIdentity) action = "untie";
      else if (!readByAnother) action = "park";
      else continue;
    } else {
      // A table the script keeps still reads it. The old table's drop could not
      // run anyway, and moving the sequence would change what that table reads.
      if (readByAnother && droppedColumn === null) continue;
      const newTable = newTables.get(ownerName);
      const match = report.matchedTables.find((m) => m.left.name === ownerName);
      const sourceColumn = (newTable ?? match?.left)?.columns.find((col) => col.name === wanted.ownedByColumn);
      if (!sourceColumn) continue;
      const targetColumn = match?.columnMatches.find((cm) => cm.left.name === sourceColumn.name)?.right.name;
      const targetOwnsOne =
        match !== undefined &&
        targetColumn !== undefined &&
        targetSequences.some(
          (sequence) =>
            sequenceOwnerTable(sequence, report.right.schema) === match.right.name &&
            sequence.ownedByColumn === targetColumn
        );
      if (targetOwnsOne) {
        // ownedSequenceRenamePairs gives the kept table's own sequence this name.
        action = "free";
      } else if (
        sourceColumn.identity ||
        holderIsIdentity ||
        (usesSerialShorthand(plan, ownerName, sourceColumn.name) &&
          (newTable !== undefined || match?.columnsOnlyInA.some((col) => col.name === sourceColumn.name)))
      ) {
        // An identity or serial column makes a sequence of its own, so the old
        // one has to make room. A serial would otherwise quietly take "..._seq1".
        action = "park";
      }
      // Otherwise the new column takes the old sequence over, counter and all:
      // CREATE SEQUENCE IF NOT EXISTS keeps it, and OWNED BY moves it across.
      if (droppedColumn !== null) {
        // A dropped column goes in the table changes, which may come before or
        // after the new column's: untied first, the sequence is there either way.
        if (action === null) action = "untie";
        else if (readByAnother) continue;
      }
      // Safe mode keeps the old table or column, and its rows still need the
      // sequence. So the new column does not take it over: the old one moves
      // aside, still tied to where it is, and the new column gets a new one.
      // The rollback of a safe mode run does the same on its way back, so the
      // name is free for the sequence it renames back.
      if ((!allowDataLoss || restoringNames.has(held.name)) && !readByAnother && action !== "free") action = "park";
    }
    if (action === null || action === "untie") {
      const changes: SqlStatement[] = [];
      if (action === "untie") changes.push(untieSequenceStatement(holder.name, held.name, droppedColumn));
      // It lives on as the source's sequence, so it takes the source's bounds.
      if (!sameSequenceOptions(held, wanted)) changes.push(alterSequenceStatement(wanted));
      // Safe mode keeps the old table or column, and the sequence is still
      // its own. Untying it only makes sense with the drop that is held back,
      // so it is held back with it, and so are the new bounds.
      if (!allowDataLoss) result.staysTied.add(held.name);
      if (!allowDataLoss && changes.length > 0) {
        for (const change of changes) change.needsArmedDrop = true;
        result.heldBack += changes.length;
        result.warnings.push(
          `Sequence "${held.name}" stays as it is: it belongs to ${holderLabel(holder.name, droppedColumn)}, ` +
            `which is not in the source but safe mode keeps. Enable "allow data loss" to hand it over.`
        );
      }
      result.statements.push(...changes);
      continue;
    }
    const parked = parkingName(held.name, taken);
    const newOwner = ownerName === null ? "a sequence of its own" : `"${ownerName}"`;
    const label = holderLabel(holder.name, droppedColumn);
    move(
      parkSequenceStatement(
        holder.name,
        held.name,
        parked,
        `${label} is not in the source, and the source gives the name to ${newOwner}`,
        allowDataLoss ? "info" : "breaking",
        droppedColumn
      ),
      held.name,
      parked
    );
    result.parkedSequences.add(held.name);
    result.parked.push({ kind: "sequence", tableName: holder.name, columnName: droppedColumn, from: held.name, to: parked });
    if (action === "free") result.freedNames.add(held.name);
    if (!allowDataLoss) {
      result.warnings.push(
        `${label} is not in the source, but safe mode keeps it, so its sequence ` +
          `"${held.name}" is renamed to "${parked}" to free the name.`
      );
    }
  }

  // Sequences of their own in the target that the source ties to a new column.
  // The column's own statements take it over (CREATE SEQUENCE IF NOT EXISTS
  // keeps it, OWNED BY ties it), so it is kept. Dropping it further down would
  // be refused anyway: the column's default reads it.
  const newColumns = [
    ...report.tablesOnlyInA.flatMap((table) => table.columns.map((col) => ({ tableName: table.name, col }))),
    ...report.matchedTables.flatMap((match) =>
      match.columnsOnlyInA.map((col) => ({ tableName: match.left.name, col }))
    ),
  ];
  for (const { tableName, col } of newColumns) {
    if (col.identity || usesSerialShorthand(plan, tableName, col.name)) continue;
    const name = nextvalSequenceName(col.columnDefault);
    if (name === null) continue;
    const wanted = sourceSequences.find((sequence) => sequence.name === name);
    if (!wanted || sequenceOwnerTable(wanted, report.left.schema) !== tableName) continue;
    if (wanted.ownedByColumn !== col.name) continue;
    const held = targetSequences.find((sequence) => sequence.name === name);
    if (!held || held.ownedByTable !== null || restoringNames.has(name)) continue;
    result.adoptedSequences.add(name);
    if (!sameSequenceOptions(held, wanted)) result.statements.push(alterSequenceStatement(wanted));
  }

  // Sequences of their own in the target whose name the source gives to an
  // identity or serial column. That column makes a new sequence, under that
  // name only when it is free (PostgreSQL quietly picks another one when it is
  // not), so the old one moves aside first and is dropped under its new name.
  // The same goes when a kept column already has a sequence of its own that is
  // renamed to this name (ownedSequenceRenamePairs), as long as no column in
  // the target reads this one: moving it would change what that column reads.
  const tied = sequencesTiedToColumns(report);
  const readInTarget = new Set(
    report.right.tables.flatMap((table) => table.columns.map((col) => nextvalSequenceName(col.columnDefault)))
  );
  for (const held of targetSequences) {
    if (held.ownedByTable !== null || tied.has(held.name) || result.adoptedSequences.has(held.name)) continue;
    const wanted = sourceSequences.find((sequence) => sequence.name === held.name);
    if (!wanted || wanted.ownedByColumn === null) continue;
    const ownerName = sequenceOwnerTable(wanted, report.left.schema);
    if (ownerName === null) continue;
    const owner = newTables.get(ownerName) ?? report.matchedTables.find((m) => m.left.name === ownerName)?.left;
    const column = owner?.columns.find((col) => col.name === wanted.ownedByColumn);
    if (!column) continue;
    const makesItsOwn = column.identity || usesSerialShorthand(plan, ownerName, column.name);
    const renamedOnto =
      !makesItsOwn &&
      !readInTarget.has(held.name) &&
      ownedSequenceRenamePairs(report, new Set([...result.freedNames, held.name])).some(
        (pair) => pair.to === held.name
      );
    if (!makesItsOwn && !renamedOnto && !restoringNames.has(held.name)) continue;
    const parked = parkingName(held.name, taken);
    move(parkLooseSequenceStatement(held.name, parked, `"${ownerName}"."${column.name}"`), held.name, parked);
    result.parkedSequences.add(held.name);
    result.freedNames.add(held.name);
    result.parkedDrops.set(held.name, parked);
    result.parked.push({ kind: "looseSequence", from: held.name, to: parked, dropSql: dropSequenceSql(parked) });
  }

  // Sequences of their own that the script drops, whose name something that
  // is not a sequence needs. The drop comes last of all, so they move first.
  for (const diff of report.objectDiffs) {
    if (diff.kind !== "SEQUENCE" || diff.status !== "onlyB") continue;
    if (tied.has(diff.name) || result.adoptedSequences.has(diff.name) || result.parkedDrops.has(diff.name)) continue;
    const wanter = wanterOf(diff.name);
    if (wanter === undefined) continue;
    const parked = parkingName(diff.name, taken);
    move(parkLooseSequenceStatement(diff.name, parked, wanter), diff.name, parked);
    result.parkedDrops.set(diff.name, parked);
    result.parked.push({ kind: "looseSequence", from: diff.name, to: parked, dropSql: dropSequenceSql(parked) });
  }

  result.statements.push(...tableParks);

  // An identity column asks for its source sequence name only when nothing in
  // the target has that name any more. Otherwise PostgreSQL picks its usual one.
  for (const [tableName, columns] of plan.identityNames) {
    for (const [columnName, sequenceName] of columns) {
      if (relations.has(sequenceName)) columns.delete(columnName);
    }
    if (columns.size === 0) plan.identityNames.delete(tableName);
  }
  return result;
}
