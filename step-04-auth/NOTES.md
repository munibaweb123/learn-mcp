# Step 04 notes

**Live `/mcp` URL:** <https://learn-mcp-step-04.shonni-munni.workers.dev/mcp>

**Fork:** `munibaweb123/learn-mcp`
**Step:** 04 — Adding Authorization with Better Auth and D1
**Latest commit:** `ba9b665 fix(step-04): isolate notes and resources by tenant` (later reviewed changes are still uncommitted in the working tree)

## What I built

- Better Auth on the Worker, with Cloudflare D1 as the auth database.
- OAuth protection for `/mcp`, including discovery metadata, login and consent pages.
- A company (tenant) and role for every signed-in user, through Better Auth's organization plugin.
- A personal company created on first sign-in, with the creator as `admin`.
- C1 OAuth consent/session protections: the signed OAuth query is verified, consent is bound to the current sign-in session, and the consent form uses a CSRF token.
- Tenant-scoped notes and note resources, keyed by both company and user.
- An admin-only `list_company_members` tool.
- Human-readable member details in the tool text, with hardening for control characters, line breaks and empty fields.
- Tests for authentication, tenant isolation, resources, pagination, admin authorization and member-response formatting.

## What changed in this step

### C1: OAuth consent/session and CSRF protections

- The signed OAuth authorization query is verified before its values are read.
- A consent request is tied to the session named in the query; a mismatched or expired session is refused.
- The consent form carries a CSRF token bound to the OAuth query and session.
- Pending organization selection is stored with the flow, user, session, client and expiry, and a mismatch fails closed.

### P0 Task 1: tenant-scoped notes and resources

The earlier notes store used one global KV namespace:

```text
note:<id>
note-index:<time>:<id>
```

That meant any signed-in user could list every note, and could read or delete another user's note if they knew its ID.

The store now uses:

```text
org:<orgId>:user:<userId>:note:<noteId>
org:<orgId>:user:<userId>:note-index:<time>:<noteId>
```

The organization and user come only from the verified request context (`deps.auth.extra`), which `mcp-auth.ts` builds from the checked access token and a fresh D1 membership lookup. No tool takes an organization or user ID as an argument.

Other changes:

- The KV list prefix includes the company and user.
- `get_note`, `create_note` and `delete_note` use the same scoped keys.
- `note://{id}` resources are listed and read only inside the caller's scope.
- Missing or unsafe identity fails closed before KV is touched.
- KV cursors are tagged with the caller's scope, while the scoped KV prefix remains the isolation boundary.
- There is no fallback to the old global keys.

### P0 Task 2: admin-only `list_company_members`

The new tool:

- Takes no arguments.
- Gets the company from the verified request, never from tool input.
- Checks the current role from `deps.auth.extra.role`.
- Matches whole comma-separated roles exactly, so `admin,member` counts as admin but `not-admin` does not.
- Returns only `userId`, `name`, `email`, `role` and `joinedAt` in `structuredContent.members`.
- Returns a `403`-style MCP tool error for normal members.
- Queries only `member` joined with `user`, filtered by the verified organization.

The human-readable text now lists each member's name, email, role and join date instead of only a count. User-controlled fields have control characters and line breaks replaced, repeated whitespace collapsed, and values trimmed, so a name cannot create a fake member bullet. Empty fields use clear fallbacks: `(no name)`, `(no email)`, `(unknown role)` and `(unknown date)`.

Duplicate membership rows are combined into one entry per person. All roles are kept, sorted, and joined with commas, and the earliest join date is used. `structuredContent.members` keeps the original five approved fields: `userId`, `name`, `email`, `role` and `joinedAt`.

## Why the isolation matters

- Notes and resources are per user, not just per company.
- A member of the same company cannot read another member's notes.
- A user in another company cannot list, read or delete notes from a different company.
- The admin member list is limited to the admin's own company.
- A demotion from admin to member takes effect on the next MCP request, without needing a new access token.

## Verification

Commands run from `step-04-auth` on Windows PowerShell:

```powershell
npm.cmd test -- --run test/mcp-auth.test.ts
npm.cmd test
npm.cmd run typecheck
git diff --check
```

Results:

- Earlier targeted auth run: **15 passed**
- Earlier full suite: **66 passed across 6 test files**
- **Latest targeted auth tests (after member formatting and hardening): 21 passed**
- **Latest full suite (after member formatting and hardening): 72 passed across 6 test files**
- Typecheck: **passed**
- `git diff --check`: no whitespace errors; Git only reported LF-to-CRLF normalization warnings

The 72-test result is the latest recorded full-suite result.

## Test coverage added

