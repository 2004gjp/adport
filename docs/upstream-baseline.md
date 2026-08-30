# Upstream baseline

## Pinned source

- Upstream: `https://github.com/ynnickw/adport`
- Fork: `https://github.com/2004gjp/adport`
- Commit: `99f91aedae000760744f8d96cbbb6e665b2ffedf`
- Commit subject: `feat(meta): expose page review reads (#43)`
- AdPort version: `0.5.2`
- Required Node: `>=22.13`
- Locked package manager: `pnpm@11.8.0`
- Local checkout: `F:\Documents_Archive\taobao\adport-wanxiang`
- pnpm store: `F:\.pnpm-store\v11`

The upstream CI run for the pinned commit completed successfully on its Node 22
and Node 24 matrix:
`https://github.com/ynnickw/adport/actions/runs/33196096193`.

## Local Windows baseline

Environment:

- Windows / PowerShell
- Node `v24.15.0`
- pnpm `11.8.0`

The unmodified upstream commit produced:

- `pnpm install --frozen-lockfile`: passed after registry download retries;
- `pnpm build`: passed, 10/10 tasks;
- `pnpm typecheck`: passed, 18/18 tasks;
- `pnpm test`: exposed upstream Windows portability failures.

The test failures were caused by filesystem assumptions, not Provider calls:

- finding ids containing `:` were used directly as Windows filenames;
- a CLI test expected a literal POSIX `/tmp` path;
- a credential test asserted Unix mode `0600` on Windows.

PR0 adds a cross-platform finding filename implementation with a red-green TDD
test and makes the two POSIX-only assertions platform-aware. These changes do
not call an advertising platform and do not alter Provider write behavior.

## PR0 post-change verification

- `pnpm build`: 10/10 Turbo tasks passed;
- `pnpm typecheck`: 18/18 Turbo tasks passed;
- `pnpm test`: 20/20 Turbo tasks passed, 199 tests passed and 18 optional
  cloud database/HTTP integration tests skipped by the upstream default setup;
- `pnpm check:public-tree`: passed, 288 tracked or publishable files inspected.

The added finding-filename regression test was observed failing against the
upstream implementation because two distinct logical ids resolved to the same
sanitized filename. It passed after the production filename was changed to a
SHA-256 digest of the logical finding id.
