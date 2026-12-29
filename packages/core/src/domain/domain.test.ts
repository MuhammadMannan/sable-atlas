import { describe, expect, it } from 'vitest';
import { formatBytes, MAX_ASSET_BYTES, validateAssetFile } from './assets';
import {
  absoluteDayToDate,
  advanceFantasyDate,
  CALENDAR_PRESETS,
  calculateJourneyDays,
  dateToAbsoluteDay,
  formatFantasyDate,
} from './calendar';
import { advanceTurn, applyDamageOrHeal, sortCombatants, type Combatant } from './combat';
import {
  generate2DDungeon,
  generate2DWorldMap,
  generate3DEnvironment,
} from './generators';
import { createBlank2DMap, createBlank3DMap } from './maps';
import {
  cameraRay,
  hexToRgb,
  intersectRayAabb,
  intersectRayPlaneY,
  mat4Identity,
  mat4LookAt,
  mat4Multiply,
  mat4Perspective,
  normalize3,
  projectPoint,
  vec3,
} from './math3d';
import { questProgress, wouldCreateQuestCycle } from './quests';
import { buildCampaignTimeline } from './sessions';
import { buildWikiTree } from './wiki';

describe('wiki domain', () => {
  it('builds sorted hierarchical trees, handles missing parents, and breaks cycles safely', () => {
    const tree = buildWikiTree([
      { id: 'r', title: 'Reach', category: 'region', parentId: null },
      { id: 'b', title: 'Brinehollow', category: 'settlement', parentId: 'r' },
      { id: 'a', title: 'Ashwick', category: 'settlement', parentId: 'r' },
      { id: 'orphan', title: 'Orphan Isle', category: 'location', parentId: 'missing' },
      { id: 'self', title: 'Self Loop', category: 'lore', parentId: 'self' },
      { id: 'c1', title: 'Cycle One', category: 'lore', parentId: 'c2' },
      { id: 'c2', title: 'Cycle Two', category: 'lore', parentId: 'c1' },
    ]);

    const reach = tree.find((n) => n.id === 'r');
    expect(reach?.children.map((c) => c.id)).toEqual(['a', 'b']);
    expect(tree.some((n) => n.id === 'orphan')).toBe(true);
    expect(tree.some((n) => n.id === 'self')).toBe(true);
    // Neither node in a 2-node cycle may be dropped.
    const flatIds = new Set<string>();
    const visit = (nodes: typeof tree) => {
      for (const n of nodes) {
        flatIds.add(n.id);
        visit(n.children);
      }
    };
    visit(tree);
    expect(flatIds).toEqual(new Set(['r', 'b', 'a', 'orphan', 'self', 'c1', 'c2']));
  });
});

describe('maps and procedural generators', () => {
  it('creates JSON-serializable blank 2D and 3D map documents with valid invariants', () => {
    const m2d = createBlank2DMap();
    expect(JSON.parse(JSON.stringify(m2d))).toEqual(m2d);
    expect(m2d.floors[0]?.layers.some((l) => l.audience === 'dm')).toBe(true);

    const m3d = createBlank3DMap(12, 10, 2);
    expect(m3d.terrain.heights).toHaveLength(120);
    expect(m3d.terrain.materials).toHaveLength(120);
    expect(JSON.parse(JSON.stringify(m3d))).toEqual(m3d);
  });

  it('generates deterministic 2D dungeons with non-overlapping rooms and isolated DM secrets', () => {
    const first = generate2DDungeon(42, { roomCount: 6 });
    const second = generate2DDungeon(42, { roomCount: 6 });
    const other = generate2DDungeon(99, { roomCount: 6 });
    expect(first).toEqual(second);
    expect(first).not.toEqual(other);

    const layers = first.floors[0]?.layers ?? [];
    const dmLayer = layers.find((l) => l.audience === 'dm');
    expect(dmLayer?.elements.every((e) => e.audience === 'dm')).toBe(true);

    const roomRects =
      layers
        .find((l) => l.id === 'layer-terrain')
        ?.elements.filter((e) => e.kind === 'shape') ?? [];
    expect(roomRects.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < roomRects.length; i += 1) {
      for (let j = i + 1; j < roomRects.length; j += 1) {
        const a = roomRects[i];
        const b = roomRects[j];
        if (!a || !b) continue;
        const overlaps =
          a.x < b.x + (b.width ?? 0) &&
          a.x + (a.width ?? 0) > b.x &&
          a.y < b.y + (b.height ?? 0) &&
          a.y + (a.height ?? 0) > b.y;
        expect(overlaps).toBe(false);
      }
    }
  });

  it('generates deterministic 2D world maps and valid 3D environments for all presets', () => {
    const w1 = generate2DWorldMap(7);
    expect(w1).toEqual(generate2DWorldMap(7));
    const continent = w1.floors[0]?.layers[0]?.elements.find((e) => e.kind === 'region');
    expect((continent?.points?.length ?? 0) >= 12).toBe(true);

    for (const preset of ['dungeon', 'tavern', 'outdoor'] as const) {
      const env = generate3DEnvironment(13, preset);
      expect(env).toEqual(generate3DEnvironment(13, preset));
      const cells = env.terrain.cols * env.terrain.rows;
      expect(env.terrain.heights).toHaveLength(cells);
      expect(env.terrain.materials).toHaveLength(cells);
      expect(env.terrain.heights.every((h) => Number.isFinite(h))).toBe(true);
      expect(env.objects.length).toBeGreaterThan(0);
      for (const obj of env.objects) {
        expect(Number.isFinite(obj.position.x)).toBe(true);
        expect(Number.isFinite(obj.position.y)).toBe(true);
        expect(Number.isFinite(obj.position.z)).toBe(true);
      }
    }
  });
});

