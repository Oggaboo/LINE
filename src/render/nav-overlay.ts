/**
 * Debug overlay showing where NPCs can walk.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  WireframeGeometry,
} from 'three/webgpu';
import type { NavDebug } from '../sim/protocol';

export function buildNavOverlay(nav: NavDebug): Group {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(nav.positions, 3));
  geo.setIndex(new BufferAttribute(nav.indices, 1));
  geo.translate(0, 0.04, 0);

  const fill = new Mesh(
    geo,
    new MeshBasicMaterial({
      color: '#29c4d6',
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }),
  );
  const lines = new LineSegments(
    new WireframeGeometry(geo),
    new LineBasicMaterial({ color: '#0d6e7a', transparent: true, opacity: 0.8, depthWrite: false }),
  );
  fill.renderOrder = 10;
  lines.renderOrder = 11;
  const group = new Group();
  group.name = 'navmesh-overlay';
  group.add(fill, lines);
  return group;
}

export function disposeNavOverlay(group: Group): void {
  group.traverse((obj) => {
    if (obj instanceof Mesh || obj instanceof LineSegments) {
      obj.geometry.dispose();
      (obj.material as { dispose(): void }).dispose();
    }
  });
}
