/** @jest-environment jsdom */

/**
 * Version Sync's replay check, on the approval it shows there.
 *
 * Somebody whose role may not replay asks an Admin to approve one exact
 * replay, and the panel is the last thing they look at before pressing
 * Replay. It used to be able to say a run was approved off the back of an
 * answer that was not about this target at all. The server would still have
 * refused the run, since its own claim is scoped by connection and schema, so
 * what the defect cost was the truth of the screen: you were told to press
 * the button and then turned down.
 *
 * Driving it needs the whole page, because the panel lives inside the replay
 * dialog and the dialog only opens once both ledgers are picked and read. The
 * approvals are read only for somebody who has to ask, or who may answer.
 */

import "@testing-library/jest-dom";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

jest.mock("next-auth/react", () => require("./helpers/render-page").sessionStubs);

import VersionSyncPage from "@/app/[org]/(studio)/versionsync/page";
import { sha256Hex, type ApprovalRow } from "@/components/studio/ApprovalPanel";
import { REQUESTS_CHANGED_EVENT } from "@/lib/roles/access-requests";
import { fingerprintBody } from "@/lib/deploy/approval-fingerprint";
import { HELP_TOPICS } from "@/lib/help";
import {
  type FetchRoute,
  fetchCalls,
  holdNext,
  render,
  resetPageState,
  setCustomRole,
  setRoutes,
  setUser,
} from "./helpers/render-page";

const CONNECTIONS = [
  {
    id: 1,
    name: "Staging",
    host: "staging.internal",
    database_name: "shop",
  },
  {
    id: 2,
    name: "Live",
    host: "live.internal",
    database_name: "shop",
  },
];

const ADD_NOTE = "ALTER TABLE orders ADD COLUMN note text;";

/** One applied-script row, as /api/versionsync/ledger returns it. */
function entry(version: string, appliedAt: string) {
  return {
    scriptName: "app_core",
    version,
    changeType: "additive",
    appliedAt,
    hasSql: true,
    sqlContent: ADD_NOTE,
    downSql: null,
    appliedBy: null,
  };
}

// Staging is one version ahead of Live, and that version is additive, so the
// replay check opens with no breaking or data-loss warning on it.
const SOURCE_LEDGER = [entry("1.0.0", "2026-01-01T00:00:00Z"), entry("2.0.0", "2026-02-01T00:00:00Z")];
const TARGET_LEDGER = [entry("1.0.0", "2026-01-01T00:00:00Z")];

/**
 * The hash the panel matches an approval against.
 *
 * Worked out here with the same two functions the screen uses, because that
 * spelling IS the contract: the route hashes the scripts it was sent and
 * stores the result, and the dialog hashes the run in front of the reader and
 * compares. A row carrying any other value would simply never match, and the
 * test would pass while showing an unapproved panel for the wrong reason.
 */
async function runFingerprint() {
  return sha256Hex(
    fingerprintBody([{ scriptName: "app_core", version: "2.0.0", sqlContent: ADD_NOTE }])
  );
}

function approval(runHash: string, over: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: 7,
    target_version: "2.0.0",
    run_fingerprint: runHash,
    migration_count: 1,
    breaking_count: 0,
    requested_by: "someone.else@example.com",
    run_by_requester: true,
    requested_at: "2026-02-02T00:00:00Z",
    status: "approved",
    decided_by: "reviewer@example.com",
    decided_at: "2026-02-02T01:00:00Z",
    self_approved: false,
    note: null,
    used_at: null,
    action: "deploy",
    expires_at: null,
    ...over,
  };
}

/**
 * Everything the page reads before the replay dialog can open.
 *
 * The ledger and the schema lookup are answered per connection, since the
 * whole point of the screen is that the two sides are different databases —
 * one answer for both would make Source and Target indistinguishable and no
 * test here could tell which one a reply belonged to.
 */
function baseRoutes(): FetchRoute[] {
  return [
    { match: "/api/connections", body: CONNECTIONS },
    { match: "/api/scripts/schemas", body: { schemas: ["public"] } },
    {
      match: "/api/versionsync/ledger",
      body: (url: string) =>
        url.includes("connectionId=1") ? { entries: SOURCE_LEDGER } : { entries: TARGET_LEDGER },
    },
    {
      match: "/api/lineage/lookup",
      body: (url: string) =>
        url.includes("connectionId=2")
          ? { tracked: true, driftStatus: "in_sync" }
          : { tracked: true, driftStatus: "in_sync" },
    },
  ];
}

/** The reviewer's decision lands; it is the re-read afterwards that is at stake. */
const DECIDE: FetchRoute = {
  match: /\/api\/deploy\/approvals\/\d+$/,
  method: "POST",
  body: { approval: { id: 7, status: "rejected" } },
};

