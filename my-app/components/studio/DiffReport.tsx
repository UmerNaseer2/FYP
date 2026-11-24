import type { ReactNode } from "react";
import {
  addedColumnSeverity,
  columnMatchPercent,
  comesWithNewObject,
  columnMatchSeverity,
  constraintDiffSeverity,
  describeConstraint,
  describePartitioning,
  describeRowSecurity,
  droppedColumnSeverity,
  objectDiffSeverity,
  renamedTableSeverity,
} from "@/lib/compare/diff";
import type {
  ColumnChange,
  ColumnSnapshot,
  CompareReport,
  ConstraintDiff,
  MatchCandidate,
  ObjectDiff,
  ObjectKind,
  TableMatch,
  TableSnapshot,
} from "@/lib/compare/types";
import { CheckIcon, PencilIcon } from "@/components/ui/icons";
import { ChangeLevelPill } from "@/components/studio/ChangeLevelPill";
import { HelpHint } from "@/components/ui/HelpHint";
import { TableIndex, type TableIndexGroup } from "@/components/studio/TableIndex";
import { countOf } from "@/lib/ui/plural";

// ---------------------------------------------------------------------------
// DiffReport: the reusable diff canvas.
//
// It renders a CompareReport, whether the two sides came from two live
// databases or from a stored snapshot against a live one, as collapsible
// per-table groups whose rows are colour-coded add / change / remove. It
// deliberately keeps ALL the richness the compare engine produces: rename
// candidates with similarity scores, the columns-only-in-A/B split, per-column
// change descriptions with severity, and the full PK / UNIQUE / FK / CHECK /
// EXCLUDE constraint catalog.
//
// No "use client" of its own, but it is NOT a server component: the compare
// page is a client component, so this is compiled into the browser bundle along
// with it. That is fine and is the reason it may only import pure modules,
// lib/compare/diff grades changes and opens no connection. It also means every group
// here collapses through a native <details>, with no state and no effects, so
// nothing about being in the bundle costs anything to hydrate. The one thing
// here with state is the small "?" note (HelpHint), which holds the
// explanations that used to be grey paragraphs; the rest of what the report
// means is in the page's help (lib/help). The list of tables above the cards
// (TableIndex) is the other: it opens, folds and jumps to the cards.
// ---------------------------------------------------------------------------

type DiffKind = "add" | "rem" | "chg";

/**
 * How this view should talk about the drops that making the target match the
 * source would require.
 *
 *   "none":  no migration script is rendered beside the report (/drift). The
 *             copy states what a sync would cost and claims nothing else.
 *   "safe":  a script is rendered and its DROP statements are commented out.
 *   "armed": a script is rendered and its DROP statements will run.
 *
 * These map 1:1 onto generateMigration()'s allowDataLoss option, see
 * lib/sql/generate/, which is the only thing that actually emits SQL.
 */
export type DropMode = "none" | "safe" | "armed";

/**
 * The one place allowDataLoss becomes a DropMode.
 *
 * Exported because the row-data panel below this report has to say the same
 * thing about the same drops. It used to decide on its own and always say
 * "would be destroyed", so with the switch off the page told the reader the
 * rows were gone two inches under a card saying the drop was commented out.
 */
export function dropModeFrom(allowDataLoss: boolean | undefined): DropMode {
  return allowDataLoss === undefined ? "none" : allowDataLoss ? "armed" : "safe";
}

/**
 * What the two sides of the report actually are, in the words of the page
 * around it. The compare engine only knows "left" and "right"; this says what
 * those two mean here, and that decides which way round a changed value reads.
 *
 *   "source-target"  (/compare): left is the schema you want, right is the one
 *                     the migration rewrites. A changed value reads
 *                     right → left: what it is now, then what the script makes
 *                     it. That is the direction the generated SQL comments use.
 *   "expected-live"  (/drift):   left is the tracked baseline, right is the
 *                     live database. A changed value reads left → right: what
 *                     it was, then what somebody changed it to.
 */
export type ReportSides = "source-target" | "expected-live";

/** What each side is called on screen, so one component can serve both pages. */
const SIDE_WORDS: Record<ReportSides, { left: string; right: string }> = {
  "source-target": { left: "the source", right: "the target" },
  "expected-live": { left: "the baseline", right: "the live database" },
};

/**
 * One changed column value, printed in the direction this page reads.
 *
 * Falls back to the engine's own sentence when the change has no single
 * before/after pair, a sequence-settings change lists several at once.
 */
function changeText(change: ColumnChange, sides: ReportSides): string {
  if (
    change.label === undefined ||
    change.leftValue === undefined ||
    change.rightValue === undefined
  ) {
    return change.message;
  }
  const [before, after] =
    sides === "expected-live"
      ? [change.leftValue, change.rightValue]
      : [change.rightValue, change.leftValue];
  return `${change.label}: ${before} → ${after}`;
}

const SIGN: Record<DiffKind, string> = { add: "+", rem: "−", chg: "~" };

/** One colour-coded diff line with an optional left-hand object tag. */
function DiffLine({
  kind,
  tag,
  children,
}: {
  kind: DiffKind;
  tag?: string;
  children: ReactNode;
}) {
  return (
    <div className={`diff-row diff-${kind}`}>
      <span className="sign">{SIGN[kind]}</span>
      <span className="body">
        {tag && <span className="tag">{tag}</span>}
        {children}
      </span>
    </div>
  );
}

/** Group heading inside a table card ("Columns", "Foreign keys", …). */
function ObjHeader({ label, note }: { label: string; note?: string }) {
  return (
    <div className="obj-header">
      <span className="section-title">{label}</span>
      {note && (
        <span className="text-[11px]" style={{ color: "var(--text-3)" }}>
          {note}
        </span>
      )}
    </div>
  );
}

/**
 * A "?" note that sits in a group's header. The header is a <summary>, so a
 * click anywhere in it folds the group; this stops a click on the "?" or on
 * its open note from doing that.
 */
export function SummaryHint({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span onClick={(event) => event.preventDefault()}>
      <HelpHint label={label}>{children}</HelpHint>
    </span>
  );
}

/** The body of a column line: `name type [NOT NULL] [DEFAULT …]`. */
function columnBody(col: ColumnSnapshot) {
  return (
    <>
      <b>{col.name}</b> <span className="muted">{col.typeDisplay}</span>
      {!col.nullable && <> <b>NOT NULL</b></>}
      {col.columnDefault !== null && (
        <> <span className="muted">DEFAULT {col.columnDefault}</span></>
      )}
    </>
  );
}

// This file used to carry a changeKindOf() that re-derived each change's
// severity by string-matching the compare engine's prose. It is gone: a
// ColumnChange now arrives already graded by lib/compare/diff.ts, which is also
// where the migration generator gets its grades from. Rewording a message can
// no longer mis-colour the report, and the four changes that had no matching
// branch at all, default, generated, unique and foreign-key participation,
// are no longer silently graded "info".

const CONSTRAINT_TAG: Record<ConstraintDiff["kind"], string> = {
  "PRIMARY KEY": "pk",
  UNIQUE: "uk",
  "FOREIGN KEY": "fk",
  CHECK: "ck",
  EXCLUDE: "ex",
};

const OBJECT_TAG: Record<ObjectKind, string> = {
  INDEX: "index",
  TRIGGER: "trigger",
  VIEW: "view",
  "MATERIALIZED VIEW": "matview",
  SEQUENCE: "sequence",
  ENUM: "enum",
  DOMAIN: "domain",
  "COMPOSITE TYPE": "type",
  "RANGE TYPE": "range",
  FUNCTION: "function",
  PROCEDURE: "procedure",
  POLICY: "policy",
  "ROW SECURITY": "rls",
  PARTITIONING: "partitioning",
  COLLATION: "collation",
  EXTENSION: "extension",
  PRIVILEGES: "grants",
};

/**
 * Which schema-scoped objects belong under which heading.
 *
 * Enums, domains, composite types and range types are four kinds of the same
 * thing to anyone reading a diff, and splitting them into four one-line
 * sections would bury the change.
 *
 * Indexes and triggers appear here too, but only the ones on a VIEW: a
 * materialized view is indexed like a table, and a view's INSTEAD OF triggers
 * are what let anything write to it. A table's own are rendered inside that
 * table's card and never reach this list.
 */
const SCHEMA_OBJECT_SECTIONS: { label: string; kinds: ObjectKind[] }[] = [
  { label: "Views", kinds: ["VIEW", "MATERIALIZED VIEW"] },
  { label: "Indexes and triggers on views", kinds: ["INDEX", "TRIGGER"] },
  { label: "Sequences", kinds: ["SEQUENCE"] },
  { label: "Types", kinds: ["ENUM", "DOMAIN", "COMPOSITE TYPE", "RANGE TYPE"] },
  { label: "Extensions", kinds: ["EXTENSION"] },
  { label: "Collations", kinds: ["COLLATION"] },
  { label: "Functions", kinds: ["FUNCTION", "PROCEDURE"] },
  { label: "Ownership and grants", kinds: ["PRIVILEGES"] },
];

