/* Zombie Sim — 3D island scene (three.js r180, vendored under /static/vendor/three/).
 *
 * Low-poly diorama in the style of the source video: flat-shaded island with a hill,
 * a river and a harbour bay, pine forest, four villages (thatched huts that give way
 * to red-roofed houses as they grow, farm plots, a campfire, and a palisade whose log
 * height follows the wall in metres), villagers who wander, gather round the fire to
 * sing, and man the wall during the invasion, and a horde that walks out of the sea,
 * piles up against the palisade and topples as it dies.
 *
 * Interface (unchanged from the 2D scene): ZScene.init(canvas) -> Promise,
 * ZScene.setState(S, invasionSnapshotOrNull). Also ZScene.labelPos(name) -> {x,y} px.
 * Labels (.slabel[data-v]) inside #sceneLabels are positioned every frame.
 */
import * as THREE from "three";
import { OrbitControls } from "three/addons/OrbitControls.js";
import { mergeGeometries } from "three/addons/BufferGeometryUtils.js";

// ---------------------------------------------------------------- layout
const VDEF = {
  Harbor: { x: -60, z: 50, r: 17, color: 0x4aa8ff },
  River:  { x: 6,   z: 10, r: 17, color: 0x3ddc97 },
  Hill:   { x: -36, z: -46, r: 16, color: 0xf0a63a },
  Forest: { x: 54,  z: -48, r: 18, color: 0xa78bfa },
};
const ORDER = ["Forest", "Hill", "River", "Harbor"];
const BAY = { x: -75, z: 100, r: 30 };
const HILLC = { x: -36, z: -46 };
const RIVER_CTRL = [[28, -104], [30, -62], [36, -25], [34, 5], [27, 31], [5, 50], [-25, 64], [-50, 81], [-68, 97], [-80, 112]];
const SEA_SPAWN = { x: 122, z: -30 };
const WALL_VIS = 1.4;          // drawn wall height per model metre (people are ~1.9 units tall)
const MAX_PEOPLE = 60, MAX_ZOMBIES = 1400, HUT_SLOTS = 24;
const STONE = new THREE.Color(0xa7a49a);

// ---------------------------------------------------------------- utils
let rs = 20261218;
const rnd = () => { rs |= 0; rs = (rs + 0x6D2B79F5) | 0; let t = Math.imul(rs ^ (rs >>> 15), 1 | rs); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const damp = (cur, tar, k, dt) => cur + (tar - cur) * (1 - Math.exp(-k * dt));
const angDamp = (cur, tar, k, dt) => { let d = tar - cur; d = Math.atan2(Math.sin(d), Math.cos(d)); return cur + d * (1 - Math.exp(-k * dt)); };

// river polyline (Catmull-Rom sampled)
const RIVER = (() => {
  const c = new THREE.CatmullRomCurve3(RIVER_CTRL.map(([x, z]) => new THREE.Vector3(x, 0, z)));
  return c.getSpacedPoints(90).map((p) => [p.x, p.z]);
})();
function riverDist(x, z) {
  let best = 1e9;
  for (let i = 0; i < RIVER.length - 1; i++) {
    const [ax, az] = RIVER[i], [bx, bz] = RIVER[i + 1];
    const dx = bx - ax, dz = bz - az;
    const t = clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz), 0, 1);
    const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
    if (d < best) best = d;
  }
  return best;
}

// ---------------------------------------------------------------- terrain
function islandT(x, z) {
  const ang = Math.atan2(z, x), d = Math.hypot(x, z);
  const R = 108 + 7 * Math.sin(3 * ang + 1.3) + 4 * Math.sin(5 * ang + 0.4) + 2.5 * Math.sin(9 * ang + 2);
  return d / R;
}
function rawH(x, z) {
  const t = islandT(x, z);
  const bd = Math.hypot(x - BAY.x, z - BAY.z) / BAY.r;
  let land = 1 - smoothstep(0.84, 1.03, t);
  land = Math.min(land, smoothstep(0.92, 1.3, bd));
  let h = -4 - 4 * smoothstep(1.08, 1.6, t) + land * 6.3;
  h += land * (0.55 * Math.sin(x * 0.071 + 0.4) * Math.cos(z * 0.063 - 0.8) + 0.35 * Math.sin(x * 0.17 + z * 0.11));
  h += land * 9.5 * Math.exp(-((x - HILLC.x) ** 2 + (z - HILLC.z) ** 2) / (2 * 24 * 24));
  return h;
}
for (const n of ORDER) VDEF[n].base = Math.max(1.5, rawH(VDEF[n].x, VDEF[n].z));

function preCarveH(x, z) {
  let h = rawH(x, z);
  for (const n of ORDER) {
    const v = VDEF[n];
    const d = Math.hypot(x - v.x, z - v.z);
    const w = 1 - smoothstep(v.r + 3, v.r + 11, d);
    if (w > 0) h += (v.base - h) * w;
  }
  return h;
}
function heightAtExact(x, z) {
  let h = preCarveH(x, z);
  const rd = riverDist(x, z);
  if (rd < 7 && h > -1) h -= 2.4 * Math.pow(1 - rd / 7, 1.5);
  return h;
}
// cached grid for runtime lookups
const GRID = { min: -180, size: 360, res: 1.5, n: 0, data: null };
function buildGrid() {
  const n = Math.round(GRID.size / GRID.res) + 1;
  GRID.n = n;
  GRID.data = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++)
    GRID.data[j * n + i] = heightAtExact(GRID.min + i * GRID.res, GRID.min + j * GRID.res);
}
function heightAt(x, z) {
  const fx = (x - GRID.min) / GRID.res, fz = (z - GRID.min) / GRID.res;
  if (fx < 0 || fz < 0 || fx >= GRID.n - 1 || fz >= GRID.n - 1) return -8;
  const i = fx | 0, j = fz | 0, u = fx - i, w = fz - j, n = GRID.n, d = GRID.data;
  const a = d[j * n + i], b = d[j * n + i + 1], c = d[(j + 1) * n + i], e = d[(j + 1) * n + i + 1];
  return (a * (1 - u) + b * u) * (1 - w) + (c * (1 - u) + e * u) * w;
}

// ---------------------------------------------------------------- geometry helpers
function part(geo, color, { t = [0, 0, 0], r = [0, 0, 0], s = null } = {}) {
  let g = geo.index ? geo.toNonIndexed() : geo;
  if (s) g.scale(s[0], s[1], s[2]);
  if (r[0]) g.rotateX(r[0]); if (r[1]) g.rotateY(r[1]); if (r[2]) g.rotateZ(r[2]);
  g.translate(t[0], t[1], t[2]);
  const c = new THREE.Color(color), n = g.attributes.position.count, arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  for (const k of Object.keys(g.attributes)) if (!["position", "normal", "uv", "color"].includes(k)) g.deleteAttribute(k);
  return g;
}
const merge = (parts) => { const g = mergeGeometries(parts); g.computeBoundingSphere(); return g; };
const vcMat = (opts = {}) => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0, ...opts });

function prism(w, h, len) {           // gable roof: triangle (w x h) extruded along x
  const sh = new THREE.Shape();
  sh.moveTo(-w / 2, 0); sh.lineTo(w / 2, 0); sh.lineTo(0, h); sh.lineTo(-w / 2, 0);
  const g = new THREE.ExtrudeGeometry(sh, { depth: len, bevelEnabled: false });
  g.translate(0, 0, -len / 2);
  g.rotateY(Math.PI / 2);
  return g;
}

