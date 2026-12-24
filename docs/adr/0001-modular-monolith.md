# 0001: Modular monolith with a shared TypeScript core

Status: accepted, 2026-12-24

## Context

One primary developer maintains web and desktop apps that must behave the same.

## Decision

One React app and one TypeScript domain core serve both platforms. Rust handles only what a webview can't: native files, the database, sockets and secrets. Platform differences sit behind small interfaces such as `PlatformPort`. Lint rules enforce module boundaries.

## Consequences

- Domain logic is written and tested once.
- The core can't use browser APIs, so it can also run in a worker or a server later.
- A domain core in Rust was rejected because the web app would need it compiled to WebAssembly.
