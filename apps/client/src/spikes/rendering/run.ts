// Phase 0 spike (docs/adr/0006). Throwaway: delete once packages/map exists.
import 'pixi.js/unsafe-eval'; // Despite the name, this makes PixiJS work without eval.
import {
  Application,
  BlurFilter,
  Container,
  Graphics,
  Rectangle,
  Sprite,
  Texture,
  type WebGLRenderer,
} from 'pixi.js';
import { nextFrame } from './frames';

const VIEW = { width: 1280, height: 720 };
const MAP = 8192;
const TILE = 1024;
const TOKENS = 200;
const SAMPLE_MS = 3000;
const RENDER_STEPS = 10;

export type PixelCheck = { name: string; passed: boolean; detail: string };
export type FrameSample = {
  scene: string;
  frames: number;
  fps: number;
  p95FrameMs: number;
  avgRenderCallMs: number;
};
export type DrawingReport = {
  userAgent: string;
  renderer: string;
  webglVersion: number;
  gpu: string;
  maxTextureSize: number;
  webgpuAvailable: boolean;
  visible: boolean;
  checks: PixelCheck[];
};

type Rgb = readonly [number, number, number];

function pixel(app: Application, target: Container, x: number, y: number): Rgb {
  const { pixels, width } = app.renderer.extract.pixels({
    target,
    frame: new Rectangle(0, 0, 64, 64),
    resolution: 1,
  });
  const i = (y * width + x) * 4;
  return [pixels[i] ?? -1, pixels[i + 1] ?? -1, pixels[i + 2] ?? -1];
}

function expectColor(name: string, actual: Rgb, expected: Rgb): PixelCheck {
  const passed = actual.every((value, i) => Math.abs(value - (expected[i] ?? 0)) <= 3);
  return { name, passed, detail: `rgb(${actual.join(', ')})` };
}

function square(color: number, size = 64) {
  return new Graphics().rect(0, 0, size, size).fill(color);
}

function runPixelChecks(app: Application): PixelCheck[] {
  const checks: PixelCheck[] = [];

  const shape = new Container();
  shape.addChild(square(0x3fb8af));
  checks.push(expectColor('Vector fill', pixel(app, shape, 32, 32), [63, 184, 175]));

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is unavailable.');
  context.fillStyle = 'rgb(255, 90, 54)';
  context.fillRect(0, 0, 64, 64);
  const textured = new Container();
  textured.addChild(new Sprite(Texture.from(canvas)));
  checks.push(expectColor('Texture upload', pixel(app, textured, 32, 32), [255, 90, 54]));

  const masked = new Container();
  const content = square(0xffffff);
  const mask = square(0xffffff, 32);
  content.mask = mask;
  masked.addChild(square(0x000000), content, mask);
  checks.push(
    expectColor('Mask shows inside', pixel(app, masked, 16, 16), [255, 255, 255]),
    expectColor('Mask hides outside', pixel(app, masked, 48, 48), [0, 0, 0]),
  );

  const blended = new Container();
  const light = square(0x0000ff);
  light.blendMode = 'add';
  blended.addChild(square(0xff0000), light);
  checks.push(expectColor('Additive light', pixel(app, blended, 32, 32), [255, 0, 255]));

  const filtered = new Container();
  const half = new Graphics().rect(0, 0, 32, 64).fill(0xffffff);
  half.filters = [new BlurFilter({ strength: 8 })];
  filtered.addChild(square(0x000000), half);
  const [edge] = pixel(app, filtered, 34, 32);
  checks.push({
    name: 'Blur filter',
    passed: edge > 20 && edge < 235,
    detail: `edge value ${String(edge)}`,
  });

  for (const target of [shape, textured, masked, blended, filtered]) {
    target.destroy({ children: true });
  }
  return checks;
}

function buildMap(world: Container) {
  for (let y = 0; y < MAP; y += TILE) {
    for (let x = 0; x < MAP; x += TILE) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = TILE;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas 2D is unavailable.');
      const hue = ((x + y) / TILE) * 11;
      context.fillStyle = `hsl(${String(hue)} 18% 22%)`;
      context.fillRect(0, 0, TILE, TILE);
      context.strokeStyle = 'rgb(255 255 255 / 0.15)';
      for (let line = 0; line <= TILE; line += 64) {
        context.strokeRect(line, 0, 0, TILE);
        context.strokeRect(0, line, TILE, 0);
      }
      const tile = new Sprite(Texture.from(canvas));
      tile.position.set(x, y);
      world.addChild(tile);
    }
  }
}

function buildTokens(app: Application, world: Container) {
  const shape = new Graphics()
    .circle(32, 32, 28)
    .fill(0xece7dc)
    .stroke({ color: 0xff5a36, width: 5 });
  const texture = app.renderer.generateTexture(shape);
  return Array.from({ length: TOKENS }, (_, i) => {
    const token = new Sprite(texture);
    token.position.set((i % 20) * 90, Math.floor(i / 20) * 90);
    world.addChild(token);
    return token;
  });
}

