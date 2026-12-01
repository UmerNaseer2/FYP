/** @jest-environment jsdom */

/**
 * The Drift & Audit screen, on the three things it has to get right before any
 * of the numbers on it mean anything.
 *
 * Which schema is being shown — the URL picks one, and when it names an id
 * that is not tracked the page falls back to the one that most needs eyes
 * rather than to nothing.
 *
 * Whether it could ask at all — an empty tracked list and a tracked list that
 * could not be read look identical once they reach the screen, and "nothing
 * tracked yet" said about a database outage is a lie the reader acts on.
 *
 * Where the report came from — the badge beside the schema name is the last
 * SAVED result while everything under it was recomputed on this page load, so
 * without the provenance lines the screen showed "○ not checked" directly above
 * a full drift report and contradicted itself.
 */

import "@testing-library/jest-dom";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

jest.mock("next/navigation", () => require("./helpers/render-page").navigationStubs);
jest.mock("next-auth/react", () => require("./helpers/render-page").sessionStubs);

import DriftPage from "@/app/[org]/(studio)/drift/page";
import type { CompareReport } from "@/lib/compare-types";
import type { DriftDetailView, TrackedSchemaListItem } from "@/lib/lineage-db";
import {
  fetchCalls,
  render,
  resetPageState,
  routerCalls,
  holdNext,
  setRoutes,
  setSearchParams,
  setSessionLoading,
  setUser,
} from "./helpers/render-page";
import { schema } from "./helpers/snapshots";
import { installDesktopBridge, removeDesktopBridge } from "./helpers/desktop-bridge";

/** A tracked row, with only the fields a test cares about spelled out. */
function tracked(over: Partial<TrackedSchemaListItem> & { id: number }): TrackedSchemaListItem {
  return {
    connectionId: 1,
    schemaName: `schema_${over.id}`,
    label: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    connectionName: "Local Postgres",
    connectionHost: "localhost",
    connectionDatabase: "shop",
    headVersion: "v3",
    headSeq: 3,
    migrationCount: 3,
    driftStatus: null,
    driftSummary: null,
    driftCheckedAt: null,
    driftAcknowledgedAt: null,
    driftIntervalMinutes: 0,
    lastCheckedAt: null,
    ...over,
  };
}

/**
 * A report with nothing in it.
 *
 * The diff canvas has its own suite; what the drift page does with a report is
 * count it for the hero and hand it on, so an empty one keeps the page's own
 * lines the only thing a query here can match.
 */
function emptyReport(): CompareReport {
  return {
    left: schema([]),
    right: schema([]),
    matchedTables: [],
    tablesOnlyInA: [],
    tablesOnlyInB: [],
    possibleTableMatches: [],
    objectDiffs: [],
    comparedObjectCategories: {
      indexes: true,
      triggers: true,
      views: true,
      sequences: true,
      types: true,
      collations: true,
      extensions: true,
      routines: true,
      rowSecurity: true,
      partitioning: true,
      privileges: true,
      reasons: {},
    },
    summary: {
      tablesOnlyInA: 0,
      tablesOnlyInB: 0,
      changedTables: 0,
      changedConstraints: 0,
      likelyRenameCandidates: 0,
      identicalTables: 0,
      changedObjects: 0,
    },
  };
}

/** A detail view for one tracked schema; `over` says what this test is about. */
function detail(over: Partial<DriftDetailView> & { trackedSchemaId: number }): DriftDetailView {
  return {
    schemaName: `schema_${over.trackedSchemaId}`,
    label: null,
    connection: {
      id: 1,
      name: "Local Postgres",
      host: "localhost",
      port: 5432,
      database: "shop",
      type: "PostgreSQL",
    },
    expected: {
      version: "v3",
      seq: 3,
      snapshotId: 9,
      format: { kind: "current", baselineVersion: 3, currentVersion: 3, missing: [], note: null },
    },
    state: "in_sync",
    summary: "The live schema matches its baseline.",
    counts: null,
    report: null,
    driftIntervalMinutes: 0,
    lastRecorded: null,
    ...over,
  };
}

