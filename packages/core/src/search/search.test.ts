import { describe, expect, it } from 'vitest';
import { searchRecords, type SearchableRecord } from './search';

const sample: SearchableRecord[] = [
  {
    id: '1',
    type: 'entry',
    title: 'Ash',
    category: 'lore',
    tags: ['history'],
    text: 'Ancient ash fell across the valley after the caldera broke.',
  },
  {
    id: '2',
    type: 'entry',
    title: 'Ashwick Port',
    category: 'settlement',
    tags: ['Coast', 'Trade'],
    pinned: true,
    text: 'A lantern-lit harbor town clinging to dark basalt cliffs.',
  },
  {
    id: '3',
    type: 'quest',
    title: 'Smuggler of Ashwick',
    category: 'quest',
    tags: ['coast'],
    text: 'Track the missing manifest through the tide caves before dawn.',
  },
  {
    id: '4',
    type: 'entry',
    title: 'Iron Gate',
    category: 'location',
    tags: ['ashwick', 'fort'],
    text: 'Guards inspect every cart leaving the harbor.',
  },
  {
    id: '5',
    type: 'note',
    title: 'Session Prep',
    text: 'Remember the rumor mentioning ashwick docks and the sealed crate.',
  },
];

describe('searchRecords', () => {
  it('ranks exact title > prefix > substring > tag > body and respects pinned bonus', () => {
    const exact = searchRecords(sample, 'ash');
    expect(exact[0]?.record.id).toBe('1');
    expect(exact[1]?.record.id).toBe('2');

    const byAshwick = searchRecords(sample, 'ashwick');
    expect(byAshwick.map((hit) => hit.record.id)).toEqual(['2', '3', '4', '5']);
  });

  it('requires all terms (AND matching) across fields', () => {
    const hits = searchRecords(sample, 'ashwick caves');
    expect(hits.map((hit) => hit.record.id)).toEqual(['3']);
    expect(searchRecords(sample, 'ashwick nonexistent')).toEqual([]);
  });

  it('filters by type, category, case-insensitive tags, and pinned status', () => {
    expect(
      searchRecords(sample, '', { types: ['quest'] }).map((h) => h.record.id),
    ).toEqual(['3']);
    expect(
      searchRecords(sample, '', { categories: ['settlement'] }).map((h) => h.record.id),
    ).toEqual(['2']);
    expect(
      searchRecords(sample, '', { tags: ['coast', 'TRADE'] }).map((h) => h.record.id),
    ).toEqual(['2']);
    expect(
      searchRecords(sample, '', { pinnedOnly: true }).map((h) => h.record.id),
    ).toEqual(['2']);
  });

  it('orders empty queries with pinned records first and truncates long snippets', () => {
    const hits = searchRecords(
      [
        ...sample,
        {
          id: '6',
          type: 'note',
          title: 'Long Note',
          text: `${'word '.repeat(50)}needle ${'tail '.repeat(50)}`,
        },
      ],
      '',
    );
    expect(hits[0]?.record.id).toBe('2');
    const longHit = hits.find((h) => h.record.id === '6');
    expect(longHit?.snippet.length).toBeLessThanOrEqual(141);
    expect(longHit?.snippet.endsWith('…')).toBe(true);

    const needleHit = searchRecords(
      [
        {
          id: '6',
          type: 'note',
          title: 'Long Note',
          text: `${'word '.repeat(50)}needle ${'tail '.repeat(50)}`,
        },
      ],
      'needle',
    );
    expect(needleHit[0]?.snippet.startsWith('…')).toBe(true);
    expect(needleHit[0]?.snippet).toContain('needle');
    expect(needleHit[0]?.snippet.endsWith('…')).toBe(true);
  });
});
