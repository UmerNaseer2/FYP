// POST /api/scripts/apply refuses to run a version that is retired in the
// GitHub registry, whichever screen or tool posted it. Deploy hides a retired
// version and Version Sync marks it, but the rule is kept on the server.
//
// The target database is the fake client from helpers/fake-pg, and the
// registry listing is a mock. Nothing here reaches a real database or GitHub.
import { NextRequest } from "next/server";
import { createFakeClient, queryTexts, type FakeClient, type FakeStep } from "./helpers/fake-pg";
import { FAKE_TOKEN, guardGitHub, type GitHubGuard } from "./helpers/no-github";

// Relative paths on purpose: next/jest rewrites the @/ alias inside import
// statements only, so jest.mock("@/...") would not resolve.
jest.mock("../lib/auth/guard", () => ({
  requirePermission: async () => ({
    ok: true,
    principal: require("./helpers/principals").principalFor("editor", { email: "a@test" }),
  }),
}));

const mockPoolQuery = jest.fn<Promise<unknown>, unknown[]>(async () => ({ rows: [] }));
jest.mock("../lib/db/version-db", () => ({
  __esModule: true,
  default: { query: (...args: unknown[]) => mockPoolQuery(...args) },
  syncMetadataTables: async () => undefined,
}));

let mockClient: FakeClient;
const mockConnect = jest.fn(async () => mockClient);
jest.mock("../lib/postgres", () => ({
  getPoolForConfig: () => ({ connect: () => mockConnect() }),
}));
jest.mock("../lib/connections/config", () => ({
  buildPgConfig: () => ({}),
}));
jest.mock("../lib/versions/lineage-db", () => ({
  findTrackedSchema: async () => null,
  recordAppliedMigrationToLineage: async () => ({ advanced: false }),
}));
jest.mock("../lib/github/registry-archive", () => ({
  archiveAppliedVersions: async () => null,
}));
const mockClaimApproval = jest.fn(async () => null);
jest.mock("../lib/deploy/approvals-db", () => ({
  claimApproval: () => mockClaimApproval(),
  releaseApproval: async () => undefined,
}));

// The registry, as the retired check sees it: the settings lookup and one
// folder listing per family.
type Listing = { ok: true; files: Array<{ name: string; sha: string; type?: string }> } | { ok: false; status: number; error: string };
const mockConfigFor = jest.fn<Promise<unknown>, unknown[]>();
const mockListFamilyFiles = jest.fn<Promise<Listing>, unknown[]>();
jest.mock("../lib/github/config", () => ({
  ...jest.requireActual("../lib/github/config"),
  githubConfigFor: (...args: unknown[]) => mockConfigFor(...args),
}));
jest.mock("../lib/github/registry", () => ({
  ...jest.requireActual("../lib/github/registry"),
  listFamilyFiles: (...args: unknown[]) => mockListFamilyFiles(...args),
}));

type RouteModule = typeof import("../app/api/scripts/apply/route");
let POST: RouteModule["POST"];

function connectionRow() {
  return {
    host: "db.test", port: 5432, database_name: "sales", username: "app",
    password: "not-a-real-password", connection_string: null, ssl: false,
    ssl_mode: "disable", name: "Sales",
  };
}

type Script = { script_name: string; version: string; sql_content: string; down_sql?: string };
const A: Script = { script_name: "shop", version: "1.0.0", sql_content: "CREATE TABLE a (id int);", down_sql: "DROP TABLE a;" };
const B: Script = { script_name: "shop", version: "1.1.0", sql_content: "CREATE TABLE b (id int);", down_sql: "DROP TABLE b;" };
const OTHER: Script = { script_name: "billing", version: "1.1.0", sql_content: "CREATE TABLE inv (id int);" };

function target(): FakeStep[] {
  return [
    { match: /information_schema\.schemata/, rows: [{ exists: 1 }] },
    { match: /INSERT INTO "sales"\.script_patch/, rows: [{ applied_at: "2026-11-19T00:00:00.000Z" }] },
  ];
}

function folder(...names: string[]): Listing {
  return { ok: true, files: names.map((name, index) => ({ name, sha: `sha${index}`, type: "file" })) };
}

async function apply(scripts: Script[], dryRun: boolean) {
  const res = await POST(
    new NextRequest("http://localhost/api/scripts/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ connectionId: 7, schemaName: "sales", scripts, dryRun }),
    })
  );
  const text = await res.text();
  expect(text).not.toContain(FAKE_TOKEN);
  expect(text).not.toContain("not-a-real-password");
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
}

let guard: GitHubGuard;
let consoleSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;

beforeAll(async () => {
  ({ POST } = await import("../app/api/scripts/apply/route"));
});

beforeEach(() => {
  guard = guardGitHub();
  mockPoolQuery.mockReset();
  mockPoolQuery.mockResolvedValue({ rows: [connectionRow()] });
  mockConnect.mockClear();
  mockClaimApproval.mockClear();
  mockConfigFor.mockReset();
  mockConfigFor.mockResolvedValue({ ok: true, source: "server", owner: "acme", repo: "registry", token: FAKE_TOKEN });
  mockListFamilyFiles.mockReset();
  mockClient = createFakeClient(target());
  consoleSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  consoleSpy.mockRestore();
  logSpy.mockRestore();
  guard.restore();
  expect(guard.unexpected).toEqual([]);
});