/**
 * Choose a connection and then a schema in one of the two pickers.
 *
 * An empty picker is one button, "Choose a connection and schema". Once it
 * holds a connection it has a Change button named after its side.
 */
async function pick(side: "source" | "target", connection: RegExp, schema: string) {
  const change = screen.queryByRole("button", { name: `Change ${side} connection and schema` });
  const empty = screen.queryAllByRole("button", { name: "Choose a connection and schema" });
  // Source comes first on the page, so an empty Target is the last empty one.
  fireEvent.click(change ?? (side === "source" ? empty[0] : empty[empty.length - 1]));

  const panel = screen.getByRole("dialog");
  // A picker that holds a connection opens on its schemas; step back first.
  const back = within(panel).queryByRole("button", { name: "Back to connections" });
  if (back) fireEvent.click(back);
  const connections = within(panel).getByRole("group", { name: "Connections" });
  fireEvent.click(within(connections).getByRole("button", { name: connection }));
  // The schemas are read from the connection, so the row arrives a moment later.
  const row = await waitFor(() =>
    within(within(panel).getByRole("group", { name: "Schemas" })).getByRole("button", { name: schema })
  );
  // Choosing a schema shuts the panel.
  fireEvent.click(row);
}

/** Pick Staging, then Live, which puts the one version Live is missing on screen. */
async function pickStagingToLive() {
  render(<VersionSyncPage />);
  await screen.findAllByRole("button", { name: "Choose a connection and schema" });

  await pick("source", /Staging/, "public");
  await pick("target", /Live/, "public");
}

/** Pick Staging → Live, then open the replay check for the one missing version. */
async function openReplayCheck() {
  await pickStagingToLive();
  fireEvent.click(await screen.findByRole("button", { name: "Replay 1 version" }));
}

// The page's own Replay button has the same name as the one in the check, so
// the check's button is looked for inside the dialog.
const replayInCheck = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Replay 1 version" });
const findReplayInCheck = () => waitFor(replayInCheck);

beforeEach(() => resetPageState());
afterEach(() => cleanup());

/**
 * What is NOT below, and why.
 *
 * The fix stores the approvals against the `connectionId schema` they were
 * read for and ignores an answer whose key no longer matches. Nothing here
 * exercises that comparison, because the target cannot change while the panel
 * is on screen: the panel lives in the replay dialog, the dialog is a modal
 * whose backdrop closes it on the first click outside, and the body is mounted
 * fresh each time it opens — so no reply can arrive for a target this panel is
 * no longer showing. Driving it anyway would mean clicking a dropdown the
 * backdrop covers, which is a test of something no reader can do.
 *
 * The key comparison is therefore a guard against a change to the page above
 * it, not against anything reachable today, and it is the SECOND half of the
 * fix that carries the defect: rows emptied when a read fails, and a loading
 * state that covers a re-read of the same target. Both are below, and both
 * fail when their half is undone.
 */
describe("the page header", () => {
  it("shows the page's name and the one line from its help file", async () => {
    setRoutes(baseRoutes());
    render(<VersionSyncPage />);

    expect(await screen.findByRole("heading", { level: 1, name: "Version Sync" })).toBeInTheDocument();
    expect(screen.getByText(HELP_TOPICS["/versionsync"].blurb)).toBeInTheDocument();
  });

  it("says what the Replay button does in the note beside the list, for a role that may replay", async () => {
    setRoutes(baseRoutes());
    await pickStagingToLive();

    fireEvent.click(await screen.findByRole("button", { name: "Help: Missing on the Target" }));
    expect(screen.getByRole("note")).toHaveTextContent(/The Replay button runs 1 version, after a check you confirm\./);
  });
});

/** The address setUser("viewer") signs in with. */
const ME = "viewer@example.com";

const PENDING = { status: "pending", decided_by: null, decided_at: null } as const;