/** The tracked list, the detail read and the per-schema history, all answered. */
function routesFor(list: TrackedSchemaListItem[], view: DriftDetailView) {
  return [
    { match: /\/api\/lineage$/, body: list },
    { match: "/api/lineage/drift", body: view },
    { match: "/api/lineage/audit", body: [] },
    { match: "/api/computers", body: { computers: [] } },
  ];
}

/** The id the detail read actually asked about. */
async function driftRequest(): Promise<string> {
  await waitFor(() =>
    expect(fetchCalls.some((c) => c.url.includes("/api/lineage/drift"))).toBe(true)
  );
  return fetchCalls.find((c) => c.url.includes("/api/lineage/drift"))!.url;
}

beforeEach(() => resetPageState());
afterEach(() => cleanup());

describe("which schema the drift screen shows", () => {
  it("shows the one the URL names", async () => {
    setSearchParams("tab=detail&schema=2");
    setRoutes(
      routesFor(
        [tracked({ id: 1, driftStatus: "drifted" }), tracked({ id: 2, driftStatus: "in_sync" })],
        detail({ trackedSchemaId: 2 })
      )
    );
    render(<DriftPage />);

    // Asked about 2 even though 1 is the worse of the two, which is the whole
    // point: the reader's choice outranks the default ordering.
    expect(await driftRequest()).toContain("trackedSchemaId=2");

    // The watch list lists both, worst first, each a link that picks it, and
    // marks the one on screen for a screen reader.
    const rows = within(screen.getByRole("navigation", { name: "Tracked schemas" })).getAllByRole(
      "link"
    );
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      "/test-org/drift?tab=detail&schema=1",
      "/test-org/drift?tab=detail&schema=2",
    ]);
    expect(rows[0]).not.toHaveAttribute("aria-current");
    expect(rows[1]).toHaveAttribute("aria-current", "true");
  });

  it("falls back to the worst-drifted schema when the URL names one that is gone", async () => {
    // A stale link, or a schema untracked since. Picking nothing would leave a
    // page of empty state in front of a reader who has two live schemas.
    setSearchParams("tab=detail&schema=99");
    setRoutes(
      routesFor(
        [tracked({ id: 1, driftStatus: "in_sync" }), tracked({ id: 2, driftStatus: "drifted" })],
        detail({ trackedSchemaId: 2, state: "drifted" })
      )
    );
    render(<DriftPage />);

    expect(await driftRequest()).toContain("trackedSchemaId=2");
  });

  it("carries the chosen schema across a tab switch", async () => {
    // The tabs are plain links, so the id has to ride in the href or clicking
    // Audit log silently drops what the reader was looking at.
    setSearchParams("tab=detail&schema=2");
    setRoutes(routesFor([tracked({ id: 2 })], detail({ trackedSchemaId: 2 })));
    render(<DriftPage />);

    expect(screen.getByRole("link", { name: "Audit log" })).toHaveAttribute(
      "href",
      "/test-org/drift?tab=audit&schema=2"
    );
    expect(screen.getByRole("link", { name: "Schedule" })).toHaveAttribute(
      "href",
      "/test-org/drift?tab=schedule&schema=2"
    );
    // Styling alone said which tab was open, which a screen reader could not
    // hear at all: two identical links and no way to tell them apart.
    expect(screen.getByRole("link", { name: "Drift detail" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("link", { name: "Audit log" })).not.toHaveAttribute("aria-current");

    // The header and its tabs are drawn before anything is fetched, so every
    // assertion above passes with the panel's reads still in flight. Waiting on
    // the panel keeps them from landing after the test has ended.
    await screen.findByText("Read live on this page load");
  });
});

