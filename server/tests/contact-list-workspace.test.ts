import { beforeEach, describe, expect, it, vi } from "vitest";

const ensureOrgWorkspaceUserMock = vi.fn(async (_db: unknown) => undefined);

vi.mock("../lib/org-workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/org-workspace.js")>();
  return {
    ...actual,
    ensureOrgWorkspaceUser: (db: unknown) => ensureOrgWorkspaceUserMock(db),
  };
});

vi.mock("../services/audit-log.js", () => ({
  recordAuditEvent: vi.fn(async () => undefined),
}));

import { ORG_WORKSPACE_USER_ID } from "../lib/org-workspace.js";
import { createContactList } from "../services/contact-lists.js";

describe("createContactList workspace ownership", () => {
  beforeEach(() => {
    ensureOrgWorkspaceUserMock.mockClear();
  });

  it("ensures the org workspace user before inserting a shared list", async () => {
    const inserted: Record<string, unknown>[] = [];
    const db = {
      insert: () => ({
        values: (value: Record<string, unknown>) => {
          if (value.id === ORG_WORKSPACE_USER_ID || value.email === "workspace@system.local") {
            return { onConflictDoNothing: async () => undefined };
          }
          inserted.push(value);
          return {
            returning: async () => [{ ...value, createdAt: new Date(), updatedAt: new Date() }],
          };
        },
        onConflictDoNothing: async () => undefined,
      }),
    };

    // ensureOrgWorkspaceUser is mocked; createContactList still calls it for org owner.
    const row = await createContactList(
      db as never,
      ORG_WORKSPACE_USER_ID,
      { name: "Sales leads" },
      "actor-1",
    );

    expect(ensureOrgWorkspaceUserMock).toHaveBeenCalledTimes(1);
    expect(row?.name).toBe("Sales leads");
    expect(inserted[0]).toMatchObject({
      userId: ORG_WORKSPACE_USER_ID,
      name: "Sales leads",
    });
  });

  it("maps foreign-key violations to WORKSPACE_OWNER_MISSING", async () => {
    const db = {
      insert: () => ({
        values: () => ({
          returning: async () => {
            const error = Object.assign(new Error("insert failed"), { code: "23503" });
            throw error;
          },
        }),
      }),
    };

    await expect(
      createContactList(db as never, ORG_WORKSPACE_USER_ID, { name: "Broken" }, "actor-1"),
    ).rejects.toThrow("WORKSPACE_OWNER_MISSING");
    expect(ensureOrgWorkspaceUserMock).toHaveBeenCalled();
  });

  it("maps unique violations to DUPLICATE_NAME", async () => {
    const db = {
      insert: () => ({
        values: () => ({
          returning: async () => {
            const error = Object.assign(new Error("duplicate"), { code: "23505" });
            throw error;
          },
        }),
      }),
    };

    await expect(
      createContactList(db as never, ORG_WORKSPACE_USER_ID, { name: "Dup" }, "actor-1"),
    ).rejects.toThrow("DUPLICATE_NAME");
  });
});
