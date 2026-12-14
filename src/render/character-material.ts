/**
 * The character material: all body animation runs in the vertex shader.
 *
 * Per character, the CPU uploads 32 floats a frame:
 *   a = (x, y, z, body yaw)
 *   b = (walk phase, walk amount, bump, head turn)
 *   c = (skin, shirt, trousers, hair) colours, each packed as 0xRRGGBB in one float
 *   d = (height scale, width scale, hairstyle 0-3, random seed)
 *   e = (sit 0..1, walk shape A, walk shape B, upper-body turn)
 *   f = (right shoulder, right elbow, left shoulder, left elbow): a gesture's arm angles
 *   g = (crouch 0..1, lean, head tilt, arm fold): a gesture's posture
 *   h = (jacket colour, shoe colour, clothing bits, unused): bits 1 a jacket, 2 worn open,
 *       4 long sleeves, 8 bare legs (shorts or a skirt)
 * Gestures are keyframed data evaluated on the CPU (src/sim/gestures.ts); the shader adds them.
 * The walk's shape (src/social/gait.ts), six bits a value: A = right arm swing, left arm swing,
 * bounce (each 0..2), step width (0..1); B = limp (-1 left .. 1 right), knee lift (0..1.5), hip
 * sway (0..2). Cadence and how far the legs swing come in b (walk phase and amount).
 * The shader swings thighs, shins, arms and forearms around their joints, bobs and twists the
 * torso, turns the head, picks the hairstyle and colours each part. Normals get the same
 * rotations, so lighting follows the limbs. Shadows use the same vertex code. Sitting blends
 * thighs forward, shins down and the body onto the seat, with forearms resting forward.
 */
import {
  abs,
  attribute,
  clamp,
  cos,
  float,
  floor,
  Fn,
  instancedDynamicBufferAttribute,
  max,
  mix,
  mod,
  normalLocal,
  positionLocal,
  sin,
  step,
  uniform,
  vec3,
  vertexStage,
} from 'three/tsl';
import { InstancedInterleavedBuffer, MeshStandardNodeMaterial } from 'three/webgpu';
import { JOINTS } from './character-geometry';

/** Floats per character in the instance buffer. */
export const INSTANCE_STRIDE = 32;

// TSL's TypeScript types track exact node classes, which generic helpers like rotX can't
// satisfy. Shader-graph values are typed loosely here; the shader compiler checks them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;
type V3 = N;

const rotX = (v: V3, a: N): V3 => {
  const c = cos(a);
  const s = sin(a);
  return vec3(v.x, v.y.mul(c).sub(v.z.mul(s)), v.y.mul(s).add(v.z.mul(c)));
};

const rotY = (v: V3, a: N): V3 => {
  const c = cos(a);
  const s = sin(a);
  return vec3(v.x.mul(c).add(v.z.mul(s)), v.y, v.z.mul(c).sub(v.x.mul(s)));
};

const rotZ = (v: V3, a: N): V3 => {
  const c = cos(a);
  const s = sin(a);
  return vec3(v.x.mul(c).sub(v.y.mul(s)), v.x.mul(s).add(v.y.mul(c)), v.z);
};

/** 1 when lo <= x <= hi (x holds whole numbers), else 0. */
const inRange = (x: N, lo: number, hi: number): N => step(lo - 0.5, x).mul(step(x, hi + 0.5));

const unpack = (p: N): V3 => {
  const r = floor(p.div(65536));
  const g = mod(floor(p.div(256)), 256);
  const b = mod(p, 256);
  return vec3(r, g, b).div(255);
};

export interface CharacterMaterial {
  material: MeshStandardNodeMaterial;
  buffer: InstancedInterleavedBuffer;
  time: { value: number };
}

