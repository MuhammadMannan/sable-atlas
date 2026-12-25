# 0008: Toolchain

Status: accepted, 2026-12-24

## Decision

- **npm workspaces.** Packages export TypeScript source, so there is no package build step. Lint enforces boundaries.
- **TypeScript 6.0, not 7.** `typescript-eslint` 8.77 supports versions below 6.1. Upgrade when it supports TypeScript 7.
- **Exact versions through lockfiles**, with Rust pinned in `rust-toolchain.toml`.
- **Node `^22.22.2 || ^24.15.0 || >=26.0.0`.** This is where the engine ranges of every locked package overlap. Node 23 and 25 are excluded. Only Node 26 has been tested.
- **Vite, Vitest, Playwright, ESLint and Prettier.** Playwright covers three browser engines.
- **Fonts are bundled**, so the app makes no outside requests.

## Notes

- Playwright's Firefox can't start on macOS 27 without its own data folder. `playwright.config.ts` has a temporary workaround.
- Playwright's Firefox needs a display on Linux, or WebGL fails and so do the rendering tests. On a machine without one, use `xvfb-run -a npm run test:e2e`.
- Playwright doesn't drive the desktop webview. The drawing checks, storage tests and Rust tests cover the desktop build in CI.
- **Desktop storage tests** run in the real app, built with the `storage-test` feature. `scripts/test-desktop-storage.mjs` starts it, kills it partway through saves, deletions and migrations, and starts it again.
- **Temporary limitation in Phase 1:** clicking through the desktop interface is a manual checklist. Storage, migration, recovery and restart tests are automated in the real desktop app on macOS, Windows and Linux. Automation tools are reassessed at the start of Phase 2, and automated desktop interface tests are required on every supported system before the Phase 7 release.
