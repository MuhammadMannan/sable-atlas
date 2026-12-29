/**
 * Deterministic seeded PRNG & procedural generators for 2D & 3D maps.
 * Pure TypeScript, zero external dependencies.
 */

import {
  ENVIRONMENT_PRESETS,
  type Map2DDocument,
  type Map2DElement,
  type Map3DDocument,
  type Map3DObject,
  type Material3DId,
} from './maps';

/** Fast deterministic seeded PRNG (Mulberry32). */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

const ROOM_NAMES = [
  'Entry Vestibule',
  'Lantern Hall',
  'Sunken Cloister',
  'Reliquary',
  'Watch Chamber',
  'Cistern Vault',
  'Scriptorium',
  'Sanctum',
  'Ash Crypt',
  'Brazier Court',
];

export type DungeonGenOptions = {
  cols?: number;
  rows?: number;
  cellSize?: number;
  roomCount?: number;
};

/** Generates a 2D dungeon document with rooms, corridors, walls, doors, lights, and labels. */
export function generate2DDungeon(
  seed: number,
  { cols = 28, rows = 20, cellSize = 48, roomCount = 6 }: DungeonGenOptions = {},
): Map2DDocument {
  const rng = createRng(seed);
  type Room = {
    x: number;
    y: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
    name: string;
  };
  const rooms: Room[] = [];

  for (
    let attempt = 0;
    attempt < roomCount * 14 && rooms.length < roomCount;
    attempt += 1
  ) {
    const w = randInt(rng, 4, 7);
    const h = randInt(rng, 4, 6);
    const x = randInt(rng, 1, cols - w - 2);
    const y = randInt(rng, 1, rows - h - 2);
    const overlaps = rooms.some(
      (r) => x < r.x + r.w + 1 && x + w + 1 > r.x && y < r.y + r.h + 1 && y + h + 1 > r.y,
    );
    if (overlaps) continue;
    rooms.push({
      x,
      y,
      w,
      h,
      cx: x + Math.floor(w / 2),
      cy: y + Math.floor(h / 2),
      name:
        ROOM_NAMES[rooms.length % ROOM_NAMES.length] ??
        `Room ${String(rooms.length + 1)}`,
    });
  }

  const terrainElements: Map2DElement[] = [];
  const structElements: Map2DElement[] = [];
  const labelElements: Map2DElement[] = [];

  // Rooms (floors + walls + lights + labels)
  rooms.forEach((room, i) => {
    const px = room.x * cellSize;
    const py = room.y * cellSize;
    const pw = room.w * cellSize;
    const ph = room.h * cellSize;

    terrainElements.push({
      id: `gen-room-${String(i)}`,
      kind: 'shape',
      kindVersion: 1,
      shapeType: 'rect',
      x: px,
      y: py,
      width: pw,
      height: ph,
      fillColor: i % 2 === 0 ? '#2b303a' : '#262b33',
      color: '#4e5561',
      strokeWidth: 2,
      opacity: 1,
      audience: 'public',
    });

    // Outer perimeter walls
    const walls: [number, number, number, number][] = [
      [px, py, px + pw, py],
      [px + pw, py, px + pw, py + ph],
      [px + pw, py + ph, px, py + ph],
      [px, py + ph, px, py],
    ];
    walls.forEach(([x1, y1, x2, y2], wi) => {
      structElements.push({
        id: `gen-wall-${String(i)}-${String(wi)}`,
        kind: 'wall',
        kindVersion: 1,
        x: x1,
        y: y1,
        points: [
          { x: x1, y: y1 },
          { x: x2, y: y2 },
        ],
        color: '#b8b1a3',
        strokeWidth: 6,
        opacity: 1,
        audience: 'public',
      });
    });

    // Torch / brazier light
    structElements.push({
      id: `gen-light-${String(i)}`,
      kind: 'light',
      kindVersion: 1,
      x: (room.cx + 0.5) * cellSize,
      y: (room.cy + 0.5) * cellSize,
      radius: cellSize * 3.2,
      color: '#d9894b',
      opacity: 0.28,
      label: 'Brazier',
      audience: 'public',
    });

    labelElements.push({
      id: `gen-label-${String(i)}`,
      kind: 'text',
      kindVersion: 1,
      x: px + pw / 2,
      y: py + 18,
      label: room.name,
      fontSize: 13,
      color: '#e9e1d1',
      audience: 'party',
    });
  });

  // Corridors & doors connecting sequential rooms
  for (let i = 1; i < rooms.length; i += 1) {
    const a = rooms[i - 1];
    const b = rooms[i];
    if (!a || !b) continue;
    const x1 = (a.cx + 0.5) * cellSize;
    const y1 = (a.cy + 0.5) * cellSize;
    const x2 = (b.cx + 0.5) * cellSize;
    const y2 = (b.cy + 0.5) * cellSize;
    const midX = x2;
    const midY = y1;

    terrainElements.push({
      id: `gen-corridor-${String(i)}`,
      kind: 'path',
      kindVersion: 1,
      x: 0,
      y: 0,
      points: [
        { x: x1, y: y1 },
        { x: midX, y: midY },
        { x: x2, y: y2 },
      ],
      color: '#343a46',
      strokeWidth: cellSize * 0.9,
      opacity: 1,
      audience: 'public',
    });

    structElements.push({
      id: `gen-door-${String(i)}`,
      kind: 'door',
      kindVersion: 1,
      x: midX - cellSize * 0.35,
      y: midY - 6,
      width: cellSize * 0.7,
      height: 12,
      color: '#d9894b',
      doorOpen: false,
      doorLocked: i === rooms.length - 1,
      label: i === rooms.length - 1 ? 'Iron Door (Locked)' : 'Oak Door',
      audience: 'public',
    });
  }

  const lastRoom = rooms.at(-1);

  return {
    version: 1,
    backgroundColor: '#14171c',
    floors: [
      {
        id: 'floor-1',
        name: 'Dungeon Level 1',
        elevation: 0,
        audience: 'public',
        layers: [
          {
            id: 'layer-bg',
            name: 'Background',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: [],
          },
          {
            id: 'layer-terrain',
            name: 'Rooms & Corridors',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: terrainElements,
          },
          {
            id: 'layer-struct',
            name: 'Walls, Doors & Lights',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: structElements,
          },
          {
            id: 'layer-labels',
            name: 'Labels & Markers',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: labelElements,
          },
          {
            id: 'layer-dm',
            name: 'DM Secrets',
            visible: true,
            locked: false,
            opacity: 0.9,
            audience: 'dm',
            elements: lastRoom
              ? [
                  {
                    id: 'gen-dm-note',
                    kind: 'marker',
                    kindVersion: 1,
                    x: (lastRoom.cx + 0.5) * cellSize,
                    y: (lastRoom.cy + 0.5) * cellSize,
                    color: '#a64e50',
                    label: 'Secret Cache',
                    audience: 'dm',
                  },
                ]
              : [],
          },
        ],
      },
    ],
  };
}

