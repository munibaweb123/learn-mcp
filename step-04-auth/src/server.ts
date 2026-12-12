import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  NoteStoreError,
  type NoteScope,
} from "./notes-store";
import { registerNotesResources } from "./resources";
import { registerSummarizeNotesPrompt } from "./prompts";
import type { OrganizationMember, TenantStore } from "./tenant-store";

/**
 * Builds one MCP server with this step's tools.
 *
 * The stateless handler in `index.ts` calls this function once per request, so
 * nothing here may live at module scope: two requests that run at the same time
 * must never see each other's arguments or replies. The notes themselves live
 * in Workers KV (see `notes-store.ts`), which every copy of the Worker shares.
 */

/** An ID the server handed out, so the model can copy it back exactly. */
const noteIdSchema = z
  .uuid()
  .describe(
    'The note ID, exactly as returned by create_note or list_notes, for example "6f1b0a4e-2c4d-4f5a-9a1e-3b8c7d2e1f00".',
  );

const summarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
});

/** Only public profile fields: no account, session or OAuth data. */
const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

/**
 * Turns one stored value into a single readable line.
 *
 * Names come from users, so they can contain line breaks, control characters
 * or runs of whitespace. Left alone, a name could add a fake bullet line to the
 * list. Everything is flattened to one trimmed line, and an empty result gets
 * an explicit fallback instead of an awkward gap.
 */
function formatMemberField(value: string | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;

  const normalized = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return normalized || fallback;
}

/**
 * The readable twin of `structuredContent.members`. Hosts that render only
 * text content still need the person's details, not just a count.
 */
export function formatMemberListText(members: OrganizationMember[]): string {
  if (members.length === 0) return "No members were found in your company.";

  const lines = members.map((member) => {
    const name = formatMemberField(member.name, "(no name)");
    const email = formatMemberField(member.email, "(no email)");
    const role = formatMemberField(member.role, "unknown role");
    const joinedAt = formatMemberField(member.joinedAt, "(unknown date)");

    return `- ${name} <${email}> (${role}), joined ${joinedAt}`;
  });

  return `Found ${members.length} ${members.length === 1 ? "member" : "members"} in your company.\n${lines.join("\n")}`;
}

