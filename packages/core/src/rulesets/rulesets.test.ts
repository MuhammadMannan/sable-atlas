import { describe, expect, it } from 'vitest';
import {
  createDataDrivenAdapter,
  createRulesetRegistry,
  GENERIC_D20_RULESET,
  MINIMAL_CLOCKS_RULESET,
  validateRulesetDefinition,
} from './engine';
import {
  evaluateFormula,
  MAX_FORMULA_LENGTH,
  parseFormula,
  rollFormula,
} from './formula';
import type { RulesetDefinition } from './types';

describe('safe formula parser', () => {
  it('evaluates operator precedence, unary signs, parentheses, and approved functions', () => {
    expect(evaluateFormula('2 + 3 * 4')).toEqual({ ok: true, value: 14 });
    expect(evaluateFormula('(2 + 3) * 4')).toEqual({ ok: true, value: 20 });
    expect(evaluateFormula('10 - 3 - 2')).toEqual({ ok: true, value: 5 });
    expect(evaluateFormula('-(-5) + +3')).toEqual({ ok: true, value: 8 });
    expect(evaluateFormula('17 % 5')).toEqual({ ok: true, value: 2 });
    expect(evaluateFormula('floor(3.9) + ceil(1.1) + round(2.5) + abs(-4)')).toEqual({
      ok: true,
      value: 12,
    });
    expect(evaluateFormula('min(9, 4, 7) + max(1, 5, 3)')).toEqual({
      ok: true,
      value: 9,
    });
    expect(evaluateFormula('clamp(15, 0, 10)')).toEqual({ ok: true, value: 10 });
    expect(evaluateFormula('clamp(-3, 0, 10)')).toEqual({ ok: true, value: 0 });
  });

  it('resolves nested variables safely and blocks prototype pollution', () => {
    const vars = { attributes: { might: 16 }, level: 5 };
    expect(evaluateFormula('floor((@attributes.might - 10) / 2) + @level', vars)).toEqual(
      {
        ok: true,
        value: 8,
      },
    );
    expect(evaluateFormula('@attributes.missing', vars)).toMatchObject({
      ok: false,
      code: 'unknown-variable',
    });
    expect(evaluateFormula('@__proto__.polluted', vars)).toMatchObject({
      ok: false,
      code: 'syntax',
    });
    expect(evaluateFormula('@constructor', vars)).toMatchObject({
      ok: false,
      code: 'syntax',
    });
  });

  it('rejects invalid expressions, unknown functions, division by zero, and limits', () => {
    expect(evaluateFormula('')).toMatchObject({ ok: false, code: 'syntax' });
    expect(evaluateFormula('1 + * 2')).toMatchObject({ ok: false, code: 'syntax' });
    expect(evaluateFormula('(1 + 2')).toMatchObject({ ok: false, code: 'syntax' });
    expect(evaluateFormula('eval(1)')).toMatchObject({
      ok: false,
      code: 'unknown-function',
    });
    expect(evaluateFormula('Function(1)')).toMatchObject({
      ok: false,
      code: 'unknown-function',
    });
    expect(evaluateFormula('floor(1, 2)')).toMatchObject({ ok: false, code: 'arity' });
    expect(evaluateFormula('clamp(5, 10, 2)')).toMatchObject({
      ok: false,
      code: 'arity',
    });
    expect(evaluateFormula('10 / 0')).toMatchObject({
      ok: false,
      code: 'division-by-zero',
    });
    expect(evaluateFormula('10 % 0')).toMatchObject({
      ok: false,
      code: 'division-by-zero',
    });
    expect(evaluateFormula('1'.repeat(MAX_FORMULA_LENGTH + 1))).toMatchObject({
      ok: false,
      code: 'limit-exceeded',
    });
    expect(evaluateFormula('('.repeat(40) + '1' + ')'.repeat(40))).toMatchObject({
      ok: false,
      code: 'limit-exceeded',
    });
    expect(evaluateFormula('1e15')).toMatchObject({ ok: false, code: 'syntax' });
    expect(evaluateFormula('999999999999 * 10')).toMatchObject({
      ok: false,
      code: 'numeric-overflow',
    });
  });

  it('supports dice rolling with keep-highest/lowest and rejects dice in deterministic mode', () => {
    expect(evaluateFormula('2d6 + 3')).toMatchObject({
      ok: false,
      code: 'dice-not-allowed',
    });
    expect(parseFormula('101d6')).toMatchObject({ ok: false, code: 'limit-exceeded' });
    expect(parseFormula('2d1')).toMatchObject({ ok: false, code: 'limit-exceeded' });
    expect(parseFormula('2d6kh3')).toMatchObject({ ok: false, code: 'limit-exceeded' });

    const seq = [2, 6, 4, 1];
    let i = 0;
    const rng = () => seq[i++ % seq.length] ?? 1;
    const kh = rollFormula('4d6kh3 + @mod', { mod: 2 }, rng);
    expect(kh).toEqual({
      ok: true,
      total: 14,
      rolls: [{ sides: 6, values: [2, 6, 4, 1], kept: [6, 4, 2], total: 12 }],
    });

    i = 0;
    const kl = rollFormula('2d20kl1', {}, () => (i++ === 0 ? 18 : 5));
    expect(kl.ok).toBe(true);
    if (kl.ok) expect(kl.total).toBe(5);
  });
});

