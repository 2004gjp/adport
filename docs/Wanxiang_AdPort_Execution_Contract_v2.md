# Wanxiang AdPort execution contract v2

Status: accepted implementation contract

Fork baseline: `ynnickw/adport@99f91aedae000760744f8d96cbbb6e665b2ffedf`

Scope: one account, one plan, one unit, one keyword and one bid field until the
first controlled end-to-end write is proven.

## 1. Architectural decision

AdPort remains the control-plane skeleton. The fork retains its shared core,
CLI, MCP adapter, Provider Registry, Tool Registry, Policy Engine, two-step
preview/apply gate, append-only audit export and finding/recommendation model.

The existing `verify-chrome-v0.3.1` extension becomes a Wanxiang Browser Agent.
It keeps page navigation, route and identity recognition, current-value reads,
single-field editing, the existing save action and post-save readback. It does
not own plan rules, global monitoring, batch orchestration or final audit truth.

The target call chain is:

```text
AdPort Core
  -> packages/wanxiang
  -> localhost WebSocket Browser Bridge
  -> Wanxiang Browser Agent
  -> one.alimama.com
```

No second write entry point may bypass `ToolRegistry` and `PolicyEngine`.

## 2. Canonical identities

### operation_id

An `operation_id` identifies one user-approved logical modification. Its target
account, plan, unit, keyword, field, expected current value and target value are
immutable. Any business-parameter change requires a new preview and a new
operation.

Repeating an operation request queries the existing operation. It does not
create another logically equivalent modification.

### attempt_id

An `attempt_id` identifies one real execution attempt for an operation. The
same attempt must never trigger the platform write action twice. Progress and
terminal outcomes are idempotently returned for duplicate attempt messages.

An operation may receive a later attempt only when the preceding attempt is
proven `not_applied` before the earliest possible platform write boundary and
the preceding executor has exited or been fenced from further writes.

### apply_request_id

An `apply_request_id` identifies one caller request to execute an approved
operation. Network retransmission must reuse this id and returns the original
attempt. It must never be interpreted as a request to create a retry attempt.

A retry is explicit: it uses a new `apply_request_id` and supplies
`retry_of_attempt_id`. The control plane, not the Browser Agent, decides whether
the retry is allowed.

## 3. Immutable approved payload

The canonical operation hash includes at least:

- tool and provider;
- account id;
- plan/campaign id;
- unit/ad-group id;
- keyword id and normalized keyword text;
- field name;
- expected current value and observation identity;
- target value;
- policy-relevant deltas;
- any required account or page identity facts.

`pending_operation_id` remains AdPort's short-lived approval token. It is bound
to the canonical operation hash and expiry. The durable `operation_id` links
preview, apply requests, attempts, readback and audit. Implementations may
initially use the same UUID value for both only if the two concepts remain
separate in schema and lifecycle.

## 4. Execution result model

The core uses provider-neutral `ExecutionEvidence`; it must not require every
Provider to return browser-specific evidence. Wanxiang supplies
`BrowserEvidence`; API Providers may supply request/response or resource-id
evidence.

```ts
type ExecutionResult =
  | {
      status: "succeeded";
      applied: true;
      resourceIds: string[];
      evidence: ExecutionEvidence;
    }
  | {
      status: "conflict";
      applied: false;
      evidence: ExecutionEvidence;
    }
  | {
      status: "not_applied";
      applied: false;
      evidence: ExecutionEvidence;
    }
  | {
      status: "unknown";
      applied: null;
      evidence: ExecutionEvidence;
    };
```

Compatibility fields such as `resourceIds` remain available for successful API
Providers. `retryable` is not accepted as an authoritative Provider result. The
control plane derives retry eligibility from the Ledger, durable phase evidence
and executor fencing state.

The result propagates through the whole chain:

```text
ExecutionResult
  -> PolicyEngine.apply
  -> guardedWriteTool
  -> AuditEntry
  -> recommendation_apply / Finding state
  -> MCP and CLI output
```

Only `succeeded` may mark a recommendation `applied`. `unknown` becomes a
manual-review state and never automatically reopens a write path.

