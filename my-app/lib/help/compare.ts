import { anchor } from "./steps";
import type { HelpTopic } from "./types";

/** Help for Compare & Author. Shown in the Help panel; the blurb is the page header's one line. */
export const compareHelp: HelpTopic = {
  title: "Compare & Author",
  blurb: "Compare one source schema with one or more targets and get editable SQL.",
  flow: [
    "Pick Source and Target",
    "See what differs",
    "Get the script",
    "Save it",
  ],
  purpose:
    "Compare one source schema with up to six target schemas. Each target gets its own report of the differences and its own script that makes that target match the source. Comparing changes nothing in either database, and you can edit the script before you save it.",
  steps: [
    { text: "Pick the source: the connection and schema that already look the way you want. The picker has two steps: first a connection, then one of its schemas.", target: anchor("compare-pickers", ".cp-pair") },
    { text: "Pick the target: the connection and schema that should be updated. Press Add target to compare the same source with more targets.", target: anchor("compare-targets", ".cp-target") },
    { text: "Tick Allow data loss or Compare row data only if you need them. A change to either one takes effect the next time you press Compare.", target: anchor("compare-options", ".cp-opts") },
    { text: "Press Compare. The app reads the schemas and shows one result for each target.", target: anchor("compare-run", ".cp-run") },
    { text: "Read the count tiles, then the report under them. Look at anything marked destructive or breaking first.", target: anchor("compare-results", ".cp-results") },
    { text: "Review the Generated migration beside the report, or under it on a narrow screen. Script in the bar above each result jumps to it. You can edit the Migration tab and the Rollback tab freely.", target: anchor("compare-script", ".cp-grid > aside") },
    "Check the migration name, pick a change level and press Push to GitHub. That saves the script to your organization's registry.",
    "Open Deploy to run the saved script. Compare never runs it.",
  ],
  terms: [
    {
      term: "Source",
      meaning: "The schema you want. Compare only reads it and never changes it.",
    },
    {
      term: "Target",
      meaning:
        "The schema that gets updated. Every generated script changes that target so it matches the source.",
    },
    {
      term: "+, - and ~",
      meaning:
        "The signs on the rows of the report. Every row is a change to the target: plus is created, minus is dropped and the wavy sign is altered in place.",
    },
    {
      term: "before → after",
      meaning:
        "How a changed value is written. Read it left to right: the value the target has now, then the value the migration gives it.",
    },
    {
      term: "Destructive",
      meaning: "A statement that deletes data, such as DROP TABLE or DROP COLUMN.",
    },
    {
      term: "Breaking",
      meaning:
        "A change that can break something that reads this schema, such as a dropped view or function. A statement can be destructive, breaking, both or neither.",
    },
    {
      term: "Held back",
      meaning:
        "A statement that was generated and then commented out, so it will not run. Destructive statements are held back while Allow data loss is off.",
    },
    {
      term: "Allow data loss",
      meaning:
        "A switch. While it is off, DROP TABLE, DROP COLUMN and any materialized view rebuild that has to drop the view first are written into the script commented out.",
    },
    {
      term: "Compare row data",
      meaning:
        "A switch. It also reads the rows of every table and reports which tables hold different rows, not just the structure. It is much slower on big tables.",
    },
    {
      term: "Schema objects",
      meaning:
        "Things that belong to the schema and not to any one table: views, sequences, types, functions and the like.",
    },
  ],
  problems: [
    {
      problem: "I want to compare two targets with each other.",
      fix: "Each target is compared with the source only. Targets are not compared with each other. Press Use (that target's name) as source at the top of its result to swap it with the source, then press Compare.",
    },
    {
      problem: "A note says a sequence is kept.",
      fix: "The changed column no longer reads that sequence, but a table or column the script leaves in place still does. Dropping it would be refused and stop the whole deploy, so the script keeps it. Remove it yourself once nothing reads it.",
    },
    {
      problem: "A note says something is renamed to a name ending in _old.",
      fix: "The source gives that name to something new, but safe mode keeps the old table, key, index or sequence that has it. So the old one is renamed to free the name, and its rows stay. The rollback renames it back. Turn on allow data loss to drop it instead.",
    },
    {
      problem: "I compared the wrong way round.",
      fix: "Press Use (the target's name) as source at the top of the result. The target becomes the source and the source becomes a target, and you press Compare to run it. With one target, Swap between the two pickers does the same and runs it straight away.",
    },
    {
      problem: "A table I renamed shows as one table to create and one to drop.",
      fix: "A rename is written as a rename only when the structure matches and the two names are very close. Otherwise the report offers it as a possible rename for you to confirm by hand. On two big schemas with little in common, renamed tables are not looked for at all, and the page says so.",
    },
    {
      problem: "The script has DROP statements that are commented out.",
      fix: "Allow data loss is off, so statements that delete data are held back. Tick Allow data loss and press Compare again to make them live. Read the script first: this app cannot bring dropped rows back.",
    },
    {
      problem: "Row data reads as different but the data looks the same.",
      fix: "Values are compared as text. Two servers that write the same value differently, for example a different major version or a different DateStyle, read as different even when the data matches. Row counts are exact either way.",
    },
    {
      problem: "I changed a picker or a switch and the result did not change.",
      fix: "Nothing is applied until you press Compare. The line Not applied yet shows under the button until you do.",
    },
    {
      problem: "The push button refuses my script.",
      fix: "Do not write BEGIN, COMMIT or ROLLBACK in a script, because Deploy wraps the whole run in one transaction. Saving also needs the Save scripts to the registry permission and a GitHub repository set up by an Admin.",
    },
  ],
  sections: [
    {
      title: "Picking a schema",
      body: [
        "Click a picker. While it is empty it reads Choose a connection and schema. Pick a connection, then one of its schemas. Only schemas your role can read are listed.",
        "Each step has a search box. Connections, at the top of the schema list, goes back a step.",
        "With the keyboard, the arrow keys move through the list and Enter picks. Backspace in an empty search box goes back to the connections, and Escape closes the picker.",
      ],
    },
    {
      title: "Several targets",
      body: [
        "Each target gets its own result, with its own diff and its own migration.",
        "The Results bar counts how many targets differ, are in sync or could not be read.",
        "The Saved sets bar keeps a source and its targets under a name, so you can open the same comparison again later.",
      ],
    },
    {
      title: "Reading the report",
      body: [
        "Four tiles count the tables: Added, Changed, Removed and In sync. Added, Changed and Removed add up to the number of changes in the header. Press a tile to show only that kind, in the list and on the map. Press it again to show everything.",
        "The Summary table has one row for every kind of object and four columns: In sync, Only in source, Only in target and Changed.",
        "Some parts start folded. Click the header of the Summary table, or of the panel of critical and breaking changes, to open it. With more than one table card, every card starts folded too. The map starts hidden: press Show map.",
        "The bar above each result jumps to its Summary, its Map, its Tables and its Script, and the part you are reading is lit.",
        "The report lists tables first and schema objects after them. Click a group's header to fold it or open it.",
        "Tables with changes lists the tables under Added, Changed and Removed. Press a name to open its card and scroll to it. The switch on the list reads Expand all or Collapse all, and opens or folds every card at once.",
        "Export this diff copies the report as Markdown, JSON or CSV, or prints it. Print / PDF opens every folded part first. Choose Save as PDF in the print dialog. The suggested file name is diff, then the source, then the target, the same as the JSON and CSV downloads.",
        "Open the script, beside Reset and Copy in the Generated migration panel, shows the script over the whole window with its statements in run order. It is the same script, so an edit there is kept.",
      ],
    },
    {
      title: "Views and other schema objects",
      body: [
        "A dropped view or function is graded breaking, because the migration removes it and anything still calling it stops working.",
        "A rebuilt view is dropped with CASCADE first, which can take the things that depend on it too.",
        "Rebuilding a view also takes every index and trigger on it, so the script writes all of them back, whether or not the report lists them as changed.",
      ],
    },
    {
      title: "What Compare does not read",
      body: [
        "Comments written with COMMENT ON are not compared and are not copied to the target.",
        "Default privileges set with ALTER DEFAULT PRIVILEGES are not compared. They are rules for objects made later, so set them on the target yourself.",
        "Grants on tables, views, single columns, sequences, functions and the schema are compared and copied.",
        "An extension in another schema is installed on the target only when the compared schema uses it. It is never dropped or updated from here.",
      ],
    },
    {
      title: "Row data",
      body: [
        "Rows are compared by checksum, so the order they are stored in does not matter and no primary key is needed.",
        "Open the table picker to read only some tables. Tick nothing to read every table again. Tables you leave out are still listed, as not read.",
        "Each statement has a time limit. A table that runs out of time is listed under Not compared.",
      ],
    },
  ],
};