/** Generates a 2D stylized world/region map with landmasses, regions, rivers, and settlements. */
export function generate2DWorldMap(
  seed: number,
  width = 1440,
  height = 960,
): Map2DDocument {
  const rng = createRng(seed);
  const cx = width * 0.5;
  const cy = height * 0.5;

  const coastPoints: { x: number; y: number }[] = [];
  const vertices = 18;
  for (let i = 0; i < vertices; i += 1) {
    const angle = (i / vertices) * Math.PI * 2;
    const rx = width * (0.31 + (rng() - 0.5) * 0.14);
    const ry = height * (0.3 + (rng() - 0.5) * 0.14);
    coastPoints.push({
      x: Math.round(cx + Math.cos(angle) * rx),
      y: Math.round(cy + Math.sin(angle) * ry),
    });
  }

  const regions: Map2DElement[] = [
    {
      id: 'gen-continent',
      kind: 'region',
      kindVersion: 1,
      x: 0,
      y: 0,
      points: coastPoints,
      fillColor: '#363d46',
      color: '#629d98',
      strokeWidth: 3,
      opacity: 0.95,
      label: 'The Shattered Reach',
      audience: 'public',
    },
    {
      id: 'gen-river',
      kind: 'path',
      kindVersion: 1,
      x: 0,
      y: 0,
      points: [
        { x: cx - 120, y: cy - 160 },
        { x: cx - 40, y: cy - 40 },
        { x: cx + 25, y: cy + 80 },
        { x: cx + 110, y: cy + 210 },
      ],
      color: '#629d98',
      strokeWidth: 6,
      opacity: 0.9,
      label: 'Serpent River',
      audience: 'public',
    },
  ];

  const settlementNames = [
    'Ashwick Port',
    'Highwatch Spire',
    'Cinderford',
    'Brinehollow',
    'Kael-Vorn Ruins',
  ];
  const markers: Map2DElement[] = settlementNames.map((name, i) => {
    const angle = (i / settlementNames.length) * Math.PI * 2 + rng() * 0.5;
    const dist = 0.42 + rng() * 0.25;
    const x = Math.round(cx + Math.cos(angle) * width * 0.22 * dist);
    const y = Math.round(cy + Math.sin(angle) * height * 0.22 * dist);
    return {
      id: `gen-settlement-${String(i)}`,
      kind: 'marker',
      kindVersion: 1,
      x,
      y,
      color: i === 4 ? '#a64e50' : '#d9894b',
      label: name,
      audience: 'public',
    };
  });

  return {
    version: 1,
    backgroundColor: '#19222b',
    floors: [
      {
        id: 'floor-world',
        name: 'Surface',
        elevation: 0,
        audience: 'public',
        layers: [
          {
            id: 'layer-land',
            name: 'Landmass & Rivers',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: regions,
          },
          {
            id: 'layer-places',
            name: 'Settlements & Landmarks',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: markers,
          },
          {
            id: 'layer-dm',
            name: 'DM Secrets',
            visible: true,
            locked: false,
            opacity: 0.9,
            audience: 'dm',
            elements: [],
          },
        ],
      },
    ],
  };
}

