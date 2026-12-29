/**
 * Renderer-independent Map Document (2D & 3D) and Scene / Token models (ADR 0007).
 * Maps are reusable location documents. Scenes store playthrough state (tokens, fog, doors).
 */

export const MAP_SCALES = [
  'world',
  'continent',
  'region',
  'city',
  'dungeon',
  'interior',
  'outdoor',
  'encounter',
] as const;

export type MapScale = (typeof MAP_SCALES)[number];

export const MAP_SCALE_LABELS: Record<MapScale, string> = {
  world: 'World',
  continent: 'Continent',
  region: 'Region',
  city: 'City / Town',
  dungeon: 'Dungeon',
  interior: 'Interior / Building',
  outdoor: 'Outdoor',
  encounter: 'Encounter Space',
};

export type MapMode = '2d' | '3d';

export type GridConfig = {
  kind: 'square' | 'hex' | 'none';
  cellSize: number; // map units per cell (2D) or world units (3D)
  unitValue: number; // e.g. 5
  unitLabel: string; // e.g. 'ft'
  color: string;
  opacity: number;
  visible: boolean;
  snap: boolean;
};

export type MapMeta = {
  name: string;
  description: string;
  mode: MapMode;
  scale: MapScale;
  folder: string;
  width: number;
  height: number;
  backgroundAssetId?: string | null;
  linkedWikiId?: string | null;
  pairedMapId?: string | null; // Optional link between 2D & 3D representations
  generator?: {
    id: string;
    version: string;
    seed: number;
    params: Record<string, unknown>;
  } | null;
  grid: GridConfig;
  requires?: string[];
};

// --- 2D Map Document (Floors -> Layers -> Elements) ---------------------------------------

export type Map2DElementKind =
  'image' | 'path' | 'shape' | 'region' | 'marker' | 'text' | 'wall' | 'door' | 'light';

export type Map2DElement = {
  id: string;
  kind: Map2DElementKind;
  kindVersion: number;
  x: number;
  y: number;
  width?: number;
  height?: number;
  rotation?: number;
  points?: { x: number; y: number }[];
  shapeType?: 'rect' | 'ellipse' | 'polygon';
  color?: string;
  fillColor?: string;
  strokeWidth?: number;
  opacity?: number;
  label?: string;
  fontSize?: number;
  assetId?: string;
  linkedWikiId?: string | null;
  radius?: number; // for lights
  doorOpen?: boolean;
  doorLocked?: boolean;
  locked?: boolean;
  edited?: boolean; // preserved on procedural regeneration
  audience: 'dm' | 'party' | 'public';
};

export type MapLayer = {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  audience: 'dm' | 'party' | 'public';
  elements: Map2DElement[];
};

export type MapFloor = {
  id: string;
  name: string;
  elevation: number;
  audience: 'dm' | 'party' | 'public';
  layers: MapLayer[];
};

export type Map2DDocument = {
  version: 1;
  floors: MapFloor[];
  backgroundColor: string;
};

// --- 3D Map Document (Terrain + Structures/Props + Environment + Markers) -----------------

export type Material3DId =
  | 'stone'
  | 'obsidian'
  | 'slate'
  | 'timber'
  | 'moss'
  | 'grass'
  | 'dirt'
  | 'sand'
  | 'water'
  | 'lava'
  | 'gold'
  | 'ember'
  | 'teal'
  | 'ivory'
  | 'crimson';

export const MATERIAL_3D_COLORS: Record<Material3DId, string> = {
  stone: '#6e737c',
  obsidian: '#23272e',
  slate: '#3e444f',
  timber: '#7c5539',
  moss: '#4f6d52',
  grass: '#597a4f',
  dirt: '#6b5340',
  sand: '#c2ab7f',
  water: '#3b6d85',
  lava: '#d95b38',
  gold: '#d4a64a',
  ember: '#d9894b',
  teal: '#629d98',
  ivory: '#e2d7c2',
  crimson: '#a64e50',
};

export type Map3DObjectKind =
  | 'wall'
  | 'floor'
  | 'door'
  | 'stairs'
  | 'pillar'
  | 'arch'
  | 'bridge'
  | 'tree'
  | 'rock'
  | 'crate'
  | 'table'
  | 'chest'
  | 'altar'
  | 'brazier'
  | 'torch'
  | 'crystal';

export type Map3DObject = {
  id: string;
  kind: Map3DObjectKind;
  label?: string;
  position: { x: number; y: number; z: number };
  rotationY: number; // radians
  scale: { x: number; y: number; z: number };
  material: Material3DId;
  color?: string;
  lightRadius?: number;
  lightColor?: string;
  lightIntensity?: number;
  doorOpen?: boolean;
  doorLocked?: boolean;
  linkedWikiId?: string | null;
  locked?: boolean;
  audience: 'dm' | 'party' | 'public';
};

export type Map3DTerrain = {
  cols: number;
  rows: number;
  cellSize: number;
  heights: number[]; // length = cols * rows
  materials: Material3DId[]; // length = cols * rows
  waterLevel: number | null;
};

export type Map3DEnvironmentPreset =
  'dungeon-torch' | 'golden-hour' | 'moonlit-night' | 'overcast' | 'abyssal';

