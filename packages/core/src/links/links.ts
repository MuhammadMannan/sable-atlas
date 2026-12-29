/**
 * Internal link format, validation, index, and viewer-specific filtering (ADR 0012).
 *
 * Canonical form:
 *   - Empty label:  [](sable:record/<lowercase-uuid>)
 *   - Custom label: [label](sable:record/<lowercase-uuid>)
 */

export const SABLE_RECORD_PREFIX = 'sable:record/';

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MARKDOWN_SABLE_LINK_RE = /\[([^\]]*)\]\((sable:[^)\s]*)\)/g;
const RAW_SABLE_RECORD_RE =
  /sable:record\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ANY_SABLE_SCHEME_RE = /sable:[^\s)"'\]<>]*/gi;

export type ParsedInternalLink = {
  raw: string;
  label: string;
  recordId: string;
  start: number;
  end: number;
};

export type LinkValidationResult =
  | { valid: true; links: ParsedInternalLink[] }
  | { valid: false; reason: string; token: string };

export function isLowercaseUuid(value: string): boolean {
  return LOWERCASE_UUID.test(value);
}

/** Parses valid Markdown internal links `[label](sable:record/<uuid>)`. */
export function parseInternalLinks(markdown: string): ParsedInternalLink[] {
  const results: ParsedInternalLink[] = [];
  MARKDOWN_SABLE_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_SABLE_LINK_RE.exec(markdown)) !== null) {
    const raw = match[0];
    const label = match[1] ?? '';
    const href = match[2] ?? '';
    if (!href.startsWith(SABLE_RECORD_PREFIX)) continue;
    const recordId = href.slice(SABLE_RECORD_PREFIX.length);
    if (!isLowercaseUuid(recordId)) continue;
    results.push({
      raw,
      label,
      recordId,
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return results;
}

/**
 * Validates that every occurrence of the `sable:` scheme uses the strict
 * `sable:record/<lowercase-uuid>` form (no uppercase, no percent-encoding, no extras).
 */
export function validateInternalLinks(markdown: string): LinkValidationResult {
  ANY_SABLE_SCHEME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANY_SABLE_SCHEME_RE.exec(markdown)) !== null) {
    const token = match[0];
    if (!token.startsWith(SABLE_RECORD_PREFIX)) {
      return {
        valid: false,
        reason: 'Internal links must use the sable:record/<lowercase-uuid> format.',
        token,
      };
    }
    const id = token.slice(SABLE_RECORD_PREFIX.length);
    if (!isLowercaseUuid(id)) {
      return {
        valid: false,
        reason:
          'Internal link IDs must be lowercase UUIDs with no extra characters or encoding.',
        token,
      };
    }
  }
  return { valid: true, links: parseInternalLinks(markdown) };
}

/** Recursively validates all strings inside section JSON data for malformed `sable:` links. */
export function validateValueLinks(value: unknown): LinkValidationResult {
  const collected: ParsedInternalLink[] = [];
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (current.toLowerCase().includes('sable:')) {
        const res = validateInternalLinks(current);
        if (!res.valid) return res;
        collected.push(...res.links);
      }
    } else if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
    } else if (typeof current === 'object' && current !== null) {
      for (const item of Object.values(current as Record<string, unknown>)) {
        stack.push(item);
      }
    }
  }
  return { valid: true, links: collected };
}

/**
 * Filters Markdown text for a viewer (ADR 0012):
 * - Hidden custom label `[text](sable:record/<id>)` -> `text` (no link, no ID)
 * - Hidden empty label `[](sable:record/<id>)` -> `` (removed completely)
 * - Any remaining raw `sable:record/<id>` pointing to a hidden record (e.g. code blocks) -> stripped
 */
export function filterMarkdownForViewer(
  markdown: string,
  canSeeName: (recordId: string) => boolean,
): string {
  if (!markdown.includes(SABLE_RECORD_PREFIX)) return markdown;
  const replaced = markdown.replace(
    MARKDOWN_SABLE_LINK_RE,
    (raw, label: string, href: string) => {
      if (!href.startsWith(SABLE_RECORD_PREFIX)) return raw;
      const recordId = href.slice(SABLE_RECORD_PREFIX.length);
      if (!isLowercaseUuid(recordId)) return '';
      if (canSeeName(recordId)) return raw;
      return label;
    },
  );
  // Strip any leftover raw references (e.g. inline code, fenced blocks, plain text)
  return replaced.replace(RAW_SABLE_RECORD_RE, (raw) => {
    const recordId = raw.slice(SABLE_RECORD_PREFIX.length);
    return canSeeName(recordId) ? raw : '';
  });
}

/**
 * Recursively filters every string inside a section's JSON data so players never receive
 * links or raw IDs pointing to records they cannot see.
 */
