/**
 * Labels over the people and buildings near the player, and a feed of what's happened nearby:
 * page elements positioned from the camera each frame, like the speech bubbles. People get who
 * they are, what they're doing and how they feel (annoyed with you, scared); buildings what
 * they're for and how many of their people are in. Data comes from the simulation a few times a
 * second (Simulation.labels, buildingLabels, feed).
 */
import { Vector3, type PerspectiveCamera } from 'three';
import type { BuildingLabel, FeedRow, PersonLabel } from '../sim/simulation';
import { AGENT_STRIDE, F_RECORD } from '../sim/protocol';
import { formatTime } from '../population/clock';

/** Hidden beyond this distance from the camera (m), or this far above or below it. */
const PERSON_DIST = 16;
const PERSON_DY = 2.6;
const BUILDING_DIST = 90;
/** Feed rows fade out after this long (ms). */
const FEED_MS = 25_000;

interface Placed {
  el: HTMLElement;
  x: number;
  y: number;
  z: number;
  placed: boolean;
  seen: boolean;
  /** Its size on screen at scale 1 (px), measured when its text changes (0: not yet). */
  w: number;
  h: number;
}

export class Labels {
  private readonly root: HTMLElement;
  private readonly feedEl: HTMLElement;
  private readonly people = new Map<number, Placed & { data: PersonLabel }>();
  private readonly buildings = new Map<string, Placed & { data: BuildingLabel }>();
  private readonly v = new Vector3();
  private feedRows: Array<{ row: FeedRow; at: number }> = [];
  private on = false;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.id = 'labels';
    this.root.hidden = true;
    parent.appendChild(this.root);
    this.feedEl = document.createElement('ol');
    this.feedEl.id = 'feed';
    this.feedEl.setAttribute('aria-label', 'What happened near you');
    this.feedEl.setAttribute('aria-live', 'polite');
    parent.appendChild(this.feedEl);
  }

  get shown(): boolean {
    return this.on;
  }

  /** Labels on or off (the feed stays). */
  show(on: boolean): void {
    this.on = on;
    this.root.hidden = !on;
    if (!on) this.clearLabels();
  }

  clear(): void {
    this.clearLabels();
    this.feedRows = [];
    this.feedEl.replaceChildren();
  }

  private clearLabels(): void {
    for (const p of this.people.values()) p.el.remove();
    for (const b of this.buildings.values()) b.el.remove();
    this.people.clear();
    this.buildings.clear();
  }

  /** The latest people labels from the simulation (replaces the last lot). */
  setPeople(rows: readonly PersonLabel[]): void {
    if (!this.on) return;
    const keep = new Set<number>();
    for (const d of rows) {
      keep.add(d.record);
      let p = this.people.get(d.record);
      if (!p) {
        const el = document.createElement('div');
        el.className = 'label person';
        this.root.appendChild(el);
        p = { el, x: 0, y: 0, z: 0, placed: false, seen: false, w: 0, h: 0, data: d };
        this.people.set(d.record, p);
      }
      p.data = d;
      p.el.dataset.tone = String(d.tone);
      p.el.replaceChildren(line('who', d.name, d.role), line('doing', d.doing), ...(d.state ? [line('state', d.state)] : []));
      p.w = 0;
    }
    for (const [k, p] of this.people) {
      if (keep.has(k)) continue;
      p.el.remove();
      this.people.delete(k);
    }
  }

  /** The latest building labels from the simulation. */
  setBuildings(rows: readonly BuildingLabel[]): void {
    if (!this.on) return;
    const keep = new Set<string>();
    for (const d of rows) {
      keep.add(d.id);
      let b = this.buildings.get(d.id);
      if (!b) {
        const el = document.createElement('div');
        el.className = 'label building';
        this.root.appendChild(el);
        b = { el, x: d.x, y: d.y, z: d.z, placed: true, seen: false, w: 0, h: 0, data: d };
        this.buildings.set(d.id, b);
      }
      b.data = d;
      b.el.replaceChildren(line('who', d.name), line('doing', d.use), ...(d.line ? [line('state', d.line)] : []));
      b.w = 0;
    }
    for (const [k, b] of this.buildings) {
      if (keep.has(k)) continue;
      b.el.remove();
      this.buildings.delete(k);
    }
  }

  /** What's happened near the player (newest first), when it changes. */
  setFeed(rows: readonly FeedRow[], now: number): void {
    const known = new Set(this.feedRows.map((f) => `${f.row.t}:${f.row.text}`));
    for (const row of [...rows].reverse()) if (!known.has(`${row.t}:${row.text}`)) this.feedRows.push({ row, at: now });
    this.feedRows = this.feedRows.slice(-5);
    this.feedEl.replaceChildren(
      ...[...this.feedRows].reverse().map((f) => {
        const li = document.createElement('li');
        const t = document.createElement('time');
        t.textContent = formatTime(f.row.t, false);
        li.append(t, ` ${f.row.text}`);
        li.dataset.at = String(f.at);
        return li;
      }),
    );
  }

  /** Places everything for this frame. */
  update(now: number, agents: Float32Array | null, camera: PerspectiveCamera, width: number, height: number): void {
    for (const li of this.feedEl.children as HTMLCollectionOf<HTMLElement>) {
      const age = now - Number(li.dataset.at);
      li.style.opacity = String(Math.max(0, Math.min(1, (FEED_MS - age) / 3000)));
    }
    if (!this.on) return;
    const cam = camera.position;
    if (this.people.size && agents) {
      for (const p of this.people.values()) p.seen = false;
      for (let o = 0; o < agents.length; o += AGENT_STRIDE) {
        const p = this.people.get(agents[o + F_RECORD]! | 0);
        if (!p) continue;
        const x = agents[o]!, y = agents[o + 1]! + 2.05, z = agents[o + 2]!; // prettier-ignore
        if (!p.placed) {
          p.x = x;
          p.y = y;
          p.z = z;
          p.placed = true;
        } else {
          p.x += (x - p.x) * 0.35;
          p.y += (y - p.y) * 0.35;
          p.z += (z - p.z) * 0.35;
        }
        p.seen = true;
      }
    }
    // Nearest first, people before buildings: a label that would cover a nearer one is left out.
    this.taken.length = 0;
    const byDistance = <T extends Placed>(m: Map<unknown, T>) => [...m.values()].map((p) => ({ p, d: Math.hypot(p.x - cam.x, p.z - cam.z) })).sort((a, b) => a.d - b.d);
    for (const { p, d } of byDistance(this.people)) {
      this.place(p, camera, width, height, p.seen && d < PERSON_DIST && Math.abs(p.y - 2.05 - (cam.y - 1.6)) < PERSON_DY, Math.max(0.75, Math.min(1.05, 5 / Math.max(1, d))), d);
    }
    for (const { p, d } of byDistance(this.buildings)) this.place(p, camera, width, height, d < BUILDING_DIST, Math.max(0.8, Math.min(1, 30 / Math.max(1, d))), d);
  }

  /** Screen rectangles taken this frame (x0, y0, x1, y1). */
  private readonly taken: number[][] = [];

  private place(p: Placed, camera: PerspectiveCamera, width: number, height: number, visible: boolean, scale: number, d: number): void {
    this.v.set(p.x, p.y, p.z).project(camera);
    if (!visible || this.v.z >= 1 || Math.abs(this.v.x) > 1.1 || Math.abs(this.v.y) > 1.1) {
      p.el.style.display = 'none';
      return;
    }
    const sx = (this.v.x * 0.5 + 0.5) * width;
    const sy = (-this.v.y * 0.5 + 0.5) * height;
    p.el.style.display = '';
    if (!p.w) {
      p.w = p.el.offsetWidth;
      p.h = p.el.offsetHeight;
    }
    const hw = (p.w * scale) / 2;
    const x0 = sx - hw, x1 = sx + hw, y0 = sy - p.h * scale, y1 = sy; // prettier-ignore
    if (this.taken.some((r) => x0 < r[2]! && x1 > r[0]! && y0 < r[3]! && y1 > r[1]!)) {
      p.el.style.display = 'none';
      return;
    }
    this.taken.push([x0, y0, x1, y1]);
    p.el.style.zIndex = String(1000 - Math.round(d));
    p.el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -100%) scale(${scale.toFixed(2)})`;
  }
}

function line(cls: string, text: string, muted?: string): HTMLElement {
  const el = document.createElement('div');
  el.className = cls;
  el.textContent = text;
  if (muted) {
    const m = document.createElement('span');
    m.textContent = ` · ${muted}`;
    el.appendChild(m);
  }
  return el;
}