## 5. Retry matrix

| Previous attempt result | New attempt allowed | Required handling |
| --- | --- | --- |
| Proven `not_applied` before the write boundary | Only when all retry gates pass | Recheck identity, current value, authorization, policy and fencing |
| Crossed `save_intent`, later proven not applied | No | End the operation; a future change requires a new preview |
| `succeeded` | No | Return the existing result |
| `conflict` | No | Read again and create a new preview/operation |
| `unknown` | No | Read-only reconciliation or manual review |

Timeout, disconnection, lease expiry or absence of a `save_clicked` message do
not prove that no save occurred. A retry additionally requires proof that the
old executor cannot resume and write.

## 6. Durable pre-save barrier

`save_intent` is a persistent barrier before the earliest action that can cause
a platform write.

```text
verify page identity
  -> verify observed current value
  -> Browser Agent requests save permission
  -> control plane verifies operation, attempt, lease/fencing token and approval
  -> transactionally persist save_intent
  -> return a single-use save permit bound to the attempt and fencing token
  -> Browser Agent performs the existing platform write action
  -> independently read back the actual value
  -> settle the result and audit
```

The Browser Agent must not perform the write action until durable confirmation
of the barrier is received. Persisting `save_intent` after clicking save is a
contract violation.

The DOM integration must test for blur-save, enter-key submission, auto-submit
on input and any other action that can commit a value. The barrier belongs
before the earliest possible commit action, not mechanically before a button
named Save.

Existing selectors, input logic and click implementation are retained, but the
adapter may gain an awaitable before-save callback and phase-reporting seam.

## 7. Operation Ledger and fencing

The local runtime uses a SQLite-backed Operation Ledger, adapting the existing
Wanxiang controller's lease, phase and recovery behavior rather than treating
AdPort's JSON pending files as an execution ledger.

The claim transaction performs:

```text
verify approval and retry eligibility
  -> deduplicate apply_request_id
  -> create or return attempt_id
  -> allocate fencing_token
  -> acquire target/session execution ownership
  -> append claim event
  -> commit
```

The Browser Agent call occurs outside the database transaction. Every later
save-permit request must present the current fencing token. A recovered old
executor with an obsolete token cannot obtain permission to write.

Attempt result, operation state and database audit event settle in one
transaction. AdPort JSONL audit remains a retryable export/read model; failure
to append JSONL must not cause a Provider write to execute again.

An `unknown` result creates a target-scoped fence for the affected account,
plan, unit, keyword and field. A new operation id cannot bypass this fence. The
fence must not stop unrelated accounts, plans or targets.

## 8. Browser Bridge contract

The local WebSocket server listens only on `127.0.0.1`. The Manifest V3 service
worker initiates the connection. Installation/pairing produces a shared secret
stored with the Agent identity in `chrome.storage.local` and in the local
control-plane secret store.

Every command includes:

- `protocol_version`;
- `request_id` for transport correlation;
- `operation_id`;
- `attempt_id` when an attempt exists;
- `apply_request_id` for apply commands;
- `session_id` and `agent_id`;
- `expires_at`;
- canonical `payload_hash`;
- HMAC signature.

Commands, progress events and terminal results are schema-validated and signed.
The Bridge rejects expired, malformed, mismatched or replayed messages.

The Agent keeps two bounded durable tombstone sets:

- attempt tombstones prevent replay of the same execution attempt;
- operation tombstones prevent a terminal logical modification from executing
  again.

A proven pre-save `not_applied` seals only the old attempt, not the operation.
The Agent may store the shared secret, Agent identity, minimal safety receipts
and bounded tombstones. It must not store plans, rules, recommendations, global
business state or final audit truth.

WebSocket heartbeat may keep the MV3 worker active, but termination is always
assumed possible. Reconnection starts with authentication, capability exchange
and Ledger reconciliation. It never replays the last write command.

## 9. Keyword capability

AdPort core is extended with a `keyword` entity level. Query schemas, normalized
rows, rule-pack requirements and Provider capability declarations change
together. A rule pack declares the entity level and metrics it requires.

