import { and, desc, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "../db/index.js";
import { contactListMembers, contactLists, contacts } from "../db/schema.js";
import { AUDIT_ACTIONS } from "../lib/audit-taxonomy.js";
import { ensureOrgWorkspaceUser, ORG_WORKSPACE_USER_ID } from "../lib/org-workspace.js";
import type { ContactListFilters } from "./contacts.js";
import { iterateMatchingContactIdChunks } from "./contacts.js";
import { recordAuditEvent } from "./audit-log.js";

export function serializeContactList(
  row: typeof contactLists.$inferSelect,
  memberCount: number,
  canManage = true,
  canAddContacts = true,
) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isTestList: row.isTestList,
    memberCount,
    canManage,
    canAddContacts,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listContactLists(db: Database, userId: string | null, manageableOwnerId?: string, canManageAll = false) {
  const rows = await db
    .select()
    .from(contactLists)
    .where(userId ? eq(contactLists.userId, userId) : undefined)
    .orderBy(desc(contactLists.updatedAt));

  const counts = await db
    .select({
      listId: contactListMembers.listId,
      count: sql<number>`count(*)::int`,
    })
    .from(contactListMembers)
    .innerJoin(contactLists, eq(contactLists.id, contactListMembers.listId))
    .where(userId ? eq(contactLists.userId, userId) : undefined)
    .groupBy(contactListMembers.listId);

  const countMap = new Map(counts.map((row) => [row.listId, row.count]));

  return rows.map((row) =>
    serializeContactList(row, countMap.get(row.id) ?? 0, canManageAll, Boolean(manageableOwnerId && row.userId === manageableOwnerId)),
  );
}

export async function getContactListById(db: Database, userId: string | null, listId: string) {
  const [row] = await db
    .select()
    .from(contactLists)
    .where(userId ? and(eq(contactLists.id, listId), eq(contactLists.userId, userId)) : eq(contactLists.id, listId))
    .limit(1);
  return row ?? null;
}

export async function createContactList(
  db: Database,
  userId: string,
  input: { name: string; description?: string; isTestList?: boolean },
  actorUserId?: string,
) {
  if (userId === ORG_WORKSPACE_USER_ID) {
    await ensureOrgWorkspaceUser(db);
  }

  try {
    const [row] = await db
      .insert(contactLists)
      .values({
        id: crypto.randomUUID(),
        userId,
        name: input.name.trim(),
        description: input.description?.trim() ?? "",
        isTestList: input.isTestList ?? false,
      })
      .returning();
    if (row) {
      await recordAuditEvent(db, {
        action: AUDIT_ACTIONS.contactListCreated,
        category: "RECIPIENT_LIST",
        actorUserId: actorUserId ?? userId,
        resourceType: "contact_list",
        resourceId: row.id,
        metadata: { listName: row.name, isTestList: row.isTestList },
      });
    }
    return row ?? null;
  } catch (error) {
    const pgCode = (error as { code?: string }).code;
    if (pgCode === "23505") throw new Error("DUPLICATE_NAME", { cause: error });
    if (pgCode === "23503") throw new Error("WORKSPACE_OWNER_MISSING", { cause: error });
    throw error;
  }
}

export async function updateContactList(
  db: Database,
  userId: string | null,
  listId: string,
  input: { name?: string; description?: string; isTestList?: boolean },
  actorUserId?: string,
) {
  const existing = await getContactListById(db, userId, listId);
  if (!existing) return null;

  try {
    const [row] = await db
      .update(contactLists)
      .set({
        name: input.name?.trim() ?? existing.name,
        description: input.description?.trim() ?? existing.description,
        isTestList: input.isTestList ?? existing.isTestList,
        updatedAt: new Date(),
      })
      .where(userId ? and(eq(contactLists.id, listId), eq(contactLists.userId, userId)) : eq(contactLists.id, listId))
      .returning();
    if (!row) return null;
    const nameOrDescriptionChanged =
      row.name !== existing.name || row.description !== existing.description;
    if (nameOrDescriptionChanged) {
      await recordAuditEvent(db, {
        action: AUDIT_ACTIONS.contactListUpdated,
        category: "RECIPIENT_LIST",
        actorUserId: actorUserId ?? userId,
        resourceType: "contact_list",
        resourceId: row.id,
        metadata: { listName: row.name },
      });
    }
    return { row, previousIsTestList: existing.isTestList };
  } catch (error) {
    const pgCode = (error as { code?: string }).code;
    if (pgCode === "23505") throw new Error("DUPLICATE_NAME", { cause: error });
    throw error;
  }
}

export async function deleteContactList(db: Database, userId: string | null, listId: string, actorUserId?: string) {
  const [row] = await db
    .delete(contactLists)
    .where(userId ? and(eq(contactLists.id, listId), eq(contactLists.userId, userId)) : eq(contactLists.id, listId))
    .returning({ id: contactLists.id, name: contactLists.name });
  if (row) {
    await recordAuditEvent(db, {
      action: AUDIT_ACTIONS.contactListDeleted,
      category: "RECIPIENT_LIST",
      actorUserId: actorUserId ?? userId ?? "system",
      resourceType: "contact_list",
      resourceId: row.id,
      metadata: { listName: row.name },
    });
  }
  return row ? { id: row.id } : null;
}

export async function listContactsInList(
  db: Database,
  userId: string | null,
  listId: string,
  page: number,
  limit: number,
) {
  const list = await getContactListById(db, userId, listId);
  if (!list) return null;

  const offset = (page - 1) * limit;

  const [rows, countRow] = await Promise.all([
    db
      .select({ contact: contacts })
      .from(contactListMembers)
      .innerJoin(contacts, eq(contacts.id, contactListMembers.contactId))
      .where(
        and(eq(contactListMembers.listId, listId), eq(contacts.userId, list.userId)),
      )
      .orderBy(desc(contacts.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(contactListMembers)
      .innerJoin(contacts, eq(contacts.id, contactListMembers.contactId))
      .where(
        and(eq(contactListMembers.listId, listId), eq(contacts.userId, list.userId)),
      ),
  ]);

  const total = countRow[0]?.count ?? 0;

  return {
    list,
    contacts: rows.map((row) => row.contact),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function addContactsToList(
  db: Database,
  userId: string,
  listId: string,
  contactIds: string[],
) {
  const list = await getContactListById(db, userId, listId);
  if (!list) return null;

  const owned = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.userId, list.userId), inArray(contacts.id, contactIds)));

  if (owned.length === 0) {
    return { matched: 0, added: 0, skipped: 0, requested: contactIds.length };
  }

  const existingMembers = await db
    .select({ contactId: contactListMembers.contactId })
    .from(contactListMembers)
    .where(
      and(
        eq(contactListMembers.listId, listId),
        inArray(contactListMembers.contactId, owned.map((row) => row.id)),
      ),
    );
  const existingSet = new Set(existingMembers.map((row) => row.contactId));
  const toInsert = owned.filter((contact) => !existingSet.has(contact.id));

  if (toInsert.length > 0) {
    await db
      .insert(contactListMembers)
      .values(
        toInsert.map((contact) => ({
          id: crypto.randomUUID(),
          listId,
          contactId: contact.id,
        })),
      )
      .onConflictDoNothing({ target: [contactListMembers.listId, contactListMembers.contactId] });
  }

  return {
    matched: owned.length,
    added: toInsert.length,
    skipped: owned.length - toInsert.length,
    requested: contactIds.length,
  };
}

export async function addContactsToListByFilter(
  db: Database,
  userId: string,
  listId: string,
  filters: ContactListFilters,
) {
  const list = await getContactListById(db, userId, listId);
  if (!list) return null;

  let matched = 0;
  let added = 0;
  let skipped = 0;

  for await (const chunk of iterateMatchingContactIdChunks(db, list.userId, filters)) {
    matched = chunk.total;
    const result = await addContactsToList(db, userId, listId, chunk.ids);
    if (!result) return null;
    added += result.added;
    skipped += result.skipped;
  }

  return { matched, added, skipped, requested: matched };
}

export async function removeContactFromList(
  db: Database,
  userId: string | null,
  listId: string,
  contactId: string,
) {
  const list = await getContactListById(db, userId, listId);
  if (!list) return null;

  const contact = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(userId ? and(eq(contacts.id, contactId), eq(contacts.userId, userId)) : eq(contacts.id, contactId))
    .limit(1);

  if (!contact[0]) return null;

  const [row] = await db
    .delete(contactListMembers)
    .where(
      and(
        eq(contactListMembers.listId, listId),
        eq(contactListMembers.contactId, contactId),
      ),
    )
    .returning({ id: contactListMembers.id });

  return row ?? null;
}

export async function removeContactsFromList(
  db: Database,
  userId: string | null,
  listId: string,
  contactIds: string[],
) {
  const list = await getContactListById(db, userId, listId);
  if (!list) return null;

  const result = await db
    .delete(contactListMembers)
    .where(
      and(
        eq(contactListMembers.listId, listId),
        inArray(contactListMembers.contactId, contactIds),
      ),
    )
    .returning({ id: contactListMembers.id });

  return { removed: result.length };
}
