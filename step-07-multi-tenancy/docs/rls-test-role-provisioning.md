# Provisioning the restricted RLS test role

This runbook is for the local operator only. It sets up `step07_rls_test`, the
restricted PostgreSQL role the RLS integration suite uses, in the local test
database `learn_mcp_step07_test`.

The script it runs is `scripts/provision-rls-test-role.sql`. It grants the
minimum privileges, verifies the result, and never handles a password.

Do not run this against Neon or any remote database, and do not run it from an
agent. Run it yourself, in your own terminal, against your local PostgreSQL 17
server on `127.0.0.1:55432`.

## 1. Preconditions

- Windows machine with the local PostgreSQL 17 instance used in the earlier
  phases (`127.0.0.1:55432`).
- The database `learn_mcp_step07_test` exists, all migrations (including the
  RLS migrations `0022` to `0025`) are applied, and `step07_owner` owns the
  database, the four schemas, the twenty-eight allowlisted tables and the
  `staging.flat_sales` sequence.
- `step07_owner` can create roles (or `step07_rls_test` already exists). If it
  cannot and the role is missing, ask a cluster administrator to create it
  deliberately; the script stops with that message instead of guessing.
- The Step 07 folder is your working directory:
  `F:\GitHub\learn-mcp\step-07-multi-tenancy`.
- `psql` from the PostgreSQL 17 installation. If it is not on `PATH`, use its
  full path, for example `"C:\Program Files\PostgreSQL\17\bin\psql.exe"`.

## 2. Start the local PostgreSQL server

Use the same local instance as in earlier phases; this runbook does not change
its configuration. Start only the dedicated Step 07 instance (the one that
serves port `55432`), not a shared cluster.

PowerShell, if it runs as a Windows service (substitute your service name):

```powershell
Get-Service -Name 'postgresql*'
Start-Service -Name 'postgresql-x64-17'
```

PowerShell, if you start it with `pg_ctl`:

```powershell
& "C:\Program Files\PostgreSQL\17\bin\pg_ctl.exe" -D "C:\path\to\your\data" start
```

Check that the port is listening before you connect:

```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 55432
```

## 3. Connect privately as the owner

Run this in your own terminal. Let `psql` prompt for the password; never put the
password on the command line, in an environment variable, in a file, or in a
message to OpenCode.

```powershell
& "C:\Program Files\PostgreSQL\17\bin\psql.exe" -X -h 127.0.0.1 -p 55432 -U step07_owner -d learn_mcp_step07_test
```

If the connection succeeds you will see the `psql` prompt
`learn_mcp_step07_test=>`.

`-X` makes `psql` ignore your user `.psqlrc`, so local psql settings cannot
change how this procedure behaves.

## 4. Run the provisioning script

From the Step 07 folder, in a second PowerShell window:

```powershell
& "C:\Program Files\PostgreSQL\17\bin\psql.exe" -X -h 127.0.0.1 -p 55432 -U step07_owner -d learn_mcp_step07_test -v ON_ERROR_STOP=1 -f scripts\provision-rls-test-role.sql
```

The script is one transaction. It first refuses to run unless it is the local
Step 07 test database, reached as `step07_owner` on `127.0.0.1:55432`; then it
creates or verifies the role, revokes only this role's out-of-scope direct
grants, grants the minimum, verifies everything and commits. On any error
`ON_ERROR_STOP` makes `psql` exit and the open transaction is rolled back when
the session ends, so nothing is half-applied.

The current version of the script covers the twenty-eight-table allowlist
documented below and the four reviewed `EXECUTE` grants. **This version has not
been executed as part of writing this runbook.** Running it is your action, in
your own terminal; an agent never runs it.

## 5. Set the role password privately

The script never sets a password. In the interactive `psql` session from step 3
(connected as `step07_owner`), run the `psql` meta-command:

```text
\password step07_rls_test
```

`psql` asks twice for the password without echoing it, hashes it locally, and
sends only the hash to the server. Nothing is written to the script, to the
shell history, or to a file. If you are connected as the role itself, the same
command sets its own password.

Run it right after step 4: until then the role has no password at all.