export function createCharacterMaterial(capacity: number): CharacterMaterial {
  const array = new Float32Array(capacity * INSTANCE_STRIDE);
  const buffer = new InstancedInterleavedBuffer(array, INSTANCE_STRIDE, 1);
  const iA: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 0);
  const iB: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 4);
  const iC: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 8);
  const iD: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 12);
  const iE: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 16);
  const iF: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 20);
  const iG: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 24);
  const iH: N = instancedDynamicBufferAttribute(buffer, 'vec4', INSTANCE_STRIDE, 28);
  const time: N = uniform(0);

  const part: N = attribute('part', 'float');
  const slot: N = attribute('slot', 'float');
  const hair: N = attribute('hair', 'float');

  const material = new MeshStandardNodeMaterial({ roughness: 0.82, metalness: 0 });

  material.positionNode = Fn(() => {
    const p: N = vec3(positionLocal).toVar();
    const n: N = vec3(normalLocal).toVar();

    const phase: N = iB.x;
    const amp: N = iB.y;
    const bump: N = iB.z;
    const look: N = iB.w;
    const height: N = iD.x;
    const width: N = iD.y;
    const style: N = iD.z;
    const seed: N = iD.w;
    const sit: N = iE.x;
    // Upper-body turn; a gesture's posture (see src/sim/gestures.ts).
    const bodyTurn: N = iE.w;
    // The walk's shape: six bits a value (powers of two, so the division is exact).
    const wA: N = iE.y;
    const wB: N = iE.z;
    const armR: N = mod(wA, 64).mul(2 / 63);
    const armL: N = mod(floor(wA.div(64)), 64).mul(2 / 63);
    const bounceK: N = mod(floor(wA.div(4096)), 64).mul(2 / 63);
    const widthK: N = floor(wA.div(262144)).mul(1 / 63);
    const limp: N = mod(wB, 64).mul(2 / 63).sub(1);
    const kneeK: N = mod(floor(wB.div(64)), 64).mul(1.5 / 63);
    const swayK: N = mod(floor(wB.div(4096)), 64).mul(2 / 63);
    const crouch: N = iG.x;
    const gLean: N = iG.y;
    const headTilt: N = iG.z;
    // Arms turned in at the shoulder (a gesture's): bent forearms come across the body.
    const fold: N = iG.w;

    // Which part is this vertex?
    const isTorso: N = inRange(part, 0, 0);
    const isHead: N = inRange(part, 1, 1);
    const isArm: N = inRange(part, 2, 5);
    const isLeg: N = inRange(part, 6, 9);
    const isLower: N = inRange(part, 3, 3).add(inRange(part, 5, 5)).add(inRange(part, 7, 7)).add(inRange(part, 9, 9));
    const isLeft: N = inRange(part, 2, 3).add(inRange(part, 6, 7));
    const side: N = mix(float(1), float(-1), isLeft); // +x right, -x left

    // Gait: the right side runs half a cycle behind the left.
    const ph: N = phase.add(mix(float(Math.PI), float(0), isLeft));
    const s: N = sin(ph);
    const c: N = cos(ph);
    // Legs: thigh swing, knee bends most in early swing (less for a shuffle).
    // Seated: thighs forward to horizontal, shins back down to the floor.
    // Crouching (a gesture's posture): thighs forward, knees bent further, the body lowered.
    // A limp: the bad leg swings less.
    const badLeg: N = max(limp.mul(side), 0);
    const thigh: N = s.mul(0.42).mul(amp).mul(float(1).sub(badLeg.mul(0.35))).add(sit.mul(Math.PI / 2)).add(crouch.mul(1.15));
    const knee: N = amp.mul(max(cos(ph.sub(0.9)), 0).mul(0.95).mul(kneeK).add(0.06)).negate().sub(sit.mul(Math.PI / 2)).sub(crouch.mul(2.0));
    // Arms swing against the same-side leg; a bump throws them up in front; seated, forearms
    // rest forward (on a desk or the lap).
    // Gestures, on top: arm angles evaluated per person on the CPU (src/sim/gestures.ts).
    const isRightArm: N = inRange(part, 4, 5);
    const gShoulder: N = mix(iF.z, iF.x, isRightArm);
    const gElbow: N = mix(iF.w, iF.y, isRightArm);
    // Each arm swings as much as the walk says (none for an arm that's holding something).
    const armK: N = mix(armL, armR, isRightArm);
    const shoulder: N = s.mul(-0.32).mul(amp).mul(armK).add(bump.mul(1.0)).add(sit.mul(0.35)).add(gShoulder);
    const elbow: N = amp.mul(0.25).add(0.22).add(bump.mul(0.7)).add(c.mul(0.08).mul(amp).mul(armK)).add(sit.mul(0.9)).add(gElbow);
    // Idle: a slow weight shift so standing people aren't frozen statues (much less seated).
    const idle: N = float(1).sub(amp.min(1)).mul(float(1).sub(sit.mul(0.8)));
    // Walking, the hips sway over each foot in turn (more for a wide or uneven walk), and a limp
    // dips the body over the bad leg.
    const sp: N = sin(phase);
    const sway: N = sin(time.mul(0.9).add(seed.mul(6.283))).mul(0.035).mul(idle).mul(swayK)
      .add(sp.mul(0.025).mul(amp).mul(swayK))
      .add(limp.mul(0.05).mul(amp).mul(max(sp.mul(limp.sign()), 0)));
    // Torso: forward lean with speed, twist against the hips, lean back when bumped.
    // (Positive rotation about x tips the top backwards, towards +z.)
    const lean: N = bump.mul(0.22).sub(amp.mul(0.07)).add(gLean).sub(crouch.mul(0.25));
    const twist: N = sp.mul(0.09).mul(amp).add(bodyTurn);
    const bob: N = cos(phase.mul(2)).mul(0.025).mul(amp).mul(bounceK).sub(abs(limp).mul(0.02).mul(amp).mul(max(sp.mul(limp.sign()), 0)));

    const angle1: N = mix(thigh, shoulder, isArm);
    const angle2: N = mix(knee, elbow, isArm);
    const pivot1: N = mix(
      vec3(side.mul(JOINTS.hipX), JOINTS.hipY, 0),
      vec3(side.mul(JOINTS.shoulderX), JOINTS.shoulderY, 0),
      isArm,
    );
    const pivot2: N = mix(vec3(side.mul(JOINTS.hipX), JOINTS.kneeY, 0), vec3(side.mul(JOINTS.shoulderX), JOINTS.elbowY, 0), isArm);
    const isLimb: N = isArm.add(isLeg);

    // Lower segment bends at the knee or elbow, then the whole limb swings at hip or shoulder.
    const bent0: N = mix(p, rotX(p.sub(pivot2), angle2).add(pivot2), isLower);
    const bentN0: N = mix(n, rotX(n, angle2), isLower);
    // Arms turn in about their own length (the upper arm's axis) before they swing.
    const armAxis: N = vec3(side.mul(JOINTS.shoulderX), 0, 0);
    const foldA: N = fold.mul(side).mul(isArm);
    const bent: N = rotY(bent0.sub(armAxis), foldA).add(armAxis);
    const bentN: N = rotY(bentN0, foldA);
    const swung: N = rotX(bent.sub(pivot1), angle1).add(pivot1);
    const swungN: N = rotX(bentN, angle1);
    p.assign(mix(p, swung, isLimb));
    n.assign(mix(n, swungN, isLimb));
    // Step width: walking, the feet come in under the body (7 cm apart, narrow, to 13 cm, wide:
    // Hollman et al. 2011), more the further below the hip; standing, they stay hip width apart.
    const footX: N = widthK.mul(0.03).add(0.035 - JOINTS.hipX).mul(clamp(amp, 0, 1));
    p.assign(p.add(vec3(side.mul(footX).mul(max(float(JOINTS.hipY).sub(p.y), 0).div(JOINTS.hipY)).mul(isLeg), 0, 0)));

    // Head tilts (a gesture) and turns to look.
    const neck: N = vec3(...JOINTS.neck);
    p.assign(mix(p, rotY(rotX(p.sub(neck), headTilt), look).add(neck), isHead));
    n.assign(mix(n, rotY(rotX(n, headTilt), look), isHead));

    // Upper body follows the torso.
    const upper: N = isTorso.add(isHead).add(isArm);
    const pelvis: N = vec3(...JOINTS.pelvis);
    const torsoP: N = rotY(rotX(p.sub(pelvis), lean), twist).add(pelvis);
    const torsoN: N = rotY(rotX(n, lean), twist);
    p.assign(mix(p, torsoP, upper));
    n.assign(mix(n, torsoN, upper));

    // Whole body: idle sway, bob, proportions.
    p.assign(rotZ(p.sub(pelvis), sway).add(pelvis));
    n.assign(rotZ(n, sway));
    p.assign(p.add(vec3(0, bob.sub(sit.mul(JOINTS.hipY - JOINTS.kneeY)).sub(crouch.mul((JOINTS.hipY - JOINTS.kneeY) * 0.75)), 0)));
    p.assign(p.mul(vec3(width, height, width)));

    // Hairstyle: style 0 is bald; caps show for 1-3; panels and buns only for their style.
    const showHair: N = step(0.5, style).mul(
      step(hair, 1.5).add(step(abs(hair.sub(style)), 0.5)).min(1),
    );
    const visible: N = mix(float(1), showHair, step(0.5, hair));
    p.assign(p.mul(visible));

    // Place in the world.
    const world: N = rotY(p, iA.w).add(iA.xyz);
    normalLocal.assign(rotY(n, iA.w));
    return world;
  })();

  const skin: N = unpack(iC.x);
  const shirt: N = unpack(iC.y);
  const pants: N = unpack(iC.z);
  const hairColor: N = unpack(iC.w);
  const jacket: N = unpack(iH.x);
  const shoes: N = unpack(iH.y);
  const bits: N = iH.z;
  const hasJacket: N = mod(bits, 2);
  const open: N = mod(floor(bits.div(2)), 2);
  const long: N = mod(floor(bits.div(4)), 2);
  const bare: N = mod(floor(bits.div(8)), 2);
  // The top is the jacket if they wear one; its sleeves are long.
  const top: N = mix(shirt, jacket, hasJacket);
  const sleeve: N = mix(skin, top, max(long, hasJacket));
  const shin: N = mix(pants, skin, bare);
  const front: N = mix(shirt, jacket, hasJacket.mul(float(1).sub(open)));
  // Worked out per vertex: a colour packed in one float needs all 24 bits, and interpolating it
  // across a triangle for each pixel can lose some (speckled tops). Each face has one slot, so the
  // colour is the same at all three corners.
  const colour: N = skin.mul(inRange(slot, 0, 0))
    .add(top.mul(inRange(slot, 1, 1)))
    .add(pants.mul(inRange(slot, 2, 2)))
    .add(shoes.mul(inRange(slot, 3, 3)))
    .add(hairColor.mul(inRange(slot, 4, 4)))
    .add(sleeve.mul(inRange(slot, 5, 5)))
    .add(shin.mul(inRange(slot, 6, 6)))
    .add(front.mul(inRange(slot, 7, 7)));
  material.colorNode = vertexStage(colour) as N;

  return { material, buffer, time };
}
