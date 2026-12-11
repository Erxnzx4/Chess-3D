/* ==========================================================
   Chess Master – Seaside Garden 3D
   script.js  (plain browser JavaScript, ES modules)

   Libraries (loaded from CDN, nothing to install):
   - Three.js 0.170.0  -> 3D rendering, OrbitControls (camera)
   - chess.js 1.4.0    -> full chess rules (castling, en passant,
                          promotion, check, checkmate, draws)
   Sounds are synthesized live with the Web Audio API (no files).
   ========================================================== */

import * as THREE from 'https://esm.sh/three@0.170.0';
import { OrbitControls } from 'https://esm.sh/three@0.170.0/examples/jsm/controls/OrbitControls.js';
import { mergeGeometries } from 'https://esm.sh/three@0.170.0/examples/jsm/utils/BufferGeometryUtils.js';
import { Chess } from 'https://esm.sh/chess.js@1.4.0';

/* ----------------------------------------------------------
   Constants
---------------------------------------------------------- */
const $ = (id) => document.getElementById(id);
const FILES = 'abcdefgh';
const BOARD_Y = 0.1;                 // top of the board frame
const SQ_TOP = BOARD_Y + 0.02;       // top surface of squares
const BASE_Y = SQ_TOP;               // y where pieces stand
const GROUND_Y = -4.0;               // garden ground level (table legs stand here)
const SEG = 24;                      // lathe segments (performance friendly)
const MATE = 100000;
const INF = 1e9;
const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const SUN = new THREE.Vector3(-6, 10, 7);
const SUN_DIR = SUN.clone().normalize();

/* ----------------------------------------------------------
   Game state
---------------------------------------------------------- */
const S = {
  mode: 'cpu',            // 'cpu' | 'pvp'
  difficulty: 'medium',   // easy | medium | hard
  humanColor: 'w',
  limitMin: 10,           // 0 = no clock limit
  soundOn: true,
  volume: 0.6,
  started: false,
  paused: false,
  gameOver: false,
  game: null,
  selected: null,
  targets: [],
  last: null,             // last verbose move
  lockUntil: 0,           // ms timestamp: animation lock
  aiPending: false,
  aiNeeded: false,
  promo: null,
  used: { w: 0, b: 0 },   // seconds used per side
  clockTimer: 0,
};

/* Three.js objects (filled in init) */
let renderer, scene, camera, controls, canvas;
let pieceGroup, hlGroup, boardHit, ocean, cloudGroup;
let pieceGeoms = {}, pieceMats = {}, blobGeo, blobMat;
let hlSqGeo, hlDotGeo, hlRingGeo, hlMats = {};
const pieceMap = new Map();    // square -> { mesh, type, color, square, blob }
const tweens = [];
let camTween = null;
const raycaster = new THREE.Raycaster();

/* ==========================================================
   1. AUDIO (synthesized with Web Audio – no files, no autoplay)
========================================================== */
const AU = { ctx: null, master: null, noise: null, brown: null, amb: null, birdTimer: 0 };

function initAudio() {
  if (AU.ctx) {
    if (AU.ctx.state === 'suspended') AU.ctx.resume();
    return;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  const ctx = new Ctx();
  AU.ctx = ctx;
  AU.master = ctx.createGain();
  AU.master.gain.value = 0;
  AU.master.connect(ctx.destination);
  setMasterGain();

  // White noise buffer (for wood clacks and wind)
  const nl = ctx.sampleRate * 3;
  const nb = ctx.createBuffer(1, nl, ctx.sampleRate);
  const nd = nb.getChannelData(0);
  for (let i = 0; i < nl; i++) nd[i] = Math.random() * 2 - 1;
  AU.noise = nb;

  // Brown noise buffer (for ocean waves)
  const bl = ctx.sampleRate * 6;
  const bb = ctx.createBuffer(1, bl, ctx.sampleRate);
  const bd = bb.getChannelData(0);
  let last = 0;
  for (let i = 0; i < bl; i++) {
    const w = Math.random() * 2 - 1;
    last = (last + 0.02 * w) / 1.02;
    bd[i] = last * 3.5;
  }
  AU.brown = bb;

  startAmbience();
  birdLoop();
}

function setMasterGain() {
  if (!AU.master) return;
  const v = S.soundOn ? S.volume * 0.9 : 0;
  AU.master.gain.setTargetAtTime(v, AU.ctx.currentTime, 0.05);
}

function startAmbience() {
  const ctx = AU.ctx;
  const amb = ctx.createGain();
  amb.gain.value = 1;
  amb.connect(AU.master);
  AU.amb = amb;

  // Ocean waves: brown noise, low-pass, slow swell
  const ws = ctx.createBufferSource();
  ws.buffer = AU.brown;
  ws.loop = true;
  const wl = ctx.createBiquadFilter();
  wl.type = 'lowpass';
  wl.frequency.value = 650;
  const wg = ctx.createGain();
  wg.gain.value = 0.45;
  const wlfo = ctx.createOscillator();
  wlfo.frequency.value = 0.09;
  const wlg = ctx.createGain();
  wlg.gain.value = 0.3;
  wlfo.connect(wlg);
  wlg.connect(wg.gain);
  ws.connect(wl);
  wl.connect(wg);
  wg.connect(amb);
  ws.start();
  wlfo.start();

  // Soft wind through the garden: band-pass noise with slow gusts
  const ns = ctx.createBufferSource();
  ns.buffer = AU.noise;
  ns.loop = true;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 500;
  bp.Q.value = 0.6;
  const ng = ctx.createGain();
  ng.gain.value = 0.12;
  const g1 = ctx.createOscillator();
  g1.frequency.value = 0.05;
  const g1g = ctx.createGain();
  g1g.gain.value = 0.07;
  g1.connect(g1g);
  g1g.connect(ng.gain);
  const g2 = ctx.createOscillator();
  g2.frequency.value = 0.04;
  const g2g = ctx.createGain();
  g2g.gain.value = 220;
  g2.connect(g2g);
  g2g.connect(bp.frequency);
  ns.connect(bp);
  bp.connect(ng);
  ng.connect(amb);
  ns.start();
  g1.start();
  g2.start();
}

/* Birds: short random chirps, only after the game has started */
function birdLoop() {
  if (!AU.ctx) return;
  if (S.started && S.soundOn) {
    const n = 1 + Math.floor(Math.random() * 3);
    for (let i = 0; i < n; i++) chirpAt(AU.ctx.currentTime + i * 0.25 + Math.random() * 0.1);
  }
  AU.birdTimer = setTimeout(birdLoop, 1600 + Math.random() * 3400);
}

function chirpAt(t) {
  const ctx = AU.ctx;
  const notes = 2 + Math.floor(Math.random() * 3);
  const base = 2300 + Math.random() * 1400;
  for (let k = 0; k < notes; k++) {
    const tt = t + k * 0.13 + Math.random() * 0.03;
    const o = ctx.createOscillator();
    o.type = 'sine';
    const g = ctx.createGain();
    const f0 = base * (0.9 + Math.random() * 0.2);
    o.frequency.setValueAtTime(f0, tt);
    o.frequency.exponentialRampToValueAtTime(f0 * (1.25 + Math.random() * 0.3), tt + 0.05);
    o.frequency.exponentialRampToValueAtTime(f0 * 0.95, tt + 0.11);
    g.gain.setValueAtTime(0.0001, tt);
    g.gain.exponentialRampToValueAtTime(0.05, tt + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, tt + 0.13);
    o.connect(g);
    g.connect(AU.amb);
    o.start(tt);
    o.stop(tt + 0.15);
  }
}

function noiseBurst(t, dur, freq, q, gain, type = 'bandpass', sweepTo = null) {
  if (!AU.ctx) return;
  const ctx = AU.ctx;
  const src = ctx.createBufferSource();
  src.buffer = AU.noise;
  const off = Math.random() * Math.max(0, AU.noise.duration - dur - 0.05);
  src.start(t, off, dur + 0.02);
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
  f.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.003);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f);
  f.connect(g);
  g.connect(AU.master);
}