export function filterValueForViewer(
  value: unknown,
  canSeeName: (recordId: string) => boolean,
): unknown {
  if (typeof value === 'string') {
    return filterMarkdownForViewer(value, canSeeName);
  }
  if (Array.isArray(value)) {
    return value.map((item) => filterValueForViewer(item, canSeeName));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = filterValueForViewer(item, canSeeName);
    }
    return out;
  }
  return value;
}

/** Extracts all valid referenced record IDs from any JSON value. */
export function extractRecordIdsFromValue(value: unknown): string[] {
  const found = new Set<string>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (!current.includes(SABLE_RECORD_PREFIX)) continue;
      for (const link of parseInternalLinks(current)) {
        found.add(link.recordId);
      }
      RAW_SABLE_RECORD_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = RAW_SABLE_RECORD_RE.exec(current)) !== null) {
        found.add(match[0].slice(SABLE_RECORD_PREFIX.length));
      }
    } else if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
    } else if (typeof current === 'object' && current !== null) {
      for (const item of Object.values(current as Record<string, unknown>)) {
        stack.push(item);
      }
    }
  }
  return [...found];
}

/** Returns linked record IDs that some of the section's audience cannot see. */
export function findHiddenLinks(
  markdown: string,
  canAudienceSee: (recordId: string) => boolean,
): string[] {
  const hidden = new Set<string>();
  for (const link of parseInternalLinks(markdown)) {
    if (!canAudienceSee(link.recordId)) hidden.add(link.recordId);
  }
  RAW_SABLE_RECORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_SABLE_RECORD_RE.exec(markdown)) !== null) {
    const id = match[0].slice(SABLE_RECORD_PREFIX.length);
    if (!canAudienceSee(id)) hidden.add(id);
  }
  return [...hidden];
}

/** Exact approved wording from ADR 0012. */
export function formatHiddenLinkWarning(
  audienceLabel: string,
  targetName: string,
): string {
  return `${audienceLabel} can't see "${targetName}", which this section links to. They won't get the link, but they will still see any words you typed for it. Sable Atlas checks links, not the meaning of your text. Read the section for secrets before sharing it.`;
}

export function formatRecordLink(recordId: string, customLabel = ''): string {
  return `[${customLabel}](${SABLE_RECORD_PREFIX}${recordId})`;
}

export type LinkIndexEntry = {
  fromRecordId: string;
  fromSectionKey: string;
  toRecordId: string;
};

export type LinkIndex = {
  forward: Map<string, LinkIndexEntry[]>;
  backlinks: Map<string, LinkIndexEntry[]>;
};

export type IndexableRecord = {
  id: string;
  sections: { key: string; data: unknown }[];
};

/** Computes forward links and backlinks across authorized records. */
export function buildLinkIndex(records: readonly IndexableRecord[]): LinkIndex {
  const forward = new Map<string, LinkIndexEntry[]>();
  const backlinks = new Map<string, LinkIndexEntry[]>();

  for (const record of records) {
    const seenForRecord = new Set<string>();
    for (const section of record.sections) {
      const targets = extractRecordIdsFromValue(section.data);
      // Also include explicit targetId / linkedRecordId / recordId fields in relationships
      const structuredTargets = extractStructuredTargetIds(section.data);
      for (const toRecordId of new Set([...targets, ...structuredTargets])) {
        if (toRecordId === record.id) continue;
        const dedupeKey = `${section.key}::${toRecordId}`;
        if (seenForRecord.has(dedupeKey)) continue;
        seenForRecord.add(dedupeKey);

        const entry: LinkIndexEntry = {
          fromRecordId: record.id,
          fromSectionKey: section.key,
          toRecordId,
        };
        const fwd = forward.get(record.id) ?? [];
        fwd.push(entry);
        forward.set(record.id, fwd);

        const back = backlinks.get(toRecordId) ?? [];
        back.push(entry);
        backlinks.set(toRecordId, back);
      }
    }
  }
  return { forward, backlinks };
}

function extractStructuredTargetIds(value: unknown): string[] {
  const ids: string[] = [];
  if (typeof value !== 'object' || value === null) return ids;
  const obj = value as Record<string, unknown>;
  for (const key of [
    'targetId',
    'linkedRecordId',
    'linkedMapId',
    'linkedWikiId',
    'pairedMapId',
    'parentId',
    'mapId',
    'sceneId',
    'questGiverId',
    'encounterId',
    'characterId',
  ]) {
    const candidate = obj[key];
    if (typeof candidate === 'string' && isLowercaseUuid(candidate)) {
      ids.push(candidate);
    }
  }
  if (Array.isArray(obj['relationships'])) {
    for (const rel of obj['relationships']) {
      if (typeof rel === 'object' && rel !== null) {
        const targetId = (rel as Record<string, unknown>)['targetId'];
        if (typeof targetId === 'string' && isLowercaseUuid(targetId)) {
          ids.push(targetId);
        }
      }
    }
  }
  if (Array.isArray(obj['linkedIds'])) {
    for (const item of obj['linkedIds']) {
      if (typeof item === 'string' && isLowercaseUuid(item)) ids.push(item);
    }
  }
  return ids;
}
