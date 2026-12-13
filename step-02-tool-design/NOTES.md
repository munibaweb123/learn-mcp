https://learn-mcp-step-02.shonni-munni.workers.dev/mcp

# Step 02 — Designing Good Tools: Notes

This file records what I built in Step 02, how it works, how it was tested, and what is still missing.

## 1. Project Overview

Step 02 turns the minimal Step 01 server into a small **notes MCP server** for Stockroom, the fictional client. Stockroom's first feature is account notes for sales reps: a rep writes "called Ali at Karachi Foods, wants a price list on Friday" and can read it back later.

The step is really about **tool design**. A model can only call a tool it can find and understand, so the tool's name, description, input schema and result shape all act as instructions. The notes server is a realistic excuse to practise those choices: clear names, tight validation, structured output, useful errors and honest annotations.

The server also solves a runtime problem. Cloudflare may run many copies of a Worker, so notes kept in a variable would disappear or differ between requests. The notes are stored in **Workers KV**, which every copy can read. KV is eventually consistent, so a write can take up to a minute to reach other regions; that is acceptable for notes.

## 2. Implemented MCP Tools

All four tools return a short human-readable text summary **and** `structuredContent` that matches their output schema.

| Tool | Purpose | Input | Output |
| --- | --- | --- | --- |
| `list_notes` | Show note summaries, newest first | `limit` (1–50, default 20), optional `cursor` (1–512 characters) | `notes` array of `{ id, title, createdAt }`, plus `nextCursor` |
| `get_note` | Read one note's full text | `id` (UUID) | `{ id, title, text, createdAt }` |
| `create_note` | Create and store a new note | `title` (1–120 characters, trimmed), `text` (1–4000 characters) | `{ id, title, createdAt }` |
| `delete_note` | Permanently delete one note | `id` (UUID) | `{ id, deleted }` |

### `list_notes`

Returns note **summaries**, not full text, so a long list does not flood the model's context. The list is newest first across the whole namespace. The text summary shows at most 10 titles and IDs; the structured content holds every summary in the page. When more notes exist, `nextCursor` is a string and the model passes it back as `cursor`.

Unreadable index entries are skipped rather than failing the page, and the text says how many were skipped. The tool is read-only, non-destructive and idempotent.

### `get_note`

Returns one note's title, text and creation time for a UUID that the server handed out. The full text is returned exactly as stored and treated as **data**, never as instructions.

There are three different failure cases:

- **Missing:** no record exists, so the error says so and points to `list_notes` to find the right ID.
- **Damaged:** a record exists but its stored data is invalid, so the error says "damaged" rather than "not found".
- **Storage outage:** the error says the notes store is temporarily unavailable and nothing was changed.

The tool is read-only, non-destructive and idempotent.

### `create_note`

Creates a new note with a generated UUID and an ISO timestamp. `title` is trimmed and must be 1–120 characters; `text` must be 1–4000 characters and cannot be only spaces. The description now covers natural requests such as "save", "jot down", "write down", "record", "remember" and "keep information for later", and says that replying in chat does not store anything.

The tool is non-destructive but **not idempotent**: every call creates a new note, so a retried call makes a duplicate.

### `delete_note`

Deletes one note and its index entry by UUID. Three outcomes matter:

- **Deleted:** returns `{ id, deleted: true }`.
- **Already absent:** returns `{ id, deleted: false }` as a **success**, so a repeated delete is safe.
- **Damaged record:** refuses with an error, because the index key cannot be rebuilt safely without the stored `createdAt`.

If only part of the delete succeeds, the error explains whether nothing was deleted or whether a retry with the same ID will finish the job. The tool is destructive and idempotent. `destructiveHint` only lets a host ask before calling it; it does not stop a client from calling the tool directly.

## 3. Tool Design Decisions

**Names are search keys.** Each name is a verb plus the object the user talks about: `list_notes`, `get_note`, `create_note`, `delete_note`. Some clients, claude.ai among them, load a connector's tools on demand and search names and early description text for the user's words. "Note" appears in every name, so a user asking about notes has a direct match.

**Descriptions are prompts.** They say what the tool does, what it returns, and when to use a sibling instead. `get_note` tells the model to use `list_notes` when the ID is unknown; `create_note` lists the user phrases that should trigger it; `delete_note` says that deleting is permanent and that a repeated delete is safe.

**Schemas are guardrails.** Every input is a Zod schema wrapped in `z.object(...)`: required fields, string limits, `z.uuid()` for IDs, integer limits for `limit`, and a `.refine()` that rejects whitespace-only note text. Invalid calls fail early with a clear tool error instead of reaching storage.

**Errors are recoverable.** A tool failure is returned as a tool result with `isError: true` and text the model can act on, not as an unhandled exception. Missing, damaged and storage-outage cases are kept distinct. Raw storage errors are logged with `console.error` for the operator, while the model sees a stable message that does not leak internal details or note contents.

