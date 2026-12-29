/**
 * Data-driven ruleset validator, pure adapter factory, registry, and neutral reference systems.
 */

import {
  evaluateFormulaAst,
  extractFormulaVariables,
  parseFormula,
  type FormulaAst,
} from './formula';
import type {
  ActionDefinition,
  ActionEffect,
  ActorState,
  DerivedActor,
  RulesetAdapter,
  RulesetDefinition,
  RulesetValidationError,
  RulesetValidationResult,
  Tracker,
} from './types';

const ID_RE = /^[a-z][a-z0-9_-]*$/;

/** Validates a ruleset definition including unique IDs, formula syntax, and dependency cycles. */
export function validateRulesetDefinition(
  def: RulesetDefinition,
): RulesetValidationResult {
  const errors: RulesetValidationError[] = [];
  const checkId = (id: string, path: string) => {
    if (!ID_RE.test(id)) {
      errors.push({
        path,
        message: `ID "${id}" must start with a lowercase letter and contain only a-z, 0-9, "_", or "-".`,
      });
    }
  };
  const checkUnique = (ids: string[], path: string) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) {
        errors.push({ path, message: `Duplicate ID "${id}".` });
      }
      seen.add(id);
    }
  };

  checkId(def.id, 'id');
  if (!def.version.trim())
    errors.push({ path: 'version', message: 'Version is required.' });
  if (!def.name.trim()) errors.push({ path: 'name', message: 'Name is required.' });

  checkUnique(
    def.attributes.map((a) => a.id),
    'attributes',
  );
  checkUnique(
    def.derived.map((d) => d.id),
    'derived',
  );
  checkUnique(
    def.resources.map((r) => r.id),
    'resources',
  );
  checkUnique(
    def.skills.map((s) => s.id),
    'skills',
  );
  checkUnique(
    def.abilities.map((a) => a.id),
    'abilities',
  );
  checkUnique(
    def.conditions.map((c) => c.id),
    'conditions',
  );

  const knownAttributeIds = new Set(def.attributes.map((a) => a.id));
  const knownDerivedIds = new Set(def.derived.map((d) => d.id));
  const knownProgressionIds = new Set(Object.keys(def.progression?.derivedByLevel ?? {}));
  const knownSkillIds = new Set(def.skills.map((s) => s.id));
  const knownResourceIds = new Set(def.resources.map((r) => r.id));

  for (const attr of def.attributes) {
    checkId(attr.id, `attributes.${attr.id}`);
    if (!Number.isFinite(attr.min) || !Number.isFinite(attr.max) || attr.min > attr.max) {
      errors.push({
        path: `attributes.${attr.id}`,
        message: 'Attribute bounds must satisfy min <= max.',
      });
    }
    if (attr.defaultValue < attr.min || attr.defaultValue > attr.max) {
      errors.push({
        path: `attributes.${attr.id}`,
        message: 'Default value must lie within [min, max].',
      });
    }
  }

  const checkVarPath = (varPath: string, path: string, allowDerived: boolean) => {
    const parts = varPath.split('.');
    const root = parts[0];
    const key = parts[1];
    if (root === 'level' || root === 'proficiencies' || root === 'custom') return;
    if (root === 'attributes') {
      if (!key || !knownAttributeIds.has(key)) {
        errors.push({ path, message: `Unknown attribute variable "@${varPath}".` });
      }
      return;
    }
    if (root === 'progression') {
      if (!key || !knownProgressionIds.has(key)) {
        errors.push({ path, message: `Unknown progression variable "@${varPath}".` });
      }
      return;
    }
    if (root === 'derived') {
      if (!allowDerived || !key || !knownDerivedIds.has(key)) {
        errors.push({ path, message: `Unknown derived variable "@${varPath}".` });
      }
      return;
    }
    if (root === 'skills') {
      if (!key || !knownSkillIds.has(key)) {
        errors.push({ path, message: `Unknown skill variable "@${varPath}".` });
      }
      return;
    }
    if (root === 'resources') {
      if (!key || !knownResourceIds.has(key)) {
        errors.push({ path, message: `Unknown resource variable "@${varPath}".` });
      }
      return;
    }
    errors.push({ path, message: `Unknown variable namespace "@${varPath}".` });
  };

  if (def.progression) {
    const { minLevel, maxLevel, derivedByLevel } = def.progression;
    if (
      !Number.isInteger(minLevel) ||
      !Number.isInteger(maxLevel) ||
      minLevel > maxLevel
    ) {
      errors.push({
        path: 'progression',
        message: 'Progression bounds must satisfy integer minLevel <= maxLevel.',
      });
    }
    for (const [key, formula] of Object.entries(derivedByLevel)) {
      checkId(key, `progression.derivedByLevel.${key}`);
      const parsed = parseFormula(formula, { allowDice: false });
      if (!parsed.ok) {
        errors.push({
          path: `progression.derivedByLevel.${key}`,
          message: parsed.message,
        });
      } else {
        for (const v of extractFormulaVariables(parsed.ast)) {
          if (v !== 'level' && !v.startsWith('attributes.') && !v.startsWith('custom.')) {
            errors.push({
              path: `progression.derivedByLevel.${key}`,
              message: `Progression formula may only reference @level, @attributes.*, or @custom.*, got "@${v}".`,
            });
          }
        }
      }
    }
  }

  // Derived values: parse & collect dependency edges for cycle detection.
  const derivedDeps = new Map<string, string[]>();
  for (const item of def.derived) {
    checkId(item.id, `derived.${item.id}`);
    const parsed = parseFormula(item.formula, { allowDice: false });
    if (!parsed.ok) {
      errors.push({ path: `derived.${item.id}`, message: parsed.message });
      continue;
    }
    const deps: string[] = [];
    for (const v of extractFormulaVariables(parsed.ast)) {
      checkVarPath(v, `derived.${item.id}`, true);
      if (v.startsWith('derived.')) {
        const dep = v.slice('derived.'.length);
        if (dep) deps.push(dep);
      }
    }
    derivedDeps.set(item.id, deps);
  }
  const order = topoSort(
    def.derived.map((d) => d.id),
    derivedDeps,
  );
  if (!order) {
    errors.push({
      path: 'derived',
      message: 'Derived values contain a dependency cycle.',
    });
  }

  for (const res of def.resources) {
    checkId(res.id, `resources.${res.id}`);
    for (const [field, formula] of [
      ['minFormula', res.minFormula],
      ['maxFormula', res.maxFormula],
      ['defaultFormula', res.defaultFormula],
    ] as const) {
      const parsed = parseFormula(formula, { allowDice: false });
      if (!parsed.ok) {
        errors.push({ path: `resources.${res.id}.${field}`, message: parsed.message });
      } else {
        for (const v of extractFormulaVariables(parsed.ast)) {
          checkVarPath(v, `resources.${res.id}.${field}`, true);
        }
      }
    }
  }

  for (const skill of def.skills) {
    checkId(skill.id, `skills.${skill.id}`);
    const parsed = parseFormula(skill.formula, { allowDice: false });
    if (!parsed.ok) {
      errors.push({ path: `skills.${skill.id}`, message: parsed.message });
    } else {
      for (const v of extractFormulaVariables(parsed.ast)) {
        checkVarPath(v, `skills.${skill.id}`, true);
      }
    }
  }

  for (const ability of def.abilities) {
    checkId(ability.id, `abilities.${ability.id}`);
    if (ability.formula) {
      const parsed = parseFormula(ability.formula, { allowDice: true });
      if (!parsed.ok) {
        errors.push({ path: `abilities.${ability.id}.formula`, message: parsed.message });
      }
    }
    if (ability.resourceCost) {
      if (!knownResourceIds.has(ability.resourceCost.resourceId)) {
        errors.push({
          path: `abilities.${ability.id}.resourceCost`,
          message: `Unknown resource "${ability.resourceCost.resourceId}".`,
        });
      }
      if (
        !Number.isFinite(ability.resourceCost.amount) ||
        ability.resourceCost.amount < 0
      ) {
        errors.push({
          path: `abilities.${ability.id}.resourceCost`,
          message: 'Resource cost must be a non-negative finite number.',
        });
      }
    }
  }

  for (const condition of def.conditions) {
    checkId(condition.id, `conditions.${condition.id}`);
    for (const [target, formula] of Object.entries(condition.modifiers)) {
      const parsed = parseFormula(formula, { allowDice: false });
      if (!parsed.ok) {
        errors.push({
          path: `conditions.${condition.id}.modifiers.${target}`,
          message: parsed.message,
        });
      }
      if (!target.startsWith('derived.') && !target.startsWith('skills.')) {
        errors.push({
          path: `conditions.${condition.id}.modifiers.${target}`,
          message: `Condition modifier target "${target}" must start with "derived." or "skills.".`,
        });
      }
    }
  }

  if (def.encounterModel.kind === 'initiative') {
    const parsed = parseFormula(def.encounterModel.initiativeFormula, {
      allowDice: true,
    });
    if (!parsed.ok) {
      errors.push({ path: 'encounterModel.initiativeFormula', message: parsed.message });
    }
  } else if (
    def.encounterModel.kind === 'phases' &&
    def.encounterModel.phases.length === 0
  ) {
    errors.push({
      path: 'encounterModel.phases',
      message: 'Phase encounter model needs at least one phase.',
    });
  }

  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

