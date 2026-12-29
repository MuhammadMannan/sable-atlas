/**
 * Permission-aware Oracle retrieval, citation verification, and proposal review (ADR 0010).
 *
 * Security invariants:
 * - Retrieval reads strictly through a gateway `Session`, never a raw `StoragePort`.
 * - Player context never receives DM-only records, DM-only sections, drafts, hidden links,
 *   hidden backlink counts, or revision metadata.
 * - Generated changes are proposals only and must be approved before executing through
 *   normal gateway commands.
 */

import type { Session } from '../gateway/gateway';
import type { PlayerRecord } from '../gateway/view';
import { buildLinkIndex, validateValueLinks } from '../links/links';
import { searchRecords, type SearchableRecord } from '../search/search';
import { copyJson } from '../storage/json';
import { audience as parseAudience } from '../storage/parse';
import type { Audience, StoredRecord } from '../storage/records';
import type {
  OracleAnswer,
  OracleCitation,
  OracleContext,
  OracleProposal,
  OracleProposalCommand,
  ProposalReviewDecision,
  ProposalReviewResult,
  RetrievedChunk,
} from './types';

function titleOfSections(
  sections: readonly { key: string; data: unknown }[],
  fallback: string,
): string {
  for (const key of ['meta', 'profile', 'title', 'name']) {
    const sec = sections.find((s) => s.key === key);
    if (!sec) continue;
    const { data } = sec;
    if (typeof data === 'string' && data.trim()) return data.trim();
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const rec = data as Record<string, unknown>;
      if (typeof rec['title'] === 'string' && rec['title'].trim())
        return rec['title'].trim();
      if (typeof rec['name'] === 'string' && rec['name'].trim())
        return rec['name'].trim();
    }
  }
  return fallback;
}

function flattenText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(flattenText).filter(Boolean).join(' ');
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>)
      .map(flattenText)
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function normalizedFromDm(records: readonly StoredRecord[]): {
  indexable: {
    id: string;
    type: string;
    sections: { key: string; data: unknown; revision?: string }[];
  }[];
} {
  const indexable: {
    id: string;
    type: string;
    sections: { key: string; data: unknown; revision?: string }[];
  }[] = [];
  for (const record of records) {
    if ('erased' in record.header || 'deletedAt' in record.header) continue;
    const { header } = record;
    const sections = record.parts
      .filter(
        (p): p is Exclude<typeof p, { erased: true }> =>
          !('erased' in p) &&
          !('deletedAt' in p) &&
          !(header.type === 'member' && p.key === 'access'),
      )
      .map((p) => ({ key: p.key, data: p.data, revision: p.revision }));
    indexable.push({ id: header.id, type: header.type, sections });
  }
  return { indexable };
}

function normalizedFromPlayer(records: readonly PlayerRecord[]): {
  indexable: {
    id: string;
    type: string;
    sections: { key: string; data: unknown; revision?: string }[];
  }[];
} {
  return {
    indexable: records.map((r) => ({
      id: r.id,
      type: r.type,
      sections: r.sections.map((s) => ({ key: s.key, data: s.data })),
    })),
  };
}

/**
 * Retrieves ranked context chunks strictly through the caller's authorized gateway `Session`.
 * Backlink counts and search scores are computed only over records visible to that viewer.
 */
export async function retrieveOracleContext(
  session: Session,
  query: string,
  options: { maxChunks?: number; types?: string[] } = {},
): Promise<OracleContext | { status: 'refused' | 'failed' }> {
  const res = await session.handle({ type: 'read', name: 'list', payload: {} });
  if (res.status === 'refused' || res.status === 'invalid') return { status: 'refused' };
  if (res.status !== 'ok' || !('records' in res)) return { status: 'failed' };

  const view = res.view;
  const maxChunks = Math.max(1, Math.min(options.maxChunks ?? 12, 50));
  const { indexable } =
    view === 'dm' ? normalizedFromDm(res.records) : normalizedFromPlayer(res.records);

  const linkIndex = buildLinkIndex(indexable);
  const chunkLookup = new Map<
    string,
    { citation: OracleCitation; text: string; backlinkCount: number }
  >();
  const searchable: SearchableRecord[] = [];

  for (const record of indexable) {
    if (options.types?.length && !options.types.includes(record.type)) continue;
    const title = titleOfSections(record.sections, record.type);
    const backlinkCount = linkIndex.backlinks.get(record.id)?.length ?? 0;

    for (const sec of record.sections) {
      const text = flattenText(sec.data).trim();
      if (!text) continue;
      const chunkId = `${record.id}::${sec.key}`;
      const citation: OracleCitation = {
        recordId: record.id,
        recordType: record.type,
        sectionKey: sec.key,
        title,
        ...(view === 'dm' && sec.revision ? { revision: sec.revision } : {}),
      };
      chunkLookup.set(chunkId, { citation, text, backlinkCount });
      searchable.push({
        id: chunkId,
        type: record.type,
        title,
        text,
      });
    }
  }

  const hits = searchRecords(searchable, query).slice(0, maxChunks);
  const chunks: RetrievedChunk[] = [];
  for (const hit of hits) {
    const info = chunkLookup.get(hit.record.id);
    if (!info) continue;
    chunks.push({
      citation: info.citation,
      text: info.text,
      score: hit.score,
      backlinkCount: info.backlinkCount,
    });
  }

  const warnings: string[] = [];
  if (view === 'player') {
    warnings.push(
      'Player-scoped retrieval: only content visible to this player was searched.',
    );
  }

  return { view, query, chunks, warnings };
}

