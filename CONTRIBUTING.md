# Contributing

Sable Atlas is early. Please open an issue before starting anything large.

## Sign your commits

Contributions are accepted under the [Developer Certificate of Origin](DCO). Add a sign-off line to every commit to certify that you may submit the work under AGPL-3.0-only:

```bash
git commit -s
```

CI rejects pull requests with unsigned commits. There is no contributor license agreement.

## Before you open a pull request

- Run `npm run check` and `npm run test:e2e`.
- For Rust changes, run `cargo fmt`, `cargo clippy` and `cargo test` in `apps/desktop/src-tauri`.
- Reading or changing campaign data goes through the gateway in `packages/core/src/gateway`. A new command needs its roles and an entry in the gateway tests.
- For desktop storage or gateway changes, run `npm run build:storage-test -w @sable/desktop` and then `node scripts/test-desktop-storage.mjs`.
- Keep changes small. Record decisions that are costly to reverse as an [ADR](docs/adr/).
- Don't add game text, art or data unless its license allows redistribution. See [licensing](docs/licensing.md).
- Never put a secret in client code. Vite embeds every variable that starts with `VITE_` in the public bundle.
