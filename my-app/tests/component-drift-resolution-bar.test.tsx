/** @jest-environment jsdom */

/**
 * The three resolution actions for one drifted schema, plus the re-check that
 * sits inside the same bar.
 *
 * Tested at the component rather than through the screen that uses it. The bar
 * is rendered once today, inside the drift page's hero, and in three different
 * shapes of that hero — but the thing worth pinning down, that these four
 * buttons block one another, belongs to the bar itself and would have to be
 * re-pinned from scratch at every screen that adopted it next.
 *
 * And who may use them. Re-baselining and acknowledging change how the schema
 * is tracked, so both need Drift tracking: Update; the re-check needs Run. A
 * role without a box sees the buttons it would need switched off, and each
 * reason said once, under the bar, rather than beside every button it turns
 * off. The re-check is asked to keep quiet beside itself for that reason.
 *
 * What is NOT here:
 *  - The re-check button's own behaviour — what it sends, what it does with the
 *    answer, and that it reports starting and stopping at all:
 *    tests/component-recheck-drift-button.test.tsx. What is checked below is
 *    only the handshake, from the bar's side, in both directions.
 *  - The routes behind the bar's own buttons. POST /api/lineage/rebaseline and
 *    POST /api/lineage/acknowledge have no suites of their own; the answers
 *    below are written out by hand.
 *  - The screen that renders it, and the onDone it passes down:
 *    tests/page-drift.test.tsx.
 *  - That Deploy: Run lets the re-check through as well: the button's own
 *    suite has that, and the bar only passes the question on.
 */

import "@testing-library/jest-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => require("./helpers/render-page").navigationStubs);
jest.mock("next-auth/react", () => require("./helpers/render-page").sessionStubs);

import { DriftResolutionBar } from "@/components/studio/DriftResolutionBar";
import {
  fetchCalls,
  flushAsync,
  holdNext,
  resetPageState,
  routerCalls,
  setCustomRole,
  setRoutes,
  setSessionLoading,
  setUser,
} from "./helpers/render-page";

const OK_ROUTES = [
  { match: "/api/lineage/rebaseline", body: { success: true } },
  { match: "/api/lineage/acknowledge", body: { success: true } },
  { match: "/api/lineage/drift", body: { status: "in_sync" } },
];

beforeEach(() => resetPageState());
afterEach(() => cleanup());

// onDone is required on the bar, so the helper always supplies one. Tests that
// assert on it pass their own.
const drifted = (onDone: () => void = jest.fn()) => (
  <DriftResolutionBar
    trackedSchemaId={7}
    state="drifted"
    compareHref="/compare?schema=7"
    onDone={onDone}
  />
);

// The server's own words, for whichever role is signed in.
const updateRefusal = (role: string) =>
  `Your role (${role}) can't change schedules and baselines, or acknowledge ` +
  `drift. Ask an admin to turn on "Change schedules and baselines, or acknowledge drift" for this role.`;
const runRefusal = (role: string) =>
  `Your role (${role}) can't run a drift check. ` +
  `Ask an admin to turn on "Run a drift check" for this role.`;