function addFogAndLights(world: Container) {
  const walls = new Graphics();
  for (let i = 0; i < 500; i++) {
    const x = (i % 25) * 160;
    const y = Math.floor(i / 25) * 160;
    walls.moveTo(x, y).lineTo(x + 120, y + (i % 2 ? 120 : 0));
  }
  walls.stroke({ color: 0xf2b705, width: 6 });
  world.addChild(walls);
  for (let i = 0; i < 20; i++) {
    const light = new Graphics().circle(0, 0, 220).fill({ color: 0xffc36b, alpha: 0.15 });
    light.position.set((i % 5) * 500 + 200, Math.floor(i / 5) * 400 + 200);
    light.blendMode = 'add';
    world.addChild(light);
  }
  const reveal = new Graphics().circle(1100, 700, 900).fill(0xffffff);
  world.addChild(reveal);
  world.mask = reveal;
}

async function sample(
  scene: string,
  app: Application,
  step: (t: number) => void,
): Promise<FrameSample> {
  const deltas: number[] = [];
  let renderMs = 0;
  const start = await nextFrame();
  let previous = start;
  for (let now = start; ; now = await nextFrame()) {
    if (now > start) deltas.push(now - previous);
    previous = now;
    step((now - start) / 1000);
    const before = performance.now();
    app.render();
    renderMs += performance.now() - before;
    if (now - start >= SAMPLE_MS) break;
  }
  deltas.sort((a, b) => a - b);
  return {
    scene,
    frames: deltas.length,
    fps: Math.round((deltas.length * 1000) / (previous - start)),
    p95FrameMs: Number((deltas[Math.floor(deltas.length * 0.95)] ?? 0).toFixed(1)),
    avgRenderCallMs: Number((renderMs / (deltas.length + 1)).toFixed(2)),
  };
}

function buildScene(app: Application) {
  const world = new Container();
  app.stage.addChild(world);
  buildMap(world);
  const tokens = buildTokens(app, world);
  const step = (t: number) => {
    world.position.set(-300 - Math.sin(t) * 300, -200 - Math.cos(t) * 200);
    world.scale.set(0.6 + Math.sin(t * 0.7) * 0.3);
    tokens.forEach((token, i) => {
      token.rotation = t + i;
    });
  };
  return { world, step };
}

/** Asks the browser why it refuses a WebGL context. */
function webglFailureReason(): string {
  let reason = '';
  const canvas = document.createElement('canvas');
  canvas.addEventListener('webglcontextcreationerror', (event) => {
    reason = (event as WebGLContextEvent).statusMessage;
  });
  canvas.getContext('webgl2');
  return reason || 'the browser gave no reason.';
}

async function withApp<T>(
  host: HTMLElement,
  task: (app: Application) => T | Promise<T>,
): Promise<T> {
  const app = new Application();
  await app.init({
    ...VIEW,
    preference: 'webgl',
    background: 0x0e1116,
    autoStart: false,
    sharedTicker: false,
  });
  try {
    host.replaceChildren(app.canvas);
    app.canvas.setAttribute('aria-hidden', 'true');
    app.canvas.style.width = '100%';
    app.canvas.style.height = 'auto';
    if (app.renderer.name !== 'webgl') {
      throw new Error(`WebGL is unavailable: ${webglFailureReason()}`);
    }
    return await task(app);
  } finally {
    app.destroy(
      { removeView: true },
      { children: true, texture: true, textureSource: true },
    );
  }
}

/**
 * The deterministic part, used by CI. It renders directly and reads pixels back, and never
 * waits for an animation frame, so it gives the same answer when the window is covered.
 */
export function runDrawingChecks(host: HTMLElement): Promise<DrawingReport> {
  return withApp(host, (app) => {
    const { gl, context } = app.renderer as WebGLRenderer;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu: unknown = gl.getParameter(
      debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
    );
    const checks = runPixelChecks(app);

    const { world, step } = buildScene(app);
    const renderSteps = () => {
      for (let i = 0; i < RENDER_STEPS; i++) {
        step(i / RENDER_STEPS);
        app.render();
      }
    };
    renderSteps();
    addFogAndLights(world);
    renderSteps();
    const glError = gl.getError();
    checks.push({
      name: 'No WebGL errors',
      passed: glError === gl.NO_ERROR && !gl.isContextLost(),
      detail: `code ${String(glError)}`,
    });

    return {
      userAgent: navigator.userAgent,
      renderer: 'webgl',
      webglVersion: context.webGLVersion,
      gpu: String(gpu),
      maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)),
      webgpuAvailable: 'gpu' in navigator,
      visible: document.visibilityState === 'visible',
      checks,
    };
  });
}

/** A diagnostic for people, not CI: it needs a window the system is really drawing. */
export async function measureFrameRate(host: HTMLElement): Promise<FrameSample[]> {
  await nextFrame(); // Fail before any work if this window isn't being drawn.
  return withApp(host, async (app) => {
    const { world, step } = buildScene(app);
    const map = await sample('8192 px map, 200 tokens', app, step);
    addFogAndLights(world);
    const full = await sample('Plus walls, lights and fog mask', app, step);
    const { gl } = app.renderer as WebGLRenderer;
    const glError = gl.getError();
    if (glError !== gl.NO_ERROR || gl.isContextLost()) {
      throw new Error(`WebGL reported error ${String(glError)} while drawing frames.`);
    }
    return [map, full];
  });
}
