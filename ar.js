// Phone AR for people without glasses: builds the arrangement the way the glasses do (same vase
// choice, stem placement and stalk joins as FlowerViewer.PlaceStem / StalkTube), entirely in the
// browser, then opens it on the table with the phone's own AR viewer (AR Quick Look on iPhone).
// Nothing is uploaded: the scene is made here from the public flower models.
import * as THREE from "three";
import { GLTFLoader } from "./vendor/examples/jsm/loaders/GLTFLoader.js";
import { USDZExporter } from "./vendor/examples/jsm/exporters/USDZExporter.js";

const loader = new GLTFLoader();
const cache = new Map();
function load(url) {
  if (!cache.has(url)) cache.set(url, loader.loadAsync(url).then(g => g.scene));
  return cache.get(url).then(s => s.clone(true));
}

// ---- Unity vase space (left-handed, as the glasses and the share link use) -> three.js / glTF ----
// glTF flips x: position (-x, y, z), rotation (x, -y, -z, w).
const V = (a) => new THREE.Vector3(a[0], a[1], a[2]);
const toGL = (v) => new THREE.Vector3(-v.x, v.y, v.z);
const qToGL = (q) => new THREE.Quaternion(q.x, -q.y, -q.z, q.w);

// Unity Quaternion.FromToRotation and Euler(0, y, 0), in Unity space (the maths is handedness-agnostic
// for these; we convert once at the end).
const fromTo = (a, b) => new THREE.Quaternion().setFromUnitVectors(a.clone().normalize(), b.clone().normalize());
const yaw = (deg) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), deg * Math.PI / 180);   // same algebra as Unity's Euler(0, deg, 0)

// Like the glasses: heads that would pass through each other are nudged apart (display only).
function fluff(items, cat) {
  const heads = items.map(it => V(it.head)), radii = items.map(it => {
    const d = cat.stems.find(s => s.id === it.id); return (d ? d.headSize * 0.5 : 0.03) * (it.scale || 1); });
  for (let iter = 0; iter < 8; iter++)
    for (let a = 0; a < heads.length; a++)
      for (let b = a + 1; b < heads.length; b++) {
        const d = heads[b].clone().sub(heads[a]), need = (radii[a] + radii[b]) * 0.85, dist = d.length();
        if (dist >= need) continue;
        let dir = new THREE.Vector3(d.x, d.y * 0.3, d.z);
        if (dir.lengthSq() < 1e-8) dir.set(Math.cos(a * 2.4 + b), 0, Math.sin(a * 2.4 + b));
        dir.normalize().multiplyScalar((need - dist) * 0.5);
        heads[a].sub(dir); heads[b].add(dir);
      }
  return items.map((it, i) => ({ ...it, head: [heads[i].x, heads[i].y, heads[i].z] }));
}