describe("when the screen cannot find out", () => {
  it("says the tracked list could not be read, rather than that nothing is tracked", async () => {
    setRoutes([
      { match: /\/api\/lineage$/, status: 500, body: { error: "app db down" } },
      { match: "/api/lineage/audit", body: [] },
    ]);
    render(<DriftPage />);

    expect(await screen.findByText("Could not load your tracked schemas")).toBeInTheDocument();
    // The two states are one boolean apart and read as opposites: one says
    // there is nothing to watch, the other that we could not look.
    expect(screen.queryByText("Nothing tracked yet")).not.toBeInTheDocument();
  });

  it("points at the dashboard when nothing really is tracked", async () => {
    setRoutes([{ match: /\/api\/lineage$/, body: [] }]);
    render(<DriftPage />);

    expect(await screen.findByText("Nothing tracked yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to dashboard/ })).toHaveAttribute(
      "href",
      "/test-org/studio"
    );
    expect(screen.queryByText("Could not load your tracked schemas")).not.toBeInTheDocument();
  });

  it("tells a schema that is gone apart from a read that failed", async () => {
    // A 404 means the id is not tracked any more, which the empty state's own
    // words already explain — naming an error on top of it would invent a
    // fault where there is none.
    setRoutes([
      { match: /\/api\/lineage$/, body: [tracked({ id: 1 })] },
      { match: "/api/lineage/drift", status: 404, body: { error: "Not tracked." } },
      { match: "/api/lineage/audit", body: [] },
    ]);
    render(<DriftPage />);

    expect(await screen.findByText("Tracked schema not found")).toBeInTheDocument();
    expect(screen.queryByText("Could not read this schema's drift")).not.toBeInTheDocument();
  });

  it("names a failed drift read and comes back from it", async () => {
    setRoutes([
      { match: /\/api\/lineage$/, body: [tracked({ id: 1 })] },
      {
        match: "/api/lineage/drift",
        status: 500,
        body: { error: "Could not reach localhost:5432." },
      },
      { match: "/api/lineage/audit", body: [] },
    ]);
    render(<DriftPage />);

    expect(await screen.findByText("Could not read this schema's drift")).toBeInTheDocument();
    expect(screen.getByText("Could not reach localhost:5432.")).toBeInTheDocument();

    // The retry re-reads rather than reloading the page, so a transient outage
    // costs a click and not the reader's place on the screen.
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText("Live schema matches snapshot v3.", { exact: false })
    ).toBeInTheDocument();
  });
});

describe("where the report on screen came from", () => {
  it("says the diff is live and that nothing has been saved yet", async () => {
    setRoutes(
      routesFor(
        [tracked({ id: 1 })],
        detail({ trackedSchemaId: 1, state: "drifted", counts: null, report: emptyReport() })
      )
    );
    render(<DriftPage />);

    // The contradiction these lines exist to resolve: a full drift report under
    // a badge reading "not checked". Both are true — one is this render, the
    // other is the audit trail — and only saying so makes them readable.
    expect(await screen.findByText("Read live on this page load")).toBeInTheDocument();
    expect(
      screen.getByText("Nothing recorded yet. Check drift now saves it.")
    ).toBeInTheDocument();
    // "Nothing recorded" has a second meaning worth telling apart: not watched
    // at all, versus watched regularly and never seen to change.
    expect(screen.getByText(/Automatic checking off/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "turn on" })).toHaveAttribute(
      "href",
      "/test-org/drift?tab=schedule"
    );
  });

  it("names the saved check and the cadence when there are both", async () => {
    setRoutes(
      routesFor(
        [tracked({ id: 1, driftStatus: "in_sync" })],
        detail({
          trackedSchemaId: 1,
          driftIntervalMinutes: 60,
          lastRecorded: {
            status: "in_sync",
            detectedAt: "2026-06-09T14:21:00.000Z",
            acknowledgedAt: null,
            fingerprint: null,
          },
        })
      )
    );
    render(<DriftPage />);

    expect(
      await screen.findByText("Last recorded check · 2026-06-09 14:21 UTC")
    ).toBeInTheDocument();
    expect(screen.getByText(/Checked automatically every 1h/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "change" })).toHaveAttribute(
      "href",
      "/test-org/drift?tab=schedule"
    );
  });

  it("opens the schema in Compare, in this organization, from both of its links", async () => {
    setRoutes(
      routesFor(
        [tracked({ id: 1 })],
        detail({ trackedSchemaId: 1, state: "drifted", report: emptyReport() })
      )
    );
    render(<DriftPage />);

    // The page builds this address once and hands it to the resolution bar,
    // which draws it as given, so the organization has to be in it already.
    // It names only the target and carries no run=1: the source is for the
    // reader to pick, so Compare fills in this schema and waits.
    const href = "/test-org/compare?targetConnection=1&targetSchema=schema_1";
    expect(
      await screen.findByRole("link", { name: /Compare with another database/ })
    ).toHaveAttribute("href", href);
    expect(screen.getByRole("link", { name: /Author a migration/ })).toHaveAttribute("href", href);
  });

  it("says the connection is gone instead of printing a host it no longer has", async () => {
    setRoutes(
      routesFor(
        [tracked({ id: 1, connectionName: null })],
        detail({ trackedSchemaId: 1, connection: null, state: "unreachable" })
      )
    );
    render(<DriftPage />);

    expect(await screen.findByText("Connection removed")).toBeInTheDocument();
    // Compare needs a connection to open against, so the link is withheld
    // rather than offered and then failing.
    expect(
      screen.queryByRole("link", { name: /Compare with another database/ })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Author a migration/ })).not.toBeInTheDocument();
  });
});