PostgreSQL 16 and later: changing another role's password needs `CREATEROLE`
plus `ADMIN OPTION` on that role. A role gets `ADMIN OPTION` on roles it
creates, so this works when `step07_owner` created `step07_rls_test`. If the
role already existed and `\password` is refused, the safe fallback is to ask a
cluster administrator who has `ADMIN OPTION` on `step07_rls_test` to run
`\password step07_rls_test` in their own terminal. Never share the password, put
it in a file, or paste it into a chat.

## 6. Why the password stays private

- `\password` is a `psql` meta-command: it is not SQL, it is not logged by the
  server, and it does not appear in PowerShell history.
- The runbook and the script contain no password, no connection string and no
  token. Do not add one.
- Never paste a password into OpenCode, a chat, an issue, a report or an
  environment file, and do not use `PGPASSWORD` or a `.pgpass` file you did not
  create yourself.

## 7. Verify the result

Read the `NOTICE` lines printed by the script:

- `Preconditions passed: learn_mcp_step07_test on 127.0.0.1:55432 as step07_owner`
- `Role step07_rls_test ...` (created, or already correct)
- `Postconditions passed: role step07_rls_test is restricted, owns nothing, ...`
- `Inherited through PUBLIC (not direct grants): TEMPORARY ... , USAGE on schema public ...`

The last line documents privileges that come from PostgreSQL's default PUBLIC
grants, not from anything granted to the role directly. They are expected and
are not changed by this script.

Optional read-only checks in `psql` (they show no secrets):

```sql
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
FROM pg_roles WHERE rolname = 'step07_rls_test';

SELECT table_schema, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'step07_rls_test'
ORDER BY table_schema, table_name, privilege_type;

SELECT p.oid::regprocedure AS function, acl.privilege_type
FROM pg_proc p
CROSS JOIN LATERAL aclexplode(p.proacl) acl
WHERE acl.grantee = 'step07_rls_test'::regrole
ORDER BY 1;
```

Expected: `LOGIN`, no superuser, no bypass RLS, no createdb, no createrole, no
replication.

### The exact allowlist

- `CONNECT` on `learn_mcp_step07_test`.
- `USAGE` on the schemas `staging`, `sales_2nf`, `identity` and `sales`.
- `SELECT, INSERT, UPDATE, DELETE` on exactly these listed tables: the allowlist contains exactly twenty-eight tables.
  - `staging.flat_sales`
  - `staging.sales_lines`
  - `staging.sales_line_products`
  - `sales_2nf.order_headers`
  - `sales_2nf.order_lines`
  - `sales_2nf.product_catalog`
  - `sales_2nf.line_products`
  - `identity.customers`
  - `identity.identity_sources`
  - `identity.idempotency_keys`
  - `identity.review_case_state`
  - `identity.review_case_sources`
  - `identity.review_decisions`
  - `identity.review_decision_sources`
  - `identity.review_decision_cases`
  - `identity.customer_resolutions`
  - `identity.review_open_case_sources`
  - `identity.review_decision_residuals`
  - `identity.review_cases`
  - `identity.review_case_events`
  - `sales.customers`
  - `sales.orders`
  - `sales.source_line_registry`
  - `sales.order_items`
  - `sales.unallocated_order_lines`
  - `sales.idempotency_keys`
  - `sales.categories`
  - `sales.products`
- `USAGE` on the `staging.flat_sales.row_id` sequence.
- `EXECUTE` on exactly four functions: `identity.assert_tenant_context(text)`,
  `sales.check_source_line_disposition(text, bigint)`,
  `identity.assert_partial_for_org(text)` and
  `identity.assert_open_case_guard_for_org(text)`.