function objectKindOf(diff: ObjectDiff): DiffKind {
  return diff.status === "onlyA" ? "add" : diff.status === "onlyB" ? "rem" : "chg";
}

/**
 * What the migration would do about this object, in the reader's words.
 *
 * ObjectDiff.summary is a full sentence naming the object again ("Index idx_x
 * exists only in …"), which reads badly on a line that already shows the name
 * in bold. This is the tail of that sentence and nothing more, display text,
 * never a severity: the grade comes from objectDiffSeverity, which is the same
 * function the SQL generator's statements are graded by.
 */
/**
 * Which side of a two-sided value goes first, in the direction this page reads.
 *
 * /compare reads right → left (what the target has now, then what the script
 * makes it); /drift reads left → right (what the baseline says, then what
 * somebody changed it to). Same two values, opposite order, so a reader of
 * either page gets before-then-after rather than a pair to work out.
 */
function sideValues(diff: ObjectDiff, sides: ReportSides): string {
  const words = SIDE_WORDS[sides];
  const left = `${diff.leftDefinition ?? "?"} in ${words.left}`;
  const right = `${diff.rightDefinition ?? "?"} in ${words.right}`;
  return sides === "expected-live" ? `${left}, ${right}` : `${right}, ${left}`;
}

function objectNote(diff: ObjectDiff, sides: ReportSides, dropMode: DropMode): string {
  // /drift is a record of what already happened; /compare is a plan for what
  // will. The compare engine has one answer for both, so the same "only in A"
  // bucket that means "the migration creates this" on /compare means "this is
  // in the tracked baseline and somebody dropped it from the live database"
  // here. Printing "created" on /drift tells the reader the opposite of the
  // truth, which is worse than printing nothing.
  const drift = sides === "expected-live";

  if (diff.kind === "EXTENSION" && diff.status === "changedDefinition") {
    // The version each side is on is the whole content of this line, so print
    // both rather than the word "changed". Whether ALTER EXTENSION can get from
    // one to the other is the compare engine's answer, read off the diff, the
    // same answer the generator gates its statement on. Ahead of the general
    // by-hand line below because that one says "replaced", and an extension
    // that cannot be updated is not replaced by anything.
    const versions = sideValues(diff, sides);
    if (drift) return versions;
    return diff.needsManualWork === true
      ? `${versions} · no update path, has to be moved by hand`
      : `${versions} · updated`;
  }
  if (diff.kind === "PRIVILEGES") {
    // Which way the access moved is the whole point of this line, "definition
    // changed" over a REVOKE tells the reader nothing they came here for. Read
    // off the grade the compare engine already decided (breaking there means
    // the right-hand side loses something) rather than re-comparing the two
    // definitions here, which is how the report and the script come to
    // disagree.
    if (diff.status === "changedDefinition") {
      const rightLoses = objectDiffSeverity(diff) === "breaking";
      if (drift) {
        // A sync can only take access away from the live database when the
        // live database has access the baseline does not, so the same grade
        // states a fact about now instead of a plan for later.
        return rightLoses
          ? "access changed: the live database grants more than the baseline"
          : "access changed: the live database grants less than the baseline";
      }
      return rightLoses
        ? "access changed: the target loses some"
        : "access changed: the target only gains";
    }
    if (diff.status === "onlyA") {
      return drift
        ? "granted in the baseline, gone from the live database"
        : "only in source, granted";
    }
  }
  // Set by the compare engine wherever no statement can carry the change. Read
  // rather than re-decided so this line and the generator's MANUAL note come
  // from one answer: a range type the snapshot cannot describe well enough to
  // create used to be drawn as "only in source, created" while the script
  // could do nothing but describe it.
  if (diff.needsManualWork === true) {
    if (diff.status === "onlyA") {
      return drift
        ? "in the baseline, gone from the live database, no automatic way back"
        : "only in source, has to be created by hand";
    }
    return "definition changed, has to be replaced by hand";
  }
  if (diff.status === "onlyA") {
    return drift
      ? "in the baseline, gone from the live database"
      : "only in source, created";
  }
  if (diff.status === "onlyB") {
    if (drift) return "only in the live database, added since the baseline";
    // /compare. This line used to say "dropped" whatever the switch was set to,
    // which put it in direct contradiction with the banner at the top of the
    // same report: that one says the destructive statements are commented out
    // and the script deletes nothing. One of the two was always lying, and this
    // was the one, with the reader's rows at stake.
    //
    // Not every drop is held back, though, so "held back" everywhere would be
    // the same mistake pointing the other way. Safe mode comments out the
    // statements the generator marked destructive, and for an object that means
    // exactly the ones whose drop throws stored rows away, a materialized view
    // keeps its own copy of the result set. DROP VIEW on a plain view, DROP
    // INDEX, DROP SEQUENCE and the rest still run. `dropDestroysData` is the
    // compare engine's own answer to that question, the same one the banner
    // counts, so the two cannot drift apart.
    if (dropMode === "armed") return "only in target, dropped";
    if (dropMode === "safe") {
      return diff.dropDestroysData ? "only in target, drop held back" : "only in target, dropped";
    }
    // "none": no script has been generated, so there is nothing to promise.
    return "only in target";
  }
  if (diff.kind === "ROW SECURITY" || diff.kind === "PARTITIONING") {
    // Which way the switch moves is the entire content of these lines.
    // "definition changed", over the setting that decides whether the table
    // returns any rows at all, or over the difference between a plain table
    // and a partitioned one, which no ALTER can carry, tells the reader
    // nothing they came here for.
    return sideValues(diff, sides);
  }
  if (drift) {
    // Every remaining line below describes HOW the generated migration would
    // carry the change: dropped and recreated, replaced in place. /drift
    // renders no migration, so naming statements this page will never write
    // is noise at best and a promise at worst.
    return "definition changed";
  }
  if (diff.kind === "VIEW" || diff.kind === "MATERIALIZED VIEW") {
    // Whether a drop is needed is the compare engine's call, not this file's,
    // re-deciding it here is how a report comes to describe a migration the
    // generator did not write. `false` means the WITH (...) settings moved and
    // the SELECT did not, which CREATE OR REPLACE can carry on its own.
    if (diff.replaceNeedsDrop === false) return "options changed, replaced in place";
    // Otherwise CREATE OR REPLACE VIEW refuses the change (or the object is a
    // materialized view), so the generator drops it with CASCADE and rebuilds.
    //
    // Except in safe mode, where a rebuild that starts with a destructive drop
    // is held back at BOTH ends: the drop is commented out, and so is the
    // CREATE behind it, because CREATE MATERIALIZED VIEW IF NOT EXISTS would
    // find the old one still sitting there and quietly do nothing. So the
    // object is neither dropped nor rebuilt, and saying it was is the same
    // contradiction the "only in target" line above carried.
    if (dropMode === "safe" && diff.dropDestroysData) {
      return "definition changed, rebuild held back";
    }
    return "definition changed, dropped and rebuilt";
  }
  // An index cannot be altered in place either, but nothing depends on one, so
  // the drop takes nothing with it.
  if (diff.kind === "INDEX") return "definition changed, dropped and recreated";
  // CREATE TRIGGER has no OR REPLACE, so the generator drops and writes it
  // again. Said here rather than falling through to "replaced", which reads as
  // if one statement carried it.
  if (diff.kind === "TRIGGER") return "definition changed, dropped and recreated";
  // ALTER POLICY can move the roles and the expressions but not the command the
  // policy applies to, so the generator drops it and writes it again.
  if (diff.kind === "POLICY") return "rule changed, dropped and recreated";
  // ALTER SEQUENCE, ALTER DOMAIN and ALTER TYPE ... ADD VALUE change these
  // where they stand. They fell through to "replaced", which reads as if the
  // object were swapped for a new one: for a type that columns use, that is a
  // drop the script never runs.
  if (diff.kind === "SEQUENCE" || diff.kind === "ENUM" || diff.kind === "DOMAIN") {
    return "definition changed, altered in place";
  }
  // CREATE OR REPLACE carries a routine, unless its return type or an argument
  // name moved: PostgreSQL refuses that replace, so the generator drops the
  // old one first. The compare engine decides which, as for a view.
  if ((diff.kind === "FUNCTION" || diff.kind === "PROCEDURE") && diff.replaceNeedsDrop === true) {
    return "definition changed, dropped and recreated";
  }
  return "definition changed, replaced";
}

/**
 * One group of object diff lines under a heading.
 *
 * The grade comes off the diff itself. This component used to hand
 * objectDiffSeverity a Set of the target's unique index names that each caller
 * assembled by hand, which is how a created unique index, present only in the
 * source, so never in that Set, came to be drawn as a harmless addition.
 */
