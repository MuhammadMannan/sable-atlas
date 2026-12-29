/**
 * System-neutral, data-driven ruleset definitions and adapter contracts (ADR 0009).
 * No commercial game system or copyrighted rulebook text is encoded here.
 */

export type AttributeDefinition = {
  id: string;
  label: string;
  min: number;
  max: number;
  defaultValue: number;
};

export type DerivedValueDefinition = {
  id: string;
  label: string;
  formula: string;
};

export type ResourceDefinition = {
  id: string;
  label: string;
  minFormula: string;
  maxFormula: string;
  defaultFormula: string;
  resetOn?: string[];
};

export type SkillDefinition = {
  id: string;
  label: string;
  formula: string;
  group?: string;
};

export type AbilityDefinition = {
  id: string;
  label: string;
  kind: string;
  formula?: string;
  resourceCost?: { resourceId: string; amount: number };
};

export type ConditionDefinition = {
  id: string;
  label: string;
  /** Map of target variable path (e.g. `derived.defense` or `skills.stealth`) to delta formula. */
  modifiers: Record<string, string>;
  defaultDuration?: number | null;
};

export type ProgressionDefinition = {
  minLevel: number;
  maxLevel: number;
  /** Thresholds per level for display/advancement (length optional). */
  thresholds?: number[];
  /** Level-scoped derived formulas exposed under `@progression.<key>`. */
  derivedByLevel: Record<string, string>;
};

export type EncounterModel =
  | { kind: 'initiative'; initiativeFormula: string }
  | { kind: 'sides' }
  | { kind: 'phases'; phases: string[] }
  | { kind: 'freeform' };

export type RulesetDefinition = {
  id: string;
  version: string;
  name: string;
  attributes: AttributeDefinition[];
  derived: DerivedValueDefinition[];
  resources: ResourceDefinition[];
  skills: SkillDefinition[];
  abilities: AbilityDefinition[];
  conditions: ConditionDefinition[];
  progression?: ProgressionDefinition;
  encounterModel: EncounterModel;
};

export type ActorState = {
  id: string;
  type: string;
  level?: number;
  attributes: Record<string, number>;
  resources: Record<string, number>;
  proficiencies?: Record<string, number>;
  activeConditions: string[];
  customVars?: Record<string, number>;
};

export type Tracker = {
  id: string;
  label: string;
  current: number;
  min: number;
  max: number;
};

export type ActionDefinition = {
  id: string;
  label: string;
  kind: string;
  formula?: string;
  resourceCost?: { resourceId: string; amount: number };
};

export type ActionEffect =
  | { kind: 'resource-delta'; resourceId: string; delta: number }
  | { kind: 'note'; text: string };

export type DerivedActor = {
  attributes: Record<string, number>;
  progression: Record<string, number>;
  derived: Record<string, number>;
  skills: Record<string, number>;
  resources: Record<string, { current: number; min: number; max: number }>;
  trackers: Tracker[];
  warnings: string[];
};

export type RulesetValidationError = {
  path: string;
  message: string;
};

export type RulesetValidationResult =
  { valid: true } | { valid: false; errors: RulesetValidationError[] };

/** Pure adapter interface aligned with ADR 0009. Never stores data, renders UI, or rolls dice. */
export interface RulesetAdapter {
  readonly id: string;
  readonly version: string;
  readonly definition: RulesetDefinition;
  derive(actor: ActorState): DerivedActor;
  actions(actor: ActorState): ActionDefinition[];
  resolve(
    actionId: string,
    rollTotal: number | undefined,
    actor: ActorState,
  ): ActionEffect[];
  trackers(actor: ActorState): Tracker[];
  migrate(data: unknown, fromVersion: string): unknown;
}
