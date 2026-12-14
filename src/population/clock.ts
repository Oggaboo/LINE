/**
 * World clock: time of day in seconds since midnight, advanced by the simulation's fixed step.
 * Fast-forward is done by running more simulation steps, not by scaling the step, so movement
 * stays physically correct at any speed.
 */
export const hm = (h: number, m: number, s = 0): number => h * 3600 + m * 60 + s;

export function formatTime(t: number, seconds = true): string {
  const d = ((t % 86400) + 86400) % 86400;
  const h = Math.floor(d / 3600);
  const m = Math.floor((d % 3600) / 60);
  const s = Math.floor(d % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return seconds ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(h)}:${pad(m)}`;
}

export class WorldClock {
  constructor(public time: number) {}

  advance(dt: number): void {
    this.time += dt;
  }

  set(time: number): void {
    this.time = time;
  }
}