describe("drift resolution bar", () => {
  it("offers all four actions on a drifted schema", () => {
    setRoutes(OK_ROUTES);
    render(drifted());

    expect(screen.getByRole("link", { name: /Author a migration/ })).toHaveAttribute(
      "href",
      "/compare?schema=7"
    );
    expect(screen.getByRole("button", { name: "Re-baseline to live" })).toBeEnabled();
    const acknowledge = screen.getByRole("button", { name: /Acknowledge/ });
    expect(acknowledge).toBeEnabled();
    // Testers could not see it as a ghost button: it is outlined, with a check.
    expect(acknowledge).toHaveClass("btn-secondary");
    expect(acknowledge).not.toHaveClass("btn-ghost");
    expect(acknowledge.querySelector('svg[aria-hidden="true"] path')).toHaveAttribute("d", "M20 6 9 17l-5-5");
    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeEnabled();
  });

  it("shows Acknowledged in place of the button once the drift on screen is acknowledged", () => {
    setRoutes(OK_ROUTES);
    render(
      <DriftResolutionBar
        trackedSchemaId={7}
        state="drifted"
        compareHref="/compare?schema=7"
        acknowledged
        onDone={jest.fn()}
      />
    );

    expect(screen.getByText("Acknowledged")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Acknowledge/ })).toBeNull();
    // It is a status, not a control. aria-disabled on a plain span says
    // nothing to a screen reader, so it is not there (U8).
    const done = screen.getByRole("status");
    expect(done).toHaveTextContent("Acknowledged");
    expect(done).not.toHaveAttribute("aria-disabled");
    // A green pill with a check mark, with no button look to invite a click.
    expect(done).toHaveClass("dr-acked");
    expect(done).not.toHaveClass("btn");
    expect(done).toHaveAttribute(
      "title",
      "This drift is marked as reviewed. Nothing in the database was changed."
    );
    expect(done.querySelector('svg[aria-hidden="true"] path')).toHaveAttribute("d", "M20 6 9 17l-5-5");
    // The other ways to resolve the drift stay open.
    expect(screen.getByRole("button", { name: "Re-baseline to live" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeEnabled();
  });

  it("offers only a re-check once the schema is back in sync", () => {
    setRoutes(OK_ROUTES);
    render(
      <DriftResolutionBar
        trackedSchemaId={7}
        state="in_sync"
        compareHref="/compare?schema=7"
        onDone={jest.fn()}
      />
    );

    // Nothing to resolve, so nothing that resolves — and the remaining button
    // is named for what it now means.
    expect(screen.queryByRole("button", { name: "Re-baseline to live" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Acknowledge/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Author a migration/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Re-check/ })).toBeInTheDocument();
  });

  it("shuts its own writes while the nested re-check is running", async () => {
    setRoutes(OK_ROUTES);
    render(drifted());

    const release = holdNext("/api/lineage/drift");
    fireEvent.click(screen.getByRole("button", { name: /Check drift now/ }));

    // The defect: the re-check runs its own POST, so the bar's `busy` cannot
    // see it. Re-baselining REPLACES the baseline the check is comparing
    // against, so overlapping them left the recorded answer down to which
    // request came back first.
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Re-baseline to live" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Acknowledge/ })).toBeDisabled();

    release();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Re-baseline to live" })).toBeEnabled()
    );
  });

  it("shuts the nested re-check while one of its own writes is running", async () => {
    setRoutes(OK_ROUTES);
    render(drifted());

    const release = holdNext("/api/lineage/rebaseline");
    fireEvent.click(screen.getByRole("button", { name: "Re-baseline to live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Re-baseline" }));

    expect(await screen.findByRole("button", { name: "Re-baselining…" })).toBeDisabled();
    // The block has to run the other way too, or the pair is only half closed.
    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeDisabled();

    release();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Check drift now/ })).toBeEnabled()
    );
  });

  it("tells the screen to reload after a write", async () => {
    setRoutes(OK_ROUTES);
    const onDone = jest.fn();
    render(drifted(onDone));

    fireEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    // There is no router.refresh() fallback behind this any more, and the bar
    // no longer accepts a missing onDone. Every screen that renders it holds
    // its data in state, where a router refresh repaints nothing — so the path
    // that used to be taken when onDone was absent did nothing visible while
    // reporting success. The caller has to say how to reload, and this is the
    // assertion that the bar does not quietly do something else instead.
    expect(routerCalls.refresh).toBe(0);
  });

  it("shows the server's reason when an action is refused, and lets go of the lock", async () => {
    setRoutes([
      { match: "/api/lineage/acknowledge", status: 409, body: { error: "No open drift event." } },
      ...OK_ROUTES,
    ]);
    render(drifted(jest.fn()));

    fireEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));

    expect(await screen.findByText("No open drift event.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Acknowledge/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeEnabled();
    expect(fetchCalls.at(-1)).toMatchObject({
      method: "POST",
      body: JSON.stringify({ trackedSchemaId: 7 }),
    });
  });
});

