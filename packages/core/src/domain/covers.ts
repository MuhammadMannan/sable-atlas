/** Built-in graphic-novel cover catalog (ADR 0013). */
export type CoverId =
  | 'obsidian-citadel'
  | 'ember-spire'
  | 'astral-astrolabe'
  | 'sunken-vault'
  | 'iron-reach'
  | 'ashen-frontier';

export type CoverMeta = {
  id: CoverId;
  label: string;
  subtitle: string;
};

export const CAMPAIGN_COVERS: readonly CoverMeta[] = [
  { id: 'obsidian-citadel', label: 'Obsidian Citadel', subtitle: 'Monolith & fog' },
  { id: 'ember-spire', label: 'Ember Spire', subtitle: 'Furnace tower' },
  { id: 'astral-astrolabe', label: 'Astral Astrolabe', subtitle: 'Celestial rings' },
  { id: 'sunken-vault', label: 'Sunken Vault', subtitle: 'Drowned arches' },
  { id: 'iron-reach', label: 'Iron Reach', subtitle: 'Ridge & keep' },
  { id: 'ashen-frontier', label: 'Ashen Frontier', subtitle: 'Road & ruins' },
];

export const DEFAULT_COVER_ID: CoverId = 'obsidian-citadel';