describe("the replay check's approval, for somebody who has to ask", () => {
  beforeEach(() => setUser("viewer"));

  it("reads their own approval that covers this exact replay", async () => {
    const hash = await runFingerprint();
    setRoutes([
      ...baseRoutes(),
      {
        match: /\/api\/deploy\/approvals\?/,
        method: "GET",
        body: { approvals: [approval(hash, { requested_by: ME })] },
      },
    ]);

    await openReplayCheck();

    expect(await screen.findByText("Approved for you, once")).toBeInTheDocument();
    expect(screen.getByText(/reviewer@example.com/)).toBeInTheDocument();
    await waitFor(() => expect(replayInCheck()).toBeEnabled());
    // A dry run runs the SQL too, so it stays shut for somebody who may only
    // run with an approval.
    expect(screen.getByRole("button", { name: "Dry run" })).toBeDisabled();
  });

  it("keeps Replay shut until an Admin has said yes", async () => {
    const hash = await runFingerprint();
    setRoutes([
      ...baseRoutes(),
      {
        match: /\/api\/deploy\/approvals\?/,
        method: "GET",
        body: { approvals: [approval(hash, { requested_by: ME, ...PENDING })] },
      },
    ]);

    await openReplayCheck();

    expect(await screen.findByText("Waiting for an Admin")).toBeInTheDocument();
    expect(replayInCheck()).toBeDisabled();
  });

  it("does not count an approval somebody else asked for", async () => {
    // The route lets a person spend only the approval they asked for.
    const hash = await runFingerprint();
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [approval(hash)] } },
    ]);

    await openReplayCheck();

    expect(await screen.findByText("Needs an Admin's approval")).toBeInTheDocument();
    expect(replayInCheck()).toBeDisabled();
  });

  it("says the approval state is unknown when the list cannot be read", async () => {
    setRoutes([
      ...baseRoutes(),
      {
        match: /\/api\/deploy\/approvals\?/,
        method: "GET",
        status: 500,
        body: { error: "The approvals table is unreachable." },
      },
    ]);

    await openReplayCheck();

    // Not the same as "there are none": an empty list would read as "Needs an
    // Admin's approval", which claims the list was checked.
    expect(await screen.findByText("Approval state unknown")).toBeInTheDocument();
    expect(screen.getByText("The approvals table is unreachable.")).toBeInTheDocument();
  });
});

describe("the replay check's approval, for somebody who may answer", () => {
  it("shows no approval panel when nobody has asked for this replay", async () => {
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
    ]);

    await openReplayCheck();

    await waitFor(() => expect(replayInCheck()).toBeEnabled());
    expect(screen.queryByText(/Needs an/)).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("stops repeating an old ask once a re-read of the approvals fails", async () => {
    const hash = await runFingerprint();
    const readRoute = (route: FetchRoute): FetchRoute[] => [...baseRoutes(), route, DECIDE];
    setRoutes(
      readRoute({
        match: /\/api\/deploy\/approvals\?/,
        method: "GET",
        body: { approvals: [approval(hash, PENDING)] },
      })
    );

    await openReplayCheck();
    expect(await screen.findByText("Waiting for your answer")).toBeInTheDocument();

    // The approvals go out of reach between the decision and the re-read that
    // follows it, the one moment where a stale list is guaranteed to exist.
    setRoutes(
      readRoute({
        match: /\/api\/deploy\/approvals\?/,
        method: "GET",
        status: 500,
        body: { error: "The approvals table went away." },
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));

    // The defect: the rows were kept when the read that should have replaced
    // them failed, so the panel went on showing an ask that had just been
    // answered, from the last list it managed to read.
    await waitFor(() =>
      expect(screen.queryByText("Waiting for your answer")).not.toBeInTheDocument()
    );
    expect(screen.queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
  });

  it("does not keep answering from the old list while it is being re-read", async () => {
    const hash = await runFingerprint();
    // What the table would say, as the decision changes it underneath.
    let row = approval(hash, PENDING);
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: () => ({ approvals: [row] }) },
      DECIDE,
    ]);

    await openReplayCheck();
    await screen.findByText("Waiting for your answer");

    // The decision lands, and the re-read that follows it is held, so the
    // moment between "decided" and "read back" is one the test can look at.
    row = approval(hash);
    const releaseReread = holdNext("/api/deploy/approvals", "GET");
    fireEvent.click(screen.getByRole("button", { name: "Approve this run" }));

    // Until that answer comes back the panel has nothing current to say, and
    // the list it is holding is the one the decision has just made old.
    expect(await screen.findByText("Reading the approvals for this target…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve this run" })).not.toBeInTheDocument();

    releaseReread();
    // The ask is answered, so there is nothing left to show a panel for.
    await waitFor(() =>
      expect(screen.queryByText("Reading the approvals for this target…")).not.toBeInTheDocument()
    );
    expect(screen.getByText("Run approved.")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for your answer")).not.toBeInTheDocument();
  });
});

describe("the number beside Requests on the rail", () => {
  const heard = jest.fn();
  beforeEach(() => {
    heard.mockClear();
    window.addEventListener(REQUESTS_CHANGED_EVENT, heard);
  });
  afterEach(() => window.removeEventListener(REQUESTS_CHANGED_EVENT, heard));

  it("is told when a decision is made here", async () => {
    const hash = await runFingerprint();
    let row = approval(hash, PENDING);
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: () => ({ approvals: [row] }) },
      DECIDE,
    ]);
    await openReplayCheck();
    await screen.findByText("Waiting for your answer");
    expect(heard).not.toHaveBeenCalled();

    row = approval(hash);
    fireEvent.click(screen.getByRole("button", { name: "Approve this run" }));
    expect(await screen.findByText("Run approved.")).toBeInTheDocument();
    expect(heard).toHaveBeenCalled();
  });

  it("is told when a replay has run here", async () => {
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
      { match: "/api/scripts/apply", method: "POST", body: { success: true, results: [] } },
    ]);
    await openReplayCheck();
    const replay = await findReplayInCheck();
    await waitFor(() => expect(replay).toBeEnabled());
    expect(heard).not.toHaveBeenCalled();

    fireEvent.click(replay);
    await screen.findByText(/^Replayed 1 version onto /);
    expect(heard).toHaveBeenCalled();
  });
});