describe("the schema picker after a fix", () => {
  it("reads the list again, and keeps the fixed schema on screen", async () => {
    // Two drifted schemas and no schema in the URL, so the page opens on the
    // first. The picker's list was read once, so after a fix it still called
    // the schema drifted while the hero beside it said in sync.
    setRoutes(
      routesFor(
        [tracked({ id: 1, driftStatus: "drifted" }), tracked({ id: 2, driftStatus: "drifted" })],
        detail({ trackedSchemaId: 1, state: "drifted", report: emptyReport() })
      )
    );
    render(<DriftPage />);
    const acknowledge = await screen.findByRole("button", { name: /Acknowledge/ });

    // What the server says once schema 1 is fixed. Schema 2 now has the worst
    // drift, so a page that picked again would move to it.
    setRoutes([
      ...routesFor(
        [tracked({ id: 1, driftStatus: "in_sync" }), tracked({ id: 2, driftStatus: "drifted" })],
        detail({ trackedSchemaId: 1, state: "in_sync" })
      ),
      { match: "/api/lineage/acknowledge", method: "POST", body: { success: true } },
    ]);
    fireEvent.click(acknowledge);

    const listReads = () => fetchCalls.filter((c) => /\/api\/lineage$/.test(c.url));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    // The watch list marks the schema on screen, and now calls it in sync.
    const watchList = within(screen.getByRole("navigation", { name: "Tracked schemas" }));
    await waitFor(() =>
      expect(watchList.getByRole("link", { current: true }).textContent).toContain("In sync")
    );
    expect(watchList.getByRole("link", { current: true }).textContent).toContain("schema_1");
    expect(watchList.getByText("1 of 2 drifted")).toBeInTheDocument();
    const detailReads = fetchCalls
      .filter((c) => c.url.includes("/api/lineage/drift"))
      .map((c) => c.url.split("?")[1]);
    expect(detailReads).toEqual(["trackedSchemaId=1", "trackedSchemaId=1"]);
  });
});

describe("re-baselining from the detail screen", () => {
  it("sends the fingerprint of the differences it is showing", async () => {
    // The detail read says which differences it found. The person accepts
    // those, so the re-baseline has to name them: the route refuses when the
    // live schema has changed since this page read it.
    setRoutes([
      { match: "/api/lineage/rebaseline", method: "POST", body: { success: true } },
      { match: /\/api\/lineage$/, body: [tracked({ id: 1, driftStatus: "drifted" })] },
      {
        match: "/api/lineage/drift",
        body: {
          ...detail({ trackedSchemaId: 1, state: "drifted", report: emptyReport() }),
          fingerprint: "f1ngerpr1nt",
        },
      },
      { match: "/api/lineage/audit", body: [] },
      { match: "/api/computers", body: { computers: [] } },
    ]);
    render(<DriftPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Re-baseline to live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Re-baseline" }));

    await waitFor(() =>
      expect(fetchCalls.some((c) => c.url.includes("/api/lineage/rebaseline"))).toBe(true)
    );
    const sent = fetchCalls.find((c) => c.url.includes("/api/lineage/rebaseline"))!;
    expect(sent.body).toBe(JSON.stringify({ trackedSchemaId: 1, shownFingerprint: "f1ngerpr1nt" }));
  });
});

describe("a drift that was already acknowledged", () => {
  const acknowledgedRoutes = (recordedFingerprint: string) => [
    { match: /\/api\/lineage$/, body: [tracked({ id: 1, driftStatus: "drifted" })] },
    {
      match: "/api/lineage/drift",
      body: {
        ...detail({
          trackedSchemaId: 1,
          state: "drifted",
          report: emptyReport(),
          lastRecorded: {
            status: "drifted",
            detectedAt: "2026-06-09T14:21:00.000Z",
            acknowledgedAt: "2026-06-09T14:21:00.000Z",
            fingerprint: recordedFingerprint,
          },
        }),
        fingerprint: "f1ngerpr1nt",
      },
    },
    { match: "/api/lineage/audit", body: [] },
  ];

  it("says Acknowledged in place of the button", async () => {
    setRoutes(acknowledgedRoutes("f1ngerpr1nt"));
    render(<DriftPage />);

    await screen.findByRole("button", { name: "Re-baseline to live" });
    expect(screen.getByText("Acknowledged")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Acknowledge/ })).toBeNull();
  });

  it("offers the button again when the differences have changed since", async () => {
    setRoutes(acknowledgedRoutes("an-older-drift"));
    render(<DriftPage />);

    expect(await screen.findByRole("button", { name: /Acknowledge/ })).toBeEnabled();
    expect(screen.queryByText("Acknowledged")).toBeNull();
  });
});

