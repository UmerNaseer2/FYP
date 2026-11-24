# What changed

The version shows beside the app's name at the top of the left sidebar, and
in the image's name (`docker image ls schema-studio-app`).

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