describe("what the replay check says about where it runs and its dry run", () => {
  it("names the saved connection, not just the schema", async () => {
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
    ]);
    await openReplayCheck();
    expect(await screen.findByRole("heading", { name: /onto Live, public\?$/ })).toBeInTheDocument();
  });

  it("warns when a rollback failed in the dry run, as a status the reader is told about", async () => {
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
      {
        match: "/api/scripts/apply",
        method: "POST",
        body: {
          success: true,
          dryRun: true,
          results: [
            {
              script_name: "orders",
              version: "2.0.0",
              status: "rehearsed",
              rollbackCheck: "failed",
              rollbackError: 'column "note" does not exist',
            },
          ],
        },
      },
    ]);
    await openReplayCheck();
    const dry = await screen.findByRole("button", { name: "Dry run" });
    await waitFor(() => expect(dry).toBeEnabled());
    fireEvent.click(dry);

    const title = await screen.findByText("Dry run clean: rehearsed 1 version on Live, public. Nothing was written.");
    expect(title.closest('[role="status"]')).not.toBeNull();
    expect(
      screen.getByText(
        /failed in the rehearsal: column "note" does not exist\. The replay saves this rollback on the Target as it is/
      )
    ).toBeInTheDocument();
    // A warning only: the replay itself stays open.
    expect(replayInCheck()).toBeEnabled();
  });
});

describe("what the replay check says about a rollback the dry run did not see work", () => {
  function dryRunAnswering(result: Record<string, unknown>): FetchRoute[] {
    return [
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
      {
        match: "/api/scripts/apply",
        method: "POST",
        body: {
          success: true,
          dryRun: true,
          results: [{ script_name: "app_core", version: "2.0.0", status: "rehearsed", ...result }],
        },
      },
    ];
  }

  async function dryRun() {
    await openReplayCheck();
    const dry = await screen.findByRole("button", { name: "Dry run" });
    await waitFor(() => expect(dry).toBeEnabled());
    fireEvent.click(dry);
    await screen.findByText("Dry run clean: rehearsed 1 version on Live, public. Nothing was written.");
  }

  it("says a rollback was not checked, with the reason", async () => {
    const note = "It calls setval, which a rehearsal cannot undo, so it was not tried.";
    setRoutes(dryRunAnswering({ rollbackCheck: "not_checked", rollbackNote: note }));
    await dryRun();
    expect(screen.getByText(new RegExp(`was not checked\\. ${note.replace(/[.]/g, "\\.")}`))).toBeInTheDocument();
    expect(replayInCheck()).toBeEnabled();
  });

  it("says a rollback ran with warnings", async () => {
    setRoutes(dryRunAnswering({ rollbackCheck: "ok", rollbackWarnings: ["there is no transaction in progress"] }));
    await dryRun();
    expect(
      screen.getByText(/ran in the rehearsal, but PostgreSQL warned: there is no transaction in progress\./)
    ).toBeInTheDocument();
  });
});