function topoSort(ids: string[], deps: Map<string, string[]>): string[] | null {
  const known = new Set(ids);
  const visited = new Map<string, 'visiting' | 'done'>();
  const result: string[] = [];

  const visit = (id: string): boolean => {
    const state = visited.get(id);
    if (state === 'visiting') return false;
    if (state === 'done') return true;
    visited.set(id, 'visiting');
    for (const dep of deps.get(id) ?? []) {
      if (known.has(dep) && !visit(dep)) return false;
    }
    visited.set(id, 'done');
    result.push(id);
    return true;
  };

  for (const id of ids) {
    if (!visit(id)) return null;
  }
  return result;
}

/** Creates a validated, pure RulesetAdapter from a data-driven RulesetDefinition. */
export function createDataDrivenAdapter(def: RulesetDefinition): RulesetAdapter {
  const validation = validateRulesetDefinition(def);
  if (!validation.valid) {
    const summary = validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(`Invalid ruleset definition "${def.id}": ${summary}`);
  }

  const progAsts = new Map<string, FormulaAst>();
  for (const [k, f] of Object.entries(def.progression?.derivedByLevel ?? {})) {
    const res = parseFormula(f, { allowDice: false });
    if (res.ok) progAsts.set(k, res.ast);
  }

  const derivedAsts = new Map<string, FormulaAst>();
  const derivedDeps = new Map<string, string[]>();
  for (const item of def.derived) {
    const res = parseFormula(item.formula, { allowDice: false });
    if (res.ok) {
      derivedAsts.set(item.id, res.ast);
      derivedDeps.set(
        item.id,
        extractFormulaVariables(res.ast)
          .filter((v) => v.startsWith('derived.'))
          .map((v) => v.slice('derived.'.length)),
      );
    }
  }
  const derivedOrder =
    topoSort(
      def.derived.map((d) => d.id),
      derivedDeps,
    ) ?? [];

  const resourceAsts = new Map<
    string,
    { min: FormulaAst; max: FormulaAst; def: FormulaAst }
  >();
  for (const res of def.resources) {
    const min = parseFormula(res.minFormula, { allowDice: false });
    const max = parseFormula(res.maxFormula, { allowDice: false });
    const d = parseFormula(res.defaultFormula, { allowDice: false });
    if (min.ok && max.ok && d.ok) {
      resourceAsts.set(res.id, { min: min.ast, max: max.ast, def: d.ast });
    }
  }

  const skillAsts = new Map<string, FormulaAst>();
  for (const skill of def.skills) {
    const parsed = parseFormula(skill.formula, { allowDice: false });
    if (parsed.ok) skillAsts.set(skill.id, parsed.ast);
  }

  const conditionMap = new Map(def.conditions.map((c) => [c.id, c]));

  function derive(actor: ActorState): DerivedActor {
    const warnings: string[] = [];
    const attributes: Record<string, number> = {};
    for (const attr of def.attributes) {
      const raw = actor.attributes[attr.id];
      const val =
        typeof raw === 'number' && Number.isFinite(raw) ? raw : attr.defaultValue;
      attributes[attr.id] = Math.min(attr.max, Math.max(attr.min, val));
    }

    const level =
      def.progression && typeof actor.level === 'number'
        ? Math.min(
            def.progression.maxLevel,
            Math.max(def.progression.minLevel, actor.level),
          )
        : (def.progression?.minLevel ?? 1);

    const context: Record<string, unknown> = {
      level,
      attributes,
      progression: {},
      derived: {},
      skills: {},
      resources: {},
      proficiencies: actor.proficiencies ?? {},
      custom: actor.customVars ?? {},
    };

    const progression: Record<string, number> = {};
    for (const [k, ast] of progAsts) {
      const res = evaluateFormulaAst(ast, context);
      if (res.ok) progression[k] = res.value;
      else warnings.push(`progression.${k}: ${res.message}`);
    }
    context['progression'] = progression;

    const derived: Record<string, number> = {};
    for (const id of derivedOrder) {
      const ast = derivedAsts.get(id);
      if (!ast) continue;
      const res = evaluateFormulaAst(ast, context);
      if (res.ok) {
        derived[id] = res.value;
        context['derived'] = derived;
      } else {
        warnings.push(`derived.${id}: ${res.message}`);
      }
    }

    const skills: Record<string, number> = {};
    for (const skill of def.skills) {
      const ast = skillAsts.get(skill.id);
      if (!ast) continue;
      const res = evaluateFormulaAst(ast, context);
      if (res.ok) skills[skill.id] = res.value;
      else warnings.push(`skills.${skill.id}: ${res.message}`);
    }
    context['skills'] = skills;

    // Apply active condition modifiers deterministically to derived values and skills.
    for (const condId of actor.activeConditions) {
      const cond = conditionMap.get(condId);
      if (!cond) continue;
      for (const [target, modFormula] of Object.entries(cond.modifiers)) {
        const parsed = parseFormula(modFormula, { allowDice: false });
        if (!parsed.ok) continue;
        const delta = evaluateFormulaAst(parsed.ast, context);
        if (!delta.ok) {
          warnings.push(`condition.${condId}.${target}: ${delta.message}`);
          continue;
        }
        if (target.startsWith('derived.')) {
          const key = target.slice('derived.'.length);
          if (Object.hasOwn(derived, key)) {
            derived[key] = (derived[key] ?? 0) + delta.value;
          }
        } else if (target.startsWith('skills.')) {
          const key = target.slice('skills.'.length);
          if (Object.hasOwn(skills, key)) {
            skills[key] = (skills[key] ?? 0) + delta.value;
          }
        }
      }
    }

    const resources: Record<string, { current: number; min: number; max: number }> = {};
    const trackers: Tracker[] = [];
    for (const res of def.resources) {
      const asts = resourceAsts.get(res.id);
      if (!asts) continue;
      const minR = evaluateFormulaAst(asts.min, context);
      const maxR = evaluateFormulaAst(asts.max, context);
      const defR = evaluateFormulaAst(asts.def, context);
      const min = minR.ok ? minR.value : 0;
      const max = maxR.ok ? Math.max(min, maxR.value) : min;
      const fallback = defR.ok ? defR.value : min;
      const rawCurrent = actor.resources[res.id];
      const current = Math.min(
        max,
        Math.max(
          min,
          typeof rawCurrent === 'number' && Number.isFinite(rawCurrent)
            ? rawCurrent
            : fallback,
        ),
      );
      resources[res.id] = { current, min, max };
      trackers.push({ id: res.id, label: res.label, current, min, max });
    }

    return { attributes, progression, derived, skills, resources, trackers, warnings };
  }

  return {
    id: def.id,
    version: def.version,
    definition: def,
    derive,
    actions: (): ActionDefinition[] =>
      def.abilities.map((a) => ({
        id: a.id,
        label: a.label,
        kind: a.kind,
        ...(a.formula ? { formula: a.formula } : {}),
        ...(a.resourceCost ? { resourceCost: a.resourceCost } : {}),
      })),
    resolve(actionId: string, rollTotal: number | undefined): ActionEffect[] {
      const ability = def.abilities.find((a) => a.id === actionId);
      if (!ability) return [{ kind: 'note', text: `Unknown action "${actionId}".` }];
      const effects: ActionEffect[] = [];
      if (ability.resourceCost && ability.resourceCost.amount > 0) {
        effects.push({
          kind: 'resource-delta',
          resourceId: ability.resourceCost.resourceId,
          delta: -ability.resourceCost.amount,
        });
      }
      if (rollTotal !== undefined) {
        effects.push({
          kind: 'note',
          text: `${ability.label}: rolled ${String(rollTotal)}`,
        });
      }
      return effects;
    },
    trackers: (actor) => derive(actor).trackers,
    migrate: (data) => data,
  };
}

