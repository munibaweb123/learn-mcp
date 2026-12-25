# Step 07 production cutover checklist

These are future operator actions. Run one command at a time from Step 07 in PowerShell with separate production approval. Stop on a nonzero exit, unexpected target, missing result or discrepancy. The installed cf CLI defaults to remote for these commands. Never use local rehearsal identifiers.

## Prepare and freeze

- [ ] Use the approved Step 07 account, production environment and recovery points for D1 and both Neon branches. Retain the previous Worker version. Load AUTH_DB_ID in the shell and STEP07_AUTH_D1_DATABASE=learn-mcp-step-07-auth. Keep the approved operator URLs and identity pins in the ignored .env.migrations. Required names include DATABASE_URL_STEP07_PRODUCTION and DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_1, EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_1 and EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1. Never put credentials on the command line. Use real approved Worker bindings and HTTPS origin for release. Discard local builds.
- [ ] Carry forward the completed preflight for D1 0001–0007 and both Neon targets 0001–0025. Expected changes are D1 0008 and Neon 0026 only. A changed release artifact or target invalidates that evidence.
- [ ] Pause provisioning, registry edits, invitations and settings writes at ingress and in operator processes. Drain outstanding writes including background retries. The CLI warns of possible brief D1 interruption during DDL. Schedule a window, keep reads available and retry transient read failures. Do not automatically replay writes.
- [ ] Install **one file in one migration batch** with its own fresh ledger. Use the same ledger for removal. These two directories must stay separate. Never apply their parent recursively. Accept only install.sql.

~~~powershell
npx cf d1 migrations apply $env:AUTH_DB_ID --dir scripts/cutover/install --table release_7ld2
npx cf d1 query $env:AUTH_DB_ID --sql "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name GLOB 'cutover_*' ORDER BY name"
~~~

- [ ] Compare all six definitions with install.sql. No missing or extra guards. Registry writes and organization updates/deletes are frozen, including unregistered organizations. Inserts allow only fresh, unregistered organizations with default settings so personal signup can proceed. ID, slug, personal-owner and rowid collisions abort before implicit replacement. Keep new tenant activation paused. An earlier write may have committed before installation. Take the settings snapshot only after the freeze is verified. Late conflicting writes abort and require a fresh read after release.
- [ ] Apply the permanent D1 migration separately. Accept only 0008_company_membership_guards.sql. A uniqueness failure requires reviewed remediation. Never auto-merge members or pending invitations.

~~~powershell
npx cf d1 migrations apply $env:AUTH_DB_ID --dir migrations
npx cf d1 query $env:AUTH_DB_ID --sql "SELECT name FROM d1_migrations ORDER BY id"
~~~

## Migrate and verify

- [ ] Expect exactly 0001–0008 in the main D1 ledger. Run the all-tenant production script. Its package expansion is shown for review. Execute only the npm command. It passes both confirmations, with no additional npm arguments.

~~~powershell
npm run db:migrate:all
# node --env-file-if-exists=.env.migrations scripts/migrate-all-tenants.ts --target production --yes --confirm-production
~~~

- [ ] Require success for HYPERDRIVE and HYPERDRIVE_ENT_1. The runner includes shared and active dedicated targets. Stop if discovery changes. Handle any provisioning-only dedicated branch separately before initialization.
- [ ] In each approved Neon SQL console run [verify-rls.sql](../scripts/cutover/verify-rls.sql) and [verify-access.sql](../scripts/cutover/verify-access.sql). Expect zero policy differences and one access row with all three flags true. The first checks the exact 28 tenant_isolation policies plus sales.company_settings tenant_settings, enabled and forced RLS, PERMISSIVE, command ALL, roles {public}, and identical USING and WITH CHECK expressions `(org_id = current_setting('app.tenant_id'::text, true))`. The second checks the ledger and 0026 checksum, restricted mcp_connector role and effective settings grants. It may select org_id and four settings and update only those four settings. No updated_at access. Never grant ownership or BYPASSRLS.
- [ ] Preview, review missing rows and resolve divergence before applying. Require reconciliation with zero missing or unexplained differences across active and provisioning companies. Defaults are January 1 and zero. Existing Neon rows are never overwritten.

~~~powershell
node --env-file-if-exists=.env.migrations scripts/company-settings.ts --preview
node --env-file-if-exists=.env.migrations scripts/company-settings.ts --apply --confirm-production
node --env-file-if-exists=.env.migrations scripts/company-settings.ts --reconcile
~~~

## Switch and remove

- [ ] With writes still paused, deploy the reviewed Worker using `npm run deploy` only after release approval. Route all traffic to it and drain old requests and retries. Confirm no old version, route or operator can write legacy settings. Invalidate affected settings keys and allow the five-minute TTL plus propagation after the last legacy cache fill. Compare fresh reads with Neon.
- [ ] Verify sign-in, OAuth, company selection, sales and settings reads on both tiers. Test isolation, company membership listing and invalid reference rejection with authorized test identities. Verify membership removal and settings writes only in a controlled approved test window. Keep registry changes blocked until both tiers pass.
- [ ] Remove only the six temporary triggers in one migration batch. Accept only remove.sql. Confirm zero remaining cutover triggers and both entries in the release ledger. Resume paused operations and monitor refusals and errors.

~~~powershell
npx cf d1 migrations apply $env:AUTH_DB_ID --dir scripts/cutover/remove --table release_7ld2
npx cf d1 query $env:AUTH_DB_ID --sql "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'cutover_*'"
npx cf d1 query $env:AUTH_DB_ID --sql "SELECT name FROM release_7ld2 ORDER BY id"
~~~

## Failure recovery

- A timeout has unknown outcome. Inspect the ledger and trigger definitions before retrying. A failed batch should leave the prior complete state. A partial or mismatched state requires maintenance mode and investigation. Never drop individual guards, edit ledger rows or use IF EXISTS to hide drift. A completed ledger cannot reinstall guards. Use a new reviewed release ledger for another cycle.
- D1, Neon targets and per-company inserts commit independently. Leave guards in place on failure. Resolve the failing target, then resume the checksum-checked all-tenant runner. After interrupted initialization run --reconcile first. Exit 1 means failure or missing rows, exit 2 means divergence. Investigate before retrying missing inserts. Never copy stale D1 over Neon.
- If the Worker fails, keep writes paused and prefer a forward fix. Before any Neon settings writes, reverting traffic to a compatible previous Worker requires verifying source parity and D1 compatibility, draining the failed version and removing guards only after an approved abort. After Neon writes, reverting to legacy writes risks data loss. Keep Neon authoritative and require reviewed reconciliation before rollback. If removal fails, leave the freeze in effect and retry only after inspecting state.

Local rehearsal used the same migration directories with --local and isolated --persist-to. A deliberately failing final statement rolled back both install and removal in separate trials. Local cf d1 query has no local endpoint in this installation. Worker D1 tests independently inspected trigger counts and write refusals. No production execution is implied.