describe("a version retired in the GitHub registry", () => {
  /** What /api/github/pull lists for one version. */
  function pulled(over: Record<string, unknown>) {
    return {
      database_name: "shop",
      schema_name: "public",
      script_name: "app_core",
      version: "2.0.0",
      path: "shop/public/app_core/v2.0.0.sql",
      sql_content: ADD_NOTE,
      rollback_state: "none",
      ...over,
    };
  }
  const threeOnSource: FetchRoute = {
    match: "/api/versionsync/ledger",
    body: (url: string) =>
      url.includes("connectionId=1")
        ? { entries: [...SOURCE_LEDGER, entry("3.0.0", "2026-03-01T00:00:00Z")] }
        : { entries: TARGET_LEDGER },
  };

  it("is marked Retired, cannot be replayed, and holds the versions after it", async () => {
    setRoutes([
      threeOnSource,
      // The note names it "v2.0", which is the same version.
      { match: "/api/github/pull", body: { ok: true, scripts: [pulled({ version: "2.0", retired: true })], warnings: [] } },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByText("Retired")).toBeInTheDocument();
    expect(
      screen.getByText("Retired, so it can't be replayed. Runs stop before this version")
    ).toBeInTheDocument();
    expect(
      screen.getByText(/is retired in the GitHub registry, and a retired version can't be run on a database\./)
    ).toBeInTheDocument();
    expect(screen.getByText(/delete its retired note in GitHub, then reload this page\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Replay / })).toBeNull();
    // Nothing was sent to the apply route.
    expect(fetchCalls.some((call) => call.url.includes("/api/scripts/apply"))).toBe(false);
  });

  it("still offers the versions before it", async () => {
    setRoutes([
      threeOnSource,
      { match: "/api/github/pull", body: { ok: true, scripts: [pulled({ version: "3.0.0", retired: true })], warnings: [] } },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByText("Retired")).toBeInTheDocument();
    // The one button replays only what a run can reach: v2.0.0, not v3.0.0 or v4.0.0.
    expect(screen.getByRole("button", { name: "Replay 1 version" })).toBeEnabled();
    expect(screen.getByText("The first version runs in one transaction: all of it or none.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Replay [2-9]/ })).toBeNull();
  });

  it("is not marked from a note in another database, schema or script group", async () => {
    setRoutes([
      {
        match: "/api/github/pull",
        body: {
          ok: true,
          scripts: [
            pulled({ database_name: "other", retired: true }),
            pulled({ schema_name: "audit", retired: true }),
            pulled({ script_name: "reports", retired: true }),
            pulled({}),
          ],
          warnings: [],
        },
      },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByRole("button", { name: "Replay 1 version" })).toBeEnabled();
    await waitFor(() => expect(fetchCalls.some((call) => call.url.includes("/api/github/pull"))).toBe(true));
    expect(screen.queryByText("Retired")).toBeNull();
  });

  it("leaves the list as it is when GitHub cannot be read", async () => {
    setRoutes([
      { match: "/api/github/pull", status: 502, body: { ok: false, error: "GitHub could not be reached." } },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByRole("button", { name: "Replay 1 version" })).toBeEnabled();
    expect(screen.queryByText("Retired")).toBeNull();
  });

  it("shows the server's refusal when a version was retired after the list was read", async () => {
    const refused =
      'v2.0.0 of "app_core" is retired. A retired version can\'t be run on a database, so nothing was run. ' +
      "A database that already ran it can still roll it back. To bring a retired version back, delete its retired note in GitHub.";
    setRoutes([
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
      {
        match: "/api/scripts/apply",
        method: "POST",
        status: 409,
        body: { success: false, code: "version_retired", error: refused, retired: [{ scriptName: "app_core", version: "2.0.0" }] },
      },
    ]);
    await openReplayCheck();
    const replay = await findReplayInCheck();
    await waitFor(() => expect(replay).toBeEnabled());
    fireEvent.click(replay);

    expect(await screen.findByText("Replay refused. None of its versions were applied")).toBeInTheDocument();
    expect(screen.getByText(refused)).toBeInTheDocument();
  });
});

describe("what the replay check says about deleting rows", () => {
  /** The usual routes, with the SQL of the one version to replay swapped. */
  function routesReplaying(sql: string): FetchRoute[] {
    const source = [SOURCE_LEDGER[0], { ...SOURCE_LEDGER[1], sqlContent: sql }];
    return [
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1") ? { entries: source } : { entries: TARGET_LEDGER },
      },
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
    ];
  }

  it("says a TRUNCATE deletes rows", async () => {
    setRoutes(routesReplaying("TRUNCATE notes;"));

    await openReplayCheck();

    expect(await screen.findByText("1 migration deletes rows")).toBeInTheDocument();
    expect(screen.getByText(/This replay contains TRUNCATE\. Those take rows out of a live table/)).toBeInTheDocument();
    // The warning only tells: there is no box to tick.
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("says SQL it could not read may delete rows, not that it does", async () => {
    // EXECUTE in a DO block runs SQL from a string. The reader cannot see what
    // the string will be, so the box must not say that rows are deleted.
    setRoutes(
      routesReplaying("DO $$\nBEGIN\n  EXECUTE 'ANALYZE ' || 'notes';\nEND\n$$;")
    );

    await openReplayCheck();

    expect(await screen.findByText("1 migration may delete rows")).toBeInTheDocument();
    expect(screen.getByText(/Part of the SQL could not be read: an EXECUTE inside a DO block/)).toBeInTheDocument();

    expect(screen.queryByText(/Those take rows out of a live table/)).not.toBeInTheDocument();
    expect(screen.queryByText(/migration deletes rows/)).not.toBeInTheDocument();
  });
});

describe("who may replay", () => {
  it("lets a role without Deploy: Run ask an Admin to approve one exact replay", async () => {
    // A replay writes to the Target through the same apply route Deploy uses,
    // so it needs the same box, or an Admin's yes for that exact replay. The
    // list stays, the Run buttons stay (pressing one opens the check, which
    // asks), and the note above the list says how it works once.
    setUser("viewer");
    setRoutes(baseRoutes());

    await pickStagingToLive();

    expect(await screen.findByText("A replay here needs an Admin's approval")).toBeInTheDocument();
    expect(screen.getByText(/you can run it once, within 7 days/)).toBeInTheDocument();
    expect(screen.queryByText("You can read this list, but not replay it")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Replay 1 version" })).toBeInTheDocument();
  });

  it("does not read approvals for a role that may replay by itself and may not answer", async () => {
    // No route here answers /api/deploy/approvals, so asking for it would
    // fail the test outright.
    setCustomRole("deployer", "Deployer", ["version_sync:read", "deploy:read", "deploy:run"]);
    setRoutes(baseRoutes());

    await openReplayCheck();

    await waitFor(() => expect(replayInCheck()).toBeEnabled());
    expect(screen.getByRole("button", { name: "Dry run" })).toBeEnabled();
    expect(screen.queryByText("Approval state unknown")).not.toBeInTheDocument();
    expect(fetchCalls.some((call) => call.url.includes("/api/deploy/approvals"))).toBe(false);
  });

  it("keeps Replay shut for a role that has to ask but may not read approvals", async () => {
    // The panel must say "unknown" rather than read the list it never
    // fetched as an empty one.
    setCustomRole("reader", "Reader", ["version_sync:read", "deploy:read"]);
    setRoutes(baseRoutes());

    await openReplayCheck();

    expect(await screen.findByText("Approval state unknown")).toBeInTheDocument();
    expect(screen.getByText(/^Your role \(Reader\) can't see approval requests\./)).toBeInTheDocument();
    expect(fetchCalls.some((call) => call.url.includes("/api/deploy/approvals"))).toBe(false);
    expect(replayInCheck()).toBeDisabled();
  });
});

describe("the version line", () => {
  /** What each step of the line says, read the way a screen reader would. */
  async function lineSteps() {
    const line = await screen.findByRole("region", { name: "The Source's versions" });
    return within(line)
      .getAllByRole("listitem")
      .map((step) => step.textContent);
  }

  it("draws the Source's versions in order, with a pin where the Target has got to", async () => {
    setRoutes(baseRoutes());
    await pickStagingToLive();

    // v1.0.0 is on both, so the Target's pin sits on it; v2.0.0 is the one a
    // replay can run, and the newest the Source has.
    expect(await lineSteps()).toEqual(["Targetv1.0.0on the Target", "Sourcev2.0.0can run"]);
  });

  it("marks the version every run stops before, and the ones waiting behind it", async () => {
    // v2.0.0 was applied before its SQL was stored, so nothing can be sent for
    // it, and v3.0.0 cannot run until it has.
    const source = [
      SOURCE_LEDGER[0],
      { ...SOURCE_LEDGER[1], hasSql: false, sqlContent: null },
      entry("3.0.0", "2026-03-01T00:00:00Z"),
    ];
    setRoutes([
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1") ? { entries: source } : { entries: TARGET_LEDGER },
      },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await lineSteps()).toEqual([
      "Targetv1.0.0on the Target",
      "v2.0.0runs stop here",
      "Sourcev3.0.0waits",
    ]);
    // And nothing is offered to run, on the line or in the list.
    expect(screen.queryByRole("button", { name: /^Replay / })).toBeNull();
  });

  it("is not drawn for a Source with nothing applied", async () => {
    setRoutes([
      { match: "/api/versionsync/ledger", body: { entries: [] } },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByText("Nothing to copy from the Source")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "The Source's versions" })).toBeNull();
  });
});

describe("picking the pair", () => {
  it("picks a connection's only schema by itself", async () => {
    setRoutes(baseRoutes());
    render(<VersionSyncPage />);
    const [first] = await screen.findAllByRole("button", { name: "Choose a connection and schema" });
    fireEvent.click(first);
    const panel = screen.getByRole("dialog");
    fireEvent.click(
      within(within(panel).getByRole("group", { name: "Connections" })).getByRole("button", { name: /Staging/ })
    );

    // The ledger is read only once a schema is chosen, and nobody chose one.
    await waitFor(() =>
      expect(
        fetchCalls.some(
          (call) =>
            call.url.includes("/api/versionsync/ledger") &&
            call.url.includes("connectionId=1") &&
            call.url.includes("schema=public")
        )
      ).toBe(true)
    );
  });
});

describe("versions only the Target has", () => {
  it("are explained in plain words, not as a broken state", async () => {
    setRoutes([
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1")
            ? { entries: SOURCE_LEDGER }
            : { entries: [...SOURCE_LEDGER, entry("3.0.0", "2026-03-01T00:00:00Z")] },
      },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByText("The Target has 1 version the Source never ran")).toBeInTheDocument();
    expect(
      screen.getByText(
        "It reached the Target through Deploy or Quick run. That is normal. Version Sync only copies " +
          "from the Source to the Target, so it leaves this one alone. To copy it the other way, swap the two."
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Only on the Target:")).toBeInTheDocument();
    expect(screen.getByText(/^app_core v3\.0\.0 · /)).toBeInTheDocument();
    expect(screen.queryByText(/diverged/)).toBeNull();
  });

  it("can be copied the other way with the Swap button in the note", async () => {
    setRoutes([
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1")
            ? { entries: SOURCE_LEDGER }
            : { entries: [...SOURCE_LEDGER, entry("3.0.0", "2026-03-01T00:00:00Z")] },
      },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();
    await screen.findByText("The Target has 1 version the Source never ran");

    // Two buttons swap: the round one between the pickers, and this one.
    const swaps = screen.getAllByRole("button", { name: "Swap Source and Target" });
    expect(swaps).toHaveLength(2);
    fireEvent.click(swaps[1]);

    // Live is the Source now, so its extra version is the one to replay.
    expect(await screen.findByRole("heading", { name: "Missing on the Target (1)" })).toBeInTheDocument();
    expect(screen.getByText(/^Recorded on Live, /)).toBeInTheDocument();
    expect(screen.queryByText(/the Source never ran/)).toBeNull();
  });

  it("offer no swap when the Source is already past them, so a swap could copy nothing", async () => {
    // The Target ran app_core 1.5.0, the Source never did, and the Source is
    // already at 2.0.0. Swapped, 1.5.0 would sit below the new Target's 2.0.0,
    // and a replay can only move a script group forward.
    setRoutes([
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1")
            ? { entries: SOURCE_LEDGER }
            : { entries: [...TARGET_LEDGER, entry("1.5.0", "2026-01-15T00:00:00Z")] },
      },
      ...baseRoutes(),
    ]);
    await pickStagingToLive();

    expect(await screen.findByText("The Target has 1 version the Source never ran")).toBeInTheDocument();
    expect(
      screen.getByText(
        "It reached the Target through Deploy or Quick run. That is normal. Version Sync only copies " +
          "from the Source to the Target, so it leaves this one alone."
      )
    ).toBeInTheDocument();
    // Only the round button between the pickers is left.
    expect(screen.getAllByRole("button", { name: "Swap Source and Target" })).toHaveLength(1);
  });
});

describe("the plain words on the page", () => {
  it("shows the three steps and what a version is before anything is picked", async () => {
    setRoutes(baseRoutes());
    render(<VersionSyncPage />);

    const steps = within(await screen.findByRole("list", { name: "How Version Sync works" }))
      .getAllByRole("listitem")
      .map((step) => step.textContent);
    expect(steps).toEqual([
      "1Pick the schema that is ahead. That is the Source.",
      "2Pick the one that is behind. That is the Target.",
      "3Replay what is missing, oldest first, in one transaction.",
    ]);
    expect(await screen.findByText("1 · Source, the one ahead")).toBeInTheDocument();
    expect(screen.getByText("2 · Target, the one behind")).toBeInTheDocument();
    expect(screen.getByText("What is a version?")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Deploy, Quick run and replays here record a version each time they run a script. Versions live in " +
          "script groups: one group per Migration name, each new version numbered after the last."
      )
    ).toBeInTheDocument();
  });

  it("says how many versions each side has recorded", async () => {
    setRoutes(baseRoutes());
    await pickStagingToLive();

    expect(await screen.findByText("2 versions recorded")).toBeInTheDocument();
    expect(screen.getByText("1 version recorded")).toBeInTheDocument();
  });

  it("points an empty Source at Compare & Author", async () => {
    setRoutes([{ match: "/api/versionsync/ledger", body: { entries: [] } }, ...baseRoutes()]);
    await pickStagingToLive();

    expect(await screen.findByText("Nothing to copy from the Source")).toBeInTheDocument();
    expect(
      screen.getByText(
        "A version is recorded each time Deploy, Quick run or a replay here runs a script. " +
          "Nothing has run on Staging that way yet. Changes made by hand record no version."
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Compare them in Compare & Author" })).toHaveAttribute(
      "href",
      expect.stringMatching(/\/compare$/)
    );
  });
});

describe("the missing list", () => {
  /** A Source three versions ahead, in two script groups that took turns. */
  const AHEAD = [
    SOURCE_LEDGER[0],
    SOURCE_LEDGER[1],
    { ...entry("1.0.0", "2026-03-01T00:00:00Z"), scriptName: "customer_emails" },
    entry("3.0.0", "2026-04-01T00:00:00Z"),
  ];

  beforeEach(() =>
    setRoutes([
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1") ? { entries: AHEAD } : { entries: TARGET_LEDGER },
      },
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
      { match: "/api/scripts/apply", method: "POST", body: { success: true, results: [] } },
    ])
  );

  it("puts each version under its script group, numbered in run order, and says where it was recorded", async () => {
    await pickStagingToLive();

    expect(await screen.findByRole("heading", { name: "Missing on the Target (3)" })).toBeInTheDocument();
    expect(screen.getByText("numbered in run order")).toBeInTheDocument();

    const core = screen.getByRole("region", { name: "Script group app_core" });
    expect(within(core).getByText("2 missing")).toBeInTheDocument();
    expect(within(core).getAllByRole("listitem").map((row) => row.querySelector("b")?.textContent)).toEqual([
      "v2.0.0",
      "v3.0.0",
    ]);
    const emails = screen.getByRole("region", { name: "Script group customer_emails" });
    expect(within(emails).getByText("1 missing")).toBeInTheDocument();
    expect(within(emails).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getAllByText(/^Recorded on Staging, /)).toHaveLength(3);
    // Numbered in run order across the groups: app_core runs first and last.
    const order = (region: HTMLElement) =>
      within(region).getAllByRole("listitem").map((row) => row.querySelector(".vs-row-num")?.textContent);
    expect(order(core)).toEqual(["Run order 1", "Run order 3"]);
    expect(order(emails)).toEqual(["Run order 2"]);
  });

  /** An apply route that ran all three in one transaction and rolled it back at app_core `failedAt`. */
  function failingReplayRoutes(failedAt: string) {
    const run = [
      { script_name: "app_core", version: "2.0.0" },
      { script_name: "customer_emails", version: "1.0.0" },
      { script_name: "app_core", version: "3.0.0" },
    ];
    const error = 'column "email" of relation "customers" already exists';
    setRoutes([
      {
        match: "/api/scripts/apply",
        method: "POST",
        status: 500,
        body: {
          success: false,
          dryRun: false,
          error,
          results: run.map((row) =>
            row.script_name === "app_core" && row.version === failedAt
              ? { ...row, status: "failed", error }
              : { ...row, status: "skipped" }
          ),
        },
      },
      {
        match: "/api/versionsync/ledger",
        body: (url: string) =>
          url.includes("connectionId=1") ? { entries: AHEAD } : { entries: TARGET_LEDGER },
      },
      ...baseRoutes(),
      { match: /\/api\/deploy\/approvals\?/, method: "GET", body: { approvals: [] } },
    ]);
  }

  /** Replays all three from the page and confirms in the check. */
  async function replayAllThree() {
    await pickStagingToLive();
    fireEvent.click(await screen.findByRole("button", { name: "Replay 3 versions" }));
    const check = await screen.findByRole("dialog");
    const replay = within(check).getByRole("button", { name: "Replay 3 versions" });
    await waitFor(() => expect(replay).toBeEnabled());
    fireEvent.click(replay);
  }

  it("says which version a failed replay stopped at and offers the versions before it", async () => {
    failingReplayRoutes("3.0.0");
    await replayAllThree();

    expect(
      await screen.findByText(
        "It failed at app_core v3.0.0. The 2 versions before it ran without an error, then the whole run was rolled back."
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Replay failed. None of its versions were applied");

    fireEvent.click(screen.getByRole("button", { name: "Replay the 2 versions before it" }));
    const check = await screen.findByRole("dialog");
    expect(within(check).getByRole("button", { name: "Replay 2 versions" })).toBeInTheDocument();
  });

  it("offers no shorter replay when the first version failed", async () => {
    failingReplayRoutes("2.0.0");
    await replayAllThree();

    expect(await screen.findByText("It failed at app_core v2.0.0, the first version in the run.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /before it$/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Read the Target's ledger again" })).toBeInTheDocument();
  });

  it("replays all of them with one button, in the order the Source ran them", async () => {
    await pickStagingToLive();

    expect(
      await screen.findByText("All three run in one transaction: all of them or none.")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Replay 3 versions" }));

    // The check opens for all three. Its own button counts them too.
    const check = await screen.findByRole("dialog");
    const replay = within(check).getByRole("button", { name: "Replay 3 versions" });
    await waitFor(() => expect(replay).toBeEnabled());
    fireEvent.click(replay);
    await screen.findByText(/^Replayed 3 versions onto /);
    const sent = await waitFor(() => {
      const call = fetchCalls.find((c) => c.url.includes("/api/scripts/apply") && c.body?.includes('"dryRun":false'));
      expect(call).toBeDefined();
      return call!;
    });
    expect(
      (JSON.parse(String(sent.body)).scripts as { script_name: string; version: string }[]).map(
        (script) => `${script.script_name} ${script.version}`
      )
    ).toEqual(["app_core 2.0.0", "customer_emails 1.0.0", "app_core 3.0.0"]);
  });
});