function ObjectLines({
  label,
  diffs,
  sides,
  dropMode,
}: {
  label: string;
  diffs: ObjectDiff[];
  sides: ReportSides;
  /** What the script does with a drop, see objectNote, which reads it. */
  dropMode: DropMode;
}) {
  if (diffs.length === 0) return null;
  return (
    <div className="obj-group">
      <ObjHeader label={label} />
      {diffs.map((diff, i) => {
        const severity = objectDiffSeverity(diff);
        return (
          <DiffLine
            key={`${diff.kind}-${diff.name}-${i}`}
            kind={objectKindOf(diff)}
            tag={OBJECT_TAG[diff.kind]}
          >
            <b>{diff.name}</b>{" "}
            {/* Only an index or a trigger on a view carries this at schema
                scope, and without it the line names an index and never says
                which of three materialized views it is on. */}
            {diff.table !== undefined && (
              <span className="muted">on {diff.table} </span>
            )}
            <span className={severity === "breaking" ? "chg-break" : "muted"}>
              · {objectNote(diff, sides, dropMode)}
              {severity === "breaking" ? " · breaking" : ""}
            </span>
          </DiffLine>
        );
      })}
    </div>
  );
}

function pickKinds(diffs: ObjectDiff[], kinds: ObjectKind[]): ObjectDiff[] {
  return diffs.filter((diff) => kinds.includes(diff.kind));
}

// ---------------------------------------------------------------------------
// Per-table change accounting
// ---------------------------------------------------------------------------

type Tally = { adds: number; chgs: number; rems: number };

/** What a headline count is made of, by kind of thing. */
type NounKey =
  | "table"
  | "column"
  | "constraint"
  | "index"
  | "trigger"
  | "policy"
  | "rls"
  | "partitioning"
  | "view"
  | "sequence"
  | "type"
  | "function"
  | "extension"
  | "collation"
  | "grant";

/** Singular and plural, in the order a breakdown lists them. */
const NOUNS: [NounKey, string, string][] = [
  ["table", "table", "tables"],
  ["column", "column", "columns"],
  ["constraint", "constraint", "constraints"],
  ["index", "index", "indexes"],
  ["trigger", "trigger", "triggers"],
  ["policy", "policy", "policies"],
  ["rls", "row security switch", "row security switches"],
  ["partitioning", "partitioning", "partitionings"],
  ["view", "view", "views"],
  ["sequence", "sequence", "sequences"],
  ["type", "type", "types"],
  ["function", "function", "functions"],
  ["extension", "extension", "extensions"],
  ["collation", "collation", "collations"],
  ["grant", "grant", "grants"],
];

const KIND_NOUN: Record<ObjectKind, NounKey> = {
  INDEX: "index",
  TRIGGER: "trigger",
  VIEW: "view",
  "MATERIALIZED VIEW": "view",
  SEQUENCE: "sequence",
  ENUM: "type",
  DOMAIN: "type",
  "COMPOSITE TYPE": "type",
  "RANGE TYPE": "type",
  FUNCTION: "function",
  PROCEDURE: "function",
  POLICY: "policy",
  "ROW SECURITY": "rls",
  PARTITIONING: "partitioning",
  COLLATION: "collation",
  EXTENSION: "extension",
  PRIVILEGES: "grant",
};

type Counts = Partial<Record<NounKey, number>>;
type Breakdown = { adds: Counts; chgs: Counts; rems: Counts };

function bump(counts: Counts, key: NounKey, by = 1): void {
  if (by > 0) counts[key] = (counts[key] ?? 0) + by;
}

function sumCounts(counts: Counts): number {
  let total = 0;
  for (const value of Object.values(counts)) total += value ?? 0;
  return total;
}

function addObjectDiff(breakdown: Breakdown, diff: ObjectDiff): void {
  const key = KIND_NOUN[diff.kind];
  if (diff.status === "onlyA") bump(breakdown.adds, key);
  else if (diff.status === "onlyB") bump(breakdown.rems, key);
  else bump(breakdown.chgs, key);
}

function matchBreakdown(match: TableMatch): Breakdown {
  // One test, not two. A column can be renamed AND have its type or nullability
  // changed; it is still one column and one card row, and counting it in a
  // "changed" list and a "renamed" list made the chips read ~2 for it. This is
  // the same test lib/compare/summary.ts uses for the Columns row of the matrix, so
  // the chips and the matrix now agree by construction.
  const changedCols = match.columnMatches.filter(
    (c) => c.changes.length > 0 || !c.exact,
  ).length;
  const breakdown: Breakdown = { adds: {}, chgs: {}, rems: {} };
  bump(breakdown.adds, "column", match.columnsOnlyInA.length);
  bump(breakdown.rems, "column", match.columnsOnlyInB.length);
  // An accepted table rename is an ALTER TABLE ... RENAME TO in the script
  // and a "renamed" row in the export, so it counts here too. Without it a
  // table whose only change was its name read "~0" beside its renamed pill.
  bump(breakdown.chgs, "table", match.exact ? 0 : 1);
  bump(breakdown.chgs, "column", changedCols);
  for (const diff of match.constraintDiffs) {
    if (diff.status === "onlyA") bump(breakdown.adds, "constraint");
    else if (diff.status === "onlyB") bump(breakdown.rems, "constraint");
    else bump(breakdown.chgs, "constraint");
  }
  // Indexes and triggers count too. They used to be left out, which made a
  // table whose only change was a dropped index show "+0 ~0 −0" above a card
  // that then listed the dropped index underneath.
  for (const diff of match.objectDiffs) addObjectDiff(breakdown, diff);
  return breakdown;
}

function matchTally(match: TableMatch): Tally {
  const breakdown = matchBreakdown(match);
  return {
    adds: sumCounts(breakdown.adds),
    chgs: sumCounts(breakdown.chgs),
    rems: sumCounts(breakdown.rems),
  };
}

/**
 * The owner and grants entries that come with each new table: the table's own
 * and those of the sequences behind its id columns. Keyed by table name, for
 * NewTableCard to list them on the table they belong to.
 */
function grantsOfNewTables(report: CompareReport): Map<string, ObjectDiff[]> {
  const byTable = new Map<string, ObjectDiff[]>();
  const sequences = report.left.sequences ?? [];
  for (const table of report.tablesOnlyInA) {
    const names = new Set([
      `table ${table.name}`,
      ...sequences
        .filter((seq) => seq.ownedByTable === table.name)
        .map((seq) => `sequence ${seq.name}`),
    ]);
    const grants = report.objectDiffs.filter(
      (diff) => comesWithNewObject(diff) && names.has(diff.name),
    );
    if (grants.length > 0) byTable.set(table.name, grants);
  }
  return byTable;
}

/**
 * Worst-case severity for a matched table, used for its header pill.
 *
 * Every clause below defers to a grader in lib/compare/diff.ts. None of them decides
 * anything here, because the pill and the script have to agree about the same
 * table and there is only one way to guarantee that.
 */
function matchLevel(match: TableMatch): "breaking" | "additive" {
  const breakingColumn = match.columnMatches.some(
    (c) => columnMatchSeverity(c) === "breaking",
  );
  const breakingNewCol = match.columnsOnlyInA.some(
    (c) => addedColumnSeverity(c) === "breaking",
  );
  // A dropped column was missing from this list entirely, so a table whose only
  // change was DROP COLUMN wore an "additive" pill above a statement the
  // generator marks both breaking and destructive.
  const droppedColumnGrade =
    match.columnsOnlyInB.length > 0 ? droppedColumnSeverity() : "safe";
  // Same rule the generator grades its ADD/DROP CONSTRAINT statements with, so
  // the pill cannot say "additive" over a statement the script marks breaking.
  const breakingConstraint = match.constraintDiffs.some(
    (d) => constraintDiffSeverity(d) === "breaking",
  );
  // Dropping a unique index or a trigger is breaking in the script, so the pill
  // has to say so too.
  const breakingObject = match.objectDiffs.some(
    (d) => objectDiffSeverity(d) === "breaking",
  );
  // The script's RENAME TO is breaking, so a table whose only change was its
  // name wore "additive" above a statement graded breaking.
  const renameGrade = match.exact ? "safe" : renamedTableSeverity();
  return renameGrade === "breaking" ||
    breakingColumn ||
    breakingNewCol ||
    droppedColumnGrade === "breaking" ||
    breakingConstraint ||
    breakingObject
    ? "breaking"
    : "additive";
}

/**
 * Compact `+a ~c −r` chips for a group/table header.
 *
 * The symbols carry the whole meaning on screen, so read aloud they were "plus
 * 3, tilde 1, minus 0", and the prose legend above the report is a separate
 * paragraph no screen reader ties to them. Each chip names itself instead, in
 * the direction this page reads (see ReportSides).
 */