function canvasTex(w, h, draw) {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

// ---------------------------------------------------------------- module state
let renderer, scene, camera, controls, clock, wrap, canvasEl, labelsEl;
let sun, hemi, sea, seaBase, boats = [];
let terrainMesh, floodMesh, treePine, treeRound;
let inited = false, visible = true;
const villages = {};
const T = { phase: "prepare", zombies: 0, current: null, zombiesActive: false };
const Z = { body: null, agents: [], shown: 0, lastCenter: null };
const cam = { auto: true, lastUser: -1e9, theta: 0, phi: 0.86, dist: 240, target: new THREE.Vector3(0, 0, 8) };
const labelPx = {};
const _v = new THREE.Vector3(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _s = new THREE.Vector3(), _m = new THREE.Matrix4();

function setInst(mesh, i, x, y, z, ry, sx, sy = sx, sz = sx, rx = 0, rz = 0) {
  _e.set(rx, ry, rz, "YXZ"); _q.setFromEuler(_e);
  _v.set(x, y, z); _s.set(sx, sy, sz);
  _m.compose(_v, _q, _s);
  mesh.setMatrixAt(i, _m);
}

// ---------------------------------------------------------------- world build
function buildTerrain() {
  buildGrid();
  const SEG = 180, SIZE = 340;
  const base = new THREE.PlaneGeometry(SIZE, SIZE, SEG, SEG);
  base.rotateX(-Math.PI / 2);
  const bp = base.attributes.position;
  for (let i = 0; i < bp.count; i++) {
    const x = bp.getX(i) + (rnd() - 0.5) * 0.6, z = bp.getZ(i) + (rnd() - 0.5) * 0.6;
    bp.setXYZ(i, x, heightAtExact(x, z), z);
  }
  const g = base.toNonIndexed();
  const p = g.attributes.position, cols = new Float32Array(p.count * 3);
  const C = (h) => new THREE.Color(h);
  const SAND = C(0xe8d6a0), WETSAND = C(0xcbb47c), DEEP = C(0x9c8a62), GRASS1 = C(0x7fae4b), GRASS2 = C(0x9cc25f),
    DRY = C(0xb8b276), DIRT = C(0xcfb27c), BED = C(0x8a7d5b), ROCK = C(0x9e9476);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), col = new THREE.Color();
  for (let i = 0; i < p.count; i += 3) {
    a.fromBufferAttribute(p, i); b.fromBufferAttribute(p, i + 1); c.fromBufferAttribute(p, i + 2);
    const cx = (a.x + b.x + c.x) / 3, cz = (a.z + b.z + c.z) / 3, h = (a.y + b.y + c.y) / 3;
    const ny = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize().y;
    if (h < -2.5) col.copy(DEEP);
    else if (h < -0.2) col.copy(WETSAND);
    else if (h < 1.05) col.copy(SAND);
    else {
      const n = 0.5 + 0.5 * Math.sin(cx * 0.09 + Math.cos(cz * 0.07) * 2) * Math.cos(cz * 0.05 - cx * 0.02);
      col.copy(GRASS1).lerp(GRASS2, n);
      if (h > 6.5) col.lerp(DRY, smoothstep(6.5, 10, h) * 0.75);
      if (Math.abs(ny) < 0.86) col.lerp(ROCK, 0.55);
      for (const nm of ORDER) {
        const v = VDEF[nm];
        const d = Math.hypot(cx - v.x, cz - v.z);
        if (d < v.r + 1.5) col.lerp(DIRT, 0.85);
        else if (d < v.r + 5) col.lerp(DIRT, 0.35 * (1 - (d - v.r - 1.5) / 3.5));
      }
    }
    if (h > -1 && riverDist(cx, cz) < 4.2) col.lerp(BED, 0.8);
    const j = 0.95 + rnd() * 0.1;
    for (let k = 0; k < 3; k++) { cols[(i + k) * 3] = col.r * j; cols[(i + k) * 3 + 1] = col.g * j; cols[(i + k) * 3 + 2] = col.b * j; }
  }
  g.setAttribute("color", new THREE.BufferAttribute(cols, 3));
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, vcMat({ roughness: 0.95 }));
  terrainMesh = mesh;
  mesh.receiveShadow = true;
  scene.add(mesh);

  // deep sea floor beyond the terrain tile
  const deep = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x1d5b82 }));
  deep.position.y = -8.2;
  scene.add(deep);

  // sea surface
  const sg = new THREE.PlaneGeometry(2600, 2600, 130, 130).rotateX(-Math.PI / 2);
  seaBase = Float32Array.from(sg.attributes.position.array);
  sea = new THREE.Mesh(sg, new THREE.MeshStandardMaterial({
    color: 0x2f8dbf, roughness: 0.32, metalness: 0.05, transparent: true, opacity: 0.78, flatShading: true,
  }));
  sea.receiveShadow = true;
  scene.add(sea);

  // river ribbon, plus a wide flood ribbon shown when the river bursts its banks
  const river = new THREE.Mesh(riverRibbon(0, -0.55),
    new THREE.MeshStandardMaterial({ color: 0x4aa6d8, roughness: 0.25, metalness: 0.05, transparent: true, opacity: 0.9, side: THREE.DoubleSide }));
  river.receiveShadow = true;
  scene.add(river);
  floodMesh = new THREE.Mesh(riverRibbon(9, 0.35),
    new THREE.MeshStandardMaterial({ color: 0x6a8f9e, roughness: 0.3, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
  floodMesh.visible = false;
  scene.add(floodMesh);
}

function riverRibbon(extra, yOff) {
  const pts = RIVER, vtx = [], idx = [];
  for (let i = 0; i < pts.length; i++) {
    const [x, z] = pts[i], [nx, nz] = pts[Math.min(i + 1, pts.length - 1)], [px, pz] = pts[Math.max(i - 1, 0)];
    let dx = nx - px, dz = nz - pz; const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
    const w = 2.9 + Math.min(1.6, i * 0.03) + extra * Math.min(1, i / 8);
    const y = Math.max(0.12, preCarveH(x, z) + yOff);
    vtx.push(x - dz * w, y, z + dx * w, x + dz * w, y, z - dx * w);
    if (i < pts.length - 1) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute("position", new THREE.Float32BufferAttribute(vtx, 3));
  rg.setIndex(idx);
  rg.computeVertexNormals();
  return rg;
}

const plotsAll = [];   // {x,z,rad}
function treeOk(x, z, minR) {
  const h = heightAt(x, z);
  if (h < 1.4) return false;
  if (riverDist(x, z) < 6.5) return false;
  for (const n of ORDER) { const v = VDEF[n]; if (Math.hypot(x - v.x, z - v.z) < v.r + (n === "Forest" ? 3.5 : 8)) return false; }   // Forest village sits in a tight clearing
  for (const p of plotsAll) if (Math.hypot(x - p.x, z - p.z) < p.rad) return false;
  return minR;
}
function buildTrees() {
  const pine = merge([
    part(new THREE.CylinderGeometry(0.28, 0.4, 1.6, 5), 0x6e4a2e, { t: [0, 0.8, 0] }),
    part(new THREE.ConeGeometry(2.0, 3.6, 7), 0x3f7a3a, { t: [0, 3.0, 0] }),
    part(new THREE.ConeGeometry(1.5, 2.8, 7), 0x4c8c42, { t: [0, 4.6, 0] }),
    part(new THREE.ConeGeometry(0.9, 1.9, 7), 0x5a9b4a, { t: [0, 5.9, 0] }),
  ]);
  const round = merge([
    part(new THREE.CylinderGeometry(0.3, 0.42, 2.2, 5), 0x7a5434, { t: [0, 1.1, 0] }),
    part(new THREE.IcosahedronGeometry(2.0, 0), 0x6aa64a, { t: [0, 3.4, 0] }),
    part(new THREE.IcosahedronGeometry(1.3, 0), 0x7db556, { t: [0.8, 4.3, 0.4] }),
  ]);
  const spots = [];
  const tooClose = (x, z, d) => spots.some((s) => Math.abs(s.x - x) < d && Math.abs(s.z - z) < d && Math.hypot(s.x - x, s.z - z) < d);
  // dense forest around Forest village, east of the river
  let guard = 0;
  while (spots.length < 620 && guard++ < 20000) {
    // densest right around the palisade, thinning out to ~55 units
    const a = rnd() * Math.PI * 2, d = VDEF.Forest.r + 3.5 + Math.pow(rnd(), 1.6) * 40;
    const x = VDEF.Forest.x + Math.cos(a) * d * 1.05, z = VDEF.Forest.z + Math.sin(a) * d * 0.95;
    if (!treeOk(x, z, 1) || tooClose(x, z, 2.7)) continue;
    spots.push({ x, z, kind: rnd() < 0.88 ? 0 : 1 });
  }
  // small woods north-west and scattered trees
  guard = 0;
  const target = spots.length + 150;
  while (spots.length < target && guard++ < 12000) {
    let x, z;
    if (rnd() < 0.45) { const a = rnd() * 6.283, d = rnd() * 22; x = -78 + Math.cos(a) * d; z = -10 + Math.sin(a) * d; }
    else { x = (rnd() - 0.5) * 210; z = (rnd() - 0.5) * 210; }
    if (!treeOk(x, z, 1) || tooClose(x, z, 4.2)) continue;
    spots.push({ x, z, kind: rnd() < 0.5 ? 0 : 1 });
  }
  const mk = (geo, list) => {
    const m = new THREE.InstancedMesh(geo, vcMat(), list.length);
    const c = new THREE.Color();
    list.forEach((s, i) => {
      const sc = 0.75 + rnd() * 0.55;
      setInst(m, i, s.x, heightAt(s.x, s.z) - 0.15, s.z, rnd() * 6.28, sc, sc * (0.9 + rnd() * 0.25), sc);
      c.setRGB(0.85 + rnd() * 0.25, 0.88 + rnd() * 0.22, 0.8 + rnd() * 0.2);
      m.setColorAt(i, c);
    });
    m.castShadow = true; m.receiveShadow = true;
    m.frustumCulled = false;
    scene.add(m);
    return m;
  };
  treePine = mk(pine, spots.filter((s) => s.kind === 0));
  treeRound = mk(round, spots.filter((s) => s.kind === 1));

  // rocks on the hill and the coast
  const rockG = merge([part(new THREE.DodecahedronGeometry(1, 0), 0x9a958a)]);
  const rocks = [];
  for (let i = 0; i < 60 && rocks.length < 34; i++) {
    const a = rnd() * 6.283, d = 22 + rnd() * 16;
    const x = HILLC.x + Math.cos(a) * d, z = HILLC.z + Math.sin(a) * d;
    if (heightAt(x, z) > 2 && riverDist(x, z) > 6) rocks.push([x, z, 0.6 + rnd() * 1.3]);
  }
  const rm = new THREE.InstancedMesh(rockG, vcMat(), rocks.length);
  rocks.forEach(([x, z, s], i) => setInst(rm, i, x, heightAt(x, z) + 0.1, z, rnd() * 6, s, s * 0.7, s * (0.8 + rnd() * 0.4)));
  rm.castShadow = true; rm.receiveShadow = true;
  scene.add(rm);
}

function buildBoats() {
  const g = merge([
    part(new THREE.BoxGeometry(3.4, 0.7, 1.3), 0x8b5a34, { t: [0, 0.35, 0] }),
    part(new THREE.BoxGeometry(0.15, 3, 0.15), 0x6b4a30, { t: [0, 2.0, 0] }),
    part(new THREE.ConeGeometry(1.0, 2.2, 3), 0xf3ead6, { t: [0.55, 2.2, 0], s: [0.25, 1, 1] }),
  ]);
  const mat = vcMat();
  [[-74, 98], [-84, 104], [-66, 108], [-90, 92]].forEach(([x, z], i) => {
    const b = new THREE.Mesh(g, mat);
    b.position.set(x, 0, z);
    b.rotation.y = rnd() * 6.28;
    b.castShadow = true;
    b.userData.ph = i * 1.7;
    scene.add(b); boats.push(b);
  });
  // jetty near Harbor
  const jetty = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.35, 16), new THREE.MeshStandardMaterial({ color: 0x8a6a48, roughness: 0.9 }));
  jetty.position.set(-66, 1.0, 80); jetty.rotation.y = 0.35;
  jetty.castShadow = true; jetty.receiveShadow = true;
  scene.add(jetty);
}

// ---------------------------------------------------------------- villages
let GEO = {};
let TEX = {};
function buildSharedGeo() {
  GEO.hut = merge([
    part(new THREE.CylinderGeometry(1.65, 1.8, 1.7, 9), 0xcaa772, { t: [0, 0.85, 0] }),
    part(new THREE.ConeGeometry(2.45, 2.2, 9), 0xd9b25c, { t: [0, 2.75, 0] }),
    part(new THREE.ConeGeometry(0.5, 0.5, 9), 0xa78543, { t: [0, 3.95, 0] }),
    part(new THREE.BoxGeometry(0.75, 1.15, 0.3), 0x4a3524, { t: [0, 0.58, 1.68] }),
  ]);
  GEO.house = merge([
    part(new THREE.BoxGeometry(3.9, 2.3, 2.9), 0xf1e8d6, { t: [0, 1.15, 0] }),
    part(prism(3.5, 1.45, 4.3), 0xc5532f, { t: [0, 2.3, 0] }),
    part(new THREE.BoxGeometry(0.75, 1.3, 0.2), 0x6b4a30, { t: [0.6, 0.65, 1.46] }),
    part(new THREE.BoxGeometry(0.6, 0.6, 0.2), 0x5c7f9e, { t: [-1.0, 1.35, 1.46] }),
  ]);
  GEO.post = merge([part(new THREE.CylinderGeometry(0.3, 0.34, 1, 6), 0xffffff, { t: [0, 0.5, 0] })]);
  GEO.tip = merge([part(new THREE.ConeGeometry(0.31, 0.55, 6), 0xffffff, { t: [0, 0.27, 0] })]);
  GEO.body = merge([
    part(new THREE.CylinderGeometry(0.25, 0.33, 0.95, 7), 0xffffff, { t: [0, 0.78, 0] }),
    part(new THREE.CylinderGeometry(0.13, 0.13, 0.42, 5), 0x3d3a36, { t: [-0.13, 0.21, 0] }),
    part(new THREE.CylinderGeometry(0.13, 0.13, 0.42, 5), 0x3d3a36, { t: [0.13, 0.21, 0] }),
  ]);
  GEO.head = merge([part(new THREE.IcosahedronGeometry(0.26, 1), 0xffffff, { t: [0, 1.5, 0] })]);
  GEO.zombie = merge([
    part(new THREE.CylinderGeometry(0.24, 0.31, 0.9, 6), 0x6f7f66, { t: [0, 0.78, 0] }),
    part(new THREE.CylinderGeometry(0.12, 0.12, 0.42, 5), 0x3f4740, { t: [-0.13, 0.21, 0] }),
    part(new THREE.CylinderGeometry(0.12, 0.12, 0.42, 5), 0x3f4740, { t: [0.13, 0.21, 0] }),
    part(new THREE.IcosahedronGeometry(0.25, 0), 0xb3cc9f, { t: [0, 1.45, 0.05] }),
    part(new THREE.BoxGeometry(0.12, 0.12, 0.7), 0xa6bf93, { t: [-0.3, 1.05, 0.34] }),
    part(new THREE.BoxGeometry(0.12, 0.12, 0.7), 0xa6bf93, { t: [0.3, 1.05, 0.34] }),
  ]);
  GEO.logs = merge([
    part(new THREE.CylinderGeometry(0.16, 0.16, 1.6, 5), 0x5b3d26, { t: [0, 0.16, 0], r: [0, 0, Math.PI / 2] }),
    part(new THREE.CylinderGeometry(0.16, 0.16, 1.6, 5), 0x5b3d26, { t: [0, 0.16, 0], r: [0, Math.PI / 2, Math.PI / 2] }),
    ...Array.from({ length: 7 }, (_, i) => part(new THREE.DodecahedronGeometry(0.22, 0), 0x8d877c,
      { t: [Math.cos(i / 7 * 6.283) * 0.95, 0.12, Math.sin(i / 7 * 6.283) * 0.95] })),
  ]);
  GEO.shaft = merge([
    part(new THREE.CylinderGeometry(1.15, 1.15, 0.12, 10), 0x1d1712, { t: [0, 0.07, 0] }),        // the hole
    part(new THREE.BoxGeometry(2.8, 0.25, 0.25), 0x6b4a30, { t: [0, 0.15, 1.2] }),
    part(new THREE.BoxGeometry(2.8, 0.25, 0.25), 0x6b4a30, { t: [0, 0.15, -1.2] }),
    part(new THREE.BoxGeometry(0.22, 3.6, 0.22), 0x7a5434, { t: [-1.1, 1.75, 0], r: [0, 0, -0.18] }),
    part(new THREE.BoxGeometry(0.22, 3.6, 0.22), 0x7a5434, { t: [1.1, 1.75, 0], r: [0, 0, 0.18] }),
    part(new THREE.BoxGeometry(2.0, 0.22, 0.22), 0x7a5434, { t: [0, 3.45, 0] }),
    part(new THREE.TorusGeometry(0.55, 0.08, 4, 10), 0x5b3d26, { t: [0, 3.45, 0.15] }),
    part(new THREE.BoxGeometry(0.05, 3.2, 0.05), 0x2a2a2a, { t: [0, 1.8, 0.15] }),             // rope
  ]);
  GEO.heap = merge([part(new THREE.ConeGeometry(1.6, 1.4, 7), 0x8d877c, { t: [0, 0.7, 0] })]);
  GEO.flame = new THREE.ConeGeometry(0.5, 1.35, 6).translate(0, 0.85, 0);
  GEO.flame2 = new THREE.ConeGeometry(0.28, 0.8, 6).translate(0, 0.7, 0);

  TEX.wheat = canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = "#d8b45a"; g.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += 8) { g.fillStyle = "#b98f3c"; g.fillRect(0, y, w, 3); }
  });
  TEX.veg = canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = "#9a7a4e"; g.fillRect(0, 0, w, h);
    for (let y = 2; y < h; y += 8) { g.fillStyle = "#7fae4b"; g.fillRect(0, y, w, 4); }
  });
  TEX.note = canvasTex(64, 64, (g) => {
    g.fillStyle = "#ffd25c"; g.strokeStyle = "#6b4a10"; g.lineWidth = 3;
    g.font = "bold 54px serif"; g.textAlign = "center"; g.textBaseline = "middle";
    g.strokeText("♪", 32, 34); g.fillText("♪", 32, 34);
  });
  TEX.glow = canvasTex(64, 64, (g) => {
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, "rgba(255,200,110,1)"); gr.addColorStop(0.35, "rgba(255,150,60,.45)"); gr.addColorStop(1, "rgba(255,120,40,0)");
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  });
  TEX.smoke = canvasTex(64, 64, (g) => {
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, "rgba(70,66,64,.85)"); gr.addColorStop(1, "rgba(70,66,64,0)");
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  });
  const SKINS = [0xf1c9a5, 0xe0ac7e, 0xc68a5e, 0x8d5a3b, 0xf5d7bd];
  GEO.skins = SKINS.map((s) => new THREE.Color(s));
}