/** Verifies every cited source appeared in the supplied context chunks (ADR 0010). */
export function verifyOracleCitations(
  citations: readonly OracleCitation[],
  chunks: readonly RetrievedChunk[],
): { verified: OracleCitation[]; unverified: OracleCitation[] } {
  const allowed = new Map<string, Set<string | undefined>>();
  for (const chunk of chunks) {
    const key = `${chunk.citation.recordId}::${chunk.citation.sectionKey}`;
    const revs = allowed.get(key) ?? new Set<string | undefined>();
    revs.add(chunk.citation.revision);
    allowed.set(key, revs);
  }

  const verified: OracleCitation[] = [];
  const unverified: OracleCitation[] = [];
  for (const citation of citations) {
    const key = `${citation.recordId}::${citation.sectionKey}`;
    const revs = allowed.get(key);
    if (revs && (citation.revision === undefined || revs.has(citation.revision))) {
      verified.push(citation);
    } else {
      unverified.push(citation);
    }
  }
  return { verified, unverified };
}

const ALLOWED_PROPOSAL_COMMANDS = new Set<string>(['create-record', 'save-section']);

/**
 * Creates a validated proposal object. Any proposal derived from DM content automatically
 * marks its sections as DM-only until a reviewer explicitly shares them (ADR 0010).
 */
export function createOracleProposal(input: {
  id: string;
  summary: string;
  rationale: string;
  derivedFromDmContent: boolean;
  citations: readonly OracleCitation[];
  command: OracleProposalCommand;
}): OracleProposal {
  if (!ALLOWED_PROPOSAL_COMMANDS.has(input.command.name)) {
    throw new Error(`Proposal command "${input.command.name}" is not allowed.`);
  }
  const payload = copyJson(input.command.payload) as Record<string, unknown>;
  const linkCheck = validateValueLinks(payload);
  if (!linkCheck.valid) {
    throw new Error(`Proposal contains invalid internal link: ${linkCheck.reason}`);
  }
  if (input.derivedFromDmContent) {
    forceDmAudience(input.command.name, payload);
  }
  return {
    id: input.id,
    summary: input.summary,
    rationale: input.rationale,
    derivedFromDmContent: input.derivedFromDmContent,
    citations: [...input.citations],
    command: { name: input.command.name, payload },
  };
}

function forceDmAudience(
  name: OracleProposalCommand['name'],
  payload: Record<string, unknown>,
  override?: Audience,
): void {
  const audience: Audience = override ?? { kind: 'dm' };
  if (name === 'create-record' && Array.isArray(payload['sections'])) {
    payload['sections'] = payload['sections'].map((sec: unknown) => {
      if (typeof sec === 'object' && sec !== null && !Array.isArray(sec)) {
        return { ...(sec as Record<string, unknown>), audience };
      }
      return sec;
    });
  } else if (name === 'save-section') {
    payload['audience'] = audience;
  }
}

/**
 * Reviews an Oracle proposal. Never writes unless `decision.approved === true`, and always
 * executes through the normal gateway command pipeline.
 */
export async function reviewOracleProposal(
  session: Session,
  proposal: OracleProposal,
  decision: ProposalReviewDecision,
): Promise<ProposalReviewResult> {
  if (!decision.approved) {
    return { status: 'rejected' };
  }
  if (!ALLOWED_PROPOSAL_COMMANDS.has(proposal.command.name)) {
    return {
      status: 'invalid',
      reason: `Proposal command "${proposal.command.name}" is not allowed.`,
    };
  }
  if (!decision.commandId.trim()) {
    return { status: 'invalid', reason: 'A commandId is required to apply a proposal.' };
  }

  let audienceOverride: Audience | undefined;
  if (decision.audienceOverride !== undefined) {
    try {
      audienceOverride = parseAudience(decision.audienceOverride);
    } catch (error) {
      return {
        status: 'invalid',
        reason: error instanceof Error ? error.message : 'Invalid audience override.',
      };
    }
  }

  let payload: Record<string, unknown>;
  try {
    payload = copyJson(proposal.command.payload) as Record<string, unknown>;
  } catch {
    return { status: 'invalid', reason: 'Proposal payload must be plain JSON.' };
  }
  const linkCheck = validateValueLinks(payload);
  if (!linkCheck.valid) {
    return { status: 'invalid', reason: linkCheck.reason };
  }

  if (proposal.derivedFromDmContent || audienceOverride !== undefined) {
    forceDmAudience(proposal.command.name, payload, audienceOverride);
  }

  const response = await session.handle({
    type: 'command',
    commandId: decision.commandId,
    name: proposal.command.name,
    payload,
  });
  return { status: 'applied', response };
}

/**
 * Offline deterministic answer builder over already-retrieved context chunks.
 * Produces verified citations and no direct mutations.
 */
export function answerFromContext(context: OracleContext, prompt: string): OracleAnswer {
  if (context.chunks.length === 0) {
    return {
      text: `No authorized campaign entries matched "${prompt.trim() || context.query}".`,
      citations: [],
      unverifiedCitations: [],
      proposals: [],
      view: context.view,
    };
  }
  const top = context.chunks.slice(0, 5);
  const lines = top.map((chunk) => {
    const excerpt = chunk.text.length > 180 ? `${chunk.text.slice(0, 180)}…` : chunk.text;
    const linksNote =
      chunk.backlinkCount > 0 ? ` (${String(chunk.backlinkCount)} backlink(s))` : '';
    return `- ${chunk.citation.title} [${chunk.citation.sectionKey}]${linksNote}: ${excerpt}`;
  });
  const citations = top.map((c) => c.citation);
  const verified = verifyOracleCitations(citations, context.chunks);
  return {
    text: `Authorized sources for "${prompt.trim() || context.query}":\n${lines.join('\n')}`,
    citations: verified.verified,
    unverifiedCitations: verified.unverified,
    proposals: [],
    view: context.view,
  };
}
