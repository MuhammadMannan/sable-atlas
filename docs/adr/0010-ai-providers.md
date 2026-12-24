# 0010: AI providers and retrieval

Status: accepted, 2026-12-24. **Documented only.** Implementation starts in Phase 5, and the types below are contract sketches.

## Decision

AI is optional. Every feature works without it, and it never rolls dice or decides a rule's outcome.

```ts
interface AiProvider {
  id: string;
  location: 'device' | 'network';
  listModels(): Promise<Model[]>;
  capabilities(model: string): Capabilities;
  generate(request: GenerateRequest, signal: AbortSignal): AsyncIterable<GenerateEvent>;
  embed?(texts: string[], signal: AbortSignal): Promise<number[][]>;
}
```

One adapter for OpenAI-compatible servers covers Ollama and most local tools. Cloud providers are added separately.

## Rules

- **Retrieval runs as the person asking**, through the viewer-specific reader in ADR 0004. A player's assistant never receives DM content, even on the DM's computer. Caches are kept apart by viewer.
- **Search is text-based first.** Embeddings are deferred until testing shows a need, and would inherit the audience of their source.
- **Answers cite sources** by record, part and revision. The app checks that each source was in the supplied context.
- **Generated content is a proposal.** The person reviews a comparison and approves it, then it goes through normal commands.
- **Content generated from DM material starts as DM only.** Sharing it is a separate choice.
- **Campaign text is untrusted input.** The assistant has no tools that write data or reach the network by themselves.
- **Calculations come from ruleset adapters.** The assistant may explain a rule or ask for a roll.

## Privacy

- Before a network provider is first used in a campaign, the app says which provider will receive data.
- Desktop keys go in the system keychain. Keys never go in exports, logs or frontend builds.
- A browser can't store a key as safely, so the web app must say so.

## Required test

Plant unique secrets in DM content. No player prompt may ever contain one.