function buildVillage(name) {
  const d = VDEF[name];
  const grp = new THREE.Group();
  grp.position.set(d.x, d.base, d.z);
  scene.add(grp);
  const v = {
    name, d, grp, r: d.r, color: new THREE.Color(d.color),
    gateA: Math.atan2(-d.z, -d.x), wallDisp: 0, popDisp: 100, lastWall: -1, lastHuts: -1, lastHouses: -1, damage: 0, lastDamage: -1,
    scorchA: 0, singA: 0, fallenA: 0, noteTimer: 0, smokeTimer: 0, pulse: 0,
  };

  // ground
  const dirt = new THREE.Mesh(new THREE.CircleGeometry(d.r + 2.2, 40).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0xcdb07a, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
  dirt.position.y = 0.04; dirt.receiveShadow = true; grp.add(dirt);
  v.scorch = new THREE.Mesh(new THREE.CircleGeometry(d.r + 2.6, 40).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x22160f, transparent: true, opacity: 0, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  v.scorch.position.y = 0.06; grp.add(v.scorch);

  // farm plots outside the wall
  v.plots = [];
  const off = rnd() * 6.28;
  for (let k = 0; k < 14 && v.plots.length < 8; k++) {
    const a = off + k * (Math.PI * 2 / 14), rr = d.r + 8 + (k % 2) * 3.5;
    const x = d.x + Math.cos(a) * rr, z = d.z + Math.sin(a) * rr;
    const h = heightAt(x, z);
    if (h < 1.3 || Math.abs(h - d.base) > (name === "Hill" ? 6 : 2.2) || riverDist(x, z) < 8.5) continue;
    if (ORDER.some((o) => o !== name && Math.hypot(x - VDEF[o].x, z - VDEF[o].z) < VDEF[o].r + 10)) continue;
    const m = new THREE.Mesh(new THREE.BoxGeometry(7.5, 0.3, 4.6),
      new THREE.MeshStandardMaterial({ map: (v.plots.length % 3 === 2) ? TEX.veg : TEX.wheat, roughness: 1 }));
    m.position.set(x, h + 0.08, z);
    m.rotation.y = -a + Math.PI / 2;
    m.receiveShadow = true;
    m.visible = false;
    scene.add(m);
    v.plots.push(m);
    plotsAll.push({ x, z, rad: 6.5 });
  }

  // hut / house slots: outer ring + inner ring
  v.slots = [];
  const outerN = 14, innerN = HUT_SLOTS - outerN;
  for (let i = 0; i < outerN; i++) { const a = (i / outerN) * 6.283 + 0.2; v.slots.push({ x: Math.cos(a) * (d.r - 3.6), z: Math.sin(a) * (d.r - 3.6), a, outer: true }); }
  for (let i = 0; i < innerN; i++) { const a = (i / innerN) * 6.283 + 0.55; v.slots.push({ x: Math.cos(a) * (d.r - 8.6), z: Math.sin(a) * (d.r - 8.6), a, outer: false }); }
  // mine shaft: inside the palisade, opposite the gate, between the hut rings
  v.shaftX = Math.cos(v.gateA + Math.PI) * (d.r - 6.1);
  v.shaftZ = Math.sin(v.gateA + Math.PI) * (d.r - 6.1);
  v.slots = v.slots.filter((sl) => Math.hypot(sl.x - v.shaftX, sl.z - v.shaftZ) > 4.2);
  v.shaft = new THREE.Group();
  v.shaft.position.set(v.shaftX, 0, v.shaftZ);
  v.shaft.rotation.y = -(v.gateA + Math.PI);
  const headframe = new THREE.Mesh(GEO.shaft, vcMat());
  headframe.castShadow = true;
  v.shaft.add(headframe);
  v.heap = new THREE.Mesh(GEO.heap, vcMat());
  v.heap.position.set(2.2, 0, 1.4);
  v.heap.castShadow = true;
  v.shaft.add(v.heap);
  v.shaft.visible = false;
  grp.add(v.shaft);
  // interleave so that growth fills both rings
  v.slots.sort((p, q) => ((p.a * 7.3) % 1) - ((q.a * 7.3) % 1));
  v.hutMat = vcMat(); v.houseMat = vcMat();
  v.huts = new THREE.InstancedMesh(GEO.hut, v.hutMat, HUT_SLOTS);
  v.houses = new THREE.InstancedMesh(GEO.house, v.houseMat, HUT_SLOTS);
  for (const m of [v.huts, v.houses]) { m.count = 0; m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; grp.add(m); }

  // palisade
  v.postN = Math.round((2 * Math.PI * d.r) / 0.66);
  v.posts = new THREE.InstancedMesh(GEO.post, new THREE.MeshStandardMaterial({ color: 0x9a6a3e, flatShading: true, roughness: 0.9 }), v.postN);
  v.tips = new THREE.InstancedMesh(GEO.tip, new THREE.MeshStandardMaterial({ color: 0x8a5e36, flatShading: true, roughness: 0.9 }), v.postN);
  v.postData = [];
  const c = new THREE.Color();
  for (let i = 0; i < v.postN; i++) {
    v.postData.push({ a: (i / v.postN) * 6.283, j: 0.9 + rnd() * 0.18, tx: (rnd() - 0.5) * 1.3, tz: (rnd() - 0.5) * 1.3, drop: rnd() });
    c.setRGB(0.82 + rnd() * 0.3, 0.82 + rnd() * 0.3, 0.82 + rnd() * 0.3);
    v.posts.setColorAt(i, c); v.tips.setColorAt(i, c);
  }
  for (const m of [v.posts, v.tips]) { m.count = 0; m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; grp.add(m); }

  // campfire
  const logs = new THREE.Mesh(GEO.logs, vcMat()); logs.castShadow = true; grp.add(logs);
  v.flame = new THREE.Mesh(GEO.flame, new THREE.MeshBasicMaterial({ color: 0xff8a2a }));
  v.flame2 = new THREE.Mesh(GEO.flame2, new THREE.MeshBasicMaterial({ color: 0xffd36a }));
  grp.add(v.flame, v.flame2);
  v.glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  v.glow.position.y = 1.0; v.glow.scale.set(6, 6, 1); grp.add(v.glow);

  // song pulse ring
  v.ring = new THREE.Mesh(new THREE.RingGeometry(0.92, 1, 64).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xffd25c, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
  v.ring.position.y = 0.2; grp.add(v.ring);

  // notes + smoke sprite pools
  v.notes = []; v.smoke = [];
  for (let i = 0; i < 10; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.note, transparent: true, depthWrite: false }));
    s.visible = false; grp.add(s); v.notes.push(s);
  }
  for (let i = 0; i < 14; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.smoke, transparent: true, depthWrite: false }));
    s.visible = false; grp.add(s); v.smoke.push(s);
  }

  // villagers
  v.body = new THREE.InstancedMesh(GEO.body, new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.8, vertexColors: true }), MAX_PEOPLE);
  v.head = new THREE.InstancedMesh(GEO.head, new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.8, vertexColors: true }), MAX_PEOPLE);
  v.agents = [];
  for (let i = 0; i < MAX_PEOPLE; i++) {
    const a = rnd() * 6.283, rr = Math.sqrt(rnd()) * (d.r - 2.5);
    v.agents.push({ x: Math.cos(a) * rr, z: Math.sin(a) * rr, tx: 0, tz: 0, wait: rnd() * 2, sp: 2.2 + rnd() * 1.4, ph: rnd() * 6.28, rot: rnd() * 6.28, s: 0, moving: false });
    const shade = 0.75 + rnd() * 0.35;
    v.body.setColorAt(i, c.copy(v.color).multiplyScalar(shade));
    v.head.setColorAt(i, GEO.skins[(rnd() * GEO.skins.length) | 0]);
    pickWander(v, v.agents[i]);
  }
  for (const m of [v.body, v.head]) { m.count = 0; m.castShadow = true; m.frustumCulled = false; grp.add(m); }
  return v;
}