describe('data-driven rulesets', () => {
  it('validates rulesets and catches duplicates, bad formulas, unknown vars, and cycles', () => {
    expect(validateRulesetDefinition(MINIMAL_CLOCKS_RULESET)).toEqual({ valid: true });
    expect(validateRulesetDefinition(GENERIC_D20_RULESET)).toEqual({ valid: true });

    const broken: RulesetDefinition = {
      id: 'broken-set',
      version: '1.0.0',
      name: 'Broken',
      attributes: [
        { id: 'str', label: 'Str', min: 10, max: 1, defaultValue: 5 },
        { id: 'str', label: 'Dup', min: 1, max: 10, defaultValue: 5 },
      ],
      derived: [
        { id: 'a', label: 'A', formula: '@derived.b + 1' },
        { id: 'b', label: 'B', formula: '@derived.a + 1' },
        { id: 'bad', label: 'Bad', formula: '@attributes.nope + 1' },
      ],
      resources: [],
      skills: [],
      abilities: [],
      conditions: [],
      encounterModel: { kind: 'phases', phases: [] },
    };
    const res = validateRulesetDefinition(broken);
    expect(res.valid).toBe(false);
    if (!res.valid) {
      expect(res.errors.some((e) => e.message.includes('Duplicate ID'))).toBe(true);
      expect(res.errors.some((e) => e.message.includes('cycle'))).toBe(true);
      expect(res.errors.some((e) => e.message.includes('Unknown attribute'))).toBe(true);
      expect(res.errors.some((e) => e.message.includes('min <= max'))).toBe(true);
      expect(res.errors.some((e) => e.message.includes('at least one phase'))).toBe(true);
    }
  });

  it('runs a non-D&D clock-based system with no HP, AC, or initiative (ADR 0009)', () => {
    const adapter = createDataDrivenAdapter(MINIMAL_CLOCKS_RULESET);
    const derived = adapter.derive({
      id: 'hero-1',
      type: 'character',
      attributes: { grit: 2, cunning: 3 },
      resources: { tension: 2 },
      activeConditions: ['shaken'],
    });
    expect(derived.derived['reserve']).toBe(5);
    expect(derived.skills['sway']).toBe(2); // 3 - 1 from shaken
    expect(derived.trackers).toEqual([
      { id: 'tension', label: 'Tension Clock', current: 2, min: 0, max: 6 },
    ]);
    expect(derived.warnings).toEqual([]);
    expect(
      adapter.resolve('push', undefined, {
        id: 'hero-1',
        type: 'character',
        attributes: {},
        resources: {},
        activeConditions: [],
      }),
    ).toEqual([{ kind: 'resource-delta', resourceId: 'tension', delta: -1 }]);
  });

  it('derives attributes, progression scaling, resources, conditions, and registry lookups', () => {
    const adapter = createDataDrivenAdapter(GENERIC_D20_RULESET);
    const registry = createRulesetRegistry([adapter]);
    expect(registry.get('generic-d20')?.version).toBe('1.0.0');

    const derived = adapter.derive({
      id: 'hero-2',
      type: 'character',
      level: 5,
      attributes: {
        might: 16,
        agility: 14,
        vitality: 12,
        intellect: 10,
        insight: 14,
        presence: 8,
      },
      resources: {},
      activeConditions: ['fatigued'],
    });
    expect(derived.progression['proficiency']).toBe(3);
    expect(derived.derived['might_mod']).toBe(3);
    expect(derived.derived['defense']).toBe(10); // 10 + 2 (agility) - 2 (fatigued)
    expect(derived.skills['athletics']).toBe(6); // 3 + 3
    expect(derived.skills['stealth']).toBe(0); // 2 - 2 (fatigued)
    expect(derived.resources['stamina']).toEqual({ current: 35, min: 0, max: 35 }); // 10 + 5 * (4 + 1)
    expect(derived.warnings).toEqual([]);
  });
});
