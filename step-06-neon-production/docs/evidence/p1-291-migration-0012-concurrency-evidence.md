# Migration 0012 concurrency evidence (P1.291)

## 1. Purpose and scope

This report records the validation of Migration 0012's case-source lock change: whether two competing PostgreSQL sessions serialize correctly when one holds the `review_case_state` row lock through the `review_case_sources` insert guard. It consolidates the design, implementation, disposable-database run and post-test audit.

Evidence is separated by kind:

- **Source review:** read-only inspection of migrations, tests and harness code (P1.275-P1.284).
- **Migration verification:** read-only database and ledger inspection (P1.287-P1.288).
- **Runtime test evidence:** the concurrency harness run, as reported by the operator (P1.289).
- **Post-test read-only audit:** inspection of persisted rows after the run (P1.290).

The experiment validates serialization under Migration 0012. It does **not** experimentally prove that the earlier 0011 `FOR SHARE` implementation deadlocked.

## 2. Migration 0012 changes relevant to lock serialization

File: `db/migrations/0012_identity_review_integrity_alias_and_lock.sql`.

- `identity.assert_case_sources_case_open()` is replaced in place. Its state-row lookup changes from `FOR SHARE` to `FOR NO KEY UPDATE`. The lookup still matches both `org_id` and `case_id`, still rejects a missing state row, and still allows only `pending` and `in_review`.
- `identity.assert_decision_integrity()` is replaced with unambiguous aliases: `prev_source`/`next_source` and `prev_case`/`next_case` instead of `old`/`neu` (which collided with the PL/pgSQL `OLD` record).
- PUBLIC EXECUTE is re-revoked on both functions.

Rationale: a transaction that inserts a source (`FOR SHARE` before 0012) and later updates the case state must upgrade to `FOR NO KEY UPDATE`. Two such transactions could each hold `FOR SHARE` and each wait for the other's upgrade, producing a deadlock. Taking `FOR NO KEY UPDATE` up front serializes source inserters per case and removes the upgrade cycle.

## 3. Disposable test environment

| Item | Value | Verification |
| --- | --- | --- |
| Neon project ID | `gentle-wave-30714092` | Operator-confirmed |
| Branch | `disposable-0012-concurrency` | Operator-confirmed |
| Branch ID | `br-restless-term-biifh7li` | Operator-confirmed |
| Parent branch | `br-nameless-sea-bik0m2e4` (`step-05`) | Operator-confirmed |
| Database | `review_0012_concurrency` | Verified with `current_database()` |

**Branch identity is operator-confirmed.** PostgreSQL reports only the database name and cannot prove the Neon branch ID.

## 4. Migration ledger and checksum verification

After applying `0001`-`0012`:

- 12 ledger rows, exactly `0001`-`0012` in order.
- All 12 SHA-256 checksums matched independently computed local migration-file checksums.
- 0 duplicates, 0 missing, 0 unexpected, no migration after `0012`.

The same ledger check passed again during the post-test audit.

## 5. Two-session concurrency sequence

Executed by `scripts/harness/run-0012-concurrency.ts` against the disposable database:

1. Committed setup: one review case with a `pending` state row, two staging lines and two customer sources.
2. **Session A:** `BEGIN`; insert case source A, which takes `FOR NO KEY UPDATE` on the state row through the real trigger; insert a `no_merge` reservation, decision and decision case; update the state to `no_merge` with that effective decision (same lock, no upgrade wait).
3. **Session B:** `BEGIN`; start a competing case-source insert without awaiting it (with an immediate no-op rejection handler attached, retaining the original promise).
4. **Observation:** bounded polling of `pg_stat_activity` confirmed B was `active`, waiting with `wait_event_type = 'Lock'`, running the expected `INSERT INTO identity.review_case_sources` statement.
5. **A** confirmed B was still waiting, then `ROLLBACK` (releasing the lock).
6. B's original insert promise resolved successfully.
7. **B** updated `review_case_state.version`.
8. **B** rolled back.

Reported harness result: `concurrency check passed: B waited, A updated, A released, B completed` (exit code 0).

## 6. Cleanup and post-test audit

- Both transactions were rolled back and both clients closed; the harness exited 0, which requires every assertion and cleanup step to succeed.
- Committed fixture rows remain (append-only triggers prevent deleting them); the branch must be discarded after evidence review.
- Post-test read-only audit (P1.290) found one fixture organization, `review-concurrency-1797452547525-807658`, case `1`.
- Case state after the run: `pending`, version `0` - consistent with A's `no_merge` update being rolled back.
- Persisted counts: 2 `identity_sources`, 2 `staging.sales_lines`; 0 case sources, guards, decisions, idempotency keys, decision cases, residuals and resolutions. The decision and idempotency records are **absent as expected**, because both test transactions rolled back.
- No unexpected fixture rows or state changes were found.

## 7. Evidence limitations

- No retained stdout or runtime-identifier artifact was inspected; fixture identifiers were discovered from the database in P1.290, not from harness output.
- The lock-wait observations rest on the P1.289 operator report and the harness's exit-0 assertions; P1.290 could not reconstruct them from persisted rows.
- The experiment proves serialization under 0012; it does not prove a deadlock under 0011.
- Branch identity is operator-confirmed.
- The harness's unit-test coverage does not include the concurrency sequence itself.

## 8. Exact commands and reported exit codes

Read-only preflight and dry run (P1.287):

```powershell
node --env-file-if-exists=.env.concurrency.migrations scripts/migrate.ts --target development --through 0012 --dry-run
```

Exit code: 0 (planned exactly `0001`-`0012`).

Apply migrations to the disposable database (P1.288):

```powershell
node --env-file-if-exists=.env.concurrency.migrations scripts/migrate.ts --target development --through 0012 --yes
```

Exit code: 0.

Run the concurrency harness (P1.289):

```powershell
node scripts/harness/run-0012-concurrency.ts --confirmed-project gentle-wave-30714092 --confirmed-branch br-restless-term-biifh7li --confirmed-database review_0012_concurrency
```

Exit code: 0.

Deviation: the authorized command included `--env-file-if-exists=.env.concurrency.migrations`. The harness reads that file itself and rejects ambient `DATABASE_URL*` variables, so the Node flag was omitted to avoid an `ENV_CONFLICT` failure; no safety check was bypassed. `--target development` now selects `DATABASE_URL_STEP06_DEVELOPMENT`, and the runner verifies that the connection is the Step 06 development Neon branch before migrating. The commands above therefore need that variable (rather than the older `DATABASE_URL`) in the local `.env.concurrency.migrations` environment; the recorded results are unchanged.

## 9. Final verdict and follow-up

**Verdict: PASS for the 0012 serialization check, with documented limitations.** Session B was observed waiting on A's lock and completed after A released it, with no deadlock or lock timeout reported.

Follow-ups:

- Add unit tests for the concurrency harness helpers in a later authorized phase.
- Optionally cross-check the wait against `pg_locks`/A's transaction ID at runtime.
- Discard the `disposable-0012-concurrency` branch after evidence review (it remains preserved for now).
- Keep the separate, existing 0012 integration-suite evidence distinct from this concurrency evidence.
