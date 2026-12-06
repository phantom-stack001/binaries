import type { Hono } from "hono";

import { createLiveDb } from "../db/index.js";
import { loadEnv } from "../env.js";
import { validationError } from "../lib/http-errors.js";
import { canViewAllRecipients, resolveRecipientOwnerId } from "../lib/org-workspace.js";
import { getSessionUser } from "../lib/session.js";
import { userHasPermission } from "../services/access-control.js";
import {
  BulkMatchAllTooLargeError,
  bulkDeleteByFilter,
  bulkDeleteContacts,
  bulkSubscribeByFilter,
  bulkSubscribeContacts,
  bulkUnsubscribeByFilter,
  bulkUnsubscribeContacts,
  createContact,
  deleteContact,
  getContactById,
  getContactStats,
  listContactIds,
  listContacts,
  serializeContact,
  subscribeContact,
  unsubscribeContact,
  updateContact,
} from "../services/contacts.js";
import {
  bulkContactActionSchema,
  CONTACT_LIMITS,
  contactIdParamSchema,
  createContactSchema,
  isBulkMatchAll,
  listContactIdsQuerySchema,
  listContactsQuerySchema,
  updateContactSchema,
} from "../validation/contacts.js";

const env = loadEnv();
const db = createLiveDb(env);

async function canManageContacts(account: { id: string; role?: string | null }) {
  return userHasPermission(db, account, "contacts.update");
}

