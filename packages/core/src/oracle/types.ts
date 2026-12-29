/**
 * Provider-independent AI Campaign Oracle contracts (ADR 0010).
 * Pure TypeScript, zero external dependencies, DOM-free (ES2023).
 */

import type { Response } from '../gateway/gateway';
import type { Audience } from '../storage/records';

/** Pure cancellation signal compatible with AbortSignal without requiring DOM types. */
export type CancellationSignal = {
  readonly aborted: boolean;
};

export type AiModel = {
  id: string;
  label: string;
  contextWindow?: number;
};

export type AiCapabilities = {
  streaming: boolean;
  embeddings: boolean;
  structuredOutput: boolean;
};

export type AiGenerateRequest = {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
};

export type AiGenerateEvent =
  { kind: 'delta'; text: string } | { kind: 'done'; fullText: string };

/** Provider interface aligned with ADR 0010. No provider SDKs belong in packages/core. */
export interface AiProvider {
  readonly id: string;
  readonly location: 'device' | 'network';
  listModels(): Promise<AiModel[]>;
  capabilities(model: string): AiCapabilities;
  generate(
    request: AiGenerateRequest,
    signal: CancellationSignal,
  ): AsyncIterable<AiGenerateEvent>;
  embed?(texts: string[], signal: CancellationSignal): Promise<number[][]>;
}

/** Provenance pointer back to the exact source record and section. */
export type OracleCitation = {
  recordId: string;
  recordType: string;
  sectionKey: string;
  title: string;
  /** Included only for DM views; omitted for players (ADR 0004). */
  revision?: string;
};

export type RetrievedChunk = {
  citation: OracleCitation;
  text: string;
  score: number;
  /** Count of backlinks computed strictly within the viewer's authorized record set. */
  backlinkCount: number;
};

export type OracleContext = {
  view: 'dm' | 'player';
  query: string;
  chunks: RetrievedChunk[];
  warnings: string[];
};

export type OracleProposalCommand =
  | { name: 'create-record'; payload: Record<string, unknown> }
  | { name: 'save-section'; payload: Record<string, unknown> };

/**
 * AI-generated change proposal. Must never write directly to storage; requires explicit
 * reviewer approval and execution through the gateway command pipeline (ADR 0010).
 */
export type OracleProposal = {
  id: string;
  summary: string;
  rationale: string;
  derivedFromDmContent: boolean;
  citations: OracleCitation[];
  command: OracleProposalCommand;
};

export type ProposalReviewDecision = {
  approved: boolean;
  commandId: string;
  /** Optional explicit audience override chosen by the reviewer during approval. */
  audienceOverride?: Audience;
};

export type ProposalReviewResult =
  | { status: 'rejected' }
  | { status: 'invalid'; reason: string }
  | { status: 'applied'; response: Response };

export type OracleAnswer = {
  text: string;
  citations: OracleCitation[];
  unverifiedCitations: OracleCitation[];
  proposals: OracleProposal[];
  view: 'dm' | 'player';
};
