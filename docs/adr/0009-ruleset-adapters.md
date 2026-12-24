# 0009: Ruleset adapters

Status: accepted, 2026-12-24. **Documented only.** Implementation starts in Phase 4, and the types below are contract sketches.

## Context

Tabletop systems differ in more than numbers. Some have no hit points, armor class, initiative or attributes. D&D is the first supported system, but the core must not assume it.

## Decision

The core knows actors, items, encounters, resources and rolls. An adapter gives them meaning.

```ts
interface RulesetAdapter {
  id: string; // 'dnd5e-2014', 'dnd5e-2024'
  version: string;
  actorTypes: Record<string, { schema: Schema; sheet: SheetDefinition }>;
  itemTypes: Record<string, { schema: Schema }>;
  derive(actor: Actor, context: RuleContext): DerivedValues;
  actions(actor: Actor, context: RuleContext): ActionDefinition[];
  resolve(action: ActionInput, rolls: RollResult[], context: RuleContext): Effect[];
  encounter: EncounterModel;
  trackers(actor: Actor): Tracker[];
  migrate(data: unknown, fromVersion: string): unknown;
}
```

| Concept          | What the adapter decides                                             |
| ---------------- | -------------------------------------------------------------------- |
| Character sheets | A declarative layout, or a custom component for built-in systems     |
| Formulas         | Expressions such as `1d20 + @abilities.dex.mod`                      |
| Conditions       | Modifiers and how long they last                                     |
| Resources        | Generic trackers: hit points, spell slots, stress, clocks            |
| Combat           | Initiative, sides, phases or no turn order                           |
| Inventory        | Slots, weight and currency. The core handles containers and quantity |

- Adapter functions are pure. They never store data, draw UI or roll dice.
- The session authority rolls, then passes the results to `resolve`.
- Formulas use a small parser. They never run as JavaScript.
- D&D 5e 2014 and 2024 are separate adapters that share helpers. Moving a campaign between them is an explicit migration.
- Homebrew is data layered over an adapter. Third-party code plugins are deferred.
- Rules text and data live apart from adapter code, under their own licenses. See [licensing](../licensing.md).

## Consequences

- A small test system with no hit points or initiative runs in CI, so D&D assumptions in the core fail a test.
- Automation starts small: calculations, rolls, damage and conditions. Automating every spell isn't a goal.
- Until Phase 4, tokens use generic trackers and need no adapter.