function tone(t, freq, dur, gain, type = 'sine', sweepTo = null) {
  if (!AU.ctx) return;
  const ctx = AU.ctx;
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (sweepTo) o.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g);
  g.connect(AU.master);
  o.start(t);
  o.stop(t + dur + 0.05);
}

function bell(t, freq, dur = 0.9, gain = 0.25) {
  tone(t, freq, dur, gain, 'sine');
  tone(t, freq * 2.76, dur * 0.5, gain * 0.25, 'sine');
}

/* Sound effects */
const SFX = {
  // soft wooden slide while a piece is carried
  slide() {
    if (!AU.ctx) return;
    const t = AU.ctx.currentTime;
    noiseBurst(t, 0.12, 1400, 1.2, 0.12, 'bandpass', 700);
  },
  // gentle wooden placement "tok"
  place() {
    if (!AU.ctx) return;
    const t = AU.ctx.currentTime;
    tone(t, 260, 0.12, 0.35, 'sine', 130);
    noiseBurst(t, 0.035, 1800, 2, 0.3, 'bandpass');
  },
  // heavier knock + clatter for a capture
  capture() {
    if (!AU.ctx) return;
    const t = AU.ctx.currentTime;
    tone(t, 170, 0.28, 0.55, 'sine', 60);
    noiseBurst(t, 0.14, 700, 0.8, 0.5, 'lowpass');
    noiseBurst(t + 0.03, 0.06, 3000, 3, 0.35, 'bandpass');
    noiseBurst(t + 0.09, 0.05, 2200, 3, 0.25, 'bandpass');
  },
  check() {
    if (!AU.ctx) return;
    const t = AU.ctx.currentTime;
    bell(t, 880, 0.8, 0.22);
    bell(t + 0.18, 1320, 0.9, 0.2);
  },
  mate() {
    if (!AU.ctx) return;
    const t = AU.ctx.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => bell(t + i * 0.22, f, 1.6, 0.22));
    tone(t, 110, 1.4, 0.35, 'sine', 55);
  },
  castle() {
    SFX.slide();
    if (!AU.ctx) return;
    const t = AU.ctx.currentTime;
    setTimeout(SFX.place, 260);
    void t;
  },
};

