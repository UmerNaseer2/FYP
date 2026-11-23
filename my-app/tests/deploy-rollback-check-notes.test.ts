// What Deploy, Quick run and Version Sync say about the rollback a dry run
// tried (app/[org]/(studio)/deploy/helpers.ts). "Ran cleanly" is said only of
// a rollback that ran with no warning. One that was not checked, or that ran
// with warnings from PostgreSQL, is said in plain words with the reason.

import {
  readRollbackCheck,
  rollbackCheckNotes,
  rollbackUncheckedText,
  rollbackWarnedText,
  summarizeRollbackChecks,
} from "@/app/[org]/(studio)/deploy/helpers";

const NOTE = "It calls setval, which a rehearsal cannot undo, so it was not tried.";
const WARNING = "there is no transaction in progress";

describe("readRollbackCheck", () => {
  it("keeps the note of a rollback that was not checked", () => {
    expect(readRollbackCheck({ rollbackCheck: "not_checked", rollbackNote: ` ${NOTE} ` })).toEqual({
      rollbackCheck: "not_checked",
      rollbackNote: NOTE,
    });
  });

  it("keeps the warnings of a rollback that ran", () => {
    expect(readRollbackCheck({ rollbackCheck: "ok", rollbackWarnings: [WARNING, "", 7, "  "] })).toEqual({
      rollbackCheck: "ok",
      rollbackWarnings: [WARNING],
    });
  });

  it("adds nothing for a rollback that ran with no warning", () => {
    expect(readRollbackCheck({ rollbackCheck: "ok", rollbackWarnings: [] })).toEqual({ rollbackCheck: "ok" });
    expect(readRollbackCheck({ rollbackCheck: "ok", rollbackNote: NOTE })).toEqual({ rollbackCheck: "ok" });
  });

  it("reads nothing from an answer it does not know", () => {
    expect(readRollbackCheck({ rollbackCheck: "fine", rollbackWarnings: [WARNING] })).toEqual({});
    expect(readRollbackCheck(null)).toEqual({});
  });
});

describe("rollbackCheckNotes", () => {
  it("says a rollback ran cleanly only when it ran with no warning", () => {
    expect(rollbackCheckNotes({ rollbackCheck: "ok" }, "v1.0.1")).toEqual([
      { text: "The rollback of v1.0.1 also ran cleanly in the rehearsal.", warn: false },
    ]);
  });

  it("warns, and never says cleanly, when the rollback ran with warnings", () => {
    const notes = rollbackCheckNotes({ rollbackCheck: "ok", rollbackWarnings: [WARNING] }, "v1.0.1");
    expect(notes).toEqual([{ text: rollbackWarnedText("v1.0.1", [WARNING]), warn: true }]);
    expect(notes[0].text).toBe(
      "The rollback of v1.0.1 ran in the rehearsal, but PostgreSQL warned: there is no transaction in progress. " +
        "Expect the same when it is rolled back for real."
    );
    expect(notes[0].text).not.toMatch(/cleanly/);
  });

  it("warns with the reason when the rollback was not checked", () => {
    const notes = rollbackCheckNotes({ rollbackCheck: "not_checked", rollbackNote: NOTE }, "v1.0.1");
    expect(notes).toEqual([{ text: `The rollback of v1.0.1 was not checked. ${NOTE}`, warn: true }]);
    expect(notes[0].text).toBe(rollbackUncheckedText("v1.0.1", NOTE));
  });

  it("keeps the calm note for a rollback that was only not reached", () => {
    const notes = rollbackCheckNotes({ rollbackCheck: "not_checked" }, "v1.0.1");
    expect(notes).toHaveLength(1);
    expect(notes[0].warn).toBe(false);
    expect(notes[0].text).toMatch(/^The rollback of v1\.0\.1 was not tried\./);
  });
});

describe("summarizeRollbackChecks", () => {
  it("is clean when every rollback ran with no warning", () => {
    expect(summarizeRollbackChecks([{ rollbackCheck: "ok" }, { rollbackCheck: "ok" }])).toEqual({
      broken: null,
      unchecked: null,
      warned: null,
      clean: true,
    });
  });

  it("is not clean when a rollback ran with warnings", () => {
    const summary = summarizeRollbackChecks([{ rollbackCheck: "ok" }, { rollbackCheck: "ok", rollbackWarnings: [WARNING] }]);
    expect(summary.clean).toBe(false);
    expect(summary.warned).toEqual({ index: 1, warnings: [WARNING] });
  });

  it("is not clean when a rollback was not checked", () => {
    const summary = summarizeRollbackChecks([
      { rollbackCheck: "ok" },
      { rollbackCheck: "not_checked", rollbackNote: NOTE },
    ]);
    expect(summary.clean).toBe(false);
    expect(summary.unchecked).toEqual({ index: 1, note: NOTE });
    // Not reached counts too: nobody saw that rollback work.
    expect(summarizeRollbackChecks([{ rollbackCheck: "ok" }, { rollbackCheck: "not_checked" }]).clean).toBe(false);
  });

  it("is not clean when a rollback failed, or when none was there to try", () => {
    const summary = summarizeRollbackChecks([{ rollbackCheck: "failed", rollbackError: "boom" }]);
    expect(summary.clean).toBe(false);
    expect(summary.broken).toEqual({ index: 0, error: "boom" });
    expect(summarizeRollbackChecks([{ rollbackCheck: "none" }, {}]).clean).toBe(false);
  });
});
