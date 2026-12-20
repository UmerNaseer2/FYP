/** @jest-environment jsdom */

/**
 * The Plan a rollback button on the Deploy page's Roll back card. A tester
 * could not find it as a ghost button, so it is outlined with an undo mark.
 * Its Close state stays quiet.
 */
import type { ComponentProps } from "react";
import "@testing-library/jest-dom";
import { render, screen, fireEvent } from "@testing-library/react";

jest.mock("next/navigation", () => require("./helpers/render-page").navigationStubs);
jest.mock("next-auth/react", () => require("./helpers/render-page").sessionStubs);

import { RollbackCard } from "@/app/[org]/(studio)/deploy/RollbackCard";

type Props = ComponentProps<typeof RollbackCard>;

// Only what the closed card reads. The planner stays shut in these tests.
function props(over: Partial<Props>): Props {
  return {
    appliedNewestFirst: ["1.0.0", "1.1.0"],
    rollbackDone: null,
    revertedHistory: [],
    rollbackCardRef: { current: null },
    scriptGroup: "orders",
    rollbackBusy: null,
    setRollbackOpen: jest.fn(),
    rollbackOpen: false,
    preflightResult: { schema: "public", currentVersion: "1.1.0" },
    rollbackPlannerShown: false,
    rollbackErrorShown: null,
    ...over,
  } as unknown as Props;
}

describe("RollbackCard: Plan a rollback", () => {
  it("is an outlined button with an undo mark", () => {
    render(<RollbackCard {...props({})} />);

    const plan = screen.getByRole("button", { name: "Plan a rollback" });
    expect(plan).toHaveClass("btn-secondary");
    expect(plan).not.toHaveClass("btn-ghost");
    const paths = [...plan.querySelectorAll('svg[aria-hidden="true"] path')].map((p) => p.getAttribute("d"));
    expect(paths).toEqual(["M9 14 4 9l5-5", "M4 9h11a5 5 0 0 1 0 10h-3"]);
  });

  it("opens the planner when pressed", () => {
    const setRollbackOpen = jest.fn();
    render(<RollbackCard {...props({ setRollbackOpen })} />);

    fireEvent.click(screen.getByRole("button", { name: "Plan a rollback" }));
    expect(setRollbackOpen).toHaveBeenCalledTimes(1);
  });

  it("stays a ghost button with no mark once it says Close", () => {
    render(<RollbackCard {...props({ rollbackOpen: true })} />);

    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toHaveClass("btn-ghost");
    expect(close).not.toHaveClass("btn-secondary");
    expect(close.querySelector("svg")).toBeNull();
  });

  it("is not offered when no version is applied", () => {
    render(<RollbackCard {...props({ appliedNewestFirst: [], rollbackDone: { message: "Rolled back." } })} />);

    expect(screen.queryByRole("button", { name: "Plan a rollback" })).toBeNull();
  });
});
