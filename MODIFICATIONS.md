# Wanxiang AdPort modifications

This repository is based on AdPort commit
`99f91aedae000760744f8d96cbbb6e665b2ffedf`.

The upstream Apache-2.0 `LICENSE` is retained unchanged. Changes from the
upstream baseline are recorded in Git history and this document. New Wanxiang
files are part of this derivative work.

## PR0 — fork baseline

- Added the Wanxiang execution contract and fork provenance documents.
- Added a derivative-project `NOTICE`; the pinned upstream commit has no root
  `NOTICE` file.
- Made finding persistence filenames deterministic and valid on Windows by
  hashing the logical finding id. The id remains stored in the JSON record.
- Made upstream POSIX-only tests portable to Windows without weakening their
  POSIX assertions.

No advertising Provider behavior, browser selector, input action, save action,
or real-account operation is changed in PR0.

## PR1 — reliable execution contract

- Replaced boolean-only write completion with provider-neutral execution
  results and end-to-end UNKNOWN/manual-review propagation.
- Added authoritative SQLite and tenant-scoped Postgres operation ledgers with
  request deduplication, attempts, fencing, leases and durable write permits.
- Added a durable pre-write callback to existing API Provider mutation paths;
  no Wanxiang browser write is connected in this PR.
- Froze operation + guard + preview as the immutable approval snapshot, reused
  duplicate approvals, and added fresh-preview conflict detection before every attempt.
- Added target-scoped execution ownership, retryable ledger-to-audit projection,
  finding-bound terminal replay, and retention-safe UNKNOWN fences.
- Added multi-target atomic ownership for overlapping batches and canonical
  typed/generic entity keys so alternate tools cannot bypass UNKNOWN fences.
- Added an upgrade-only provider/account quarantine for legacy UNKNOWN fences
  and legacy executing owners whose old keys cannot be safely split into leaf
  entities; new operations continue to fence only canonical leaf targets.
- Added explicit canonical target builders for every generic mutation surface,
  including Google criteria and Apple bulk-keyword paths.
- Bound Apple single-entity API updates/deletes to the path leaf so member-ID
  arrays cannot split ownership or bypass UNKNOWN fences.
- Rejected Google shared campaign-budget writes until operation identity can
  be bound to the actual shared budget resource rather than one campaign.
- Added CAS-protected finding transitions in both the local file store and
  Postgres so stale audit refreshes cannot reopen terminal recommendations.
- Replaced millisecond timestamps as finding CAS tokens with an independent
  monotonic revision, including a forward-only Postgres migration.
- Made local finding publication crash-safe and reader-safe with a synced
  same-directory temporary file followed by atomic replacement, plus a
  Windows-safe reader gate while a writer owns the file.
- Preserved settled apply-request replay after hosted retention removes the
  consumed pending token, without reopening Provider execution.

## PR2 — 万相台关键词只读契约

- 将 `keyword` 增加为核心标准化实体层级。
- Provider 明确声明可返回的报告层级；能力缺失时返回
  `CAPABILITY_UNAVAILABLE`，不再以空数组或零值伪装成功。
- 规则包声明所需实体层级和指标，审计引擎不再硬编码 campaign 查询。
- 新增 `packages/wanxiang`，提供账号、计划、关键词、当前出价和关键词报告的
  只读 Provider、工具、schema、mapper 与 Browser Transport 接缝。
- 第一版只读契约使用账号、计划、单元、关键词四层身份主动定位，并拒绝页面
  身份错配或缺失指标。
- 本阶段没有 WebSocket 连接、Chrome 插件改动或万相台写入入口；写方法明确
  返回能力不可用。