export type Scene3DPreset = 'dungeon' | 'tavern' | 'outdoor';

/**
 * Generates a rich, fully editable 3D map document with terrain elevations,
 * modular structural pieces, props, and dynamic point lights.
 */
export function generate3DEnvironment(
  seed: number,
  preset: Scene3DPreset = 'dungeon',
): Map3DDocument {
  const rng = createRng(seed);
  const cols = 18;
  const rows = 18;
  const cellSize = 2;
  const heights = new Array<number>(cols * rows).fill(0);
  const materials = new Array<Material3DId>(cols * rows).fill(
    preset === 'outdoor' ? 'grass' : preset === 'tavern' ? 'timber' : 'slate',
  );
  const objects: Map3DObject[] = [];
  let objId = 1;
  const nextId = (prefix: string) => `${prefix}-${String(objId++)}`;

  const toWorld = (gx: number, gz: number) => ({
    x: (gx - cols / 2 + 0.5) * cellSize,
    z: (gz - rows / 2 + 0.5) * cellSize,
  });

  if (preset === 'dungeon') {
    // Raised sanctum dais on the north end
    for (let z = 0; z < rows; z += 1) {
      for (let x = 0; x < cols; x += 1) {
        const idx = z * cols + x;
        if (z <= 5 && x >= 4 && x <= 13) {
          heights[idx] = 1.2;
          materials[idx] = 'obsidian';
        } else if (x === 8 || x === 9) {
          materials[idx] = 'stone';
        } else {
          materials[idx] = (x + z) % 2 === 0 ? 'slate' : 'stone';
        }
      }
    }

    // Perimeter walls with south doorway
    for (let i = 2; i < 16; i += 1) {
      const north = toWorld(i, 1);
      objects.push({
        id: nextId('wall'),
        kind: 'wall',
        position: { x: north.x, y: 1.2, z: north.z },
        rotationY: 0,
        scale: { x: 1, y: 1.4, z: 1 },
        material: 'obsidian',
        audience: 'public',
      });
      if (i !== 8 && i !== 9) {
        const south = toWorld(i, 16);
        objects.push({
          id: nextId('wall'),
          kind: 'wall',
          position: { x: south.x, y: 0, z: south.z },
          rotationY: 0,
          scale: { x: 1, y: 1.1, z: 1 },
          material: 'stone',
          audience: 'public',
        });
      }
    }
    for (let z = 2; z < 16; z += 1) {
      const west = toWorld(2, z);
      const east = toWorld(15, z);
      objects.push(
        {
          id: nextId('wall'),
          kind: 'wall',
          position: { x: west.x, y: z <= 5 ? 0.6 : 0, z: west.z },
          rotationY: Math.PI / 2,
          scale: { x: 1, y: 1.2, z: 1 },
          material: 'stone',
          audience: 'public',
        },
        {
          id: nextId('wall'),
          kind: 'wall',
          position: { x: east.x, y: z <= 5 ? 0.6 : 0, z: east.z },
          rotationY: Math.PI / 2,
          scale: { x: 1, y: 1.2, z: 1 },
          material: 'stone',
          audience: 'public',
        },
      );
    }

    // Main double door
    const doorPos = toWorld(8.5, 16);
    objects.push({
      id: nextId('door'),
      kind: 'door',
      label: 'Vault Gate',
      position: { x: doorPos.x, y: 0, z: doorPos.z },
      rotationY: 0,
      scale: { x: 1.8, y: 1.1, z: 1 },
      material: 'timber',
      doorOpen: false,
      audience: 'public',
    });

    // Grand stairs up to dais
    for (const sx of [7.5, 9.5]) {
      const p = toWorld(sx, 6);
      objects.push({
        id: nextId('stairs'),
        kind: 'stairs',
        position: { x: p.x, y: 0, z: p.z },
        rotationY: 0,
        scale: { x: 1, y: 0.65, z: 1 },
        material: 'stone',
        audience: 'public',
      });
    }

    // Fluted colonnade & glowing braziers
    for (const pz of [8, 12]) {
      for (const px of [5, 12]) {
        const p = toWorld(px, pz);
        objects.push({
          id: nextId('pillar'),
          kind: 'pillar',
          position: { x: p.x, y: 0, z: p.z },
          rotationY: 0,
          scale: { x: 1, y: 1.3, z: 1 },
          material: 'stone',
          audience: 'public',
        });
      }
      const leftBrazier = toWorld(6.5, pz);
      const rightBrazier = toWorld(10.5, pz);
      for (const bp of [leftBrazier, rightBrazier]) {
        objects.push({
          id: nextId('brazier'),
          kind: 'brazier',
          label: 'Ember Brazier',
          position: { x: bp.x, y: 0, z: bp.z },
          rotationY: 0,
          scale: { x: 0.9, y: 0.9, z: 0.9 },
          material: 'ember',
          lightColor: '#f29a4f',
          lightRadius: 11,
          lightIntensity: 1.5,
          audience: 'public',
        });
      }
    }

    // Sanctum Altar & Arcane Crystal
    const altarPos = toWorld(8.5, 3);
    objects.push({
      id: nextId('altar'),
      kind: 'altar',
      label: 'Shattered Lantern Altar',
      position: { x: altarPos.x, y: 1.2, z: altarPos.z },
      rotationY: 0,
      scale: { x: 1.3, y: 1, z: 1.1 },
      material: 'obsidian',
      audience: 'public',
    });
    objects.push({
      id: nextId('crystal'),
      kind: 'crystal',
      label: 'Lantern Shard',
      position: { x: altarPos.x, y: 2.3, z: altarPos.z },
      rotationY: rng() * Math.PI,
      scale: { x: 0.75, y: 1.1, z: 0.75 },
      material: 'teal',
      lightColor: '#69c2ba',
      lightRadius: 12,
      lightIntensity: 1.8,
      audience: 'public',
    });

    // Treasure Chest (DM secret behind pillar)
    const chestPos = toWorld(13.5, 3);
    objects.push({
      id: nextId('chest'),
      kind: 'chest',
      label: 'Hidden Reliquary',
      position: { x: chestPos.x, y: 1.2, z: chestPos.z },
      rotationY: -Math.PI / 2,
      scale: { x: 0.9, y: 0.9, z: 0.9 },
      material: 'gold',
      audience: 'dm',
    });

    return {
      version: 1,
      terrain: { cols, rows, cellSize, heights, materials, waterLevel: null },
      objects,
      markers: [
        {
          id: 'm-sanctum',
          label: 'Sanctum Dais',
          position: { x: altarPos.x, y: 4.3, z: altarPos.z },
          color: '#629d98',
          audience: 'party',
        },
        {
          id: 'm-gate',
          label: 'South Entry',
          position: { x: doorPos.x, y: 3.1, z: doorPos.z },
          color: '#d9894b',
          audience: 'public',
        },
      ],
      environment: { ...ENVIRONMENT_PRESETS['dungeon-torch'] },
    };
  }

  if (preset === 'tavern') {
    for (let z = 0; z < rows; z += 1) {
      for (let x = 0; x < cols; x += 1) {
        const idx = z * cols + x;
        materials[idx] = x >= 3 && x <= 14 && z >= 3 && z <= 14 ? 'timber' : 'stone';
        heights[idx] = z <= 5 && x >= 11 && x <= 14 ? 0.6 : 0;
      }
    }
    for (let i = 3; i <= 14; i += 1) {
      const north = toWorld(i, 3);
      objects.push({
        id: nextId('wall'),
        kind: 'wall',
        position: { x: north.x, y: 0, z: north.z },
        rotationY: 0,
        scale: { x: 1, y: 1, z: 1 },
        material: 'timber',
        audience: 'public',
      });
    }
    for (const [tx, tz] of [
      [5.5, 7],
      [9.5, 7],
      [5.5, 11],
      [9.5, 11],
    ] as const) {
      const p = toWorld(tx, tz);
      objects.push({
        id: nextId('table'),
        kind: 'table',
        label: 'Oak Table',
        position: { x: p.x, y: 0, z: p.z },
        rotationY: 0,
        scale: { x: 1.2, y: 1, z: 0.9 },
        material: 'timber',
        audience: 'public',
      });
    }
    const hearth = toWorld(8.5, 4);
    objects.push({
      id: nextId('brazier'),
      kind: 'brazier',
      label: 'Hearth Fire',
      position: { x: hearth.x, y: 0, z: hearth.z },
      rotationY: 0,
      scale: { x: 1.2, y: 1, z: 1.2 },
      material: 'ember',
      lightColor: '#ffaa5e',
      lightRadius: 15,
      lightIntensity: 1.9,
      audience: 'public',
    });
    for (const [cx, cz] of [
      [4, 4],
      [13, 12],
      [13, 13.2],
    ] as const) {
      const p = toWorld(cx, cz);
      objects.push({
        id: nextId('crate'),
        kind: 'crate',
        position: { x: p.x, y: 0, z: p.z },
        rotationY: rng() * 0.4,
        scale: { x: 0.85, y: 0.85, z: 0.85 },
        material: 'timber',
        audience: 'public',
      });
    }
    return {
      version: 1,
      terrain: { cols, rows, cellSize, heights, materials, waterLevel: null },
      objects,
      markers: [
        {
          id: 'm-hearth',
          label: 'Common Room',
          position: { x: hearth.x, y: 3, z: hearth.z + 4 },
          color: '#d9894b',
          audience: 'public',
        },
      ],
      environment: { ...ENVIRONMENT_PRESETS['golden-hour'] },
    };
  }

  // Outdoor woodland clearing with rolling hills, stream, bridge, trees, and rocks
  for (let z = 0; z < rows; z += 1) {
    for (let x = 0; x < cols; x += 1) {
      const idx = z * cols + x;
      const dist = Math.hypot(x - cols / 2, z - rows / 2);
      const stream = Math.abs(x - (8.5 + Math.sin(z * 0.45) * 1.4));
      if (stream < 1.35) {
        heights[idx] = -0.8;
        materials[idx] = 'water';
      } else if (dist > 6.5) {
        const hillHeight = Math.min(2.6, (dist - 6.5) * 0.45 + rng() * 0.35);
        heights[idx] = hillHeight;
        materials[idx] = hillHeight > 1.6 ? 'stone' : 'moss';
      } else {
        heights[idx] = (rng() - 0.5) * 0.18;
        materials[idx] = Math.abs(z - 9) < 1.2 ? 'dirt' : 'grass';
      }
    }
  }
  const bridgePos = toWorld(8.5, 9);
  objects.push({
    id: nextId('bridge'),
    kind: 'bridge',
    label: 'Old Crossing',
    position: { x: bridgePos.x, y: 0.05, z: bridgePos.z },
    rotationY: 0,
    scale: { x: 1.9, y: 1, z: 1.2 },
    material: 'timber',
    audience: 'public',
  });
  for (let i = 0; i < 14; i += 1) {
    const gx = randInt(rng, 1, cols - 2);
    const gz = randInt(rng, 1, rows - 2);
    const idx = gz * cols + gx;
    if (materials[idx] === 'water' || (Math.abs(gx - 8.5) < 3 && Math.abs(gz - 9) < 2))
      continue;
    const p = toWorld(gx, gz);
    const y = Math.max(0, heights[idx] ?? 0);
    objects.push({
      id: nextId(i % 3 === 0 ? 'rock' : 'tree'),
      kind: i % 3 === 0 ? 'rock' : 'tree',
      position: { x: p.x, y, z: p.z },
      rotationY: rng() * Math.PI * 2,
      scale: {
        x: 0.8 + rng() * 0.55,
        y: 0.85 + rng() * 0.7,
        z: 0.8 + rng() * 0.55,
      },
      material: i % 3 === 0 ? 'stone' : 'moss',
      audience: 'public',
    });
  }
  const campPos = toWorld(12, 9);
  objects.push({
    id: nextId('brazier'),
    kind: 'brazier',
    label: 'Wayfarer Fire',
    position: { x: campPos.x, y: Math.max(0, heights[9 * cols + 12] ?? 0), z: campPos.z },
    rotationY: 0,
    scale: { x: 0.7, y: 0.65, z: 0.7 },
    material: 'ember',
    lightColor: '#f5a65b',
    lightRadius: 11,
    lightIntensity: 1.4,
    audience: 'public',
  });

  return {
    version: 1,
    terrain: { cols, rows, cellSize, heights, materials, waterLevel: -0.2 },
    objects,
    markers: [
      {
        id: 'm-bridge',
        label: 'Old Crossing',
        position: { x: bridgePos.x, y: 2.8, z: bridgePos.z },
        color: '#629d98',
        audience: 'public',
      },
    ],
    environment: { ...ENVIRONMENT_PRESETS['golden-hour'] },
  };
}
