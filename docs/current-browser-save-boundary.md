# Current Wanxiang browser save-boundary inspection

Source inspected:
`F:\Documents_Archive\taobao\work\verify-chrome-v0.3.1\modules\current-page-keyword-adapter.js`

This inspection is read-only. No browser action or advertising write was
performed.

## Existing ordered behavior

The current `executeTarget` path performs:

1. require a task id and controller permit;
2. locate exactly one keyword row;
3. compare campaign, unit, target id and current value;
4. report `identity_verified` and `pre_read_verified`;
5. open the unique editor;
6. select manual bidding when necessary;
7. set the input value and dispatch `input` and `change` events;
8. locate one enabled save control;
9. await `onPhase("save_intent")`;
10. click the save control;
11. await `onPhase("save_clicked")`;
12. independently re-find and read the target row;
13. require the dialog to close and the row value to equal the target before
    returning `succeeded`.

The implementation already awaits `save_intent` before `save.click()`. The
existing controller phase call persists progress, but it is not yet a
single-use save permit bound to `operation_id`, `attempt_id` and a fencing
token.

## Earliest possible write boundary

The adapter currently dispatches `input` and `change` before `save_intent`.
It may also click the manual-bid control before the barrier. Source inspection
alone cannot prove that Wanxiang never auto-submits on these events or on a
subsequent blur.

Therefore PR1/PR3 must initially place the durable save-permit barrier before
`setDialogBid`, which is the earliest state-changing page action in the current
path. It may be moved later only after controlled browser/network evidence
proves that input, change, manual-mode selection and blur cannot persist the
platform value.

Opening the editor is retained before the barrier only if read-only inspection
proves that it cannot itself submit a change.

## Required adapter seam

The selectors, native input setter and save click implementation remain intact.
`executeTarget` gains an awaitable callback conceptually equivalent to:

```text
beforePlatformMutation({
  pageIdentity,
  targetIdentity,
  observedBefore,
  requestedAfter,
  operationId,
  attemptId,
  fencingToken
}) -> singleUseSavePermit
```

No input/change/click action that can affect the platform may occur unless the
callback returns a permit bound to the active attempt and fencing token.

## Existing result evidence retained

- exact target-row uniqueness;
- page and row identity checks;
- before-value conflict detection;
- unique editor and save-control checks;
- explicit platform rejection text plus unchanged readback;
- row re-resolution after page redraw;
- target-value readback as the success condition;
- verification timeout becoming an unknown remote state;
- stop-without-auto-retry behavior after unknown.

These behaviors become Wanxiang `BrowserEvidence`; they do not become the
authoritative Operation Ledger.