function pickWander(v, ag) {
  const a = rnd() * 6.283, rr = 3 + Math.sqrt(rnd()) * (v.r - 5);
  ag.tx = Math.cos(a) * rr; ag.tz = Math.sin(a) * rr;
}

function layoutHuts(v, nHuts, nHouses) {
  let h = 0, H = 0;
  for (let i = 0; i < nHuts + nHouses && i < v.slots.length; i++) {
    const s = v.slots[i];
    const face = Math.atan2(-Math.cos(s.a), -Math.sin(s.a));   // door (+z) toward the fire
    const isHouse = s.outer && H < nHouses;
    if (isHouse) { setInst(v.houses, H++, s.x, 0, s.z, face, 1); }
    else { setInst(v.huts, h++, s.x, 0, s.z, face, 0.95 + ((i * 37) % 10) / 60); }
  }
  v.huts.count = h; v.houses.count = H;
  v.huts.instanceMatrix.needsUpdate = true; v.houses.instanceMatrix.needsUpdate = true;
}

function layoutWall(v) {
  const wm = v.wallDisp, dmg = v.damage;
  if (wm < 0.06) { v.posts.count = 0; v.tips.count = 0; return; }
  const h = Math.min(7.5, wm * WALL_VIS);
  const R = v.r;
  let k = 0;
  for (let i = 0; i < v.postN; i++) {
    const p = v.postData[i];
    if (dmg > 0 && p.drop < dmg * 0.45) continue;           // knocked down
    if (Math.abs(Math.atan2(Math.sin(p.a - v.gateA), Math.cos(p.a - v.gateA))) < 1.6 / v.r) continue;   // gate
    const x = Math.cos(p.a) * R, z = Math.sin(p.a) * R, hh = h * p.j;
    const tx = p.tx * dmg, tz = p.tz * dmg;
    setInst(v.posts, k, x, -0.05, z, 0, 1, hh, 1, tz, tx);
    // tip follows the tilted top
    _e.set(tz, 0, tx, "YXZ"); _q.setFromEuler(_e);
    _v.set(0, hh, 0).applyQuaternion(_q);          // top of the tilted post
    setInst(v.tips, k, x + _v.x, -0.05 + _v.y, z + _v.z, 0, 1, 1, 1, tz, tx);
    k++;
  }
  v.posts.count = k; v.tips.count = k;
  v.posts.instanceMatrix.needsUpdate = true; v.tips.instanceMatrix.needsUpdate = true;
}

// ---------------------------------------------------------------- zombies
function buildZombies() {
  Z.body = new THREE.InstancedMesh(GEO.zombie, vcMat({ roughness: 0.95 }), MAX_ZOMBIES);
  Z.body.count = 0; Z.body.castShadow = true; Z.body.frustumCulled = false;
  const c = new THREE.Color();
  for (let i = 0; i < MAX_ZOMBIES; i++) {
    const ringIdx = Math.floor(i / 95);
    Z.agents.push({
      x: SEA_SPAWN.x, z: SEA_SPAWN.z, rot: Math.PI * 1.5, alive: false, fall: 0,
      slotA: ((i % 95) / 95) * 6.283 + ringIdx * 0.41 + (rnd() - 0.5) * 0.05,
      slotR: 1.1 + ringIdx * 0.95 + rnd() * 0.6,
      sp: 3.2 + rnd() * 2.2, ph: rnd() * 6.28,
    });
    const g = 0.78 + rnd() * 0.32;
    Z.body.setColorAt(i, c.setRGB(g, g * (0.97 + rnd() * 0.08), g));
  }
  scene.add(Z.body);
}

function spawnZombie(ag, nearVillage) {
  ag.alive = true; ag.fall = 0;
  if (nearVillage) {
    const a = rnd() * 6.283, rr = nearVillage.r + 1 + rnd() * 3;
    ag.x = nearVillage.d.x + Math.cos(a) * rr; ag.z = nearVillage.d.z + Math.sin(a) * rr;
    ag.rise = 0;
  } else {
    const L = VDEF[T.landing] || null;
    if (L) {   // offshore, beyond the landing village, spread along the coast
      const a = Math.atan2(L.z, L.x) + (rnd() - 0.5) * 0.7, rr = 118 + rnd() * 25;
      ag.x = Math.cos(a) * rr; ag.z = Math.sin(a) * rr;
    } else { ag.x = SEA_SPAWN.x + rnd() * 30; ag.z = SEA_SPAWN.z + (rnd() - 0.5) * 90; }
    ag.rise = 1;
  }
}

// A standing village is never entered, as in the model: the horde can only press against
// the palisade until the village falls. Push a zombie back to the wall and let it walk
// round the outside toward its slot. Returns the new facing if it had to slide.
function keepOutside(ag, tx, tz, step) {
  let face = null;
  for (const n of ORDER) {
    if (T[n].status === "fallen") continue;
    const v = villages[n], cx = v.d.x, cz = v.d.z, minR = v.r + 0.9;
    const ox = ag.x - cx, oz = ag.z - cz, d = Math.hypot(ox, oz);
    if (d >= minR) continue;
    const ux = d > 1e-3 ? ox / d : 1, uz = d > 1e-3 ? oz / d : 0;
    // slide along the wall the short way round toward the target's bearing
    const aNow = Math.atan2(uz, ux), aTar = Math.atan2(tz - cz, tx - cx);
    const dir = Math.sin(aTar - aNow) >= 0 ? 1 : -1;
    const a = aNow + dir * Math.min(Math.abs(Math.atan2(Math.sin(aTar - aNow), Math.cos(aTar - aNow))), step / minR);
    ag.x = cx + Math.cos(a) * minR; ag.z = cz + Math.sin(a) * minR;
    face = Math.atan2(-Math.sin(a) * dir, Math.cos(a) * dir);   // tangent direction
  }
  return face;
}

function updateZombies(dt, t) {
  const targetN = T.zombiesActive ? clamp(Math.round((T.zombies || 0) / 7), 0, MAX_ZOMBIES) : 0;
  const cv = T.current && villages[T.current] ? villages[T.current] : null;
  if (cv) Z.lastCenter = cv;
  const center = cv || Z.lastCenter;
  const roam = !cv;
  const anyAlive = Z.agents.some((a, i) => i < Z.shown && a.alive);

  for (let i = 0; i < targetN; i++) {
    const ag = Z.agents[i];
    if (!ag.alive) spawnZombie(ag, anyAlive ? (cv || center) : null);
  }
  for (let i = targetN; i < Z.shown; i++) Z.agents[i].alive = false;   // these topple

  let maxShown = targetN;
  for (let i = 0; i < Math.max(Z.shown, targetN); i++) {
    const ag = Z.agents[i];
    if (!ag.alive) {
      if (ag.fall >= 1.6) { setInst(Z.body, i, 0, -50, 0, 0, 0.001); continue; }
      ag.fall += dt * 1.4;
      maxShown = Math.max(maxShown, i + 1);
      const fa = Math.min(1, ag.fall) * Math.PI / 2, sink = Math.max(0, ag.fall - 1) * 1.2;
      setInst(Z.body, i, ag.x, heightAt(ag.x, ag.z) + 0.1 - sink, ag.z, ag.rot, 1.3, 1.3, 1.3, fa, 0);
      continue;
    }
    let tx, tz;
    if (center) {
      const rr = center.r + ag.slotR + (roam ? 6 : 0) + Math.sin(t * 1.3 + ag.ph) * (roam ? 3 : 0.25);
      const a = ag.slotA + (roam ? t * 0.02 : 0);
      tx = center.d.x + Math.cos(a) * rr; tz = center.d.z + Math.sin(a) * rr;
    } else { tx = SEA_SPAWN.x - 30; tz = SEA_SPAWN.z; }
    const dx = tx - ag.x, dz = tz - ag.z, dist = Math.hypot(dx, dz);
    let face;
    if (dist > 0.4) {
      const step = Math.min(dist, ag.sp * dt * (dist > 25 ? 5 : dist > 6 ? 2.2 : 1));
      ag.x += (dx / dist) * step; ag.z += (dz / dist) * step;
      face = Math.atan2(dx, dz);
      const slid = keepOutside(ag, tx, tz, step);
      if (slid !== null) face = slid;
    } else if (center) face = Math.atan2(center.d.x - ag.x, center.d.z - ag.z);
    else face = ag.rot;
    ag.rot = angDamp(ag.rot, face, 6, dt);
    if (ag.rise > 0) ag.rise = Math.max(0, ag.rise - dt * 0.15);
    const gy = Math.max(heightAt(ag.x, ag.z), -2.2);
    const bob = Math.abs(Math.sin(t * 5.5 * (ag.sp / 4) + ag.ph)) * 0.12;
    const sway = Math.sin(t * 2.7 + ag.ph) * 0.14;
    setInst(Z.body, i, ag.x, gy + bob, ag.z, ag.rot, 1.3, 1.3, 1.3, 0.12, sway);
  }
  Z.shown = maxShown;
  Z.body.count = Z.shown;
  Z.body.instanceMatrix.needsUpdate = true;
}

