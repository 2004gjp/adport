# Reliable execution contract (PR1)

This fork replaces AdPort's former boolean-only write result with a durable,
provider-neutral execution contract. This PR does not add Wanxiang selectors,
connect a browser, or perform a real advertising write.

## Identity and replay

- `operation_id` identifies the immutable approved operation.
- `attempt_id` identifies one execution attempt.
- `apply_request_id` identifies one caller request. Replaying it returns the
  existing attempt progress or result without invoking the Provider again.
- An explicit retry uses a new `apply_request_id` and names
  `retry_of_attempt_id`. It is admitted only after the previous attempt is
  durably `not_applied`, did not cross the write-intent barrier, and its
  executor is exited or fenced.

Changing any operation argument changes the canonical operation hash and
invalidates the approval. Reusing an `apply_request_id` with another approval
is rejected.

## Result propagation

`WriteResult` is now a discriminated union:

- `succeeded` (`applied: true`);
- `conflict` (`applied: false`);
- `not_applied` (`applied: false`);
- `unknown` (`applied: null`).

Every result contains generic `ExecutionEvidence`. Evidence is limited to 256
KiB and rejects common secret-bearing fields before persistence. Only
`succeeded` marks a finding as `applied`; `unknown` changes it to
`manual_review`.

The result and identities propagate through `PolicyEngine`, guarded tools,
JSONL/Postgres audit, recommendation tools, MCP and CLI output.

## Durable write barrier

The Policy Engine supplies each Provider with an attempt-scoped execution
context. Before the earliest possible platform write, the Provider must await
`beforeWrite(evidence)`. The ledger persists `write_intent` and returns a
permit bound to the current fencing token. A Provider response claiming
`succeeded` without this durable intent is downgraded to `unknown`.

All existing API Providers now request this permit immediately before their
platform mutation call. Wanxiang will place the same barrier before the first
state-changing browser action, not merely before a visible Save button.

## Authoritative ledgers

Local runtimes use `operations.sqlite` under `ADPORT_HOME`; the SQLite module is
loaded lazily so hosted builds do not evaluate it. AdPort Cloud injects a
tenant-scoped Postgres implementation and migration
`20260830123000_reliable_execution_ledger.sql`.

Both implementations provide:

- atomic attempt claim and request deduplication;
- monotonic fencing tokens and renewable attempt leases;
- durable write permits;
- append-only ledger events;
- atomic result settlement;
- lease recovery to `not_applied` before the barrier or `unknown` after it;
- target-scoped UNKNOWN fences.

The ledger is authoritative. JSONL or presentation-audit export failure after
settlement does not turn a completed platform call into a retryable write.

## Public tool fields

Guarded writes now return `operation_id`, `attempt_id` and
`apply_request_id`. They accept optional `apply_request_id` and
`retry_of_attempt_id`; omission on the first apply uses a stable legacy request
id derived from `pending_operation_id` for backwards-compatible replay safety.

Provider tools may declare a stable `targetKey` builder. The Wanxiang keyword
tool will use account, plan, unit, keyword and field identity so UNKNOWN does
not stop unrelated targets.

## Verified failure cases

The core test suite covers duplicate and concurrent request replay, parameter
mismatch, explicit retry gates, stale fencing tokens, lease expiry before and
after write intent, durable barrier enforcement, UNKNOWN quarantine, audit
append-only behavior, audit-export failure, evidence secret rejection, exact
approval expiry and recommendation manual review.
