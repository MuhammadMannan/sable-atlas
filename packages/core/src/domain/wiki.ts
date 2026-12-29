/** Worldwiki & Codex domain model (pure TS, no DOM). */

export const WIKI_CATEGORIES = [
  'character',
  'location',
  'settlement',
  'region',
  'faction',
  'deity',
  'creature',
  'item',
  'event',
  'lore',
] as const;

export type WikiCategory = (typeof WIKI_CATEGORIES)[number];

export const WIKI_CATEGORY_LABELS: Record<WikiCategory, string> = {
  character: 'Character / NPC',
  location: 'Location',
  settlement: 'City / Settlement',
  region: 'Region / Continent',
  faction: 'Faction',
  deity: 'Deity / Religion',
  creature: 'Creature / Monster',
  item: 'Item / Artifact',
  event: 'Historical Event',
  lore: 'Lore',
};

export const RELATIONSHIP_KINDS = [
  'rules',
  'member-of',
  'located-in',
  'allied-with',
  'rival-of',
  'quest-giver',
  'contains',
  'owns',
  'related',
] as const;

export type RelationshipKind = (typeof RELATIONSHIP_KINDS)[number];

export const RELATIONSHIP_LABELS: Record<RelationshipKind, string> = {
  rules: 'Rules',
  'member-of': 'Member of',
  'located-in': 'Located in',
  'allied-with': 'Allied with',
  'rival-of': 'Rival of',
  'quest-giver': 'Quest giver for',
  contains: 'Contains',
  owns: 'Owns',
  related: 'Related to',
};

export type WikiMeta = {
  title: string;
  category: WikiCategory;
  subtitle?: string;
  tags: string[];
  pinned?: boolean;
  parentId?: string | null;
  portraitAssetId?: string | null;
  linkedMapId?: string | null;
  eraDate?: string | null;
  sortOrder?: number;
};

export type WikiRelationship = {
  id: string;
  kind: RelationshipKind;
  targetId: string;
  note?: string;
};

export type WikiSectionTemplate = {
  key: string;
  heading: string;
  prompt: string;
  defaultAudience: 'dm' | 'party';
};

