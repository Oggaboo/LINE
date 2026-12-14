/**
 * Keyboard, mouse and touch input.
 *
 * Mouse look uses pointer lock when the browser allows it, and falls back to click-and-drag.
 * Touch is deliberately basic (decision D6): a left-thumb joystick, drag anywhere else to
 * look, and a few buttons.
 */
import type { MoveInput } from '../player/player';

const MOUSE_SENSITIVITY = 0.0022;
const TOUCH_SENSITIVITY = 0.006;
const JOYSTICK_RADIUS = 60;

export type Action =
  | 'toggleFly'
  | 'toggleNav'
  | 'togglePopulation'
  | 'respawn'
  | 'toggleHud'
  | 'use'
  | 'alt'
  | 'lock'
  | 'shout'
  | 'phone'
  | 'stimulus'
  | 'toggleArms'
  | 'toggleLabels'
  | 'raise'
  | 'replay'
  | 'timePause'
  | 'timeSlower'
  | 'timeFaster';

const KEY_ACTIONS: Record<string, Action> = {
  KeyF: 'toggleFly',
  KeyN: 'toggleNav',
  KeyB: 'togglePopulation',
  KeyE: 'use',
  KeyG: 'alt',
  KeyP: 'phone',
  KeyT: 'stimulus',
  KeyV: 'toggleArms',
  KeyI: 'toggleLabels',
  KeyX: 'raise',
  KeyY: 'replay',
  KeyL: 'lock',
  KeyQ: 'shout',
  KeyR: 'respawn',
  KeyH: 'toggleHud',
  KeyK: 'timePause',
  BracketLeft: 'timeSlower',
  BracketRight: 'timeFaster',
};

export class Input {
  private keys = new Set<string>();
  private lookX = 0;
  private lookY = 0;
  private jumpQueued = false;
  private dragging: number | null = null;
  private lastDrag = { x: 0, y: 0 };
  private stick: { id: number; ox: number; oy: number; x: number; y: number } | null = null;
  private touchLook: { id: number; x: number; y: number } | null = null;
  private touchUp = false;
  /** False once pointer lock has failed; we then use drag-to-look. */
  pointerLockWorks = true;
  onAction: (a: Action) => void = () => {};

  constructor(private readonly surface: HTMLElement, private readonly stickEl: HTMLElement) {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', () => this.keys.clear());
    document.addEventListener('mousemove', this.onMouseMove);
    surface.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    surface.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('pointerlockerror', () => {
      this.pointerLockWorks = false;
    });
  }

  get pointerLocked(): boolean {
    return document.pointerLockElement === this.surface;
  }

  /** On-screen buttons call this. */
  press(action: Action | 'jump' | 'up', down = true): void {
    if (action === 'jump') this.jumpQueued ||= down;
    else if (action === 'up') this.touchUp = down;
    else if (down) this.onAction(action);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if ((e.target as HTMLElement | null)?.closest?.('input, select, textarea')) return;
    if (e.code === 'Space') {
      if (!e.repeat) this.jumpQueued = true;
      e.preventDefault();
    }
    const action = KEY_ACTIONS[e.code];
    if (action && !e.repeat) this.onAction(action);
    this.keys.add(e.code);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (this.pointerLocked) {
      this.lookX += e.movementX * MOUSE_SENSITIVITY;
      this.lookY += e.movementY * MOUSE_SENSITIVITY;
    }
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') {
      const leftSide = e.clientX < window.innerWidth * 0.4;
      if (leftSide && !this.stick) {
        this.stick = { id: e.pointerId, ox: e.clientX, oy: e.clientY, x: 0, y: 0 };
        this.showStick(e.clientX, e.clientY, 0, 0);
      } else if (!this.touchLook) {
        this.touchLook = { id: e.pointerId, x: e.clientX, y: e.clientY };
      }
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;
    if (this.pointerLocked) return;
    // Drag-to-look works straight away; if pointer lock then engages, the drag sees no movement.
    this.dragging = e.pointerId;
    this.lastDrag = { x: e.clientX, y: e.clientY };
    if (this.pointerLockWorks) this.requestLock();
  };

  private requestLock(): void {
    try {
      const result = this.surface.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          this.pointerLockWorks = false;
        });
      }
    } catch {
      this.pointerLockWorks = false;
    }
  }

  private onPointerMove = (e: PointerEvent): void => {
    if (this.stick && e.pointerId === this.stick.id) {
      let dx = e.clientX - this.stick.ox;
      let dy = e.clientY - this.stick.oy;
      const len = Math.hypot(dx, dy);
      if (len > JOYSTICK_RADIUS) {
        dx = (dx / len) * JOYSTICK_RADIUS;
        dy = (dy / len) * JOYSTICK_RADIUS;
      }
      this.stick.x = dx / JOYSTICK_RADIUS;
      this.stick.y = dy / JOYSTICK_RADIUS;
      this.showStick(this.stick.ox, this.stick.oy, dx, dy);
    } else if (this.touchLook && e.pointerId === this.touchLook.id) {
      this.lookX += (e.clientX - this.touchLook.x) * TOUCH_SENSITIVITY;
      this.lookY += (e.clientY - this.touchLook.y) * TOUCH_SENSITIVITY;
      this.touchLook.x = e.clientX;
      this.touchLook.y = e.clientY;
    } else if (this.dragging === e.pointerId) {
      this.lookX += (e.clientX - this.lastDrag.x) * MOUSE_SENSITIVITY * 1.5;
      this.lookY += (e.clientY - this.lastDrag.y) * MOUSE_SENSITIVITY * 1.5;
      this.lastDrag = { x: e.clientX, y: e.clientY };
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (this.stick && e.pointerId === this.stick.id) {
      this.stick = null;
      this.stickEl.hidden = true;
    }
    if (this.touchLook && e.pointerId === this.touchLook.id) this.touchLook = null;
    if (this.dragging === e.pointerId) this.dragging = null;
  };

  private showStick(ox: number, oy: number, dx: number, dy: number): void {
    this.stickEl.hidden = false;
    this.stickEl.style.left = `${ox}px`;
    this.stickEl.style.top = `${oy}px`;
    this.stickEl.style.setProperty('--dx', `${dx}px`);
    this.stickEl.style.setProperty('--dy', `${dy}px`);
  }

  /** Look delta in radians since the last call. */
  consumeLook(): { dx: number; dy: number } {
    const out = { dx: this.lookX, dy: this.lookY };
    this.lookX = 0;
    this.lookY = 0;
    return out;
  }

  move(): MoveInput {
    const k = (c: string) => (this.keys.has(c) ? 1 : 0);
    let x = k('KeyD') + k('ArrowRight') - k('KeyA') - k('ArrowLeft');
    let z = k('KeyW') + k('ArrowUp') - k('KeyS') - k('ArrowDown');
    if (this.stick) {
      x += this.stick.x;
      z -= this.stick.y;
    }
    const jump = this.jumpQueued;
    this.jumpQueued = false;
    const up = k('Space') || this.touchUp ? 1 : 0;
    const down = k('KeyC') || k('ControlLeft') ? 1 : 0;
    return { x, z, sprint: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'), jump, vertical: up - down };
  }
}