**Output is both readable and machine-readable.** Each success returns text for the user and `structuredContent` for code, both checked against an output schema.

**Annotations are hints, not enforcement.** Read tools set `readOnlyHint: true`. `create_note` sets `destructiveHint: false` explicitly, because the spec default is cautious. `delete_note` sets `destructiveHint: true` and `idempotentHint: true`. Real safeguards arrive later: authentication in Step 04 and confirmation through elicitation in Step 16.

**The bad `save` tool is deliberately not registered.** `src/bad-tool.ts` defines a separate `McpServer` factory with a tool called `save`: a vague name, no description, one optional unbounded `content` string, and a fixed "Saved." reply. It exists only as a teaching counter-example for `bad-tool-comparison.md`. `src/index.ts` imports only `./server`, and a test proves both directions: the bad factory advertises `save`, while the production endpoint advertises exactly the four good tools. Registering `save` would add a second, ambiguous way to save a note and make tool selection worse.

## 4. Cloudflare KV Storage

The binding is **`NOTES`**, declared in `wrangler.jsonc`:

- Namespace name: `learn-mcp-step-02-notes`
- Namespace ID: `cb58e3dae5aa42e6ae7fc6e0504707d0`

KV cannot both look a note up by ID and list notes newest first with one key layout, so each note uses **two keys**:

```text
note:<uuid>
note-index:<13-digit inverted timestamp>:<uuid>
```

- `note:<uuid>` holds the record as JSON: `{ id, title, text, createdAt }`.
- `note-index:<13-digit inverted timestamp>:<uuid>` holds an empty value with metadata `{ title, createdAt }`. Listing reads this metadata, so it never has to read a full record.

KV lists keys in ascending lexicographic order and has no reverse option. The timestamp is therefore inverted with `9_999_999_999_999 - Date.parse(createdAt)` and padded to 13 digits, so a newer note gets a smaller key and ascending order becomes newest-first.

**Create:** write the record first, then the index entry. If the index write fails, the record is deleted again. If that rollback also fails, the note exists and is readable by ID but will not appear in `list_notes`; the error says so.

**List:** call `KV.list` with the `note-index:` prefix, the requested limit and the cursor. Each key's metadata becomes a summary. A key with invalid metadata is skipped and counted. `list_complete` decides whether `nextCursor` is `null`.

**Get:** read `note:<id>`, parse the JSON and validate it with Zod. Missing means no key; invalid JSON or a wrong shape means a damaged record.

**Delete:** look the note up first to get its `createdAt`, delete the index entry, then delete the record. Index first means a failed second delete leaves the note readable by ID but hidden from listings, and a retry can finish it.

Because the index key contains the timestamp, a ghost index entry whose record is gone, or a damaged record with an unreadable date, cannot be deleted by ID alone. Those need manual cleanup; the tools report the situation honestly instead of guessing. Create rollback is also best effort: if an index write actually landed before throwing, a rare ghost entry can remain.

## 5. Testing

Run from `step-02-tool-design/`:

```bash
npm run typecheck
npm test
```

- `npm run typecheck` runs `wrangler types && tsc`. **Verified: passes with no type errors.**
- `npm test` runs `vitest run`. **Verified: 18/18 tests pass.** The suite runs against the real Worker and a local Miniflare KV through `exports.default.fetch`, not a mocked HTTP layer.

The 18 tests cover:

1. Tool discovery: exactly the four tools, with the right annotations.
2. Isolation: the bad factory advertises `save`, the production server does not.
3. Text plus `structuredContent` on every tool, and required titles/annotations.
4. Create → get → list → delete round trip.
5. Repeated delete returns `deleted: false` without an error.
6. Missing `get_note` returns a recoverable error naming the ID.
7. Twelve invalid-input cases: missing/bad IDs, bad limits, over-long cursor, empty/whitespace/over-limit title and text.
8. A list storage failure that does not blame the cursor.
9. A damaged record (valid JSON, wrong shape) versus a missing one.
10. Invalid JSON treated as damage, not a storage outage.
11. Unreadable index metadata skipped and reported.
12. A ghost index entry listed, read as missing, and deleted as `deleted: false`.
13. Create rollback when the index write fails.
14. An unlisted note when create rollback also fails.
15. Both kinds of partial delete failure.
16. Storage read/list errors wrapped as `NoteStoreError`.
17. Twenty concurrent creates without mixing callers.
18. Newest-first paging, cursor handoff, no duplicate across pages, and no doubled full stop.

## 6. Deployment