export const WIKI_TEMPLATES: Record<WikiCategory, readonly WikiSectionTemplate[]> = {
  character: [
    {
      key: 'overview',
      heading: 'Overview',
      prompt: 'Appearance, role, and first impression.',
      defaultAudience: 'party',
    },
    {
      key: 'personality',
      heading: 'Personality & Voice',
      prompt: 'Mannerisms, goals, and speech patterns.',
      defaultAudience: 'dm',
    },
    {
      key: 'secrets',
      heading: 'Secrets & Hooks',
      prompt: 'Hidden motives, plot ties, or leverages.',
      defaultAudience: 'dm',
    },
  ],
  location: [
    {
      key: 'overview',
      heading: 'Overview',
      prompt: 'Sensory details, atmosphere, and key landmarks.',
      defaultAudience: 'party',
    },
    {
      key: 'features',
      heading: 'Notable Features',
      prompt: 'Interactive elements, hazards, or encounters.',
      defaultAudience: 'dm',
    },
    {
      key: 'secrets',
      heading: 'Hidden Chambers & Secrets',
      prompt: 'Traps, secret doors, and concealed lore.',
      defaultAudience: 'dm',
    },
  ],
  settlement: [
    {
      key: 'overview',
      heading: 'Overview',
      prompt: 'Population, tone, architecture, and reputation.',
      defaultAudience: 'party',
    },
    {
      key: 'districts',
      heading: 'Districts & Landmarks',
      prompt: 'Key streets, inns, temples, and markets.',
      defaultAudience: 'party',
    },
    {
      key: 'politics',
      heading: 'Power & Factions',
      prompt: 'Who rules, tensions, and underground actors.',
      defaultAudience: 'dm',
    },
  ],
  region: [
    {
      key: 'overview',
      heading: 'Geography & Climate',
      prompt: 'Terrain, weather, borders, and travel feel.',
      defaultAudience: 'party',
    },
    {
      key: 'history',
      heading: 'History',
      prompt: 'Old empires, scars of war, and myths.',
      defaultAudience: 'party',
    },
    {
      key: 'threats',
      heading: 'Active Threats',
      prompt: 'Roaming hazards, factions, and secrets.',
      defaultAudience: 'dm',
    },
  ],
  faction: [
    {
      key: 'overview',
      heading: 'Mandate & Symbol',
      prompt: 'Public reputation, crest, and ideology.',
      defaultAudience: 'party',
    },
    {
      key: 'structure',
      heading: 'Hierarchy & Members',
      prompt: 'Leadership, ranks, and strongholds.',
      defaultAudience: 'dm',
    },
    {
      key: 'agenda',
      heading: 'Current Agenda',
      prompt: 'Active plots, enemies, and resources.',
      defaultAudience: 'dm',
    },
  ],
  deity: [
    {
      key: 'overview',
      heading: 'Domains & Dogma',
      prompt: 'Portfolio, symbols, and tenets.',
      defaultAudience: 'party',
    },
    {
      key: 'worship',
      heading: 'Clergy & Rites',
      prompt: 'Temples, holidays, and taboos.',
      defaultAudience: 'party',
    },
    {
      key: 'truth',
      heading: 'Hidden Truth',
      prompt: 'Cosmic role, rivals, or true origin.',
      defaultAudience: 'dm',
    },
  ],
  creature: [
    {
      key: 'overview',
      heading: 'Appearance & Ecology',
      prompt: 'Habitat, behavior, and legends.',
      defaultAudience: 'party',
    },
    {
      key: 'tactics',
      heading: 'Combat Tactics',
      prompt: 'How it fights, weaknesses, and morale.',
      defaultAudience: 'dm',
    },
    {
      key: 'loot',
      heading: 'Harvest & Treasure',
      prompt: 'Trophies, parts, or hoard items.',
      defaultAudience: 'dm',
    },
  ],
  item: [
    {
      key: 'overview',
      heading: 'Description',
      prompt: 'Form, materials, and visible markings.',
      defaultAudience: 'party',
    },
    {
      key: 'properties',
      heading: 'Properties & Rules',
      prompt: 'Mechanics, charges, and attunement.',
      defaultAudience: 'dm',
    },
    {
      key: 'origin',
      heading: 'Provenance & Curse',
      prompt: 'Maker, history, and hidden drawbacks.',
      defaultAudience: 'dm',
    },
  ],
  event: [
    {
      key: 'overview',
      heading: 'What Happened',
      prompt: 'Public account of the event.',
      defaultAudience: 'party',
    },
    {
      key: 'aftermath',
      heading: 'Aftermath & Consequences',
      prompt: 'How the world changed afterward.',
      defaultAudience: 'party',
    },
    {
      key: 'truth',
      heading: 'What Really Happened',
      prompt: 'Secret causes and witnesses.',
      defaultAudience: 'dm',
    },
  ],
  lore: [
    {
      key: 'overview',
      heading: 'Entry',
      prompt: 'Lore text, myths, or codex entry.',
      defaultAudience: 'party',
    },
    {
      key: 'notes',
      heading: 'DM Notes',
      prompt: 'Context, contradictions, and future twists.',
      defaultAudience: 'dm',
    },
  ],
};

export type WikiTreeNode = {
  id: string;
  title: string;
  category: WikiCategory;
  parentId: string | null;
  children: WikiTreeNode[];
};

export function buildWikiTree(
  items: readonly {
    id: string;
    title: string;
    category: WikiCategory;
    parentId?: string | null;
  }[],
): WikiTreeNode[] {
  const byId = new Map<string, WikiTreeNode>();
  for (const item of items) {
    byId.set(item.id, {
      id: item.id,
      title: item.title,
      category: item.category,
      parentId: item.parentId ?? null,
      children: [],
    });
  }
  const roots: WikiTreeNode[] = [];
  for (const node of byId.values()) {
    const parent =
      node.parentId && node.parentId !== node.id ? byId.get(node.parentId) : undefined;
    if (parent && !wouldCreateWikiCycle(byId, node.id, parent.id)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortNodes = (list: WikiTreeNode[]) => {
    list.sort((a, b) => a.title.localeCompare(b.title));
    for (const node of list) sortNodes(node.children);
  };
  sortNodes(roots);
  return roots;
}

function wouldCreateWikiCycle(
  byId: Map<string, WikiTreeNode>,
  childId: string,
  parentId: string,
): boolean {
  let cursor: string | null = parentId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === childId) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return false;
}
