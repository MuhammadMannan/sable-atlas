# Security

Sable Atlas has no supported release yet.

To report a vulnerability, open an issue that says only that you have a security report. Don't include details. A maintainer will arrange a private channel.

The security model is described in [ADR 0004](docs/adr/0004-visibility-and-authorization.md) and [ADR 0005](docs/adr/0005-session-authority-and-networking.md).

## Dependency advisories under watch

Last checked 2026-12-24 against the OSV database: 309 npm packages with none, and 417 Rust crates with three.

| Advisory          | Crate                    | Type         |
| ----------------- | ------------------------ | ------------ |
| RUSTSEC-2026-0370 | `zvariant` 5.15.1        | Unmaintained |
| RUSTSEC-2026-0371 | `zbus_names` 4.3.5       | Unmaintained |
| RUSTSEC-2026-0372 | `zvariant_derive` 5.15.1 | Unmaintained |

- **What they mean:** none reports a known vulnerability. The crates were merged into `zbus` 6, so a flaw found in these versions may never be fixed.
- **Where they apply:** Linux desktop only. `tauri-plugin-opener` 2.7.3 uses them through `zbus` 5 to open the "Source code" link. They aren't compiled for macOS or Windows, or used on the web.
- **Upgrade:** advisable, but not available yet. The stable plugin still needs `zbus` 5, and we can't replace that ourselves. The move is tracked in [plugins-workspace issue 3716](https://github.com/tauri-apps/plugins-workspace/issues/3716).
- **Decision:** wait for the upstream release. If it hasn't arrived before the first Linux build is shared, replace the plugin with a small command that opens only the source page.
