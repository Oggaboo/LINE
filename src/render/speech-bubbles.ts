/**
 * Speech bubbles: what NPCs say, over their heads, as page elements positioned from the
 * camera each frame. Only for speakers near the camera and roughly on its storey (a bubble
 * through a floor would give away a conversation you couldn't hear).
 */
import { Vector3, type PerspectiveCamera } from 'three';
import type { SpeechBubble } from '../social/speech';
import { AGENT_STRIDE, F_RECORD } from '../sim/protocol';

/** Bubbles show for this long, plus a little per character (ms). */
const SHOW_MS = 2200;
const PER_CHAR_MS = 45;
/** Hidden beyond this distance from the camera (m), or this far above or below it. */
const MAX_DIST = 22;
const MAX_DY = 2.6;
/** At most this many bubbles on screen at once (the nearest speakers). */
const MAX_SHOWN = 6;

interface Live {
  record: number;
  el: HTMLElement;
  until: number;
  /** Smoothed head position. */
  x: number;
  y: number;
  z: number;
  placed: boolean;
}

export class SpeechBubbles {
  private readonly root: HTMLElement;
  private live: Live[] = [];
  private readonly v = new Vector3();

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.id = 'speech';
    this.root.setAttribute('aria-live', 'polite');
    parent.appendChild(this.root);
  }

  /** New lines from the simulation. */
  add(lines: readonly SpeechBubble[], now: number): void {
    for (const line of lines) {
      let b = this.live.find((l) => l.record === line.record);
      if (!b) {
        const el = document.createElement('div');
        el.className = 'bubble';
        this.root.appendChild(el);
        b = { record: line.record, el, until: 0, x: 0, y: 0, z: 0, placed: false };
        this.live.push(b);
      }
      b.el.textContent = line.text;
      b.el.classList.toggle('loud', line.loud >= 0.6);
      b.el.classList.toggle('quiet', line.loud < 0.22);
      b.until = now + SHOW_MS + PER_CHAR_MS * line.text.length;
    }
  }

  clear(): void {
    for (const b of this.live) b.el.remove();
    this.live = [];
  }

  /** Places the bubbles over the speakers in `agents` (the latest snapshot). */
  update(now: number, agents: Float32Array | null, camera: PerspectiveCamera, width: number, height: number): void {
    if (!this.live.length) return;
    const keep: Live[] = [];
    const cam = camera.position;
    const shown: Array<{ b: Live; sx: number; sy: number; d: number; scale: number }> = [];
    for (const b of this.live) {
      if (now > b.until) {
        b.el.remove();
        continue;
      }
      keep.push(b);
      let found = false;
      if (agents) {
        for (let o = 0; o < agents.length; o += AGENT_STRIDE) {
          if ((agents[o + F_RECORD]! | 0) !== b.record) continue;
          const x = agents[o]!, y = agents[o + 1]! + 2.05, z = agents[o + 2]!;
          if (!b.placed) {
            b.x = x;
            b.y = y;
            b.z = z;
            b.placed = true;
          } else {
            b.x += (x - b.x) * 0.35;
            b.y += (y - b.y) * 0.35;
            b.z += (z - b.z) * 0.35;
          }
          found = true;
          break;
        }
      }
      const d = Math.hypot(b.x - cam.x, b.z - cam.z);
      this.v.set(b.x, b.y, b.z).project(camera);
      const visible = found && d < MAX_DIST && Math.abs(b.y - 2.05 - (cam.y - 1.6)) < MAX_DY && this.v.z < 1 && Math.abs(this.v.x) < 1.2 && Math.abs(this.v.y) < 1.2;
      if (!visible) {
        b.el.style.display = 'none';
        continue;
      }
      const sx = (this.v.x * 0.5 + 0.5) * width;
      const sy = (-this.v.y * 0.5 + 0.5) * height;
      const scale = Math.max(0.7, Math.min(1.15, 6 / Math.max(1, d)));
      shown.push({ b, sx, sy, d, scale });
    }
    this.live = keep;
    // The nearest few, each nudged up clear of the ones already placed (no pile of bubbles).
    shown.sort((p, q) => p.d - q.d);
    const placed: Array<[number, number, number, number]> = []; // left, top, right, bottom
    shown.forEach((s, k) => {
      const { b, sx, scale } = s;
      if (k >= MAX_SHOWN) {
        b.el.style.display = 'none';
        return;
      }
      b.el.style.display = '';
      const w = (b.el.textContent!.length * 7 + 18) * scale;
      const h = 24 * scale;
      let sy = s.sy;
      for (let tries = 0; tries < 6; tries++) {
        const hit = placed.find(([l, t, r, btm]) => sx - w / 2 < r && sx + w / 2 > l && sy - h < btm && sy > t);
        if (!hit) break;
        sy = hit[1] - 2;
      }
      placed.push([sx - w / 2, sy - h, sx + w / 2, sy]);
      b.el.style.opacity = String(Math.min(1, (b.until - now) / 400));
      b.el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -100%) scale(${scale.toFixed(2)})`;
    });
  }
}