describe("the audit tab", () => {
  it("says the history could not be read, rather than that none exists", async () => {
    setSearchParams("tab=audit");
    setRoutes([
      { match: /\/api\/lineage$/, body: [tracked({ id: 1 })] },
      { match: "/api/lineage/audit", status: 500, body: { error: "app db down" } },
    ]);
    render(<DriftPage />);

    expect(await screen.findByText("Could not load the drift history")).toBeInTheDocument();
    expect(screen.queryByText(/No drift checks have been recorded yet/)).not.toBeInTheDocument();
  });

  it("holds back the summary tiles until there is a check to summarise", async () => {
    setSearchParams("tab=audit");
    setRoutes([
      { match: /\/api\/lineage$/, body: [tracked({ id: 1 })] },
      { match: "/api/lineage/audit", body: [] },
    ]);
    render(<DriftPage />);

    expect(
      await screen.findByText(/No drift checks have been recorded yet/)
    ).toBeInTheDocument();
    // Four tiles reading zero over "nothing recorded" summarise nothing; they
    // only make an empty log look like a dashboard that has lost its data.
    expect(screen.queryByText("Recorded checks")).not.toBeInTheDocument();
  });
});

describe("drift checked on the other side of the sync", () => {
  const AT = "2026-11-08T10:00:00.000Z";
  const check = { status: "drifted", summary: "1 table added", checkedAt: AT, source: "scheduled", acknowledged: false };
  const watched = { schema: "public", label: null, intervalMinutes: 60, lastCheckedAt: AT, checks: [check] };

  afterEach(() => removeDesktopBridge());

  it("in a browser, lists what the person's own computers check, and only connections with results", async () => {
    setSearchParams("tab=detail&schema=1");
    setRoutes([
      ...routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })).filter((r) => r.match !== "/api/computers"),
      {
        match: "/api/computers?connections=all",
        body: {
          computers: [
            {
              id: 4,
              name: "Made-up laptop",
              online: false,
              lastSeenAt: AT,
              connections: [
                { id: 1, name: "Home shop", shared: false, drift: [watched] },
                { id: 2, name: "Nothing watched", shared: false, drift: [] },
              ],
            },
            { id: 5, name: "Quiet desktop", online: true, lastSeenAt: AT, connections: [] },
          ],
        },
      },
    ]);
    render(<DriftPage />);

    const list = await screen.findByRole("list", { name: "Drift checked on Made-up laptop" });
    expect(list.textContent).toContain("Drifted");
    expect(list.textContent).toContain("public on Home shop");
    expect(list.textContent).toContain("1 table added");
    expect(screen.getByRole("region", { name: "On your computers" }).textContent).toContain("Offline");
    expect(screen.queryByText("Nothing watched")).not.toBeInTheDocument();
    expect(screen.queryByText("Quiet desktop")).not.toBeInTheDocument();
  });

  it("in a browser, draws nothing when no computer has results, or the person may not compare", async () => {
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);
    await driftRequest();
    await waitFor(() => expect(fetchCalls.some((c) => c.url.includes("/api/computers"))).toBe(true));
    expect(screen.queryByRole("region", { name: "On your computers" })).not.toBeInTheDocument();
  });

  it("in the desktop app, shows what the linked website checks, links to it, and never asks for computers", async () => {
    const bridge = installDesktopBridge();
    bridge.syncDrift.mockResolvedValue({
      linked: true,
      origin: "https://made-up.example.com",
      orgName: "Acme Data",
      orgSlug: "acme-data",
      online: true,
      syncedAt: Date.parse(AT),
      allowed: true,
      schemas: [{ connectionId: 31, connectionName: "Shop", ...watched, label: "Shop tables" }],
    });
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);

    const list = await screen.findByRole("list", { name: "Drift checked by Acme Data" });
    expect(list.textContent).toContain("Shop tables on Shop (public)");
    expect(screen.getByRole("link", { name: "Open on the website" })).toHaveAttribute(
      "href",
      "https://made-up.example.com/acme-data/drift"
    );
    expect(screen.getByRole("region", { name: "Checked by the website" }).textContent).toContain("2026-11-08 10:00 UTC");
    expect(fetchCalls.some((c) => c.url.includes("/api/computers"))).toBe(false);
  });

  it("in the desktop app, draws nothing when not linked or when the website role may not see drift", async () => {
    const bridge = installDesktopBridge();
    bridge.syncDrift.mockResolvedValue({
      linked: true,
      origin: "https://made-up.example.com",
      orgName: "Acme Data",
      orgSlug: "acme-data",
      online: true,
      syncedAt: null,
      allowed: false,
      schemas: [],
    });
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);
    await driftRequest();
    await waitFor(() => expect(bridge.syncDrift).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Checked by the website" })).not.toBeInTheDocument();
  });

  it("in the desktop app, says the website cannot be reached before its first answer", async () => {
    const bridge = installDesktopBridge();
    bridge.syncDrift.mockResolvedValue({
      linked: true,
      origin: "https://made-up.example.com",
      orgName: "Acme Data",
      orgSlug: "acme-data",
      online: false,
      syncedAt: null,
      allowed: false,
      schemas: null,
    });
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);
    const region = await screen.findByRole("region", { name: "Checked by the website" });
    expect(region.textContent).toMatch(/cannot be reached right now/);
    expect(screen.queryByRole("link", { name: "Open on the website" })).not.toBeInTheDocument();
  });

  it("in the desktop app, says nothing while the website's first answer is on its way", async () => {
    const bridge = installDesktopBridge();
    bridge.syncDrift.mockResolvedValue({
      linked: true,
      origin: "https://made-up.example.com",
      orgName: "Acme Data",
      orgSlug: "acme-data",
      online: true,
      syncedAt: null,
      allowed: false,
      schemas: null,
    });
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);
    await driftRequest();
    await waitFor(() => expect(bridge.syncDrift).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Checked by the website" })).not.toBeInTheDocument();
  });

  it("says a schema on a copy of a website connection is checked by the website", async () => {
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1, connectionOnWebsite: true })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);
    expect(await screen.findByText("This connection belongs to the website.")).toBeInTheDocument();
  });

  it("says nothing of the kind for a schema on this side's own connection", async () => {
    setSearchParams("tab=detail&schema=1");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);
    await screen.findByText("Read live on this page load");
    expect(screen.queryByText("This connection belongs to the website.")).not.toBeInTheDocument();
  });
});

