// schema-default.ts
//
// Which schema a picker shows before anybody chooses one.
//
// `public` used to be the answer everywhere. That is right for most databases,
// but not for one whose tables live in other schemas: the picker then opened
// on an empty schema, or on one this login may not even use (the trial's
// public is locked), and the first thing a person saw was "permission denied"
// or "0 tables". The rule below looks at what each schema holds instead.
//
// Pure, so the server (which reads the facts) and the pickers (which get the
// ranked names) share one answer.

/** What a schema list knows about one schema. Missing facts count as unknown. */
export type SchemaFacts = {
  name: string;
  /** Tables in it, not counting this tool's own bookkeeping. */
  tables?: number;
  /** False when this login has no USAGE on it, so nothing in it can be read or run. */
  usable?: boolean;
};

/**
 * The names, best default first.
 *
 *   1. `public`, when it can be used and has tables (the ordinary database);
 *   2. any other usable schema with tables, the most tables first;
 *   3. `public`, usable but empty;
 *   4. the other usable schemas;
 *   5. schemas this login cannot use.
 *
 * Ties keep the order they were listed in (alphabetical, from the server).
 */
export function rankSchemas(facts: readonly SchemaFacts[]): string[] {
  const tier = (fact: SchemaFacts): number => {
    const usable = fact.usable !== false;
    const hasTables = (fact.tables ?? 0) > 0;
    if (!usable) return 5;
    if (hasTables) return fact.name === "public" ? 1 : 2;
    return fact.name === "public" ? 3 : 4;
  };
  return facts
    .map((fact, index) => ({ fact, index, tier: tier(fact) }))
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        (a.tier === 2 ? (b.fact.tables ?? 0) - (a.fact.tables ?? 0) : 0) ||
        a.index - b.index,
    )
    .map((entry) => entry.fact.name);
}

/** The best default, skipping `avoid` while anything else is left. */
export function suggestSchema(facts: readonly SchemaFacts[], avoid?: string): string {
  const ranked = rankSchemas(facts);
  return ranked.find((name) => name !== avoid) ?? ranked[0] ?? "";
}

/**
 * The family a schema name belongs to: the name without its last `_part`.
 * `students_dev` and `students_prod` are both "students"; `public` is its own.
 */
export function schemaFamily(name: string): string {
  const cut = name.lastIndexOf("_");
  return cut > 0 ? name.slice(0, cut) : name;
}

/**
 * The schema to set against `source` on the same database.
 *
 * Another member of the source's family first (students_dev against
 * students_prod, not against courses_dev), then the best default that is not
 * the source itself.
 */
export function suggestPartnerSchema(source: string, facts: readonly SchemaFacts[]): string {
  const family = schemaFamily(source);
  const ranked = rankSchemas(facts);
  const sibling =
    family !== source
      ? ranked.find((name) => name !== source && schemaFamily(name) === family)
      : undefined;
  return sibling ?? suggestSchema(facts, source);
}

/**
 * The default a picker takes from a schema list answer: the first of its
 * `ranked` names that is on the list, else `public`, else the first listed.
 * Works on an answer from a server that does not rank yet.
 */
export function bestFromAnswer(list: readonly string[], ranked: unknown): string {
  const best = Array.isArray(ranked)
    ? ranked.find((name): name is string => typeof name === "string" && list.includes(name))
    : undefined;
  return best ?? (list.includes("public") ? "public" : (list[0] ?? ""));
}
