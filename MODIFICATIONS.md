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
