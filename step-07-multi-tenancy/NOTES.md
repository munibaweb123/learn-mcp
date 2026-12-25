https://learn-mcp-step-07.shonni-munni.workers.dev/mcp

# Step 07 notes — Multi-tenant MCP sales server

**Muniba Ahmed · FDE Hackathon**

I spent approximately 4–5 days on development, debugging, testing and documentation. I did not record exact working hours.

## What I built and how to run it

I built one MCP sales server that serves several companies through ChatGPT and Claude. Users choose a company during OAuth authorization. To work in another company, they reconnect and choose it there.

I added company settings, invitations and membership management. Members can read sales and settings. Owners and administrators can update settings, invite people and remove eligible members. An invitee must sign in with a matching verified email address. When mailbox proof is needed, a trusted operator delivers the code manually. The server sends no email.

### Local setup

From the Step 07 folder, use Node.js 26 and npm. Run `npm ci` to install the locked dependencies.

1. Copy `.dev.vars.example` to the ignored `.dev.vars`. Set a fresh local `BETTER_AUTH_SECRET` and use the local origin `http://localhost:8787`.
2. In the shell, set valid local values for `AUTH_DB_ID`, `TENANT_CACHE_ID` and `HYPERDRIVE_SHARED_ID`. For the enterprise route, also set `HYPERDRIVE_ENT_1_ID`. See [Worker configuration](cloudflare.config.ts).
3. For live local queries, prepare local D1 with the [auth migrations](migrations/) and separate local PostgreSQL databases with the [business migrations](db/migrations/). Set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and its `_ENT_1` counterpart to the corresponding local connector connections. Use synthetic memberships, active registry entries and initialized settings as described in [TENANCY.md](TENANCY.md).
4. Run `npm run dev` and use `http://localhost:8787/mcp`. Keep local credentials out of Git.

For validation, run `npm run typecheck`, `npm test`, `npm run test:unit` and `npm run test:migrations`. Database suites require their own opt-in fixtures. See the [local RLS setup](docs/rls-test-role-provisioning.md). With Chrome installed, run `node test/oauth.chromium.mts` and `node test/invitations.chromium.mts`. Set `CHROME_PATH` if Chrome is outside the default Windows location.

## My decisions

I take the company and user from the verified token and recheck membership and role in D1 on every request. The tenant registry selects the database. I use shared PostgreSQL tables with row-level security (RLS) for most companies and a dedicated Neon database for the enterprise tier. I set the company inside each transaction so a reused connection cannot carry it into the next request.

I keep settings in Neon and cache each company's values under its own KV key. KV is eventually consistent, so I never use it to authorize a write. D1 and Neon cannot commit together. A role change can still occur between the final authorization check and the Neon commit.

## Testing and deployment evidence

My previously recorded validation results were **1,214 combined passes** across 1,179 distinct Vitest tests, 31 OAuth Chromium scenarios and 4 invitation Chromium scenarios. There were zero failures, 357 skipped tests and two concurrency TODOs covering shared locks and conflicting updates.

The [release record](TENANCY.md#phase-7n-release-record) reports Worker version 7 at 100% traffic on December 25, 2026. Historical deployment, migration and RLS figures are operator-reported where the original records were unavailable.

After the Company B user accepted Company A's invitation, I used the Company A member connection to read sales. [ChatGPT](chatgpt.png) showed that Company B could not target Company A through the sales tool. [Claude](claude.png) showed Company A's rows matched the supplied baseline without Company C's enterprise probe.

The [supporting screenshots](evidence/) show an administrator updating the threshold to `1000.00` and reading it back. A later member write returned an admin-required 403-style tool error. I did not independently verify the HTTP status. The member read-back showed `0.00`. Since that was already the attempted value, the read-back alone cannot establish whether a write occurred.

The deployed clients expose aggregate sales questions, so I did not demonstrate an individual foreign-order lookup there. Earlier local [PostgreSQL integration tests](test/tenancy/postgres.integration.test.ts) returned no rows for guessed foreign order IDs and demonstrated RLS enforcement even after removing the tenant filter from a revenue query.

## Reflection

**What I learned:** I learned how multi-tenancy works, how sales and stock data can be isolated across multiple companies, and how users can securely join another company through invitations and role-based permissions.

**What was hard and how I got past it:** I faced many challenges, including switching from OpenCode to Codex, resolving permission restrictions, configuring production Neon database environment variables, managing the mcp_connector and neondb_owner roles, resetting the MCP connector password, and troubleshooting email verification and company membership authorization. I overcame these challenges through step-by-step debugging, testing and security verification.

**What I will learn next on my own:** I want to learn pgvector, vector embeddings, semantic search and how to integrate them into AI-powered applications.
