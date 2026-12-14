import { describe, expect, it } from 'vitest';
import { HITCH_MS, hitchCauses, summariseTour, tourPath, type FrameSample } from '../src/devtools/tour-bench';

const frame = (t: number, ms: number, extra: Partial<FrameSample> = {}): FrameSample => ({
  t,
  ms,
  cpu: 2,
  render: 3,
  msg: 1,
  gpu: -1,
  pipes: 0,
  spawned: 0,
  bodies: 10,
  draws: 100,
  tris: 5000,
  x: 0,
  z: 0,
  ...extra,
});

describe('tour path', () => {
  const route = [
    { x: 0, y: 0, z: 0 },
    { x: 40, y: 0, z: 0 },
    { x: 40, y: 0, z: -30 },
  ];

  it('measures the route and places the camera at eye height, facing along it', () => {
    const p = tourPath(route, 'walk');
    expect(p.length).toBeCloseTo(70);
    const v = p.at(10);
    expect(v.position).toEqual({ x: 10, y: 1.6, z: 0 });
    // Yaw θ faces (−sin θ, −cos θ): heading +x is −π/2.
    expect(v.yaw).toBeCloseTo(-Math.PI / 2);
    // Round the corner, heading −z: yaw 0.
    expect(tourPath(route, 'drive').at(55).yaw).toBeCloseTo(0);
  });

  it('turns before a corner, not at it, and holds the last heading at the end', () => {
    const p = tourPath(route, 'drive');
    const yaw = p.at(36).yaw; // 4 m before the corner, looking 8 m ahead (round it)
    expect(yaw).toBeGreaterThan(-Math.PI / 2);
    expect(yaw).toBeLessThan(0);
    expect(p.at(70).yaw).toBeCloseTo(0);
    expect(p.at(1000).position).toEqual({ x: 40, y: 1.2, z: -30 });
  });

  it('flies at a fixed height, whatever the ground', () => {
    const p = tourPath([{ x: 0, y: -3, z: 0 }, { x: 0, y: 5, z: 50 }], 'fly');
    expect(p.at(0).position.y).toBe(40);
    expect(p.at(50).position.y).toBe(40);
  });
});

describe('tour summary', () => {
  it('names what happened in a slow frame', () => {
    expect(hitchCauses(frame(0, 90, { pipes: 2 }))).toEqual(['shaders']);
    expect(hitchCauses(frame(0, 90, { spawned: 30, msg: 25 }))).toEqual(['bodies', 'messages']);
    expect(hitchCauses(frame(0, 90, { spawned: 3 }))).toEqual(['unaccounted']);
    expect(hitchCauses(frame(0, 90, { render: 40, cpu: 20 }))).toEqual(['render', 'script']);
    expect(hitchCauses(frame(0, 90))).toEqual(['unaccounted']);
  });

  it('splits frames into phases and lists the hitches with their causes', () => {
    const samples: FrameSample[] = [];
    let t = 1000;
    // Load: 2 s at 60 fps with one 120 ms frame that made shaders.
    for (let i = 0; i < 120; i++) {
      const ms = i === 50 ? 120 : 1000 / 60;
      samples.push(frame(t, ms, i === 50 ? { pipes: 3 } : {}));
      t += ms;
    }
    const loadEnd = t;
    // Drive: 2 s at 30 fps, one 80 ms frame with nothing to show for it.
    for (let i = 0; i < 60; i++) {
      const ms = i === 10 ? 80 : 1000 / 30;
      samples.push(frame(t, ms, { x: i, z: -i }));
      t += ms;
    }
    samples.push(frame(t, NaN)); // the last frame has no successor yet
    const r = summariseTour(
      samples,
      [
        { name: 'load', t0: 1000, t1: loadEnd, interrupted: false },
        { name: 'drive', t0: loadEnd, t1: t + 1, interrupted: false },
      ],
      { navReadySec: 0.5, firstBodiesSec: 1, settledSec: 2 },
      { kind: 'tour', build: 'test', createdAt: '', map: 'm', cold: true, graphics: 'g', device: {} },
    );
    expect(r.phases.map((p) => p.name)).toEqual(['load', 'drive']);
    const [load, drive] = r.phases;
    expect(load!.frames).toBe(120);
    expect(load!.hitches).toBe(1);
    expect(load!.pipelines).toBe(3);
    expect(load!.maxMs).toBe(120);
    expect(drive!.frames).toBe(60);
    expect(drive!.fps).toBeGreaterThan(28);
    expect(drive!.fps).toBeLessThan(30);
    expect(r.hitches).toHaveLength(2);
    expect(r.hitches[0]).toMatchObject({ phase: 'load', ms: 120, causes: ['shaders'], pipes: 3 });
    expect(r.hitches[1]).toMatchObject({ phase: 'drive', ms: 80, causes: ['unaccounted'], x: 10, z: -10 });
    expect(r.hitches.every((h) => h.ms > HITCH_MS)).toBe(true);
    // One timeline row a second, from the start of loading.
    expect(r.timeline[0]![0]).toBe(0);
    expect(r.timeline.length).toBeGreaterThanOrEqual(4);
  });
});
