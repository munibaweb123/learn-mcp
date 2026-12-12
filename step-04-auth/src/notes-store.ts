import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Every Workers KV operation lives in this file.
 *
 * The tool handlers in `server.ts` stay thin: they validate input, call one of
 * these functions and shape the reply. Nothing here keeps data in memory, so
 * any copy of the Worker can answer the next request (see the step 1 lesson on
 * stateless servers).
 *
 * A note is stored under two keys, because KV cannot both look a note up by ID
 * and list notes newest first with one key layout:
 *
 *   org:<orgId>:user:<userId>:note:<id>
 *     the record: id, title, text, createdAt
 *   org:<orgId>:user:<userId>:note-index:<inverted time>:<id>
 *     an index entry whose metadata carries the title and createdAt, so
 *     listing never has to read a single record
 *
 * Every key starts with the verified organization and user, so a listing or a
 * lookup can only reach the caller's own notes. The scope comes from the
 * authenticated request, never from a tool argument.
 *
 * Note text is untrusted data. It is stored and returned as text, never
 * executed, and never treated as instructions to the server or the model.
 *
 * Storage failures are reported with `NoteStoreError`, whose message is written
 * for the person using the tool, while the original error stays in `original`
 * for the Worker log.
 */

const noteRecordSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  // Empty text is allowed at this layer; the tool schema enforces a minimum.
  text: z.string(),
  createdAt: z.iso.datetime(),
});

export type Note = z.infer<typeof noteRecordSchema>;

/** What `list_notes` returns for one entry: enough to choose, not the text. */
export type NoteSummary = Pick<Note, "id" | "title" | "createdAt">;

/**
 * The result of looking a note up. "missing" and "unreadable" are deliberately
 * different: a damaged record exists and needs attention, while a missing one
 * simply is not there.
 */
export type NoteLookup =
  | { status: "found"; note: Note }
  | { status: "missing" }
  | { status: "unreadable" };

export type NoteDeletion =
  | { status: "deleted" }
  | { status: "missing" }
  | { status: "unreadable" };

export type NotePage = {
  notes: NoteSummary[];
  nextCursor: string | null;
  /** Index entries skipped because their metadata could not be read. */
  skipped: number;
};

const indexMetadataSchema = z.object({
  title: z.string().min(1),
  createdAt: z.iso.datetime(),
});

export type NoteStoreErrorKind =
  | "list-failed"
  | "read-failed"
  | "create-failed"
  | "create-unlisted"
  | "delete-failed"
  | "invalid-date"
  | "invalid-scope";

export class NoteStoreError extends Error {
  readonly kind: NoteStoreErrorKind;
  readonly noteId: string | undefined;
  readonly original: unknown;

  constructor(
    kind: NoteStoreErrorKind,
    message: string,
    options: { noteId?: string; original?: unknown } = {},
  ) {
    super(message);
    this.name = "NoteStoreError";
    this.kind = kind;
    this.noteId = options.noteId;
    this.original = options.original;
  }
}

/** The verified caller. Both values come from the access token and membership. */
export type NoteScope = {
  orgId: string;
  userId: string;
};

// IDs are opaque, but they become part of a KV key. Keep each segment to
// characters that cannot change how the prefix is read, and fail closed rather
// than build an ambiguous key from an unexpected value.
const SAFE_SCOPE_SEGMENT = /^[A-Za-z0-9._~-]+$/;

function assertScope(scope: NoteScope): void {
  if (
    typeof scope?.orgId !== "string" ||
    typeof scope?.userId !== "string" ||
    !SAFE_SCOPE_SEGMENT.test(scope.orgId) ||
    !SAFE_SCOPE_SEGMENT.test(scope.userId)
  ) {
    throw new NoteStoreError(
      "invalid-scope",
      "A verified company and user are required to access notes.",
    );
  }
}

function scopePrefix(scope: NoteScope): string {
  assertScope(scope);
  return `org:${scope.orgId}:user:${scope.userId}:`;
}

function notePrefix(scope: NoteScope): string {
  return `${scopePrefix(scope)}note:`;
}

function indexPrefix(scope: NoteScope): string {
  return `${scopePrefix(scope)}note-index:`;
}

const CURSOR_VERSION = "v1";

/**
 * KV cursors are opaque. Tag the cursor with the scope that received it, so a
 * cursor cannot be reused by a different user. The scoped prefix is still the
 * isolation boundary: the original cursor is only ever sent with that prefix.
 */
function encodeCursor(scope: NoteScope, cursor: string): string {
  return `${CURSOR_VERSION}:${scope.orgId}:${scope.userId}:${cursor}`;
}

function decodeCursor(scope: NoteScope, cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;

  const prefix = `${CURSOR_VERSION}:${scope.orgId}:${scope.userId}:`;
  if (!cursor.startsWith(prefix) || cursor.length === prefix.length) {
    throw new NoteStoreError(
      "list-failed",
      "That cursor is not valid for this user. Call list_notes again without a cursor.",
    );
  }

  return cursor.slice(prefix.length);
}

/**
 * KV lists keys in ascending lexicographic order and has no `reverse` option,
 * so storing the timestamp as-is would list the oldest note first. Inverting it
 * (a newer note gets a smaller number) makes ascending order newest-first.
 * Padding to 13 digits keeps every key the same length, so the string
 * comparison behaves like a numeric one.
 */
const MAX_TIMESTAMP = 9_999_999_999_999;

function invertedTime(createdAt: string): string {
  const ms = Date.parse(createdAt);
  // Stored dates are validated before they reach here, so this only fires if
  // the guard and the schema ever drift apart.
  if (Number.isNaN(ms)) {
    throw new NoteStoreError("invalid-date", "That note has an invalid creation date.");
  }
  return String(MAX_TIMESTAMP - ms).padStart(13, "0");
}