`staging.sales_line_products` is the child of `staging.sales_lines` through
`(org_id, line_id)`. `sales_2nf.order_lines` is the child of
`sales_2nf.order_headers` and `staging.sales_lines`, and
`sales_2nf.line_products` is the child of `sales_2nf.order_lines` and
`sales_2nf.product_catalog`. Each receives exactly the four DML privileges
above and nothing else: no sequence, function, schema or ownership grant is
added for them. Their integration tests
(`test/migrations/rls-sales-line-products.integration.test.ts` and
`test/migrations/rls-2nf-order-lines-line-products.integration.test.ts`) seed
their parents and run every case in a rollback-safe transaction; they never
force deferred constraints, so the disposition validators are not exercised.
`sales.orders` is covered by
`test/migrations/rls-sales-orders.integration.test.ts`, which seeds a customer
per tenant, never updates the immutable `origin` column, and is rollback-safe
too. `sales.source_line_registry` is covered by
`test/migrations/rls-source-line-registry.integration.test.ts`: it seeds
staging lines, tests RLS isolation only, and never forces its deferred
disposition or tenant-context triggers. `sales.order_items` and
`sales.unallocated_order_lines` are covered by
`test/migrations/rls-sales-order-items-unallocated.integration.test.ts`, which
seeds orders, products, staging lines and registry rows, and likewise tests RLS
isolation only. `sales.idempotency_keys` is covered by
`test/migrations/rls-sales-idempotency.integration.test.ts` with bespoke cases:
its immediate guard rejects deletes and org changes with `23514` before RLS,
and its deferred final-state validation is not forced.
`test/migrations/rls-identity-cases-events.integration.test.ts` covers
`identity.review_cases` and `identity.review_case_events`: INSERT and SELECT
isolation, with own UPDATE/DELETE rejected as append-only history.
`identity.identity_sources` is covered by
`test/migrations/rls-identity-sources.integration.test.ts`: SELECT/INSERT
isolation, with own UPDATE/DELETE and org changes rejected as immutable
evidence. `identity.idempotency_keys` is covered by
`test/migrations/rls-identity-idempotency.integration.test.ts` with bespoke
cases: its immediate guard rejects deletes and org changes with `23514` before
RLS, and its deferred final-state validation is not forced.
`identity.review_case_state` is covered by
`test/migrations/rls-identity-review-case-state.integration.test.ts`: RLS
isolation only, with no own DELETE test and no forced deferred validators.
`identity.review_case_sources` is covered by
`test/migrations/rls-identity-review-case-sources.integration.test.ts`: the
foreign INSERT is rejected by its immediate open-case trigger with `23514`,
and the deferred partial/open-guard/tenant validators are not forced.
`identity.review_decisions` is covered by
`test/migrations/rls-identity-review-decisions.integration.test.ts`: foreign
INSERT is rejected by RLS with `42501`, own UPDATE/DELETE and org changes by
the append-only trigger with `23514`, and the deferred decision validators are
not forced. `identity.review_decision_sources` is covered by
`test/migrations/rls-identity-review-decision-sources.integration.test.ts`:
foreign INSERT is rejected by its immediate reservation trigger with `23514`
(not direct RLS), own UPDATE/DELETE and org changes by the append-only trigger,
and the parent decision's deferred validators are not forced.
`identity.review_decision_cases` is covered by
`test/migrations/rls-identity-review-decision-cases.integration.test.ts` with
the same shape, leaving `review_partial_from_decision_cases` unforced.
`identity.customer_resolutions` is covered by
`test/migrations/rls-identity-customer-resolutions.integration.test.ts` with
the shared isolation matrix; its not-superseded trigger, tenant-context guard
and deferred customer foreign key are not forced.
`identity.review_open_case_sources` is covered by
`test/migrations/rls-identity-open-case-sources.integration.test.ts` with the
same matrix; its own DELETE is only rollback-valid, and the
partial/open-guard/tenant validators are not forced.
`identity.review_decision_residuals` is covered by
`test/migrations/rls-identity-review-decision-residuals.integration.test.ts`
with bespoke append-only cases: own UPDATE/DELETE and org changes are rejected
with `23514`, and `review_partial_from_residuals` and the tenant-context guard
are not forced.

### Why the function grants are shaped this way

- **`identity.assert_commit_tenant_context()` needs no direct grant.** It is a
  trigger function. PostgreSQL fires it for the role that caused the trigger
  without checking `EXECUTE` on the trigger function itself, so granting it
  would widen the role for no reason.
- **`identity.assert_tenant_context(text)` is granted** because
  `assert_commit_tenant_context()` calls it as a nested function, and the nested
  call runs as the invoking user (both are `SECURITY INVOKER`). Without the
  grant the guard fails with `42501` instead of its intended `23514`.
