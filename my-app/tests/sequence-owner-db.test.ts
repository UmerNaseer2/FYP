// sequence-owner-db: sequences tied to a column, and who owns them, run on a
// real PostgreSQL.
//
// A sequence tied to a column (serial, identity, or OWNED BY) always has its
// table's owner. PostgreSQL refuses to change that owner by itself ("cannot
// change owner of sequence ... Sequence is linked to table"), and refuses to
// tie a sequence to a table another role owns. Each case below builds a
// source and a target that differ in such a sequence, then walks the whole
// path in safe mode and with data loss allowed: the script COMMITTED, a
// second run of it, then the rollback, and the target has to end where it
// started.
//
// It needs a Postgres it may create and drop databases and roles in, so it
// runs only when TEST_DATABASE_URL is set, like tests/generate-sql-db.test.ts.
import { Client, type ClientConfig } from "pg";
import { compareSchemas } from "@/lib/compare/diff";
import {
  generateMigration,
  generateRollback,
  renderMigrationScript,
  renderRollbackScript,
  statementsThatRun,
  type SqlStatement,
} from "@/lib/sql/generate";
import { fetchSchemaSnapshot, getPoolForConfig, type SchemaSnapshot } from "@/lib/postgres";
import { warningCollector } from "@/lib/deploy/run-warnings";
import { testDatabaseUrl } from "./helpers/test-database";

const testUrl = testDatabaseUrl();
const describeWithDatabase = testUrl ? describe : describe.skip;

const SLOW = 60_000;
const SETUP = 120_000;
const SCHEMA = "shop";
const ROLE_A = "seqown_a";
const ROLE_B = "seqown_b";
const DEPLOYER = "seqown_deployer";
const ROLES = [ROLE_A, ROLE_B, DEPLOYER];

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