/** Registry holding validated ruleset adapters by ID. */
export function createRulesetRegistry(initial: readonly RulesetAdapter[] = []) {
  const adapters = new Map<string, RulesetAdapter>();
  for (const adapter of initial) adapters.set(adapter.id, adapter);
  return {
    register(adapter: RulesetAdapter): void {
      adapters.set(adapter.id, adapter);
    },
    get(id: string): RulesetAdapter | undefined {
      return adapters.get(id);
    },
    list(): RulesetAdapter[] {
      return [...adapters.values()];
    },
  };
}

/**
 * Minimal non-D&D narrative/clock system (ADR 0009 CI invariant).
 * Has NO hit points, NO armor class, and NO initiative.
 */
export const MINIMAL_CLOCKS_RULESET: RulesetDefinition = {
  id: 'minimal-clocks',
  version: '1.0.0',
  name: 'Minimal Clocks (Test System)',
  attributes: [
    { id: 'grit', label: 'Grit', min: 0, max: 4, defaultValue: 1 },
    { id: 'cunning', label: 'Cunning', min: 0, max: 4, defaultValue: 1 },
  ],
  derived: [
    {
      id: 'reserve',
      label: 'Reserve',
      formula: '@attributes.grit + @attributes.cunning',
    },
  ],
  resources: [
    {
      id: 'tension',
      label: 'Tension Clock',
      minFormula: '0',
      maxFormula: '6',
      defaultFormula: '0',
      resetOn: ['scene-end'],
    },
  ],
  skills: [{ id: 'sway', label: 'Sway', formula: '@attributes.cunning' }],
  abilities: [
    {
      id: 'push',
      label: 'Push Luck',
      kind: 'narrative',
      resourceCost: { resourceId: 'tension', amount: 1 },
    },
  ],
  conditions: [{ id: 'shaken', label: 'Shaken', modifiers: { 'skills.sway': '-1' } }],
  encounterModel: { kind: 'freeform' },
};

