# Wanxiang AdPort modifications

This repository is based on AdPort commit
`99f91aedae000760744f8d96cbbb6e665b2ffedf`.

The upstream Apache-2.0 `LICENSE` is retained unchanged. Files modified from
the upstream baseline carry a short modification notice. New Wanxiang files
are part of this derivative work.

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
