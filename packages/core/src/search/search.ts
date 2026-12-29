/**
 * Viewer-safe in-memory search and filtering over already-authorized records.
 */

export type SearchableRecord = {
  id: string;
  type: string;
  title: string;
  category?: string;
  tags?: string[];
  pinned?: boolean;
  text: string;
};

export type SearchFilters = {
  types?: string[];
  categories?: string[];
  tags?: string[];
  pinnedOnly?: boolean;
};

export type SearchHit = {
  record: SearchableRecord;
  score: number;
  snippet: string;
};

export function searchRecords(
  records: readonly SearchableRecord[],
  query: string,
  filters: SearchFilters = {},
): SearchHit[] {
  const trimmed = query.trim().toLowerCase();
  const terms = trimmed.length > 0 ? trimmed.split(/\s+/).filter(Boolean) : [];

  const hits: SearchHit[] = [];
  for (const record of records) {
    if (filters.types?.length && !filters.types.includes(record.type)) continue;
    if (
      filters.categories?.length &&
      (!record.category || !filters.categories.includes(record.category))
    ) {
      continue;
    }
    if (filters.pinnedOnly && !record.pinned) continue;
    if (filters.tags?.length) {
      const recordTags = new Set((record.tags ?? []).map((t) => t.toLowerCase()));
      if (!filters.tags.every((t) => recordTags.has(t.toLowerCase()))) continue;
    }

    if (terms.length === 0) {
      hits.push({
        record,
        score: record.pinned ? 10 : 1,
        snippet: makeSnippet(record.text, ''),
      });
      continue;
    }

    const titleLower = record.title.toLowerCase();
    const textLower = record.text.toLowerCase();
    const tagsLower = (record.tags ?? []).join(' ').toLowerCase();
    const catLower = (record.category ?? '').toLowerCase();

    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      let termScore = 0;
      if (titleLower === term) termScore += 100;
      else if (titleLower.startsWith(term)) termScore += 60;
      else if (titleLower.includes(term)) termScore += 40;
      if (tagsLower.includes(term)) termScore += 20;
      if (catLower.includes(term)) termScore += 10;
      if (textLower.includes(term)) termScore += 5;

      if (termScore === 0) {
        matchedAll = false;
        break;
      }
      score += termScore;
    }
    if (!matchedAll) continue;
    if (record.pinned) score += 8;

    hits.push({
      record,
      score,
      snippet: makeSnippet(record.text, terms[0] ?? ''),
    });
  }

  return hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.record.title.localeCompare(b.record.title);
  });
}

function makeSnippet(text: string, term: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (!term) return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
  const idx = clean.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
  const start = Math.max(0, idx - 45);
  const end = Math.min(clean.length, idx + term.length + 95);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}