describe("stopping tracking from the detail screen", () => {
  /** The DELETE first: the list route answers any method on the same path. */
  function stopRoute(over: { status?: number; body?: unknown } = {}) {
    return {
      match: /\/api\/lineage$/,
      method: "DELETE",
      status: over.status,
      body: over.body ?? { success: true },
    };
  }
  const deletes = () => fetchCalls.filter((c) => c.method === "DELETE");

  it("asks first, then removes it and shows the worst drift left", async () => {
    setSearchParams("tab=detail&schema=1");
    setRoutes([
      stopRoute(),
      ...routesFor(
        [tracked({ id: 1, driftStatus: "in_sync" }), tracked({ id: 2, driftStatus: "drifted" })],
        detail({ trackedSchemaId: 1 })
      ),
    ]);
    render(<DriftPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Stop tracking schema_1 on Local Postgres" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Stop tracking this schema?")).toBeInTheDocument();
    // Two connections can each hold a schema of the same name, so it says which.
    expect(dialog).toHaveTextContent("schema_1 on Local Postgres and its captured snapshots");
    // Opening the dialog removes nothing.
    expect(deletes()).toHaveLength(0);

    // What the server says once schema 1 is gone.
    setRoutes([
      stopRoute(),
      ...routesFor(
        [tracked({ id: 2, driftStatus: "drifted" })],
        detail({ trackedSchemaId: 2, state: "drifted" })
      ),
    ]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop tracking" }));

    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(deletes()[0].body).toBe(JSON.stringify({ id: 1 }));
    // The address no longer names the schema that was removed.
    await waitFor(() => expect(routerCalls.replace).toEqual(["/test-org/drift?tab=detail"]));
    await waitFor(() =>
      expect(
        fetchCalls.filter((c) => c.url.includes("/api/lineage/drift")).map((c) => c.url.split("?")[1])
      ).toEqual(["trackedSchemaId=1", "trackedSchemaId=2"])
    );
  });

  it("keeps the schema on screen and says why when the server refuses", async () => {
    setRoutes([
      stopRoute({ status: 500, body: { error: "Failed to stop tracking this schema." } }),
      ...routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })),
    ]);
    render(<DriftPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Stop tracking schema_1 on Local Postgres" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop tracking" }));

    // The dialog is gone by then, so the failure has to land on the card.
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to stop tracking this schema.");
    expect(screen.getByRole("button", { name: "Stop tracking schema_1 on Local Postgres" })).toBeInTheDocument();
    expect(routerCalls.replace).toEqual([]);
  });

  it("switches the button off for a role that may not stop tracking, and says why", async () => {
    setUser("viewer");
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);

    const stop = await screen.findByRole("button", { name: "Stop tracking schema_1 on Local Postgres" });
    expect(stop).toBeDisabled();
    expect(stop).toHaveAccessibleDescription(
      `Your role (Viewer) can't stop tracking a schema. ` +
        `Ask an admin to turn on "Stop tracking a schema" for this role.`
    );
  });
});

