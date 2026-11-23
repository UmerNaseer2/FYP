/** @jest-environment jsdom */

/**
 * The "Use ... as source" link over each Compare result.
 *
 * Two targets can sit on one connection with different schemas. The link once
 * named only the connection, so both read "Use Local Postgres as source" and
 * nobody, a screen reader least of all, could tell them apart. It names the
 * schema too now.
 */

import "@testing-library/jest-dom";
import { cleanup, screen } from "@testing-library/react";

jest.mock("next/navigation", () => require("./helpers/render-page").navigationStubs);
jest.mock("next-auth/react", () => require("./helpers/render-page").sessionStubs);
// tallyDelta is kept real: the report's header counts come from it.
jest.mock("../components/studio/DiffReport", () => ({
  ...jest.requireActual("../components/studio/DiffReport"),
  DiffReport: () => null,
}));
jest.mock("../components/studio/SummaryMatrix", () => ({ SummaryMatrix: () => null }));
jest.mock("../components/studio/CriticalChanges", () => ({ CriticalChanges: () => null }));
jest.mock("../components/studio/ExportBar", () => ({ ExportBar: () => null }));
jest.mock("../components/studio/CompareSummaryPanel", () => ({ CompareSummaryPanel: () => null }));
jest.mock("../components/studio/MigrationWorkbench", () => ({ MigrationWorkbench: () => null }));
jest.mock("../components/studio/VersionDetectBar", () => ({ VersionDetectBar: () => null }));
jest.mock("../components/studio/CompareVersionTimeline", () => ({ CompareVersionTimeline: () => null }));

import ComparePage from "@/app/[org]/(studio)/compare/page";
import { compareSchemas, type CompareReport } from "@/lib/compare/diff";
import type { CompareScreen, OutcomeView } from "@/lib/compare/run";
import { tallyDelta } from "@/components/studio/DiffReport";
import { render, resetPageState, setRoutes, setSearchParams } from "./helpers/render-page";
import { column, schema, table } from "./helpers/snapshots";

/** One finished target, built around the report handed in. */
function outcome(report: CompareReport): OutcomeView {
  return {
    index: 0,
    connectionId: 1,
    connectionDatabase: "shop",
    displayName: "Local Postgres",
    schema: "shop_dev",
    schemaOptions: ["public", "shop_dev"],
    sameAsSource: false,
    report,
    data: null,
    error: null,
    failure: null,
    duplicateOf: null,
    delta: tallyDelta(report),
    sqlText: "",
    rollbackText: "",
    rollbackStatementCount: 0,
    rollbackCounts: { breaking: 0, safe: 0, info: 0 },
    rollbackWarnings: [],
    statementCount: 1,
    heldBackCount: 0,
    manualCount: 0,
    rollbackManualCount: 0,
    counts: { breaking: 0, safe: 0, info: 0 },
    overallKind: "additive",
    warnings: [],
    detectedVersion: null,
    versionVerdict: null,
    history: null,
  };
}

/** The screen after Compare was pressed, with one target's report on it. */
function screenWith(report: CompareReport): CompareScreen {
  return {
    kind: "ready",
    connections: [{ id: 1, name: "Local Postgres", database_name: "shop" }],
    canAddTarget: true,
    maxTargets: 4,
    sets: [],
    activeSetId: null,
    setNotFound: false,
    setsRefusal: null,
    setModified: false,
    selection: {
      sourceConnectionId: 1,
      sourceConnectionLabel: "Local Postgres",
      sourceSchema: "public",
      allowDataLoss: false,
      compareData: false,
      dataTables: [],
      targets: [{ connectionId: 1, connectionLabel: "Local Postgres", schema: "shop_dev" }],
    },
    source: {
      connectionId: 1,
      displayName: "Local Postgres",
      schema: "public",
      schemaOptions: ["public", "shop_dev"],
      detectedVersion: null,
      missingMessage: null,
    },
    sourceError: null,
    targets: [
      {
        index: 0,
        connectionId: 1,
        displayName: "Local Postgres",
        schema: "shop_dev",
        schemaOptions: ["public", "shop_dev"],
        missingMessage: null,
      },
    ],
    outcomes: [outcome(report)],
    allowDataLoss: false,
    compareData: false,
    dataTables: [],
    asked: true,
    swapHref: null,
  };
}

beforeEach(() => resetPageState());
afterEach(() => cleanup());

it("names the connection and the schema, so two targets on one connection differ (U7)", async () => {
  const report = compareSchemas(schema([table("a", [column("id")])]), schema([table("b", [column("id")])]));
  const base = screenWith(report);
  if (base.kind !== "ready") throw new Error("the test screen must be a ready one");
  const second = { ...outcome(report), index: 1, schema: "shop_test" };
  const both: CompareScreen = {
    ...base,
    selection: {
      ...base.selection,
      targets: [
        ...base.selection.targets,
        { connectionId: 1, connectionLabel: "Local Postgres", schema: "shop_test" },
      ],
    },
    targets: [...base.targets, { ...base.targets[0], index: 1, schema: "shop_test" }],
    outcomes: [outcome(report), second],
  };
  setRoutes([{ match: "/api/compare", method: "POST", body: both }]);
  setSearchParams("run=1");
  render(<ComparePage />);

  const first = await screen.findByRole("link", { name: "Use Local Postgres.shop_dev as source" });
  const other = screen.getByRole("link", { name: "Use Local Postgres.shop_test as source" });
  // What is drawn says the same as what is read aloud.
  expect(first).toHaveTextContent("Use Local Postgres.shop_dev as source");
  expect(other).toHaveTextContent("Use Local Postgres.shop_test as source");
  // No two links on the page share a name.
  const names = screen.getAllByRole("link", { name: /as source$/ }).map((link) => link.getAttribute("aria-label"));
  expect(new Set(names).size).toBe(names.length);
  expect(names).toHaveLength(2);
  expect(first.getAttribute("href")).not.toBe(other.getAttribute("href"));
});
