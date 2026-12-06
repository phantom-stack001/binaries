/**
 * Read-only production diagnostics for issue #45 (org workspace visibility / list create).
 *
 * Usage:
 *   npx tsx server/scripts/ops-diagnose-org-workspace.ts
 *
 * Does not mutate data. Prints ownership counts and whether migration 0018 appears applied.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

import postgres from "postgres";

function loadDatabaseUrl() {
  if (process.env.DATABASE_URL?.trim()) return process.env.DATABASE_URL.trim();
  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) {
    throw new Error("DATABASE_URL is not set and .env was not found");
  }
  const match = readFileSync(envPath, "utf8").match(/^DATABASE_URL=(.+)$/m);
  if (!match?.[1]) throw new Error("DATABASE_URL missing from .env");
  return match[1].trim().replace(/^["']|["']$/g, "");
}

async function main() {
  const url = loadDatabaseUrl();
  const sql = postgres(url, { max: 1, prepare: false, ssl: "require" });

  try {
    const workspaceUser = await sql`
      SELECT id, email, banned, ban_reason
      FROM "user"
      WHERE id = 'org_workspace'
    `;

    const tables = ["contact_lists", "contacts", "campaigns", "delivery_jobs"] as const;
    const ownership: Record<string, unknown> = {};
    for (const table of tables) {
      ownership[table] = await sql.unsafe(
        `SELECT user_id, COUNT(*)::int AS count FROM ${table} GROUP BY user_id ORDER BY count DESC`,
      );
    }

    let migrationTable: string | null = null;
    let migrationCount = 0;
    for (const table of ["drizzle.__drizzle_migrations", "__drizzle_migrations"]) {
      try {
        const rows = await sql.unsafe(`SELECT COUNT(*)::int AS count FROM ${table}`);
        migrationTable = table;
        migrationCount = rows[0]?.count ?? 0;
        break;
      } catch {
        // try next table name
      }
    }

    // Heuristic: 0018 creates org_workspace + remaps campaigns/delivery_jobs.
    const campaignsOnWorkspace = await sql`
      SELECT COUNT(*)::int AS count
      FROM campaigns
      WHERE user_id = 'org_workspace'
    `;
    const campaignsElsewhere = await sql`
      SELECT COUNT(*)::int AS count
      FROM campaigns
      WHERE user_id <> 'org_workspace'
    `;

    const report = {
      workspaceUserPresent: workspaceUser.length > 0,
      workspaceUser,
      ownership,
      migrationTable,
      migrationCount,
      campaignsOnWorkspace: campaignsOnWorkspace[0]?.count ?? 0,
      campaignsElsewhere: campaignsElsewhere[0]?.count ?? 0,
      guidance: {
        createListFkRisk:
          workspaceUser.length === 0
            ? "org_workspace user missing — POST /api/contact-lists will hit SQLSTATE 23503 until ensureOrgWorkspaceUser/migration runs"
            : "org_workspace user present — create-list FK should succeed",
        visibilityRisk:
          (campaignsElsewhere[0]?.count ?? 0) > 0
            ? "Campaigns/jobs still owned by real users — apply drizzle migration 0018_share_org_workspace_data after backup"
            : "Campaign ownership looks remapped to org_workspace",
      },
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  const message =
    error instanceof Error
      ? error.message || error.name || "Unknown error"
      : typeof error === "string"
        ? error
        : JSON.stringify(error);
  console.error("[db:diagnose-org-workspace]", message);
  if (error instanceof Error && error.cause) {
    console.error("[db:diagnose-org-workspace] cause", error.cause);
  }
  process.exit(1);
});
