# What changed

The version shows under the app's name at the top of the left sidebar, and
in the image's name (`docker image ls schema-studio-app`).

## 2.1.3

A careful review of the 2.1.2 fixes, and what it found, fixed.

- **A sign-in that runs out is caught on any page.** The app checks the
  sign-in every 5 minutes, so the login page comes up even if you stay on
  one page. Signing in again brings you back to the page you were on.
- **More buttons look like buttons.** The AI panel's buttons and Try again
  in the version timeline now have a fill and an edge. A greyed-out icon
  button no longer lights up under the pointer.
- **Every fold-out looks the same.** A row that opens to show more starts
  with a chevron that points right while it is closed and down while it is
  open.
- **The sidebar fits at every width.** The version sits under the app's
  name, so the logo, the name and the fold button always fit.
- **Version Sync says where a replay failed.** The message names the version
  it failed at, moves into view and, when the run failed partway, offers to
  replay only the versions before it. The versions a replay will run are
  numbered in run order, and the Swap button on the card for versions the
  Source never ran shows only when swapping would copy something.
- **Performance fills in a query that runs.** A table chip on Analyse now
  puts quotes around the schema and table names, so a schema named after a
  SQL word, such as `user` or `order`, no longer breaks the query. The chips
  show only while the query box is empty, and screen readers hear which day
  filter is picked on History.
- **Help marks the pages your role cannot open.** The page map shows them
  with a lock and "Not open to your role" instead of a link. The animated
  strips pause while the pointer is on them, and the help text of six pages
  now matches what the pages say.
- **The private repository note also shows after a save** in Script Editor,
  not only after a push.
- The test that guards against ad blockers now catches `ad`, `ads`,
  `advert` and `sponsor` anywhere in a style name, not only at the start.

## 2.1.2

Fixes from the third round of testing.

- **The Admin page works with an ad blocker on.** Ad blockers (uBlock
  Origin, AdBlock Plus, AdGuard, Brave) hide anything whose style name starts
  with `ad-`, and the Admin page used `ad-` names, so it showed up blank. The
  names now start with `adm-`, and a test fails if a name an ad blocker hides
  comes back.
- **A sign-in lasts 8 hours.** It used to last 30 days. After 8 hours the
  next page opened is the login page. Everyone signs in once more after this
  update, because older sign-ins carry no start time.
- **Buttons look like buttons.** Quiet buttons now have a fill and an edge
  instead of plain text. Acknowledge on Drift and Plan a rollback on Deploy
  are full buttons with an icon, and an acknowledged drift shows a green
  "Acknowledged" label.
- **Version Sync explains itself.** Three numbered steps, plain labels for
  the Source (the one ahead) and the Target (the one behind), a note on what
  a version is, and clearer cards for when the Target has versions the Source
  never ran or the Source has none. One "Replay" button under the list now
  replays every missing version it can reach, in one transaction, instead of
  a "Run" button on each row.
- **Help shows how each page works.** Each page's Help has a short animated
  "How it works" strip (it stands still when the computer asks for less
  motion) and a "How the pages fit together" map of every page.
- **Small hints.** After a push, a note says GitHub shows Page not found for
  a private repository unless you are signed in to GitHub. Performance offers
  table chips that write a starter query. The Migration name field explains
  script groups. Each tour stop names the page it is on.
- A long file path in the push notice wraps instead of running out of the
  box, the summary tiles of a printed comparison no longer squeeze their
  words, and the printed footnote reads more simply.

## 2.1.1

- **Renamed tables say what happens.** On Compare, a table matched under a
  new name shows the old name greyed out (not struck through) and a
  "Renamed · rows kept" label. Opening it explains that the script renames
  the table with ALTER TABLE … RENAME TO, so no rows are lost, and that code
  using the old name needs the new one. Drift says "Renamed · same table".
- A table whose only change is its name is graded breaking, the same grade
  the script gives the rename.
- A table card's header wraps on a narrow screen instead of squeezing its
  counts.

## 2.1.0

Everything here came from the client test of 2.0.0 and the checks that
followed it.

### Deploy and rollback

- **Retire a failed version.** An Admin can retire a version that failed, from
  Deploy (Retire on the pending card, or Retire vX after a failed run). The
  versions after it are offered again. The retired number stays taken, and
  Deploy, Quick run and Version Sync never run it; History, Script Editor and
  Version Sync mark it Retired.
- **Dry runs also try each rollback.** A dry run now rehearses every version's
  rollback and warns when one fails or is missing. It is a warning, not a
  block. A lock wait or time limit during that rehearsal is a note.
- **Owner changes the login may not make** are skipped with a PostgreSQL
  warning, shown in Deploy and Quick run, instead of failing the whole run.
- **No false alarm** for a GRANT or REVOKE that includes TRUNCATE.

### Generated scripts

- **Name clashes.** When a key, index, sequence, view or type name moves to
  another object, the script frees the name before the new one takes it.
  Safe mode keeps the old one as `<name>_old` and says so in the notes; the
  rollback renames it back.
- **Sequences.** No OWNER TO for a sequence a column owns. A sequence that a
  kept table still uses stays with it, with a note.
- Views on dropped columns, domain defaults, partitions, extensions in other
  schemas, column grants, default privileges and comments are all handled.
- Copying one schema into another keeps the target's owner and grants.

### Compare & Author

- The connection and schema picker shows one list at a time: connections
  first, then that connection's schemas.
- A result opens folded, so you open the parts you want. A bar over each
  result jumps to its Summary, Map, Tables and Script, and a list of every
  changed table sits above the report.
- **Use as source** is a button that names the database it moves to the
  source side. **Open the script** is in the script's own toolbar.
- Print / PDF prints on white paper without the on-screen helpers.

### Dashboard and Drift

- **Stop tracking** is a row of its own on the Dashboard card, and also at the
  foot of a Drift case. Both ask first. They remove the snapshots and drift
  history, never anything in the database itself.
- Drift counts read "snapshot 4.0.0", so they are not mixed up with script
  versions. Acknowledge shows an Acknowledged state.

### Over plain http

- Copy buttons and approval checks work when the app is opened at a LAN
  address over plain http, not only at localhost.

### Setup

- `setup.sh` starts a PostgreSQL that was still shutting down when it ran,
  for example straight after a restart.
- The image file is named after the version, like
  `schema-studio-app-2.1.0-<commit>.tar.gz`.

## 2.0.0

The first handover: the web app as one container, this kit, and the source.
