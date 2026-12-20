import {
  summarizeDataCompare,
  type DataCompareReport,
  type TableDataCompare,
} from "@/lib/compare/data-summary";
import { describeSample, type RowSample } from "@/lib/compare/sample";
import { AlertTriangleIcon, ChevronDownIcon } from "@/components/ui/icons";
import { dropModeFrom, SummaryHint } from "@/components/studio/DiffReport";
import { plural } from "@/lib/ui/plural";

// ---------------------------------------------------------------------------
// DataCompare — the row-level half of a comparison.
//
// It answers the question the structural diff cannot: not "does the target have
// this table" but "how much is in it". The number that matters most on this
// screen is the row count of a table the source no longer has, because that is
// exactly what a DROP TABLE destroys and exactly what no down script can bring
// back.
//
// It reuses DiffReport's visual vocabulary (.table-group / .obj-group /
// .diff-row) rather than inventing a second one — a reader should not have to
// learn two diff layouts on one page.
//
// No "use client" of its own, but the compare page is a client component, so
// this file is compiled into the browser bundle along with everything it
// imports. That is why the types and helpers below come from
// compare-data-summary and compare-sample and never from compare-data: that
// module imports `pg`, and importing it here would pull a database driver into
// the browser.
// ---------------------------------------------------------------------------

/** The same collapse affordance the diff canvas uses on its table cards. */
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