describe('math3d', () => {
  it('handles zero-vector normalization, matrix identity, and lookAt projection', () => {
    expect(normalize3(vec3(0, 0, 0))).toEqual(vec3(0, 1, 0));
    const id = mat4Identity();
    const p = mat4Perspective(Math.PI / 3, 16 / 9, 0.1, 100);
    expect(mat4Multiply(id, p)).toEqual(p);

    const view = mat4LookAt(vec3(0, 5, 10), vec3(0, 0, 0));
    const vp = mat4Multiply(p, view);
    const center = projectPoint(vp, vec3(0, 0, 0));
    expect(center.ndcX).toBeCloseTo(0, 4);
    expect(center.ndcY).toBeCloseTo(0, 4);
    expect(center.w).toBeGreaterThan(0);
  });

  it('intersects rays with horizontal planes and AABBs accurately', () => {
    const ray = cameraRay(vec3(0, 10, 10), vec3(0, 0, 0), 0, 0, Math.PI / 3, 1);
    const ground = intersectRayPlaneY(ray, 0);
    expect(ground?.x).toBeCloseTo(0, 4);
    expect(ground?.y).toBeCloseTo(0, 4);
    expect(ground?.z).toBeCloseTo(0, 4);

    // Parallel ray misses plane.
    expect(
      intersectRayPlaneY({ origin: vec3(0, 2, 0), direction: vec3(1, 0, 0) }, 0),
    ).toBeNull();
    // Plane behind camera misses.
    expect(
      intersectRayPlaneY({ origin: vec3(0, 2, 0), direction: vec3(0, 1, 0) }, 0),
    ).toBeNull();

    const box = { min: vec3(-1, -1, -1), max: vec3(1, 1, 1) };
    expect(intersectRayAabb(ray, box)).toBeGreaterThan(0);
    expect(
      intersectRayAabb({ origin: vec3(5, 5, 5), direction: vec3(1, 0, 0) }, box),
    ).toBeNull();
    expect(
      intersectRayAabb({ origin: vec3(0, 0, 0), direction: vec3(0, 0, -1) }, box),
    ).toBe(0);
    expect(
      intersectRayAabb({ origin: vec3(0, 0, 5), direction: vec3(0, 0, 1) }, box),
    ).toBeNull();
  });

  it('parses valid hex colors and falls back safely', () => {
    const [r, g, b] = hexToRgb('#ff8000');
    expect(r).toBeCloseTo(1, 3);
    expect(g).toBeCloseTo(128 / 255, 3);
    expect(b).toBeCloseTo(0, 3);
    expect(hexToRgb('bad')).toEqual([0.5, 0.5, 0.5]);
  });
});