// ---------------------------------------------------------------- villagers
function updatePeople(v, tar, dt, t) {
  const want = (tar.pop <= 0 || tar.status === "fallen") ? 0 : clamp(Math.ceil(v.popDisp / 6), 2, MAX_PEOPLE);
  const fighting = T.zombiesActive && T.current === v.name && tar.status !== "fallen";
  const huddle = T.zombiesActive && !fighting && tar.status !== "fallen";
  const singing = tar.song && !fighting && !huddle;
  const farming = !T.zombiesActive && tar.status !== "fallen" && SEASON.w.winter < 0.5;
  const onWall = fighting && v.wallDisp >= 1.5;
  // the share of this village sheltering in the mine (model: snapshot.hidden)
  const hideN = fighting && tar.hidden > 0 ? Math.round(want * tar.hidden / Math.max(1, tar.pop)) : 0;
  const canMine = v.shaft.visible && !T.zombiesActive && tar.status !== "fallen";
  let shown = 0;
  for (let i = 0; i < MAX_PEOPLE; i++) {
    const ag = v.agents[i];
    const active = i < want;
    const hiding = hideN > 0 && i >= want - hideN;
    const mining = canMine && i % 10 === 2;
    if (!hiding && !mining) ag.under = false;
    ag.s = damp(ag.s, active && !ag.under ? 1 : 0, active ? 4 : 9, dt);
    if (ag.s < 0.02 && !active) continue;
    let tx, tz, ty = 0, face = null, bob = 0;
    if (hiding) {                                       // down the shaft before the horde arrives
      tx = v.shaftX; tz = v.shaftZ;
      if (Math.hypot(ag.x - tx, ag.z - tz) < 0.7) ag.under = true;
    } else if (mining) {                                // miners: down for a shift, up for a break
      ag.mineT = (ag.mineT ?? 0) - dt;
      tx = v.shaftX; tz = v.shaftZ;
      if (ag.under) { if (ag.mineT <= 0) { ag.under = false; ag.mineT = 4 + rnd() * 3; ag.bx = v.shaftX + (rnd() - 0.5) * 6; ag.bz = v.shaftZ + (rnd() - 0.5) * 6; } }
      else if (ag.mineT > 0 && ag.bx != null) { tx = ag.bx; tz = ag.bz; }
      else if (Math.hypot(ag.x - tx, ag.z - tz) < 0.7) { ag.under = true; ag.mineT = 5 + rnd() * 4; }
    } else if (fighting) {
      const a = (i / Math.max(1, want)) * 6.283 + 0.3;
      const rr = onWall ? v.r - 0.9 : v.r - 1.8;
      tx = Math.cos(a) * rr; tz = Math.sin(a) * rr;
      ty = onWall ? Math.min(7.5, v.wallDisp * WALL_VIS) - 1.05 : 0;
      face = Math.atan2(tx, tz);
      bob = Math.abs(Math.sin(t * 9 + ag.ph)) * 0.18;
    } else if (huddle) {
      const a = (i / Math.max(1, want)) * 6.283 * 3.1, rr = 2.2 + (i % 5) * 1.1;
      tx = Math.cos(a) * rr; tz = Math.sin(a) * rr;
      face = Math.atan2(-tx, -tz);
    } else if (singing && (i % 5 >= 2 || !farming)) {
      const ring = i % 2, a = (i / want) * 6.283 + ring * 0.2;
      const rr = 3.3 + ring * 1.5;
      tx = Math.cos(a) * rr; tz = Math.sin(a) * rr;
      face = Math.atan2(-tx, -tz);
      bob = Math.max(0, Math.sin(t * 5 + (ring ? 1.5 : 0))) * 0.22;
    } else if (farming && i % 5 < 2 && v.plots.some((p) => p.visible)) {
      // farmhands: out through the gate to a field, work it a while, come back in
      ag.farmT = (ag.farmT ?? rnd() * 20) - dt;
      if (ag.farmT <= 0) { ag.atField = !ag.atField; ag.farmT = ag.atField ? 10 + rnd() * 8 : 4 + rnd() * 4; ag.fx = null; }
      const gx = Math.cos(v.gateA) * v.r, gz = Math.sin(v.gateA) * v.r;
      const rr0 = Math.hypot(ag.x, ag.z);
      if (ag.atField) {
        if (ag.fx == null) {
          const vis = v.plots.filter((p) => p.visible), p = vis[i % vis.length];
          const u = (rnd() - 0.5) * 6, w = (rnd() - 0.5) * 3.4, c = Math.cos(p.rotation.y), sn = Math.sin(p.rotation.y);
          ag.fx = p.position.x - v.d.x + u * c + w * sn; ag.fz = p.position.z - v.d.z - u * sn + w * c;
        }
        if (!ag.out) {                                   // leave by the gate
          if (!ag.exiting) { tx = gx * 0.85; tz = gz * 0.85; if (Math.hypot(ag.x - tx, ag.z - tz) < 1.0) ag.exiting = true; }
          else { tx = gx * 1.18; tz = gz * 1.18; if (rr0 > v.r + 0.8) { ag.out = true; ag.exiting = false; } }
        } else { tx = ag.fx; tz = ag.fz; }
        if (ag.out && Math.hypot(ag.fx - ag.x, ag.fz - ag.z) < 0.4) {     // working the field
          bob = -Math.abs(Math.sin(t * 3 + ag.ph)) * 0.25;
          face = ag.rot;
        }
      } else if (ag.out) {                              // come home by the gate
        if (Math.hypot(ag.x - gx * 1.15, ag.z - gz * 1.15) > 1.0) { tx = gx * 1.15; tz = gz * 1.15; }
        else { tx = gx * 0.75; tz = gz * 0.75; ag.out = false; }
      } else {
        const dd = Math.hypot(ag.tx - ag.x, ag.tz - ag.z);
        if (dd < 0.35) pickWander(v, ag);
        tx = ag.tx; tz = ag.tz;
      }
      ag.walkOut = ag.out;
      ty = Math.max(0, heightAt(v.d.x + ag.x, v.d.z + ag.z) - v.d.base) * (rr0 > v.r ? 1 : 0);
    } else {
      // wander
      const dd = Math.hypot(ag.tx - ag.x, ag.tz - ag.z);
      if (dd < 0.35) { ag.wait -= dt; ag.moving = false; if (ag.wait <= 0) { pickWander(v, ag); ag.wait = 1 + rnd() * 3; } }
      tx = ag.tx; tz = ag.tz;
    }
    const dx = tx - ag.x, dz = tz - ag.z, dist = Math.hypot(dx, dz);
    if (dist > 0.05) {
      const step = Math.min(dist, ag.sp * dt * (dist > 6 ? 1.8 : 1));
      ag.x += (dx / dist) * step; ag.z += (dz / dist) * step;
      if (dist > 0.3) { ag.rot = angDamp(ag.rot, Math.atan2(dx, dz), 10, dt); bob = Math.max(bob, Math.abs(Math.sin(t * 10 + ag.ph)) * 0.12); }
    }
    if (ag.walkOut) {
      const rr = Math.hypot(ag.x, ag.z), minR = v.r + 1.3;
      if (rr < minR) {
        const aNow = Math.atan2(ag.z, ag.x), aTar = Math.atan2(tz, tx);
        const da = Math.atan2(Math.sin(aTar - aNow), Math.cos(aTar - aNow));
        const a = aNow + Math.sign(da) * Math.min(Math.abs(da), (ag.sp * dt * 1.8) / minR);
        ag.x = Math.cos(a) * minR; ag.z = Math.sin(a) * minR;
      }
    }
    if (!farming) ag.out = ag.walkOut = ag.exiting = false;
    if (face !== null && dist < 0.5) ag.rot = angDamp(ag.rot, face, 6, dt);
    ag.y = damp(ag.y || 0, ty, 6, dt);
    const sc = ag.s * 1.2;
    setInst(v.body, shown, ag.x, ag.y + bob, ag.z, ag.rot, sc);
    setInst(v.head, shown, ag.x, ag.y + bob, ag.z, ag.rot, sc);
    shown++;
  }
  v.body.count = shown; v.head.count = shown;
  v.body.instanceMatrix.needsUpdate = true; v.head.instanceMatrix.needsUpdate = true;
}

// ---------------------------------------------------------------- per-frame village update
function updateVillage(v, dt, t) {
  const tar = T[v.name];
  // wall
  v.wallDisp = damp(v.wallDisp, tar.wall, 4, dt);
  const fallen = tar.status === "fallen" || (tar.pop <= 0 && !T.zombiesActive);
  v.damage = damp(v.damage, fallen ? 1 : (T.current === v.name && T.zombiesActive ? 0.12 : 0), 1.5, dt);
  if (Math.abs(v.wallDisp - v.lastWall) > 0.015 || Math.abs(v.damage - v.lastDamage) > 0.02) {
    layoutWall(v); v.lastWall = v.wallDisp; v.lastDamage = v.damage;
  }
  // population -> huts / houses / plots
  v.popDisp = damp(v.popDisp, tar.pop, 3, dt);
  const ref = fallen ? v.lastPopAlive || 100 : v.popDisp;
  if (!fallen) v.lastPopAlive = v.popDisp;
  const nTotal = clamp(Math.round(ref / 15) + 2, 3, HUT_SLOTS);
  const nHouses = clamp(Math.floor((ref - 170) / 22), 0, 12);
  if (nTotal !== v.lastHuts || nHouses !== v.lastHouses) {
    layoutHuts(v, nTotal - Math.min(nHouses, nTotal), Math.min(nHouses, nTotal));
    v.lastHuts = nTotal; v.lastHouses = nHouses;
  }
  const nPlots = fallen ? 0 : clamp(Math.ceil(v.popDisp / 45), 1, v.plots.length);
  v.plots.forEach((p, i) => { p.visible = i < nPlots; });

  // stone walls from the Masonry age on
  v.stoneA = damp(v.stoneA || 0, (tar.ageLevel || 0) >= 2 ? 1 : 0, 1.5, dt);
  v.posts.material.color.setHex(0x9a6a3e).lerp(STONE, v.stoneA);
  v.tips.material.color.setHex(0x8a5e36).lerp(STONE, v.stoneA);
  // fallen: char the village
  v.fallenA = damp(v.fallenA, fallen ? 1 : 0, 1.2, dt);
  v.scorch.material.opacity = v.fallenA * 0.55;
  const char = 1 - v.fallenA * 0.72;
  v.hutMat.color.setRGB(char, char * 0.96, char * 0.93);
  v.houseMat.color.setRGB(char, char * 0.96, char * 0.93);

  // fire
  const fl = fallen ? 0 : 1;
  const f = (0.85 + Math.sin(t * 11 + v.d.x) * 0.12 + Math.sin(t * 17.3) * 0.08) * fl;
  v.flame.scale.set(f, f * (1 + Math.sin(t * 9) * 0.12), f); v.flame2.scale.setScalar(f);
  v.flame.visible = v.flame2.visible = fl > 0;
  v.glow.material.opacity = 0.55 * fl * (0.85 + Math.sin(t * 13) * 0.15);

  // song
  v.singA = damp(v.singA, tar.song && tar.pop > 0 && !fallen ? 1 : 0, 2.5, dt);
  if (v.singA > 0.02) {
    v.pulse = (v.pulse + dt * 0.45) % 1;
    const rad = 4 + v.pulse * (v.r + 6);
    v.ring.scale.set(rad, 1, rad);
    v.ring.material.opacity = (1 - v.pulse) * 0.55 * v.singA;
    v.noteTimer -= dt;
    if (v.noteTimer <= 0 && tar.song) {
      const n = v.notes.find((s) => !s.visible);
      if (n) {
        const a = rnd() * 6.283, rr = 2 + rnd() * 5;
        n.position.set(Math.cos(a) * rr, 2.4, Math.sin(a) * rr);
        n.userData = { life: 0, max: 2.2 + rnd() * 0.8, vx: (rnd() - 0.5) * 1.2, vz: (rnd() - 0.5) * 1.2 };
        n.visible = true;
      }
      v.noteTimer = 0.35 + rnd() * 0.35;
    }
  } else { v.ring.material.opacity = 0; }
  for (const n of v.notes) {
    if (!n.visible) continue;
    const u = n.userData; u.life += dt;
    n.position.x += u.vx * dt; n.position.z += u.vz * dt; n.position.y += 3.2 * dt;
    const k = u.life / u.max;
    n.material.opacity = Math.min(1, k * 5) * (1 - k);
    const s = 1.6 + k * 0.8; n.scale.set(s, s, 1);
    if (u.life >= u.max) n.visible = false;
  }
  // smoke over a fallen village
  if (v.fallenA > 0.3) {
    v.smokeTimer -= dt;
    if (v.smokeTimer <= 0) {
      const s = v.smoke.find((q) => !q.visible);
      if (s) {
        const a = rnd() * 6.283, rr = rnd() * v.r;
        s.position.set(Math.cos(a) * rr, 2, Math.sin(a) * rr);
        s.userData = { life: 0, max: 3 + rnd() * 2 };
        s.visible = true;
      }
      v.smokeTimer = 0.25 + rnd() * 0.3;
    }
  }
  for (const s of v.smoke) {
    if (!s.visible) continue;
    const u = s.userData; u.life += dt;
    s.position.y += 2.4 * dt; s.position.x += 0.8 * dt;
    const k = u.life / u.max, sc = 2.5 + k * 6;
    s.scale.set(sc, sc, 1);
    s.material.opacity = Math.min(1, k * 4) * (1 - k) * 0.75 * v.fallenA;
    if (u.life >= u.max) s.visible = false;
  }
  v.shaft.visible = (tar.mine || 0) > 0;
  if (v.shaft.visible) { const hs = 0.6 + Math.min(1.6, Math.sqrt(tar.mine) / 6); v.heap.scale.set(hs, hs, hs); }
  updatePeople(v, tar, dt, t);
}

