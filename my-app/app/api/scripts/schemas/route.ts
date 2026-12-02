import { NextRequest, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth-guard";
import pool, { syncMetadataTables } from "@/lib/version-db";
import { getPoolForConfig, SCHEMA_LIST_PARAMS, SCHEMA_LIST_SQL, schemaFactsFromRows } from "@/lib/postgres";
import { rankSchemas } from "@/lib/schema-default";
import { buildPgConfig } from "@/lib/connection-config";
import { credentialsMessage } from "@/lib/secret-store";

export async function GET(req: NextRequest) {
  const gate = await requirePermission("scripts:read", "deploy:read", "version_sync:read", "visualizer:read");
  if (!gate.ok) return gate.response;

  const { searchParams } = new URL(req.url);
  const connectionId = Number(searchParams.get("connectionId"));

  if (!connectionId) {
    return NextResponse.json(
      { error: "connectionId is required." },
      { status: 400 }
    );
  }

  // ── 1. Look up the saved connection from the app metadata database ──────────
  // Same pool the Connections screen saves to (version-db), so any connection the
  // user created is visible here. We read connection_string + ssl too, so URI and
  // SSL-required hosts (Neon, Supabase, RDS) work exactly like the rest of the app.
  let connRow: {
    host: string;
    port: number;
    database_name: string;
    username: string;
    password: string;
    connection_string: string | null;
    ssl: boolean | null;
    ssl_mode: string | null;
    name: string;
  };

  try {
    // The ssl_mode column is added lazily; make sure it exists before selecting it.
    await syncMetadataTables();
    const result = await pool.query(
      `SELECT host, port, database_name, username, password, connection_string, ssl, ssl_mode, name
       FROM connections
       WHERE id = $1 AND org_id = $2`,
      [connectionId, gate.principal.orgId]
    );

    // Another organization's connection reads as missing, the same answer a
    // deleted one gets, so this cannot be used to learn which ids exist.
    if (result.rows.length === 0) {
      return NextResponse.json(
        { error: `No saved connection found with id ${connectionId}.` },
        { status: 404 }
      );
    }

    connRow = result.rows[0];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Could not read saved connection: ${message}` },
      { status: 500 }
    );
  }

  // ── 2. Connect to the target database (SSL/URI-aware via buildPgConfig) ──────
  // buildPgConfig decrypts the saved password, and throws when this server's
  // APP_ENCRYPTION_KEY is missing or is not the key it was saved with. Left
  // uncaught, that was a bare 500 instead of an error the screen can show.
  let targetConfig: ReturnType<typeof buildPgConfig>;
  try {
    targetConfig = buildPgConfig({
      host: connRow.host,
      port: connRow.port,
      database: connRow.database_name,
      user: connRow.username,
      password: connRow.password,
      connectionString: connRow.connection_string,
      ssl: Boolean(connRow.ssl),
      sslMode: connRow.ssl_mode,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Script schemas — could not read the saved connection's credentials:", message);
    return NextResponse.json({ error: credentialsMessage(err) }, { status: 500 });
  }
  const targetPool = getPoolForConfig(targetConfig);

  let client;
  try {
    client = await targetPool.connect();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      {
        error:
          `Could not connect to "${connRow.name}" ` +
          `(${connRow.host}:${connRow.port}/${connRow.database_name}). ` +
          `Check that the database is running and credentials are correct. ` +
          `Details: ${message}`,
      },
      { status: 503 }
    );
  }

  try {
    // ── 3. Query user schemas — exclude Postgres + provider-managed schemas ───
    // `ranked` is the same names, best default first, so every picker opens
    // on a schema that has tables this login can use. See lib/schema-default.
    const result = await client.query<{ schema_name: string; usable?: boolean; tables?: number }>(
      SCHEMA_LIST_SQL,
      SCHEMA_LIST_PARAMS
    );

    return NextResponse.json({
      schemas: result.rows.map((r) => r.schema_name),
      ranked: rankSchemas(schemaFactsFromRows(result.rows)),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Schema query failed: ${message}` },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}