describeWithDatabase("sequences tied to a column and their owners, on a real PostgreSQL", () => {
  let server: Client;
  let source: Client;
  let target: Client;
  let sourceConfig: ClientConfig;
  let targetConfig: ClientConfig;
  const databases: string[] = [];

  function configFor(database: string): ClientConfig {
    const url = new URL(testUrl);
    return {
      host: url.hostname,
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database,
    };
  }

  /** Empties the schema in one database and builds it again from `ddl`. */
  async function build(db: Client, ddl: string, schemaOwner?: string): Promise<void> {
    await db.query(
      `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}` +
        `${schemaOwner ? ` AUTHORIZATION ${schemaOwner}` : ""}; ` +
        `GRANT USAGE, CREATE ON SCHEMA ${SCHEMA} TO ${ROLE_A}, ${ROLE_B};`
    );
    await db.query(`BEGIN; SET LOCAL search_path TO ${SCHEMA}; ${ddl}; COMMIT;`);
  }

  async function read(config: ClientConfig): Promise<SchemaSnapshot> {
    const answer = await fetchSchemaSnapshot(config, SCHEMA);
    if (!answer.ok) throw new Error(`Could not read the schema: ${answer.error}`);
    return answer.data;
  }

  /** What a script would still have to run to make `to` look like `from`. */
  function stillToDo(from: SchemaSnapshot, to: SchemaSnapshot): string[] {
    const report = compareSchemas(from, to);
    return statementsThatRun(generateMigration(report, { allowDataLoss: true })).map(
      (statement: SqlStatement) => statement.sql
    );
  }

  /**
   * Runs `scripts` one after another on the target in one transaction, the way
   * Deploy does, then commits. Gives back the warnings each script raised.
   */
  async function runOnTarget(scripts: string[], runAs?: string): Promise<string[][]> {
    const heard: string[][] = [];
    const role = runAs ? `SET LOCAL ROLE ${runAs};` : "";
    await target.query(`BEGIN; SET LOCAL search_path TO ${SCHEMA}; ${role}`);
    for (const [index, script] of scripts.entries()) {
      const collector = warningCollector();
      target.on("notice", collector.listener);
      try {
        await target.query(script);
      } catch (error) {
        await target.query("ROLLBACK");
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`PostgreSQL refused part ${index + 1}: ${message}\n\n${script}`);
      } finally {
        target.off("notice", collector.listener);
      }
      heard.push(collector.result().warnings ?? []);
    }
    await target.query("COMMIT");
    return heard;
  }

  /** One fact from the target's catalog, as text. */
  async function fact(sql: string): Promise<string | null> {
    const answer = await target.query(`SET search_path TO ${SCHEMA}; ${sql}`);
    const rows = (Array.isArray(answer) ? answer[answer.length - 1] : answer).rows;
    return rows.length === 0 ? null : String(Object.values(rows[0])[0]);
  }

  const ownerOf = (name: string) =>
    fact(`SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = to_regclass(${quoteLiteral(quoteIdent(name))})`);

  /** The "table.column" a sequence is tied to, or null for a loose one. */
  const tiedTo = (name: string) =>
    fact(
      `SELECT d.refobjid::regclass::text || '.' || a.attname FROM pg_depend d ` +
        `JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid ` +
        `WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass ` +
        `AND d.deptype IN ('a', 'i') AND d.objid = to_regclass(${quoteLiteral(quoteIdent(name))})`
    );

  function quoteLiteral(text: string): string {
    return `'${text.replace(/'/g, "''")}'`;
  }

  type Walk = {
    wanted: SchemaSnapshot;
    before: SchemaSnapshot;
    forward: string;
    rollback: string;
    forwardWarnings: string[][];
    /** The notes the plan gives the user beside the script. */
    planWarnings: string[];
  };

  /**
   * Builds both sides, runs the script twice and commits. The caller checks
   * the target, then calls `undo` to run the rollback and check the target is
   * back where it started.
   */
  async function walk(
    sourceDdl: string,
    targetDdl: string,
    allowDataLoss: boolean,
    options: { runAs?: string; schemaOwner?: string } = {}
  ): Promise<Walk & { undo: () => Promise<string[][]> }> {
    await build(source, sourceDdl, options.schemaOwner);
    await build(target, targetDdl, options.schemaOwner);
    const wanted = await read(sourceConfig);
    const before = await read(targetConfig);
    const report = compareSchemas(wanted, before);
    const plan = generateMigration(report, { allowDataLoss });
    const forward = renderMigrationScript(plan);
    const rollback = renderRollbackScript(generateRollback(report, { allowDataLoss }));
    const forwardWarnings = await runOnTarget([forward, forward], options.runAs);
    return {
      wanted,
      before,
      forward,
      rollback,
      forwardWarnings,
      planWarnings: plan.warnings,
      undo: async () => {
        const heard = await runOnTarget([rollback], options.runAs);
        expect(stillToDo(before, await read(targetConfig))).toEqual([]);
        return heard;
      },
    };
  }

  beforeAll(async () => {
    const baseName = decodeURIComponent(new URL(testUrl).pathname.slice(1));
    if (!/test/i.test(baseName)) {
      throw new Error(
        `TEST_DATABASE_URL names "${baseName}". These tests create and drop databases, ` +
          `so they only run against one whose name contains "test".`
      );
    }
    server = new Client({ connectionString: testUrl });
    await server.connect();
    for (const role of ROLES) {
      await server.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') ` +
          `THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`
      );
    }
    for (const side of ["source", "target"]) {
      const name = `${baseName}_seqown_${side}`;
      await server.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
      await server.query(`CREATE DATABASE ${quoteIdent(name)}`);
      databases.push(name);
    }
    sourceConfig = configFor(databases[0]);
    targetConfig = configFor(databases[1]);
    source = new Client(sourceConfig);
    target = new Client(targetConfig);
    await source.connect();
    await target.connect();
  }, SETUP);

  afterAll(async () => {
    if (sourceConfig) await getPoolForConfig(sourceConfig).end();
    if (targetConfig) await getPoolForConfig(targetConfig).end();
    await source?.end();
    await target?.end();
    for (const name of databases) {
      await server.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
    }
    // The roles own nothing once both databases are gone.
    for (const role of ROLES) await server?.query(`DROP ROLE IF EXISTS ${role}`);
    await server?.end();
  }, SETUP);

  describe.each([
    ["safe mode", false],
    ["data loss allowed", true],
  ])("%s", (_mode, allowDataLoss) => {
    it("control: serial on both sides, only the table owners differ", async () => {
      const run = await walk(
        `CREATE TABLE t (id serial, v text); ALTER TABLE t OWNER TO ${ROLE_A}`,
        "CREATE TABLE t (id serial, v text)",
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await ownerOf("t_id_seq")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await ownerOf("t_id_seq")).toBe("postgres");
    }, SLOW);

    it("a: a loose sequence with its own owner in the source, tied to a column in the target", async () => {
      const run = await walk(
        `CREATE TABLE t (id int); CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO ${ROLE_A}`,
        "CREATE TABLE t (id int); CREATE SEQUENCE s OWNED BY t.id",
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await tiedTo("s")).toBeNull();
      expect(await ownerOf("s")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await tiedTo("s")).toBe("t.id");
      expect(await ownerOf("s")).toBe("postgres");
    }, SLOW);

    it("b: a serial whose default was pointed at another sequence in the source", async () => {
      const run = await walk(
        "CREATE TABLE t (id serial, v text); CREATE SEQUENCE other; " +
          `ALTER TABLE t ALTER id SET DEFAULT nextval('other'); ALTER TABLE t OWNER TO ${ROLE_A}`,
        "CREATE TABLE t (id serial, v text)",
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await ownerOf("t")).toBe(ROLE_A);
      expect(await ownerOf("t_id_seq")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await ownerOf("t_id_seq")).toBe("postgres");
    }, SLOW);

    it("b, mirrored: the default was pointed at another sequence in the target", async () => {
      const run = await walk(
        `CREATE TABLE t (id serial, v text); ALTER TABLE t OWNER TO ${ROLE_A}`,
        "CREATE TABLE t (id serial, v text); CREATE SEQUENCE other; " +
          "ALTER TABLE t ALTER id SET DEFAULT nextval('other')",
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(await ownerOf("t")).toBe(ROLE_A);
      expect(await ownerOf("t_id_seq")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await ownerOf("t_id_seq")).toBe("postgres");
    }, SLOW);

    it("c: a serial table whose name has an apostrophe", async () => {
      const run = await walk(
        `CREATE TABLE "o'neil" (id serial, v text); ALTER TABLE "o'neil" OWNER TO ${ROLE_A}`,
        `CREATE TABLE "o'neil" (id serial, v text)`,
        allowDataLoss
      );
      // The sequence belongs to its column, so it is not a sequence of its own.
      expect(run.wanted.sequences?.find((s) => s.name === "o'neil_id_seq")?.ownedByColumn).toBe("id");
      expect(run.wanted.tables[0].columns[0].sequenceOptions).toBeDefined();
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await ownerOf("o'neil_id_seq")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await ownerOf("o'neil_id_seq")).toBe("postgres");
    }, SLOW);

    it("c: a new serial table whose name has an apostrophe", async () => {
      const run = await walk(
        `CREATE TABLE keep (v text); CREATE TABLE "o'neil" (id serial, v text); ALTER TABLE "o'neil" OWNER TO ${ROLE_A}`,
        "CREATE TABLE keep (v text)",
        true
      );
      expect(run.forward).toContain(`"id" serial`);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await tiedTo("o'neil_id_seq")).toBe(`"o'neil".id`);
      await run.undo();
    }, SLOW);

    it("d: serial in the source, a plain column and a loose sequence of another role in the target", async () => {
      const run = await walk(
        "CREATE TABLE t (id serial)",
        `CREATE TABLE t (id int NOT NULL); CREATE SEQUENCE t_id_seq; ALTER SEQUENCE t_id_seq OWNER TO ${ROLE_B}`,
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await tiedTo("t_id_seq")).toBe("t.id");
      expect(await ownerOf("t_id_seq")).toBe("postgres");
      expect(await run.undo()).toEqual([[]]);
      expect(await tiedTo("t_id_seq")).toBeNull();
      expect(await ownerOf("t_id_seq")).toBe(ROLE_B);
    }, SLOW);

    it("a, mirrored: tied by hand in the source, loose and another role's in the target", async () => {
      const run = await walk(
        `CREATE TABLE t (id int); CREATE SEQUENCE s OWNED BY t.id; ALTER TABLE t OWNER TO ${ROLE_A}`,
        `CREATE TABLE t (id int); CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO ${ROLE_B}`,
        allowDataLoss
      );
      // No ALTER SEQUENCE ... OWNER TO of its own for a sequence the source ties.
      expect(run.forward).not.toMatch(/Set owner of sequence s /);
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await tiedTo("s")).toBe("t.id");
      expect(await ownerOf("s")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await tiedTo("s")).toBeNull();
      expect(await ownerOf("s")).toBe(ROLE_B);
    }, SLOW);

    it("a: a sequence tied by hand comes with a new table", async () => {
      const run = await walk(
        `CREATE TABLE keep (v text); CREATE TABLE t (id int); CREATE SEQUENCE s OWNED BY t.id; ALTER TABLE t OWNER TO ${ROLE_A}`,
        "CREATE TABLE keep (v text)",
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await tiedTo("s")).toBe("t.id");
      expect(await ownerOf("s")).toBe(ROLE_A);
      await run.undo();
      expect(await ownerOf("s")).toBeNull();
    }, SLOW);

    it("b: the default was pointed at another sequence on both sides, the table owners differ", async () => {
      const repointed =
        "CREATE TABLE t (id serial, v text); CREATE SEQUENCE other; " +
        "ALTER TABLE t ALTER id SET DEFAULT nextval('other')";
      const run = await walk(`${repointed}; ALTER TABLE t OWNER TO ${ROLE_A}`, repointed, allowDataLoss);
      // pg_depend still ties t_id_seq to t.id, whatever the default reads.
      expect(run.wanted.sequences?.find((seq) => seq.name === "t_id_seq")).toMatchObject({
        ownedByTable: null,
        tiedToTable: "t",
        tiedToColumn: "id",
      });
      expect(run.forward).not.toMatch(/ALTER SEQUENCE "t_id_seq" OWNER TO/);
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await ownerOf("t")).toBe(ROLE_A);
      expect(await ownerOf("t_id_seq")).toBe(ROLE_A);
      expect(await ownerOf("other")).toBe("postgres");
      expect(await run.undo()).toEqual([[]]);
      expect(await ownerOf("t_id_seq")).toBe("postgres");
    }, SLOW);

    it("S8: a column grant on a column whose name has a line break, and the column goes", async () => {
      const run = await walk(
        "CREATE TABLE t (id int)",
        `CREATE TABLE t (id int, "a\nb" text); GRANT SELECT ("a\nb") ON t TO ${ROLE_A}`,
        allowDataLoss
      );
      // The grant goes with the column, so no REVOKE names it.
      expect(run.forward).not.toMatch(/REVOKE/);
      expect(run.forwardWarnings).toEqual([[], []]);
      if (allowDataLoss) expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      await run.undo();
      expect(
        await fact(
          `SELECT has_column_privilege('${ROLE_A}', 't', E'a\\nb', 'SELECT')::text`
        )
      ).toBe("true");
    }, SLOW);

    it("S9: a login that does not own the sequence gets warnings, not a failed deploy", async () => {
      const mine = `ALTER TABLE t OWNER TO ${DEPLOYER}`;
      const run = await walk(
        `CREATE TABLE t (id serial); ${mine}`,
        `CREATE TABLE t (id int NOT NULL); ${mine}; CREATE SEQUENCE t_id_seq; ` +
          `ALTER SEQUENCE t_id_seq OWNER TO ${ROLE_B}; GRANT ALL ON SEQUENCE t_id_seq TO ${DEPLOYER}`,
        allowDataLoss,
        { runAs: DEPLOYER, schemaOwner: DEPLOYER }
      );
      for (const heard of run.forwardWarnings) {
        expect(heard.join("\n")).toMatch(
          /The owner of sequence t_id_seq was not changed: must be owner of sequence t_id_seq/
        );
        expect(heard.join("\n")).toMatch(
          /Sequence t_id_seq was not tied to column id of table t: must be owner of sequence t_id_seq/
        );
      }
      // Everything else in the script ran and was committed.
      expect(await fact("SELECT pg_get_expr(adbin, adrelid) FROM pg_attrdef WHERE adrelid = 't'::regclass")).toMatch(
        /nextval/
      );
      expect(await tiedTo("t_id_seq")).toBeNull();
      expect(await ownerOf("t_id_seq")).toBe(ROLE_B);
    }, SLOW);

    it("d, mirrored: a serial in the target is a plain column in the source", async () => {
      const run = await walk("CREATE TABLE t (id int NOT NULL)", "CREATE TABLE t (id serial)", allowDataLoss);
      expect(run.forwardWarnings).toEqual([[], []]);
      // The sequence does not stay behind, tied to a column that no longer reads it.
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await ownerOf("t_id_seq")).toBeNull();
      expect(await run.undo()).toEqual([[]]);
      expect(await tiedTo("t_id_seq")).toBe("t.id");
    }, SLOW);

    it("d, mirrored, shared: a table only the target has reads the same sequence", async () => {
      const run = await walk(
        "CREATE TABLE t (id int NOT NULL)",
        "CREATE TABLE t (id serial); CREATE TABLE extra (n int DEFAULT nextval('t_id_seq'))",
        allowDataLoss
      );
      // The script keeps the sequence instead of a DROP that would be refused
      // and stop the deploy, and says why.
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(run.forward).not.toMatch(/DROP SEQUENCE IF EXISTS "t_id_seq"/);
      expect(run.planWarnings.join("\n")).toContain('Sequence "t_id_seq" is kept.');
      expect(await ownerOf("t_id_seq")).not.toBeNull();
      expect(await run.undo()).toEqual([[]]);
      expect(await tiedTo("t_id_seq")).toBe("t.id");
    }, SLOW);

    it("d, with the table's owner changing too", async () => {
      const run = await walk(
        `CREATE TABLE t (id serial); ALTER TABLE t OWNER TO ${ROLE_A}`,
        `CREATE TABLE t (id int NOT NULL); CREATE SEQUENCE t_id_seq; ALTER SEQUENCE t_id_seq OWNER TO ${ROLE_B}`,
        allowDataLoss
      );
      expect(run.forwardWarnings).toEqual([[], []]);
      expect(stillToDo(run.wanted, await read(targetConfig))).toEqual([]);
      expect(await tiedTo("t_id_seq")).toBe("t.id");
      expect(await ownerOf("t_id_seq")).toBe(ROLE_A);
      expect(await run.undo()).toEqual([[]]);
      expect(await tiedTo("t_id_seq")).toBeNull();
      expect(await ownerOf("t_id_seq")).toBe(ROLE_B);
    }, SLOW);
  });
});