/** Thousands separators without a locale, so server and client never disagree. */
function formatRows(n: number | null): string {
  if (n === null) return "—";
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** One row of the data report, colour-coded like a diff line. */
function DataRow({
  kind,
  table,
  detail,
  note,
}: {
  kind: "add" | "rem" | "chg" | "same";
  table: string;
  detail: string;
  note?: string | null;
}) {
  const sign = kind === "add" ? "+" : kind === "rem" ? "−" : kind === "chg" ? "~" : "=";
  return (
    <div className={`diff-row ${kind === "same" ? "" : `diff-${kind}`}`}>
      <span className="sign">{sign}</span>
      <span className="body">
        <span className="tag">table</span>
        <b>{table}</b> <span className="muted">{detail}</span>
        {note && (
          <div className="text-[11px] mt-0.5" style={{ color: "var(--text-3)" }}>
            {note}
          </div>
        )}
      </span>
    </div>
  );
}

/**
 * One value as it is shown in a sampled row.
 *
 * NULL is rendered as the word rather than as an empty cell, because an empty
 * string is also a value and the two mean different things. Long values are cut
 * because this is a sample meant to be scanned — a reader who needs the whole
 * of a 4 KB jsonb column is past what this panel is for and should query it.
 */
function CellValue({ value }: { value: string | null }) {
  if (value === null) {
    return (
      <i style={{ color: "var(--text-3)" }} title="SQL NULL">
        NULL
      </i>
    );
  }
  const short = value.length > 60 ? `${value.slice(0, 60)}…` : value;
  // title carries the full value, so the cut is recoverable by hovering rather
  // than only by going to the database.
  return <span title={value === short ? undefined : value}>{short}</span>;
}

/**
 * The rows that differ for one table (spec 04 — sample mismatched rows).
 *
 * Sits under the table's own line rather than in a group of its own: the reader
 * arrived at this table because the line above said its contents differ, and
 * this is the answer to the question that line raises.
 *
 * Every case that has nothing to show says why — no key to pair rows by, a read
 * that failed, or a difference that lies past the part of the table the scan
 * read. A silent absence here would read as "no rows differ", which is the one
 * thing it never means: the table is in this group because they do.
 */
function SampleRows({ sample }: { sample: RowSample }) {
  const note = describeSample(sample);
  // describeSample states the scan's bounds and passes `note` on only for an
  // unavailable sample. A sampled one can carry a note of its own (where the
  // check stopped, or keys one side holds twice), so it is shown here too.
  const sampledNote = sample.status === "sampled" ? sample.note : null;
  if (sample.rows.length === 0 && !note && !sampledNote) return null;

  return (
    <div className="sample-rows">
      {sample.rows.length > 0 && (
        <div className="sample-rows__head">
          {sample.rows.length} {plural(sample.rows.length, "row", "rows")} shown, paired
          by {sample.keyColumns.join(", ")}. Each pair reads source → target.
        </div>
      )}
      {sample.rows.map((row) => (
        <div key={row.key.join("\u0000")} className="sample-rows__row">
          <code className="sample-rows__key">{row.key.join(", ")}</code>
          {row.kind !== "changed" ? (
            <span style={{ color: "var(--text-3)" }}>
              only in the {row.kind === "sourceOnly" ? "source" : "target"}
            </span>
          ) : row.differences.length === 0 ? (
            // Reachable: the keys came from the digest read, and the follow-up
            // read that fetches their values can fail on its own.
            <span style={{ color: "var(--text-3)" }}>
              differs — the values could not be read back
            </span>
          ) : (
            <span className="sample-rows__cols">
              {row.differences.map((diff) => (
                <span key={diff.column} className="sample-rows__col">
                  <b>{diff.column}</b> <CellValue value={diff.left} />
                  <span style={{ color: "var(--text-3)" }}> → </span>
                  <CellValue value={diff.right} />
                </span>
              ))}
            </span>
          )}
        </div>
      ))}
      {note && <div className="sample-rows__note">{note}</div>}
      {sampledNote && <div className="sample-rows__note">{sampledNote}</div>}
    </div>
  );
}

/**
 * "1,204 rows in the source, 1,198 in the target", or "1,204 rows" when both
 * sides agree. Said in words rather than with an arrow: the schema diff on
 * this screen reads its arrows the other way round (what the target has now,
 * then what the migration gives it), and the migration never copies rows.
 */
function rowCounts(table: TableDataCompare): string {
  if (table.leftRows === null) {
    return `${formatRows(table.rightRows)} ${plural(table.rightRows ?? 0, "row")} in the target`;
  }
  if (table.rightRows === null) {
    return `${formatRows(table.leftRows)} ${plural(table.leftRows, "row")} in the source`;
  }
  if (table.leftRows === table.rightRows) {
    return `${formatRows(table.leftRows)} ${plural(table.leftRows, "row")}`;
  }
  return `${formatRows(table.leftRows)} ${plural(table.leftRows, "row")} in the source, ${formatRows(table.rightRows)} in the target`;
}

/**
 * What "identical" actually covers for this table.
 *
 * The checksum can only hash the columns both sides have. When one side has
 * columns the other does not, the verdict is bounded by the columns that were
 * read — a row differing only in an unpaired column hashes the same on both
 * sides and lands here. The bound belongs beside the row count, where the
 * reader is already looking; the note underneath names the columns left out.
 */
function sameDetail(table: TableDataCompare): string {
  const counts = rowCounts(table);
  if (table.ignoredColumns.length === 0) return counts;
  const shared = table.columns.length;
  return `${counts}, identical on ${shared} shared ${plural(shared, "column", "columns")}`;
}

/**
 * What "different" actually means for this table, in one phrase.
 *
 * Same count with a different checksum is the interesting case — the same
 * number of rows holding different values — and it reads as a contradiction
 * unless the report says so out loud.
 */
function differenceDetail(table: TableDataCompare): string {
  const counts = rowCounts(table);
  if (table.leftRows !== table.rightRows) return counts;
  if (table.leftChecksum === null) return counts;
  return `${counts}, but the contents differ`;
}

/**
 * Which tables the next run reads (spec 04 — "compare all OR SELECTED table
 * data").
 *
 * It lives at the bottom of the panel rather than up in the options bar because
 * it is a REFINEMENT: there is no list of tables to choose from until a run has
 * produced one, and the reason to narrow a run is almost always something this
 * report just said — a table left unread at the cap, or one whose rows differ
 * and is worth re-reading on its own.
 *
 * No state of its own. The checkboxes belong to the options bar's form through
 * the HTML `form` attribute, so ticking a few and pressing the button submits
 * the same plain GET the bar does, with the selection in the query string
 * beside everything else. Their checked state comes from the URL, which is
 * where the selection lives, so a reload or a shared link reopens exactly the
 * selection that produced the report underneath.
 *
 * KNOWN WART: with several targets each panel draws its own copy, and ticking
 * a box in one does not move the box in another. Every copy is correct on load
 * — they all read the same URL — but the last one you touch is the one that
 * submits, since they all post the same field name. Fixing it properly means
 * lifting the selection into page state, which is the client-side machinery
 * the rest of this bar exists to avoid.
 */
function TablePicker({
  tables,
  selected,
  formId,
}: {
  tables: ReadonlyArray<string>;
  selected: ReadonlyArray<string>;
  formId: string;
}) {
  const chosen = new Set(selected);
  return (
    <details className="panel" open={chosen.size > 0}>
      <summary className="obj-header px-3.5 py-2.5">
        <ChevronDownIcon size={14} className="fold-chev" aria-hidden="true" />
        <span className="section-title">
          {chosen.size === 0
            ? "Reading every table"
            : `Reading ${chosen.size} of ${tables.length} ${plural(tables.length, "table", "tables")}`}
        </span>
        <span className="text-[11px]" style={{ color: "var(--text-3)" }}>
          click to choose
        </span>
      </summary>
      <div className="table-picker">
        {tables.map((table) => (
          <label key={table} className="table-picker__item">
            <input
              type="checkbox"
              form={formId}
              name="dataTable"
              value={table}
              defaultChecked={chosen.has(table)}
            />
            <span className="truncate" title={table}>
              {table}
            </span>
          </label>
        ))}
      </div>
      <div className="table-picker__foot">
        <span className="help">
          {/* The way back matters more than the way in: after narrowing to one
              table, clearing the ticks is the only route to the rest, and
              nothing else on the page says so. That the tables left out are
              still listed, as not read, is in Compare's help. */}
          Tick nothing to read every table again.
        </span>
        <button
          type="submit"
          form={formId}
          name="run"
          value="1"
          className="btn btn-secondary btn-sm"
        >
          Compare again
        </button>
      </div>
    </details>
  );
}

export function DataCompare({
  result,
  allowDataLoss,
  dataTables,
  formId,
}: {
  result: DataCompareReport;
  /**
   * The same flag the migration script beside this panel was built with.
   * Leave it undefined on a view that renders no script — the banner then
   * states what a sync would cost and claims nothing about what will run.
   */
  allowDataLoss?: boolean;
  /** The tables this run was limited to, or [] for all of them. */
  dataTables?: ReadonlyArray<string>;
  /**
   * The id of the form the table picker submits through. Leave it undefined on
   * a view with no such form — an export, a read-only copy — and the picker is
   * left out rather than rendered as controls that do nothing.
   */
  formId?: string;
}) {
  if (result.error) {
    return (
      <div className="warn-inline">
        <span className="ico">
          <AlertTriangleIcon size={14} />
        </span>
        <span>{result.error}</span>
      </div>
    );
  }

  const dropMode = dropModeFrom(allowDataLoss);
  const totals = summarizeDataCompare(result);
  const different = result.tables.filter((t) => t.status === "different");
  const targetOnly = result.tables.filter((t) => t.status === "targetOnly");
  const sourceOnly = result.tables.filter((t) => t.status === "sourceOnly");
  const skipped = result.tables.filter((t) => t.status === "skipped");
  const identical = result.tables.filter((t) => t.status === "identical");

  if (result.tables.length === 0) {
    return (
      <div className="panel p-4 text-[13px]" style={{ color: "var(--text-2)" }}>
        There are no tables to compare.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* The whole reason this feature exists: name the rows a sync destroys,
          before the reader gets to a button that would destroy them.

          It fires on unreadDrops as well, because a dropped table the run never
          reached is dropped exactly the same. Keying this on the row count
          alone is what let a schema of more than sixty tables push every drop
          past the cap and show no banner at all.

          What it says depends on dropMode, because the same rows are in three
          different situations. With the switch off the script's DROP TABLEs are
          commented out, and "would be destroyed" over a script that destroys
          nothing contradicts the diff card two inches above saying the drop is
          held back — of the two, the card was right. */}
      {totals.rowsAtRiskOfDrop + totals.unreadDrops > 0 && (
        <div className={dropMode === "armed" ? "banner" : "warn-inline"}>
          <span className="ico">
            <AlertTriangleIcon size={14} />
          </span>
          <div>
            <div className="title">
              {totals.rowsAtRiskOfDrop > 0
                ? `${formatRows(totals.rowsAtRiskOfDrop)} ${plural(
                    totals.rowsAtRiskOfDrop,
                    "row",
                    "rows",
                  )} ${
                    dropMode === "armed"
                      ? "would be destroyed"
                      : "sit in tables a sync drops"
                  }`
                : `${totals.unreadDrops} ${plural(
                    totals.unreadDrops,
                    "table is",
                    "tables are",
                  )} dropped by a sync — row count unknown`}
            </div>
            <div className="body">
              {targetOnly.length + totals.unreadDrops}{" "}
              {plural(
                targetOnly.length + totals.unreadDrops,
                "table exists",
                "tables exist",
              )}{" "}
              only in the target, so a full sync drops{" "}
              {plural(targetOnly.length + totals.unreadDrops, "it", "them")} — and the
              rows with{" "}
              {plural(targetOnly.length + totals.unreadDrops, "it", "them")}.
              {dropMode === "armed"
                ? " Nothing in this app can put them back afterwards."
                : dropMode === "safe"
                  ? " “Allow data loss” is off, so the script below has those" +
                    " drops commented out and running it as written leaves the rows" +
                    " alone. Turning it on runs them, and nothing in this app can put" +
                    " them back afterwards."
                  : " No script is rendered here, so nothing on this page runs that" +
                    " drop — but nothing could put the rows back either."}
              {totals.unreadDrops > 0
                ? ` ${totals.unreadDrops} of ${plural(
                    totals.unreadDrops,
                    "them was",
                    "them were",
                  )} not read, so ${plural(
                    totals.unreadDrops,
                    "its rows are",
                    "their rows are",
                  )} not in the figure above.`
                : ""}
            </div>
          </div>
        </div>
      )}

      <details className="table-group" open>
        <summary className="tg-header">
          <ChevronDown />
          <span className="name">Row data</span>
          {/* How the rows are compared, and what that can get wrong. It was a
              paragraph under the panel; the longer version is in Compare's
              help (lib/help/compare.ts). */}
          <SummaryHint label="How rows are compared">
            Rows are compared by checksum, so no primary key is needed. Values
            are hashed as text, so two servers that write a value differently
            can read as different. Row counts are exact. Each statement is
            capped at {Math.round(result.timeoutMs / 1000)}s.
          </SummaryHint>
          {different.length + targetOnly.length > 0 ? (
            <span className="pill pill-drift">
              <span className="dot" />
              {different.length + targetOnly.length}{" "}
              {plural(different.length + targetOnly.length, "table differs", "tables differ")}
            </span>
          ) : skipped.length > 0 ? (
            /* Not green. A skipped table is one nobody read — it timed out, or
               it had no column both sides could be hashed on. Saying "rows
               match" over it claims a result that was never obtained, which is
               the one thing this panel exists to avoid. */
            <span className="pill pill-neutral">
              <span className="dot" />
              {skipped.length} of {result.tables.length}{" "}
              {plural(result.tables.length, "table", "tables")} not read
            </span>
          ) : sourceOnly.length === result.tables.length ? (
            /* Every table is new, so not one row was compared against anything.
               This is the tool's most common first run — a populated source
               against an empty target — and a green "rows match" over it claims
               a result that nothing produced. */
            <span className="pill pill-neutral">
              <span className="dot" />
              nothing to compare — every table is new
            </span>
          ) : (
            /* The rows that WERE compared do match — and this pill has to say
               how far "compared" went, because it is the one line most readers
               take away from the panel.

               Two things narrow it. Tables only the source has were never
               compared against anything, so naming how many tables DID match
               stops the pill being read as a verdict on those as well. And the
               checksum covers only the columns both sides have, so a table
               whose every difference sits in an unpaired column hashes the same
               on both sides and arrives here as a clean match — a bare "rows
               match" over that is the false all-clear the qualifier prevents. */
            <span className="pill pill-sync">
              <span className="dot" />
              rows match
              {sourceOnly.length > 0 && (
                <>
                  {" "}
                  in {identical.length}{" "}
                  {plural(identical.length, "shared table", "shared tables")}
                </>
              )}
              {totals.identicalOnSharedColumns > 0 &&
                ", on the columns both sides have"}
            </span>
          )}
          <span className="ml-auto text-[11px]" style={{ color: "var(--text-3)" }}>
            checksum over the columns both sides share
          </span>
        </summary>

        {different.length > 0 && (
          <div className="obj-group">
            <div className="obj-header">
              <span className="section-title">Contents differ</span>
            </div>
            {different.map((table) => (
              <div key={table.table}>
                <DataRow
                  kind="chg"
                  table={table.table}
                  detail={differenceDetail(table)}
                  note={table.note}
                />
                {table.sample && <SampleRows sample={table.sample} />}
              </div>
            ))}
          </div>
        )}

        {targetOnly.length > 0 && (
          <div className="obj-group">
            <div className="obj-header">
              <span className="section-title">Only in the target</span>
              <span className="text-[11px]" style={{ color: "var(--text-3)" }}>
                dropped by a full sync
              </span>
            </div>
            {targetOnly.map((table) => (
              <DataRow
                key={table.table}
                kind="rem"
                table={table.table}
                detail={rowCounts(table)}
              />
            ))}
          </div>
        )}

        {sourceOnly.length > 0 && (
          <div className="obj-group">
            <div className="obj-header">
              <span className="section-title">Only in the source</span>
              <span className="text-[11px]" style={{ color: "var(--text-3)" }}>
                created empty — the migration copies structure, never rows
              </span>
            </div>
            {sourceOnly.map((table) => (
              <DataRow
                key={table.table}
                kind="add"
                table={table.table}
                detail={rowCounts(table)}
              />
            ))}
          </div>
        )}

        {skipped.length > 0 && (
          <div className="obj-group">
            <div className="obj-header">
              <span className="section-title">Not compared</span>
            </div>
            {skipped.map((table) => (
              <DataRow
                key={table.table}
                kind="same"
                table={table.table}
                detail=""
                note={table.note}
              />
            ))}
          </div>
        )}

        {identical.length > 0 && (
          <details className="obj-group">
            <summary className="obj-header">
              <ChevronDownIcon size={14} className="fold-chev" aria-hidden="true" />
              <span className="section-title">
                {identical.length} {plural(identical.length, "table", "tables")}{" "}
                {plural(identical.length, "holds", "hold")} identical rows
                {/* Named on the header rather than left to the rows, because
                    this group is collapsed by default: a reader who never
                    opens it would otherwise see only the unqualified claim. */}
                {totals.identicalOnSharedColumns > 0 && (
                  <span style={{ color: "var(--text-3)", fontWeight: 400 }}>
                    {" "}
                    ({totals.identicalOnSharedColumns} of them on the shared
                    columns only)
                  </span>
                )}
              </span>
              <span className="text-[11px]" style={{ color: "var(--text-3)" }}>
                click to list
              </span>
            </summary>
            {identical.map((table) => (
              <DataRow
                key={table.table}
                kind="same"
                table={table.table}
                detail={sameDetail(table)}
                note={table.note}
              />
            ))}
          </details>
        )}
      </details>

      {formId && (
        <TablePicker
          tables={result.tables.map((table) => table.table)}
          selected={dataTables ?? []}
          formId={formId}
        />
      )}
    </div>
  );
}
