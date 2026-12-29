/** Asset library metadata and validation rules (pure TS). */

export const ASSET_CATEGORIES = [
  'portrait',
  'map',
  'token',
  'monster',
  'item',
  'background',
  'handout',
  'model-3d',
  'texture',
  'other',
] as const;

export type AssetCategory = (typeof ASSET_CATEGORIES)[number];

export const ASSET_CATEGORY_LABELS: Record<AssetCategory, string> = {
  portrait: 'Portrait',
  map: 'Map Image',
  token: 'Token',
  monster: 'Monster Art',
  item: 'Item Art',
  background: 'Background',
  handout: 'Handout',
  'model-3d': '3D Model',
  texture: 'Texture / Material',
  other: 'Other',
};

export const MAX_ASSET_BYTES = 25 * 1024 * 1024; // 25 MB

export const ALLOWED_ASSET_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'model/gltf-binary',
  'model/gltf+json',
  'application/json',
  'application/pdf',
  'text/plain',
  'text/markdown',
]);

export type AssetMeta = {
  name: string;
  assetHash: string; // content-addressed SHA-256 hex
  mimeType: string;
  byteLength: number;
  category: AssetCategory;
  tags: string[];
  width?: number | null;
  height?: number | null;
  thumbnailDataUrl?: string | null;
  description?: string;
};

export function validateAssetFile(mimeType: string, byteLength: number): string | null {
  if (byteLength <= 0) return 'The selected file is empty.';
  if (byteLength > MAX_ASSET_BYTES) {
    return `Files must be ${String(Math.round(MAX_ASSET_BYTES / (1024 * 1024)))} MB or smaller.`;
  }
  if (!ALLOWED_ASSET_MIMES.has(mimeType)) {
    return `Unsupported file type: ${mimeType || 'unknown'}. Supported formats include PNG, JPEG, WebP, GIF, glTF/GLB, PDF, JSON, and Markdown.`;
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