- **`sales.check_source_line_disposition(text, bigint)` is granted** for the
  forced deferred-disposition tests. The disposition trigger functions
  (`assert_source_line_disposition`, `assert_staging_line_disposition`) call it
  as a nested function, and that call runs as the invoking user
  (`SECURITY INVOKER`). The trigger functions themselves still need no grant.
  The function reads seven tables (`staging.sales_line_products`,
  `sales_2nf.order_lines`, `sales_2nf.line_products`, `sales.products`,
  `sales.source_line_registry`, `sales.order_items`,
  `sales.unallocated_order_lines`); all seven are already allowlisted with
  DML, so no table privilege is added. Its reads remain filtered by RLS.
- **No sequence privilege is added** for the disposition tests: every key they
  use is supplied by the caller.
- **`identity.assert_partial_for_org(text)` and
  `identity.assert_open_case_guard_for_org(text)` are granted** for the forced
  case-state validators. `assert_partial_confirmation()` and
  `assert_open_case_guard()` call them as nested functions, and those calls run
  as the invoking user. The trigger functions themselves still need no grant.
  Both helpers read only allowlisted identity tables, whose reads remain
  filtered by RLS.
- **`staging.sales_lines.line_id` and `staging.sales_line_products` need no
  sequence privilege.** Neither has a default or a sequence: the caller
  supplies the values, and the child points at its parent through
  `(org_id, line_id)`. Only `staging.flat_sales.row_id`, which is `BIGSERIAL`,
  needs `USAGE` on its sequence.

Until the script has been run with these grants, the deferred guard tests would
observe `42501` (permission denied for function) rather than `23514`.

### What this runbook does and does not prove

Keep these three claims separate:

| Claim | Current evidence |
|---|---|
| The 28 tenant tables are covered by RLS | `db/migrations/0022_tenant_row_level_security.sql` enables and forces RLS and creates one `tenant_isolation` policy for each of 28 tables; `test/migrations/rls-migration.source.test.ts` asserts exactly 28. This is migration/source coverage, not a live run. |
| The restricted test role is provisioned | The script and the allowlist above define it. The current script version has not been executed; the operator must run it and set the password privately. |
| Live PostgreSQL isolation tests pass | The `test/migrations/rls-*.integration.test.ts` files need local PostgreSQL 17 and the provisioned role. No 28/28 live-pass result is recorded in this runbook. Record a dated run of the actual suite before claiming it. |

A source test proves what the SQL says. Only an executed integration run proves
what PostgreSQL does.

## 8. Stop PostgreSQL safely

Only when you are done, and never while another local test is running. First
confirm that the instance you are about to stop is the dedicated Step 07
instance on port `55432`, not another local cluster:

```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 55432
```

Then stop only that instance's data directory with `pg_ctl` (use the data
directory of the instance you started in step 2):

```powershell
& "C:\Program Files\PostgreSQL\17\bin\pg_ctl.exe" -D "C:\path\to\step07\data" stop -m fast
```

Do not stop a shared Windows PostgreSQL service: that stops every database on
the cluster for every other user of the machine.

## 9. Failure handling

When the script raises an exception:

1. Read the message. It names the failing check (database, server address,
   owner, missing schema/table/sequence, RLS not enabled, role attributes,
   memberships, a missing or unexpected grant) and never prints a URL or a
   secret.
2. The script runs in one transaction, so no change is committed. If you ran it
   with `psql -f`, the session exits and the server rolls the transaction back.
   If you ran it interactively with `\i`, `ON_ERROR_STOP` only stops the file:
   the transaction is aborted but stays open until you run `ROLLBACK` or exit
   the session (`COMMIT` in that state acts as a rollback and cannot commit).
3. Do not drop the role and do not run broad `REVOKE` statements in response.
4. If a precondition failed, fix the environment (start the right server,
   connect as `step07_owner`, apply the migrations) and run the script again.
5. If a role attribute or membership is wrong, decide deliberately what the
   role should be, change it by hand, and rerun the script so it can verify the
   result.
6. If a grant on an object outside the owner's control cannot be removed, ask
   the object's owner or a cluster administrator; the script does not attempt
   unauthorized changes.

## 10. Reporting completion

Report only: the date, that the script completed (preconditions and
postconditions passed), and anything you had to change by hand. Do not include
the password, the connection string, host credentials or the contents of any
environment file, and do not copy `psql` output that contains them.