- **Command:** `npm run deploy` (`wrangler deploy`) from `step-02-tool-design/`
- **Worker name:** `learn-mcp-step-02`
- **Worker URL:** `https://learn-mcp-step-02.shonni-munni.workers.dev`
- **MCP endpoint:** `https://learn-mcp-step-02.shonni-munni.workers.dev/mcp`
- **Current version ID:** `e0eb14f0-0051-49ec-a44f-139d76efb482`
- **Binding:** `env.NOTES` → KV namespace `cb58e3dae5aa42e6ae7fc6e0504707d0`

Live verification after the final deploy:

- `POST /mcp` with `tools/list` returned **HTTP 200** and no JSON-RPC error.
- It exposed **exactly four tools**: `create_note`, `delete_note`, `get_note`, `list_notes`.
- `save` was **not** present.
- The live `create_note` description matched the updated wording exactly.

## 7. Prompt 7 — Deploy and Test Tool Selection

The five prompts were worded as a user would say them, without naming any tool.

| # | Exact prompt | Tool flow observed in Claude | Result |
| --- | --- | --- | --- |
| 1 | "Add a note that Ali at Karachi Foods wants the new price list by Friday." | `create_note` | PASS |
| 2 | "What notes have I saved so far?" | `list_notes` | PASS |
| 3 | "Read me the full text of the note about the Lahore shipment." | `list_notes`, then `get_note` | PASS |
| 4 | "Delete the note about Thursday's delivery." | `list_notes`, then `delete_note` | PASS |
| 5 | "Jot down that the stock count is due Monday." | No tool call on the first attempt; `create_note` after the description update | PASS after retest |

**The first attempt at prompt 5 failed.** Claude replied "Noted: the stock count is due Monday" but did not call `create_note`, so nothing was stored. The prompt said "jot down" and never said "note", and the old description did not contain those words.

**Fix:** the `create_note` description was rewritten to lead with the user's vocabulary and to say that a chat reply does not store anything:

```text
Create, save, or jot down a new note in the notes store from a required short title and the note's text. Use this whenever the user asks you to write down, record, remember, store, or keep information for later; replying in chat does not store it. If they give no title, write a short one. Returns the new note's ID and creation time for get_note or delete_note; each call creates a new note, so a retry makes a duplicate.
```

The Worker was redeployed and the same prompt was retested in Claude. `create_note` was called and created note ID **`44a847b0-cd72-4705-98aa-84ee8323400b`**. Final Claude result: **5/5 PASS**.

**ChatGPT: NOT TESTED.** The user's ChatGPT Free plan did not allow the required custom MCP connection, so no ChatGPT result exists and none is claimed.

## 8. Known Limitations

- **No authentication yet.** Authentication and companies arrive in Step 04. The deployed `/mcp` endpoint is public: anyone who can reach the URL can list, read, create and delete notes. Use disposable test notes, and do not store personal or confidential information.
- **KV is eventually consistent.** A note created in one region can take up to a minute to appear in another, so a read immediately after a write may not see it.
- **Ghost index entries and damaged records need manual cleanup.** `delete_note` cannot derive the index key without a readable `createdAt`, so it refuses rather than guessing.
- **Create rollback is best effort.** A failure after the index write actually landed can leave a rare ghost entry.
- **No user or company scoping.** Notes are shared in one namespace until Step 04 adds authentication and Step 07 adds tenant isolation.
- **No rate limits or usage quotas.** These come later in the bootcamp.
- **Delete confirmation is only an annotation.** A host may ask before deleting, but the server does not enforce a confirmation until Step 16.
- **ChatGPT is untested**, for the plan reason above.
- **No screenshots have been saved yet.** `claude.png` and `chatgpt.png` do not exist in this folder.

## 9. Completion Status

**Implemented:** the four notes tools, KV-backed storage, tight input schemas, structured output, annotations, recoverable error handling, the deliberately bad `save` tool with its comparison document, and the 18-test suite.

**Verified:** typecheck passes and all 18 tests pass. The deployed Worker at `https://learn-mcp-step-02.shonni-munni.workers.dev/mcp` exposes exactly the four production tools, serves the updated `create_note` description, and does not expose `save`.

**Tested in Claude:** 5/5 tool-selection prompts pass. In ChatGPT: **NOT TESTED**, because the Free plan did not allow the custom MCP connection.

**Claude and ChatGPT screenshots**
- creating note from claude using mcp tool:
![claude proof for creating note](claude.png)

- creating note from chatgpt using mcp tool:
![chatgpt proof for creating note](chatgpt.png)

- listing note from chatgpt using mcp tool:
![chatgpt proof for listting note](chatgpt1.png)

- deleting note from chatgpt using mcp tool:
![chatgpt proof for deleting note](chatgpt2.png)

- getting note from chatgpt using mcp tool:
![chatgpt proof for getting note](chatgpt3.png)

Step 01 remains unchanged.
