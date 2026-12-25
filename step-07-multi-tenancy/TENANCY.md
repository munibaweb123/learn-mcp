# TENANCY.md — Step 07 Multi-Tenancy Decision Record

**Status — implemented and deployed.** The operator reported Worker version 7 in production.
The release record below separates reported deployment details, local validation and observations
from Claude and ChatGPT. It describes historical checks, not current service health.

| Area | Status |
|---|---|
| Isolation decision, registry design and tier architecture | Recorded in this document |
| Trusted tenant context, membership/role checks and `tenantKey`, `tenantObjectName`, `TenantEnvelope` | Implemented (`src/tenant.ts`, `src/mcp-auth.ts`) |
| Tenant registry table and read-only registry lookup | Implemented (`migrations/0006_tenants.sql`, `migrations/0007_tenants_enterprise_binding_unique.sql`, `src/tenant-registry.ts`): one enterprise organization per binding, enforced in D1 |
| Shared-tier routing | Implemented (`src/tenant-router.ts`) |
| Dedicated/enterprise routing | Implemented in source (`src/tenant-router.ts`): static switch over three enterprise slots. Local tests use simulated Hyperdrive bindings |
| RLS policies and connector-role migrations | Verified on local PostgreSQL 17.12 with forced RLS and restricted roles |
| Company settings read/update and KV cache invalidation | Implemented (`src/server.ts`, `src/settings-cache.ts`, `src/company-settings-store.ts`) |
| `list_my_companies` | Implemented (`src/server.ts`, `src/tenant-store.ts`): only companies the caller can currently use |
| `remove_member` | Implemented (`src/server.ts`, `src/tenant-store.ts`): owner/admin only, one conditional DELETE |
| Member invitations | Manual mailbox proof and signed-in acceptance implemented. Successful acceptance reported in production. Per-company SSO is optional and outside this implementation. |
| Deployment and clients | Recorded client sessions show tenant-scoped sales and settings results. See the [evidence index](#client-evidence-index) for the limits of these demonstrations. |

A tenant is one customer company. The server serves many companies from one deployment, and no
company may ever read another's data. The company always comes from the verified access token,
never from a tool argument, a header or a model-supplied value.

---

## A. Isolation model comparison

| Criterion | 1. Shared tables + PostgreSQL RLS | 2. Schema per company | 3. Database per company (Neon branch/project) |
|---|---|---|---|
| Security isolation | Strong if RLS is forced and the role cannot bypass it; a policy or context bug exposes rows | Strong per schema, but one search_path or role mistake can cross schemas | Strongest: a connection physically reaches one database |
| Operational complexity | Lowest: one database, one migration stream | Medium: every migration runs once per schema and the catalog grows | Highest: one database, role, migration run and Hyperdrive config per company |
| Cost | Lowest: one database and one Hyperdrive config | Low–medium | Highest: per-database storage, branches and Hyperdrive configs; plan limits apply |
| Migration management | One run | One run per schema, easy to miss one | One run per database; drift is the main risk |
| Scaling / noisy neighbours | Good: per-company limits, but shared CPU/IO | Good | Best: full isolation of load |
| Failure impact | One database failure affects every company | One schema corruption can affect the database | A failure affects one company |
| When it fits | Most small and mid-size companies | Rare middle ground | Enterprise, compliance, or very large customers |

**Decision:** shared tables with forced RLS for most companies (the *pool*), and a dedicated Neon
database for an "enterprise" tier (the *silo*), chosen per organization by a server-side registry.
Schema-per-company is documented as the middle option but not used.

---

## B. Recommended tier architecture

```
                       verified access token (sub, org_id)
                                     |
                              tenant module
                     { orgId, userId, role, tier }
                                     |
                            tenant router (registry lookup)
                          /                          \
          tier = shared                      tier = enterprise
                 |                                   |
        shared Hyperdrive                 this org's dedicated Hyperdrive
                 |                                   |
     shared Neon database               dedicated Neon database
     (RLS forced, org_id policy)        (same migrations, RLS forced)
```

### Shared tier
- Many organizations use one Neon database.
- RLS is enabled **and forced** on every tenant-owned table, with one `tenant_isolation`
  policy per table using `org_id = current_setting('app.tenant_id', true)` in both `USING` and
  `WITH CHECK` (Step 06 migration 0022).
- Every transaction sets the tenant with a parameterized, transaction-local
  `set_config('app.tenant_id', $1, true)` and never a session-level `SET` (Step 06
  `src/db/client.ts`).
- Deferred integrity validators are guarded so they cannot pass vacuously under RLS
  (migration 0021).
- The Worker connects as a dedicated role with `NOBYPASSRLS`, no membership in any other role
  and no object ownership (migration 0023), and PUBLIC EXECUTE is revoked from application
  functions (0024). On Neon, migration 0025 pins the one platform-created incoming membership:
  the current database owner (`neondb_owner`) holds `mcp_connector` with `admin_option = true`,
  `inherit_option = false`, `set_option = false`, granted by `cloud_admin`. Every other incoming
  or outgoing membership fails the migration. Because `inherit_option` and `set_option` are
  false, the owner cannot act as the connector or inherit its grants; the residual risk is that
  `admin_option` lets the owner delegate the connector role administratively.
- Step 07 keeps this discipline and adds a single tenant module that every handler must use.

### Enterprise tier
- Each enterprise organization gets its own Neon database and its own Hyperdrive configuration.
- The **tenant registry** (server-side, D1) maps `org_id` to an approved database destination
  identifier. The router resolves that identifier to a binding that is fixed in the deployment
  configuration.
- Database IDs, binding names and connection strings are **never** accepted from a request,
  a tool argument, a header or the model.

### Trade-offs
- Isolation is better for enterprise customers, but cost, migration surface and operational risk grow
  with every dedicated database.
- The shared tier is cheaper and simpler, but a single RLS or tenant-context defect affects everyone.
- Tools must not know the tier: the router returns the same scoped transaction interface either way,
  so a tool cannot accidentally branch on tier or skip a check for one tier.

---

## C. Tenant context

Formal context:

```ts
type TenantTier = "shared" | "enterprise";

type TenantContext = {
  orgId: string;
  userId: string;
  role: string;      // current role(s) read from D1, e.g. "admin" or "member"
  tier: TenantTier;
  membershipId: string; // exact D1 membership row
  roleSnapshot: string; // raw stored value for write-boundary checks
};
```

| Field | Trusted source | Rule |
|---|---|---|
| `userId` | `sub` claim of the verified OAuth access token | Never from tool input |
| `orgId` | `org_id` claim of the verified token (chosen when the user connects) | Never from tool input; no switch-company tool exists |
| `role` | D1 membership roles normalized by `parseMembershipRoles` on each request | A stale token cannot grant a role |
| `tier` | Server-side registry row for `orgId` | Never from the token, a tool, or a client |
| `membershipId` | The unique matching D1 member row | Detect replacement of that membership |
| `roleSnapshot` | Unmodified role string from the same row | Compare against current authority at protected writes |

**Membership verification:** `findMemberships(userId, orgId)` in D1 on every request.
- 0 rows (removed, or never a member): refuse, generic message.
- More than 1 row (ambiguous): refuse; never guess a role.
- Exactly 1 row: proceed.

**Role verification:** the role comes from that row, not the token. Privileged tools check it
again at the point of use.

**Tier verification:** a registry lookup by the verified `orgId`. A missing row, an unknown tier
value, an unsupported status or a malformed record fails closed: the request is refused and no
default organization, tier or database binding is chosen. There is **no automatic shared-tier
fallback**. The shared tier is used only for an explicit registry row with `tier = 'shared'` and
`database_binding = 'HYPERDRIVE'`; an enterprise tenant whose row or binding is lost is refused,
never sent to the shared database. A missing or inactive tenant record is never treated as a
valid tenant.

**Request boundary.** [MCP authentication](src/mcp-auth.ts) and [tenant resolution](src/tenant.ts)
read authentication and registry data before access to business rows. Missing identity, ambiguous
membership, unsupported roles, inactive tenants and invalid routes fail closed. No tool exposes
a company or user ID selector. Strict schemas reject extra fields. Other schemas can discard
them and still run the supported operation under the verified identity. The
[isolation tests](test/tenancy/isolation.test.ts) cover both outcomes.

### Where the server uses company data

| Surface | Access boundary |
|---|---|
| Sales and design comparison | [Tool handlers](src/server.ts) use the authenticated company and the routed transaction. `describe_schema` uses a separate catalog client for metadata only. |
| Identity and membership | `whoami` reads the verified request context. D1 scopes membership operations to the current company, except that `list_my_companies` enumerates the caller's own eligible memberships. |
| Settings and KV | The routed Neon row and company-specific KV key share the same verified company. Cached settings never grant permissions. |
| OAuth and invitations | Browser sessions, signed authorization state for OAuth, action-specific CSRF proofs and live eligibility checks protect the relevant operations. |
| Resources and prompts | No handlers are registered. The suite checks refusal of unsupported requests, so these cases exercise handler absence. |
| Logs | `logSalesFailure` uses safe database error fields. Some other handlers log caught errors directly. Treat logs as private. Universal tenant prefixes and redaction have not been verified. |

---

## D. Tenant helper contracts

```ts
/** A tenant-scoped name. Every segment is validated, never raw user input. */
function tenantKey(ctx: TenantContext, ...parts: string[]): string;
// e.g. tenantKey(ctx, "settings") -> "org:<orgId>:settings"

/** A globally unique Durable Object name for this tenant. */
function tenantObjectName(ctx: TenantContext): string;
// e.g. tenantObjectName(ctx) -> "org:<orgId>:user:<userId>"

/** Carried by every background message, Workflow, task and event. */
type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};
```

Use `tenantEnvelope(ctx, requestId)` with a server-generated request ID. It copies only the verified company and user IDs plus that request ID. No background infrastructure is required here.

Rules:
- `orgId` must match the same safe-segment pattern the server already uses for identity values
  (no `:`, `/`, whitespace or control characters). Reject, do not sanitize silently.
- Extra `parts` must also be safe segments; `:` is the separator, so a segment containing it would
  let one name collide with another tenant's name.
- Because every name starts with `org:<orgId>`, two companies can never produce the same KV key,
  Durable Object name, queue message identity or Workflow ID.
- A background consumer must re-check the envelope's user membership and role before any
  consequential write; the envelope is a claim, not authority.

---

## E. Tenant router

[Worker request wiring](src/index.ts) validates the request context, reads the D1 registry
again and calls [`selectTenantConnection`](src/tenant-router.ts). The business handlers receive
scoped operations. [`forTenant`](src/db/client.ts) sets `app.tenant_id` with transaction-local
`set_config` on the selected connection, including on the dedicated route. The caller cannot
choose a binding. The reported deployment uses `HYPERDRIVE` and `HYPERDRIVE_ENT_1`.
[Worker configuration](cloudflare.config.ts) declares an enterprise slot only when configured.

- **Shared routing:** `tier = "shared"` → the single shared Hyperdrive binding → the existing
  `forTenant()` transaction discipline.
- **Enterprise routing (implemented in source):** `tier = "enterprise"` → the binding named for
  this `orgId` in the registry. Exactly three slots exist: `HYPERDRIVE_ENT_1`,
  `HYPERDRIVE_ENT_2` and `HYPERDRIVE_ENT_3`. An absent slot, an empty connection string, or a
  registry row naming the shared binding is refused; an enterprise tenant is never sent to
  `HYPERDRIVE`.
- **Trusted registry lookup:** by the verified `orgId` only, read server-side from D1.
- **Approved destination mapping:** the registry value is an opaque binding name checked against a
  hard-coded allowlist of Hyperdrive bindings declared in `cloudflare.config.ts`. An unknown name is
  refused; it is never used to index into `env` directly.
- **Missing/invalid registry entry:** a missing row, an unknown tier, an inactive or unsupported
  status, or an unapproved binding → refuse with a configuration or tenant error (Section C).
  Never fall back to the shared database.
- **Connection failures.** The [database error helpers](src/db/errors.ts) provide safe
  messages and log fields for sales failures. Keep connection strings and hosts out of
  responses and logs.
- **Cache behavior:** the routing decision is **not** cached across requests. A stale route is a
  security decision, so if it is later cached it must be in KV under a tenant key, invalidated on
  registry change, and never shared across tenants.
- **Spoofing prevention:** the tenant comes from the token, the destination from the registry and
  the allowlist, and no request field participates in either.

**Binding access decision:** Workers bindings are deploy-time objects exposed as named properties
on `env`. Arbitrary lookup by a string (`env[name]`) is not a documented contract, so the router
uses an explicit `switch` with literal property access for each of the three slots. Adding more
enterprise tenants means adding explicit slots and cases, not dynamic lookup. The router reads no
connection string from the registry and holds no credentials itself.

---

## F. Tenant registry and migrations

Registry table (D1, alongside the auth data; SQL comes later):

| Column | Purpose |
|---|---|
| `org_id` | Primary key; the Better Auth organization ID |
| `tier` | `shared` or `enterprise` |
| `database_binding` | Approved destination identifier (Hyperdrive binding name) |
| `status` | `active`, `suspended`, `closing`, `closed` |
| `created_at`, `updated_at` | Audit timestamps |

- **In D1:** routing, tier and lifecycle. It sits next to the organization and membership data, so
  one verified identity check covers both. It never stores connection strings or passwords.
- **One enterprise organization per binding:** `migrations/0007_tenants_enterprise_binding_unique.sql`
  creates a partial unique index on `database_binding` where `tier = 'enterprise'`. Shared rows
  keep sharing `HYPERDRIVE`. A `closed` enterprise row keeps reserving its slot until an operator
  removes or archives it.
- **In Neon:** business data only. A dedicated tenant database must never contain routing decisions:
  a compromised business database must not be able to choose where traffic goes.
- **Authorization of changes:** no tool lets a user change tier or destination. Changes are made by
  an operator-run, reviewed migration/script, admin-only and audited. Better Auth organization
  changes and registry rows must stay consistent (a reconciliation check).
- **Migrations to every database:** one script enumerates the registry (shared plus every active
  enterprise destination), applies the numbered migrations in order, and records per-database
  results. It must support a dry run and refuse to apply while any database is unreachable.
- **Drift detection:** compare each database's `schema_migrations` list with the expected local
  files; fail loudly on any database that is behind or ahead.
- **Securing a new enterprise database before traffic:** create the database and role, apply all
  migrations (RLS forced, connector role, revokes), verify policies and role attributes, create the
  Hyperdrive configuration, then insert the registry row **last**; the row is what makes the
  database reachable.

### Registering the first tenant (operator procedure)

The request code only reads the registry, and no MCP tool writes it. Registration is an operator
action on the Step07 D1 database (`AUTH_DB`, configured as `learn-mcp-step-07-auth`), run after the
Better Auth organization exists.

Values come from `migrations/0006_tenants.sql` and the checks in `src/tenant-registry.ts`:

| Column | Required value |
|---|---|
| `org_id` | The Better Auth organization ID (`organization.id`), also the token's `org_id`. It is the table's **primary key**, so it is unique. 1-128 letters, digits, `_` or `-`. |
| `tier` | `shared` or `enterprise`. Both are routed by `src/tenant-router.ts`. |
| `database_binding` | `HYPERDRIVE` for a shared tenant. For an enterprise row, one of `HYPERDRIVE_ENT_1`, `HYPERDRIVE_ENT_2` or `HYPERDRIVE_ENT_3`, declared in `cloudflare.config.ts`. One enterprise organization per binding: `migrations/0007_tenants_enterprise_binding_unique.sql` enforces it. |
| `status` | `active` is the only status that serves traffic. `provisioning`, `suspended`, `closing` and `closed` are refused. |
| `created_at`, `updated_at` | Non-negative **safe integers** with `updated_at >= created_at`. The request code compares them but does not interpret their unit; use one consistent unit, such as Unix seconds. |

One parameterized statement inserts the first tenant on the supported routing path. Run it with
the D1 console or the D1 operator tooling used in this step, never from an MCP tool:

```sql
INSERT INTO "tenants" (
  "org_id", "tier", "database_binding", "status", "created_at", "updated_at"
)
VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?);
```

Bind, in order: the organization ID, then the two timestamps.

An enterprise row is stored with `tier = 'enterprise'` and an allowlisted
`HYPERDRIVE_ENT_<n>` binding. The router serves it only when that slot is declared in the
deployment and its connection string is present; otherwise the request is refused, never sent to
the shared database.

One enterprise organization per Hyperdrive binding. Before inserting an enterprise row, check
that no other organization already uses that binding (the partial unique index would reject it,
but the check names the conflicting rows):

```sql
SELECT "database_binding", COUNT(*) AS "tenant_count",
       GROUP_CONCAT("org_id") AS "org_ids"
FROM "tenants"
WHERE "tier" = 'enterprise'
GROUP BY "database_binding"
HAVING COUNT(*) > 1;
```

Any row means the migration or the new insert will fail until those organizations are moved.
A `closed` enterprise row still reserves its binding: retirement of a database is an explicit
operator action (remove or archive the row), not automatic.

Verify the registry row before relying on it:

```sql
SELECT "org_id", "tier", "database_binding", "status", "created_at", "updated_at"
FROM "tenants"
WHERE "org_id" = ?;
```

Because `org_id` is the primary key, this returns at most one row. Expect the intended `org_id`,
`status = 'active'`, the intended `tier` and a matching `database_binding`
(`HYPERDRIVE` for shared, `HYPERDRIVE_ENT_<n>` for enterprise), and
`updated_at >= created_at`.

This SELECT verifies the registry row only. There is deliberately no foreign key from
`tenants.org_id` to `organization.id`, so it does not prove a corresponding Better Auth
organization exists. Check that separately in the same D1 database:

```sql
SELECT "id" FROM "organization" WHERE "id" = ?;
```

Expect exactly one row. Then reconnect or sign in and confirm `/mcp` accepts the request for this
tenant. A missing, inactive or malformed row is refused by `resolveTenantContext`; a binding that
is absent or empty is refused by the router.

There is no reconciliation script yet: keeping the Better Auth organization and this registry row
consistent remains a manual operator responsibility.

**Local evidence versus production evidence.** The repository proves the migration's SQL shape
with a source test, and the partial unique index with local D1 tests (shared rows reuse
`HYPERDRIVE`; one enterprise organization per slot; duplicates rejected). These run against the
local Vitest D1 database only. Migration 0007 is part of the reported eight-migration D1
deployment. Confirm the index and duplicate checks from the target's own records when auditing
a deployment. The local test alone cannot establish the state of that index in production.

---

## G. Company tools and permissions

| Tool | Who | Reads/writes | Tenant source | Notes |
|---|---|---|---|---|
| `list_my_companies` | Any signed-in member (implemented) | Reads the caller's own memberships in D1, with the registry status | `userId` from token | Returns the caller's companies and tells them to reconnect to work in another one. No tool switches the company. A company is listed only when it is active in the registry, has exactly one member row and a supported role. |
| `list_company_members` | Caller with the `admin` role | Reads the current company's members from D1 | Verified company | No input fields. Member details and references are private. |
| `get_company_settings` | Member of the current company | Reads settings for `orgId` | Tenant context | Never accepts an org ID. |
| `update_company_settings` | **Owner or admin** | Updates the routed Neon row, then invalidates this company's KV entry | Tenant context + fresh role check | Validates ISO 4217 currency and IANA time zone. A member is refused. Cache invalidation is limited to `org:<orgId>:settings`. |
| `invite_member` | Current admin or owner | Better Auth adapter creates a pending member invitation in D1 | Verified tenant context | Valid for 24 hours. The server sends no email. Acceptance requires a matching verified mailbox. |
| `remove_member` | **Owner or admin** (implemented) | Deletes exactly one member row in `orgId` with one conditional DELETE | Tenant context + fresh role | Takes only the target `membershipRef`. Refuses self-removal, duplicate rows, unsupported roles, an admin removing an owner, and the last owner or admin. |

Members may read settings and list their own companies. The write handlers check the current
owner or admin role and return a 403-style tool error to ordinary members. Invitation creation
also requires an exact `owner` or `admin` role snapshot. The member directory specifically
checks for `admin`. No privileged operation accepts an actor ID or a company ID.

### Company selection during authorization

The Worker uses the active memberships shown by `list_my_companies`. No eligible
company means access is refused. One is selected automatically. With multiple
companies, Better Auth redirects to `/choose-company` before checking consent.
The Worker binds that signed query to the user and session, since the provider
only signs the session into the later consent query. Each browser flow has its
own CSRF cookie. Choosing a company does not set a session-wide preference.

The selection store from migration 0003 binds the authorization fingerprint,
client, user, session and company for at most ten minutes. Fresh consent consumes
the selection when the signed-in user submits a decision. Cached consent consumes
it before releasing the callback. A failed continuation requires a fresh OAuth
request. The provider can resolve the same reference more than once in a request,
so it is held only for that request. Both code exchange and refresh recheck the
original company against current membership and the registry.

[CompanyFlow](src/company-selection.ts) rechecks eligibility and consumes the stored selection.
Local tests cover fresh and cached consent, concurrent tabs, refresh and MCP calls. A newly
created organization without an active registry entry cannot grant MCP access.

### Native browser forms and OAuth callbacks

Local Chromium runs reproduced a null Origin on native form submissions under the old
`no-referrer` policy. The [Worker](src/index.ts) now sends `Referrer-Policy: strict-origin`
and `Cache-Control: no-store` on the picker, consent and invitation pages. Cross-origin
referrers exclude private paths and queries. Origin and CSRF checks remain in place.
Invitation verification and acceptance keep `form-action 'self'` and distinct session-bound
proofs. The [invitation browser regression](test/invitations.chromium.mts) checks form delivery
with controlled operation boundaries. [D1 invitation tests](test/invitations.test.ts) cover
expiry, attempts, acceptance, replay and rollback.

Chromium also blocked cross-origin OAuth callback navigation after a successful redirect
under the old self-only form policy. For both picker and consent, `oauthFormPolicy` requires
a single client and redirect parameter, an enabled client and an exact registered URI match.
It checks canonical syntax and permits HTTPS externally, with a narrow local HTTP loopback
exception. Only the validated origin and path enter the external CSP source. The query stays
out of CSP. The policy still restricts default sources, framing and base URLs. Provider
redirect checks, signed queries, state and PKCE remain separate controls.

The [OAuth browser regression](test/oauth.chromium.mts) checks native callback delivery,
state, code exchange, cached consent, replay rejection and recovery with a fresh authorization.
An interrupted navigation can leave consent persisted and the selection spent. The local
reproductions explain browser failure modes without proving the cause of every past incident.

### Manual mailbox verification and invitation acceptance

This procedure is for a later authorized deployment. Before applying D1 migration 0008, check
for duplicate member pairs and pending invitations with the same company and lowercased
address. Stop and reconcile any duplicates explicitly. The unique indexes refuse ambiguous
data. Retire any old pending invitations lacking an inviter membership snapshot before rollout.
Apply 0008 before enabling the new Worker. The migration does not mark any mailbox verified.

1. A current admin calls `invite_member` with just the intended recipient's email. Share the
   returned private link directly with that person. The role is always `member`. A link
   expires after 24 hours. An administrator can issue a fresh invitation after expiry.
2. The recipient signs in or signs up through the existing connector OAuth page in the same
   browser profile, then opens the link at the approved Worker origin. A browser session is
   required even if a connector is already authorized. An existing verified matching account
   can review the company and select **Accept as member** immediately.
3. If the page requests mailbox proof, the recipient gives the trusted operator only the
   invitation UUID (the `id` query value). The operator checks the request through the
   established support channel. Never take the destination mailbox from a message or caller.
4. In a private, unrecorded interactive terminal in this step, with the approved Step 07
   `AUTH_DB_ID` and authenticated project-local Cloudflare CLI, the operator runs
   `node scripts/verify-invitee-email.ts --issue-step07`. Enter the UUID, then type `ISSUE`.
   This writes one challenge to the approved production D1 database. It cannot grant membership
   or set a verification flag. The terminal displays the database-matched address and code once.
5. Using a trusted mailbox, manually send the code only to that displayed address. Include the
   company and expiry. Tell the recipient to enter it only on the approved Worker invitation
   page and ignore unsolicited codes. Never send the code to the inviter, paste it into chat,
   place it in a URL, or retain it in a transcript. Close the private terminal after delivery.
   The operator is trusted with this short-lived code. The Worker sends no email.
6. The recipient enters the code and selects **Verify email**. Follow **Review invitation**,
   check the company, then explicitly select **Accept as member**. Verification alone never
   joins a company. Existing OAuth tokens retain their original company. Reconnect to select an active company.
7. If delivery fails, five guesses are exhausted, or the terminal result is uncertain, wait
   for expiry before issuing another challenge. An expired invitation requires a new invitation.
   Never set `emailVerified` by hand. A rejected or ambiguous acceptance should be checked
   against the membership and invitation state before taking further action.

A random 128-bit code expires after 15 minutes or at invitation expiry, whichever comes first.
D1 stores only its invitation-bound SHA-256 digest and the recipient, expiry and attempt state.
The generic Better Auth verification table lacks atomic attempt counters. Migration 0008 uses
a dedicated record and a trigger to consume proof and update Better Auth's user flag together.
The acceptance POST rechecks the live verified address, company and inviter authority.
A second trigger makes the invitation transition and membership insert indivisible. Browser
forms bind CSRF protection to the session, invitation and action. Direct organization membership
mutation endpoints are disabled. The local test suite uses local-only D1 and generated codes.

### Member removal: guarantees and limits

- **Verified inputs only.** The actor's user and company come from the verified access token, and
  their role was re-read from D1 by the request gate. The tool's only argument is the target's
  `membershipRef` from the authorized `list_company_members` response.
- **Target scope.** The opaque D1 member row ID resolves only inside the verified company.
  The lookup returns all rows for that local user so duplicates fail closed. A new membership
  receives a new reference. No target user ID or actor snapshot is accepted as input.
- **One conditional DELETE.** The security guarantee is a single statement
  (`REMOVE_MEMBER` in `src/tenant-store.ts`), not a separate count and delete. It deletes only if
  the row still matches its id, company, user and exact stored role, the target is not the actor,
  the actor still has an owner/admin row in that company, an owner target leaves the actor as an
  owner and another owner remains, and an admin target leaves another admin.
- **Affected rows.** Exactly one changed row means success. Zero (a failed condition or a lost
  race) or anything else is reported as failure; the tool never claims success.
- **Concurrency.** SQLite executes one statement atomically, and D1 sends writes to one primary
  database where they are serialized. Two removals cannot interleave between their checks and
  their deletes: the second runs after the first and sees the new counts. This is statement-level
  atomicity, not a multi-statement transaction.
- **Adapter boundary.** The Worker first checks the exact target membership through Better Auth's
  adapter. Its D1 dialect disables interactive transactions and its delete filters cannot express
  the conditional actor, tenant and last-administrator subqueries. The final write therefore
  remains a guarded SQL statement. An unconditional adapter delete would lose those protections.
- **Better Auth hooks.** The delete is direct store SQL, not the session-based
  `/organization/remove-member` endpoint, so its `beforeRemoveMember` and `afterRemoveMember`
  hooks do not run. In this configuration they have no required side effect to reproduce: teams
  are disabled (no team-member cleanup), no email is sent, and there is no audit system in this
  step. No hook is claimed to have run.
- **Verification.** Covered by Node and local Workers D1 tests. It has
  **not** been verified against a live D1 database in this phase.

---

## H. Neon settings and KV consistency

The Worker reads and updates `sales.company_settings` through the same verified
route and transaction-local tenant context as sales. Missing rows fail closed.
D1 currency and timezone are initialization inputs only. The organization
update endpoint is disabled and its server hook rejects settings changes.

Use an uppercase currency code from the ISO currency list pinned in 0026,
an IANA timezone recognized by both runtimes, a recurring `MM-DD` fiscal
start (February 29 is not annual), and a nonnegative decimal string with
up to 16 integer and two fractional digits. Thresholds are returned with two
fractional digits. The server manages the timestamp. The connector can read
the key and four fields and update only those four fields. Only the operator
initializes settings. RLS isolates companies, while the Worker enforces roles.

The request gate checks current membership. For writes, the Worker also checks
the exact membership ID, user, raw role, organization, active status, tier and
binding in D1 before writing and immediately before returning to the Neon
commit. A failed final check causes rollback. A revocation or registry change
after that check can still race commit because D1 and Neon have no shared
transaction. An uncertain commit needs authoritative inspection before retry.

Reads use `tenantKey(ctx, "settings")` with a 300-second TTL. Missing, malformed
or legacy values and KV failures fall through to Neon. Population is best effort.
Only a confirmed commit triggers deletion of that company's key. Deletion
failure returns the saved values with a warning. KV propagation is eventual.
An older concurrent read may populate after deletion and start a new TTL.
Never use cached settings for authorization or assume immediate read-after-write.

### Operator transition and new tenants

1. Freeze legacy settings writes and registry changes during cutover. Apply
   migration 0026 through the existing all-tenant runner on shared and active
   dedicated databases. Verify the migration ledger and effective privileges.
   Separately migrate a provisioning dedicated database before initialization
   because active-only discovery omits it.
2. Use the same operator environment as the production all-tenant runner,
   including the approved `AUTH_DB_ID`, `STEP07_AUTH_D1_DATABASE`, shared and
   dedicated operator connections and expected identities. Keep
   `EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1` in the ignored
   `.env.migrations` file. Supply the approved branch from independent operator
   records. The [settings CLI](scripts/company-settings.ts) retains the shared
   branch pin and checks the enterprise value against a separately reviewed
   SHA-256 fingerprint before connecting. Anyone with a candidate identifier
   can check it against the public fingerprint. After connecting, the CLI
   independently verifies the actual database name and Neon branch before
   starting the tenant transaction. Review and pin any future dedicated slot
   before use. This operator-only change requires no Worker redeployment.

   Phase 7O.3-B local regression results were 27 settings tests and 108 related
   migration tests passed, with no failures, skips or TODOs in these runs.
   These 135 focused passes overlap earlier coverage and are reported separately
   from the Phase 7N totals.
3. Run `node --env-file-if-exists=.env.migrations scripts/company-settings.ts --preview`.
   Review the read-only counts and per-binding outcomes for all active and
   provisioning organizations. Missing rows are candidates. Review divergence
   manually. Initialized Neon values always win.
4. Only with separate write authorization, replace `--preview` with
   `--apply --confirm-production`. This repeats preview, checks the route and
   source snapshot, inserts missing rows with January 1 and zero defaults,
   and reconciles. Transactions commit independently per company. On any
   interruption use `--reconcile` first. Exit 1 signals failure or missing
   rows during reconciliation. Exit 2 flags currency or timezone differences,
   including legitimate edits since initialization. No overwrite occurs.
5. Reconcile and resolve discrepancies before releasing the Worker and
   unfreezing writes. For future tenants keep the registry in `provisioning`
   until the same procedure confirms initialization, then separately authorize
   activation. Do not reuse organization IDs or activate an unmigrated target.

---

## Local release evidence for Phase 7L-D.2

See the [production checklist](docs/release-7ld2.md) for the freeze, migration order, policy checks and recovery.

- Local Workers, Better Auth, D1 and KV passed. The tenancy suite exercises foreign references,
  removed membership, unauthorized company selection, cache separation and all ten tool schemas.
  Unsupported order lookup, note and resource URIs and prompts return errors. Those checks prove
  absence of handlers. They cannot demonstrate row filtering in a feature that does not exist.
- Shared and dedicated routes use real local registry rows and simulated binding destinations.
  Guarded sign-in and OAuth run locally. The guarded MCP sales read uses simulated SQL results.
- With RUN_LOCAL_RLS_TESTS=true and the restricted DATABASE_URL_LOCAL_TEST_RLS configured per
  [local provisioning](docs/rls-test-role-provisioning.md), npm test also ran the PostgreSQL probe.
  Without opt-in it reports that test skipped. A real local PostgreSQL database hid guessed foreign
  orders and returned no foreign revenue when the test removed the monthly revenue SQL predicate.
  The demo tenant returned data as a positive control. All 29 exact policies matched.
- The historical report lists 122 Worker, 220 Node unit and 1,057 migration/operator passes.
  Those entries sum to 1,399. The PostgreSQL probe ran through both `npm test` and the
  migration suite. The Worker configuration excludes that file and the npm script runs it
  separately. Without the per-test logs it is unclear which totals include that invocation.
  Count the probe once as evidence and leave the historical distinct total unconfirmed.
  The migration run recorded 134 skips and two concurrency TODOs.
- At that checkpoint, the recorded preflight reached Neon 0025 and D1 0007. The
  [cutover checklist](docs/release-7ld2.md) describes procedures and local rehearsals.
  The later operator report below supersedes the old pending-deployment status.

### What the foreign-order test proves

The [PostgreSQL integration test](test/tenancy/postgres.integration.test.ts) creates an
order under each of two synthetic company contexts. Under each context, an unrestricted
order scan sees only that company's order. A lookup by the other company's exact order ID
returns no rows in either direction. Separately, the test removes the tenant predicate from
the real monthly revenue query. It observes rows for the populated control and no rows for
the isolated probe. These are historical local RLS results under a restricted role.

[`npm test`](package.json) runs the probe separately from the [Worker suite](vitest.config.ts)
using the [migration configuration](vitest.migrations.config.ts). The
[local database guard](test/helpers/rls-test-database.ts) requires explicit opt-in.
A skipped probe contributes no new database evidence. The deployed sales tool exposes
predefined questions. **Individual foreign-order retrieval by ID was not demonstrated in
Claude or ChatGPT.** An unsupported MCP operation and a database lookup returning zero
rows exercise different boundaries.

## Phase 7N release record

### Recorded local validation

| Phase 7N.6-C.8 validation | Passed |
|---|---:|
| Distinct Vitest tests | 1,179 |
| Native OAuth Chromium scenarios | 31 |
| Native invitation Chromium scenarios | 4 |
| Combined | **1,214** |

The reported run had **zero failures, 357 skipped and two TODOs**. Skips and TODOs are
excluded from passes. The [concurrency TODOs](test/migrations/0011.integration.test.ts)
concern compatible `FOR SHARE` locks and a conflicting concurrent state update. The Phase 7N
total stands on its own. It does not include earlier runs or establish that every opt-in
integration test ran. These counts come from the supplied validation summary.

### Historical production reports

The following figures come from the operator's Phase 7O reconciliation. Earlier reports
also identify version 7 as deployed. No production ledger exports, per-database policy
results or timestamped deployment response were available here to independently verify
the exact figures. They describe a historical deployment, not a live status check.

| Target | Operator-reported result | Local cross-check |
|---|---|---|
| Shared Neon | 26/26 migrations | [Neon migrations](db/migrations/) contain 26 numbered SQL files |
| Dedicated enterprise Neon | 26/26 migrations | Same numbered migration stream |
| Authentication D1 | 8/8 migrations | [D1 migrations](migrations/) contain eight numbered SQL files |
| PostgreSQL isolation | RLS enabled and forced on 29 tables **per Neon database** | [Policy verifier](scripts/cutover/verify-rls.sql) checks 29 expected policies and both RLS flags |
| Worker | Version 7 at 100% traffic, December 25, 2026, 11:05:44 UTC | [Configuration](cloudflare.config.ts) identifies the Worker. Source cannot establish traffic or deployment time. |

The operator reported successful acceptance of Company A's invitation by a Company B
administrator and independent confirmation of the resulting member role. The original
Company B connection retained its company. The company list showed both memberships.
After selecting Company A, the user accessed its sales as a member in Claude. The
screenshots below cover the resulting operations. They do not capture every OAuth step
in both clients or independently identify the physical Neon destination.

### Client evidence index

All links point to sanitized submission copies. Company labels describe the authorization
used for each capture. Some screenshots show only the result or a client-generated summary.

| Observation | Evidence |
|---|---|
| ChatGPT reported Company B as active and Company A targeting unavailable. The control returned Company B's empty result. | [ChatGPT summary](chatgpt.png) · [Control JSON](evidence/chatgpt-targeting-control.png) |
| ChatGPT returned different aggregates for populated A and empty B. | [A sales](evidence/chatgpt-company-a-sales.png) · [B sales](evidence/chatgpt-company-b-sales.png) |
| Claude showed Company A member sales access and a separate Company B scoped response. | [A member sales](evidence/claude-company-a-member-sales.png) · [B sales](evidence/claude-company-b-sales.png) |
| Claude initially marked enforcement inconclusive. The later comparison matched all three A rows against a user-supplied baseline and found no C probe. This supports observable isolation for that query. | [Targeting restriction](evidence/claude-targeting-restriction.png) · [Baseline comparison](claude.png) |
| The city breakdown showed three rows for A, zero for B and the enterprise probe for C. | [A breakdown](evidence/company-a-city-breakdown.png) · [B breakdown](evidence/company-b-city-breakdown.png) · [C probe](evidence/company-c-enterprise-result.png) |
| An administrator set Company A's threshold to `1000.00` and retrieved that value. | [Update](evidence/admin-settings-update.png) · [Read-back](evidence/admin-settings-readback.png) |
| A member submitted an allowed input shape. The server reported an admin-required 403-style tool error. The capture does not independently establish the HTTP transport status. | [Member request](evidence/member-settings-request.png) · [Role rejection](evidence/member-settings-rejected-403.png) |
| A subsequent member read matched all four baseline fields. The attempted threshold was already `0.00`, so the unchanged value alone cannot establish whether a write occurred. The intervening restoration from `1000.00` was not captured. | [Member read-back](evidence/member-settings-readback.png) |

## I. Cross-tenant threat model

| # | Threat | Mitigation | Test |
|---|---|---|---|
| 1 | Forged organization ID in tool input | Schemas reject or discard unknown identity fields | Call a tool with `org_id` and prove it is rejected/ignored |
| 2 | Stale membership (removed user) | Membership re-read from D1 every request | Remove a member, call again, expect refusal |
| 3 | Role escalation (demoted admin) | Role read from D1, admin check at use | Demote, call an admin tool, expect 403 |
| 4 | Wrong database routing | Registry + binding allowlist, server-side | An org cannot name a binding; an enterprise org only reaches its own database |
| 5 | RLS bypass | Forced RLS, `NOBYPASSRLS` role, per-transaction tenant | Run a query with its `WHERE` removed and expect zero foreign rows |
| 6 | Cache leakage | Tenant-prefixed KV keys | Two orgs' settings never share a key or value |
| 7 | Connection reuse across tenants | Transaction-local `set_config`, one client per request, rollback | Two sequential transactions on one client keep separate tenant contexts |
| 8 | Missing tenant context | `assertTenantContext` + RLS NULL yields no rows | A query without tenant context sees nothing |
| 9 | Migration drift | Per-database migration runner + parity check | Every tenant database has the same applied set |
| 10 | Dedicated database provisioning error | Registry row inserted last, after verification | An unregistered database is unreachable |
| 11 | Cross-site submissions or replay | Origin checks, session-bound CSRF and single-use selections | Reject invalid proofs and replayed submissions |
| 12 | Redirect blocked by CSP or untrusted destination admitted | Match the registered callback and serialize a constrained CSP source | Exercise fresh and cached browser callbacks and reject unregistered destinations |

---

## J. Implementation and testing sequence

This is the original implementation sequence. The release record above identifies which
checks ran locally and which outcomes were observed in deployed clients.

| Phase | Work | Acceptance criteria |
|---|---|---|
| 0 | Copy Step 06 into Step 07, rename every identifier, create Step 07's own resources per AGENTS.md | `npm install`, typecheck and the existing tests pass; deploys as `learn-mcp-step-07` |
| 1 | This TENANCY.md decision record | Reviewed and approved |
| 2 | Tenant module (`TenantContext`) + helpers (`tenantKey`, `tenantObjectName`, `TenantEnvelope`) | Unit tests for valid/invalid segments; handlers take the context from the gate |
| 3 | Registry table + router for the shared tier | Routing tests; missing membership/tenant refusals |
| 4 | Dedicated database + Hyperdrive config + enterprise routing + all-tenant migration script | Dedicated-tier test; migration parity test |
| 5 | Company settings tools + KV cache | Admin/member tests; cache isolation and invalidation |
| 6 | Member tools (invite/remove) | Admin-only tests; removed member refused on the next call |
| 7 | Optional per-company SSO | Documented behavior with two companies |
| 8 | `test/tenancy/` cross-tenant suite + record results here | All denials pass; RLS blocks foreign rows even with WHERE removed |
| 9 | Deploy and test in Claude and ChatGPT | Screenshots for two companies and a refused cross-company request |

Required test groups: shared-tier, dedicated-tier, cross-tenant denial, membership/role,
cache isolation, database routing, migration parity.

---

## K. Infrastructure isolation

Step 07 must have its own, independent:

- Worker name and URL (`learn-mcp-step-07`).
- D1 database and `AUTH_DB` binding (its own database ID).
- Neon branch/database.
- Shared Hyperdrive configuration.
- Dedicated Hyperdrive configuration(s) for enterprise tenants.
- KV namespace and binding.
- Secrets and environment variables (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, database credentials only in Hyperdrive).

Do not copy Step 06 identifiers or reuse its production resources. With `--provision=false`, D1
and Hyperdrive IDs must be created beforehand and set explicitly in the configuration; a binding
with only a name fails deployment.

---

## L. Platform validation and remaining limits

| Area | Evidence and remaining limits |
|---|---|
| Implemented routing | Static cases support one shared binding and up to three dedicated slots. Unconfigured slots fail closed. Current account quotas and future capacity remain unverified. |
| Historical deployment | The operator reported shared and dedicated migrations and policy checks. File counts alone cannot verify the production ledgers, database identities or role grants. |
| Client observations | Separate datasets and role errors are visible. Confirm physical routing from trusted binding and database identity records before attributing a particular query to a particular database. |
| Organization lifecycle | Eligibility requires current D1 membership and an active registry entry. Operators still reconcile organization and registry changes and provision dedicated destinations before activation. |
| Migration safety | The [all-tenant runner](scripts/lib/all-tenant-migrations.ts) preflights target identities and drift before applying migrations with per-database locking and ledgers. [Runner tests](test/scripts/all-tenant-migrations.test.ts) cover partial failure. Databases do not commit as a unit. If a later target fails, reconcile each ledger and restore parity before releasing traffic. |
| Write and cache limits | D1 authorization can change after the final check and before Neon commits. KV invalidation and concurrent cache fills can leave stale reads. Section H describes the safeguards and recovery limits. |
