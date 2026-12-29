import { describe, expect, it } from 'vitest';
import {
  buildLinkIndex,
  filterMarkdownForViewer,
  filterValueForViewer,
  findHiddenLinks,
  formatHiddenLinkWarning,
  formatRecordLink,
  parseInternalLinks,
  validateInternalLinks,
  validateValueLinks,
} from './links';

const VISIBLE_ID = '3f2b8c1e-5d07-4b8e-9a51-0c6d2e7f1a34';
const HIDDEN_ID = 'a91d04c7-82fe-4c39-b1d6-7e5f90a2c8b3';

describe('internal links (ADR 0012)', () => {
  it('parses empty and custom label links', () => {
    const text = `Ask [](sable:record/${VISIBLE_ID}) about [the lighthouse](sable:record/${HIDDEN_ID}).`;
    const links = parseInternalLinks(text);
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ label: '', recordId: VISIBLE_ID });
    expect(links[1]).toMatchObject({ label: 'the lighthouse', recordId: HIDDEN_ID });
  });

  it('refuses invalid sable: link forms', () => {
    const badForms = [
      `[Bad](sable:record/${VISIBLE_ID.toUpperCase()})`,
      `[Bad](sable:record/${VISIBLE_ID}%20)`,
      `[Bad](sable:record/${VISIBLE_ID}/extra)`,
      `[Bad](sable:other/${VISIBLE_ID})`,
      `[Bad](sable:record/not-a-uuid)`,
    ];
    for (const sample of badForms) {
      expect(validateInternalLinks(sample).valid, sample).toBe(false);
    }
    expect(validateValueLinks({ nested: [{ md: badForms[0] }] }).valid).toBe(false);
  });

  it('filters hidden links according to ADR 0012 without leaving IDs or placeholders', () => {
    const canSee = (id: string) => id === VISIBLE_ID;
    const text = [
      `See [](sable:record/${VISIBLE_ID}) and [](sable:record/${HIDDEN_ID}).`,
      `Also talk to [Vex, the traitor](sable:record/${HIDDEN_ID}).`,
      `\`\`\`\nsable:record/${HIDDEN_ID}\n\`\`\``,
    ].join('\n');

    const filtered = filterMarkdownForViewer(text, canSee);
    expect(filtered).toContain(`[](sable:record/${VISIBLE_ID})`);
    expect(filtered).not.toContain(HIDDEN_ID);
    expect(filtered).toContain('Also talk to Vex, the traitor.');
    expect(filtered).toContain('and .');
  });

  it('filters nested JSON section data recursively', () => {
    const input = {
      title: 'Town',
      markdown: `Visit [secret](sable:record/${HIDDEN_ID})`,
      notes: [`[](sable:record/${HIDDEN_ID})`, `ok [](sable:record/${VISIBLE_ID})`],
    };
    const out = filterValueForViewer(input, (id) => id === VISIBLE_ID) as typeof input;
    expect(out.markdown).toBe('Visit secret');
    expect(out.notes[0]).toBe('');
    expect(out.notes[1]).toBe(`ok [](sable:record/${VISIBLE_ID})`);
    expect(JSON.stringify(out)).not.toContain(HIDDEN_ID);
  });

  it('warns about hidden links using the approved wording', () => {
    const md = `Meet [Vex](sable:record/${HIDDEN_ID}) near [](sable:record/${VISIBLE_ID}).`;
    expect(findHiddenLinks(md, (id) => id === VISIBLE_ID)).toEqual([HIDDEN_ID]);
    expect(formatHiddenLinkWarning('The party', 'Vex')).toBe(
      `The party can't see "Vex", which this section links to. They won't get the link, but they will still see any words you typed for it. Sable Atlas checks links, not the meaning of your text. Read the section for secrets before sharing it.`,
    );
  });

  it('builds forward links and backlinks across records', () => {
    const index = buildLinkIndex([
      {
        id: VISIBLE_ID,
        sections: [{ key: 'body', data: { markdown: formatRecordLink(HIDDEN_ID) } }],
      },
      {
        id: HIDDEN_ID,
        sections: [{ key: 'rel', data: { targetId: VISIBLE_ID } }],
      },
    ]);
    expect(index.forward.get(VISIBLE_ID)?.[0]?.toRecordId).toBe(HIDDEN_ID);
    expect(index.backlinks.get(HIDDEN_ID)?.[0]?.fromRecordId).toBe(VISIBLE_ID);
    expect(index.backlinks.get(VISIBLE_ID)?.[0]?.fromRecordId).toBe(HIDDEN_ID);
  });
});
