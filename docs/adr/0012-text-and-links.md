# 0012: Markdown text and internal links

Status: accepted, 2026-12-24. **Documented only.** Implementation starts in Phase 1.

## Decision

Campaign text is Markdown, split into sections. Each section is a record part with its own audience ([ADR 0004](0004-visibility-and-authorization.md)). Phase 1 has a plain text editor. Rich-text editing isn't part of it, and a later editor must still save Markdown.

HTML is shown as plain text, and remote images aren't loaded.

## Internal links

A link is a standard Markdown link to a permanent record ID:

```markdown
Ask [](sable:record/3f2b8c1e-5d07-4b8e-9a51-0c6d2e7f1a34) about [the old lighthouse](sable:record/a91d04c7-82fe-4c39-b1d6-7e5f90a2c8b3).
```

- **Empty label:** shows the record's current name. The link picker inserts this form.
- **Custom label:** shows exactly what was typed.
- Both survive renames, because the name isn't part of the address.
- The only accepted address is `sable:record/` followed by a lowercase UUID. Saving refuses a link that uses the `sable:` scheme in any other form.
- The link index is updated in the same commit as the text. A backlink has the audience of the section it comes from.

## Links to records the viewer can't see

Trusted code filters text before it leaves the gateway, not on screen. A target counts as visible only if the viewer can read its name.

| Link         | What the viewer receives                                                              |
| ------------ | ------------------------------------------------------------------------------------- |
| Custom label | The words that were typed, with no link or ID                                         |
| Empty label  | Nothing, not even a placeholder, because a marker would show that something is hidden |

- An internal address in any other place, such as a code block, is removed too.
- Previews, search, suggestions, player exports and AI retrieval all use the filtered text. A preview of a hidden record gives the same answer as one that doesn't exist.
- Full DM exports keep every link.

## What the app can and can't detect

**It can detect** that a link points to a record some of the section's audience can't see.

**It can't reliably detect** that ordinary words give away a secret, including the words of a custom label. In `[Vex, the traitor](sable:record/…)`, the link is removed for players but "Vex, the traitor" stays, because someone typed it in a section players can read.

The DM is warned when saving such a link, when a section's audience widens, and when a linked record becomes hidden:

> **The party can't see "Vex", which this section links to.** They won't get the link, but they will still see any words you typed for it. Sable Atlas checks links, not the meaning of your text. Read the section for secrets before sharing it.

No warning means only that no such link was found. The app must never describe a section as free of secrets.

## Consequences

- Text stays readable and portable outside the app.
- Secrets are hidden by section, not mid-sentence.
- Removing an empty link can leave an odd gap in a sentence. "Preview as player" shows the DM the result.

## Required tests

- Rename a target: every link still works and empty labels show the new name.
- Plant links to hidden records in each form and place. No ID or hidden name appears in any player text, preview, suggestion, search result, count or export.
- Links with odd capitals, encoding or extra characters are refused.
- A custom label is delivered as typed and the DM is warned, which records the limitation as intended behavior.
