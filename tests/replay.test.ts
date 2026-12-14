/**
 * Replay (src/replay/replay.ts): packing frames and back, the recorder's frame rate and memory
 * cap, and the player's seeking, speed and looping.
 */
import { describe, expect, it } from 'vitest';
import { AGENT_STRIDE, F_BUMP, F_FACING, F_GESTURE, F_LOOK, F_POSE, F_RECORD } from '../src/sim/protocol';
import { decodeFrame, encodeFrame, REPLAY_BYTES_PER_PERSON, ReplayPlayer, ReplayRecorder } from '../src/replay/replay';

function snapshot(n: number, t: number): Float32Array {
  const a = new Float32Array(n * AGENT_STRIDE);
  for (let k = 0; k < n; k++) {
    const o = k * AGENT_STRIDE;
    a[o] = 300 + Math.sin(k) * 400 + t; // x within +-800 m of the origin
    a[o + 1] = (k % 3) * 3.5;
    a[o + 2] = -200 + Math.cos(k) * 300;
    a[o + 3] = Math.sin(k + t) * 1.4;
    a[o + 4] = -Math.cos(k) * 1.2;
    a[o + F_BUMP] = (k % 10) / 10;
    a[o + F_LOOK] = k % 5 === 0 ? NaN : Math.sin(k) * 3;
    a[o + F_POSE] = k % 7 === 0 ? 1 : 0;
    a[o + F_FACING] = k % 4 === 0 ? NaN : -Math.cos(k) * 3;
    a[o + F_RECORD] = k * 37 + 1_000_000;
    a[o + F_GESTURE] = k % 16;
  }
  return a;
}

const angleDiff = (a: number, b: number) => Math.abs(((a - b + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);

describe('replay', () => {
  it('packs 44 bytes a person into 16, and back within a couple of centimetres and degrees', () => {
    const a = snapshot(2000, 0);
    const f = encodeFrame(a, 300, -200);
    expect(f.data.byteLength).toBe(2000 * REPLAY_BYTES_PER_PERSON);
    const b = decodeFrame(f, 300, -200);
    for (let k = 0; k < 2000; k++) {
      const o = k * AGENT_STRIDE;
      expect(Math.abs(b[o]! - a[o]!)).toBeLessThan(0.013);
      expect(Math.abs(b[o + 1]! - a[o + 1]!)).toBeLessThan(0.006);
      expect(Math.abs(b[o + 2]! - a[o + 2]!)).toBeLessThan(0.013);
      expect(Math.abs(b[o + 3]! - a[o + 3]!)).toBeLessThan(0.021);
      expect(Math.abs(b[o + F_BUMP]! - a[o + F_BUMP]!)).toBeLessThan(0.003);
      for (const f2 of [F_LOOK, F_FACING]) {
        if (Number.isNaN(a[o + f2]!)) expect(b[o + f2]).toBeNaN();
        else expect(angleDiff(b[o + f2]!, a[o + f2]!)).toBeLessThan(0.0125);
      }
      expect(b[o + F_POSE]).toBeCloseTo(a[o + F_POSE]!, 2);
      expect(b[o + F_RECORD]).toBe(a[o + F_RECORD]);
      expect(b[o + F_GESTURE]).toBe(a[o + F_GESTURE]);
    }
  });

  it('records at its own rate, under its memory cap, from a fresh start when the world goes back', () => {
    const per = 1000 * REPLAY_BYTES_PER_PERSON;
    const rec = new ReplayRecorder({ hz: 10, maxBytes: per * 50 });
    let kept = 0;
    for (let s = 0; s < 300; s++) if (rec.add(snapshot(1000, s / 30), s / 30, { clock: 1000 + s / 30, speech: s === 31 ? [{ record: 1, text: 'Hi', loud: 0.3 }] : undefined })) kept++;
    expect(kept).toBe(100); // 30 Hz snapshots, 10 frames a second, ten seconds
    expect(rec.frames.length).toBe(50); // the cap keeps the newest
    expect(rec.bytes).toBeLessThanOrEqual(per * 50);
    expect(rec.end).toBeCloseTo(9.9, 1);
    expect(rec.duration).toBeCloseTo(4.9, 1);
    rec.add(snapshot(1000, 0), 0); // a jump back: a new recording
    expect(rec.frames.length).toBe(1);
  });

  it('plays back by time: seeking, speed, the frame interval for interpolation, looping', () => {
    const rec = new ReplayRecorder({ hz: 10 });
    for (let s = 0; s <= 60; s++) rec.add(snapshot(50, s / 10), s / 10, { clock: s / 10 });
    const p = new ReplayPlayer(rec);
    const first = p.advance(0)!;
    expect(first.frame.t).toBe(0);
    expect(first.tickMs).toBeCloseTo(100);
    expect(p.advance(0.05)).toBeNull(); // still the same frame
    p.speed = 2;
    expect(p.advance(0.05)!.tickMs).toBeCloseTo(50); // 2x: half the real time between frames
    p.seek(4.05);
    expect(p.advance(0)!.frame.t).toBeCloseTo(4);
    // Buffers go round a small pool.
    const s1 = p.advance(0.1)!;
    expect(p.owns(s1.agents)).toBe(true);
    p.release(s1.agents);
    p.advance(10);
    expect(p.playing).toBe(false); // stops at the end
    p.loop = true;
    p.playing = true;
    p.seek(5.95);
    p.advance(0.2);
    expect(p.t).toBeLessThan(1); // back to the start
  });
});