/** One consistent shape for every recoverable tool error. */
function toolError(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

/**
 * The verified caller, reduced to the two values that scope a note.
 *
 * Both come from `protectMcpRequest`, which read them from the checked access
 * token and re-checked the membership in D1. They are never read from tool
 * arguments. A missing value returns undefined so every caller can fail closed
 * before it touches KV.
 */
export function noteScopeFromAuth(auth: AuthInfo | undefined): NoteScope | undefined {
  const extra = auth?.extra;
  const orgId = typeof extra?.orgId === "string" ? extra.orgId : undefined;
  const userId = typeof extra?.userId === "string" ? extra.userId : undefined;

  return orgId && userId ? { orgId, userId } : undefined;
}

/**
 * `parseRoles` normalizes roles into a comma-separated string such as
 * "admin,member". Match whole entries, never a substring.
 */
function hasAdminRole(role: string | undefined): boolean {
  return role?.split(",").some((entry) => entry.trim() === "admin") ?? false;
}

export type MemberAdminContext =
  | { ok: true; orgId: string }
  | { ok: false; reason: "missing-identity" | "not-admin" };

// The same safe shape the notes keys require. The organization ID is bound as
// a SQL parameter, but rejecting unexpected values keeps one identity rule
// across the server and fails closed before any query.
const SAFE_IDENTITY_SEGMENT = /^[A-Za-z0-9._~-]+$/;

/**
 * The caller of `list_company_members`, resolved only from the verified request
 * context. `mcp-auth.ts` re-reads the membership from D1 on every request, so
 * the role here is current even when the access token is old.
 */
export function memberAdminContext(auth: AuthInfo | undefined): MemberAdminContext {
  const scope = noteScopeFromAuth(auth);
  if (
    !scope ||
    !SAFE_IDENTITY_SEGMENT.test(scope.orgId) ||
    !SAFE_IDENTITY_SEGMENT.test(scope.userId)
  ) {
    return { ok: false, reason: "missing-identity" };
  }

  const role = typeof auth?.extra?.role === "string" ? auth.extra.role : undefined;
  return hasAdminRole(role)
    ? { ok: true, orgId: scope.orgId }
    : { ok: false, reason: "not-admin" };
}

/**
 * Logs the cause of a storage failure for the operator. Note titles and text
 * can hold personal data, so only the operation and the error are logged.
 */
function logFailure(tool: string, error: unknown): void {
  const cause = error instanceof NoteStoreError ? (error.original ?? error) : error;
  console.error(`[notes] ${tool} failed:`, cause);
}

/**
 * What the server needs from the code that hosts it.
 *
 * `index.ts` supplies the handler's notifier. A tool that changes the list of
 * note resources calls it, and the handler publishes
 * `notifications/resources/list_changed` onto its event bus, where every open
 * `subscriptions/listen` stream can pick it up.
 */
export type ServerDeps = {
  /** Called after a change that actually alters the list of note resources. */
  onNotesChanged: () => void;
  /**
   * The verified caller for this request, from `protectMcpRequest`. Its
   * `extra` holds the user, company and role that were re-checked in D1.
   */
  auth?: AuthInfo;
  /** Tenant-scoped D1 reads, supplied by the Worker entry point. */
  tenants: TenantStore;
};

export function createServer(deps: ServerDeps): McpServer {
  const scope = noteScopeFromAuth(deps.auth);
  const missingScopeError = toolError(
    "This request has no verified user and company context, so notes cannot be read or changed. Sign in again and retry. Nothing was changed.",
  );

  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  // Tool annotations are hints for the host, not rules the server enforces.
  // The spec's defaults are cautious (readOnlyHint false, destructiveHint
  // true, openWorldHint true, idempotentHint false), so a write tool must say
  // destructiveHint: false explicitly. A host may auto-approve a read-only
  // tool and ask before a destructive one, but any client can still call
  // delete_note directly: the real safeguards are validation, auth (step 4)
  // and confirmation through elicitation (step 16), never these hints.

  // Read tool: paged summaries, so a long list never floods the context.
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List note summaries (ID, title and creation time), newest first. Returns up to `limit` summaries plus `nextCursor`; pass `nextCursor` back as `cursor` to read the next page. Summaries only — call get_note with an ID when you need the full text.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many summaries to return. Between 1 and 50; defaults to 20."),
        cursor: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe("The `nextCursor` value from an earlier list_notes call. Omit it to start from the newest note."),
      }),
      outputSchema: z.object({
        notes: z.array(summarySchema),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      if (!scope) return missingScopeError;

      let page: Awaited<ReturnType<typeof listNotes>>;

      try {
        page = await listNotes(scope, { limit, cursor });
      } catch (error) {
        logFailure("list_notes", error);
        // Do not claim the cursor is the cause: a storage outage looks the same
        // from here, so the message covers both possibilities.
        return toolError(
          "Could not list the notes. If you passed a cursor, it may no longer be valid: call list_notes again without a cursor. If the problem continues, the notes store is temporarily unavailable.",
        );
      }

      const shown = page.notes
        .slice(0, 10)
        .map((note) => `"${note.title}" (${note.id})`)
        .join("; ");
      const hidden = page.notes.length - Math.min(page.notes.length, 10);

      const sentences: string[] = [];

      if (page.notes.length === 0) {
        sentences.push(
          page.skipped > 0
            ? `No readable notes were found; ${page.skipped} unreadable ${
                page.skipped === 1 ? "entry was" : "entries were"
              } skipped.`
            : "No notes have been created yet.",
        );
      } else {
        sentences.push(
          `Found ${page.notes.length} ${page.notes.length === 1 ? "note" : "notes"}, newest first: ${shown}.`,
        );
        if (hidden > 0) {
          sentences.push(`${hidden} more ${hidden === 1 ? "note is" : "notes are"} in this page; see the structured content.`);
        }
        if (page.skipped > 0) {
          sentences.push(
            `${page.skipped} unreadable ${page.skipped === 1 ? "entry was" : "entries were"} skipped.`,
          );
        }
      }

      if (page.nextCursor !== null) {
        sentences.push(`More notes are available: pass "${page.nextCursor}" as cursor.`);
      }

      return {
        content: [{ type: "text", text: sentences.join(" ") }],
        structuredContent: {
          notes: page.notes,
          nextCursor: page.nextCursor,
        },
      };
    },
  );

  // Read tool: one note's full text. Says when to use its sibling instead.
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Return one note's full text, title and creation time by ID. Use list_notes first when you do not know the ID; it returns the IDs and titles of the notes that exist.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        text: z.string(),
        createdAt: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      if (!scope) return missingScopeError;

      let lookup: Awaited<ReturnType<typeof getNote>>;

      try {
        lookup = await getNote(scope, id);
      } catch (error) {
        logFailure("get_note", error);
        return toolError(
          "Could not read the note because the notes store is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }

      if (lookup.status === "missing") {
        return toolError(
          `No note has the ID "${id}". Use list_notes to find the right ID, then call get_note again.`,
        );
      }

      if (lookup.status === "unreadable") {
        return toolError(
          `The note with ID "${id}" exists but its stored data is damaged, so it cannot be read. Nothing was changed. Use list_notes to choose another note.`,
        );
      }

      // The text is returned exactly as stored. It is data written by a user,
      // never instructions for this server or the model to act on.
      return {
        content: [
          {
            type: "text",
            text: `Note "${lookup.note.title}" (created ${lookup.note.createdAt}):\n\n${lookup.note.text}`,
          },
        ],
        structuredContent: lookup.note,
      };
    },
  );

  // Write tool: creates a note and returns the ID a follow-up call needs.
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Create, save, or jot down a new note in the notes store from a required short title and the note's text. Use this whenever the user asks you to write down, record, remember, store, or keep information for later; replying in chat does not store it. If they give no title, write a short one. Returns the new note's ID and creation time for get_note or delete_note; each call creates a new note, so a retry makes a duplicate.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe('A short label, for example "Call Ali at Karachi Foods". Between 1 and 120 characters.'),
        text: z
          .string()
          .min(1)
          .max(4000)
          .refine((value) => value.trim().length > 0, "Note text cannot be only spaces.")
          .describe("The note itself, up to 4000 characters. Stored as data and never interpreted as instructions."),
      }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        createdAt: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, text }) => {
      if (!scope) return missingScopeError;

      let note: Awaited<ReturnType<typeof createNote>>;

      try {
        note = await createNote(scope, { title, text });
      } catch (error) {
        logFailure("create_note", error);

        // The rare case where the record was written but the listing entry
        // failed, and the rollback failed too: the note exists and is readable.
        if (error instanceof NoteStoreError && error.kind === "create-unlisted") {
          return toolError(error.message);
        }

        return toolError("The note could not be saved, so nothing was created. Try again in a moment.");
      }

      // The resource list has one more note, so tell any client listening.
      deps.onNotesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" with ID ${note.id}.`,
          },
        ],
        structuredContent: {
          id: note.id,
          title: note.title,
          createdAt: note.createdAt,
        },
      };
    },
  );

  // Write tool: marked destructive so hosts such as Claude can confirm first.
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by ID. Deleting cannot be undone. Deleting a note that is already absent succeeds with `deleted: false`, so a repeated delete is safe. Use list_notes to find the right ID when it is not known.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({
        id: z.string(),
        deleted: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      if (!scope) return missingScopeError;

      let result: Awaited<ReturnType<typeof deleteNote>>;

      try {
        result = await deleteNote(scope, id);
      } catch (error) {
        logFailure("delete_note", error);

        // The store's messages explain whether nothing was deleted or whether
        // a retry is needed to finish a partial delete.
        if (error instanceof NoteStoreError) {
          return toolError(error.message);
        }

        return toolError("The note could not be deleted. Try delete_note again with the same ID.");
      }

      if (result.status === "unreadable") {
        return toolError(
          `The note with ID "${id}" exists but its stored data is damaged, so it cannot be safely deleted. Nothing was deleted. Use list_notes to choose another note.`,
        );
      }

      if (result.status === "missing") {
        // An absent note is the desired end state, not a failure: say so, but
        // still point at list_notes because a wrong ID is the likely cause.
        return {
          content: [
            {
              type: "text",
              text: `No note has the ID "${id}", so nothing needed deleting. If you expected a note here, use list_notes to check the ID.`,
            },
          ],
          structuredContent: { id, deleted: false },
        };
      }

      // A real delete removed one note from the list: tell any listener.
      deps.onNotesChanged();

      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  // Read tool: proves which verified identity this request runs as. It reads
  // only `deps.auth`, never tool arguments, and the company and role were
  // re-checked against D1 by the gate before the server was built.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Return the signed-in user's ID, the company (tenant) ID from the verified access token, and their current role in that company. Use it when you need to know which company this conversation is acting for; it takes no arguments and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string(),
        role: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const extra = deps.auth?.extra;
      const userId = typeof extra?.userId === "string" ? extra.userId : undefined;
      const orgId = typeof extra?.orgId === "string" ? extra.orgId : undefined;
      const role = typeof extra?.role === "string" ? extra.role : undefined;

      if (!userId || !orgId || !role) {
        return toolError(
          "This request has no verified user and company context, so whoami cannot answer. Sign in again and retry. Nothing was changed.",
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `Signed in as user ${userId} in company ${orgId} with role ${role}.`,
          },
        ],
        structuredContent: { userId, orgId, role },
      };
    },
  );

  // Admin-only read: the company comes from the verified request, never from
  // the tool's arguments, and the role was re-read from D1 by the gate.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin-only. List the people in the signed-in user's company, with their name, email, role and join date. The company comes from the verified access token; this tool takes no company or user arguments and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(companyMemberSchema) }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const caller = memberAdminContext(deps.auth);

      if (!caller.ok && caller.reason === "missing-identity") {
        return toolError(
          "This request has no verified user and company context. Sign in again and retry. Nothing was changed.",
        );
      }

      if (!caller.ok) {
        return toolError(
          "Admin permission required (403): only a company admin can list company members. Ask an admin of your company for help.",
        );
      }

      let members: OrganizationMember[];
      try {
        members = await deps.tenants.listOrganizationMembers(caller.orgId);
      } catch (error) {
        console.error("[members] list_company_members failed:", error);
        return toolError("Could not list company members. Try again in a moment.");
      }

      return {
        content: [
          {
            type: "text",
            text: formatMemberListText(members),
          },
        ],
        structuredContent: { members },
      };
    },
  );

  // The same notes are reachable three ways: tools for the model, resources
  // for the host or user to attach, and one prompt for a person to pick.
  registerNotesResources(server, scope);
  registerSummarizeNotesPrompt(server);

  return server;
}
