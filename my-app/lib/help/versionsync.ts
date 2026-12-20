import { anchor } from "./steps";
import type { HelpTopic } from "./types";

/** Help for Version Sync. Shown in the Help panel; the blurb is the page header's one line. */
export const versionsyncHelp: HelpTopic = {
  title: "Version Sync",
  blurb: "Copy the versions one schema has onto another that is behind, so the one behind catches up.",
  flow: [
    "Pick the one ahead",
    "Pick the one behind",
    "See what is missing",
    "Replay it",
  ],
  purpose:
    "Version Sync copies versions from the schema that is ahead to the one that is behind. " +
    "It shows the versions the one behind is missing, then replays them: it runs the exact scripts the one ahead already ran, oldest first, so the version history is kept. " +
    "A structural compare jumps straight to the end state instead.",
  steps: [
    { text: "Pick the schema that is ahead: a connection and a schema. That is the Source.", target: anchor("sync-pickers", ".vs-pick") },
    { text: "Pick the one that is behind the same way. That is the Target. Swap Source and Target turns the two around.", target: anchor("sync-swap", ".vs-swap") },
    "Wait while the page reads the versions on both sides. There is no button to start it.",
    { text: "Read Missing on the Target. It lists the versions the Source has and the Target lacks, oldest first, under their script groups.", target: anchor("sync-missing", ".vs-hist") },
    "Press Replay to copy what is missing. The versions run oldest first, because a later version may depend on an earlier one.",
    "Check the Replay dialog. Nothing has run yet. It shows what runs, in order, with a warning for each thing you should read first.",
    "Press Dry run to rehearse. The scripts run and are then rolled back, so nothing is written. Each version's rollback is tried too, and one that fails is reported.",
    "Press Replay in the dialog to do it for real. If your role may not run migrations on the Target, ask an Admin to approve that exact replay, and then you can run it once.",
  ],
  terms: [
    {
      term: "Version",
      meaning:
        "Deploy, Quick run and replays here record a version each time they run a script. Versions live in script groups: one group per Migration name, each new version numbered after the last.",
    },
    {
      term: "Script group",
      meaning: "The versions that share one Migration name. Missing versions are listed under their script group.",
    },
    { term: "Source", meaning: "The one ahead. Its versions are the ones a replay copies. It is read, never changed." },
    { term: "Target", meaning: "The one behind. A replay writes to it." },
    {
      term: "Replay",
      meaning:
        "Running the missing versions on the Target, oldest first, in one transaction: all of them or none. The one exception is a new enum value: PostgreSQL adds it before the transaction opens, so it stays even when the run fails. Each version is then recorded on the Target, just as a Deploy run records it.",
    },
    {
      term: "Dry run",
      meaning: "A rehearsal of the replay inside a transaction that is always rolled back.",
    },
    {
      term: "Versions the Source never ran",
      meaning:
        "Versions only the Target has. They reached the Target through Deploy or Quick run. That is normal. Version Sync only copies from the Source to the Target, so it leaves these alone. To copy them the other way, swap the two.",
    },
    {
      term: "Nothing to copy from the Source",
      meaning:
        "Nothing has run on the Source through Deploy, Quick run or a replay yet, so it has no versions. Changes made by hand record no version. Use Compare & Author to compare the two schemas instead.",
    },
    {
      term: "Cannot be replayed forward",
      meaning:
        "Versions the Target lacks, in script groups where the Target is already at that version or above. A replay only moves forward, so the server refuses these.",
    },
    {
      term: "Retired",
      meaning:
        "A version that was retired on Deploy. It can't be run on a database, so a replay stops before it.",
    },
    {
      term: "Without stored SQL",
      meaning: "A version that was recorded before the app kept its SQL. There is no script to run, so it cannot be replayed.",
    },
    {
      term: "Ledger",
      meaning:
        "The list of versions recorded on a schema. It is kept in the schema's script_patch table, with each version's script group, number, change level and SQL.",
    },
  ],
  problems: [
    {
      problem: "There is no Replay button.",
      fix: "A replay needs the permission Apply or revert migrations, and a Target whose connection lets your role run migrations. Without them you can still read the lists. Ask an admin.",
    },
    {
      problem: "The page says a run stops before a version.",
      fix: "That version has no stored SQL or is out of order, and the versions after it wait behind it. Replay the versions before it first. If the GitHub registry still has it, deploy it to the Target from Deploy.",
    },
    {
      problem: "A version is marked Retired and can't be replayed.",
      fix: "It was retired on Deploy, and the server refuses to run a retired version. Replay the versions before it. To bring it back, delete its retired note in GitHub, then reload this page.",
    },
    {
      problem: "A change you want is under Cannot be replayed forward.",
      fix: "Write it as a new version in the Script Editor and deploy it.",
    },
    {
      problem: "The page says the Target has versions the Source never ran.",
      fix: "That is normal. They reached the Target through Deploy or Quick run, and Version Sync never runs or undoes them. To copy them the other way, press Swap Source and Target. To check whether the two schemas match, use Compare & Author.",
    },
    {
      problem: "The page says there is nothing to copy from the Source.",
      fix: "The Source has no versions yet. A version is recorded each time Deploy, Quick run or a replay here runs a script, and changes made by hand record none. Compare the two schemas in Compare & Author instead.",
    },
    {
      problem: "Dry run and Replay stay off in the dialog.",
      fix: "Both buttons wait until the Target's tracking record can be read. If your role may not run migrations on the Target, Replay also waits until an Admin approves the replay you asked for, and there is no dry run.",
    },
  ],
  sections: [
    {
      title: "What a replay writes",
      body: [
        "It writes to the Target only. The Source is read, never changed.",
        "If the GitHub registry is set up and has no file for a replayed version under the Target, the file is saved there too. The page says what was saved and what was not.",
        "The stored SQL should use table names without a schema in front. The replay points them at the Target schema.",
      ],
    },
  ],
};
