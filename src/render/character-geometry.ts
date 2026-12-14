/**
 * Character body geometry at three levels of detail.
 *
 * A character is one mesh in its rest pose (standing, facing -z, feet at y = 0, about 1.75 m
 * tall). Every vertex carries:
 *  - `part`: which body part it belongs to, so the vertex shader can swing limbs
 *  - `slot`: which colour it takes (skin, shirt, trousers, shoes, hair, and three that depend on
 *    what they wear: the forearm (skin, or a long sleeve), the shin (trouser leg, or bare), and a
 *    strip down the chest that shows the shirt under an open jacket)
 *  - `hair`: 0 for body; otherwise which hair styles show it (1 = every style, 2 = long only,
 *    3 = bun only)
 *
 * Left is -x and right is +x (seen from behind, facing -z).
 */
import { BoxGeometry, CylinderGeometry, Float32BufferAttribute, SphereGeometry, type BufferGeometry } from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const enum Part {
  Torso = 0,
  Head = 1,
  UpperArmL = 2,
  ForearmL = 3,
  UpperArmR = 4,
  ForearmR = 5,
  ThighL = 6,
  ShinL = 7,
  ThighR = 8,
  ShinR = 9,
}

export const enum Slot {
  Skin = 0,
  Shirt = 1,
  Pants = 2,
  Shoes = 3,
  Hair = 4,
  /** Forearm: skin, or the top's colour in long sleeves or a jacket. */
  Sleeve = 5,
  /** Shin: the trousers' colour, or skin with bare legs. */
  Shin = 6,
  /** A strip down the chest front: the shirt, or a closed jacket. */
  Front = 7,
}

/** Joint positions in the rest pose (metres). Shared with the animation shader. */
export const JOINTS = {
  pelvis: [0, 0.95, 0],
  neck: [0, 1.5, 0],
  shoulderX: 0.205,
  shoulderY: 1.43,
  elbowY: 1.14,
  hipX: 0.09,
  hipY: 0.93,
  kneeY: 0.5,
} as const;

type Geo = BufferGeometry;

function tag(geo: Geo, part: Part, slot: Slot, hair = 0): Geo {
  const g = geo;
  g.deleteAttribute('uv');
  const n = g.getAttribute('position').count;
  g.setAttribute('part', new Float32BufferAttribute(new Float32Array(n).fill(part), 1));
  g.setAttribute('slot', new Float32BufferAttribute(new Float32Array(n).fill(slot), 1));
  g.setAttribute('hair', new Float32BufferAttribute(new Float32Array(n).fill(hair), 1));
  return g;
}

/** A vertical limb segment hanging down from (x, top) to (x, top - length). */
function limb(radiusTop: number, radiusBottom: number, length: number, x: number, top: number, radial: number): Geo {
  const g = radial > 4 ? new CylinderGeometry(radiusTop, radiusBottom, length, radial, 1) : new BoxGeometry(radiusTop * 2, length, radiusTop * 2);
  g.translate(x, top - length / 2, 0);
  return g;
}

function box(w: number, h: number, d: number, x: number, y: number, z: number): Geo {
  const g = new BoxGeometry(w, h, d);
  g.translate(x, y, z);
  return g;
}

function sphere(r: number, x: number, y: number, z: number, ws: number, hs: number, sx = 1, sy = 1, sz = 1): Geo {
  const g = new SphereGeometry(r, ws, hs);
  g.scale(sx, sy, sz);
  g.translate(x, y, z);
  return g;
}

/** A dome over the top and back of the head (the base of every hairstyle). */
function hairCap(radial: number): Geo {
  const g = new SphereGeometry(0.122, radial, Math.max(3, radial / 2), 0, Math.PI * 2, 0, Math.PI * 0.58);
  g.scale(0.95, 1.05, 1.02);
  g.rotateX(0.35); // tilt back so the cap covers more of the back of the head
  g.translate(0, 1.645, 0.012);
  return g;
}

function build(parts: Geo[]): Geo {
  // Make every part indexed so they can be merged together.
  const merged = mergeGeometries(parts, false);
  if (!merged) throw new Error('character geometry: parts have mismatched attributes');
  merged.computeBoundingSphere();
  return merged;
}

