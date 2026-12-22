# TENANCY.md — Step 07 Multi-Tenancy Decision Record

Status: **partially implemented, not deployed or runtime-verified**. This is the design record,
kept in step with the code that now exists. "Implemented" below means the code exists and its
focused tests pass; it does not mean the whole assignment is complete or has been verified
against a deployed server.

| Area | Status |
|---|---|
| Isolation decision, registry design and tier architecture | Recorded in this document |
| Trusted tenant context, membership/role checks and `tenantKey` | Implemented (`src/tenant.ts`, `src/mcp-auth.ts`) |
| Tenant registry table and read-only registry lookup | Implemented (`migrations/0006_tenants.sql`, `migrations/0007_tenants_enterprise_binding_unique.sql`, `src/tenant-registry.ts`): one enterprise organization per binding, enforced in D1 |
| Shared-tier routing | Implemented (`src/tenant-router.ts`) |
| Dedicated/enterprise routing | Implemented in source (`src/tenant-router.ts`): static switch over three enterprise slots. No live enterprise database or RLS evidence is recorded here |
| RLS policies and connector-role migrations | SQL written; covered by source tests. Live PostgreSQL evidence is not recorded here |
| Company settings read/update and KV cache invalidation | Implemented (`src/server.ts`, `src/settings-cache.ts`, `src/tenant-store.ts`) |
| `list_my_companies` | Implemented (`src/server.ts`, `src/tenant-store.ts`): only companies the caller can currently use |
| `remove_member` | Implemented (`src/server.ts`, `src/tenant-store.ts`): owner/admin only, one conditional DELETE |
| Member invite and per-company SSO | **Not implemented** (invite is blocked on email verification; see the note below) |
| Deployment and cross-client verification in Claude/ChatGPT | **Not yet done** |

Platform-dependent parts are flagged as **NOT VERIFIED** rather than assumed.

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
};
```

| Field | Trusted source | Rule |
|---|---|---|
| `userId` | `sub` claim of the verified OAuth access token | Never from tool input |
| `orgId` | `org_id` claim of the verified token (chosen when the user connects) | Never from tool input; no switch-company tool exists |
| `role` | Re-read from the D1 `member` row on every request (`parseRoles`) | A stale token cannot grant a role |
| `tier` | Server-side registry row for `orgId` | Never from the token, a tool, or a client |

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

**Fail-closed behavior:** missing/empty `org_id` or `sub`, missing membership, ambiguous
membership, a missing or inactive tenant record, invalid tier, or a missing secret all stop the
call before any data access.

**Client-supplied organization IDs:** no tool, resource or prompt accepts `org_id` or `user_id`.
Tool input schemas must reject them (a Zod strict object, or simply no such field), and tests must
send one and prove it is ignored or rejected.

---

## D. Tenant helper contracts

```ts
/** A tenant-scoped name. Every segment is validated, never raw user input. */
function tenantKey(ctx: TenantContext, ...parts: string[]): string;
// e.g. tenantKey(ctx, "settings") -> "org:<orgId>:settings"

/** A globally unique Durable Object name for this tenant. */
function tenantObjectName(ctx: TenantContext, ...parts: string[]): string;
// e.g. tenantObjectName(ctx, "draft-order") -> "org:<orgId>:draft-order"

/** Carried by every background message, Workflow, task and event. */
type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};
```

`tenantKey` is implemented today. `tenantObjectName` and `TenantEnvelope` are planned contracts
for later steps.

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

```ts
type TenantDestination = {
  /** Approved binding name from the registry allowlist, e.g. "HYPERDRIVE". */
  binding: string;
};