/**
 * Generic, system-neutral d20 fantasy ruleset definition.
 * Contains no proprietary game system names or copyrighted rulebook text.
 */
export const GENERIC_D20_RULESET: RulesetDefinition = {
  id: 'generic-d20',
  version: '1.0.0',
  name: 'Generic d20 Fantasy',
  attributes: [
    { id: 'might', label: 'Might', min: 1, max: 30, defaultValue: 10 },
    { id: 'agility', label: 'Agility', min: 1, max: 30, defaultValue: 10 },
    { id: 'vitality', label: 'Vitality', min: 1, max: 30, defaultValue: 10 },
    { id: 'intellect', label: 'Intellect', min: 1, max: 30, defaultValue: 10 },
    { id: 'insight', label: 'Insight', min: 1, max: 30, defaultValue: 10 },
    { id: 'presence', label: 'Presence', min: 1, max: 30, defaultValue: 10 },
  ],
  progression: {
    minLevel: 1,
    maxLevel: 20,
    derivedByLevel: {
      proficiency: '2 + floor((@level - 1) / 4)',
    },
  },
  derived: [
    {
      id: 'might_mod',
      label: 'Might Mod',
      formula: 'floor((@attributes.might - 10) / 2)',
    },
    {
      id: 'agility_mod',
      label: 'Agility Mod',
      formula: 'floor((@attributes.agility - 10) / 2)',
    },
    {
      id: 'vitality_mod',
      label: 'Vitality Mod',
      formula: 'floor((@attributes.vitality - 10) / 2)',
    },
    {
      id: 'intellect_mod',
      label: 'Intellect Mod',
      formula: 'floor((@attributes.intellect - 10) / 2)',
    },
    {
      id: 'insight_mod',
      label: 'Insight Mod',
      formula: 'floor((@attributes.insight - 10) / 2)',
    },
    {
      id: 'presence_mod',
      label: 'Presence Mod',
      formula: 'floor((@attributes.presence - 10) / 2)',
    },
    { id: 'defense', label: 'Defense', formula: '10 + @derived.agility_mod' },
    { id: 'awareness', label: 'Passive Awareness', formula: '10 + @derived.insight_mod' },
  ],
  resources: [
    {
      id: 'stamina',
      label: 'Stamina',
      minFormula: '0',
      maxFormula: 'max(1, 10 + @level * (4 + @derived.vitality_mod))',
      defaultFormula: 'max(1, 10 + @level * (4 + @derived.vitality_mod))',
      resetOn: ['rest'],
    },
  ],
  skills: [
    {
      id: 'athletics',
      label: 'Athletics',
      formula: '@derived.might_mod + @progression.proficiency',
      group: 'might',
    },
    {
      id: 'stealth',
      label: 'Stealth',
      formula: '@derived.agility_mod',
      group: 'agility',
    },
    { id: 'lore', label: 'Lore', formula: '@derived.intellect_mod', group: 'intellect' },
    {
      id: 'persuasion',
      label: 'Persuasion',
      formula: '@derived.presence_mod',
      group: 'presence',
    },
  ],
  abilities: [
    {
      id: 'strike',
      label: 'Strike',
      kind: 'attack',
      formula: '1d20 + @derived.might_mod + @progression.proficiency',
    },
    {
      id: 'surge',
      label: 'Second Breath',
      kind: 'utility',
      resourceCost: { resourceId: 'stamina', amount: 1 },
    },
  ],
  conditions: [
    {
      id: 'fatigued',
      label: 'Fatigued',
      modifiers: { 'derived.defense': '-2', 'skills.stealth': '-2' },
    },
  ],
  encounterModel: {
    kind: 'initiative',
    initiativeFormula: '1d20 + @derived.agility_mod',
  },
};