// The added stalk: a cubic Bezier tube from the real stem's cut end into the vase (StalkTube.Build).
// Built in Unity space, emitted in glTF space.
function stalkGeometry(p0, dir0, p3, dir3, radius) {
  const SEG = 16, SIDES = 10, L = p0.distanceTo(p3);
  const p1 = p0.clone().add(dir0.clone().normalize().multiplyScalar(L * 0.45)), p2 = p3.clone().sub(dir3.clone().normalize().multiplyScalar(L * 0.3));
  const pos = [], nrm = [], idx = [];
  let prevT = dir0.clone().normalize();
  let n = new THREE.Vector3().crossVectors(prevT, Math.abs(prevT.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
  for (let i = 0; i <= SEG; i++) {
    const t = i / SEG, u = 1 - t;
    const c = p0.clone().multiplyScalar(u * u * u).add(p1.clone().multiplyScalar(3 * u * u * t)).add(p2.clone().multiplyScalar(3 * u * t * t)).add(p3.clone().multiplyScalar(t * t * t));
    let tan = p1.clone().sub(p0).multiplyScalar(3 * u * u).add(p2.clone().sub(p1).multiplyScalar(6 * u * t)).add(p3.clone().sub(p2).multiplyScalar(3 * t * t));
    if (tan.lengthSq() < 1e-12) tan = prevT.clone(); tan.normalize();
    n.applyQuaternion(fromTo(prevT, tan)).normalize(); prevT = tan;
    const b = new THREE.Vector3().crossVectors(tan, n);
    const r = radius * (i === 0 ? 1.15 : 1);
    for (let k = 0; k <= SIDES; k++) {
      const a = k / SIDES * Math.PI * 2, o = n.clone().multiplyScalar(Math.cos(a)).add(b.clone().multiplyScalar(Math.sin(a)));
      const p = toGL(c.clone().add(o.clone().multiplyScalar(r))), on = toGL(o);
      pos.push(p.x, p.y, p.z); nrm.push(on.x, on.y, on.z);
    }
  }
  for (let i = 0; i < SEG; i++)
    for (let k = 0; k < SIDES; k++) {
      const a = i * (SIDES + 1) + k, c2 = a + SIDES + 1;
      idx.push(a, c2, a + 1, a + 1, c2, c2 + 1);   // Unity's order: the x flip turns its clockwise front into glTF's counter-clockwise front
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
  g.setIndex(idx); return g;
}

// Quick Look can't draw both sides of a surface: give petals and leaves a back face, and make every
// material one it understands (unlit scans become matte, with their photo also lighting them a little,
// since the light is already in the photos).
function prepareForQuickLook(root) {
  const mats = new Map();
  root.traverse(o => {
    if (!o.isMesh) return;
    const old = o.material;
    if (!mats.has(old)) {
      const m = new THREE.MeshStandardMaterial({ map: old.map || null, color: old.map ? 0xffffff : (old.color || new THREE.Color(0xffffff)),
        roughness: 1, metalness: 0, emissiveMap: old.map || null, emissive: new THREE.Color(old.map ? 0x606060 : 0x000000) });
      if (!old.map && old.color) m.emissive = old.color.clone().multiplyScalar(0.25);
      mats.set(old, m);
    }
    o.material = mats.get(old);
    if (o.userData.doubleSide) {
      const g = o.geometry, back = g.clone(), ix = back.index.array.slice();
      for (let i = 0; i < ix.length; i += 3) { const t = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = t; }
      back.setIndex(Array.from(ix));
      if (back.attributes.normal) { const nn = back.attributes.normal.array; for (let i = 0; i < nn.length; i++) nn[i] = -nn[i]; back.attributes.normal.needsUpdate = true; }
      const bm = new THREE.Mesh(back, o.material); o.add(bm);
    }
  });
}

export async function buildArrangement({ state, cat, vase, vaseScale, gatherY }, progress) {
  const scene = new THREE.Group();
  const root = new THREE.Group(); scene.add(root);
  root.quaternion.copy(qToGL(yaw(state.vaseTurn || 0)));

  progress?.("Loading the vase…");
  const vaseObj = await load(`models/vase_${vase.id}.glb`);
  vaseObj.scale.setScalar(vaseScale); root.add(vaseObj);

  const mouthY = vase.mouthHeight * vaseScale, mouthR = vase.mouthRadius * vaseScale;
  const bunch = new THREE.Group(); bunch.position.set(0, mouthY - gatherY, 0); root.add(bunch);
  let spread = 0; for (const it of state.items) spread = Math.max(spread, Math.hypot(it.pos[0], it.pos[2]));
  const entryScale = spread > mouthR * 0.8 ? mouthR * 0.8 / spread : 1;

  const items = fluff(state.items, cat);
  let done = 0;
  for (const it of items) {
    const def = cat.stems.find(s => s.id === it.id); if (!def) continue;
    progress?.(`Loading flowers… ${++done}/${items.length}`);
    const s = it.scale > 0 ? it.scale : 1;
    const entry = V(it.pos); entry.x *= entryScale; entry.z *= entryScale;
    const head = V(it.head);
    const dir = head.clone().sub(entry);
    const rot = fromTo(new THREE.Vector3(0, 1, 0), dir.lengthSq() > 1e-8 ? dir : new THREE.Vector3(0, 1, 0));
    const full = rot.clone().multiply(yaw(it.turn || 0));

    const stem = new THREE.Group();
    stem.position.copy(toGL(head)); stem.quaternion.copy(qToGL(full)); stem.scale.setScalar(s);
    bunch.add(stem);

    const model = await load(`models/${def.id}.glb`);
    model.traverse(o => { if (o.isMesh) o.userData.doubleSide = true; });
    const leaves = model.getObjectByName("Leaves"); if (leaves && it.noLeaves) leaves.visible = false;
    stem.add(model);

    // Stalk, in the stem's own (Unity) frame, as PlaceStem works it out.
    const inv = full.clone().invert();
    const entryLocal = entry.clone().sub(head).applyQuaternion(inv).divideScalar(s);
    const down = entryLocal.clone().normalize();
    const low = entryLocal.clone().add(down.clone().multiplyScalar(0.015 / s));
    const tip = V(def.stemTip), own = def.stemTip[1] < -0.02;
    const ownReaches = own && tip.dot(down) >= entryLocal.length();
    if (!ownReaches && low.distanceTo(tip) > 0.005 / s) {
      const dir0 = own ? V(def.stemDir) : down;
      const geo = stalkGeometry(tip, dir0, low, down, def.stemRadius);
      const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(def.stemColor), roughness: 0.8, metalness: 0 });
      const tube = new THREE.Mesh(geo, mat); tube.name = "stalk"; stem.add(tube);
    }
  }
  return scene;
}

export async function viewInAR(args, progress) {
  const scene = await buildArrangement(args, progress);
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIOS) { progress?.("AR on Android is coming next; for now this works on iPhone (AR Quick Look)."); return scene; }
  progress?.("Preparing AR…");
  prepareForQuickLook(scene);
  scene.updateMatrixWorld(true);
  const usdz = await new USDZExporter().parseAsync(scene, { quickLookCompatible: true, ar: { anchoring: { type: "plane" }, planeAnchoring: { alignment: "horizontal" } } });
  const url = URL.createObjectURL(new Blob([usdz], { type: "model/vnd.usdz+zip" }));
  const a = document.createElement("a"); a.rel = "ar"; a.href = url;
  a.appendChild(document.createElement("img"));   // Quick Look needs an <img> inside the link
  document.body.appendChild(a); a.click(); a.remove();
  progress?.("Opening on your table. Point the phone at a flat surface.");
  return scene;
}
