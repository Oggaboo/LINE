/**
 * Draws world objects from the simulation's state: door leaves that swing open and shut (with a
 * red mark on locked doors), and for each light switch, the switch plate and a ceiling lamp in
 * its place that glows when the lights are on. The few lit rooms nearest the camera also get a
 * real point light.
 */
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, PointLight, type Vector3 } from 'three/webgpu';
import type { MapDef } from '../world/map';

const MAX_POINT_LIGHTS = 4;

export class WorldObjectMeshes {
  readonly group = new Group();
  private leaves: Group[] = [];
  private lockMarks: Mesh[] = [];
  private lamps: Mesh[] = [];
  private lampPos: Vector3[] = [];
  private lights: PointLight[] = [];
  private lightOn: Uint8Array = new Uint8Array(0);
  private readonly doorMat = new MeshStandardMaterial({ color: '#8a6a4a', roughness: 0.7 });
  private readonly lockMat = new MeshStandardMaterial({ color: '#d83a3a', emissive: '#a01818', emissiveIntensity: 0.8 });
  private readonly lampOn = new MeshStandardMaterial({ color: '#fffbe8', emissive: '#fff4d0', emissiveIntensity: 2.2 });
  private readonly lampOff = new MeshStandardMaterial({ color: '#5a5a5a', roughness: 0.9 });
  private readonly plateMat = new MeshStandardMaterial({ color: '#e8e4da', roughness: 0.5 });

  constructor() {
    for (let i = 0; i < MAX_POINT_LIGHTS; i++) {
      const l = new PointLight('#fff2d6', 0, 10, 2);
      l.castShadow = false;
      this.lights.push(l);
      this.group.add(l);
    }
  }

  setMap(map: MapDef): void {
    for (const g of this.leaves) this.group.remove(g);
    for (const m of [...this.lamps, ...this.lockMarks]) this.group.remove(m);
    this.group.children.filter((c) => c.userData.plate).forEach((c) => this.group.remove(c));
    this.leaves = [];
    this.lockMarks = [];
    this.lamps = [];
    this.lampPos = [];
    for (const d of map.doors ?? []) {
      // A leaf hinged at one jamb; it swings by rotating its pivot group.
      const pivot = new Group();
      const w = d.width - 0.04;
      const leaf = new Mesh(new BoxGeometry(w, d.height - 0.02, 0.05), this.doorMat);
      leaf.position.set(w / 2, (d.height - 0.02) / 2, 0);
      leaf.castShadow = true;
      pivot.add(leaf);
      const mark = new Mesh(new BoxGeometry(0.12, 0.12, 0.07), this.lockMat);
      mark.position.set(w - 0.15, 1.05, 0);
      mark.visible = false;
      pivot.add(mark);
      if (d.axis === 'x') {
        pivot.position.set(d.position.x - d.width / 2 + 0.02, d.position.y, d.position.z);
      } else {
        pivot.position.set(d.position.x, d.position.y, d.position.z - d.width / 2 + 0.02);
        pivot.rotation.y = -Math.PI / 2;
      }
      pivot.userData.base = pivot.rotation.y;
      // A sliding door (a lift's) moves its leaf aside, into the wall, instead of turning.
      if (d.slide) {
        pivot.userData.slideLeaf = leaf;
        pivot.userData.slideWidth = w;
      }
      // A positive turn swings an 'x' wall's leaf towards -z and a 'z' wall's towards +x.
      pivot.userData.sign = (d.swing ?? 1) * (d.axis === 'x' ? -1 : 1);
      this.leaves.push(pivot);
      this.lockMarks.push(mark);
      this.group.add(pivot);
    }
    for (const s of map.switches ?? []) {
      const plate = new Mesh(new BoxGeometry(0.1, 0.14, 0.1), this.plateMat);
      plate.position.set(s.position.x, s.position.y, s.position.z);
      plate.userData.plate = true;
      this.group.add(plate);
      const place = map.places.find((p) => p.id === s.place);
      if (!place) continue;
      const lamp = new Mesh(new BoxGeometry(1.4, 0.05, 0.5), this.lampOn);
      const cx = (place.min.x + place.max.x) / 2;
      const cz = (place.min.z + place.max.z) / 2;
      lamp.position.set(cx, place.max.y - 0.05, cz);
      this.lamps.push(lamp);
      this.lampPos.push(lamp.position.clone());
      this.group.add(lamp);
    }
    this.lightOn = new Uint8Array(this.lamps.length).fill(1);
  }

  /** Applies state from the simulation: per door (state code, openness), per switch (on). */
  update(world: { doors: Float32Array; lights: Uint8Array }): void {
    for (let i = 0; i < this.leaves.length; i++) {
      const pivot = this.leaves[i]!;
      const open = world.doors[i * 2 + 1] ?? 0;
      const slide = pivot.userData.slideLeaf as Mesh | undefined;
      if (slide) slide.position.x = pivot.userData.slideWidth * (0.5 - open * 0.95);
      else pivot.rotation.y = pivot.userData.base + pivot.userData.sign * open * (Math.PI / 2) * 0.95;
      this.lockMarks[i]!.visible = world.doors[i * 2] === 2;
    }
    for (let i = 0; i < this.lamps.length; i++) {
      const on = world.lights[i] ?? 1;
      if (on !== this.lightOn[i]) {
        this.lightOn[i] = on;
        this.lamps[i]!.material = on ? this.lampOn : this.lampOff;
      }
    }
  }

  /** Gives the nearest lit rooms a real point light. Call once per frame. */
  placeLights(eye: Vector3): void {
    const order = this.lampPos
      .map((p, i) => ({ i, d: p.distanceToSquared(eye) }))
      .filter((o) => this.lightOn[o.i] && Math.abs(this.lampPos[o.i]!.y - eye.y) < 3.5)
      .sort((a, b) => a.d - b.d);
    for (let k = 0; k < this.lights.length; k++) {
      const l = this.lights[k]!;
      const o = order[k];
      if (o && o.d < 30 * 30) {
        l.position.copy(this.lampPos[o.i]!).setY(this.lampPos[o.i]!.y - 0.3);
        l.intensity = 9;
      } else l.intensity = 0;
    }
  }
}
