import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

/** Millimetres, and cubic centimetres for the volume. Model files carry no reliable unit, so mm is assumed. */
export interface ModelSize {
  x: number;
  y: number;
  z: number;
  volume: number;
}

function parse(data: ArrayBuffer, name: string): THREE.Object3D {
  const type = name.split('.').pop()?.toLowerCase();
  if (type === '3mf') return new ThreeMFLoader().parse(data);
  if (type === 'obj') return new OBJLoader().parse(new TextDecoder().decode(data));
  return new THREE.Mesh(new STLLoader().parse(data));
}

function volumeOf(mesh: THREE.Mesh): number {
  const at = mesh.geometry.attributes.position;
  if (!at) return 0;
  const index = mesh.geometry.index;
  const count = index ? index.count : at.count;
  const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  let sum = 0;
  for (let i = 0; i + 2 < count; i += 3) {
    a.fromBufferAttribute(at, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
    b.fromBufferAttribute(at, index ? index.getX(i + 1) : i + 1).applyMatrix4(mesh.matrixWorld);
    c.fromBufferAttribute(at, index ? index.getX(i + 2) : i + 2).applyMatrix4(mesh.matrixWorld);
    sum += a.dot(b.cross(c));
  }
  return Math.abs(sum) / 6000;
}

export default function ModelViewer({
  load,
  name,
  onSize,
}: {
  load: () => Promise<ArrayBuffer>;
  name: string;
  onSize?: (size: ModelSize) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const latest = useRef({ load, onSize });
  useEffect(() => {
    latest.current = { load, onSize };
  });

  useEffect(() => {
    const box = host.current;
    if (!box) return;
    let live = true;
    let clean = () => {};

    const show = async () => {
      const model = parse(await latest.current.load(), name);
      if (!live) return;
      model.updateMatrixWorld(true);
      const bounds = new THREE.Box3().setFromObject(model);
      if (bounds.isEmpty()) throw new Error('empty');
      const size = bounds.getSize(new THREE.Vector3());
      const centre = bounds.getCenter(new THREE.Vector3());

      const material = new THREE.MeshStandardMaterial({ color: 0x5b54c9, roughness: 0.6, side: THREE.DoubleSide });
      let volume = 0;
      model.traverse((part) => {
        if (!(part instanceof THREE.Mesh)) return;
        volume += volumeOf(part);
        part.material = material;
        /* Many exporters write empty normals, which would render black. */
        part.geometry.deleteAttribute('normal');
        part.geometry.computeVertexNormals();
      });

      const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 1);
      const light = new THREE.DirectionalLight(0xffffff, 2);
      light.position.set(1, 1.5, 1);
      camera.add(light);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x777788, 2), camera);

      model.position.sub(centre);
      const upright = new THREE.Group();
      upright.rotation.x = -Math.PI / 2;
      upright.add(model);
      scene.add(upright);

      const reach = Math.max(size.length(), 0.001);
      camera.near = reach / 100;
      camera.far = reach * 20;
      camera.position.set(1, 0.8, 1.4).normalize().multiplyScalar(reach * 1.9);

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.maxDistance = reach * 6;
      const draw = () => renderer.render(scene, camera);
      const fit = () => {
        const { clientWidth: w, clientHeight: h } = box;
        if (!w || !h) return;
        renderer.setSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        draw();
      };
      controls.addEventListener('change', draw);
      const watcher = new ResizeObserver(fit);
      box.append(renderer.domElement);
      watcher.observe(box);
      fit();
      clean = () => {
        watcher.disconnect();
        controls.dispose();
        model.traverse((part) => part instanceof THREE.Mesh && part.geometry.dispose());
        material.dispose();
        renderer.dispose();
        renderer.domElement.remove();
      };
      setState('ready');
      latest.current.onSize?.({ x: size.x, y: size.y, z: size.z, volume });
    };

    show().catch(() => live && setState('failed'));
    return () => {
      live = false;
      clean();
    };
  }, [name]);

  return (
    <div className="model3d" role="img" aria-label={`3D preview of ${name}`}>
      <div ref={host} className="model3d__stage" />
      {state === 'ready' ? null : (
        <p className="model3d__note">{state === 'loading' ? 'Loading the model…' : 'This model can’t be previewed. Download it instead.'}</p>
      )}
    </div>
  );
}