function DeltaChips({ adds, chgs, rems, sides }: Tally & { sides: ReportSides }) {
  const drift = sides === "expected-live";
  // On /drift the signs count the work of going back to the baseline, so a
  // column the live database gained showed as "− 1" beside "+ 0" and "~ 0",
  // which read backwards. There the chips say it in words, and only the
  // counts that are not zero.
  if (drift && adds + chgs + rems > 0) {
    return (
      <span className="flex items-center gap-1.5">
        {rems > 0 && <span className="delta delta-rem">{`− ${rems} only in live`}</span>}
        {adds > 0 && <span className="delta delta-add">{`+ ${adds} missing from live`}</span>}
        {chgs > 0 && <span className="delta delta-chg">{`~ ${chgs} altered`}</span>}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5">
      <span
        className="delta delta-add"
        style={adds ? undefined : { opacity: 0.4 }}
        aria-label={drift ? `${adds} missing from live` : `${adds} created`}
      >
        + {adds}
      </span>
      <span
        className="delta delta-chg"
        style={chgs ? undefined : { opacity: 0.4 }}
        aria-label={`${chgs} altered`}
      >
        ~ {chgs}
      </span>
      <span
        className="delta delta-rem"
        style={rems ? undefined : { opacity: 0.4 }}
        aria-label={drift ? `${rems} extra in live` : `${rems} dropped`}
      >
        − {rems}
      </span>
    </span>
  );
}

// The pill every screen draws for a change level (ChangeLevelPill).
function LevelPill({ level }: { level: "breaking" | "additive" }) {
  return <ChangeLevelPill level={level} />;
}

function ChevronDown() {
  return (
    <svg
      className="chev"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Table cards
// ---------------------------------------------------------------------------

/**
 * A table that exists only on the left-hand side of the report.
 *
 * On /compare that is a table the migration CREATEs in the target, so the card
 * is headed "new". On /drift the left-hand side is the tracked baseline, so
 * the same bucket is a table that HAS BEEN DROPPED from the live database,
 * and this card used to head it with a green "new" pill and a list of columns
 * marked "added", which is the exact opposite of what happened.
 *
 * Either way it lists everything that belongs to the table, not just its
 * columns: the card used to show columns, the primary key and foreign keys and
 * stop there, so a new table arriving with four indexes, a trigger and a couple
 * of CHECK constraints reported "+5" and showed five column lines while the
 * script below it ran a dozen statements.
 */
function NewTableCard({
  table,
  grants,
  sides,
  open = true,
}: {
  /** Whether the card starts open. See foldCards on DiffReport. */
  open?: boolean;
  table: TableSnapshot;
  /** Owner and grants entries for this table and its id sequences, see grantsOfNewTables. */
  grants: ObjectDiff[];
  sides: ReportSides;
}) {
  const drift = sides === "expected-live";
  // undefined means the snapshot has no record of the category, which is not
  // the same as the table having none, see ComparedObjectCategories.
  const indexes = table.indexes ?? [];
  const triggers = table.triggers ?? [];
  // Same rule, and it matters most here: a table created with row security on
  // and three policies is a table the migration locks down, and the card that
  // used to stop at triggers said nothing about it at all. A snapshot with no
  // record of RLS still says nothing, which is the honest answer for it.
  const rls = table.rowSecurity;
  const policies = rls?.policies ?? [];
  const rlsIsOn = Boolean(rls && (rls.enabled || policies.length > 0));
  const partitioning = table.partitioning;
  const partitioned =
    partitioning !== undefined && describePartitioning(partitioning) !== "standalone";
  const otherConstraints = [
    ...table.uniqueConstraints.map((c) => ({ tag: "uk", constraint: c })),
    ...table.checkConstraints.map((c) => ({ tag: "ck", constraint: c })),
    ...table.excludeConstraints.map((c) => ({ tag: "ex", constraint: c })),
  ];
  // Partitioning is deliberately NOT in this count: it is a clause of the same
  // CREATE TABLE the columns are in, not another thing created. The switch and
  // the policies ARE separate statements, so they are.
  const adds =
    table.columns.length +
    (table.primaryKey ? 1 : 0) +
    table.foreignKeys.length +
    otherConstraints.length +
    indexes.length +
    triggers.length +
    (rlsIsOn ? 1 : 0) +
    policies.length;

  return (
    <details className="table-group" open={open} data-table-card={`add:${table.name}`}>
      <summary className="tg-header">
        <ChevronDown />
        <span className="name">{table.name}</span>
        <span className={`pill ${drift ? "pill-break" : "pill-sync"}`}>
          <span className="dot" />
          {drift ? "missing" : "new"}
        </span>
        <div className="ml-auto">
          <DeltaChips adds={adds} chgs={0} rems={0} sides={sides} />
        </div>
      </summary>

      <div className="obj-group">
        <ObjHeader
          label="Columns"
          note={
            drift
              ? `${table.columns.length} gone with the table`
              : `${table.columns.length} added`
          }
        />
        {table.columns.map((col) => (
          <DiffLine key={col.name} kind="add" tag="column">
            {columnBody(col)}
          </DiffLine>
        ))}
      </div>

      {table.primaryKey && (
        <div className="obj-group">
          <ObjHeader label="Primary key" />
          <DiffLine kind="add" tag="pk">
            <b>{table.primaryKey.name}</b>{" "}
            <span className="muted">{table.primaryKey.definition}</span>
          </DiffLine>
        </div>
      )}

      {table.foreignKeys.length > 0 && (
        <div className="obj-group">
          <ObjHeader label="Foreign keys" />
          {table.foreignKeys.map((fk) => (
            <DiffLine key={fk.name} kind="add" tag="fk">
              <b>{fk.name}</b>{" "}
              <span className="muted">{describeConstraint(fk)}</span>
            </DiffLine>
          ))}
        </div>
      )}

      {otherConstraints.length > 0 && (
        <div className="obj-group">
          <ObjHeader label="Other constraints" />
          {otherConstraints.map(({ tag, constraint }) => (
            <DiffLine key={`${tag}-${constraint.name}`} kind="add" tag={tag}>
              <b>{constraint.name}</b>{" "}
              <span className="muted">{constraint.definition}</span>
            </DiffLine>
          ))}
        </div>
      )}

      {indexes.length > 0 && (
        <div className="obj-group">
          <ObjHeader label="Indexes" />
          {indexes.map((index) => (
            <DiffLine key={index.name} kind="add" tag="index">
              <b>{index.name}</b>{" "}
              <span className="muted">
                {index.isUnique ? "unique · " : ""}
                {index.definition}
              </span>
            </DiffLine>
          ))}
        </div>
      )}

      {triggers.length > 0 && (
        <div className="obj-group">
          <ObjHeader label="Triggers" />
          {triggers.map((trigger) => (
            <DiffLine key={trigger.name} kind="add" tag="trigger">
              <b>{trigger.name}</b>{" "}
              <span className="muted">
                calls {trigger.functionName}
                {trigger.enabled ? "" : ` · disabled in ${SIDE_WORDS[sides].left}`}
              </span>
            </DiffLine>
          ))}
        </div>
      )}

      {/* Row security. Only when it is actually on: every table has a switch,
          so drawing "DISABLED" on all of them would bury the ones that matter.
          A new table is created with the switch OFF whatever the source says,
          so the script writes it out, and until this group existed, the one
          statement that decides who can read the new table appeared in the SQL
          and nowhere in the report. */}
      {rls && rlsIsOn && (
        <div className="obj-group">
          <ObjHeader
            label="Row security"
            note={
              policies.length === 0
                ? "on, with no policies, so nobody but the owner can read it"
                : undefined
            }
          />
          <DiffLine kind="add" tag="rls">
            <b>{describeRowSecurity(rls)}</b>{" "}
            <span className="muted">
              {rls.forced
                ? "policies apply to the table owner too"
                : "the table owner bypasses the policies"}
            </span>
          </DiffLine>
          {policies.map((policy) => (
            <DiffLine key={policy.name} kind="add" tag="policy">
              <b>{policy.name}</b>{" "}
              <span className="muted">{policy.definition}</span>
            </DiffLine>
          ))}
        </div>
      )}

      {/* Partitioning, when there is any. It is part of the CREATE TABLE rather
          than a statement of its own, which is why it is last and why it does
          not move the count above, but "this new table is a partition of
          orders" is the single most important line on the card when it is
          true. */}
      {partitioning && partitioned && (
        <div className="obj-group">
          <ObjHeader
            label="Partitioning"
            note={drift ? "part of the table" : "part of the CREATE TABLE"}
          />
          <DiffLine kind="add" tag="partitioning">
            <span className="muted">{describePartitioning(partitioning)}</span>
          </DiffLine>
        </div>
      )}

      {/* Owner and grants, for the table and the sequences behind its id
          columns. They are statements in the script but not changes of their
          own (comesWithNewObject), so they sit with the table and stay out of
          every count, where they used to add one each to the headline. */}
      {grants.length > 0 && (
        <div className="obj-group">
          <ObjHeader
            label="Owner and grants"
            note={drift ? "gone with the table" : "set with the table, not counted on their own"}
          />
          {grants.map((diff) => (
            <DiffLine key={diff.name} kind="add" tag={OBJECT_TAG[diff.kind]}>
              <b>{diff.name}</b>{" "}
              <span className="muted">· {diff.leftDefinition ?? "owner set"}</span>
            </DiffLine>
          ))}
        </div>
      )}
    </details>
  );
}

/**
 * A table that exists only on the right-hand side of the report.
 *
 * On /compare that is a table only in the target, and the migration ALWAYS
 * generates a `DROP TABLE … CASCADE` for it; the drop mode only decides
 * whether that statement is armed, commented out, or not rendered here at all.
 *
 * On /drift the right-hand side is the live database, so it is a table
 * somebody created outside the tracked schema. This page generates no SQL at
 * all, so the card used to tell a reader with no such button that "making the
 * target match the source needs DROP TABLE … CASCADE".
 */
function ExtraTableCard({
  table,
  dropMode,
  sides,
  open = true,
}: {
  /** Whether the card starts open. See foldCards on DiffReport. */
  open?: boolean;
  table: TableSnapshot;
  dropMode: DropMode;
  sides: ReportSides;
}) {
  const drift = sides === "expected-live";
  return (
    // Open by default, like every other card in this file: this is the only one
    // whose sync deletes rows, so hiding its explanation behind a click inverts
    // the page's risk ordering. Folded only with the rest on /compare, where the
    // red banner above the cards already counts what the script would delete.
    <details className="table-group" open={open} data-table-card={`rem:${table.name}`}>
      <summary className="tg-header">
        <ChevronDown />
        <span className="name">{table.name}</span>
        <span
          className={`pill ${
            drift ? "pill-drift" : dropMode === "armed" ? "pill-break" : "pill-neutral"
          }`}
        >
          <span className="dot" />
          {drift
            ? "not in the baseline"
            : dropMode === "armed"
              ? "will be dropped"
              : dropMode === "safe"
                ? "drop held back"
                : "only in target"}
        </span>
        <div className="ml-auto">
          <DeltaChips adds={0} chgs={0} rems={table.columns.length} sides={sides} />
        </div>
      </summary>

      <div className="obj-group">
        <ObjHeader
          label="Columns"
          note={
            drift
              ? "none of them tracked"
              : dropMode === "armed"
                ? "dropped with the table"
                : dropMode === "safe"
                  ? "drop is commented out"
                  : "only in the target"
          }
        />
        {table.columns.map((col) => (
          <DiffLine key={col.name} kind="rem" tag="column">
            {columnBody(col)}
          </DiffLine>
        ))}
        {drift ? (
          <p className="help mt-1">
            This table is in the live database and not in the tracked baseline,
            so somebody created it outside this app.
            <HelpHint label="What to do about this table">
              Nothing on this page changes it. <b>Re-baseline to live</b> accepts
              it as part of the expected structure from now on.{" "}
              <b>Acknowledge</b> records that you have seen it and leaves the
              baseline alone.
            </HelpHint>
          </p>
        ) : (
          <p className="help mt-1">
            This table is only in the target schema, so making the target match
            the source needs{" "}
            <span className="mono">DROP TABLE {table.name} CASCADE</span>, which
            deletes the table and every row in it.{" "}
            {dropMode === "armed" ? (
              <>
                Data loss is armed, so that statement is live in the script
                below. Untick <b>Allow data loss</b> and press <b>Compare</b>{" "}
                again to hold it back.
              </>
            ) : dropMode === "safe" ? (
              <>
                That statement is commented out in the script below, so running
                the script leaves this table alone. Tick <b>Allow data loss</b>{" "}
                and press <b>Compare</b> again to arm it.
              </>
            ) : (
              <>
                Nothing is dropped by viewing this report. Open the comparison
                in Compare to generate the SQL.
              </>
            )}
          </p>
        )}
      </div>
    </details>
  );
}

/** A table present in both whose structure differs. */
function ChangedTableCard({
  match,
  dropMode,
  sides,
  open = true,
}: {
  /** Whether the card starts open. See foldCards on DiffReport. */
  open?: boolean;
  match: TableMatch;
  dropMode: DropMode;
  sides: ReportSides;
}) {
  const tally = matchTally(match);
  const level = matchLevel(match);
  // Disjoint on purpose. A column that was renamed AND retyped used to appear
  // in both lists, two rows for one column, while matchTally (see its comment)
  // counts it once, so the chip above said ~1 over two rows. The rename row
  // below carries its changes instead.
  const changedColumns = match.columnMatches.filter(
    (c) => c.exact && c.changes.length > 0,
  );
  const renamedColumns = match.columnMatches.filter((c) => !c.exact);
  const constraintDiffs = match.constraintDiffs;
  const drift = sides === "expected-live";
  // A name reads old → new in the direction this page reads (see ReportSides).
  const [oldName, newName] = drift
    ? [match.left.name, match.right.name]
    : [match.right.name, match.left.name];

  return (
    <details className="table-group" open={open} data-table-card={`chg:${match.left.name}`}>
      <summary className="tg-header">
        <ChevronDown />
        <span className="name">
          {match.exact ? (
            match.left.name
          ) : (
            // The old name is muted, never struck: a strike read as a drop
            // ("is it trying to drop or rename my table?") while the script
            // renames the table and keeps every row.
            <>
              <span className="rename-old">{oldName}</span>
              <span className="rename-arrow">→</span>
              {newName}
            </>
          )}
        </span>
        {!match.exact && (
          <span
            className="pill pill-drift rename-pill"
            title={
              drift
                ? "The live database has this table under a new name"
                : "This table is renamed, not dropped, so its rows stay"
            }
          >
            <PencilIcon size={11} strokeWidth={2.4} aria-hidden="true" />
            {drift ? "Renamed · same table" : "Renamed · rows kept"}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          <DeltaChips {...tally} sides={sides} />
          <LevelPill level={level} />
        </div>
      </summary>

      {!match.exact && (
        <TableRenameNote
          oldName={oldName}
          newName={newName}
          score={match.score}
          sides={sides}
          dropMode={dropMode}
        />
      )}

      {/* Columns */}
      {(match.columnsOnlyInA.length > 0 ||
        changedColumns.length > 0 ||
        match.columnsOnlyInB.length > 0) && (
        <div className="obj-group">
          <ObjHeader label="Columns" />
          {match.columnsOnlyInA.map((col) => (
            <DiffLine key={`a-${col.name}`} kind="add" tag="column">
              {columnBody(col)}
            </DiffLine>
          ))}
          {changedColumns.map((cm) => (
            <DiffLine key={`c-${cm.left.name}`} kind="chg" tag="type">
              <b>{cm.left.name}</b>{" "}
              {/* Each change carries its own grade, so a breaking one stands
                  out even when it sits in a list of harmless ones. */}
              {cm.changes.map((ch, i) => (
                <span key={ch.kind}>
                  {i > 0 && <span className="muted">; </span>}
                  <span className={ch.severity === "breaking" ? "chg-break" : "muted"}>
                    {changeText(ch, sides)}
                  </span>
                </span>
              ))}
            </DiffLine>
          ))}
          {match.columnsOnlyInB.map((col) => (
            <DiffLine key={`b-${col.name}`} kind="rem" tag="column">
              {columnBody(col)}{" "}
              <span className="muted">
                {sides === "expected-live"
                  ? "· added to the live database, not in the baseline"
                  : dropMode === "armed"
                    ? `· only in ${SIDE_WORDS[sides].right} · dropped with its data`
                    : dropMode === "safe"
                      ? `· only in ${SIDE_WORDS[sides].right} · drop is commented out`
                      : `· only in ${SIDE_WORDS[sides].right} · a sync would drop it`}
              </span>
            </DiffLine>
          ))}
        </div>
      )}

      {/* Possible renamed columns */}
      {match.possibleColumnMatches.length > 0 && (
        <div className="obj-group">
          <ObjHeader label="Possible renamed columns" />
          {match.possibleColumnMatches.map((cand) => (
            <RenameChip
              key={`${cand.leftName}-${cand.rightName}`}
              candidate={cand}
              sides={sides}
              dropMode={dropMode}
            />
          ))}
        </div>
      )}

      {/* Confirmed column renames (already accepted by the matcher) */}
      {renamedColumns.length > 0 && (
        <div className="obj-group">
          <ObjHeader
            label="Renamed columns"
            note={
              drift
                ? "The live database has these under new names."
                : dropMode === "none"
                  ? "A sync renames these, so their values stay."
                  : "The script renames these, so their values stay."
            }
          />
          {renamedColumns.map((cm) => (
            <DiffLine key={`r-${cm.right.name}`} kind="chg" tag="rename">
              {/* Muted, not struck, for the same reason as the table name. */}
              <span className="rename-old">{drift ? cm.left.name : cm.right.name}</span>
              {" → "}
              <b>{drift ? cm.right.name : cm.left.name}</b>{" "}
              <span className="muted">· {columnMatchPercent(cm.score)}% alike</span>
              {cm.changes.length > 0 && (
                <span className="muted">
                  {" "}
                  · {cm.changes.map((ch) => changeText(ch, sides)).join("; ")}
                </span>
              )}
            </DiffLine>
          ))}
        </div>
      )}

      {/* Constraints */}
      {constraintDiffs.length > 0 && (
        <div className="obj-group">
          <ObjHeader label="Constraints" />
          {constraintDiffs.map((diff, i) => {
            const kind: DiffKind =
              diff.status === "onlyA" ? "add" : diff.status === "onlyB" ? "rem" : "chg";
            return (
              <DiffLine key={`${diff.kind}-${i}`} kind={kind} tag={CONSTRAINT_TAG[diff.kind]}>
                <span className="muted">{diff.summary}</span>
              </DiffLine>
            );
          })}
        </div>
      )}

      {/* Indexes and triggers. The engine has always computed these and the
          generator has always emitted SQL for them; this card just never drew
          them, so a table whose only change was a dropped index opened to
          nothing at all. */}
      <ObjectLines
        label="Indexes"
        diffs={pickKinds(match.objectDiffs, ["INDEX"])}
        sides={sides}
        dropMode={dropMode}
      />
      <ObjectLines
        label="Triggers"
        diffs={pickKinds(match.objectDiffs, ["TRIGGER"])}
        sides={sides}
        dropMode={dropMode}
      />
      {/* One heading for the switch and its policies, because reading either
          on its own gives the wrong answer: three policies with the switch off
          enforce nothing, and the switch on with no policy denies everyone. */}
      <ObjectLines
        label="Row security"
        diffs={pickKinds(match.objectDiffs, ["ROW SECURITY", "POLICY"])}
        sides={sides}
        dropMode={dropMode}
      />
      {/* Partitioning. A partitioned table and a plain one with the same
          columns used to compare as "identical structure", which was a false
          statement rather than a missing one. */}
      <ObjectLines
        label="Partitioning"
        diffs={pickKinds(match.objectDiffs, ["PARTITIONING"])}
        sides={sides}
        dropMode={dropMode}
      />
    </details>
  );
}

/**
 * Everything that is not a table: views, sequences, types and functions.
 *
 * One card rather than one per object, because these are usually few and a
 * schema with three changed functions should not push the tables off the
 * screen. Only categories with something in them get a heading.
 */
function SchemaObjectsCard({
  diffs,
  sides,
  dropMode,
  open = true,
}: {
  /** Whether the card starts open. See foldCards on DiffReport. */
  open?: boolean;
  diffs: ObjectDiff[];
  sides: ReportSides;
  dropMode: DropMode;
}) {
  const sections = SCHEMA_OBJECT_SECTIONS.map((section) => ({
    label: section.label,
    diffs: pickKinds(diffs, section.kinds),
  })).filter((section) => section.diffs.length > 0);

  if (sections.length === 0) return null;

  const tally: Tally = {
    // Grants of a new view or function are listed but counted with the object.
    adds: diffs.filter((d) => d.status === "onlyA" && !comesWithNewObject(d)).length,
    chgs: diffs.filter((d) => d.status === "changedDefinition").length,
    rems: diffs.filter((d) => d.status === "onlyB").length,
  };
  const breaking = diffs.some((d) => objectDiffSeverity(d) === "breaking");

  return (
    <details className="table-group" open={open}>
      <summary className="tg-header">
        <ChevronDown />
        <span className="name">Schema objects</span>
        <SummaryHint label="Schema objects">
          {sides === "expected-live" ? (
            <>
              These belong to the schema, not to one table. <b>Breaking</b> is
              measured against putting the baseline back: the way back drops a
              view that is only live, and one already gone has already broken
              whatever called it.
            </>
          ) : (
            <>
              These belong to the schema, not to one table. A dropped view or
              function is graded <b>breaking</b>: anything still calling it stops
              working. A rebuilt view is dropped with{" "}
              <span className="mono">CASCADE</span> first, then the script writes
              its indexes and triggers back.
            </>
          )}
        </SummaryHint>
        <LevelPill level={breaking ? "breaking" : "additive"} />
        <div className="ml-auto">
          <DeltaChips {...tally} sides={sides} />
        </div>
      </summary>

      {sections.map((section) => (
        <ObjectLines
          key={section.label}
          label={section.label}
          diffs={section.diffs}
          sides={sides}
          dropMode={dropMode}
        />
      ))}
    </details>
  );
}

/** How many dropped things the banner names before it says "and N more". */
const DROPPED_NAMES_SHOWN = 5;

/** "a", "a and b", "a, b and c". */
function joinWithAnd(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The first `cap` names, then "and N more" for the rest. */
function listWithCap(names: string[], cap: number): string {
  if (names.length <= cap) return joinWithAnd(names);
  return `${names.slice(0, cap).join(", ")} and ${names.length - cap} more`;
}

/**
 * What an accepted table rename does, at the top of its card.
 *
 * The header used to say only "renamed · 87%", so a reader could not tell a
 * rename from a drop, or what the 87% measured. This says what runs, what
 * happens to the rows and why the two were paired. On /drift nothing runs, so
 * it says what the live database has instead.
 */
function TableRenameNote({
  oldName,
  newName,
  score,
  sides,
  dropMode,
}: {
  oldName: string;
  newName: string;
  score: number;
  sides: ReportSides;
  dropMode: DropMode;
}) {
  const why = (
    <>
      the names nearly match and the two tables are {score}% alike in name,
      columns and keys
    </>
  );
  return (
    <div className="rename-note" role="note">
      <span className="rename-note__icon" aria-hidden="true">
        <PencilIcon size={14} strokeWidth={2.4} />
      </span>
      <div className="min-w-0">
        <div className="rename-note__title">Same table, new name</div>
        <p className="rename-note__text">
          {sides === "expected-live" ? (
            <>
              The live database has <code>{oldName}</code> as <code>{newName}</code>.
              It reads as one table renamed, not a new table and a dropped one:{" "}
              {why}.
            </>
          ) : (
            <>
              {dropMode === "none" ? "A sync renames" : "The script renames"}{" "}
              <code>{oldName}</code> to <code>{newName}</code> with{" "}
              <code>ALTER TABLE … RENAME TO</code>, so its rows stay and nothing is
              dropped. They were paired because {why}. Code that still uses{" "}
              <code>{oldName}</code> needs the new name.
            </>
          )}
        </p>
      </div>
    </div>
  );
}

/** Dashed "possible rename" suggestion with similarity score. */
function RenameChip({
  candidate,
  sides,
  dropMode,
}: {
  candidate: MatchCandidate;
  sides: ReportSides;
  dropMode: DropMode;
}) {
  // The struck-through name is the one that already exists on the side being
  // read as "before", the same way round as the confirmed-rename line in
  // ChangedTableCard (which mutes it instead, since that rename keeps it). This chip used to print source → target while that line
  // printed target → source, so the same card offered two renames pointing
  // opposite ways.
  const [before, after] =
    sides === "expected-live"
      ? [candidate.leftName, candidate.rightName]
      : [candidate.rightName, candidate.leftName];
  // A table score is already out of 100; a column one is out of 60.
  const percent =
    candidate.kind === "column" ? columnMatchPercent(candidate.score) : candidate.score;
  // What to do about it. The chip used to stop at "verify", which left the
  // reader to work out that the script treats the pair as an add and a drop,
  // and that the ready RENAME is in a note inside the script. Said only where
  // there is a script: a drift report and a saved report have none.
  const kept = candidate.kind === "column" ? "values" : "rows";
  const guidance =
    sides === "expected-live" || dropMode === "none"
      ? null
      : `The script adds ${after} as a new, empty ${candidate.kind} and ${
          dropMode === "armed"
            ? `drops ${before}, so the ${kept} are lost`
            : `holds back the drop of ${before}, so the ${kept} stay in ${before}`
        }. If this is a rename, find the "Possible rename" note in the script and run its RENAME statement in place of that pair.`;
  return (
    <div className="rename">
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="var(--drift)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flex: "none" }}
      >
        <circle cx="12" cy="12" r="10" />
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01" />
      </svg>
      <div className="flex-1 min-w-0">
        <div className="text-[12.5px] font-medium">
          Possible {candidate.kind} rename
        </div>
        <div className="what mt-0.5">
          <s>{before}</s> → <b style={{ color: "var(--text)" }}>{after}</b>{" "}
          · {percent}% similarity, verify before treating as a rename
        </div>
        {guidance && <div className="what mt-0.5">{guidance}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Public component
// ---------------------------------------------------------------------------

/**
 * Which kind of change the report is narrowed to. Compare's four tiles set it:
 * "add", "chg" and "rem" keep only the cards holding that kind of change, and
 * "same" keeps only the list of unchanged tables.
 */
export type DiffFilter = "add" | "chg" | "rem" | "same";

export function DiffReport({
  report,
  allowDataLoss,
  sides = "source-target",
  only = null,
  foldCards = false,
}: {
  report: CompareReport;
  /**
   * Mirrors the flag handed to generateMigration(). Pass it only on views that
   * render a migration script beside this report (/compare). Leave it undefined
   * on read-only views (/drift) so the copy makes no claim about a script.
   */
  allowDataLoss?: boolean;
  /**
   * What "left" and "right" mean on the page rendering this. Defaults to
   * /compare's reading; /drift passes "expected-live". See ReportSides.
   */
  sides?: ReportSides;
  /** Show one kind of change only. Null (the default) shows everything. */
  only?: DiffFilter | null;
  /**
   * Start every card closed when there is more than one, so a long result
   * reads as a list of headings first. /compare passes it; the index above
   * the cards (and a jump from the map) still opens any one of them. A lone
   * card stays open, since folding it would only add a click.
   */
  foldCards?: boolean;
}) {
  const dropMode = dropModeFrom(allowDataLoss);
  const everyChangedTable = report.matchedTables.filter((m) => m.hasChanges);
  const unchanged = report.matchedTables.filter((m) => !m.hasChanges);
  const tableRenames = report.possibleTableMatches;

  // Same arithmetic the generator uses: one DROP TABLE per table that is only
  // in the target, one DROP COLUMN per column that is only in the target.
  const droppedTables = report.tablesOnlyInB.length;
  const droppedColumns = report.matchedTables.reduce(
    (n, m) => n + m.columnsOnlyInB.length,
    0,
  );
  // A materialized view holds its own copy of the rows, so dropping one throws
  // data away exactly like a table does, generate-sql marks those statements
  // destructive, and this banner has to count them or it under-reports what the
  // script is about to delete. A plain view is a stored query and holds nothing.
  //
  // Which diffs those are is the compare engine's answer, not this file's. The
  // test here used to be `kind === "MATERIALIZED VIEW" && status === "onlyB"`,
  // which missed a matview whose SELECT changed, dropped and rebuilt, so still
  // dropped, and missed a plain view in the source that is a matview in the
  // target, because `kind` is stamped from the SOURCE and reads "VIEW". Both
  // put a destructive DROP in the script this banner sits above.
  const droppedMatviews = report.objectDiffs.filter((d) => d.dropDestroysData).length;
  const destructiveCount = droppedTables + droppedColumns + droppedMatviews;
  // The same drops by name. Counts alone sent the reader down the whole report
  // to find out which table or column the banner was about.
  const droppedNames = [
    ...report.tablesOnlyInB.map((table) => `table ${table.name}`),
    ...report.matchedTables.flatMap((m) =>
      m.columnsOnlyInB.map((column) => `column ${m.right.name}.${column.name}`),
    ),
    ...report.objectDiffs
      .filter((d) => d.dropDestroysData)
      .map((d) => `materialized view ${d.name}`),
  ];
  const droppedNamesLine = listWithCap(droppedNames, DROPPED_NAMES_SHOWN);
  // The same counts in words, for the drift title: "1 table and 2 columns".
  const droppedInWords = joinWithAnd(
    [
      droppedTables > 0 ? countOf(droppedTables, "table") : "",
      droppedColumns > 0 ? countOf(droppedColumns, "column") : "",
      droppedMatviews > 0 ? countOf(droppedMatviews, "materialized view") : "",
    ].filter((part) => part !== ""),
  );

  // Object differences count as changes. They did not, which meant a schema
  // whose only difference was a dropped view rendered "Schemas are in sync"
  // above a script containing DROP VIEW, the same shape of lie as the old
  // "report says untouched while the generator emits DROP TABLE" bug.
  const anyChanges =
    report.tablesOnlyInA.length > 0 ||
    report.tablesOnlyInB.length > 0 ||
    everyChangedTable.length > 0 ||
    tableRenames.length > 0 ||
    report.objectDiffs.length > 0;

  if (!anyChanges) {
    return (
      <div className="panel p-5 flex items-center gap-3">
        <span
          className="w-8 h-8 rounded-lg grid place-items-center flex-none"
          style={{ background: "var(--sync-soft)", color: "var(--sync)" }}
        >
          <CheckIcon size={16} />
        </span>
        <div>
          <div className="text-[14px] font-medium">Schemas are in sync</div>
          <div className="help">
            {sides === "expected-live"
              ? "The live database matches the tracked baseline."
              : "No structural differences were found between the two sources."}
          </div>
        </div>
      </div>
    );
  }

  // What the filter leaves. A changed table stays when it holds at least one
  // change of the kind asked for, counted the same way its own chips count.
  const newTables = only === null || only === "add" ? report.tablesOnlyInA : [];
  const extraTables = only === null || only === "rem" ? report.tablesOnlyInB : [];
  const changedTables = everyChangedTable.filter((match) => {
    if (only === null) return true;
    const tally = matchTally(match);
    if (only === "add") return tally.adds > 0;
    if (only === "chg") return tally.chgs > 0;
    if (only === "rem") return tally.rems > 0;
    return false;
  });
  const grantsByTable = grantsOfNewTables(report);
  const attachedGrants = new Set([...grantsByTable.values()].flat());
  const objectDiffs = report.objectDiffs.filter((diff) => {
    if (attachedGrants.has(diff)) return false;
    if (only === null) return true;
    if (only === "add") return diff.status === "onlyA";
    if (only === "rem") return diff.status === "onlyB";
    if (only === "chg") return diff.status !== "onlyA" && diff.status !== "onlyB";
    return false;
  });
  const showUnchanged = (only === null || only === "same") && unchanged.length > 0;
  // Counted on the whole report, not the narrowed list, so pressing a tile
  // never flips a card the reader opened or closed.
  const cardCount =
    report.tablesOnlyInA.length +
    everyChangedTable.length +
    report.tablesOnlyInB.length +
    (report.objectDiffs.length > 0 ? 1 : 0);
  const cardsOpen = !(foldCards && cardCount > 1);
  const nothingLeft =
    only !== null &&
    newTables.length === 0 &&
    extraTables.length === 0 &&
    changedTables.length === 0 &&
    objectDiffs.length === 0 &&
    !showUnchanged;

  // The short list of tables above the cards, in the order the cards come in.
  // A drift report reads the other way round, so its words say what the live
  // database did rather than what a script would do.
  const drift = sides === "expected-live";
  const indexGroups: TableIndexGroup[] = [
    {
      kind: "add",
      title: drift ? "Missing" : "Added",
      items: newTables.map((table) => ({ key: `add:${table.name}`, label: table.name })),
    },
    {
      kind: "chg",
      title: "Changed",
      items: changedTables.map((match) => ({
        key: `chg:${match.left.name}`,
        label: match.exact
          ? match.left.name
          : drift
            ? `${match.left.name} \u2192 ${match.right.name}`
            : `${match.right.name} \u2192 ${match.left.name}`,
      })),
    },
    {
      kind: "rem",
      title: drift ? "Live only" : "Removed",
      items: extraTables.map((table) => ({ key: `rem:${table.name}`, label: table.name })),
    },
  ];
  const indexedTables = newTables.length + changedTables.length + extraTables.length;

  return (
    <div className="space-y-3">
      {/* The signs are the first thing a reader has to decode, and they mean
          something different on each page: on /compare a "+" is work the script
          will do, on /drift it is something already missing from the live
          database. The title says which way to read the rows and the "?" beside
          it names the signs, which is cheaper than qualifying every row. How
          destructive, breaking and held back relate is in Compare's help
          (lib/help/compare.ts). report-head keeps the title on the same printed
          page as the first card under it. */}
      <div className="report-head flex items-center">
        <span className="section-title">
          {sides === "expected-live" ? "Differences from the baseline" : "Changes to the target"}
        </span>
        <HelpHint label="What the signs mean">
          {sides === "expected-live" ? (
            <>
              This is the work it would take to put the live database back to
              the baseline. <b>+</b> is in the baseline but missing from the live
              database, <b>−</b> is live only, and <b>~</b> is in both but
              different.
            </>
          ) : (
            <>
              <b>+</b> is created, <b>−</b> is dropped and <b>~</b> is altered in
              place. A <span className="mono">before → after</span> pair reads
              left to right: the value the target has now, then the value this
              migration gives it.
            </>
          )}
        </HelpHint>
      </div>

      {nothingLeft && (
        <p className="help" role="status">
          {only === "same"
            ? "No table is the same on both sides."
            : "Nothing of this kind. Press the tile again to see every change."}
        </p>
      )}

      {/* Every table card is open, so with more than one the reader had to
          fold them by hand to see what else changed. The list names them all
          and folds or opens every card at once. */}
      {indexedTables > 1 && (
        <TableIndex
          title={drift ? "Tables that differ" : "Tables with changes"}
          groups={indexGroups}
        />
      )}

      {only === null && destructiveCount > 0 && (
        // Same rule as DataCompare.tsx, colour tracks risk, so a script whose
        // drops are commented out does not spend the loudest signal on the page.
        <div className={dropMode === "armed" ? "banner" : "warn-inline"}>
          <div>
            <div className="title">
              {sides === "expected-live"
                ? // A drift report is about what the live database did, so it
                  // counts what the live database gained. It used to count
                  // what undoing the drift would drop, in "things".
                  `The live database gained ${droppedInWords} since the baseline`
                : dropMode === "armed"
                  ? `${destructiveCount} destructive statement${destructiveCount === 1 ? "" : "s"} armed`
                  : dropMode === "safe"
                    ? `${destructiveCount} destructive statement${destructiveCount === 1 ? "" : "s"} held back`
                    : `Syncing would drop ${destructiveCount} object${destructiveCount === 1 ? "" : "s"}`}
            </div>
            <div className="body">
              {sides === "expected-live"
                ? "Going back to the baseline needs "
                : "Making the target match the source needs "}
              {droppedTables > 0 && (
                <b>
                  {droppedTables} table{droppedTables === 1 ? "" : "s"} dropped
                </b>
              )}
              {droppedTables > 0 && droppedColumns > 0 ? " and " : ""}
              {droppedColumns > 0 && (
                <b>
                  {droppedColumns} column{droppedColumns === 1 ? "" : "s"} dropped
                </b>
              )}
              {droppedMatviews > 0 && (
                <>
                  {droppedTables > 0 || droppedColumns > 0 ? " and " : ""}
                  <b>
                    {droppedMatviews} materialized view
                    {droppedMatviews === 1 ? "" : "s"} dropped
                  </b>
                </>
              )}
              . {destructiveCount === 1 ? "It is" : "They are"}{" "}
              <span className="mono">{droppedNamesLine}</span>.{" "}
              {sides === "expected-live"
                ? "This page writes no SQL and drops nothing. Author a migration opens Compare with the live database already on the target side, and you choose what to compare it against."
                : dropMode === "armed"
                  ? "Allow data loss is on, so those statements are live in the script below and the rows they remove cannot be recovered."
                  : dropMode === "safe"
                    ? "Those statements are generated but commented out, so running the script below deletes nothing. Tick Allow data loss and press Compare again to arm them."
                    : "Viewing this report changes nothing. Open the comparison in Compare to generate that SQL."}
              {sides !== "expected-live" && dropMode === "safe" && droppedMatviews > 0 ? (
                // A matview is rebuilt by CREATE MATERIALIZED VIEW IF NOT
                // EXISTS, which does nothing while the old one is still there.
                // The script holds that rebuild back with the drop, so saying
                // only "deletes nothing" would leave the reader expecting the
                // new definition to arrive anyway. It does not.
                <>
                  {" "}
                  {droppedMatviews === 1
                    ? "The rebuild is held back with it, so that view keeps the target's definition and rows until you do."
                    : "The rebuilds are held back with them, so those views keep the target's definition and rows until you do."}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Possible renamed tables (full-width suggestions) */}
      {(only === null ? tableRenames : []).map((cand) => (
        <RenameChip
          key={`${cand.leftName}-${cand.rightName}`}
          dropMode={dropMode}
          candidate={cand}
          sides={sides}
        />
      ))}

      {/* Tables only on the left, created by the migration on /compare,
          already gone from the live database on /drift. */}
      {newTables.map((table) => (
        <NewTableCard
          key={`new-${table.name}`}
          table={table}
          grants={grantsByTable.get(table.name) ?? []}
          sides={sides}
          open={cardsOpen}
        />
      ))}

      {/* Matched tables with structural changes */}
      {changedTables.map((match) => (
        <ChangedTableCard
          key={`chg-${match.left.name}`}
          match={match}
          dropMode={dropMode}
          sides={sides}
          open={cardsOpen}
        />
      ))}

      {/* Tables only on the right, dropped by the migration when armed on
          /compare, created outside the tracked schema on /drift. */}
      {extraTables.map((table) => (
        <ExtraTableCard
          key={`extra-${table.name}`}
          table={table}
          dropMode={dropMode}
          sides={sides}
          open={cardsOpen}
        />
      ))}

      {/* Views, sequences, types and functions, after the tables, because they
          are usually consequences of a table change rather than the point. */}
      <SchemaObjectsCard
        diffs={objectDiffs}
        sides={sides}
        dropMode={dropMode}
        open={cardsOpen}
      />

      {/* Unchanged tables: collapsed summary so the diff stays focused */}
      {showUnchanged && (
        <div
          data-table-card="same"
          className="panel p-3 flex items-center gap-3 text-[12.5px]"
          style={{ color: "var(--text-3)" }}
        >
          <span style={{ color: "var(--sync)", flex: "none" }}>
            <CheckIcon size={14} />
          </span>
          <span>
            <b style={{ color: "var(--text-2)" }}>
              {unchanged.length} table{unchanged.length === 1 ? "" : "s"}
            </b>{" "}
            unchanged ·{" "}
            <span className="mono">
              {unchanged
                .slice(0, 5)
                .map((m) => m.left.name)
                .join(", ")}
              {unchanged.length > 5 ? "…" : ""}
            </span>
          </span>
        </div>
      )}
    </div>
  );
}

/** One kind of thing inside a headline count, such as 3 tables. */
export type DeltaPart = { count: number; noun: string };

function toParts(counts: Counts): DeltaPart[] {
  const parts: DeltaPart[] = [];
  for (const [key, one, many] of NOUNS) {
    const count = counts[key] ?? 0;
    if (count > 0) parts.push({ count, noun: count === 1 ? one : many });
  }
  return parts;
}

/**
 * A breakdown in words that always adds up to its count: "3 tables", or
 * "1 table · 1 column · 2 more" once there are more kinds than fit.
 */
export function describeParts(parts: DeltaPart[] | undefined, max = 3): string {
  if (!parts || parts.length === 0) return "";
  const shown = parts.length > max ? parts.slice(0, max - 1) : parts;
  const words = shown.map((part) => `${part.count} ${part.noun}`);
  const rest = parts.slice(shown.length).reduce((sum, part) => sum + part.count, 0);
  if (rest > 0) words.push(`${rest} more`);
  return words.join(" · ");
}

/** Headline counts for the diff summary strip above the canvas. */
export function tallyDelta(report: CompareReport): {
  adds: number;
  chgs: number;
  rems: number;
  tablesTouched: number;
  total: number;
  /** What each count is made of. Each list adds up to its count. */
  parts: { adds: DeltaPart[]; chgs: DeltaPart[]; rems: DeltaPart[] };
} {
  const breakdown: Breakdown = { adds: {}, chgs: {}, rems: {} };
  bump(breakdown.adds, "table", report.tablesOnlyInA.length);
  bump(breakdown.rems, "table", report.tablesOnlyInB.length);
  // Rename suggestions are deliberately NOT counted. A suggestion means the
  // matcher saw two unmatched tables that might be the same one, but it did
  // not accept the pairing, so both tables are still in the only-in-A and
  // only-in-B lists above and the migration still emits a CREATE and a DROP.
  // Adding the suggestion turned one suspected rename into three headline
  // changes above a script holding two statements.

  for (const match of report.matchedTables) {
    if (!match.hasChanges) continue;
    const t = matchBreakdown(match);
    for (const side of ["adds", "chgs", "rems"] as const) {
      for (const [key, value] of Object.entries(t[side])) {
        bump(breakdown[side], key as NounKey, value ?? 0);
      }
    }
  }

  // Schema-scoped objects are part of the headline too. Table-scoped ones are
  // already in matchBreakdown above, so counting report.objectDiffs here and
  // not every match's is the only way to avoid counting an index twice. The
  // owner and grants of something new are part of creating it, not a change of
  // their own (comesWithNewObject).
  for (const diff of report.objectDiffs) {
    if (comesWithNewObject(diff)) continue;
    addObjectDiff(breakdown, diff);
  }

  const adds = sumCounts(breakdown.adds);
  const chgs = sumCounts(breakdown.chgs);
  const rems = sumCounts(breakdown.rems);
  const tablesTouched =
    report.tablesOnlyInA.length +
    report.tablesOnlyInB.length +
    report.matchedTables.filter((m) => m.hasChanges).length;

  return {
    adds,
    chgs,
    rems,
    tablesTouched,
    total: adds + chgs + rems,
    parts: {
      adds: toParts(breakdown.adds),
      chgs: toParts(breakdown.chgs),
      rems: toParts(breakdown.rems),
    },
  };
}