// ---------------------------------------------------------------- world events: weather, travellers, arrows
const FX = { rain: null, rainV: null, snow: null, travellers: [], trav: null, travHead: null, arrows: [], arrowMesh: null,
  seenId: 0, queue: [], arrowTimer: 0 };
const MAX_TRAV = 140, MAX_ARROWS = 90;

function buildFx() {
  // precipitation: one Points cloud reused for rain (fast, thin) and snow (slow, big)
  const N = 2200, pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) { pos[i * 3] = (rnd() - 0.5) * 260; pos[i * 3 + 1] = rnd() * 90; pos[i * 3 + 2] = (rnd() - 0.5) * 260; }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  FX.rain = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xcfe3f5, size: 0.7, transparent: true, opacity: 0, depthWrite: false }));
  FX.rain.visible = false; FX.rain.frustumCulled = false;
  scene.add(FX.rain);

  // travellers (traders, raiders, settlers)
  FX.trav = new THREE.InstancedMesh(GEO.body, new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.8, vertexColors: true }), MAX_TRAV);
  FX.travHead = new THREE.InstancedMesh(GEO.head, new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.8, vertexColors: true, color: 0xe0ac7e }), MAX_TRAV);
  FX.sack = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.32, 0), new THREE.MeshStandardMaterial({ color: 0xc9a86a, flatShading: true }), MAX_TRAV);
  for (const m of [FX.trav, FX.travHead, FX.sack]) { m.count = 0; m.castShadow = true; m.frustumCulled = false; scene.add(m); }

  // arrows
  const ag = merge([
    part(new THREE.CylinderGeometry(0.04, 0.04, 1.3, 4), 0x6b4a30, { r: [Math.PI / 2, 0, 0] }),
    part(new THREE.ConeGeometry(0.09, 0.25, 4), 0x9aa0a6, { t: [0, 0, 0.75], r: [Math.PI / 2, 0, 0] }),
  ]);
  FX.arrowMesh = new THREE.InstancedMesh(ag, vcMat(), MAX_ARROWS);
  FX.arrowMesh.count = 0; FX.arrowMesh.frustumCulled = false;
  scene.add(FX.arrowMesh);
  for (let i = 0; i < MAX_ARROWS; i++) FX.arrows.push({ live: false });
}

function gatePoint(n, out) {
  const v = villages[n], a = v.gateA;
  return { x: v.d.x + Math.cos(a) * (v.r + out), z: v.d.z + Math.sin(a) * (v.r + out) };
}
function edgeToward(n, from, out) {
  const v = villages[n], a = Math.atan2(from.z - v.d.z, from.x - v.d.x);
  return { x: v.d.x + Math.cos(a) * (v.r + out), z: v.d.z + Math.sin(a) * (v.r + out) };
}

function queueEvents(events, year) {
  if (!FX.primed) {                          // first state: don't replay old history
    FX.primed = true;
    FX.seenId = events.length ? events[events.length - 1].id : 0;
    return;
  }
  for (const e of events) {
    if (e.id <= FX.seenId) continue;
    FX.seenId = e.id;
    if (e.year != null && year - e.year > 2) continue;
    FX.queue.push(e);
  }
  if (events.length && events[events.length - 1].id < FX.seenId) FX.seenId = events[events.length - 1].id;  // new game
}

function spawnParty(e) {
  let a, b, n, kind, col, speed, back;
  if (e.type === "trade") { a = e.a; b = e.b; n = 3; kind = "trade"; speed = 7; back = true; }
  else if (e.type === "raid") { a = e.attacker; b = e.target; n = 9; kind = "raid"; speed = 12; back = !!e.won; }
  else if (e.type === "settle") { a = e.a; b = e.b; n = 10; kind = "settle"; speed = 6; back = false; }
  else return;
  if (!villages[a] || !villages[b]) return;
  const start = gatePoint(a, 1.5), end = edgeToward(b, start, 1.8);
  col = new THREE.Color(VDEF[a].color);
  if (kind === "raid") col.lerp(new THREE.Color(0xd23b2b), 0.45);
  for (let k = 0; k < n; k++) {
    if (FX.travellers.length >= MAX_TRAV) break;
    FX.travellers.push({
      kind, a, b, col, speed: speed * (0.85 + rnd() * 0.3),
      x: start.x + (rnd() - 0.5) * 2, z: start.z + (rnd() - 0.5) * 2,
      sx: start.x, sz: start.z, ex: end.x + (rnd() - 0.5) * 3, ez: end.z + (rnd() - 0.5) * 3,
      leg: 0, wait: k * 0.35, back, hold: kind === "raid" ? 2.2 : kind === "trade" ? 1.2 : 0,
      ph: rnd() * 6.28, rot: 0, carry: kind === "trade" || kind === "settle",
    });
  }
}

