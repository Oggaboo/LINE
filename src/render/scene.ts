/**
 * The 3D view: renderer, scene, camera, lights, map meshes, NPCs and debug overlays.
 * three.js's WebGPU renderer is used, which falls back to WebGL 2 on its own.
 */
import { Arms } from './arms';
import {
  ACESFilmicToneMapping,
  Color,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  PCFShadowMap,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  WebGPURenderer,
} from 'three/webgpu';
import type { Vec3 } from '../core/math';
import type { NavDebug } from '../sim/protocol';
import type { MapDef } from '../world/map';
import { AgentMeshes } from './agents';
import { buildMapMeshes, disposeGroup } from './map-mesh';
import { buildNavOverlay, disposeNavOverlay } from './nav-overlay';
import { PopulationOverlay } from './population-overlay';
import { WorldObjectMeshes } from './world-objects';
import { SkyLayer } from './sky';
import { SignalLamps } from './signals';
import { VehicleMeshes } from './vehicles';
import { skyFor, sunPosition, type SunSettings } from '../time/sun';

const SKY = '#b9c7d6';

/** How the sun's shadows are drawn: sharp, soft (a quarter of the shadow-map texels) or not at all. */
export type ShadowQuality = 'high' | 'low' | 'off';
/** Shadow-map size for each quality, over the 90 m around the player: 4.4 or 8.8 cm a texel. */
const SHADOW_MAP = { high: 2048, low: 1024 } as const;

export type Backend = 'WebGPU' | 'WebGL 2';

export class SceneView {
  readonly renderer: WebGPURenderer;
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(75, 1, 0.05, 400);
  readonly agents = new AgentMeshes(100000);
  readonly population = new PopulationOverlay();
  readonly objects = new WorldObjectMeshes();
  /** Traffic, and the signal heads lit from the clock. */
  readonly vehicles = new VehicleMeshes();
  readonly signals = new SignalLamps();
  /** The player's own arms (first person). */
  readonly arms = new Arms();
  private sun = new DirectionalLight('#fff3df', 2.4);
  private shadowQuality: ShadowQuality = 'high';
  private hemi = new HemisphereLight('#e4ecf5', '#6d665a', 1.25);
  /** Aircraft (and later the rest of the sky), drawn from the clock. */
  readonly sky = new SkyLayer();
  /** Unit vector towards the sun (the fixed daylight's unless the map names its place on Earth). */
  private sunDir = { x: 30 / 73, y: 60 / 73, z: 20 / 73 };
  private litFor: string | null = null;
  private mapGroup: Group | null = null;
  private navGroup: Group | null = null;
  private navVisible = false;
  backend: Backend = 'WebGL 2';
  private timing = false;
  private lastGpuMs = -1;

  private constructor(private readonly canvas: HTMLCanvasElement, forceWebGL: boolean) {
    // GPU timestamps are recorded when the browser supports them (desktop Chrome does; Safari
    // may not), so benchmarks can show headroom below the 60 fps display cap.
    this.renderer = new WebGPURenderer({ canvas, antialias: true, forceWebGL, trackTimestamp: true });
  }

  static async create(canvas: HTMLCanvasElement, opts: { forceWebGL: boolean }): Promise<SceneView> {
    const view = new SceneView(canvas, opts.forceWebGL);
    await view.renderer.init();
    const backend = view.renderer.backend as { isWebGPUBackend?: boolean };
    view.backend = backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2';
    view.timing = (view.renderer.backend as { trackTimestamp?: boolean }).trackTimestamp === true;
    view.setup();
    return view;
  }

  private setup(): void {
    const r = this.renderer;
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = PCFShadowMap;
    // Filmic tone mapping: highlights roll off softly instead of clipping, as on film.
    r.toneMapping = ACESFilmicToneMapping;
    r.toneMappingExposure = 1.15;

    this.scene.background = new Color(SKY);
    this.scene.fog = new Fog(SKY, 60, 260);
    this.scene.add(this.hemi);
    this.scene.add(this.sky.group);

    const sun = this.sun;
    sun.position.set(30, 60, 20);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const ext = 45;
    Object.assign(sun.shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, near: 1, far: 200 });
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.03;
    this.scene.add(sun, sun.target);