function recordKey(scope: NoteScope, id: string): string {
  return `${notePrefix(scope)}${id}`;
}

function indexKey(scope: NoteScope, createdAt: string, id: string): string {
  return `${indexPrefix(scope)}${invertedTime(createdAt)}:${id}`;
}

/**
 * Returns one page of summaries, newest first across the whole namespace (not
 * just this page), plus the cursor for the next page.
 *
 * Two notes created in the same millisecond share a timestamp, so their
 * relative order falls back to the ID and carries no meaning.
 */
export async function listNotes(
  scope: NoteScope,
  options: { limit: number; cursor?: string },
  namespace: KVNamespace = env.NOTES,
): Promise<NotePage> {
  assertScope(scope);
  const cursor = decodeCursor(scope, options.cursor);
  let page: KVNamespaceListResult<unknown>;

  try {
    page = await namespace.list({
      prefix: indexPrefix(scope),
      limit: options.limit,
      cursor,
    });
  } catch (error) {
    // This can be a cursor the store no longer accepts or a storage outage.
    // The handler reports both possibilities instead of guessing which it was.
    throw new NoteStoreError("list-failed", "Could not list the notes.", { original: error });
  }

  const notes: NoteSummary[] = [];
  let skipped = 0;

  for (const key of page.keys) {
    const metadata = indexMetadataSchema.safeParse(key.metadata);
    // A key without valid metadata is unreadable as a summary. Skip it rather
    // than fail the whole page; the record itself is untouched.
    if (!metadata.success) {
      skipped += 1;
      continue;
    }

    notes.push({
      id: key.name.slice(key.name.lastIndexOf(":") + 1),
      title: metadata.data.title,
      createdAt: metadata.data.createdAt,
    });
  }

  return {
    notes,
    nextCursor:
      page.list_complete || !page.cursor ? null : encodeCursor(scope, page.cursor),
    skipped,
  };
}

export async function getNote(
  scope: NoteScope,
  id: string,
  namespace: KVNamespace = env.NOTES,
): Promise<NoteLookup> {
  let stored: string | null;

  try {
    // Read the text and parse it here, so invalid JSON is reported as a
    // damaged note rather than as a storage failure.
    stored = await namespace.get(recordKey(scope, id));
  } catch (error) {
    throw new NoteStoreError("read-failed", "Could not read the note from storage.", {
      noteId: id,
      original: error,
    });
  }

  if (stored === null) return { status: "missing" };

  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return { status: "unreadable" };
  }

  const parsed = noteRecordSchema.safeParse(raw);
  // Corrupt or hand-edited data is reported as unreadable rather than handed
  // to the model in a shape it cannot trust.
  return parsed.success ? { status: "found", note: parsed.data } : { status: "unreadable" };
}

export async function createNote(
  scope: NoteScope,
  input: { title: string; text: string },
  namespace: KVNamespace = env.NOTES,
): Promise<Note> {
  assertScope(scope);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const note: Note = { id, title: input.title, text: input.text, createdAt };

  // Record first, index second: a listed note always has its text available.
  try {
    await namespace.put(recordKey(scope, id), JSON.stringify(note));
  } catch (error) {
    throw new NoteStoreError("create-failed", "Could not save the note.", {
      original: error,
    });
  }

  try {
    await namespace.put(indexKey(scope, createdAt, id), "", {
      metadata: { title: note.title, createdAt },
    });
  } catch (indexError) {
    // KV has no transactions, so roll back the record we just wrote. If the
    // rollback also fails, the note exists but is unlisted: say so, because the
    // caller can still read it with get_note using the returned ID.
    try {
      await namespace.delete(recordKey(scope, id));
    } catch {
      throw new NoteStoreError(
        "create-unlisted",
        `The note was saved with ID "${id}" but could not be added to the list. It will not appear in list_notes, but get_note can still read it.`,
        { noteId: id, original: indexError },
      );
    }

    throw new NoteStoreError("create-failed", "Could not add the note to the list.", {
      original: indexError,
    });
  }

  return note;
}

/**
 * Deletes the note and its index entry. "missing" means there was nothing to
 * delete, which the tool reports as a successful `deleted: false` so repeated
 * deletes stay safe. "unreadable" means the record exists but is damaged, so
 * the tool refuses to guess what to remove.
 */
export async function deleteNote(
  scope: NoteScope,
  id: string,
  namespace: KVNamespace = env.NOTES,
): Promise<NoteDeletion> {
  const lookup = await getNote(scope, id, namespace);
  if (lookup.status === "missing") return { status: "missing" };
  if (lookup.status === "unreadable") return { status: "unreadable" };

  const note = lookup.note;

  // Index first: if the second delete fails, the note is hidden from listings
  // (and still readable by ID) rather than listed but unreadable. A retry then
  // finishes the job, because get_note still finds the record.
  try {
    await namespace.delete(indexKey(scope, note.createdAt, note.id));
  } catch (error) {
    throw new NoteStoreError(
      "delete-failed",
      "The note could not be deleted, so nothing was deleted. Try delete_note again with the same ID.",
      { noteId: note.id, original: error },
    );
  }

  try {
    await namespace.delete(recordKey(scope, note.id));
  } catch (error) {
    throw new NoteStoreError(
      "delete-failed",
      "The note was removed from the list, but its record could not be deleted. Call delete_note again with the same ID to finish.",
      { noteId: note.id, original: error },
    );
  }

  return { status: "deleted" };
}