/* ==========================================================
   2. PROCEDURAL TEXTURES
========================================================== */
function seeded(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

function makeWoodTexture(base, dark, seed = 7, size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.fillStyle = base;
  g.fillRect(0, 0, size, size);
  const rnd = seeded(seed);
  for (let i = 0; i < 70; i++) {
    const y = rnd() * size;
    const amp = 2 + rnd() * 6;
    const freq = 0.01 + rnd() * 0.03;
    const ph = rnd() * 6.28;
    g.strokeStyle = dark;
    g.globalAlpha = 0.08 + rnd() * 0.22;
    g.lineWidth = 0.6 + rnd() * 2.2;
    g.beginPath();
    for (let x = 0; x <= size; x += 8) {
      const yy = y + Math.sin(x * freq + ph) * amp + Math.sin(x * 0.05 + ph * 2) * amp * 0.3;
      if (x === 0) g.moveTo(x, yy);
      else g.lineTo(x, yy);
    }
    g.stroke();
  }
  g.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

function makeGrassTexture() {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const rnd = seeded(99);
  g.fillStyle = '#3f7d37';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < 2600; i++) {
    const l = 28 + rnd() * 22;
    const h = 38 + rnd() * 20;
    g.fillStyle = `hsl(${h}, 48%, ${l}%)`;
    g.fillRect(rnd() * size, rnd() * size, 2 + rnd() * 2, 2 + rnd() * 3);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(12, 9);
  tex.anisotropy = 2;
  return tex;
}

function makeBlobTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(64, 64, 4, 64, 64, 64);
  grd.addColorStop(0, 'rgba(0,0,0,0.55)');
  grd.addColorStop(0.6, 'rgba(0,0,0,0.25)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/* ==========================================================
   3. GEOMETRY HELPERS
========================================================== */
function roundRectShape(h, r) {
  const s = new THREE.Shape();
  const x = -h, y = -h, w = h * 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + w - r);
  s.quadraticCurveTo(x + w, y + w, x + w - r, y + w);
  s.lineTo(x + r, y + w);
  s.quadraticCurveTo(x, y + w, x, y + w - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

const nonIdx = (g) => (g.index ? g.toNonIndexed() : g);

function buildPieceGeometry(type) {
  const parts = [];
  const lathe = (pts) =>
    nonIdx(new THREE.LatheGeometry(pts.map(([x, y]) => new THREE.Vector2(x, y)), SEG));
  const add = (g, x = 0, y = 0, z = 0) => {
    g.translate(x, y, z);
    parts.push(g);
  };
  const BASE = [[0, 0], [0.36, 0], [0.38, 0.04], [0.33, 0.09], [0.25, 0.13], [0.2, 0.18]];

  switch (type) {
    case 'p':
      add(lathe([...BASE, [0.15, 0.22], [0.12, 0.3], [0.16, 0.38], [0.14, 0.44], [0.2, 0.5],
        [0.2, 0.55], [0.13, 0.6], [0.12, 0.66], [0.17, 0.72], [0.1, 0.76], [0, 0.78]]));
      break;
    case 'r':
      add(lathe([...BASE, [0.22, 0.22], [0.25, 0.32], [0.25, 0.55], [0.28, 0.62], [0.28, 0.66], [0, 0.66]]));
      add(nonIdx(new THREE.CylinderGeometry(0.3, 0.3, 0.12, SEG)), 0, 0.72, 0);
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2;
        add(nonIdx(new THREE.BoxGeometry(0.14, 0.16, 0.14)), Math.cos(a) * 0.22, 0.82, Math.sin(a) * 0.22);
      }
      break;
    case 'b':
      add(lathe([...BASE, [0.15, 0.22], [0.16, 0.32], [0.23, 0.46], [0.24, 0.52], [0.18, 0.6],
        [0.12, 0.7], [0.16, 0.78], [0.1, 0.85], [0, 0.87]]));
      add(nonIdx(new THREE.SphereGeometry(0.06, 12, 8)), 0, 0.9, 0);
      break;
    case 'n': {
      add(lathe([[0, 0], [0.36, 0], [0.38, 0.04], [0.33, 0.09], [0.27, 0.13], [0, 0.13]]));
      const s = new THREE.Shape();
      s.moveTo(-0.26, 0);
      s.lineTo(0.26, 0);
      s.lineTo(0.27, 0.28);
      s.quadraticCurveTo(0.34, 0.52, 0.42, 0.62);
      s.lineTo(0.46, 0.7);
      s.lineTo(0.38, 0.74);
      s.quadraticCurveTo(0.26, 0.85, 0.08, 0.86);
      s.lineTo(-0.02, 0.96);
      s.lineTo(-0.1, 0.86);
      s.lineTo(-0.2, 0.7);
      s.quadraticCurveTo(-0.3, 0.5, -0.26, 0.3);
      s.closePath();
      const head = nonIdx(new THREE.ExtrudeGeometry(s, {
        depth: 0.2, bevelEnabled: true, bevelThickness: 0.035, bevelSize: 0.035,
        bevelSegments: 2, curveSegments: 10,
      }));
      head.translate(0, 0, -0.1);
      head.scale(0.8, 0.8, 1);
      add(head, -0.03, 0.12, 0);
      break;
    }
    case 'q':
      add(lathe([...BASE, [0.15, 0.22], [0.16, 0.36], [0.26, 0.5], [0.2, 0.58], [0.27, 0.68],
        [0.2, 0.72], [0.1, 0.74], [0, 0.74]]));
      add(nonIdx(new THREE.TorusGeometry(0.24, 0.04, 8, 24).rotateX(Math.PI / 2)), 0, 0.72, 0);
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        add(nonIdx(new THREE.SphereGeometry(0.06, 10, 8)), Math.cos(a) * 0.26, 0.8, Math.sin(a) * 0.26);
      }
      add(nonIdx(new THREE.SphereGeometry(0.11, 12, 8)), 0, 0.86, 0);
      break;
    case 'k':
      add(lathe([...BASE, [0.15, 0.22], [0.16, 0.34], [0.25, 0.5], [0.19, 0.6], [0.22, 0.68],
        [0.14, 0.74], [0.1, 0.8], [0, 0.82]]));
      add(nonIdx(new THREE.BoxGeometry(0.07, 0.26, 0.07)), 0, 0.93, 0);
      add(nonIdx(new THREE.BoxGeometry(0.22, 0.07, 0.07)), 0, 0.98, 0);
      break;
  }
  return mergeGeometries(parts, false);
}

/* ==========================================================
   4. SCENE BUILDING
========================================================== */
function makeSky() {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      top: { value: new THREE.Color(0x2b6fb8) },
      horizon: { value: new THREE.Color(0xcde9f5) },
      sunDir: { value: SUN_DIR },
    },
    vertexShader: `
      varying vec3 vPos;
      void main(){
        vPos = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0);
      }`,
    fragmentShader: `
      uniform vec3 top; uniform vec3 horizon; uniform vec3 sunDir;
      varying vec3 vPos;
      void main(){
        float h = clamp(vPos.y, 0.0, 1.0);
        vec3 col = mix(horizon, top, pow(h, 0.55));
        float s = max(dot(normalize(vPos), sunDir), 0.0);
        col += vec3(1.0, 0.92, 0.7) * pow(s, 400.0) * 1.5;
        col += vec3(1.0, 0.85, 0.6) * pow(s, 6.0) * 0.18;
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(300, 32, 16), mat);
  m.frustumCulled = false;
  return m;
}

function makeOcean() {
  const geo = new THREE.PlaneGeometry(900, 900, 120, 120);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSun: { value: SUN_DIR },
      uDeep: { value: new THREE.Color(0x0f4f7a) },
      uShallow: { value: new THREE.Color(0x2fa7b8) },
    },
    vertexShader: `
      uniform float uTime;
      varying vec3 vWorld;
      varying float vWave;
      float wave(vec2 p, float t){
        return sin(p.x*0.12 + t*0.8)*0.6 + sin(p.y*0.18 - p.x*0.07 + t*1.1)*0.4
             + sin((p.x+p.y)*0.35 + t*1.9)*0.18;
      }
      void main(){
        vec3 p = position;
        float h = wave(p.xz, uTime) * 0.12;
        p.y += h;
        vWave = h;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: `
      uniform vec3 uSun; uniform vec3 uDeep; uniform vec3 uShallow; uniform float uTime;
      varying vec3 vWorld;
      varying float vWave;
      void main(){
        vec3 V = normalize(cameraPosition - vWorld);
        float fres = pow(1.0 - max(dot(V, vec3(0.0,1.0,0.0)), 0.0), 3.0);
        vec3 col = mix(uShallow, uDeep, clamp(0.35 + fres*0.9, 0.0, 1.0));
        vec3 N = normalize(vec3(sin(vWorld.x*0.9 + uTime*1.3)*0.05 + vWave*0.12, 1.0,
                                cos(vWorld.z*0.7 + uTime)*0.05));
        vec3 R = reflect(-uSun, N);
        float spec = pow(max(dot(R, V), 0.0), 120.0);
        col += vec3(1.0, 0.96, 0.85) * spec * 1.4;
        col = mix(col, vec3(0.85, 0.95, 0.97), smoothstep(0.09, 0.2, vWave) * 0.35);
        float dist = length(cameraPosition - vWorld);
        col = mix(col, vec3(0.78, 0.9, 0.95), smoothstep(70.0, 300.0, dist) * 0.7);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const m = new THREE.Mesh(geo, mat);
  m.position.y = GROUND_Y - 0.5;
  return m;
}

function makeTree(x, z, s) {
  const g = new THREE.Group();
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.14 * s, 0.22 * s, 3 * s, 8),
    new THREE.MeshStandardMaterial({ color: 0x6b4a2b, roughness: 0.9 })
  );
  trunk.position.y = 1.5 * s;
  g.add(trunk);
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x2f7d45, roughness: 0.85, flatShading: true });
  const ico = new THREE.IcosahedronGeometry(1, 1);
  [[0, 3.6, 0, 1.8], [0.9, 3.0, 0.4, 1.3], [-0.8, 3.2, -0.5, 1.4]].forEach(([dx, dy, dz, r]) => {
    const m = new THREE.Mesh(ico, leafMat);
    m.scale.setScalar(r * s);
    m.position.set(dx * s, dy * s, dz * s);
    g.add(m);
  });
  g.position.set(x, GROUND_Y, z);
  return g;
}

function buildEnvironment() {
  // Grass ground (garden)
  const grassTex = makeGrassTexture();
  const grass = new THREE.Mesh(
    new THREE.PlaneGeometry(64, 46),
    new THREE.MeshStandardMaterial({ map: grassTex, roughness: 1 })
  );
  grass.rotation.x = -Math.PI / 2;
  grass.position.y = GROUND_Y;
  grass.receiveShadow = true;
  scene.add(grass);

  // Stone patio under the table
  const patio = new THREE.Mesh(
    new THREE.CylinderGeometry(8, 8.2, 0.1, 48),
    new THREE.MeshStandardMaterial({ color: 0xcbc2b0, roughness: 0.9 })
  );
  patio.position.y = GROUND_Y + 0.05;
  patio.receiveShadow = true;
  scene.add(patio);

  // Grass blades (instanced = one draw call)
  const bladeGeo = new THREE.ConeGeometry(0.035, 0.45, 3);
  bladeGeo.translate(0, 0.225, 0);
  const bladeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
  const BLADES = 2600;
  const blades = new THREE.InstancedMesh(bladeGeo, bladeMat, BLADES);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  const rnd = Math.random;
  let n = 0;
  while (n < BLADES) {
    const x = (rnd() - 0.5) * 60;
    const z = (rnd() - 0.5) * 42;
    if (Math.hypot(x, z) < 8.6) continue;
    dummy.position.set(x, GROUND_Y, z);
    dummy.rotation.set((rnd() - 0.5) * 0.4, rnd() * Math.PI * 2, (rnd() - 0.5) * 0.4);
    dummy.scale.setScalar(0.7 + rnd() * 0.8);
    dummy.updateMatrix();
    blades.setMatrixAt(n, dummy.matrix);
    col.setHSL(0.24 + rnd() * 0.06, 0.5, 0.22 + rnd() * 0.16);
    blades.setColorAt(n, col);
    n++;
  }
  blades.instanceMatrix.needsUpdate = true;
  scene.add(blades);

  // Flowers
  const flowerGeo = new THREE.SphereGeometry(0.1, 6, 4);
  const flowerMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 });
  const FLOWERS = 180;
  const flowers = new THREE.InstancedMesh(flowerGeo, flowerMat, FLOWERS);
  const palette = [0xf4d35e, 0xf7f7f2, 0xe76f51, 0xc77dff, 0xff8fab, 0xffb703];
  let f = 0;
  while (f < FLOWERS) {
    const x = (rnd() - 0.5) * 46;
    const z = (rnd() - 0.5) * 36;
    if (Math.hypot(x, z) < 8.8) continue;
    dummy.position.set(x, GROUND_Y + 0.12, z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(0.8 + rnd() * 0.6);
    dummy.updateMatrix();
    flowers.setMatrixAt(f, dummy.matrix);
    flowers.setColorAt(f, col.set(palette[(rnd() * palette.length) | 0]));
    f++;
  }
  scene.add(flowers);

  // Bushes around the garden edge
  const bushGeo = new THREE.IcosahedronGeometry(1, 1);
  const bushMat = new THREE.MeshStandardMaterial({ color: 0x2a6a3b, roughness: 0.9, flatShading: true });
  for (let i = 0; i < 22; i++) {
    const x = (rnd() - 0.5) * 50;
    const z = (rnd() - 0.5) * 38;
    if (Math.hypot(x, z) < 10) { i--; continue; }
    const s = 0.9 + rnd() * 1.1;
    const m = new THREE.Mesh(bushGeo, bushMat);
    m.scale.set(s * 1.3, s * 0.9, s * 1.2);
    m.position.set(x, GROUND_Y + s * 0.45, z);
    m.receiveShadow = true;
    scene.add(m);
  }

  // Trees
  [[-16, -6, 1.8], [-20, 5, 2.1], [15, -10, 2.0], [18, 7, 1.7], [-9, -14, 1.9],
   [8, -16, 2.2], [-25, -12, 2.0], [24, -4, 1.9], [-14, 13, 1.6], [13, 14, 1.8]]
    .forEach(([x, z, s]) => scene.add(makeTree(x, z, s)));

  // Ocean beyond the garden
  ocean = makeOcean();
  scene.add(ocean);

  // Clouds
  cloudGroup = new THREE.Group();
  const cloudGeo = new THREE.IcosahedronGeometry(1, 2);
  const cloudMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 1, emissive: 0x8fa7b8, emissiveIntensity: 0.12,
    transparent: true, opacity: 0.92,
  });
  for (let i = 0; i < 9; i++) {
    const cg = new THREE.Group();
    const cnt = 4 + Math.floor(rnd() * 3);
    for (let j = 0; j < cnt; j++) {
      const m = new THREE.Mesh(cloudGeo, cloudMat);
      m.scale.set(4 + rnd() * 4, 2.2 + rnd() * 1.5, 3 + rnd() * 3);
      m.position.set((j - cnt / 2) * 3.5 + rnd() * 2, rnd() * 1.5, rnd() * 3 - 1.5);
      cg.add(m);
    }
    const a = (i / 9) * Math.PI * 2 + rnd() * 0.3;
    const r = 120 + rnd() * 60;
    cg.position.set(Math.cos(a) * r, 40 + rnd() * 14, Math.sin(a) * r);
    cloudGroup.add(cg);
  }
  scene.add(cloudGroup);
}

function buildTableAndChairs() {
  // Walnut table top with rounded corners and a soft bevel
  const topMat = new THREE.MeshPhysicalMaterial({
    map: makeWoodTexture('#7a4a2a', '#3c2010', 21),
    roughness: 0.42, clearcoat: 0.7, clearcoatRoughness: 0.2,
  });
  topMat.map.repeat.set(0.25, 0.25);
  const topGeo = new THREE.ExtrudeGeometry(roundRectShape(5.75, 0.6), {
    depth: 0.3, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.05,
    bevelSegments: 3, curveSegments: 8,
  });
  topGeo.rotateX(-Math.PI / 2);
  topGeo.translate(0, -0.35, 0);
  const top = new THREE.Mesh(topGeo, topMat);
  top.castShadow = true;
  top.receiveShadow = true;
  scene.add(top);

  const legMat = new THREE.MeshStandardMaterial({
    map: makeWoodTexture('#5e3a20', '#2d190b', 5), roughness: 0.55,
  });
  const legH = -0.4 - GROUND_Y;
  const legGeo = new THREE.CylinderGeometry(0.3, 0.2, legH, 12);
  [[-4.9, -4.9], [4.9, -4.9], [-4.9, 4.9], [4.9, 4.9]].forEach(([x, z]) => {
    const leg = new THREE.Mesh(legGeo, legMat);
    leg.position.set(x, GROUND_Y + legH / 2, z);
    leg.castShadow = true;
    scene.add(leg);
  });
  // stretchers
  const strGeoX = new THREE.BoxGeometry(9.8, 0.25, 0.25);
  const strGeoZ = new THREE.BoxGeometry(0.25, 0.25, 9.8);
  [-4.9, 4.9].forEach((z) => {
    const s = new THREE.Mesh(strGeoX, legMat);
    s.position.set(0, -1.6, z);
    scene.add(s);
  });
  [-4.9, 4.9].forEach((x) => {
    const s = new THREE.Mesh(strGeoZ, legMat);
    s.position.set(x, -1.6, 0);
    scene.add(s);
  });

  // Two wooden garden chairs facing the table
  const chairMat = new THREE.MeshStandardMaterial({
    map: makeWoodTexture('#8a5a33', '#4a2c16', 12), roughness: 0.6,
  });
  const makeChair = () => {
    const g = new THREE.Group();
    const add = (w, h, d, x, y, z) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), chairMat);
      m.position.set(x, y, z);
      m.castShadow = true;
      g.add(m);
    };
    add(1.8, 0.25, 1.8, 0, -2.125, 0);          // seat
    add(1.8, 2.0, 0.22, 0, -1.0, -0.79);        // backrest
    [-0.75, 0.75].forEach((x) => [-0.75, 0.75].forEach((z) => add(0.2, 1.75, 0.2, x, -3.125, z)));
    return g;
  };
  const cl = makeChair();
  cl.position.set(-7.2, 0, 0);
  cl.rotation.y = Math.PI / 2;
  scene.add(cl);
  const cr = makeChair();
  cr.position.set(7.2, 0, 0);
  cr.rotation.y = -Math.PI / 2;
  scene.add(cr);
}

function buildBoard() {
  const boardGroup = new THREE.Group();
  scene.add(boardGroup);

  // Frame
  const frame = new THREE.Mesh(
    new THREE.BoxGeometry(9.1, 0.1, 9.1),
    new THREE.MeshPhysicalMaterial({
      map: makeWoodTexture('#5b3519', '#2a150a', 31), roughness: 0.4, clearcoat: 0.5,
    })
  );
  frame.position.y = BOARD_Y / 2;
  frame.receiveShadow = true;
  frame.castShadow = true;
  boardGroup.add(frame);

  // Squares
  const sqGeo = new THREE.BoxGeometry(1, 0.02, 1);
  const lightMat = new THREE.MeshStandardMaterial({
    map: makeWoodTexture('#ecd4a4', '#c49a62', 3), roughness: 0.5,
  });
  const darkMat = new THREE.MeshStandardMaterial({
    map: makeWoodTexture('#6e4329', '#3b2012', 9), roughness: 0.5,
  });
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const dark = (r + f) % 2 === 0;
      const m = new THREE.Mesh(sqGeo, dark ? darkMat : lightMat);
      m.position.set(f - 3.5, BOARD_Y + 0.01, 3.5 - r);
      m.receiveShadow = true;
      boardGroup.add(m);
    }
  }

  // Invisible hit-plane used for tap detection on the board
  boardHit = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false })
  );
  boardHit.position.y = BOARD_Y + 0.04;
  scene.add(boardHit);

  // Pieces + highlights
  pieceGroup = new THREE.Group();
  scene.add(pieceGroup);
  hlGroup = new THREE.Group();
  scene.add(hlGroup);

  hlSqGeo = new THREE.PlaneGeometry(0.96, 0.96);
  hlDotGeo = new THREE.CircleGeometry(0.16, 24);
  hlRingGeo = new THREE.RingGeometry(0.34, 0.46, 32);
  const hlMat = (color, opacity) =>
    new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2,
    });
  hlMats = {
    sel: hlMat(0xe8cf8f, 0.55),
    last: hlMat(0xfff176, 0.35),
    check: hlMat(0xe5484d, 0.6),
    dot: hlMat(0x1f8a64, 0.85),
    cap: hlMat(0x1f8a64, 0.85),
  };

  blobGeo = new THREE.CircleGeometry(0.42, 24).rotateX(-Math.PI / 2);
  blobMat = new THREE.MeshBasicMaterial({
    map: makeBlobTexture(), transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1,
  });

  const pieceMatWhite = new THREE.MeshPhysicalMaterial({
    map: makeWoodTexture('#efdcb0', '#c9a470', 41), roughness: 0.38,
    clearcoat: 0.6, clearcoatRoughness: 0.25, envMapIntensity: 0.9,
  });
  const pieceMatBlack = new THREE.MeshPhysicalMaterial({
    map: makeWoodTexture('#4a2c18', '#21120a', 57), roughness: 0.36,
    clearcoat: 0.7, clearcoatRoughness: 0.2, envMapIntensity: 0.9,
  });
  pieceMats = { w: pieceMatWhite, b: pieceMatBlack };
  for (const t of ['p', 'n', 'b', 'r', 'q', 'k']) pieceGeoms[t] = buildPieceGeometry(t);

  // Chess "pieces lie on the table" – board group already sits on table top (y=0)
  boardGroup.userData.isBoard = true;
}

/* ----- Square helpers ----- */
function sqPos(sq) {
  const f = FILES.indexOf(sq[0]);
  const r = parseInt(sq[1], 10) - 1;
  return new THREE.Vector3(f - 3.5, 0, 3.5 - r);
}

function sqFromXZ(x, z) {
  const f = Math.floor(x + 4);
  const r = Math.floor(4 - z);
  if (f < 0 || f > 7 || r < 0 || r > 7) return null;
  return FILES[f] + (r + 1);
}

/* ----- Pieces ----- */
function makeEntry(sq, piece) {
  const mesh = new THREE.Mesh(pieceGeoms[piece.type], pieceMats[piece.color]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  const p = sqPos(sq);
  mesh.position.set(p.x, BASE_Y, p.z);
  if (piece.type === 'n' && piece.color === 'b') mesh.rotation.y = Math.PI;
  mesh.userData.square = sq;
  const blob = new THREE.Mesh(blobGeo, blobMat);
  blob.position.y = 0.004;
  blob.raycast = () => {};
  blob.renderOrder = 1;
  mesh.add(blob);
  pieceGroup.add(mesh);
  const entry = { mesh, type: piece.type, color: piece.color, square: sq, blob };
  pieceMap.set(sq, entry);
  return entry;
}

function removeEntry(sq) {
  const e = pieceMap.get(sq);
  if (!e) return;
  pieceGroup.remove(e.mesh);
  pieceMap.delete(sq);
}

function clearAllPieces() {
  while (pieceGroup.children.length) pieceGroup.remove(pieceGroup.children[0]);
  pieceMap.clear();
}

function rebuildPieces() {
  clearAllPieces();
  const b = S.game.board();
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = b[r][c];
      if (p) makeEntry(FILES[c] + (8 - r), p);
    }
  }
}

/* Make the displayed pieces match the chess.js board (fixes promotions etc.) */
function reconcile() {
  const b = S.game.board();
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const sq = FILES[c] + (8 - r);
      const want = b[r][c];
      const cur = pieceMap.get(sq);
      if (!want) {
        if (cur) removeEntry(sq);
      } else if (!cur || cur.type !== want.type || cur.color !== want.color) {
        if (cur) removeEntry(sq);
        makeEntry(sq, want);
      }
    }
  }
}

/* ----- Tweens (tiny animation system) ----- */
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOut = (t) => 1 - Math.pow(1 - t, 3);

function tween(durSec, fn, delaySec = 0, done = null) {
  tweens.push({ t0: performance.now() + delaySec * 1000, dur: durSec * 1000, fn, done });
}

function updateTweens(now) {
  for (let i = tweens.length - 1; i >= 0; i--) {
    const tw = tweens[i];
    if (now < tw.t0) continue;
    const p = Math.min(1, (now - tw.t0) / tw.dur);
    tw.fn(p);
    if (p >= 1) {
      tweens.splice(i, 1);
      if (tw.done) tw.done();
    }
  }
}

function slideEntry(e, sq, dur, lift) {
  const from = e.mesh.position.clone();
  const to = sqPos(sq);
  tween(dur, (p) => {
    const k = easeInOut(p);
    e.mesh.position.x = from.x + (to.x - from.x) * k;
    e.mesh.position.z = from.z + (to.z - from.z) * k;
    e.mesh.position.y = BASE_Y + Math.sin(Math.PI * k) * lift;
  });
}

/* Captured piece is knocked over and slid off the board onto the table edge */
function knockOff(sq) {
  const e = pieceMap.get(sq);
  if (!e) return;
  pieceMap.delete(sq);
  e.mesh.userData.square = null;
  e.blob.visible = false;
  const dir = e.color === 'w' ? -1 : 1;           // white pieces go left, black right
  const startX = e.mesh.position.x;
  const startZ = e.mesh.position.z;
  const endX = dir * 5.3;
  const endZ = (Math.random() - 0.5) * 3.2;
  tween(0.75, (p) => {
    const k = easeOut(p);
    e.mesh.position.x = startX + (endX - startX) * k;
    e.mesh.position.z = startZ + (endZ - startZ) * k;
    e.mesh.position.y = BASE_Y + Math.sin(Math.min(1, p * 1.4) * Math.PI / 2) * 0.36 * p;
    e.mesh.rotation.z = -dir * k * (Math.PI / 2);
  });
}

/* ----- Highlights ----- */
function clearHL() {
  while (hlGroup.children.length) hlGroup.remove(hlGroup.children[0]);
}

function addHL(sq, geo, mat) {
  const m = new THREE.Mesh(geo, mat);
  m.rotation.x = -Math.PI / 2;
  const p = sqPos(sq);
  m.position.set(p.x, BOARD_Y + 0.03, p.z);
  m.renderOrder = 2;
  hlGroup.add(m);
}

function kingSquare(color) {
  const b = S.game.board();
  for (let r = 0; r < 8; r++)
    for (let c = 0; c < 8; c++) {
      const p = b[r][c];
      if (p && p.type === 'k' && p.color === color) return FILES[c] + (8 - r);
    }
  return null;
}

function updateHighlights() {
  clearHL();
  if (S.last) {
    addHL(S.last.from, hlSqGeo, hlMats.last);
    addHL(S.last.to, hlSqGeo, hlMats.last);
  }
  if (S.selected) addHL(S.selected, hlSqGeo, hlMats.sel);
  for (const t of S.targets) {
    if (S.game.get(t)) addHL(t, hlRingGeo, hlMats.cap);
    else addHL(t, hlDotGeo, hlMats.dot);
  }
  if (S.game.inCheck()) {
    const k = kingSquare(S.game.turn());
    if (k) addHL(k, hlSqGeo, hlMats.check);
  }
}

/* ==========================================================
   5. CAMERA
========================================================== */
const TARGET = new THREE.Vector3(0, 0, 0);

function sphericalPos(theta, phi, r, target = TARGET) {
  return new THREE.Vector3(
    target.x + r * Math.sin(phi) * Math.sin(theta),
    target.y + r * Math.cos(phi),
    target.z + r * Math.sin(phi) * Math.cos(theta)
  );
}

function defaultRadius() {
  const aspect = window.innerWidth / window.innerHeight;
  const t = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  return THREE.MathUtils.clamp(4.6 / (t * aspect), 9, 24);
}

/* Smoothly fly the camera to a new position / look target */
function flyCamera(destPos, destTarget, dur = 0.9) {
  const p0 = camera.position.clone();
  const t0 = controls.target.clone();
  camTween = { p0, p1: destPos, t0, t1: destTarget };
  tween(dur, (p) => {
    const k = easeInOut(p);
    camera.position.lerpVectors(p0, destPos, k);
    controls.target.lerpVectors(t0, destTarget, k);
  });
}

function resetCamera() {
  const theta = S.humanColor === 'b' ? Math.PI : 0;
  flyCamera(sphericalPos(theta, 1.1, defaultRadius(), TARGET), TARGET.clone());
}

function setView(phi, r) {
  const theta = S.humanColor === 'b' ? Math.PI : 0;
  flyCamera(sphericalPos(theta, phi, r, TARGET), TARGET.clone());
}

function zoom(factor) {
  const offset = camera.position.clone().sub(controls.target);
  const dist = THREE.MathUtils.clamp(offset.length() * factor, controls.minDistance, controls.maxDistance);
  const dest = controls.target.clone().add(offset.normalize().multiplyScalar(dist));
  flyCamera(dest, controls.target.clone(), 0.35);
}

/* ==========================================================
   6. TAP → SQUARE
========================================================== */
function pickSquare(clientX, clientY) {
  const ndc = new THREE.Vector2((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects([boardHit, pieceGroup], true);
  if (!hits.length) return null;
  const h = hits[0];
  if (h.object === boardHit) return sqFromXZ(h.point.x, h.point.z);
  return h.object.userData.square || null;
}

function handleTap(x, y) {
  if (!S.started || S.paused || S.gameOver || S.promo || S.aiPending) return;
  if (performance.now() < S.lockUntil) return;
  if (isAITurn()) return;

  const sq = pickSquare(x, y);
  if (!sq) {
    clearSelection();
    return;
  }
  const turn = S.game.turn();
  if (S.selected && S.targets.includes(sq)) {
    const from = S.selected;
    if (needsPromotion(from, sq)) {
      openPromo(from, sq);
      return;
    }
    humanMove(from, sq, undefined);
    return;
  }
  const piece = S.game.get(sq);
  if (piece && piece.color === turn) {
    select(sq);
    return;
  }
  clearSelection();
}

function select(sq) {
  S.selected = sq;
  S.targets = S.game.moves({ square: sq, verbose: true }).map((m) => m.to);
  updateHighlights();
}

function clearSelection() {
  if (!S.selected && !S.targets.length) return;
  S.selected = null;
  S.targets = [];
  updateHighlights();
}

function needsPromotion(from, to) {
  const p = S.game.get(from);
  return !!p && p.type === 'p' && (to[1] === '8' || to[1] === '1');
}

/* ==========================================================
   7. MOVES, ANIMATION, GAME FLOW
========================================================== */
function applyMove(from, to, promotion) {
  try {
    const m = S.game.move({ from, to, promotion });
    return m || null;
  } catch (e) {
    return null;
  }
}

function animateMove(m) {
  const dur = 0.55;
  const f = m.flags || '';
  // captures (normal or en passant)
  if (f.includes('e')) knockOff(m.to[0] + m.from[1]);
  else if (m.captured) knockOff(m.to);

  // castling: move the rook too
  if (f.includes('k') || f.includes('q')) {
    const rank = m.color === 'w' ? '1' : '8';
    const rf = f.includes('k') ? 'h' + rank : 'a' + rank;
    const rt = f.includes('k') ? 'f' + rank : 'd' + rank;
    const re = pieceMap.get(rf);
    if (re) {
      pieceMap.delete(rf);
      pieceMap.set(rt, re);
      re.square = rt;
      re.mesh.userData.square = rt;
      slideEntry(re, rt, dur, 0.15);
    }
  }

  const e = pieceMap.get(m.from);
  if (e) {
    pieceMap.delete(m.from);
    pieceMap.set(m.to, e);
    e.square = m.to;
    e.mesh.userData.square = m.to;
    slideEntry(e, m.to, dur, 0.3);
  }
  return dur;
}

function humanMove(from, to, promo) {
  const m = applyMove(from, to, promo);
  if (!m) return;
  afterMove(m);
}

function afterMove(m) {
  const dur = animateMove(m);
  S.last = m;
  S.selected = null;
  S.targets = [];
  S.lockUntil = performance.now() + dur * 1000;

  const isCastle = m.flags.includes('k') || m.flags.includes('q');
  const isCapture = !!m.captured || m.flags.includes('e');
  const inCheck = S.game.inCheck();
  const mate = S.game.isCheckmate();

  // Sounds: slide at the start, placement / impact at landing
  if (isCastle) {
    SFX.slide();
    setTimeout(SFX.place, dur * 1000 * 0.9);
  } else if (isCapture) {
    SFX.slide();
    setTimeout(SFX.capture, dur * 1000 * 0.85);
  } else {
    SFX.slide();
    setTimeout(SFX.place, dur * 1000 * 0.9);
  }
  if (mate) setTimeout(SFX.mate, dur * 1000 + 250);
  else if (inCheck) setTimeout(SFX.check, dur * 1000 + 250);

  if (inCheck && !mate) toast(S.game.turn() === 'w' ? 'White is in check' : 'Black is in check', false);

  setTimeout(() => {
    reconcile();
    updateHighlights();
  }, dur * 1000 + 15);

  updateHighlights();
  updateUI();

  if (S.game.isGameOver()) {
    setTimeout(finishGame, dur * 1000 + 500);
  } else if (isAITurn()) {
    scheduleAI(dur * 1000 + 350);
  }
}

function undo() {
  if (!S.started || S.paused || S.promo || S.aiPending) return;
  if (performance.now() < S.lockUntil) return;
  const hist = S.game.history();
  if (!hist.length) {
    toast('Nothing to undo');
    return;
  }
  let n = 1;
  if (S.mode === 'cpu') n = S.game.turn() === S.humanColor ? 2 : 1;
  n = Math.min(n, hist.length);
  for (let i = 0; i < n; i++) S.game.undo();
  const hv = S.game.history({ verbose: true });
  S.last = hv.length ? hv[hv.length - 1] : null;
  S.selected = null;
  S.targets = [];
  S.gameOver = false;
  $('gameOver').classList.add('hidden');
  rebuildPieces();
  updateHighlights();
  updateUI();
  toast('Move undone');
}

function newGame() {
  S.paused = false;
  S.game = new Chess();
  S.selected = null;
  S.targets = [];
  S.last = null;
  S.gameOver = false;
  S.promo = null;
  S.used = { w: 0, b: 0 };
  S.aiPending = false;
  S.aiNeeded = false;
  S.lockUntil = 0;
  tweens.length = 0;
  $('gameOver').classList.add('hidden');
  $('promoMenu').classList.add('hidden');
  $('pauseMenu').classList.add('hidden');
  rebuildPieces();
  clearHL();
  updateHighlights();
  updateUI();
  resetCamera();
  if (isAITurn()) scheduleAI(900);
  toast(S.mode === 'cpu' ? 'New game – good luck!' : 'New game – White starts');
}

function finishGame() {
  const g = S.game;
  S.gameOver = true;
  let title = 'Draw';
  let text = '';
  if (g.isCheckmate()) {
    const winner = g.turn() === 'w' ? 'b' : 'w';
    title = 'Checkmate';
    text = winnerText(winner);
  } else if (g.isStalemate()) {
    title = 'Stalemate';
    text = 'No legal moves – the game is a draw.';
  } else if (g.isThreefoldRepetition()) {
    text = 'Threefold repetition – draw.';
  } else if (g.isInsufficientMaterial()) {
    text = 'Insufficient material – draw.';
  } else {
    text = 'Draw by the fifty-move rule.';
  }
  showGameOver(title, text);
  updateUI();
}

function endOnTime(color) {
  S.gameOver = true;
  const winner = color === 'w' ? 'b' : 'w';
  showGameOver('Time is up', `${color === 'w' ? 'White' : 'Black'} ran out of time. ${winnerText(winner)}`);
  if (AU.ctx) bell(AU.ctx.currentTime, 660, 1.2, 0.25);
  updateUI();
}

function winnerText(winner) {
  if (S.mode === 'cpu') {
    return winner === S.humanColor ? 'You won – well played!' : 'The computer won this round.';
  }
  return (winner === 'w' ? 'White' : 'Black') + ' wins.';
}

function showGameOver(title, text) {
  $('goTitle').textContent = title;
  $('goText').textContent = text;
  setTimeout(() => $('gameOver').classList.remove('hidden'), 700);
}

/* ==========================================================
   8. COMPUTER OPPONENT (negamax + alpha-beta, iterative deepening)
========================================================== */
const SEARCH = { deadline: 0, aborted: false, nodes: 0 };

function aiColor() {
  return S.humanColor === 'w' ? 'b' : 'w';
}

function isAITurn() {
  return S.mode === 'cpu' && !S.game.isGameOver() && S.game.turn() === aiColor();
}

function scheduleAI(delayMs) {
  if (S.paused) {
    S.aiNeeded = true;
    return;
  }
  S.aiPending = true;
  toast('Computer is thinking…');
  updateUI();
  setTimeout(runAI, delayMs);
}

function runAI() {
  S.aiPending = false;
  if (S.paused) {
    S.aiNeeded = true;
    return;
  }
  if (!S.started || S.gameOver || !isAITurn()) {
    updateUI();
    return;
  }
  const mv = chooseAIMove();
  if (!mv) {
    updateUI();
    return;
  }
  const m = applyMove(mv.from, mv.to, mv.promotion);
  if (m) afterMove(m);
  else updateUI();
}

function evaluate() {
  const b = S.game.board();
  let s = 0;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = b[r][f];
      if (!p) continue;
      const sign = p.color === 'w' ? 1 : -1;
      const rankIdx = 7 - r;                       // 0 = rank 1
      const adv = p.color === 'w' ? rankIdx : 7 - rankIdx;
      const cd = Math.abs(f - 3.5) + Math.abs(r - 3.5);
      let bonus = 0;
      if (p.type === 'p') {
        bonus = adv * 6;
        if ((f === 3 || f === 4) && (rankIdx === 3 || rankIdx === 4)) bonus += 12;
      } else if (p.type === 'n') {
        bonus = (7 - cd) * 4;
      } else if (p.type === 'b') {
        bonus = (7 - cd) * 2;
      } else if (p.type === 'k') {
        const home = p.color === 'w' ? rankIdx === 0 : rankIdx === 7;
        if (home && (f <= 2 || f >= 5)) bonus = 20;
      }
      s += sign * (VALUE[p.type] + bonus);
    }
  }
  return S.game.turn() === 'w' ? s : -s;
}

function orderMoves(moves) {
  return moves
    .map((m) => {
      let score = 0;
      if (m.captured) score += VALUE[m.captured] * 10 - VALUE[m.piece] / 10;
      if (m.promotion) score += 900;
      return { m, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.m);
}

function negamax(depth, alpha, beta, ply) {
  if (SEARCH.aborted) return 0;
  if ((++SEARCH.nodes & 127) === 0 && performance.now() > SEARCH.deadline) {
    SEARCH.aborted = true;
    return 0;
  }
  const game = S.game;
  if (depth <= 0) {
    // quiet check extension (so the engine sees mates)
    if (!game.inCheck() || ply > 8) return evaluate();
    depth = 1;
  }
  const moves = game.moves({ verbose: true });
  if (!moves.length) {
    return game.inCheck() ? -(MATE - ply) : 0;
  }
  let best = -INF;
  for (const m of orderMoves(moves)) {
    game.move({ from: m.from, to: m.to, promotion: m.promotion });
    const score = -negamax(depth - 1, -beta, -alpha, ply + 1);
    game.undo();
    if (SEARCH.aborted) return 0;
    if (score > best) best = score;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

function chooseAIMove() {
  const moves = S.game.moves({ verbose: true });
  if (!moves.length) return null;
  const diff = S.difficulty;

  // Easy: sometimes plays a random legal move (makes it beatable)
  if (diff === 'easy' && Math.random() < 0.3) {
    const m = moves[Math.floor(Math.random() * moves.length)];
    return { from: m.from, to: m.to, promotion: m.promotion };
  }

  const cfg = {
    easy: { depth: 2, time: 350 },
    medium: { depth: 3, time: 1000 },
    hard: { depth: 4, time: 2400 },
  }[diff] || { depth: 3, time: 1000 };

  SEARCH.deadline = performance.now() + cfg.time;
  SEARCH.nodes = 0;
  let ordered = orderMoves(moves);
  let best = ordered[0];

  for (let d = 1; d <= cfg.depth; d++) {
    SEARCH.aborted = false;
    let alpha = -INF;
    let localBest = null;
    let localScore = -INF;
    for (const m of ordered) {
      S.game.move({ from: m.from, to: m.to, promotion: m.promotion });
      const score = -negamax(d - 1, -INF, -alpha, 1);
      S.game.undo();
      if (SEARCH.aborted) break;
      if (score > localScore) {
        localScore = score;
        localBest = m;
      }
      if (score > alpha) alpha = score;
    }
    if (SEARCH.aborted) break;           // keep the result of the last full depth
    if (localBest) {
      best = localBest;
      ordered = [localBest, ...ordered.filter((x) => x !== localBest)];
    }
    if (performance.now() > SEARCH.deadline) break;
  }
  return { from: best.from, to: best.to, promotion: best.promotion };
}

/* ==========================================================
   9. UI
========================================================== */
function toast(msg, warn = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show' + (warn ? ' warn' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 1800);
}

function fmtTime(sec) {
  sec = Math.max(0, Math.ceil(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function updateClocks() {
  const turn = S.game ? S.game.turn() : 'w';
  for (const c of ['w', 'b']) {
    const el = $(c === 'w' ? 'timeW' : 'timeB');
    const box = $(c === 'w' ? 'clockW' : 'clockB');
    let val, low = false;
    if (S.limitMin > 0) {
      const rem = S.limitMin * 60 - S.used[c];
      val = fmtTime(rem);
      low = rem < 30;
    } else {
      val = fmtTime(S.used[c]);
    }
    el.textContent = val;
    box.classList.toggle('active', !S.gameOver && turn === c && S.started);
    box.classList.toggle('low', low);
  }
}

function renderHistory() {
  const hist = S.game.history();
  const ol = $('moveList');
  ol.innerHTML = '';
  for (let i = 0; i < hist.length; i += 2) {
    const li = document.createElement('li');
    li.textContent = `${hist[i]}  ${hist[i + 1] || ''}`;
    if (i >= hist.length - 2) li.classList.add('last');
    ol.appendChild(li);
  }
  ol.scrollTop = ol.scrollHeight;
}

function updateUI() {
  if (!S.game) return;
  const turn = S.game.turn();
  $('turnDot').className = 'dot ' + (turn === 'w' ? 'white' : 'black');
  let txt = (turn === 'w' ? 'White' : 'Black') + ' to move';
  if (S.gameOver) txt = 'Game over';
  else if (S.aiPending) txt = 'Computer is thinking…';
  else if (S.game.inCheck()) txt += ' · Check';
  $('turnText').textContent = txt;
  renderHistory();
  updateClocks();
  $('undoBtn').disabled = !S.game.history().length;
  $('soundBtn').textContent = S.soundOn ? '🔊' : '🔇';
  $('pauseSoundBtn').textContent = 'Sound: ' + (S.soundOn ? 'On' : 'Off');
}

function toggleSound() {
  S.soundOn = !S.soundOn;
  setMasterGain();
  updateUI();
}

function openPromo(from, to) {
  S.promo = { from, to };
  $('promoMenu').classList.remove('hidden');
}

function pauseGame() {
  if (!S.started || S.gameOver) return;
  S.paused = true;
  $('pauseMenu').classList.remove('hidden');
}

function resumeGame() {
  S.paused = false;
  $('pauseMenu').classList.add('hidden');
  if (S.aiNeeded) {
    S.aiNeeded = false;
    scheduleAI(300);
  }
  updateUI();
}

function toMenu() {
  S.started = false;
  S.paused = false;
  S.aiNeeded = false;
  $('pauseMenu').classList.add('hidden');
  $('gameOver').classList.add('hidden');
  $('promoMenu').classList.add('hidden');
  ['topbar', 'bottombar', 'clocks', 'historyPanel'].forEach((id) => $(id).classList.add('hidden'));
  $('startScreen').classList.remove('hidden');
}

function readSeg(group) {
  const b = document.querySelector(`.seg[data-group="${group}"] .seg-btn.active`);
  return b ? b.dataset.value : null;
}

function startGame() {
  S.mode = readSeg('mode') || 'cpu';
  S.difficulty = readSeg('difficulty') || 'medium';
  S.humanColor = readSeg('color') || 'w';
  S.limitMin = parseInt(readSeg('time') || '10', 10);

  initAudio();                       // first user gesture -> audio allowed
  if (AU.ctx && AU.ctx.state === 'suspended') AU.ctx.resume();

  $('startScreen').classList.add('hidden');
  ['topbar', 'bottombar', 'clocks', 'historyPanel'].forEach((id) => $(id).classList.remove('hidden'));
  S.started = true;
  newGame();
}

function wireUI() {
  // Segmented option groups
  document.querySelectorAll('.seg').forEach((group) => {
    group.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      group.querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      if (group.dataset.group === 'mode') {
        $('difficultyField').style.display = b.dataset.value === 'pvp' ? 'none' : 'flex';
      }
    });
  });

  $('startBtn').addEventListener('click', startGame);
  $('menuBtn').addEventListener('click', pauseGame);
  $('resumeBtn').addEventListener('click', resumeGame);
  $('pauseNewBtn').addEventListener('click', newGame);
  $('pauseUndoBtn').addEventListener('click', () => {
    resumeGame();
    undo();
  });
  $('pauseQuitBtn').addEventListener('click', toMenu);
  $('pauseSoundBtn').addEventListener('click', toggleSound);
  $('soundBtn').addEventListener('click', toggleSound);
  $('volume').addEventListener('input', (e) => {
    S.volume = parseInt(e.target.value, 10) / 100;
    setMasterGain();
  });
  $('undoBtn').addEventListener('click', undo);
  $('newBtn').addEventListener('click', newGame);
  $('camBtn').addEventListener('click', resetCamera);
  $('zoomIn').addEventListener('click', () => zoom(0.8));
  $('zoomOut').addEventListener('click', () => zoom(1.25));
  $('topView').addEventListener('click', () => setView(0.05, 12));
  $('lowView').addEventListener('click', () => setView(1.4, 9));
  $('goNewBtn').addEventListener('click', newGame);
  $('goUndoBtn').addEventListener('click', undo);
  $('histToggle').addEventListener('click', (e) => {
    const h = $('historyPanel');
    h.classList.toggle('collapsed');
    e.target.textContent = h.classList.contains('collapsed') ? '+' : '–';
  });

  document.querySelectorAll('.promo-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!S.promo) return;
      const { from, to } = S.promo;
      S.promo = null;
      $('promoMenu').classList.add('hidden');
      humanMove(from, to, btn.dataset.piece);
    });
  });
  $('promoMenu').addEventListener('click', (e) => {
    if (e.target === $('promoMenu')) {
      S.promo = null;
      $('promoMenu').classList.add('hidden');
      clearSelection();
    }
  });

  // Tap detection (separates taps from camera drags / pinches)
  const tap = { x: 0, y: 0, t: 0, active: 0, multi: false, moved: false, live: false };
  canvas.addEventListener('pointerdown', (e) => {
    tap.active++;
    if (tap.active === 1) {
      tap.x = e.clientX;
      tap.y = e.clientY;
      tap.t = performance.now();
      tap.multi = false;
      tap.moved = false;
      tap.live = true;
      camTween = null;               // user takes control of the camera
    } else {
      tap.multi = true;
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (tap.live && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 12) tap.moved = true;
  });
  const endPointer = (e) => {
    tap.active = Math.max(0, tap.active - 1);
    if (tap.active === 0 && tap.live) {
      tap.live = false;
      const quick = performance.now() - tap.t < 450;
      if (!tap.multi && !tap.moved && quick) handleTap(e.clientX, e.clientY);
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', () => {
    tap.active = 0;
    tap.live = false;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && S.started && !S.gameOver) pauseGame();
  });
}

/* ==========================================================
   10. INIT + RENDER LOOP
========================================================== */
function initRenderer() {
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  canvas = renderer.domElement;
  $('scene').appendChild(canvas);
}

function initScene() {
  scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xcde6ef, 60, 260);

  camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 400);

  // Sky + image-based reflections (realistic reflections on wood and pieces)
  scene.add(makeSky());
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.add(makeSky());
  scene.environment = pmrem.fromScene(envScene, 0.02, 0.1, 1000).texture;
  pmrem.dispose();

  // Lights: soft sky fill + warm sun with shadows
  scene.add(new THREE.HemisphereLight(0xcfe9ff, 0x4c6b35, 0.7));
  const sun = new THREE.DirectionalLight(0xfff0d6, 2.2);
  sun.position.copy(SUN);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  const sc = sun.shadow.camera;
  sc.left = -8; sc.right = 8; sc.top = 8; sc.bottom = -8;
  sc.near = 1; sc.far = 45;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.03;
  sun.target.position.set(0, -1, 0);
  scene.add(sun);
  scene.add(sun.target);

  buildEnvironment();
  buildTableAndChairs();
  buildBoard();

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 0.8;
  controls.minDistance = 4;
  controls.maxDistance = 26;
  controls.minPolarAngle = 0.04;          // top-down
  controls.maxPolarAngle = 1.5;           // low angle, never below the ground
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_ROTATE };
  controls.target.copy(TARGET);
  camera.position.copy(sphericalPos(0, 1.1, defaultRadius(), TARGET));
  controls.addEventListener('start', () => { camTween = null; });
  controls.update();

  window.addEventListener('resize', () => {
    renderer.setSize(window.innerWidth, window.innerHeight);
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
  });
}

function startLoop() {
  let last = performance.now();
  const frame = (now) => {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    updateTweens(now);
    ocean.material.uniforms.uTime.value = now / 1000;
    cloudGroup.rotation.y += dt * 0.006;

    // Chess clock
    if (S.started && !S.paused && !S.gameOver && !S.promo && S.game) {
      const turn = S.game.turn();
      S.used[turn] += dt;
      S.clockTimer += dt;
      if (S.limitMin > 0 && S.used[turn] >= S.limitMin * 60) {
        S.used[turn] = S.limitMin * 60;
        endOnTime(turn);
      }
      if (S.clockTimer > 0.25) {
        S.clockTimer = 0;
        updateClocks();
      }
    }

    controls.update();
    renderer.render(scene, camera);
  };
  requestAnimationFrame(frame);
}

async function init() {
  const bar = $('loaderBar');
  const step = (p) => (bar.style.width = p + '%');
  try {
    step(10);
    initRenderer();
    step(35);
    initScene();
    step(80);
    S.game = new Chess();
    wireUI();
    startLoop();
    step(100);
    await new Promise((r) => setTimeout(r, 250));
    $('loader').classList.add('fade');
    setTimeout(() => $('loader').classList.add('hidden'), 650);
    $('startScreen').classList.remove('hidden');
  } catch (err) {
    console.error(err);
    document.querySelector('.loader-sub').textContent =
      'Could not load the 3D engine. Check your internet connection and reload.';
  }
}

init();