function updateFx(dt, t) {
  // ---- events -> travellers (spread out so a fast-forward doesn't dump them all at once)
  if (T.zombiesActive) {                 // nobody travels with a horde on the island
    FX.queue.length = 0;
    FX.travellers.length = 0;
  }
  FX.qTimer = (FX.qTimer || 0) - dt;
  if (FX.queue.length && FX.qTimer <= 0) {
    if (FX.queue.length > 12) FX.queue.splice(0, FX.queue.length - 12);
    spawnParty(FX.queue.shift());
    FX.qTimer = 0.5;
  }
  let k = 0;
  for (let i = FX.travellers.length - 1; i >= 0; i--) {
    const p = FX.travellers[i];
    if (p.wait > 0) { p.wait -= dt; continue; }
    let tx, tz;
    if (p.leg === 0) { tx = p.ex; tz = p.ez; }
    else if (p.leg === 1) { p.hold -= dt; tx = p.ex; tz = p.ez; if (p.hold <= 0) p.leg = p.back ? 2 : 3; }
    else { tx = p.sx; tz = p.sz; }
    if (p.leg === 3) { FX.travellers.splice(i, 1); continue; }
    const dx = tx - p.x, dz = tz - p.z, d = Math.hypot(dx, dz);
    if (d > 0.3 && p.leg !== 1) {
      const st = Math.min(d, p.speed * dt);
      p.x += dx / d * st; p.z += dz / d * st;
      p.rot = Math.atan2(dx, dz);
    } else if (p.leg === 0) { p.leg = 1; if (p.kind === "trade") p.carry = !p.carry; if (p.kind === "raid" && p.back) p.carry = true; }
    else if (p.leg === 2) { FX.travellers.splice(i, 1); continue; }
    if (p.leg === 1 && p.kind === "raid") p.rot = Math.atan2(VDEF[p.b].x - p.x, VDEF[p.b].z - p.z);
  }
  for (const p of FX.travellers) {
    if (p.wait > 0 || k >= MAX_TRAV) continue;
    const y = Math.max(0, heightAt(p.x, p.z)), bob = Math.abs(Math.sin(t * (p.kind === "raid" ? 14 : 9) + p.ph)) * 0.15;
    const jab = p.leg === 1 && p.kind === "raid" ? Math.sin(t * 12 + p.ph) * 0.25 : 0;
    setInst(FX.trav, k, p.x, y + bob, p.z, p.rot, 1.2, 1.2, 1.2, jab, 0);
    setInst(FX.travHead, k, p.x, y + bob, p.z, p.rot, 1.2, 1.2, 1.2, jab, 0);
    FX.trav.setColorAt(k, p.col);
    setInst(FX.sack, k, p.x - Math.sin(p.rot) * 0.35, y + bob + 1.25, p.z - Math.cos(p.rot) * 0.35, p.rot, p.carry ? 1 : 0.001);
    k++;
  }
  FX.trav.count = FX.travHead.count = FX.sack.count = k;
  FX.trav.instanceMatrix.needsUpdate = FX.travHead.instanceMatrix.needsUpdate = FX.sack.instanceMatrix.needsUpdate = true;
  if (FX.trav.instanceColor) FX.trav.instanceColor.needsUpdate = true;

  // ---- weather: each kind shows in its own season (or briefly, when years fly by)
  const w = seasonalWeather();
  const wet = w === "flood" || w === "storm", snowy = w === "winter";
  FX.wetA = damp(FX.wetA || 0, wet ? 1 : 0, 1.5, dt);
  FX.snowA = damp(FX.snowA || 0, snowy ? 1 : 0, 1.2, dt);
  FX.dryA = damp(FX.dryA || 0, w === "drought" ? 1 : 0, 1.2, dt);
  FX.lushA = damp(FX.lushA || 0, w === "bountiful" ? 1 : 0, 1.2, dt);
  FX.floodA = damp(FX.floodA || 0, w === "flood" ? 1 : 0, 1.0, dt);
  const tc = terrainMesh.material.color;
  seasonColor(tc, SEASON.w, { spring: [0.93, 1.07, 0.88], summer: [1.02, 1.0, 0.93], autumn: [1.12, 0.97, 0.74], winter: [1.0, 1.0, 1.04] }, 0.9);
  tc.lerp(_cDry.setRGB(1.3, 0.95, 0.42), FX.dryA * 0.9);
  // snow: a white layer on top (frost in an ordinary winter, a white island in a hard one)
  const snowAmt = Math.min(0.62, SEASON.w.winter * 0.2 + FX.snowA * 0.5);
  tc.multiplyScalar(1 - snowAmt * 0.6);
  terrainMesh.material.emissive.setRGB(snowAmt * 0.62, snowAmt * 0.64, snowAmt * 0.7);
  for (const tm of [treePine, treeRound]) if (tm) tm.material.emissive.setRGB(snowAmt * 0.32, snowAmt * 0.33, snowAmt * 0.36);
  tc.lerp(_cLush.setRGB(0.9, 1.1, 0.85), FX.lushA * 0.6);
  floodMesh.visible = FX.floodA > 0.02;
  floodMesh.material.opacity = FX.floodA * 0.8;
  const precip = Math.max(FX.wetA, FX.snowA);
  FX.rain.visible = precip > 0.02;
  if (FX.rain.visible) {
    const m = FX.rain.material;
    m.opacity = precip * (FX.snowA > FX.wetA ? 0.95 : 0.6);
    m.size = FX.snowA > FX.wetA ? 1.1 : 0.55;
    m.color.setHex(FX.snowA > FX.wetA ? 0xffffff : 0xbcd7ee);
    const pa = FX.rain.geometry.attributes.position.array, fall = FX.snowA > FX.wetA ? 7 : 55;
    const cx = controls.target.x, cz = controls.target.z;
    for (let i = 0; i < pa.length; i += 3) {
      pa[i + 1] -= fall * dt;
      if (FX.snowA > FX.wetA) pa[i] += Math.sin(t + i) * 0.02;
      if (pa[i + 1] < 0) { pa[i + 1] += 90; pa[i] = cx + (rnd() - 0.5) * 260; pa[i + 2] = cz + (rnd() - 0.5) * 260; }
    }
    FX.rain.geometry.attributes.position.needsUpdate = true;
  }

  // ---- arrows: bow villages shoot into the horde while they have arrows
  const cv = T.zombiesActive && T.current && villages[T.current];
  const ct = cv ? T[T.current] : null;
  const shooting = cv && ct.weapons && ct.weapons.includes("bows") && ct.arrows > 0 && cv.wallDisp >= 1.5;
  FX.arrowTimer -= dt;
  if (shooting && FX.arrowTimer <= 0) {
    FX.arrowTimer = 0.05;
    // only at a zombie that is actually within bow range of the wall
    const range = cv.r + 16;
    let tgt = null;
    for (let k = 0; k < 12 && !tgt; k++) {
      const zi = Math.floor(rnd() * Z.shown), zb = Z.agents[zi];
      if (zb && zb.alive && Math.hypot(zb.x - cv.d.x, zb.z - cv.d.z) < range) tgt = zb;
    }
    const s = tgt && FX.arrows.find((a) => !a.live);
    if (s) {
      const ta = Math.atan2(tgt.z - cv.d.z, tgt.x - cv.d.x);
      const a1 = ta + (rnd() - 0.5) * 0.35, h = Math.min(7.5, cv.wallDisp * WALL_VIS) + 1.2;
      s.live = true; s.t = 0; s.T = 0.6 + rnd() * 0.3;
      s.x0 = cv.d.x + Math.cos(a1) * (cv.r - 0.8); s.z0 = cv.d.z + Math.sin(a1) * (cv.r - 0.8); s.y0 = cv.d.base + h;
      s.x1 = tgt.x + (rnd() - 0.5) * 1.2; s.z1 = tgt.z + (rnd() - 0.5) * 1.2; s.y1 = heightAt(s.x1, s.z1) + 0.4;
    }
  }
  let na = 0;
  for (const s of FX.arrows) {
    if (!s.live) continue;
    s.t += dt;
    const u = Math.min(1, s.t / s.T);
    const x = s.x0 + (s.x1 - s.x0) * u, z = s.z0 + (s.z1 - s.z0) * u;
    const y = s.y0 + (s.y1 - s.y0) * u + Math.sin(u * Math.PI) * 4;
    const vy = (s.y1 - s.y0) + Math.cos(u * Math.PI) * Math.PI * 4;
    const horiz = Math.hypot(s.x1 - s.x0, s.z1 - s.z0);
    const pitch = -Math.atan2(vy, horiz);
    setInst(FX.arrowMesh, na++, x, y, z, Math.atan2(s.x1 - s.x0, s.z1 - s.z0), 1.3, 1.3, 1.3, pitch, 0);
    if (s.t > s.T + 0.6) s.live = false;       // sticks in the ground briefly
  }
  FX.arrowMesh.count = na;
  FX.arrowMesh.instanceMatrix.needsUpdate = true;
}
const _cDry = new THREE.Color(), _cSnow = new THREE.Color(), _cLush = new THREE.Color();

// ---------------------------------------------------------------- seasons
// The model steps a whole year at a time; the scene plays each year through spring,
// summer, autumn and winter in the time until the next year arrives (day by day during an
// invasion). Weather events from the model appear in their season: floods in spring,
// droughts in summer, storms in autumn, hard winters in winter.
const SEASON = { p: 0.3, lastYear: null, lastT: 0, yearDur: 4, fast: false, w: { spring: 0, summer: 1, autumn: 0, winter: 0 },
  hold: 0, holdKind: null, lastKey: "", invBase: null };
const SEASON_OF = { flood: "spring", drought: "summer", bountiful: "autumn", storm: "autumn", winter: "winter" };
const SEASON_ICON = { spring: "🌸 Spring", summer: "☀️ Summer", autumn: "🍂 Autumn", winter: "❄️ Winter" };

function seasonOnState(S, snap) {
  const now = performance.now() / 1000;
  if (S.phase === "prepare" || S.phase === "ready") {
    SEASON.invBase = null;
    if (SEASON.lastYear === null || S.year < SEASON.lastYear) { SEASON.lastYear = S.year; SEASON.lastT = now; return; }
    const dy = S.year - SEASON.lastYear;
    if (dy > 0) {
      const per = (now - SEASON.lastT) / dy;
      SEASON.fast = per < 0.9 || dy > 3;
      if (dy <= 3) SEASON.yearDur = clamp(SEASON.yearDur * 0.4 + per * 0.6, 0.9, 30);
      SEASON.lastYear = S.year; SEASON.lastT = now;
      if (!SEASON.fast) SEASON.p = 0;            // a new year starts in spring
    }
  } else if (snap) {
    if (SEASON.invBase === null) SEASON.invBase = SEASON.p;
    SEASON.p = (SEASON.invBase + (snap.day || 0) / 365) % 1;
  }
  // a weather event: remember it so it can be shown even if the year flies past
  const W = S.weather;
  const key = W && W.kind !== "fair" ? `${W.year}:${W.kind}` : "";
  if (key && key !== SEASON.lastKey && W.year === S.year) { SEASON.lastKey = key; SEASON.holdKind = W.kind; SEASON.hold = 3.0; }
}

function seasonTick(dt) {
  const now = performance.now() / 1000;
  const playing = now - SEASON.lastT < SEASON.yearDur * 1.6;
  if (T.zombiesActive && SEASON.invBase !== null) {
    // invasion: set by the day in seasonOnState
  } else if (playing && !SEASON.fast) {
    SEASON.p = Math.min(0.999, (now - SEASON.lastT) / SEASON.yearDur);
  } else {
    SEASON.p = (SEASON.p + dt / (SEASON.fast ? 10 : 40)) % 1;   // idle / turbo: a slow cycle
  }
  const bump = (c) => { let d = Math.abs(SEASON.p - c); d = Math.min(d, 1 - d); return smoothstep(0.25, 0.02, d); };
  const raw = { spring: bump(0.125), summer: bump(0.375), autumn: bump(0.625), winter: bump(0.875) };
  const sum = raw.spring + raw.summer + raw.autumn + raw.winter || 1;
  for (const k in raw) SEASON.w[k] = damp(SEASON.w[k], raw[k] / sum, 6, dt);
  SEASON.hold = Math.max(0, SEASON.hold - dt);
  // HUD
  if (!SEASON.el) {
    SEASON.el = document.createElement("div");
    Object.assign(SEASON.el.style, { position: "absolute", left: "15px", top: "38px", fontSize: "13px", fontWeight: "700",
      color: "#fff", textShadow: "0 1px 4px #000c", pointerEvents: "none", letterSpacing: ".04em" });
    wrap.appendChild(SEASON.el);
  }
  const cur = Object.entries(SEASON.w).sort((a, b) => b[1] - a[1])[0][0];
  const wk = seasonalWeather();
  const label = SEASON_ICON[cur] + (wk ? " · " + { drought: "drought", flood: "the river floods", storm: "storm", winter: "hard winter", bountiful: "bumper harvest" }[wk] : "");
  if (SEASON.el.textContent !== label) SEASON.el.textContent = label;
}

// the weather kind to draw right now, if any
function seasonalWeather() {
  const kind = (T.weather && T.weather.kind) || (SEASON.hold > 0 ? SEASON.holdKind : null);
  if (!kind || kind === "fair") return null;
  if (SEASON.fast || SEASON.hold > 0 && !T.weather) return SEASON.hold > 0 ? kind : null;
  return SEASON.w[SEASON_OF[kind]] > 0.35 ? kind : null;
}

function seasonColor(target, w, cols, amt) {
  let r = 0, g = 0, b = 0;
  for (const k of ["spring", "summer", "autumn", "winter"]) { r += w[k] * cols[k][0]; g += w[k] * cols[k][1]; b += w[k] * cols[k][2]; }
  target.setRGB(1 + (r - 1) * amt, 1 + (g - 1) * amt, 1 + (b - 1) * amt);
}

function seasonApply() {
  const w = SEASON.w;
  if (treeRound) seasonColor(treeRound.material.color, w, { spring: [0.95, 1.12, 0.85], summer: [1, 1, 1], autumn: [1.75, 0.82, 0.32], winter: [1.15, 1.1, 1.05] }, 1);
  if (treePine) seasonColor(treePine.material.color, w, { spring: [1, 1.05, 1], summer: [1, 1, 1], autumn: [1, 0.97, 0.9], winter: [1.3, 1.38, 1.45] }, 1);
  for (const n of ORDER) for (const p of villages[n].plots)
    seasonColor(p.material.color, w, { spring: [0.55, 1.05, 0.45], summer: [1.05, 1.0, 0.75], autumn: [1.1, 0.95, 0.6], winter: [0.95, 0.93, 0.95] }, 1);
  // the sun: high in summer, low and cool in winter
  const elev = 0.55 + 0.45 * (w.summer + 0.6 * (w.spring + w.autumn));
  sun.position.set(-110, 170 * elev, 90 + 60 * w.winter);
  sun.intensity *= 0.82 + 0.18 * (1 - w.winter);
}