export function registerContactRoutes(app: Hono) {
  app.get("/api/contacts/stats", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const viewOwnerId = c.req.query("scope") === "all" && canViewAllRecipients(user.role) ? null : ownerId;
    const stats = await getContactStats(db, viewOwnerId);
    return c.json({ stats });
  });

  app.get("/api/contacts/ids", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const canBulk =
      (await userHasPermission(db, user, "contacts.update")) ||
      (await userHasPermission(db, user, "contacts.delete"));
    if (!canBulk) {
      return c.json({ error: "You do not have permission to select contacts for bulk actions." }, 403);
    }
    const ownerId = resolveRecipientOwnerId(user);
    const viewOwnerId = c.req.query("scope") === "all" && canViewAllRecipients(user.role) ? null : ownerId;

    const parsed = listContactIdsQuerySchema.safeParse({
      q: c.req.query("q"),
      status: c.req.query("status"),
      listId: c.req.query("listId"),
      limit: c.req.query("limit") ?? CONTACT_LIMITS.bulkMaxIds,
    });
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    const result = await listContactIds(db, viewOwnerId, parsed.data);
    return c.json(result);
  });

  app.get("/api/contacts", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const viewOwnerId = c.req.query("scope") === "all" && canViewAllRecipients(user.role) ? null : ownerId;
    const canManage = await canManageContacts(user);

    const parsed = listContactsQuerySchema.safeParse({
      page: c.req.query("page"),
      limit: c.req.query("limit"),
      q: c.req.query("q"),
      status: c.req.query("status"),
      listId: c.req.query("listId"),
      sort: c.req.query("sort"),
    });
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    const result = await listContacts(db, viewOwnerId, parsed.data, ownerId, canManage);
    return c.json(result);
  });

  app.post("/api/contacts", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const canManage = await canManageContacts(user);

    const body = await c.req.json().catch(() => null);
    const parsed = createContactSchema.safeParse(body);
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    try {
      const row = await createContact(db, ownerId, parsed.data, user.id);
      return c.json({ contact: serializeContact(row, { canManage, canAddToList: true }) }, 201);
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === "DUPLICATE_EMAIL") {
          return c.json({ error: "A contact with this email already exists" }, 409);
        }
        if (error.message === "WORKSPACE_OWNER_MISSING") {
          return c.json(
            {
              error:
                "Organization workspace is not ready. Apply database migrations (0018) or retry after the workspace owner is provisioned.",
            },
            503,
          );
        }
      }
      throw error;
    }
  });

  app.post("/api/contacts/bulk/unsubscribe", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const viewOwnerId = canViewAllRecipients(user.role) ? null : ownerId;

    const body = await c.req.json().catch(() => null);
    const parsed = bulkContactActionSchema.safeParse(body);
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    try {
      if (isBulkMatchAll(parsed.data)) {
        const result = await bulkUnsubscribeByFilter(
          db,
          parsed.data.scope === "all" && canViewAllRecipients(user.role) ? null : viewOwnerId,
          parsed.data,
          user.id,
        );
        return c.json(result);
      }
      const result = await bulkUnsubscribeContacts(db, viewOwnerId, parsed.data.contactIds, user.id);
      return c.json(result);
    } catch (error) {
      if (error instanceof BulkMatchAllTooLargeError) {
        return c.json({ error: error.message, matched: error.matched, max: error.max }, 400);
      }
      throw error;
    }
  });

  app.post("/api/contacts/bulk/subscribe", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const viewOwnerId = canViewAllRecipients(user.role) ? null : ownerId;

    const body = await c.req.json().catch(() => null);
    const parsed = bulkContactActionSchema.safeParse(body);
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    try {
      if (isBulkMatchAll(parsed.data)) {
        const result = await bulkSubscribeByFilter(
          db,
          parsed.data.scope === "all" && canViewAllRecipients(user.role) ? null : viewOwnerId,
          parsed.data,
          user.id,
        );
        return c.json(result);
      }
      const result = await bulkSubscribeContacts(db, viewOwnerId, parsed.data.contactIds, user.id);
      return c.json(result);
    } catch (error) {
      if (error instanceof BulkMatchAllTooLargeError) {
        return c.json({ error: error.message, matched: error.matched, max: error.max }, 400);
      }
      throw error;
    }
  });

  app.post("/api/contacts/bulk/delete", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const viewOwnerId = canViewAllRecipients(user.role) ? null : ownerId;

    const body = await c.req.json().catch(() => null);
    const parsed = bulkContactActionSchema.safeParse(body);
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    try {
      if (isBulkMatchAll(parsed.data)) {
        const result = await bulkDeleteByFilter(
          db,
          parsed.data.scope === "all" && canViewAllRecipients(user.role) ? null : viewOwnerId,
          parsed.data,
          user.id,
        );
        return c.json(result);
      }
      const result = await bulkDeleteContacts(db, viewOwnerId, parsed.data.contactIds, user.id);
      return c.json(result);
    } catch (error) {
      if (error instanceof BulkMatchAllTooLargeError) {
        return c.json({ error: error.message, matched: error.matched, max: error.max }, 400);
      }
      throw error;
    }
  });

  app.get("/api/contacts/:id", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const canManage = await canManageContacts(user);

    const params = contactIdParamSchema.safeParse({ id: c.req.param("id") });
    if (!params.success) return c.json({ error: "Contact not found" }, 404);

    const viewOwnerId = canViewAllRecipients(user.role) ? null : ownerId;
    const row = await getContactById(db, viewOwnerId, params.data.id);
    if (!row) return c.json({ error: "Contact not found" }, 404);
    return c.json({ contact: serializeContact(row, { canManage }) });
  });

  app.patch("/api/contacts/:id", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const canManage = await canManageContacts(user);

    const params = contactIdParamSchema.safeParse({ id: c.req.param("id") });
    if (!params.success) return c.json({ error: "Contact not found" }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = updateContactSchema.safeParse(body);
    if (!parsed.success) return c.json(validationError(parsed.error), 400);

    try {
      const row = await updateContact(db, ownerId, params.data.id, parsed.data, user.id);
      if (!row) return c.json({ error: "Contact not found" }, 404);
      return c.json({
        contact: serializeContact(row, { canManage, canAddToList: true }),
      });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === "DUPLICATE_EMAIL") {
          return c.json({ error: "A contact with this email already exists" }, 409);
        }
      }
      throw error;
    }
  });

  app.delete("/api/contacts/:id", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);

    const params = contactIdParamSchema.safeParse({ id: c.req.param("id") });
    if (!params.success) return c.json({ error: "Contact not found" }, 404);

    const deleted = await deleteContact(db, ownerId, params.data.id, user.id);
    if (!deleted) return c.json({ error: "Contact not found" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/contacts/:id/unsubscribe", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const canManage = await canManageContacts(user);

    const params = contactIdParamSchema.safeParse({ id: c.req.param("id") });
    if (!params.success) return c.json({ error: "Contact not found" }, 404);

    const row = await unsubscribeContact(db, ownerId, params.data.id, user.id);
    if (!row) return c.json({ error: "Contact not found" }, 404);
    return c.json({
      contact: serializeContact(row, { canManage, canAddToList: true }),
    });
  });

  app.post("/api/contacts/:id/subscribe", async (c) => {
    const user = await getSessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const ownerId = resolveRecipientOwnerId(user);
    const canManage = await canManageContacts(user);

    const params = contactIdParamSchema.safeParse({ id: c.req.param("id") });
    if (!params.success) return c.json({ error: "Contact not found" }, 404);

    const result = await subscribeContact(db, ownerId, params.data.id, user.id);
    if (!result.contact) return c.json({ error: "Contact not found" }, 404);
    if (result.skipped === "suppressed") {
      return c.json(
        {
          error: "This contact is on the suppression list and cannot be subscribed.",
          skipped: "suppressed",
          contact: serializeContact(result.contact, {
            canManage,
            canAddToList: true,
          }),
        },
        409,
      );
    }
    return c.json({
      contact: serializeContact(result.contact, {
        canManage,
        canAddToList: true,
      }),
      changed: result.changed,
    });
  });
}
