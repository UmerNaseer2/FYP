/**
 * The public face of lib/postgres. Everything outside this folder imports
 * from here; the files inside import each other directly. See README.md for
 * what lives where.
 */
export { POOL_MAX, getPoolForConfig } from "@/lib/postgres/pool";
export { normalizeDefinition, stripSchemaFromExpr, withCurrentNormalization } from "@/lib/postgres/normalize";
export {
  MANAGED_SCHEMAS,
  SCHEMA_LIST_PARAMS,
  SCHEMA_LIST_SQL,
  fetchSchemaNames,
  schemaFactsFromRows,
  fetchSchemaSnapshot,
  withoutToolTables,
} from "@/lib/postgres/snapshot";
export type {
  CollationProvider,
  CollationSnapshot,
  ColumnSnapshot,
  CompareTarget,
  ConstraintKind,
  ConstraintSnapshot,
  DomainCheck,
  ExtensionElsewhere,
  ExtensionSnapshot,
  ForeignKeySnapshot,
  GeneratedColumn,
  IndexSnapshot,
  PolicySnapshot,
  PrivilegeGrant,
  PrivilegeObjectKind,
  PrivilegeSnapshot,
  RangeDetails,
  RoutineSnapshot,
  RowSecuritySnapshot,
  SchemaSnapshot,
  SequenceOptions,
  SequenceSnapshot,
  TablePartitioning,
  TableSnapshot,
  TriggerSnapshot,
  TypeKind,
  TypeSnapshot,
  ViewSnapshot,
} from "@/lib/postgres/types";

// Moved to lib/postgres/snapshot-facts so the screens can ask it without importing this
// module — importing a VALUE from here pulls the node-only `pg` client into the
// browser bundle. Re-exported so the server-side callers read the same way.
export { rangeTypeIsCreatable } from "@/lib/snapshot-facts";