// ---------------------------------------------------------------- lighting / mood
const MOOD = {
  day:   { sun: new THREE.Color(0xfff0d8), sunI: 2.6, hemiI: 1.15, sky: new THREE.Color(0x9fd0e6), sea: new THREE.Color(0x2f8dbf) },
  siege: { sun: new THREE.Color(0xffc08a), sunI: 1.9, hemiI: 0.8, sky: new THREE.Color(0x6f8fa6), sea: new THREE.Color(0x2a6f96) },
};
const moodNow = { k: 0 };
function updateMood(dt) {
  const target = T.zombiesActive ? 1 : 0;
  moodNow.k = damp(moodNow.k, target, 0.8, dt);
  const k = moodNow.k;
  sun.color.copy(MOOD.day.sun).lerp(MOOD.siege.sun, k);
  sun.intensity = MOOD.day.sunI + (MOOD.siege.sunI - MOOD.day.sunI) * k;
  hemi.intensity = MOOD.day.hemiI + (MOOD.siege.hemiI - MOOD.day.hemiI) * k;
  scene.background.copy(MOOD.day.sky).lerp(MOOD.siege.sky, k);
  scene.fog.color.copy(scene.background);
  sea.material.color.copy(MOOD.day.sea).lerp(MOOD.siege.sea, k);
}

// ---------------------------------------------------------------- camera
function updateCamera(dt, t) {
  const now = performance.now();
  if (!cam.auto && now - cam.lastUser > 25000) cam.auto = true;   // drift back after 25 s idle
  if (!cam.auto) return;
  let tx = 0, tz = 8, dist = 235, phi = 0.84;
  const cv = T.zombiesActive && T.current && villages[T.current];
  if (cv) { tx = cv.d.x; tz = cv.d.z + 4; dist = 125; phi = 0.9; }
  const tgt = controls.target;
  tgt.x = damp(tgt.x, tx, 1.2, dt); tgt.z = damp(tgt.z, tz, 1.2, dt); tgt.y = damp(tgt.y, 0, 1.2, dt);
  cam.dist = damp(cam.dist, dist, 1.0, dt);
  cam.phi = damp(cam.phi, phi, 1.0, dt);
  cam.theta = Math.sin(t * 0.045) * 0.22;
  const sp = new THREE.Spherical(cam.dist, cam.phi, cam.theta);
  camera.position.setFromSpherical(sp).add(tgt);
}

// ---------------------------------------------------------------- labels
function updateLabels() {
  if (!labelsEl) labelsEl = document.getElementById("sceneLabels");
  const w = canvasEl.clientWidth, h = canvasEl.clientHeight;
  for (const n of ORDER) {
    const v = villages[n];
    _v.set(v.d.x, v.d.base + Math.max(4.8, Math.min(7.5, v.wallDisp * WALL_VIS) + 3.2), v.d.z).project(camera);
    const px = (_v.x * 0.5 + 0.5) * w, py = (-_v.y * 0.5 + 0.5) * h;
    labelPx[n] = { x: px, y: py, hidden: _v.z > 1 };
    const el = labelsEl && labelsEl.querySelector(`.slabel[data-v="${n}"]`);
    if (el) { el.style.left = px.toFixed(1) + "px"; el.style.top = py.toFixed(1) + "px"; el.style.display = _v.z > 1 ? "none" : ""; }
  }
}

// ---------------------------------------------------------------- main loop
let simT = 0;
function frame() {
  if (!inited || !visible) return;
  const dt = Math.min(0.05, clock.getDelta());
  simT += dt;
  step(dt, simT);
  renderer.render(scene, camera);
  updateLabels();
}
function step(dt, t) {
  // sea waves
  const pa = sea.geometry.attributes.position.array;
  for (let i = 0; i < pa.length; i += 3) {
    const x = seaBase[i], z = seaBase[i + 2];
    pa[i + 1] = Math.sin(x * 0.045 + t * 0.9) * 0.32 + Math.cos(z * 0.06 + t * 1.15) * 0.26 + Math.sin((x + z) * 0.11 + t * 1.7) * 0.1;
  }
  sea.geometry.attributes.position.needsUpdate = true;
  for (const b of boats) { b.position.y = Math.sin(t * 1.4 + b.userData.ph) * 0.18 - 0.1; b.rotation.z = Math.sin(t * 1.1 + b.userData.ph) * 0.06; }

  for (const n of ORDER) updateVillage(villages[n], dt, t);
  updateZombies(dt, t);
  seasonTick(dt);
  updateFx(dt, t);
  updateMood(dt);
  seasonApply();
  updateCamera(dt, t);
  controls.update();
}

// ---------------------------------------------------------------- public API
async function init(canvas) {
  canvasEl = canvas;
  wrap = canvas.parentElement;
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  if (!renderer.getContext()) throw new Error("WebGL unavailable");
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  scene = new THREE.Scene();
  scene.background = MOOD.day.sky.clone();
  scene.fog = new THREE.Fog(scene.background.clone(), 420, 950);

  camera = new THREE.PerspectiveCamera(34, 16 / 9, 1, 2500);
  camera.position.set(0, 160, 180);

  hemi = new THREE.HemisphereLight(0xe6f4ff, 0x5e6e3f, 1.15);
  scene.add(hemi);
  sun = new THREE.DirectionalLight(0xfff0d8, 2.6);
  sun.position.set(-110, 170, 90);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -150, right: 150, top: 150, bottom: -150, near: 10, far: 520 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.35;
  scene.add(sun);

  buildSharedGeo();
  buildTerrain();
  for (const n of ORDER) {
    villages[n] = buildVillage(n);
    T[n] = { pop: 100, wall: 0, belief: 75, song: false, status: null };
  }
  buildTrees();
  buildBoats();
  buildZombies();
  buildFx();

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 35;
  controls.maxDistance = 420;
  controls.maxPolarAngle = 1.32;
  controls.target.copy(cam.target);
  controls.addEventListener("start", () => { cam.auto = false; cam.lastUser = performance.now(); });
  controls.addEventListener("change", () => { if (!cam.auto) cam.lastUser = performance.now(); });
  canvas.addEventListener("dblclick", () => { cam.auto = true; });

  // usage hint
  const hint = document.createElement("div");
  hint.textContent = wrap.clientWidth < 520 ? "drag · pinch · double-tap: auto camera" : "drag to orbit · scroll / pinch to zoom · double-click for the auto camera";
  Object.assign(hint.style, {
    position: "absolute", right: "10px", bottom: "8px", fontSize: "11px", color: "#ffffffcc",
    textShadow: "0 1px 3px #000c", pointerEvents: "none", transition: "opacity 1s",
  });
  wrap.appendChild(hint);
  setTimeout(() => { hint.style.opacity = "0"; }, 9000);

  const fit = () => {
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.fov = w / h < 1.2 ? 46 : 34;       // portrait phones: widen a bit
    camera.updateProjectionMatrix();
  };
  fit();
  new ResizeObserver(fit).observe(wrap);
  new IntersectionObserver((es) => { visible = es[0].isIntersecting; if (visible) clock.getDelta(); }).observe(wrap);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) clock.getDelta(); });

  clock = new THREE.Clock();
  inited = true;
  updateCamera(1, 0);
  renderer.setAnimationLoop(frame);
  return true;
}

function setState(S, snap) {
  if (!inited || !S) return;
  const inInv = !!snap && (S.phase === "invasion" || S.phase === "done");
  for (const v of S.villages) {
    const t = T[v.name];
    if (!t) continue;
    t.pop = inInv ? snap.pops[v.name] : v.pop;
    t.wall = inInv && snap.status[v.name] === "fallen" ? Math.min(v.wall, 0.9) : v.wall;
    t.belief = v.belief;
    t.song = v.song;
    t.status = inInv ? snap.status[v.name] : null;
    t.weapons = v.weapons || [];
    t.ageLevel = v.age_level || 0;
    t.arrows = inInv && snap.arrows ? snap.arrows[v.name] : (v.arrows || 0);
    t.mine = v.mine || 0;
    t.hidden = inInv && snap.hidden ? (snap.hidden[v.name] || 0) : 0;
  }
  T.weather = S.phase === "prepare" && S.weather && S.weather.year === S.year ? S.weather : null;
  seasonOnState(S, snap);
  if (S.events) queueEvents(S.events, S.year);
  if (S.phase === "prepare" && T.phase !== "prepare") {     // new game: clear the horde at once
    for (const a of Z.agents) { a.alive = false; a.fall = 9; }
    Z.shown = 0; if (Z.body) Z.body.count = 0; Z.lastCenter = null;
  }
  T.phase = S.phase;
  T.zombies = inInv ? snap.zombies : 0;
  T.current = inInv ? (snap.current || (snap.done ? null : nextPending(snap))) : null;
  T.zombiesActive = inInv && snap.zombies > 0;
  T.order = (snap && snap.order) || ORDER;
  T.landing = S.landing || T.order[0];
}
function nextPending(snap) {
  for (const n of (snap.order || ORDER)) if (snap.status[n] === "pending" || snap.status[n] === "fighting") return n;
  return null;
}

// advance the animation by `sec` seconds without waiting for frames (used by headless tests)
function debugAdvance(sec) { for (let k = 0; k < sec / 0.05; k++) { simT += 0.05; step(0.05, simT); } }

// counts of villagers outside their walls (headless tests)
function debugStats() { const o = { _arrows: FX.arrowMesh ? FX.arrowMesh.count : 0, _near: T.current ? Z.agents.filter((a, i) => i < Z.shown && a.alive && Math.hypot(a.x - villages[T.current].d.x, a.z - villages[T.current].d.z) < villages[T.current].r + 16).length : 0 }; for (const n of ORDER) { const v = villages[n]; o[n] = { shown: v.body.count, outside: v.agents.slice(0, v.body.count).filter((a) => Math.hypot(a.x, a.z) > v.r + 1).length, a0: JSON.stringify(v.agents[0], (k, x) => typeof x === "number" ? +x.toFixed(2) : x), plots: v.plots.filter((p) => p.visible).length }; } return o; }

// force a point in the year (0 spring … 0.875 midwinter) and optionally a weather kind (headless tests)
function debugSeason(p, kind) {
  SEASON.p = p; SEASON.lastT = -1e9; SEASON.fast = false;
  for (const k in SEASON.w) SEASON.w[k] = 0;
  if (kind) { T.weather = { kind, year: 0, villages: [] }; } else T.weather = null;
  debugAdvance(1.5);
}

window.ZScene = { init, setState, labelPos: (n) => labelPx[n] || null, debugAdvance, debugStats, debugSeason, version: "3d" };
if (window.__zsceneResolve) window.__zsceneResolve(window.ZScene);