    this.scene.add(...this.agents.meshes);
    this.scene.add(...this.vehicles.meshes);
    this.scene.add(this.signals.group);
    this.scene.add(this.arms.group);
    this.camera.rotation.order = 'YXZ';
    this.resize();
  }

  resize(): void {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
  }

  setMap(map: MapDef): void {
    if (this.mapGroup) {
      this.scene.remove(this.mapGroup);
      disposeGroup(this.mapGroup);
    }
    this.mapGroup = buildMapMeshes(map);
    this.scene.add(this.mapGroup);
    this.setNav(null);
    this.agents.clear();
    this.population.clear();
    if (!this.population.mesh.parent) this.scene.add(this.population.mesh);
    this.objects.setMap(map);
    this.vehicles.clear();
    this.signals.setMap(map);
    if (!this.objects.group.parent) this.scene.add(this.objects.group);
  }

  get showPopulation(): boolean {
    return this.population.mesh.visible;
  }

  set showPopulation(on: boolean) {
    this.population.mesh.visible = on;
  }

  setNav(nav: NavDebug | null): void {
    if (this.navGroup) {
      this.scene.remove(this.navGroup);
      disposeNavOverlay(this.navGroup);
      this.navGroup = null;
    }
    if (nav) {
      this.navGroup = buildNavOverlay(nav);
      this.navGroup.visible = this.navVisible;
      this.scene.add(this.navGroup);
    }
  }

  get showNav(): boolean {
    return this.navVisible;
  }

  set showNav(on: boolean) {
    this.navVisible = on;
    if (this.navGroup) this.navGroup.visible = on;
  }

  get shadows(): ShadowQuality {
    return this.shadowQuality;
  }

  /**
   * Sun shadows. 'low' draws a quarter of the texels of 'high': softer edges, and much less work
   * for the GPU with a low sun, when long shadows put most buildings in the shadow map.
   */
  set shadows(q: ShadowQuality) {
    this.shadowQuality = q;
    this.sun.castShadow = q !== 'off';
    if (q !== 'off') this.sun.shadow.mapSize.set(SHADOW_MAP[q], SHADOW_MAP[q]);
  }

  /** Places the camera at the player's eye and keeps the shadow area around the player. */
  setView(eye: Vec3, yaw: number, pitch: number): void {
    this.camera.position.set(eye.x, eye.y, eye.z);
    this.camera.rotation.set(pitch, yaw, 0);
    // Snap the shadow camera to whole metres so shadows don't shimmer as you walk.
    const sx = Math.round(eye.x);
    const sz = Math.round(eye.z);
    const d = this.sunDir;
    const up = Math.max(0.08, d.y);
    this.sun.position.set(sx + (d.x / up) * 60, 60, sz + (d.z / up) * 60);
    this.sun.target.position.set(sx, 0, sz);
    // The light sits 60 m up, so a low sun is far off (274 m at 13°): the shadow camera must
    // reach past the player, or nothing near them is in its depth range.
    const far = Math.ceil(60 / up / 50) * 50 + 100;
    const cam = this.sun.shadow.camera;
    if (cam.far !== far) {
      cam.far = far;
      cam.updateProjectionMatrix();
    }
  }

  /**
   * Light for a time of day (s since midnight): with `sun` (the map's place on Earth), the sun's
   * direction, colour and strength and the sky's colour follow the clock; without, fixed daylight.
   */
  setTime(timeOfDay: number, sun: SunSettings | undefined): void {
    this.signals.update(timeOfDay);
    if (!sun) {
      if (this.litFor !== 'fixed') {
        this.litFor = 'fixed';
        this.sunDir = { x: 30 / 73, y: 60 / 73, z: 20 / 73 };
        this.sun.color.set('#fff3df');
        this.sun.intensity = 2.4;
        this.hemi.intensity = 1.25;
        (this.scene.background as Color).set(SKY);
        this.scene.fog!.color.set(SKY);
      }
      return;
    }
    // A minute's change is invisible: relight at most every 30 s of world time.
    const key = `${Math.floor(timeOfDay / 30)}`;
    if (key === this.litFor) return;
    this.litFor = key;
    const p = sunPosition(timeOfDay, sun);
    const look = skyFor(p.elevation);
    this.sunDir = { x: p.x, y: p.y, z: p.z };
    // skyFor's colours are sRGB, like the hex colours elsewhere.
    this.sun.color.setRGB(...look.light, SRGBColorSpace);
    this.sun.intensity = look.intensity;
    this.hemi.intensity = look.ambient;
    (this.scene.background as Color).setRGB(...look.sky, SRGBColorSpace);
    this.scene.fog!.color.setRGB(...look.sky, SRGBColorSpace);
  }

  updateAgents(now: number, tickMs: number): void {
    this.agents.update(now, tickMs, this.camera);
    this.vehicles.update(now, tickMs, this.camera);
    this.objects.placeLights(this.camera.position);
  }

  /** A short description of the GPU, for benchmark reports. */
  gpuName(): string {
    const backend = this.renderer.backend as unknown as {
      adapter?: { info?: { vendor?: string; architecture?: string; description?: string } };
      gl?: WebGL2RenderingContext;
    };
    const info = backend.adapter?.info;
    if (info) return [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') || 'WebGPU adapter';
    const gl = backend.gl;
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    }
    return 'unknown';
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
    if (this.timing) {
      this.renderer.resolveTimestampsAsync('render').then(
        () => {
          const t = this.renderer.info.render.timestamp;
          if (t > 0) this.lastGpuMs = t;
        },
        () => {
          this.timing = false;
        },
      );
    }
  }

  /** Shader pipelines made so far (each new one is compiled, which can stall a frame); -1 if unknown. */
  pipelineCount(): number {
    const p = (this.renderer as unknown as { _pipelines?: { caches?: Map<unknown, unknown> } })._pipelines;
    return p?.caches?.size ?? -1;
  }

  /** Draw calls and triangles in the last frame, shadow passes included. */
  drawCounts(): { calls: number; triangles: number } {
    const r = this.renderer.info.render;
    return { calls: r.drawCalls, triangles: r.triangles };
  }

  /** GPU time of a recent frame in ms, or -1 when the browser doesn't report it. */
  gpuMs(): number {
    return this.timing ? this.lastGpuMs : -1;
  }
}