function withTenantDatabase<T>(
  ctx: TenantContext,
  work: (tx: TenantQueryClient) => Promise<T>,
  options?: { readOnly?: boolean },
): Promise<T>;
```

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
- **Connection failures:** mapped through the existing `db/errors.ts` helpers to a safe message;
  no connection string or host is ever returned or logged.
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
local Vitest D1 database only. They are **not** evidence that a deployed D1 database has the index:
the operator must run the preflight query, apply `0007` to that database, and verify the index
there before relying on it.

---

## G. Company tools and permissions

| Tool | Who | Reads/writes | Tenant source | Notes |
|---|---|---|---|---|
| `list_my_companies` | Any signed-in member (implemented) | Reads the caller's own memberships in D1, with the registry status | `userId` from token | Returns the caller's companies and tells them to reconnect to work in another one. No tool switches the company. A company is listed only when it is active in the registry, has exactly one member row and a supported role. |
| `get_company_settings` | Member of the current company | Reads settings for `orgId` | Tenant context | Never accepts an org ID. |
| `update_company_settings` | **Owner or admin** | Writes the D1 `organization` row, then invalidates the KV cache | Tenant context + fresh role check | Validates ISO 4217 currency and IANA time zone. A member is refused. Cache invalidation is limited to `org:<orgId>:settings`. |
| `invite_member` | **Not implemented** | Would create an invitation for `orgId` through the Better Auth adapter | Tenant context | Blocked: the approved acceptance flow requires verified email ownership, and this server has no email verification or email delivery configured. |
| `remove_member` | **Owner or admin** (implemented) | Deletes exactly one member row in `orgId` with one conditional DELETE | Tenant context + fresh role | Takes only the target `userId`. Refuses self-removal, duplicate rows, unsupported roles, an admin removing an owner, and the last owner or admin. |

Member versus administrator: members can read settings and list their companies; only owners and
admins can change settings or remove members. Every privileged tool re-checks the fresh D1 role,
returns a clear 403-style error to members, and takes no `org_id` or actor `user_id` argument.

### Member removal: guarantees and limits

- **Verified inputs only.** The actor's user and company come from the verified access token, and
  their role was re-read from D1 by the request gate. The tool's only argument is the target's
  `userId`; no organization, actor or role can be supplied by the caller.
- **Target scope.** The target is looked up with `organizationId = verified company AND
  userId = argument`, so a user ID from another company is never found.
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
- **Better Auth hooks.** The delete is direct store SQL, not the session-based
  `/organization/remove-member` endpoint, so its `beforeRemoveMember` and `afterRemoveMember`
  hooks do not run. In this configuration they have no required side effect to reproduce: teams
  are disabled (no team-member cleanup), no email is sent, and there is no audit system in this
  step. No hook is claimed to have run.
- **Verification.** Covered by Node unit tests and recording-fake-D1 source tests only. It has
  **not** been verified against a live D1 database in this phase.

---

## H. KV settings cache

- **Key:** `tenantKey(ctx, "settings")` → `org:<orgId>:settings`.
- **Value:** the validated settings object.
- **TTL:** 300 seconds (provisional; tune later).
- **Invalidation:** after a successful D1 update, delete only this key. The update tool does not
  write the new value into the cache.
- **KV unavailable:** read past the cache to the D1 `organization` row (the source of truth) and
  log; never fall back to a global key or another tenant's entry. If invalidation fails after a
  successful update, report the saved values with a stale-cache warning.
- **Collision protection:** the key starts with the validated `orgId`; no unvalidated segment is
  concatenated; the same helper is used for every cache in later steps.

---

## I. Cross-tenant threat model

| # | Threat | Mitigation | Test |
|---|---|---|---|
| 1 | Forged organization ID in tool input | No tool accepts org/user IDs; strict schemas | Call a tool with `org_id` and prove it is rejected/ignored |
| 2 | Stale membership (removed user) | Membership re-read from D1 every request | Remove a member, call again, expect refusal |
| 3 | Role escalation (demoted admin) | Role read from D1, admin check at use | Demote, call an admin tool, expect 403 |
| 4 | Wrong database routing | Registry + binding allowlist, server-side | An org cannot name a binding; an enterprise org only reaches its own database |
| 5 | RLS bypass | Forced RLS, `NOBYPASSRLS` role, per-transaction tenant | Run a query with its `WHERE` removed and expect zero foreign rows |
| 6 | Cache leakage | Tenant-prefixed KV keys | Two orgs' settings never share a key or value |
| 7 | Connection reuse across tenants | Transaction-local `set_config`, one client per request, rollback | Two sequential transactions on one client keep separate tenant contexts |
| 8 | Missing tenant context | `assertTenantContext` + RLS NULL yields no rows | A query without tenant context sees nothing |
| 9 | Migration drift | Per-database migration runner + parity check | Every tenant database has the same applied set |
| 10 | Dedicated database provisioning error | Registry row inserted last, after verification | An unregistered database is unreachable |

---

## J. Implementation and testing sequence

This table is the plan. The status table at the top of this document records what actually exists;
phases below it are not claims of completion.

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
| 8 | `test/tenancy/` cross-tenant suite + record results here | All denials pass; a planted bug (WHERE removed) makes it fail |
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

## L. Platform validation questions (flagged, not assumed)

| # | Question | Status |
|---|---|---|
| 1 | Does the Workers runtime support dynamic Hyperdrive routing (`env[bindingName]`)? | **Not relied on.** The router uses an explicit static `switch` with literal binding access, so dynamic lookup does not need to be supported. |
| 2 | Does the Free plan allow the required number of D1 and Hyperdrive resources (one shared + at least one dedicated Hyperdrive, one D1 auth database, KV)? | **NOT VERIFIED** — check current limits before phase 4 |
| 3 | How will the dedicated Neon database, its role and its Hyperdrive configuration be provisioned securely? | **NOT VERIFIED** — needs a reviewed operator procedure |
| 4 | How will Better Auth organization membership/roles be synchronized with the tenant registry? | **NOT VERIFIED** — needs a reconciliation design |
| 5 | Can the migration runner safely manage every shared and dedicated database (locking, ordering, partial failure)? | **NOT VERIFIED** — needs a design and tests |

Enterprise routing is implemented in source: `src/tenant-router.ts` selects exactly three
declared slots (`HYPERDRIVE_ENT_1`, `HYPERDRIVE_ENT_2`, `HYPERDRIVE_ENT_3`) with a literal
`switch`, and `cloudflare.config.ts` declares each slot only when its ID is supplied. This is
source and local-test evidence only. No enterprise Neon database, Hyperdrive configuration or
live RLS result exists yet, so it is not production evidence.

No platform capability is assumed in this document. Each open question is resolved by a separate,
authorized phase with evidence recorded here.