describe("re-baselining the differences that were on screen", () => {
  // The person agrees to the diff they read. The bar says which one that was,
  // so the route can refuse when the live schema has moved on since.
  const shown = (onDone: () => void) => (
    <DriftResolutionBar
      trackedSchemaId={7}
      state="drifted"
      compareHref="/compare?schema=7"
      shownFingerprint="abc123"
      onDone={onDone}
    />
  );

  it("sends the fingerprint of the differences with a re-baseline", async () => {
    setRoutes(OK_ROUTES);
    const onDone = jest.fn();
    render(shown(onDone));

    fireEvent.click(screen.getByRole("button", { name: "Re-baseline to live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Re-baseline" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(fetchCalls.at(-1)).toMatchObject({
      url: expect.stringContaining("/api/lineage/rebaseline"),
      body: JSON.stringify({ trackedSchemaId: 7, shownFingerprint: "abc123" }),
    });
  });

  it("does not send it with an acknowledgement", async () => {
    setRoutes(OK_ROUTES);
    const onDone = jest.fn();
    render(shown(onDone));

    fireEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(fetchCalls.at(-1)).toMatchObject({ body: JSON.stringify({ trackedSchemaId: 7 }) });
  });

  it("shows the refusal and reloads the screen when the live schema has changed since", async () => {
    const refusal = "The live schema has changed since this page read it. Nothing was saved.";
    setRoutes([
      { match: "/api/lineage/rebaseline", status: 409, body: { error: refusal, code: "stale_view" } },
      ...OK_ROUTES,
    ]);
    const onDone = jest.fn();
    render(shown(onDone));

    fireEvent.click(screen.getByRole("button", { name: "Re-baseline to live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Re-baseline" }));

    expect(await screen.findByText(refusal)).toBeInTheDocument();
    // Nothing was saved, but the differences on screen are out of date, so
    // the screen is told to read them again.
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("does not reload the screen after any other refusal", async () => {
    setRoutes([
      { match: "/api/lineage/rebaseline", status: 502, body: { error: "Could not read live schema." } },
      ...OK_ROUTES,
    ]);
    const onDone = jest.fn();
    render(shown(onDone));

    fireEvent.click(screen.getByRole("button", { name: "Re-baseline to live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Re-baseline" }));

    expect(await screen.findByText("Could not read live schema.")).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("for a role that may not resolve or re-check", () => {
  it("leaves every button on screen but off, and says each reason once", () => {
    setUser("viewer");
    render(drifted());

    const rebaseline = screen.getByRole("button", { name: "Re-baseline to live" });
    const acknowledge = screen.getByRole("button", { name: /Acknowledge/ });
    const recheck = screen.getByRole("button", { name: /Check drift now/ });
    expect(rebaseline).toBeDisabled();
    expect(acknowledge).toBeDisabled();
    expect(recheck).toBeDisabled();
    expect(rebaseline).toHaveAttribute("title", updateRefusal("Viewer"));
    expect(acknowledge).toHaveAttribute("title", updateRefusal("Viewer"));
    expect(recheck).toHaveAttribute("title", runRefusal("Viewer"));
    // Once each, under the bar. Said beside the re-check as well, the run
    // reason would be on screen twice.
    expect(screen.getAllByText(updateRefusal("Viewer"))).toHaveLength(1);
    expect(screen.getAllByText(runRefusal("Viewer"))).toHaveLength(1);
  });

  it("sends nothing when a switched-off button is pressed anyway", async () => {
    // No routes: a request that got out would fail on its own.
    setUser("viewer");
    setRoutes([]);
    render(drifted());

    fireEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));
    fireEvent.click(screen.getByRole("button", { name: "Re-baseline to live" }));
    await flushAsync();

    expect(fetchCalls).toHaveLength(0);
    // Not even the confirm: a role that may not re-baseline is not asked to.
    expect(screen.queryByRole("button", { name: "Re-baseline" })).toBeNull();
  });

  it("gives only the re-check's reason on a schema back in sync", () => {
    setUser("viewer");
    render(
      <DriftResolutionBar
        trackedSchemaId={7}
        state="in_sync"
        compareHref="/compare?schema=7"
        onDone={jest.fn()}
      />
    );

    expect(screen.getByRole("button", { name: /Re-check/ })).toBeDisabled();
    expect(screen.getByText(runRefusal("Viewer"))).toBeInTheDocument();
    // Nothing to resolve here, so nothing to explain about resolving.
    expect(screen.queryByText(updateRefusal("Viewer"))).toBeNull();
  });

  it("lets a role with Run alone re-check, and names only what it may not do", () => {
    setCustomRole("watcher", "Watcher", ["drift:run"]);
    setRoutes(OK_ROUTES);
    render(drifted());

    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Re-baseline to live" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Acknowledge/ })).toBeDisabled();
    expect(screen.getByText(updateRefusal("Watcher"))).toBeInTheDocument();
    expect(screen.queryByText(runRefusal("Watcher"))).toBeNull();
  });

  it("lets a role with Update acknowledge, and keeps the re-check off", async () => {
    setCustomRole("reviewer", "Reviewer", ["drift:update"]);
    setRoutes(OK_ROUTES);
    const onDone = jest.fn();
    render(drifted(onDone));

    fireEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toMatchObject({ url: "/api/lineage/acknowledge", method: "POST" });
    // Update is not Run.
    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeDisabled();
    expect(screen.getByText(runRefusal("Reviewer"))).toBeInTheDocument();
    expect(screen.queryByText(updateRefusal("Reviewer"))).toBeNull();
  });

  it("says nothing while the session is still loading", () => {
    // The server decides then, so nothing is switched off for a role nobody
    // knows yet.
    setSessionLoading();
    setRoutes(OK_ROUTES);
    render(drifted());

    expect(screen.getByRole("button", { name: "Re-baseline to live" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Acknowledge/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Check drift now/ })).toBeEnabled();
    expect(screen.queryByText(/Your role/)).toBeNull();
  });
});