describe('combat', () => {
  const make = (over: Partial<Combatant>): Combatant => ({
    id: 'c',
    name: 'Hero',
    side: 'party',
    initiative: 10,
    initiativeMod: 0,
    hp: 20,
    maxHp: 20,
    tempHp: 0,
    ac: 15,
    concentration: false,
    conditions: [],
    notes: '',
    audience: 'party',
    ...over,
  });

  it('sorts combatants deterministically without mutating input', () => {
    const list = [
      make({ id: 'a', name: 'Zed', initiative: 12, initiativeMod: 2 }),
      make({ id: 'b', name: 'Aria', initiative: 12, initiativeMod: 2 }),
      make({ id: 'c', name: 'Brute', initiative: 12, initiativeMod: 4 }),
      make({ id: 'd', name: 'First', initiative: 18, initiativeMod: 1 }),
    ];
    const snapshot = list.map((c) => c.id);
    expect(sortCombatants(list).map((c) => c.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(list.map((c) => c.id)).toEqual(snapshot);
  });

  it('absorbs damage with temp HP and clamps HP between 0 and maxHp', () => {
    const hit = applyDamageOrHeal(make({ hp: 10, maxHp: 20, tempHp: 5 }), -8);
    expect(hit.tempHp).toBe(0);
    expect(hit.hp).toBe(7);

    const overkill = applyDamageOrHeal(hit, -50);
    expect(overkill.hp).toBe(0);

    const healed = applyDamageOrHeal(overkill, 100);
    expect(healed.hp).toBe(20);
  });

  it('advances rounds, wraps backwards without going below round 1, and ticks conditions', () => {
    const empty = {
      name: 'Empty',
      description: '',
      active: true,
      round: 1,
      activeIndex: 0,
      combatants: [],
      notes: '',
    };
    expect(advanceTurn(empty)).toEqual(empty);

    const encounter = {
      ...empty,
      combatants: [
        make({
          id: 'a',
          conditions: [
            { name: 'Stunned', roundsRemaining: 1 },
            { name: 'Poisoned', roundsRemaining: null },
          ],
        }),
        make({ id: 'b' }),
      ],
    };
    const next = advanceTurn(encounter, 1);
    expect(next.activeIndex).toBe(1);
    expect(next.round).toBe(1);
    expect(next.combatants[0]?.conditions).toEqual([
      { name: 'Poisoned', roundsRemaining: null },
    ]);

    const wrapped = advanceTurn(next, 1);
    expect(wrapped.activeIndex).toBe(0);
    expect(wrapped.round).toBe(2);

    const back = advanceTurn(encounter, -1);
    expect(back.activeIndex).toBe(1);
    expect(back.round).toBe(1);
  });
});

describe('quests, calendar, assets, and sessions', () => {
  it('computes quest progress and detects dependency cycles without rejecting diamonds', () => {
    expect(questProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
    expect(
      questProgress([
        { id: '1', text: 'A', completed: true, audience: 'party' },
        { id: '2', text: 'B', completed: false, audience: 'party' },
        { id: '3', text: 'C', completed: false, audience: 'party' },
      ]),
    ).toEqual({ done: 1, total: 3, percent: 33 });

    const quests = [
      { id: 'q1', dependencyIds: ['q2', 'q3'] },
      { id: 'q2', dependencyIds: ['q4'] },
      { id: 'q3', dependencyIds: ['q4'] },
      { id: 'q4', dependencyIds: [] },
    ];
    expect(wouldCreateQuestCycle(quests, 'q1', 'q1')).toBe(true);
    expect(wouldCreateQuestCycle(quests, 'q4', 'q1')).toBe(true);
    expect(wouldCreateQuestCycle(quests, 'q2', 'q3')).toBe(false);
  });

  it('round-trips fantasy dates across all presets and calculates travel days', () => {
    for (const preset of Object.values(CALENDAR_PRESETS)) {
      const start = { year: preset.currentDate.year, monthIndex: 0, day: 1 };
      const abs = dateToAbsoluteDay(start, preset.months);
      expect(absoluteDayToDate(abs, preset.months)).toEqual(start);

      const yearEnd = advanceFantasyDate(start, -1, preset.months);
      expect(yearEnd.year).toBe(start.year - 1);
      expect(yearEnd.monthIndex).toBe(preset.months.length - 1);
      expect(yearEnd.day).toBe(preset.months.at(-1)?.days);

      const forward = advanceFantasyDate(yearEnd, 1, preset.months);
      expect(forward).toEqual(start);
      expect(formatFantasyDate(start, preset)).toContain(String(start.year));
    }

    expect(calculateJourneyDays(0, 'normal', 'road')).toBe(0);
    expect(calculateJourneyDays(-10, 'normal', 'road')).toBe(0);
    expect(calculateJourneyDays(48, 'fast', 'road')).toBeLessThan(
      calculateJourneyDays(48, 'slow', 'mountains'),
    );
  });

  it('validates asset files strictly and formats byte sizes', () => {
    expect(validateAssetFile('image/png', 0)).toBeTruthy();
    expect(validateAssetFile('image/png', MAX_ASSET_BYTES + 1)).toBeTruthy();
    expect(validateAssetFile('image/svg+xml', 100)).toBeTruthy();
    expect(validateAssetFile('text/html', 100)).toBeTruthy();
    expect(validateAssetFile('application/javascript', 100)).toBeTruthy();
    expect(validateAssetFile('', 100)).toBeTruthy();
    expect(validateAssetFile('image/png', MAX_ASSET_BYTES)).toBeNull();
    expect(validateAssetFile('model/gltf-binary', 2048)).toBeNull();

    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.00 MB');
  });

  it('sorts campaign timeline events without mutating input', () => {
    const events = [
      {
        id: '2',
        kind: 'session' as const,
        title: 'Second',
        dateLabel: 'Day 2',
        sortKey: '0002',
        summary: '',
        routeHint: 'sessions' as const,
        recordId: 'r2',
      },
      {
        id: '1',
        kind: 'wiki-event' as const,
        title: 'First',
        dateLabel: 'Day 1',
        sortKey: '0001',
        summary: '',
        routeHint: 'wiki' as const,
        recordId: 'r1',
      },
    ];
    expect(buildCampaignTimeline(events).map((e) => e.id)).toEqual(['1', '2']);
    expect(events.map((e) => e.id)).toEqual(['2', '1']);
  });
});