/** LOD 0, for characters near the camera: rounded limbs, hands, nose, three hairstyles. */
export function characterLod0(): Geo {
  const { shoulderX, shoulderY, elbowY, hipX, hipY, kneeY } = JOINTS;
  const r = 10;
  const parts: Geo[] = [];
  // Torso (shirt) and pelvis (trousers).
  const chest = new CylinderGeometry(0.185, 0.155, 0.5, r, 1);
  chest.scale(1, 1, 0.62);
  chest.translate(0, 1.22, 0);
  parts.push(tag(chest, Part.Torso, Slot.Shirt));
  parts.push(tag(sphere(0.185, 0, 1.43, 0, r, 6, 1, 0.35, 0.62), Part.Torso, Slot.Shirt)); // shoulders
  const hips = new CylinderGeometry(0.155, 0.16, 0.17, r, 1);
  hips.scale(1, 1, 0.68);
  hips.translate(0, 0.97 - 0.085 + 0.08, 0);
  parts.push(tag(hips, Part.Torso, Slot.Pants));
  // Down the front of the chest, just proud of it: shows the shirt under an open jacket.
  const strip = new CylinderGeometry(0.191, 0.161, 0.46, 3, 1, true, Math.PI - 0.27, 0.54);
  strip.scale(1, 1, 0.62);
  strip.translate(0, 1.21, 0);
  parts.push(tag(strip, Part.Torso, Slot.Front));
  // Neck and head.
  parts.push(tag(limb(0.048, 0.055, 0.1, 0, 1.56, 8), Part.Head, Slot.Skin));
  parts.push(tag(sphere(0.112, 0, 1.64, 0, 12, 10, 0.9, 1.1, 1), Part.Head, Slot.Skin));
  parts.push(tag(box(0.03, 0.045, 0.04, 0, 1.63, -0.11), Part.Head, Slot.Skin)); // nose
  // Hair: a cap for every style, a back panel for "long", a bun for "bun".
  parts.push(tag(hairCap(12), Part.Head, Slot.Hair, 1));
  const panel = box(0.2, 0.26, 0.05, 0, 1.5, 0.09);
  panel.rotateX(-0.12);
  parts.push(tag(panel, Part.Head, Slot.Hair, 2));
  parts.push(tag(sphere(0.055, 0, 1.68, 0.13, 8, 6), Part.Head, Slot.Hair, 3));
  // Arms: shirt sleeve on the upper arm, forearm (bare or sleeved), hand.
  for (const [side, up, fore] of [
    [-1, Part.UpperArmL, Part.ForearmL],
    [1, Part.UpperArmR, Part.ForearmR],
  ] as const) {
    const x = side * shoulderX;
    parts.push(tag(limb(0.055, 0.048, shoulderY - elbowY + 0.02, x, shoulderY + 0.01, 8), up, Slot.Shirt));
    parts.push(tag(limb(0.043, 0.036, 0.25, x, elbowY, 8), fore, Slot.Sleeve));
    parts.push(tag(sphere(0.045, x, elbowY - 0.29, -0.005, 8, 6, 0.8, 1.2, 1), fore, Slot.Skin));
    // Legs: thigh, shin, shoe.
    const hx = side * hipX;
    parts.push(tag(limb(0.078, 0.062, hipY - kneeY + 0.02, hx, hipY + 0.01, 10), side < 0 ? Part.ThighL : Part.ThighR, Slot.Pants));
    parts.push(tag(limb(0.058, 0.045, kneeY - 0.07, hx, kneeY, 10), side < 0 ? Part.ShinL : Part.ShinR, Slot.Shin));
    parts.push(tag(box(0.1, 0.075, 0.25, hx, 0.0375, -0.045), side < 0 ? Part.ShinL : Part.ShinR, Slot.Shoes));
  }
  return build(parts);
}

/** LOD 1, for the middle distance: boxes, same parts and animation, all hairstyles. */
export function characterLod1(): Geo {
  const { shoulderX, shoulderY, elbowY, hipX, hipY, kneeY } = JOINTS;
  const parts: Geo[] = [
    tag(box(0.36, 0.52, 0.21, 0, 1.21, 0), Part.Torso, Slot.Shirt),
    tag(box(0.31, 0.16, 0.2, 0, 0.97, 0), Part.Torso, Slot.Pants),
    tag(box(0.09, 0.46, 0.006, 0, 1.2, -0.108), Part.Torso, Slot.Front),
    tag(box(0.2, 0.25, 0.22, 0, 1.635, 0), Part.Head, Slot.Skin),
    tag(box(0.22, 0.09, 0.24, 0, 1.75, 0.01), Part.Head, Slot.Hair, 1),
    tag(box(0.2, 0.26, 0.05, 0, 1.52, 0.1), Part.Head, Slot.Hair, 2),
    tag(box(0.1, 0.1, 0.08, 0, 1.68, 0.14), Part.Head, Slot.Hair, 3),
  ];
  for (const side of [-1, 1] as const) {
    const x = side * shoulderX;
    parts.push(tag(box(0.1, shoulderY - elbowY, 0.1, x, (shoulderY + elbowY) / 2, 0), side < 0 ? Part.UpperArmL : Part.UpperArmR, Slot.Shirt));
    const fore = side < 0 ? Part.ForearmL : Part.ForearmR;
    parts.push(tag(box(0.08, 0.25, 0.08, x, elbowY - 0.125, 0), fore, Slot.Sleeve));
    parts.push(tag(box(0.08, 0.07, 0.08, x, elbowY - 0.285, 0), fore, Slot.Skin)); // hand
    const hx = side * hipX;
    parts.push(tag(box(0.14, hipY - kneeY, 0.14, hx, (hipY + kneeY) / 2, 0), side < 0 ? Part.ThighL : Part.ThighR, Slot.Pants));
    parts.push(tag(box(0.11, kneeY - 0.07, 0.11, hx, (kneeY + 0.07) / 2, 0), side < 0 ? Part.ShinL : Part.ShinR, Slot.Shin));
    parts.push(tag(box(0.1, 0.07, 0.24, hx, 0.035, -0.04), side < 0 ? Part.ShinL : Part.ShinR, Slot.Shoes));
  }
  return build(parts);
}

/** LOD 2, for the far distance: torso, head, hair cap, whole arms and legs. */
export function characterLod2(): Geo {
  const { shoulderX, shoulderY, hipX, hipY } = JOINTS;
  const parts: Geo[] = [
    tag(box(0.36, 0.66, 0.21, 0, 1.17, 0), Part.Torso, Slot.Shirt),
    tag(box(0.2, 0.26, 0.22, 0, 1.63, 0), Part.Head, Slot.Skin),
    tag(box(0.22, 0.08, 0.24, 0, 1.75, 0.01), Part.Head, Slot.Hair, 1),
  ];
  for (const side of [-1, 1] as const) {
    parts.push(tag(box(0.09, 0.62, 0.09, side * shoulderX, shoulderY - 0.31, 0), side < 0 ? Part.UpperArmL : Part.UpperArmR, Slot.Shirt));
    parts.push(tag(box(0.14, hipY, 0.14, side * hipX, hipY / 2, 0), side < 0 ? Part.ThighL : Part.ThighR, Slot.Pants));
  }
  return build(parts);
}
