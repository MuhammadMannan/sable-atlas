/**
 * Pure TypeScript 3D vector, matrix, raycasting, and measurement math.
 * Used by both the WebGL2 3D Map Editor/Tabletop and unit tests.
 */

export type Vec3 = { x: number; y: number; z: number };
export type Mat4 = Float32Array;
export type Ray3 = { origin: Vec3; direction: Vec3 };
export type Aabb3 = { min: Vec3; max: Vec3 };

export const vec3 = (x: number, y: number, z: number): Vec3 => ({ x, y, z });

export function add3(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub3(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale3(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function dot3(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross3(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function len3(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z);
}

export function normalize3(a: Vec3): Vec3 {
  const l = len3(a);
  if (l < 1e-8) return { x: 0, y: 1, z: 0 };
  return { x: a.x / l, y: a.y / l, z: a.z / l };
}

export function distance3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += (a[k * 4 + row] ?? 0) * (b[col * 4 + k] ?? 0);
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

export function mat4Perspective(
  fovRad: number,
  aspect: number,
  near: number,
  far: number,
): Mat4 {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / Math.max(aspect, 0.01);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

export function mat4Ortho(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
): Mat4 {
  const lr = 1 / (left - right);
  const bt = 1 / (bottom - top);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = -2 * lr;
  out[5] = -2 * bt;
  out[10] = 2 * nf;
  out[12] = (left + right) * lr;
  out[13] = (top + bottom) * bt;
  out[14] = (far + near) * nf;
  out[15] = 1;
  return out;
}

export function mat4LookAt(
  eye: Vec3,
  target: Vec3,
  up: Vec3 = { x: 0, y: 1, z: 0 },
): Mat4 {
  const z = normalize3(sub3(eye, target));
  const x = normalize3(cross3(up, z));
  const y = cross3(z, x);
  const out = mat4Identity();
  out[0] = x.x;
  out[4] = x.y;
  out[8] = x.z;
  out[1] = y.x;
  out[5] = y.y;
  out[9] = y.z;
  out[2] = z.x;
  out[6] = z.y;
  out[10] = z.z;
  out[12] = -dot3(x, eye);
  out[13] = -dot3(y, eye);
  out[14] = -dot3(z, eye);
  return out;
}

export function mat4TRS(pos: Vec3, rotY: number, scale: Vec3): Mat4 {
  const c = Math.cos(rotY);
  const s = Math.sin(rotY);
  const out = new Float32Array(16);
  out[0] = c * scale.x;
  out[1] = 0;
  out[2] = -s * scale.x;
  out[3] = 0;

  out[4] = 0;
  out[5] = scale.y;
  out[6] = 0;
  out[7] = 0;

  out[8] = s * scale.z;
  out[9] = 0;
  out[10] = c * scale.z;
  out[11] = 0;

  out[12] = pos.x;
  out[13] = pos.y;
  out[14] = pos.z;
  out[15] = 1;
  return out;
}

export function projectPoint(
  vp: Mat4,
  p: Vec3,
): { ndcX: number; ndcY: number; ndcZ: number; w: number } {
  const x = (vp[0] ?? 0) * p.x + (vp[4] ?? 0) * p.y + (vp[8] ?? 0) * p.z + (vp[12] ?? 0);
  const y = (vp[1] ?? 0) * p.x + (vp[5] ?? 0) * p.y + (vp[9] ?? 0) * p.z + (vp[13] ?? 0);
  const z = (vp[2] ?? 0) * p.x + (vp[6] ?? 0) * p.y + (vp[10] ?? 0) * p.z + (vp[14] ?? 0);
  const w = (vp[3] ?? 0) * p.x + (vp[7] ?? 0) * p.y + (vp[11] ?? 0) * p.z + (vp[15] ?? 0);
  const invW = Math.abs(w) > 1e-6 ? 1 / w : 1;
  return { ndcX: x * invW, ndcY: y * invW, ndcZ: z * invW, w };
}

/** Builds a world-space picking ray from NDC coordinates `[-1, 1]`. */
export function cameraRay(
  eye: Vec3,
  target: Vec3,
  ndcX: number,
  ndcY: number,
  fovRad: number,
  aspect: number,
  up: Vec3 = { x: 0, y: 1, z: 0 },
): Ray3 {
  const forward = normalize3(sub3(target, eye));
  const right = normalize3(cross3(forward, up));
  const camUp = cross3(right, forward);
  const halfH = Math.tan(fovRad / 2);
  const halfW = halfH * Math.max(aspect, 0.01);
  const dir = normalize3(
    add3(add3(forward, scale3(right, ndcX * halfW)), scale3(camUp, ndcY * halfH)),
  );
  return { origin: eye, direction: dir };
}

/** Intersects a ray with a horizontal plane `y = planeY`. */
export function intersectRayPlaneY(ray: Ray3, planeY = 0): Vec3 | null {
  if (Math.abs(ray.direction.y) < 1e-6) return null;
  const t = (planeY - ray.origin.y) / ray.direction.y;
  if (t < 0) return null;
  return add3(ray.origin, scale3(ray.direction, t));
}

/** Intersects a ray with an axis-aligned bounding box. Returns hit distance `t` or null. */
export function intersectRayAabb(ray: Ray3, box: Aabb3): number | null {
  let tMin = -Infinity;
  let tMax = Infinity;
  const axes = ['x', 'y', 'z'] as const;
  for (const axis of axes) {
    const o = ray.origin[axis];
    const d = ray.direction[axis];
    const mn = box.min[axis];
    const mx = box.max[axis];
    if (Math.abs(d) < 1e-8) {
      if (o < mn || o > mx) return null;
    } else {
      let t1 = (mn - o) / d;
      let t2 = (mx - o) / d;
      if (t1 > t2) [t1, t2] = [t2, t1];
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax) return null;
    }
  }
  return tMax >= 0 ? Math.max(0, tMin) : null;
}

/** Parses `#rrggbb` into normalized `[r, g, b]` floats in `[0, 1]`. */
export function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [0.5, 0.5, 0.5];
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [
    Number.isFinite(r) ? r : 0.5,
    Number.isFinite(g) ? g : 0.5,
    Number.isFinite(b) ? b : 0.5,
  ];
}