describe("stopping tracking when the drift cannot be shown (U2)", () => {
  const STOP = "Stop tracking schema_1 on Local Postgres";
  const stopRoute = { match: /\/api\/lineage$/, method: "DELETE", body: { success: true } };
  const deletes = () => fetchCalls.filter((c) => c.method === "DELETE");
  const listOf = (list: TrackedSchemaListItem[]) => ({ match: /\/api\/lineage$/, body: list });
  const audit = { match: "/api/lineage/audit", body: [] };
  const failedRead = {
    match: "/api/lineage/drift",
    status: 500,
    body: { error: "Could not reach localhost:5432." },
  };
  const notFound = { match: "/api/lineage/drift", status: 404, body: { error: "Not tracked." } };

  it("offers it under a failed drift read, asks first, then removes the schema", async () => {
    setRoutes([stopRoute, listOf([tracked({ id: 1 })]), failedRead, audit]);
    render(<DriftPage />);

    expect(await screen.findByText("Could not read this schema's drift")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    const dialog = await screen.findByRole("dialog", { name: "Stop tracking this schema?" });
    expect(dialog).toHaveTextContent("schema_1 on Local Postgres and its captured snapshots");
    expect(deletes()).toHaveLength(0);

    setRoutes([stopRoute, listOf([]), failedRead, audit]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop tracking" }));

    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(deletes()[0].body).toBe(JSON.stringify({ id: 1 }));
    expect(await screen.findByText("Nothing tracked yet")).toBeInTheDocument();
  });

  it("offers it when the tracked schema is not found", async () => {
    setRoutes([stopRoute, listOf([tracked({ id: 1 })]), notFound, audit]);
    render(<DriftPage />);

    expect(await screen.findByText("Tracked schema not found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop tracking" }));

    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(deletes()[0].body).toBe(JSON.stringify({ id: 1 }));
  });

  it("keeps it switched off there for a role that may not stop tracking", async () => {
    setUser("viewer");
    for (const [route, title] of [
      [failedRead, "Could not read this schema's drift"],
      [notFound, "Tracked schema not found"],
    ] as const) {
      setRoutes([listOf([tracked({ id: 1 })]), route, audit]);
      render(<DriftPage />);
      expect(await screen.findByText(title)).toBeInTheDocument();
      const stop = screen.getByRole("button", { name: STOP });
      expect(stop).toBeDisabled();
      expect(stop).toHaveAccessibleDescription(
        `Your role (Viewer) can't stop tracking a schema. ` +
          `Ask an admin to turn on "Stop tracking a schema" for this role.`
      );
      cleanup();
    }
  });
});

describe("Stop tracking while the page is waiting (U3, U4)", () => {
  const STOP = "Stop tracking schema_1 on Local Postgres";
  const BUSY = "Stopping tracking of schema_1 on Local Postgres";
  const stopRoute = (how: "ok" | "network down" = "ok") =>
    how === "ok"
      ? { match: /\/api\/lineage$/, method: "DELETE", body: { success: true } }
      : { match: /\/api\/lineage$/, method: "DELETE", networkError: true as const };
  const deletes = () => fetchCalls.filter((c) => c.method === "DELETE");

  it("is off, with no refusal shown, until the session has loaded", async () => {
    setSessionLoading();
    setRoutes(routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })));
    render(<DriftPage />);

    const stop = await screen.findByRole("button", { name: STOP });
    expect(stop).toBeDisabled();
    expect(stop).not.toHaveAttribute("title");
    expect(stop).toHaveAccessibleDescription(
      "Removes its snapshots and drift history. The database is not touched."
    );
    expect(screen.queryByText(/Your role/)).not.toBeInTheDocument();
  });

  it("shows progress and sends one DELETE while the server is answering", async () => {
    setRoutes([stopRoute(), ...routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 }))]);
    render(<DriftPage />);
    const stop = await screen.findByRole("button", { name: STOP });

    const release = holdNext("/api/lineage", "DELETE");
    fireEvent.click(stop);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop tracking" }));

    const busy = await screen.findByRole("button", { name: BUSY });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).toHaveTextContent("Stopping…");
    // A press on the busy button opens no second dialog and sends nothing.
    fireEvent.click(busy);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deletes()).toHaveLength(1);

    setRoutes([stopRoute(), ...routesFor([], detail({ trackedSchemaId: 1 }))]);
    release();
    expect(await screen.findByText("Nothing tracked yet")).toBeInTheDocument();
    expect(deletes()).toHaveLength(1);
  });

  it("takes the schema off the list at once, even when the list cannot be read again", async () => {
    setSearchParams("tab=detail&schema=1");
    setRoutes([
      stopRoute(),
      ...routesFor(
        [tracked({ id: 1, driftStatus: "in_sync" }), tracked({ id: 2, driftStatus: "drifted" })],
        detail({ trackedSchemaId: 1 })
      ),
    ]);
    render(<DriftPage />);
    fireEvent.click(await screen.findByRole("button", { name: STOP }));

    // The DELETE works, the read of the list after it does not.
    setRoutes([
      stopRoute(),
      { match: /\/api\/lineage$/, status: 500, body: { error: "down" } },
      { match: "/api/lineage/drift", body: detail({ trackedSchemaId: 2, state: "drifted" }) },
      { match: "/api/lineage/audit", body: [] },
    ]);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop tracking" }));

    expect(
      await screen.findByRole("button", { name: "Stop tracking schema_2 on Local Postgres" })
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: STOP })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUSY })).not.toBeInTheDocument();
    expect(screen.queryByText("schema_1")).not.toBeInTheDocument();
  });

  it("keeps the schema, says it is still tracked, and lets you try again when the network fails", async () => {
    setRoutes([
      stopRoute("network down"),
      ...routesFor([tracked({ id: 1 })], detail({ trackedSchemaId: 1 })),
    ]);
    render(<DriftPage />);
    fireEvent.click(await screen.findByRole("button", { name: STOP }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop tracking" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Network error while untracking the schema. It is still tracked."
    );
    expect(screen.getByRole("button", { name: STOP })).toBeEnabled();
    expect(routerCalls.replace).toEqual([]);
  });
});
