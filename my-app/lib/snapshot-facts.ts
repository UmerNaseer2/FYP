/**
 * Plain questions about a captured snapshot — no database, no `pg`.
 *
 * These live apart from lib/postgres/ because the screens ask them too. The
 * moment a UI component imports a value from lib/postgres, the whole node-only
 * PostgreSQL client is dragged into the browser bundle and the build fails on
 * `Can't resolve 'dns'`. Types are safe there (an `import type` is erased);
 * functions are not, so the ones the UI needs live here.
 */

import { quoteRole } from "@/lib/postgres/helpers";
import type { PrivilegeGrant, TypeSnapshot } from "@/lib/postgres";

/**
 * Whether a range type can be written out as a real CREATE TYPE statement.
 *
 * Read by the compare engine, so the report can say "has to be created by
 * hand", and by the migration generator, so it knows what to write. One
 * function rather than the same test in both places: the sentence on screen
 * and the SQL underneath cannot disagree if they ask the same question.
 *
 * A snapshot captured before range types were recorded in this detail has no
 * rangeDetails at all, and the answer for it is the same one: not from here.
 */
export function rangeTypeIsCreatable(type: TypeSnapshot): boolean {
  if (type.kind !== "RANGE") return false;
  if (type.rangeDetails === undefined) return false;
  return !type.rangeDetails.needsManualCreate;
}

/**
 * The names in a dotted SQL name:
 *
 *   shop.orders      →  ["shop", "orders"]
 *   "Order Lines"    →  ["Order Lines"]
 *   "a""b".c         →  ['a"b', "c"]
 *
 * A quoted part keeps its exact spelling, with "" read as one quote. An
 * unquoted part is taken as written: PostgreSQL only prints a name without
 * quotes when it is already lower case. Null for anything else — a space, a
 * bracket, an unfinished quote — which is how `name DESC` or `lower(email)` is
 * told apart from a plain column.
 */
export function identifierParts(text: string): string[] | null {
  const parts: string[] = [];
  let i = 0;
  for (;;) {
    let part = "";
    if (text[i] === '"') {
      i += 1;
      for (;;) {
        if (i >= text.length) return null; // the quote never closes
        if (text[i] === '"') {
          if (text[i + 1] !== '"') break; // the closing quote
          i += 1; // "" stands for one quote inside the name
        }
        part += text[i];
        i += 1;
      }
      i += 1; // past the closing quote
    } else {
      while (i < text.length && /[^\s".(),]/.test(text[i])) {
        part += text[i];
        i += 1;
      }
    }
    if (part === "") return null;
    parts.push(part);
    if (i === text.length) return parts;
    if (text[i] !== ".") return null;
    i += 1;
  }
}

/**
 * The table that owns a sequence, by the bare name the snapshot's tables use.
 *
 * `ownedByTable` is the owner as PostgreSQL's regclass prints it, with the
 * snapshot's own schema taken off: `orders` for a plain name, but `"AuditLog"`
 * with its quotes for a name that needs them (capital letters, a space, or a
 * reserved word such as `"order"`). The tables carry bare names, so comparing
 * the two strings straight missed every quoted owner. A migration for a new
 * table like that then wrote `DEFAULT nextval(...)` with no sequence behind it,
 * and failed on "relation does not exist".
 *
 * `schema` covers an older stored snapshot that kept the qualifier
 * (`public."AuditLog"`). Null when no table owns the sequence, or when the
 * owner sits in another schema, since no table in this snapshot can be it.
 */
export function sequenceOwnerTable(
  sequence: { ownedByTable: string | null },
  schema?: string
): string | null {
  if (sequence.ownedByTable === null) return null;
  const parts = identifierParts(sequence.ownedByTable);
  if (parts === null) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2 && schema !== undefined && parts[0] === schema) return parts[1];
  return null;
}

/**
 * The sequence a `nextval('name'::regclass)` default reads, or null when the
 * default is not one.
 *
 * Defaults are already schema-stripped, so the name is relative to the
 * snapshot's schema. PostgreSQL writes the name as an identifier inside a
 * string: quoted only when it needs quotes, with a quote in the name doubled,
 * and then every apostrophe doubled again for the string. A table called
 * o'neil gives `nextval('"o''neil_id_seq"'::regclass)`. Both layers are undone
 * here. Reading only up to the first apostrophe missed that sequence, so its
 * serial column was not seen as one.
 */
export function sequenceReadByDefault(columnDefault: string | null): string | null {
  const match = /^\s*nextval\s*\(\s*'((?:[^']|'')+)'/i.exec(columnDefault ?? "");
  if (!match) return null;
  const written = match[1].replace(/''/g, "'");
  const parts = identifierParts(written);
  if (parts !== null && parts.length === 1) return parts[0];
  // A name in another schema, or one that could not be read: as written.
  return written.replace(/^"([\s\S]*)"$/, "$1");
}

/**
 * A grant on single columns is kept in the same list as the table's own
 * grants, written the way GRANT itself takes it: SELECT (email). This reads
 * the column back out of such an entry, or null for a whole-table privilege.
 */
export function columnOfPrivilege(privilege: string): string | null {
  // [\s\S] and not a dot: a column name may hold a line break, and a dot stops
  // at one. Such a grant was then read as a whole-table privilege.
  const match = /^[A-Z]+ \(([\s\S]+)\)$/.exec(privilege);
  if (!match) return null;
  const quoted = match[1];
  // quote_ident wrote it, so a quoted name doubles its own quotes.
  return quoted.startsWith('"') ? quoted.slice(1, -1).replace(/""/g, '"') : quoted;
}

/**
 * The one-line rendering the comparison diffs, e.g.
 * `owned by "app" — "api": SELECT, INSERT; PUBLIC: SELECT (SELECT grantable)`.
 */
export function buildPrivilegeDefinition(
  owner: string,
  grants: PrivilegeGrant[]
): string {
  const head = `owned by ${quoteRole(owner)}`;
  if (grants.length === 0) return `${head} — no grants to anybody else`;
  const parts = grants.map((grant) => {
    const passOn =
      grant.grantable.length > 0
        ? ` (may pass on ${grant.grantable.join(", ")})`
        : "";
    return `${quoteRole(grant.grantee)}: ${grant.privileges.join(", ")}${passOn}`;
  });
  return `${head} — ${parts.join("; ")}`;
}
