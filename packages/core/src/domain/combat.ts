/** Encounter & Combat initiative state machine (pure TS). */

export type ConditionEntry = {
  name: string;
  roundsRemaining: number | null; // null = indefinite
};

export type Combatant = {
  id: string;
  name: string;
  side: 'party' | 'enemy' | 'neutral';
  initiative: number;
  initiativeMod: number;
  hp: number;
  maxHp: number;
  tempHp: number;
  ac: number;
  concentration: boolean;
  conditions: ConditionEntry[];
  notes: string;
  characterId?: string | null;
  wikiId?: string | null;
  tokenId?: string | null;
  audience: 'dm' | 'party';
};

export type EncounterData = {
  name: string;
  description: string;
  sceneId?: string | null;
  active: boolean;
  round: number;
  activeIndex: number;
  combatants: Combatant[];
  notes: string;
};

export const COMMON_CONDITIONS = [
  'Blinded',
  'Charmed',
  'Deafened',
  'Frightened',
  'Grappled',
  'Incapacitated',
  'Invisible',
  'Paralyzed',
  'Petrified',
  'Poisoned',
  'Prone',
  'Restrained',
  'Stunned',
  'Unconscious',
  'Exhausted',
] as const;

export function sortCombatants(combatants: readonly Combatant[]): Combatant[] {
  return [...combatants].sort((a, b) => {
    if (b.initiative !== a.initiative) return b.initiative - a.initiative;
    if (b.initiativeMod !== a.initiativeMod) return b.initiativeMod - a.initiativeMod;
    return a.name.localeCompare(b.name);
  });
}

export function applyDamageOrHeal(
  combatant: Combatant,
  delta: number, // negative = damage, positive = heal
): Combatant {
  if (delta >= 0) {
    return { ...combatant, hp: Math.min(combatant.maxHp, combatant.hp + delta) };
  }
  let remaining = Math.abs(delta);
  let tempHp = combatant.tempHp;
  if (tempHp > 0) {
    const absorbed = Math.min(tempHp, remaining);
    tempHp -= absorbed;
    remaining -= absorbed;
  }
  return {
    ...combatant,
    tempHp,
    hp: Math.max(0, combatant.hp - remaining),
  };
}

export function advanceTurn(
  encounter: EncounterData,
  direction: 1 | -1 = 1,
): EncounterData {
  if (encounter.combatants.length === 0) return encounter;
  const count = encounter.combatants.length;
  let nextIndex = encounter.activeIndex + direction;
  let round = encounter.round;

  if (nextIndex >= count) {
    nextIndex = 0;
    round += 1;
  } else if (nextIndex < 0) {
    nextIndex = count - 1;
    round = Math.max(1, round - 1);
  }

  // Decrement finite conditions on the combatant whose turn just ended when moving forward
  const combatants = encounter.combatants.map((c, idx) => {
    if (direction === 1 && idx === encounter.activeIndex) {
      const nextConditions = c.conditions
        .map((cond) =>
          cond.roundsRemaining === null
            ? cond
            : { ...cond, roundsRemaining: cond.roundsRemaining - 1 },
        )
        .filter((cond) => cond.roundsRemaining === null || cond.roundsRemaining > 0);
      return { ...c, conditions: nextConditions };
    }
    return c;
  });

  return { ...encounter, round, activeIndex: nextIndex, combatants };
}