- Notes round trip within one user's scope.
- Different users in the same company cannot access each other's notes.
- Users in different companies cannot access each other's notes.
- Resource listing and reading are scoped to the caller.
- Pagination does not leak another scope, and a reused cursor is rejected.
- Missing/unsafe identity does not touch KV.
- An admin can list their company's members.
- A normal member gets an admin-only error.
- Another company's members never appear, even if extra `orgId`/`userId` arguments are supplied.
- A demoted admin is denied on the next request with the same token.
- Duplicate membership rows return one entry per person with combined roles.
- Member details appear in the text content and each member appears once.
- CR/LF, control characters and repeated whitespace are normalized.
- A multiline name cannot inject a second member-looking bullet.
- Empty or missing fields use the documented fallbacks.
- The empty member list keeps its clear empty-state message.

## Cloudflare deployment

- Worker: `learn-mcp-step-04`
- URL: <https://learn-mcp-step-04.shonni-munni.workers.dev>
- Version ID: `ea3b0513-2fff-4e9e-9c2b-cb9a0fe7387f`
- D1 database: `learn-mcp-step-04-auth`
- D1 ID: `238514db-3c50-4cbb-b4cd-6c93a5769b5e`
- KV binding: `NOTES`
- D1 binding: `AUTH_DB`

Deployment verification:

- The protected-resource metadata endpoint returned HTTP 200 with valid OAuth protected-resource metadata.
- An unauthenticated POST to `/mcp` returned an application-level HTTP 401, as expected.
- There was no Cloudflare 404/1042.
- The KV and D1 bindings were unchanged.
- No secrets or migrations were changed during this deployment.

## Claude live client verification

Claude connected successfully using OAuth and discovered six tools.

All six tools have now been tested in the live client:

- `whoami`
- `list_company_members`
- `list_notes`
- `create_note`
- `get_note`
- `delete_note`

These checks cover the main tool paths. They do not prove that every edge case, tenant or user has been tested.

Earlier checks:

- `whoami`: returned the authenticated user and the admin role.
- `list_notes`: initially returned an empty list; no data changed.
- `list_company_members`: displayed the member's name, email, role and join date after the formatting fix.
- Only `list_company_members` was called during the final formatting retest; no data was modified.

The member name shown was the name stored for the user account in the database, not a separate display name maintained by the tool.

### `create_note` — PASS

- Created exactly one temporary note.
- Title: `Step 04 Temporary Test Note`
- Content: `This is a temporary test note created to verify the create_note and get_note MCP tools. It contains no personal or sensitive information.`
- Note ID: `4501a7c7-7eec-4450-9e31-7c7916dc834b`
- The creation response returned the note title and ID.
- No other tools were called except tool discovery needed to load the tool.

### `get_note` — PASS

- Retrieved the temporary note using its ID.
- The title and content matched the created note.
- Creation timestamp returned: `2026-12-12T14:16:27.016Z`.
- No data was modified.

### `delete_note` — PASS

- Deleted only the temporary test note.
- Claude returned: `Deleted note 4501a7c7-7eec-4450-9e31-7c7916dc834b.`
- The response did not include the documented `deleted: true/false` field. This is a minor response-format observation, not a failure: the text confirmed the deletion and the follow-up lookup confirmed the note was gone.

### `get_note` after deletion — PASS

- Requested the same note ID again.
- The server returned: `No note has the ID "4501a7c7-7eec-4450-9e31-7c7916dc834b".`
- This confirms the note was no longer accessible after deletion.
- No additional data was changed.

The temporary test note was deleted and verified absent after the lifecycle test.

## Still to do

- [ ] Save the Claude verification screenshot as `claude.png`.
- [ ] Verify the server from ChatGPT as a custom MCP server, if required.
- [ ] Finalize the reflection and answer the practice questions in the step README.
- [ ] Gather the remaining submission evidence, including the ChatGPT screenshot if required.
- [ ] Record the project defence and add its link here.
- [ ] Create the `step-04-done` tag and submit only when the remaining requirements are satisfied.

## Things that were hard

- Keeping the notes store stateless while adding company and user scoping.
- Making sure the organization and user came from verified auth rather than tool input.
- Handling KV pagination without letting a cursor cross into another user's scope.
- Deciding how to handle duplicate membership rows without hiding a role or showing the same person twice.
- Proving that a role change takes effect without minting a new token.
- Making the member list readable in clients that show only text content while keeping structured content unchanged.
- Hardening user-controlled text so a name cannot create a misleading extra bullet.

## Reflection (draft: edit into my own words)

- **What I learned:** how OAuth identity becomes a trusted tenant context inside an MCP server, and why server-side checks matter even when a tool is hidden from the model.
- **What was hard:** making every notes and resource path use the same verified scope, and proving isolation with tests instead of assuming it.
- **What I will learn next on my own:** how the same tenant model moves from D1 and KV into Neon Postgres with row-level security in step 05 and step 06.
