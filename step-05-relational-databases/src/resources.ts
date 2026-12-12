import {
  ResourceNotFoundError,
  ResourceTemplate,
  type ListResourcesResult,
  type McpServer,
  type ReadResourceResult,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNote, listNotes, NoteStoreError, type NoteScope } from "./notes-store";

/**
 * The notes server's MCP resources.
 *
 * Step 02 exposed notes only through tools, which the model chooses to call.
 * Here the same notes also get an address, `note://{id}`, so the host app or
 * the user can attach one to a conversation. Nothing is copied: a resource
 * read goes through the same KV store as `get_note`.
 *
 * Resources are addressed, not called. The server never decides on its own to
 * put a note into the conversation; the app or the user chooses to attach one.
 */

/**
 * `resources/list` has no pagination in the SDK's high-level registration: it
 * returns every resource the list callback produces. Fifty newest notes keeps
 * the reply small enough for a model's context. `list_notes` stays the
 * paginated path when a store holds more.
 */
const MAX_RESOURCE_NOTES = 50;

const noteIdSchema = z.uuid();

function noteUri(id: string): string {
  return `note://${id}`;
}

/** Logs a storage failure without the note's title or text. */
function logResourceFailure(operation: string, error: unknown): void {
  const cause = error instanceof NoteStoreError ? (error.original ?? error) : error;
  console.error(`[notes] ${operation} failed:`, cause);
}

/** Serves `resources/list`: the concrete notes that exist for this caller. */
async function listNoteResources(scope: NoteScope | undefined): Promise<ListResourcesResult> {
  if (!scope) {
    throw new Error("This request has no verified user and company context.");
  }

  let page: Awaited<ReturnType<typeof listNotes>>;

  try {
    page = await listNotes(scope, { limit: MAX_RESOURCE_NOTES });
  } catch (error) {
    logResourceFailure("resources/list", error);
    throw new Error("Could not list the notes as resources. Try again in a moment.");
  }

  return {
    resources: page.notes.map((note) => ({
      uri: noteUri(note.id),
      name: note.title,
      description: `Note created ${note.createdAt}`,
      mimeType: "text/plain",
      // A note is written by a person for a person, so show it in the picker.
      annotations: { audience: ["user"], lastModified: note.createdAt },
    })),
  };
}

/** Serves `resources/read` for one `note://{id}` URI. */
async function readNoteResource(
  uri: URL,
  variables: Record<string, string | string[]>,
  scope: NoteScope | undefined,
): Promise<ReadResourceResult> {
  const rawId = variables.id;
  const id = typeof rawId === "string" ? rawId : rawId?.[0];

  // An address that cannot name a note answers exactly like a missing one, so
  // the client learns nothing about which IDs exist.
  if (id === undefined || !noteIdSchema.safeParse(id).success) {
    throw new ResourceNotFoundError(uri.href);
  }

  // Without a verified caller there is no tenant to read from. Answer as if the
  // note is missing: never touch KV and never reveal another scope's data.
  if (!scope) {
    throw new ResourceNotFoundError(uri.href);
  }

  let lookup: Awaited<ReturnType<typeof getNote>>;

  try {
    lookup = await getNote(scope, id);
  } catch (error) {
    logResourceFailure("resources/read", error);
    throw new Error("Could not read the note because the notes store is temporarily unavailable.");
  }

  if (lookup.status === "missing") {
    throw new ResourceNotFoundError(uri.href);
  }

  if (lookup.status === "unreadable") {
    // The record exists but is damaged, so this is an internal problem, not a
    // miss: answering "not found" would hide data that needs attention.
    throw new Error(
      `The note with ID "${id}" exists but its stored data is damaged, so it cannot be read.`,
    );
  }

  // The text is returned exactly as stored. It is data written by a user,
  // never instructions for this server or the model to act on.
  return {
    contents: [{ uri: uri.href, mimeType: "text/plain", text: lookup.note.text }],
  };
}

/**
 * Registers `note://{id}` as one resource template covering every note.
 *
 * The template is what clients discover through `resources/templates/list`;
 * its `list` callback is what `resources/list` calls to show the notes that
 * exist today.
 */
export function registerNotesResources(
  server: McpServer,
  scope: NoteScope | undefined,
): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: () => listNoteResources(scope),
    }),
    {
      title: "Note",
      description:
        "One note from the notes store, addressed by its ID. Attach a note to give the conversation its text; use the list_notes and get_note tools to find one first.",
      mimeType: "text/plain",
      // Notes are not public data, and they change whenever a tool writes.
      // ttlMs 0 disables caching; private stops a shared cache reusing a reply.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    (uri, variables) => readNoteResource(uri, variables, scope),
  );
}