export type Map3DEnvironment = {
  preset: Map3DEnvironmentPreset;
  skyColor: string;
  fogColor: string;
  fogDensity: number;
  sunDirection: { x: number; y: number; z: number };
  sunColor: string;
  sunIntensity: number;
  ambientColor: string;
  ambientIntensity: number;
  celShading: boolean;
};

export type Map3DMarker = {
  id: string;
  label: string;
  position: { x: number; y: number; z: number };
  color: string;
  linkedWikiId?: string | null;
  audience: 'dm' | 'party' | 'public';
};

export type Map3DDocument = {
  version: 1;
  terrain: Map3DTerrain;
  objects: Map3DObject[];
  markers: Map3DMarker[];
  environment: Map3DEnvironment;
};

export const ENVIRONMENT_PRESETS: Record<Map3DEnvironmentPreset, Map3DEnvironment> = {
  'dungeon-torch': {
    preset: 'dungeon-torch',
    skyColor: '#111318',
    fogColor: '#14171d',
    fogDensity: 0.018,
    sunDirection: { x: 0.35, y: 0.85, z: 0.4 },
    sunColor: '#a8b0c4',
    sunIntensity: 0.45,
    ambientColor: '#2a2e38',
    ambientIntensity: 0.52,
    celShading: true,
  },
  'golden-hour': {
    preset: 'golden-hour',
    skyColor: '#2c2530',
    fogColor: '#3f3234',
    fogDensity: 0.01,
    sunDirection: { x: 0.72, y: 0.42, z: 0.55 },
    sunColor: '#f2b87a',
    sunIntensity: 1.05,
    ambientColor: '#5c5468',
    ambientIntensity: 0.45,
    celShading: true,
  },
  'moonlit-night': {
    preset: 'moonlit-night',
    skyColor: '#0e1420',
    fogColor: '#141c2b',
    fogDensity: 0.016,
    sunDirection: { x: -0.5, y: 0.75, z: -0.4 },
    sunColor: '#8cb4e6',
    sunIntensity: 0.65,
    ambientColor: '#1f293c',
    ambientIntensity: 0.48,
    celShading: true,
  },
  overcast: {
    preset: 'overcast',
    skyColor: '#2e343d',
    fogColor: '#363d47',
    fogDensity: 0.012,
    sunDirection: { x: 0.25, y: 0.95, z: 0.2 },
    sunColor: '#dad4c8',
    sunIntensity: 0.82,
    ambientColor: '#5b616b',
    ambientIntensity: 0.62,
    celShading: true,
  },
  abyssal: {
    preset: 'abyssal',
    skyColor: '#160d12',
    fogColor: '#1f1218',
    fogDensity: 0.02,
    sunDirection: { x: -0.2, y: 0.8, z: 0.55 },
    sunColor: '#e07a6f',
    sunIntensity: 0.72,
    ambientColor: '#38222a',
    ambientIntensity: 0.46,
    celShading: true,
  },
};

// --- Scenes & Tokens (separate from reusable Map documents) -------------------------------

export type SceneMeta = {
  name: string;
  mapId: string;
  description?: string;
  activeEncounterId?: string | null;
  fogEnabled: boolean;
  /** Revealed grid cells encoded as `"col,row"` strings. */
  revealedCells: string[];
  /** Overridden door states keyed by map element/object ID. */
  doorStates: Record<string, { open: boolean; locked?: boolean }>;
  /** Ping marker (ephemeral or saved). */
  ping?: { x: number; y: number; z?: number; at: string } | null;
};

export type TokenData = {
  name: string;
  x: number;
  y: number;
  z: number; // elevation (used in 3D VTT & multi-height 2D)
  size: number; // grid cells across (1 = medium, 2 = large)
  color: string;
  initials: string;
  rotation?: number;
  hp?: number | null;
  maxHp?: number | null;
  ac?: number | null;
  conditions?: string[];
  linkedRecordId?: string | null; // character or wiki entry
  portraitAssetId?: string | null;
  ownerMemberId?: string | null;
  side: 'party' | 'enemy' | 'neutral';
};

export function defaultGrid(mode: MapMode): GridConfig {
  return {
    kind: 'square',
    cellSize: mode === '2d' ? 48 : 2,
    unitValue: 5,
    unitLabel: 'ft',
    color: mode === '2d' ? '#e9e1d1' : '#7c828c',
    opacity: mode === '2d' ? 0.22 : 0.35,
    visible: true,
    snap: true,
  };
}

export function createBlank2DMap(): Map2DDocument {
  return {
    version: 1,
    backgroundColor: '#1b1f26',
    floors: [
      {
        id: 'floor-1',
        name: 'Ground Floor',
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
            name: 'Terrain & Regions',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: [],
          },
          {
            id: 'layer-struct',
            name: 'Walls & Doors',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: [],
          },
          {
            id: 'layer-labels',
            name: 'Labels & Markers',
            visible: true,
            locked: false,
            opacity: 1,
            audience: 'public',
            elements: [],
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

export function createBlank3DMap(cols = 18, rows = 18, cellSize = 2): Map3DDocument {
  const count = cols * rows;
  return {
    version: 1,
    terrain: {
      cols,
      rows,
      cellSize,
      heights: new Array<number>(count).fill(0),
      materials: new Array<Material3DId>(count).fill('slate'),
      waterLevel: null,
    },
    objects: [],
    markers: [],
    environment: { ...ENVIRONMENT_PRESETS['dungeon-torch'] },
  };
}