describe("a retired version", () => {
  it.each([
    ["a real run", false],
    ["a dry run", true],
  ])("is refused with 409 before %s touches the target", async (_label, dryRun) => {
    mockListFamilyFiles.mockResolvedValue(folder("v1.0.0.sql", "v1.1.0.sql", "v1.1.0.down.sql", "v1.1.0.retired.md"));
    const { status, body } = await apply([A, B], dryRun);

    expect(status).toBe(409);
    expect(body.code).toBe("version_retired");
    expect(body.nothingRan).toBe(true);
    expect(body.retired).toEqual([{ scriptName: "shop", version: "1.1.0" }]);
    expect(body.error).toBe(
      'v1.1.0 of "shop" is retired. A retired version can\'t be run on a database, so nothing was run. ' +
        "A database that already ran it can still roll it back. To bring a retired version back, " +
        "delete its retired note in GitHub."
    );
    // No dashes in words a person reads.
    expect(String(body.error)).not.toMatch(/[–—]/);

    // Refused before the target was opened and before any approval was spent.
    expect(mockConnect).not.toHaveBeenCalled();
    expect(queryTexts(mockClient)).toEqual([]);
    expect(mockClaimApproval).not.toHaveBeenCalled();
    // The folder asked about is this connection's database, schema and script.
    expect(mockListFamilyFiles).toHaveBeenCalledTimes(1);
    expect(mockListFamilyFiles.mock.calls[0].slice(1)).toEqual(["", "sales", "sales", "shop"]);
  });

  it("is refused however the note or the request spells it", async () => {
    mockListFamilyFiles.mockResolvedValue(folder("v1.0.sql", "v1.0.retired.md"));
    const { status, body } = await apply([A], false);
    expect(status).toBe(409);
    expect(body.code).toBe("version_retired");
  });

  it("names every retired version of the run, and lists one folder per script", async () => {
    mockListFamilyFiles.mockImplementation(async (...args: unknown[]) =>
      args[4] === "shop"
        ? folder("v1.0.0.sql", "v1.0.0.retired.md", "v1.1.0.sql", "v1.1.0.retired.md")
        : folder("v1.1.0.sql")
    );
    const { status, body } = await apply([A, B, OTHER], false);
    expect(status).toBe(409);
    expect(body.retired).toEqual([
      { scriptName: "shop", version: "1.0.0" },
      { scriptName: "shop", version: "1.1.0" },
    ]);
    expect(String(body.error)).toContain('These versions are retired: v1.0.0 of "shop", v1.1.0 of "shop".');
    expect(mockListFamilyFiles).toHaveBeenCalledTimes(2);
  });
});

describe("a run with no retired version", () => {
  it("runs when another version of the script is the retired one", async () => {
    mockListFamilyFiles.mockResolvedValue(folder("v1.0.0.sql", "v1.1.0.sql", "v1.1.0.retired.md"));
    const { status, body } = await apply([A], false);
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(queryTexts(mockClient)).toContain("COMMIT");
  });

  it("runs when the same version number is retired in another script only", async () => {
    mockListFamilyFiles.mockImplementation(async (...args: unknown[]) =>
      args[4] === "shop" ? folder("v1.1.0.sql", "v1.1.0.retired.md") : folder("v1.1.0.sql")
    );
    const { status } = await apply([OTHER], false);
    expect(status).toBe(200);
  });

  it("runs a script the registry has never heard of", async () => {
    mockListFamilyFiles.mockResolvedValue(folder());
    const { status } = await apply([A], false);
    expect(status).toBe(200);
  });
});

// The check must never stop a run that has nothing to do with the registry.
describe("when the registry cannot answer", () => {
  it("runs when GitHub is not set up, and asks GitHub nothing", async () => {
    mockConfigFor.mockResolvedValue({ ok: false, status: 500, code: "github_unconfigured", message: "Not set up." });
    const { status, body } = await apply([A], false);
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockListFamilyFiles).not.toHaveBeenCalled();
  });

  it("runs when the folder could not be listed, and writes that down", async () => {
    mockListFamilyFiles.mockResolvedValue({ ok: false, status: 502, error: "GitHub could not be reached." });
    const { status } = await apply([A], false);
    expect(status).toBe(200);
    expect(consoleSpy.mock.calls.some((call) => String(call[0]).includes("retired versions"))).toBe(true);
  });

  it("runs when the lookup itself breaks", async () => {
    mockListFamilyFiles.mockRejectedValue(new Error("socket hang up"));
    const { status } = await apply([A], false);
    expect(status).toBe(200);
  });

  it("does not ask about a script name the registry could not hold", async () => {
    const odd: Script = { ...A, script_name: "shop/../x" };
    await apply([odd], false);
    expect(mockListFamilyFiles).not.toHaveBeenCalled();
  });
});