If Wanxiang cannot prove keyword report availability, it returns an explicit
capability-unavailable result. Empty arrays and zero metrics may not represent
an unsuccessful read.

The first slice supports:

- `listAccounts`;
- `listPlans`;
- `listKeywords`;
- `readKeyword`;
- `getKeywordReport`;
- the single guarded `wanxiang_update_keyword_bid` write tool;
- `readbackOperation`.

The public write tool follows the native AdPort pattern: omission of
`pending_operation_id` previews; supplying the same approved arguments plus the
token applies. Internal Provider methods may be named preview/apply, but no
separate public write route may bypass the guard.

The first closed loop must actively locate the approved account, plan, unit and
keyword. Requiring the user to pre-open the keyword detail page is not accepted
as completion of the new architecture.

## 10. Browser evidence

Raw Browser Agent evidence is retained for every attempt and linked by
`operation_id` and `attempt_id`. Evidence is structured and size-bounded; it
must not capture cookies, authorization headers, unrelated full DOM content or
other secrets.

At minimum it records:

- agent/session identity and protocol version;
- page URL identity facts and target identity;
- before value and observation timestamp/hash;
- ordered phases and their control-plane acknowledgements;
- save permit/fencing identity;
- platform-visible rejection information;
- post-save readback value or the reason it could not be proven;
- original signed Agent result and its digest.

Clicking a save control is never sufficient evidence of success.

## 11. Required tests

- expired `pending_operation_id` is rejected;
- changed parameters cannot use an old pending id;
- duplicate `apply_request_id` returns the original attempt;
- duplicate `attempt_id` cannot trigger a second save;
- concurrent apply requests atomically produce one eligible attempt;
- retry requires a new request id plus `retry_of_attempt_id`;
- pre-save proven `not_applied` can retry only after the old executor is fenced;
- current-value change returns `conflict` without overwriting;
- any uncertainty after the earliest write boundary returns `unknown`;
- `unknown` is never automatically retried;
- page identity mismatch causes no modification;
- stale fencing tokens cannot obtain a save permit;
- the durable `save_intent` barrier precedes every possible commit action;
- Agent restart does not replay a write;
- operation and attempt tombstones have the correct independent scopes;
- operation result and database audit settle atomically;
- JSONL export failure cannot re-execute the Provider;
- audit entries cannot be overwritten through the application interface;
- unsupported keyword reports fail explicitly;
- success requires independent post-save readback.

## 12. Delivery sequence

### PR0 — fixed baseline

Fork the pinned commit, retain `LICENSE`, add this derivative `NOTICE` and
modification record, preserve upstream verification evidence, and inspect the
existing browser save boundary. No real advertising action is permitted.

### PR1 — reliable execution contract

Implement the provider-neutral result chain, Operation Ledger, atomic claim,
request deduplication, attempts, fencing, durable pre-save barrier and
target-scoped unknown fence. Verify with simulated Providers, concurrency and
crash tests.

### PR2 — keyword and read capabilities

Add keyword entity support, capabilities, rule-pack requirements and Wanxiang
read contracts. Use redacted fixtures first; do not claim real platform reads.

### PR3 — Browser Bridge and existing Agent

Add signing, pairing, handshake, reconnect reconciliation, tombstones and phase
callbacks. Wrap the existing page read/write implementation. Complete simulated
fault tests; real pages remain read-only.

### PR4 — one-keyword controlled loop

Actively locate one approved keyword, read it, generate a finding, preview the
exact before/after change, obtain explicit human confirmation, apply once,
read back independently and append audit evidence. Stop after this one proven
loop. Full-plan scanning and unattended changes remain out of scope.

## 13. Real-account authorization gate

Tests, fixtures and read-only platform inspection do not authorize a real
change. Before PR4 writes, the UI/CLI must display the exact account, plan,
unit, keyword, current bid and target bid. A separate explicit confirmation is
required for that concrete change. Login, password, SMS, captcha and platform
risk controls remain user actions.
