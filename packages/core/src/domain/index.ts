export {
  ALLOWED_ASSET_MIMES,
  ASSET_CATEGORIES,
  ASSET_CATEGORY_LABELS,
  formatBytes,
  MAX_ASSET_BYTES,
  validateAssetFile,
} from './assets';
export type { AssetCategory, AssetMeta } from './assets';

export {
  absoluteDayToDate,
  advanceFantasyDate,
  CALENDAR_PRESETS,
  calculateJourneyDays,
  dateToAbsoluteDay,
  daysInYear,
  formatFantasyDate,
  sameFantasyDate,
} from './calendar';
export type {
  CalendarData,
  CalendarEvent,
  CalendarMonth,
  FantasyDate,
  Journey,
  TravelPace,
  TravelTerrain,
} from './calendar';

export {
  advanceTurn,
  applyDamageOrHeal,
  COMMON_CONDITIONS,
  sortCombatants,
} from './combat';
export type { Combatant, ConditionEntry, EncounterData } from './combat';

export { CAMPAIGN_COVERS, DEFAULT_COVER_ID } from './covers';
export type { CoverId, CoverMeta } from './covers';

export {
  createRng,
  generate2DDungeon,
  generate2DWorldMap,
  generate3DEnvironment,
} from './generators';
export type { DungeonGenOptions, Scene3DPreset } from './generators';

export {
  createBlank2DMap,
  createBlank3DMap,
  defaultGrid,
  ENVIRONMENT_PRESETS,
  MAP_SCALE_LABELS,
  MAP_SCALES,
  MATERIAL_3D_COLORS,
} from './maps';
export type {
  GridConfig,
  Map2DDocument,
  Map2DElement,
  Map2DElementKind,
  Map3DDocument,
  Map3DEnvironment,
  Map3DEnvironmentPreset,
  Map3DMarker,
  Map3DObject,
  Map3DObjectKind,
  Map3DTerrain,
  MapFloor,
  MapLayer,
  MapMeta,
  MapMode,
  MapScale,
  Material3DId,
  SceneMeta,
  TokenData,
} from './maps';

export {
  add3,
  cameraRay,
  cross3,
  distance3,
  dot3,
  hexToRgb,
  intersectRayAabb,
  intersectRayPlaneY,
  len3,
  mat4Identity,
  mat4LookAt,
  mat4Multiply,
  mat4Ortho,
  mat4Perspective,
  mat4TRS,
  normalize3,
  projectPoint,
  scale3,
  sub3,
  vec3,
} from './math3d';
export type { Aabb3, Mat4, Ray3, Vec3 } from './math3d';

export {
  QUEST_STATUS_LABELS,
  QUEST_STATUSES,
  questProgress,
  wouldCreateQuestCycle,
} from './quests';
export type { QuestMeta, QuestObjective, QuestStatus } from './quests';

export { buildCampaignTimeline } from './sessions';
export type { NoteMeta, SessionMeta, TimelineEvent } from './sessions';

export {
  buildWikiTree,
  RELATIONSHIP_KINDS,
  RELATIONSHIP_LABELS,
  WIKI_CATEGORIES,
  WIKI_CATEGORY_LABELS,
  WIKI_TEMPLATES,
} from './wiki';
export type {
  RelationshipKind,
  WikiCategory,
  WikiMeta,
  WikiRelationship,
  WikiSectionTemplate,
  WikiTreeNode,
} from './wiki';
