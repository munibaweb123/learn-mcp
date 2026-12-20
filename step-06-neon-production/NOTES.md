# Step 06: Production Data Tools on Neon: Notes

Live `/mcp` URL: `https://learn-mcp-step-06.shonni-munni.workers.dev/mcp`

Progress and verification record for Step 06. Evidence is labelled by how it was obtained:

- **Operator-reported**: reported by the operator; not independently executed by OpenCode.
- **Source-verified**: established by reading the committed source (C4.94).
- **Previously deployed**: recorded from an earlier deployment (C4.83); not re-checked later.

No passwords, cookies, tokens or secrets are recorded here.

## Production deployment

**Previously deployed (C4.83).**

- Worker: `learn-mcp-step-06`
- Production MCP endpoint: `https://learn-mcp-step-06.shonni-munni.workers.dev/mcp`
- Deployment version: `dd95e9ca-3d27-4e12-8c98-eb2cb74b9445`
- Traffic: 100%
- The deployment was reported successful in C4.83. The deployed implementation includes the login rate limiter.

C4.94 did not perform a fresh deployment check; this section only records the earlier verified deployment.

## Production configuration

Moved here from `README.md` (C4.96). These values are set in your own Cloudflare account and Neon project, never in this repository.

| Name | Kind | Required? | What it does |
| --- | --- | --- | --- |
| `BETTER_AUTH_URL` | Worker variable (`bindings.text`) | Yes in production | Better Auth's base URL and the MCP resource (audience). It must be the Worker's real public HTTPS origin, for example `https://learn-mcp-step-06.<your-subdomain>.workers.dev`, never an invented value. Locally it defaults to `http://localhost:8787`. |
| `BETTER_AUTH_SECRET` | Worker secret (`bindings.secret`) | Yes | Signs sessions, tokens and the consent CSRF token. The server refuses to start when it is missing, empty or whitespace-only; no fallback is generated and nothing is logged. |
| `HYPERDRIVE_ID` | Build-time environment variable | Optional | Overrides the Hyperdrive configuration ID that `cloudflare.config.ts` reads. The approved fallback for this deployment is `f2bc759677334e1da547f1eddca51f80`. |
| `HYPERDRIVE` | Hyperdrive binding | Yes | The Worker's only path to the business database (`env.HYPERDRIVE.connectionString`). Query caching must stay disabled on the Hyperdrive configuration itself. |
| `AUTH_DB` | D1 binding | Yes | Stores Better Auth users, sessions, OAuth clients and company memberships. |

### Local development versus production

- Locally, `npm run dev` uses the Hyperdrive binding's local connection string from `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (shell or `.env`, never `.dev.vars`), and `BETTER_AUTH_URL` falls back to `http://localhost:8787`.
- In production, `BETTER_AUTH_URL` must be the deployed HTTPS origin, and the secret must be a Worker secret. `cf deploy` refuses to build without `BETTER_AUTH_URL`, and the Worker refuses every request without a non-empty `BETTER_AUTH_SECRET`.
- `HYPERDRIVE_ID` only changes which Hyperdrive configuration the binding points at; leave it unset to use the approved ID.

### Setting values safely

1. Put the API token and database password only at a masked prompt or in the Cloudflare dashboard, never in a command line, a file or a chat.
2. Set the variable in your deployment environment, and the secret with `npx cf workers secrets update BETTER_AUTH_SECRET`, run by you in your own terminal, pasting the value at its hidden prompt.
3. Use a long random secret and keep it in a password manager.

> ⚠️ **Never commit** passwords, API tokens, connection strings, `.dev.vars` or `.env` files. They are git-ignored for a reason, and a connection string contains the database password.

## Authentication

**Operator-reported, 2026-12-20.** Not independently executed by OpenCode.

- Signup returned HTTP 200.
- Sign-in returned HTTP 200 and a session cookie.

The password, cookie and any token are deliberately not recorded.

## Claude Desktop MCP integration

**Operator-reported, 2026-12-20.** Not independently executed by OpenCode.

- The custom MCP connector showed **Connected** using OAuth.
- `whoami`: succeeded.
- `describe_schema`: succeeded; described 94 sales tables across the `sales`, `sales_2nf` and `staging` schemas.
- `list_company_members`: succeeded.
- All reported tool calls were read-only and made no data changes.

## Business-query results

**Operator-reported, 2026-12-20.** Not independently executed by OpenCode.

- `compare_designs`: succeeded; reported zero counts.
- `answer_business_question` with `monthly_revenue`: succeeded; returned zero rows.

Zero rows are an accurate empty result: the test company's dataset appears to hold no matching business rows. They do **not** indicate that database connectivity failed (the other database-backed calls succeeded in the same session).

## Rate-limiter implementation and verification

**Source-verified (C4.94).** Read-only review; no production requests were sent.

- Sign-in IP: 20 attempts / 600 seconds.
- Sign-in account: 10 attempts / 600 seconds.
- Signup IP: 5 attempts / 3600 seconds.
- Sign-in IP and account counters are updated atomically (one D1 batch/transaction).
- Counters are consumed before authentication, and a successful sign-in does not reset them.
- Keys are HMAC-derived, so no raw IP address or email address is stored.
- Exceeding a threshold returns a generic HTTP 429 with a `Retry-After` header.

The limiter is part of the deployed version above, but its threshold behavior has not been exercised in production.

## Outstanding verification

- Production rate-limiter threshold behavior has **not** been directly tested.
- No deliberate production lockout test has been authorized or performed.
- Zero business-query rows indicate an apparently empty test-company dataset, not a query failure.
- **Step 06 should not be labelled completely verified.** The deployed limiter's 429 behavior and the MCP OAuth flow under load remain unverified in production.

## Final status

- Deployed: yes (C4.83), version `dd95e9ca-…`, 100% traffic.
- Authentication and MCP connector use: operator-reported working on 2026-12-20.
- Rate limiter: implemented and source-verified; runtime threshold response unverified.
- Evidence still missing: a controlled production 429 test, and independent (non-operator) runtime checks.

## Reflection

To complete in your own words:

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
