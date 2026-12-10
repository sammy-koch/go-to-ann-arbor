import * as THREE from 'three/webgpu';
import { attribute, texture, uv, vec2, float, floor, mod } from 'three/tsl';
import { groundHeight, waterLevel, riverDepth } from './terrain.js';
import { polygonContains } from './building-collision.js';
import { TIER, XBOX, TOUCH_DEVICE } from './device-tier.js';

// Lamp: the paintball marker (PAINTBALL.md). The player on foot carries one: Tab draws it and slings it on their back
// again, Q held aims it over the shoulder, a click fires one ball, Z reloads. Each ball is a real projectile, flying at
// 90 m/s with a quarter of gravity's pull, stepped each frame against the people, the cars, the buildings and what
// stands on the street, and the ground; where it hits it leaves a splat of its colour that fades away after about
// 24 s on every device. A person hit topples over (the ragdoll), gets up, says something about it and hurries off;
// the people near scatter; a car's driver honks. Every person hit is one count of disorderly conduct (wanted.js
// `paintball`), two stars at once and more as it goes on; paint on anything else brings no police at all.
// School friendly: paint, not wounds; nobody is hurt and nobody stays down.
// Not yet: a controller, phones (no gun is offered on a touch device), player 2, riding with it.

// the marker's numbers
const SPEED = 90; // m/s at the muzzle
const GRAVITY = 9.8 * 0.25; // a minimal drop
const RANGE = 120, LIFE = 2; // m, s: gone past either
const COOLDOWN = 0.16; // s between shots: about six a second
const HOPPER = 20; // balls a load, the spares unlimited
const RELOAD = 1.5; // s
const SPREAD_AIM = 0.4 * Math.PI / 180, SPREAD_HIP = 1.5 * Math.PI / 180;
const MAX_BALLS = 30;
// the paint: Michigan maize, blue, hot pink, lime, orange, purple, cyan
const PALETTE = [0xffcb05, 0x1e6bff, 0xff2fa0, 0x7cff3a, 0xff7a12, 0x9b3dff, 0x16e0ff];
// a splat at full colour, then fading, then gone; and how many at once (the oldest fades early past it)
const SPLAT_HOLD = 20, SPLAT_FADE = 4;
const SPLAT_CAP = XBOX || TIER.name === 'phone' ? 60 : 200;
const DROPS = 160;
// what a person hit says, once up again
const SHOUTS = ['Hey!', 'Not cool!', 'Ow, paint!', 'My shirt!', 'Seriously?', 'Hey, watch it!'];
// looking at people (walkers' 45 m, as the bumping grid) and hearing them
const PEOPLE_NEAR = 45;

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _q = new THREE.Quaternion(), _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4(), _s = new THREE.Vector3(), _up = new THREE.Vector3(0, 0, 1), _qs = new THREE.Quaternion();
const angleTo = (from, to) => Math.atan2(Math.sin(to - from), Math.cos(to - from));

// ---- the splat shapes: four irregular blobs with droplets on one 2x2 atlas (white, the colour is the instance's) ----
function splatAtlas() {
  const N = 256, c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d');
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  g.fillStyle = '#fff';
  for (let t = 0; t < 4; t++) {
    const ox = (t % 2) * N / 2 + N / 4, oy = Math.floor(t / 2) * N / 2 + N / 4, R = N / 4;
    // the blob: a wobbly ring of points round the middle
    const n = 14 + Math.floor(rnd() * 6), base = R * (0.42 + rnd() * 0.08);
    g.beginPath();
    for (let i = 0; i <= n; i++) {
      const a = (i % n) / n * Math.PI * 2, r = base * (0.75 + rnd() * 0.45);
      const x = ox + Math.cos(a) * r, y = oy + Math.sin(a) * r;
      if (i === 0) g.moveTo(x, y); else g.quadraticCurveTo(ox + Math.cos(a - Math.PI / n) * r * 1.15, oy + Math.sin(a - Math.PI / n) * r * 1.15, x, y);
    }
    g.fill();
    // streaks thrown out and droplets round it
    for (let i = 0; i < 6; i++) {
      const a = rnd() * Math.PI * 2, l = base * (0.9 + rnd() * 0.55), w = 2 + rnd() * 4;
      g.beginPath(); g.ellipse(ox + Math.cos(a) * l * 0.7, oy + Math.sin(a) * l * 0.7, l * 0.35, w, a, 0, Math.PI * 2); g.fill();
    }
    for (let i = 0; i < 12; i++) {
      const a = rnd() * Math.PI * 2, l = base * (1.05 + rnd() * 0.75), r = 1.2 + rnd() * 3.5;
      if (l + r > R - 2) continue;
      g.beginPath(); g.arc(ox + Math.cos(a) * l, oy + Math.sin(a) * l, r, 0, Math.PI * 2); g.fill();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true;
  return tex;
}

// ---- the marker: a body, a barrel, the hopper on top and the CO2 tank behind, in bright toy colours. Its grip (held in
// the right hand) is at the origin, +z forward, the muzzle at MUZZLE ----
const MUZZLE = new THREE.Vector3(0, 0.075, 0.5);
function buildMarker() {
  const g = new THREE.Group();
  g.name = 'PaintballMarker';
  const mat = (color, rough = 0.5, metal = 0) => new THREE.MeshStandardNodeMaterial({ color, roughness: rough, metalness: metal });
  const body = mat(0x1e6bff, 0.4), orange = mat(0xff7a12, 0.45), dark = mat(0x22252b, 0.6, 0.2), steel = mat(0xc7ccd3, 0.3, 0.8);
  const hopperMat = new THREE.MeshStandardNodeMaterial({ color: 0xffcb05, roughness: 0.2, transparent: true, opacity: 0.85 });
  const part = (geo, m, x, y, z, rx = 0) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.rotation.x = rx; o.castShadow = true; g.add(o); return o; };
  part(new THREE.BoxGeometry(0.05, 0.085, 0.3), body, 0, 0.075, 0.08); // the body
  part(new THREE.BoxGeometry(0.035, 0.1, 0.045), dark, 0, 0.0, 0.0, -0.25); // the grip
  part(new THREE.BoxGeometry(0.03, 0.03, 0.05), orange, 0, 0.025, 0.06); // the trigger guard
  part(new THREE.CylinderGeometry(0.016, 0.016, 0.3, 10), dark, 0, 0.075, 0.36, Math.PI / 2); // the barrel
  part(new THREE.CylinderGeometry(0.021, 0.021, 0.03, 10), orange, 0, 0.075, 0.5, Math.PI / 2); // the barrel's tip
  const hop = part(new THREE.SphereGeometry(0.06, 12, 8), hopperMat, 0, 0.165, 0.07); // the hopper
  hop.scale.set(0.85, 0.8, 1.15);
  part(new THREE.CylinderGeometry(0.018, 0.018, 0.06, 8), dark, 0, 0.13, 0.12); // the feed neck
  part(new THREE.CylinderGeometry(0.03, 0.03, 0.2, 12), steel, 0, 0.035, -0.15, Math.PI / 2); // the CO2 tank
  part(new THREE.BoxGeometry(0.04, 0.05, 0.05), orange, 0, 0.11, -0.04); // the rear sight block
  g.userData.hopper = hop;
  return g;
}

function createPaintball({ scene, cm, cameraSystem, traffic, audio, canvas, isMapOpen = () => false, log = () => {}, onHintsChange = () => {} }) {
  // (made again with a change of the code: the last one's let go of)
  for (const old of scene.children.filter((c) => c.name?.startsWith('Paintball'))) { scene.remove(old); old.traverse?.((o) => { o.geometry?.dispose(); o.material?.dispose?.(); }); }
  const enabled = !TOUCH_DEVICE;

  // ---- what's drawn ----
  const marker = buildMarker();
  marker.visible = false;
  scene.add(marker);

  const ballMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
  const balls = new THREE.InstancedMesh(new THREE.SphereGeometry(0.017, 8, 6), ballMat, MAX_BALLS);
  balls.name = 'PaintballBalls';
  balls.frustumCulled = false;
  balls.count = 0;
  const col = new THREE.Color();
  for (let i = 0; i < MAX_BALLS; i++) balls.setColorAt(i, col.set(0xffffff));
  scene.add(balls);
  const flying = Array.from({ length: MAX_BALLS }, () => ({ live: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, t: 0, d: 0, hex: 0 }));

  const dropMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
  const drops = new THREE.InstancedMesh(new THREE.SphereGeometry(0.012, 6, 4), dropMat, DROPS);
  drops.name = 'PaintballDrops';
  drops.frustumCulled = false;
  drops.count = 0;
  for (let i = 0; i < DROPS; i++) drops.setColorAt(i, col.set(0xffffff));
  scene.add(drops);
  const droplets = Array.from({ length: DROPS }, () => ({ live: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, t: 0, hex: 0 }));
  let dropCursor = 0;

  // the splats: one instanced quad each, the atlas's tile and the fade per instance (aSplat: tile, alpha)
  const atlas = splatAtlas();
  const splatGeo = new THREE.PlaneGeometry(1, 1);
  const splatData = new THREE.InstancedBufferAttribute(new Float32Array(SPLAT_CAP * 2), 2);
  splatGeo.setAttribute('aSplat', splatData);
  const aSplat = attribute('aSplat', 'vec2');
  const tile = aSplat.x;
  const tileUv = uv().mul(0.5).add(vec2(mod(tile, float(2)), floor(tile.div(2))).mul(0.5));
  const splatMat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0, transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, side: THREE.DoubleSide });
  splatMat.opacityNode = texture(atlas, tileUv).a.mul(aSplat.y);
  splatMat.alphaTest = 0.02;
  const splatMesh = new THREE.InstancedMesh(splatGeo, splatMat, SPLAT_CAP);
  splatMesh.name = 'PaintballSplats';
  splatMesh.frustumCulled = false;
  splatMesh.count = 0;
  splatMesh.renderOrder = 2;
  for (let i = 0; i < SPLAT_CAP; i++) splatMesh.setColorAt(i, col.set(0xffffff));
  scene.add(splatMesh);
  // each splat (in splatMesh's order: one taken away swaps the last into its place)
  const splats = [];

  // the crosshair, the shouts over people's heads
  const ui = document.createElement('div');
  ui.id = 'paintball-ui';
  ui.innerHTML = '<div class="pb-cross" hidden><i></i><b class="t"></b><b class="r"></b><b class="b"></b><b class="l"></b></div>';
  document.getElementById('paintball-ui')?.remove();
  document.body.appendChild(ui);
  const cross = ui.querySelector('.pb-cross');
  if (!document.getElementById('paintball-css')) {
    const css = document.createElement('style');
    css.id = 'paintball-css';
    css.textContent = `
#paintball-ui { position: fixed; inset: 0; pointer-events: none; z-index: 5; }
#paintball-ui .pb-cross { position: absolute; left: 50%; top: 50%; width: 0; height: 0; --g: 10px; }
#paintball-ui .pb-cross[hidden] { display: none; }
#paintball-ui .pb-cross i { position: absolute; left: -2px; top: -2px; width: 4px; height: 4px; border-radius: 50%; background: #fff; box-shadow: 0 0 2px rgba(0,0,0,.8); }
#paintball-ui .pb-cross b { position: absolute; background: #fff; box-shadow: 0 0 2px rgba(0,0,0,.8); }
#paintball-ui .pb-cross .t, #paintball-ui .pb-cross .b { left: -1px; width: 2px; height: 7px; }
#paintball-ui .pb-cross .l, #paintball-ui .pb-cross .r { top: -1px; height: 2px; width: 7px; }
#paintball-ui .pb-cross .t { top: calc(-1 * var(--g) - 7px); } #paintball-ui .pb-cross .b { top: var(--g); }
#paintball-ui .pb-cross .l { left: calc(-1 * var(--g) - 7px); } #paintball-ui .pb-cross .r { left: var(--g); }
#paintball-ui .pb-say { position: absolute; transform: translate(-50%, -100%); padding: 4px 9px; border-radius: 12px; background: #fff;
  color: #14171c; font: 600 13px/1.2 system-ui, sans-serif; white-space: nowrap; box-shadow: 0 2px 6px rgba(0,0,0,.35); opacity: 0; transition: opacity .2s; }
#paintball-ui .pb-say::after { content: ''; position: absolute; left: 50%; bottom: -5px; margin-left: -5px; border: 5px solid transparent; border-bottom: 0; border-top-color: #fff; }
#paintball-ui .pb-say.on { opacity: 1; }`;
    document.head.appendChild(css);
  }
  const bubbles = [];

  // ---- state ----
  const S = {
    drawn: false, // in hand (else slung on the back)
    qHeld: false, aiming: false, blend: 0, // Q held; aiming now (Q held where it's allowed); the camera's ease into it
    yaw: 0, pitch: 0, // the aim
    hopper: HOPPER, reloadUntil: 0, nextShot: 0, recoil: 0, bloom: 0,
    pending: null, // a hip shot waiting while the player turns to face it
    turnUntil: 0, turnTo: null,
    locked: false, // pointer lock while aiming (else pointer moves read without it)
    press: null, // a click being made on the canvas: { moved }
    scatterAt: -Infinity, clock: 0,
    lastHit: new WeakMap() // person (or rider's vehicle) -> when last hit: a burst on one person is one count
  };
  const aimState = { active: false, yaw: 0, pitch: 0, turnTo: null };
  const camAim = { blend: 0, yaw: 0, pitch: 0 };

  const person = () => cm.entities.person;
  // where the marker may be out: on foot, walking, in nothing and doing nothing else
  function allowed() {
    if (!enabled || cm.activeMode !== 'person') return false;
    const p = person();
    return !(p.riding || p.swimming || p.sitting || p.golf || p.fishing || p.swing || p.onBus || p.chute || p.fallen);
  }

  function draw(on) {
    if (on === S.drawn) return;
    S.drawn = on;
    if (!on) stopAim();
    log(`[paintball] marker ${on ? 'drawn' : 'holstered'}`);
    onHintsChange();
  }
  function startAim() {
    if (S.aiming || !S.drawn || !allowed() || isMapOpen()) return;
    const p = person();
    S.aiming = true;
    // from where the camera looks now
    S.yaw = p.heading + (cameraSystem.orbitYawOffset || 0);
    S.pitch = 0;
    S.pending = null;
    cameraSystem.orbitYawOffset = 0;
    try {
      const r = canvas.requestPointerLock?.();
      if (r?.catch) r.catch(() => {});
    } catch { /* (no pointer lock here: the pointer's own moves aim) */ }
  }
  function stopAim() {
    if (!S.aiming) return;
    S.aiming = false;
    // the follow camera behind them as they face, where the aim was
    cameraSystem.orbitYawOffset = angleTo(person().heading, S.yaw);
    if (document.pointerLockElement === canvas) document.exitPointerLock?.();
  }
  function reload() {
    if (!S.drawn || S.reloadUntil > S.clock || S.hopper >= HOPPER) return;
    S.reloadUntil = S.clock + RELOAD;
    sound('rattle');
    log('[paintball] reloading');
  }

  // ---- input: Tab, Q, Z; a click (a press that hardly moves) fires; moves while aiming aim ----
  const typing = (e) => { const t = e.target; return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)); };
  const onKeyDown = (e) => {
    if (!e.isTrusted || typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'Tab') {
      if (!enabled || cm.activeMode !== 'person') return;
      e.preventDefault(); // (not the page's focus moving on)
      if (e.repeat || isMapOpen()) return;
      if (S.drawn) draw(false); else if (allowed()) draw(true);
    } else if (e.code === 'KeyQ') {
      if (e.repeat) return;
      S.qHeld = true;
      startAim();
    } else if (e.code === 'KeyZ') {
      if (!e.repeat && allowed() && !isMapOpen()) reload();
    }
  };
  const onKeyUp = (e) => { if (e.code === 'KeyQ') { S.qHeld = false; stopAim(); } };
  const onBlur = () => { S.qHeld = false; stopAim(); S.press = null; };
  const AIM_RATE = 0.0032; // rad a pixel
  const onPointerMove = (e) => {
    if (S.press) S.press.moved += Math.abs(e.movementX || 0) + Math.abs(e.movementY || 0);
    if (!S.aiming) return;
    const dx = e.movementX || 0, dy = e.movementY || 0;
    S.yaw -= dx * AIM_RATE;
    S.pitch = Math.max(-0.75, Math.min(0.8, S.pitch - dy * AIM_RATE));
  };
  const onPointerDown = (e) => {
    if (e.button !== 0 || !S.drawn) return;
    S.press = { moved: 0, x: e.clientX, y: e.clientY };
  };
  const onPointerUp = (e) => {
    const pr = S.press;
    S.press = null;
    if (!pr || e.button !== 0) return;
    // (unlocked, the pointer's own travel too: a drag orbits, a click fires)
    const moved = Math.max(pr.moved, Math.hypot(e.clientX - pr.x, e.clientY - pr.y));
    if (moved < 8) trigger();
  };
  const onLockChange = () => { S.locked = document.pointerLockElement === canvas; };
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  window.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointerlockchange', onLockChange);

  // ---- sound: made here from noise and tones, heard softer the farther off ----
  let noise = null;
  function sound(kind, at = null, loud = 1) {
    if (!audio?.ready || !audio.enabled || !audio.context || audio.context.state !== 'running' || document.hidden) return;
    const ctx = audio.context, out = audio.mix || ctx.destination, now = ctx.currentTime;
    let level = loud;
    if (at) {
      const L = audio.listener || cameraSystem.camera.position;
      const d = Math.hypot(at.x - L.x, at.y - L.y, at.z - L.z);
      if (d > 90) return;
      level *= 1 / (1 + d / 7);
    }
    if (!noise) {
      noise = ctx.createBuffer(1, ctx.sampleRate * 0.5, ctx.sampleRate);
      const ch = noise.getChannelData(0);
      for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
    }
    const g = ctx.createGain();
    g.connect(out);
    const burst = (start, dur, f, q, vol, type = 'bandpass') => {
      const src = ctx.createBufferSource(); src.buffer = noise;
      const bf = ctx.createBiquadFilter(); bf.type = type; bf.frequency.value = f; bf.Q.value = q;
      const e = ctx.createGain(); e.gain.setValueAtTime(vol, start); e.gain.exponentialRampToValueAtTime(0.001, start + dur);
      src.connect(bf).connect(e).connect(g); src.start(start, Math.random() * 0.3); src.stop(start + dur + 0.02);
    };
    if (kind === 'thup') {
      // a short pneumatic thup: a puff of air and a low knock
      g.gain.value = 0.5 * level;
      burst(now, 0.07, 900, 0.8, 1);
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(190, now); o.frequency.exponentialRampToValueAtTime(70, now + 0.06);
      const e = ctx.createGain(); e.gain.setValueAtTime(0.8, now); e.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      o.connect(e).connect(g); o.start(now); o.stop(now + 0.1);
    } else if (kind === 'splat') {
      // a wet splat
      g.gain.value = 0.55 * level;
      burst(now, 0.12, 1300 + Math.random() * 500, 1.2, 1);
      burst(now + 0.01, 0.18, 420, 0.7, 0.7, 'lowpass');
    } else if (kind === 'rattle') {
      // the hopper shaken: a run of little clicks
      g.gain.value = 0.35 * level;
      for (let i = 0; i < 9; i++) burst(now + i * 0.07 + Math.random() * 0.03, 0.03, 2500 + Math.random() * 1500, 3, 0.8);
    }
    setTimeout(() => g.disconnect(), 1500);
  }

  // ---- what a ball meets: the first thing along a step of its flight ----
  // `exact`: the point and normal are on the thing as drawn (a person's limb, a car's panel, a hydrant), and `bone`, `lp`,
  // `ln` where on it in its own frame (a person's bone's bind pose, a car's body), for the splat to stay there
  const hit = { t: 1, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, kind: '', ref: null, exact: false, bone: -1, size: 1,
    lp: new THREE.Vector3(), ln: new THREE.Vector3() };
  const near = [];
  let traceId = 0;
  function ground(x, z, y) { return cm.getGroundHeight(x, z, 'person', y); }
  // (x, y, z) inside collider c (buildings, walls, poles, trees' trunks, parked cars...)
  function inside(c, x, y, z) {
    if (y >= c.maxY || y <= (c.minY ?? -Infinity)) return false;
    if (x <= c.minX || x >= c.maxX || z <= c.minZ || z >= c.maxZ) return false;
    if (c.polygon) return polygonContains(c.polygon, x, z);
    const o = c.obb;
    if (!o) return true;
    const dx = x - o.cx, dz = z - o.cz;
    return Math.abs(dx * o.cs - dz * o.sn) < o.hx && Math.abs(dx * o.sn + dz * o.cs) < o.hz;
  }
  // the face of c the ball came in through from (px, py, pz)
  function faceOf(c, x, y, z, px, py, pz, out) {
    if (py >= c.maxY - 0.02) return out.set(0, 1, 0);
    if (c.knock?.kind === 'tree') {
      const tx = (c.minX + c.maxX) / 2, tz = (c.minZ + c.maxZ) / 2, l = Math.hypot(x - tx, z - tz) || 1;
      return out.set((x - tx) / l, 0, (z - tz) / l);
    }
    if (c.polygon) {
      // the nearest edge of the outline, turned toward where the ball came from
      let best = Infinity, nx = 0, nz = 0;
      for (let r = -1; r < c.polygon.holes.length; r++) {
        const ring = r < 0 ? c.polygon.outer : c.polygon.holes[r];
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j], b = ring[i], ex = b.x - a.x, ez = b.z - a.z, L2 = ex * ex + ez * ez || 1;
          const t = Math.max(0, Math.min(1, ((x - a.x) * ex + (z - a.z) * ez) / L2));
          const d = Math.hypot(x - a.x - ex * t, z - a.z - ez * t);
          if (d < best) { best = d; const L = Math.sqrt(L2); nx = -ez / L; nz = ex / L; }
        }
      }
      if (nx * (px - x) + nz * (pz - z) < 0) { nx = -nx; nz = -nz; }
      return out.set(nx, 0, nz);
    }
    const o = c.obb;
    const cs = o ? o.cs : 1, sn = o ? o.sn : 0, hx = o ? o.hx : (c.maxX - c.minX) / 2, hz = o ? o.hz : (c.maxZ - c.minZ) / 2;
    const dx = x - (o ? o.cx : (c.minX + c.maxX) / 2), dz = z - (o ? o.cz : (c.minZ + c.maxZ) / 2);
    const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
    // (local x is world (cs, -sn), local z world (sn, cs))
    if (hx - Math.abs(lx) < hz - Math.abs(lz)) { const s = Math.sign(lx) || 1; return out.set(cs * s, 0, -sn * s); }
    const s = Math.sign(lz) || 1;
    return out.set(sn * s, 0, cs * s);
  }
  const _n = new THREE.Vector3();

  // ---- what the paint really lands on: the bodies as drawn, not the boxes the game pushes things apart with ----
  // the last exact hit: where (world), its normal (world), and where in the thing's own frame
  const _xh = { p: new THREE.Vector3(), n: new THREE.Vector3(), lp: new THREE.Vector3(), ln: new THREE.Vector3(), bone: -1, size: 1 };
  // a drawn mesh (its geometry at matrix m): where the line (a, a + d) first meets it, as a fraction along, or Infinity
  const _ray = new THREE.Raycaster(), _rayHits = [], _nm = new THREE.Matrix3(), _mi = new THREE.Matrix4(), _im = new THREE.Matrix4();
  const _probe = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  _probe.matrixAutoUpdate = false;
  function meshHit(geo, m, ax, ay, az, dx, dy, dz) {
    const L = Math.hypot(dx, dy, dz);
    _xh.bone = -1;
    if (!geo?.attributes?.position || L < 1e-6) return Infinity;
    _probe.geometry = geo;
    _probe.matrixWorld.copy(m);
    _ray.ray.origin.set(ax, ay, az);
    _ray.ray.direction.set(dx / L, dy / L, dz / L);
    _ray.near = 0; _ray.far = L;
    _rayHits.length = 0;
    _probe.raycast(_ray, _rayHits);
    let best = null;
    for (const h of _rayHits) if (h.face && (!best || h.distance < best.distance)) best = h;
    if (!best) return Infinity;
    _xh.p.copy(best.point);
    _xh.n.copy(best.face.normal).applyMatrix3(_nm.getNormalMatrix(m)).normalize();
    if (_xh.n.dot(_ray.ray.direction) > 0) _xh.n.negate(); // (the side the ball came from)
    // and in the mesh's own frame
    _mi.copy(m).invert();
    _xh.lp.copy(_xh.p).applyMatrix4(_mi);
    _xh.ln.copy(_xh.n).transformDirection(_mi);
    return best.distance / L;
  }

  // A person, as the crowd's mesh draws them: capsules on their bones, in each bone's bind pose (pedestrians.js BIND:
  // metres, a 1.75 m person facing +z, +x their left), the trunk's oval (sx: its width over its depth)
  const BONES = { PELVIS: 0, CHEST: 1, HEAD: 2, UA: [3, 5], FA: [4, 6], THIGH: [7, 11], SHIN: [8, 12], FOOT: [9, 13], TOE: [10, 14] };
  const shapeCache = new Map();
  function shapesOf(j) {
    let out = shapeCache.get(j);
    if (out) return out;
    const v = (b) => [j[b].x, j[b].y, j[b].z];
    out = [
      { b: BONES.PELVIS, a: [0, 0.86, 0.008], c: [0, 1.04, 0.008], r: 0.1, sx: 1.6, trunk: true },
      { b: BONES.CHEST, a: [0, 1.08, 0.008], c: [0, 1.35, 0.004], r: 0.1, sx: 1.55, trunk: true },
      { b: BONES.HEAD, a: [0, 1.44, -0.012], c: [0, 1.53, -0.012], r: 0.055, sx: 1 }, // the neck
      { b: BONES.HEAD, a: [0, 1.62, 0.005], c: [0, 1.67, 0.005], r: 0.098, sx: 1 } // the head
    ];
    for (let k = 0; k < 2; k++) {
      const ua = v(BONES.UA[k]), fa = v(BONES.FA[k]);
      const ex = fa[0] - ua[0], ey = fa[1] - ua[1], ez = fa[2] - ua[2], el = Math.hypot(ex, ey, ez) || 1, reach = 0.255 + 0.07;
      out.push({ b: BONES.UA[k], a: ua, c: fa, r: 0.055, sx: 1 });
      out.push({ b: BONES.FA[k], a: fa, c: [fa[0] + ex / el * reach, fa[1] + ey / el * reach, fa[2] + ez / el * reach], r: 0.045, sx: 1 });
      out.push({ b: BONES.THIGH[k], a: v(BONES.THIGH[k]), c: v(BONES.SHIN[k]), r: 0.078, sx: 1 });
      out.push({ b: BONES.SHIN[k], a: v(BONES.SHIN[k]), c: v(BONES.FOOT[k]), r: 0.056, sx: 1 });
      out.push({ b: BONES.FOOT[k], a: v(BONES.FOOT[k]), c: v(BONES.TOE[k]), r: 0.045, sx: 1 });
    }
    shapeCache.set(j, out);
    return out;
  }
  // the line (o, o + d) against the capsule (A to C, radius r): the fraction along it first touches, or Infinity (from
  // inside: Infinity), and in _cap where and which way out
  const _cap = { x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0 };
  function capsule(ox, oy, oz, dx, dy, dz, A, C, r) {
    let best = Infinity;
    const dd = dx * dx + dy * dy + dz * dz, r2 = r * r;
    const sphere = (cx, cy, cz) => {
      const mx = ox - cx, my = oy - cy, mz = oz - cz, b = mx * dx + my * dy + mz * dz, c = mx * mx + my * my + mz * mz - r2;
      if (c < 0) return;
      const disc = b * b - dd * c;
      if (disc < 0) return;
      const t = (-b - Math.sqrt(disc)) / dd;
      if (t >= 0 && t <= 1 && t < best) best = t;
    };
    sphere(A[0], A[1], A[2]);
    sphere(C[0], C[1], C[2]);
    const ux = C[0] - A[0], uy = C[1] - A[1], uz = C[2] - A[2], h = Math.hypot(ux, uy, uz);
    if (h > 1e-6) {
      const nx = ux / h, ny = uy / h, nz = uz / h, mx = ox - A[0], my = oy - A[1], mz = oz - A[2];
      const md = mx * nx + my * ny + mz * nz, dn = dx * nx + dy * ny + dz * nz;
      const px = mx - md * nx, py = my - md * ny, pz = mz - md * nz, qx = dx - dn * nx, qy = dy - dn * ny, qz = dz - dn * nz;
      const a = qx * qx + qy * qy + qz * qz, b = px * qx + py * qy + pz * qz, c = px * px + py * py + pz * pz - r2;
      if (a > 1e-12 && c >= 0) {
        const disc = b * b - a * c;
        if (disc >= 0) {
          const t = (-b - Math.sqrt(disc)) / a, along = md + dn * t;
          if (t >= 0 && t <= 1 && t < best && along >= 0 && along <= h) best = t;
        }
      }
    }
    if (best === Infinity) return best;
    const x = ox + dx * best, y = oy + dy * best, z = oz + dz * best;
    let s = h > 1e-6 ? ((x - A[0]) * ux + (y - A[1]) * uy + (z - A[2]) * uz) / (h * h) : 0;
    s = s < 0 ? 0 : s > 1 ? 1 : s;
    const ex = x - A[0] - ux * s, ey = y - A[1] - uy * s, ez = z - A[2] - uz * s, el = Math.hypot(ex, ey, ez) || 1;
    _cap.x = x; _cap.y = y; _cap.z = z; _cap.nx = ex / el; _cap.ny = ey / el; _cap.nz = ez / el;
    return best;
  }
  // a person (their rig's pose this frame): where the line (a, a + d) first meets their body, or Infinity
  const _qb = new THREE.Quaternion(), _ob = new THREE.Vector3(), _db = new THREE.Vector3();
  function personHit(rig, ax, ay, az, dx, dy, dz) {
    const pose = rig.pose, girth = rig.girth || 1;
    if (!pose || !rig.bind) return Infinity;
    let best = Infinity, bone = -1, sc = 1, ok = false;
    for (const sh of shapesOf(rig.bind)) {
      if (sh.b !== bone) {
        bone = sh.b;
        const o = bone * 8;
        _qb.set(pose[o], pose[o + 1], pose[o + 2], pose[o + 3]);
        ok = _qb.lengthSq() > 0.5;
        if (!ok) continue;
        _qb.invert();
        sc = pose[o + 7] || rig.s || 1;
        // (into the bone's bind frame: the pose puts a bind point p at q p s + t)
        _ob.set(ax - pose[o + 4], ay - pose[o + 5], az - pose[o + 6]).applyQuaternion(_qb).divideScalar(sc);
        _db.set(dx, dy, dz).applyQuaternion(_qb).divideScalar(sc);
      }
      if (!ok) continue;
      const sx = sh.sx, r = sh.trunk ? sh.r * girth : sh.r;
      const t = capsule(_ob.x / sx, _ob.y, _ob.z, _db.x / sx, _db.y, _db.z, [sh.a[0] / sx, sh.a[1], sh.a[2]], [sh.c[0] / sx, sh.c[1], sh.c[2]], r);
      if (t < best) {
        best = t;
        _xh.bone = bone;
        _xh.size = r * sc;
        _xh.lp.set(_cap.x * sx, _cap.y, _cap.z);
        _xh.ln.set(_cap.nx / sx, _cap.ny, _cap.nz).normalize();
      }
    }
    if (best === Infinity) return best;
    // back into the world
    const o = _xh.bone * 8;
    _qb.set(pose[o], pose[o + 1], pose[o + 2], pose[o + 3]);
    _xh.n.copy(_xh.ln).applyQuaternion(_qb);
    _xh.p.set(ax + dx * best, ay + dy * best, az + dz * best);
    return best;
  }
  // a car's or bus's body as drawn (traffic.js paintBody), where its box says the line comes near it
  const _cm = new THREE.Matrix4();
  function carBodyHit(v, ax, ay, az, dx, dy, dz) {
    const geo = traffic.paintBody?.(v, _cm);
    return geo ? meshHit(geo, _cm, ax, ay, az, dx, dy, dz) : null;
  }
  // a parked car as drawn (parked-cars.js: its slot's mesh at its matrix)
  function parkedHit(car, ax, ay, az, dx, dy, dz) {
    const mesh = car.slot;
    if (!mesh?.geometry || !car.mat) return null;
    _im.multiplyMatrices(mesh.matrixWorld, car.mat);
    return meshHit(mesh.geometry, _im, ax, ay, az, dx, dy, dz);
  }
  // A thing standing on the street (main.js obstacleBox: tree trunks, posts, hydrants, carts, benches...): its round
  // footprint up to its height, then, where its own meshes are known (`parts`: instanced mesh and index pairs), those
  const _keep = { p: new THREE.Vector3(), n: new THREE.Vector3() };
  function itemHit(c, ax, ay, az, dx, dy, dz) {
    const o = c.item, gy = c.minY + 1, cx = (c.minX + c.maxX) / 2, cz = (c.minZ + c.maxZ) / 2;
    if (c.maxY < gy) return Infinity; // (knocked flat)
    const r = o.kind === 'tree' && o.trunk ? Math.min(o.r, o.trunk) : o.r, top = gy + (o.height || 2);
    // its side
    let t = Infinity, side = true;
    const ox = ax - cx, oz = az - cz, a = dx * dx + dz * dz;
    if (a > 1e-9) {
      const b = ox * dx + oz * dz, cc = ox * ox + oz * oz - r * r, disc = b * b - a * cc;
      if (disc >= 0) {
        let tt = (-b - Math.sqrt(disc)) / a;
        if (tt < 0 && cc < 0) tt = 0;
        const y = ay + dy * tt;
        if (tt >= 0 && tt <= 1 && y >= gy - 0.2 && y <= top) t = tt;
      }
    }
    // its top
    if (dy < 0) {
      const tt = (top - ay) / dy;
      if (tt >= 0 && tt <= 1 && tt < t && Math.hypot(ox + dx * tt, oz + dz * tt) <= r) { t = tt; side = false; }
    }
    const parts = c.knock?.parts || o.parts;
    if (parts?.length) {
      // the meshes themselves, over the whole step (the footprint is only roughly their shape: a bench's is a circle)
      if (t === Infinity) {
        // (does the step come near it at all?)
        const L2 = a || 1e-9, s = Math.max(0, Math.min(1, -(ox * dx + oz * dz) / L2));
        if (Math.hypot(ox + dx * s, oz + dz * s) > r + 0.6) return Infinity;
      }
      let best = Infinity;
      const keep = _keep;
      for (let k = 0; k + 1 < parts.length; k += 2) {
        const mesh = parts[k], i = parts[k + 1];
        if (!mesh?.isInstancedMesh || !(i < mesh.instanceMatrix.count)) continue;
        mesh.getMatrixAt(i, _im);
        _im.premultiply(mesh.matrixWorld);
        const tm = meshHit(mesh.geometry, _im, ax, ay, az, dx, dy, dz);
        if (tm < best) { best = tm; keep.p.copy(_xh.p); keep.n.copy(_xh.n); }
      }
      if (best < Infinity) { _xh.p.copy(keep.p); _xh.n.copy(keep.n); return best; }
      // none of them: missed it, past a bench's end or a lamp's arm
      if (parts.some((m) => m?.isInstancedMesh)) return Infinity;
    }
    if (t === Infinity) return t;
    _xh.p.set(ax + dx * t, ay + dy * t, az + dz * t);
    if (side) { const l = Math.hypot(_xh.p.x - cx, _xh.p.z - cz) || 1; _xh.n.set((_xh.p.x - cx) / l, 0, (_xh.p.z - cz) / l); }
    else _xh.n.set(0, 1, 0);
    return t;
  }
  // the hit as the last exact test left it
  function takeExact(t, kind, ref) {
    hit.t = t; hit.kind = kind; hit.ref = ref; hit.exact = true;
    hit.nx = _xh.n.x; hit.ny = _xh.n.y; hit.nz = _xh.n.z;
    hit.bone = _xh.bone; hit.size = _xh.size;
    hit.lp.copy(_xh.lp); hit.ln.copy(_xh.ln);
  }

  // A ray through (ax, ay, az) to (bx, by, bz) (each step of a ball's flight, or the camera's line to aim along): the
  // first thing met, in `hit` (its fraction t along, where, the face's normal, what), or null. `people` false: only the
  // world, for the aim.
  function trace(ax, ay, az, bx, by, bz, people = true) {
    hit.t = Infinity; hit.kind = ''; hit.ref = null; hit.exact = false; hit.bone = -1;
    traceId++;
    const dx = bx - ax, dy = by - ay, dz = bz - az, L = Math.hypot(dx, dy, dz);
    if (L < 1e-6) return null;
    const x0 = Math.min(ax, bx) - 0.6, x1 = Math.max(ax, bx) + 0.6, z0 = Math.min(az, bz) - 0.6, z1 = Math.max(az, bz) + 0.6;
    // a vertical cylinder about (cx, cz), radius r, from y0 to y1: where the line first meets it
    const cylinder = (cx, cz, r, y0, y1) => {
      const ox = ax - cx, oz = az - cz, a = dx * dx + dz * dz;
      if (a < 1e-9) return Infinity;
      const b = ox * dx + oz * dz, c = ox * ox + oz * oz - r * r, disc = b * b - a * c;
      if (disc < 0) return Infinity;
      let t = (-b - Math.sqrt(disc)) / a;
      if (t < 0) t = c < 0 ? 0 : Infinity;
      if (t > 1) return Infinity;
      const y = ay + dy * t;
      return y >= y0 && y <= y1 ? t : Infinity;
    };
    // the step comes within r of (cx, cz) across the ground, somewhere between heights y0 and y1
    const passes = (cx, cz, r, y0, y1) => {
      if (Math.max(ay, by) < y0 || Math.min(ay, by) > y1) return false;
      const ox = ax - cx, oz = az - cz, a = dx * dx + dz * dz;
      const s = a > 1e-9 ? Math.max(0, Math.min(1, -(ox * dx + oz * dz) / a)) : 0;
      return Math.hypot(ox + dx * s, oz + dz * s) <= r;
    };
    if (people) {
      // the walkers (standing, or a body on the ground)
      const peds = traffic.pedestrians?.peds || [];
      for (const p of peds) {
        if (!p.placed || p.x < x0 - 1 || p.x > x1 + 1 || p.z < z0 - 1 || p.z > z1 + 1) continue;
        const rig = p.rig;
        // near them at all (about where they stand, or lie), then their body itself: limbs, trunk and head
        let close;
        if (p.ragdoll && rig.rag) close = passes(rig.rag.p[0], rig.rag.p[2], 1.2, rig.rag.p[1] - 0.6, rig.rag.p[1] + 0.9);
        else {
          const foot = rig.pelvisY - 0.98 * rig.s;
          close = passes(p.x, p.z, 0.9, foot - 0.1, foot + (p.seat ? 1.45 : 1.95) * rig.s);
        }
        if (!close) continue;
        const t = personHit(rig, ax, ay, az, dx, dy, dz);
        if (t < hit.t) takeExact(t, 'person', p);
      }
      // the cars in traffic, and the riders on bikes and scooters (the rider's hit, not the bike)
      for (const v of traffic.cars || []) {
        if (!v.placed && !v.edge) continue;
        if (v.x < x0 - 6 || v.x > x1 + 6 || v.z < z0 - 6 || v.z > z1 + 6) continue;
        const g = groundHeight(v.x, v.z);
        if (v.riderRig) {
          if (v.riderOff) continue;
          const t = cylinder(v.x, v.z, 0.42, g + 0.5, g + 1.95);
          if (t < hit.t) { hit.t = t; hit.kind = 'rider'; hit.ref = v; hit.exact = false; }
          continue;
        }
        // its box (a little bigger), then its body as drawn
        if (!(carBox(v, g, ax, ay, az, dx, dy, dz, 0, 0.3) <= 1)) continue;
        const te = carBodyHit(v, ax, ay, az, dx, dy, dz);
        if (te === null) {
          const t = carBox(v, g, ax, ay, az, dx, dy, dz);
          if (t < hit.t) { hit.t = t; hit.kind = 'car'; hit.ref = v; hit.exact = false; }
        } else if (te < hit.t) takeExact(te, 'car', v);
      }
      for (const v of traffic.buses || []) {
        if (!v.edge && !v.placed) continue;
        if (v.x < x0 - 8 || v.x > x1 + 8 || v.z < z0 - 8 || v.z > z1 + 8) continue;
        const g = groundHeight(v.x, v.z);
        if (!(carBox(v, g, ax, ay, az, dx, dy, dz, 3.1, 0.3) <= 1)) continue;
        const te = carBodyHit(v, ax, ay, az, dx, dy, dz);
        if (te === null) {
          const t = carBox(v, g, ax, ay, az, dx, dy, dz, 3.1);
          if (t < hit.t) { hit.t = t; hit.kind = 'car'; hit.ref = v; hit.exact = false; }
        } else if (te < hit.t) takeExact(te, 'car', v);
      }
    }
    // the world, stepped along every 0.25 m (in stretches of 10 m, each with what stands near it): the first point
    // inside something or under the ground, found to a centimetre or so between it and the last point clear
    const steps = Math.max(1, Math.ceil(L / 0.25));
    let px = ax, py = ay, pz = az, chunkEnd = -1;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      if (i > chunkEnd) {
        chunkEnd = i + 40;
        const tm = Math.min(1, (i + 20) / steps);
        near.length = 0;
        for (const c of cm.nearColliders(ax + dx * tm, az + dz * tm, 6)) {
          if (c.knock?.down) continue;
          // what stands on the street: met exactly, once a trace (not by its tall square box)
          if (c.item) {
            if (c._paintTrace === traceId) continue;
            c._paintTrace = traceId;
            const te = itemHit(c, ax, ay, az, dx, dy, dz);
            if (te < hit.t) takeExact(te, 'world', c);
            continue;
          }
          near.push(c);
        }
      }
      if (t > Math.min(1, hit.t) + 1 / steps) break;
      const x = ax + dx * t, y = ay + dy * t, z = az + dz * t;
      let what = null;
      for (const c of near) if (inside(c, x, y, z)) { what = c; break; }
      const water = !what && riverDepth(x, z) > 0.08 ? waterLevel(x, z) : null;
      const under = !what && (y < ground(x, z, y) || (water != null && y < water));
      if (what || under) {
        // between the last clear point and this one
        let lo = (i - 1) / steps, hi = t;
        for (let k = 0; k < 6; k++) {
          const m = (lo + hi) / 2, mx = ax + dx * m, my = ay + dy * m, mz = az + dz * m;
          const inn = what ? inside(what, mx, my, mz) : my < ground(mx, mz, my) || (water != null && my < water);
          if (inn) hi = m; else lo = m;
        }
        // a parked car: its body as drawn, from the last clear point on (or not there after all: on past it)
        if (what?.parked) {
          const te = parkedHit(what.parked, ax, ay, az, dx, dy, dz);
          if (te === Infinity) { near.splice(near.indexOf(what), 1); i--; continue; }
          if (te !== null) { if (te < hit.t) takeExact(te, 'parked', what); break; }
        }
        if (hi < hit.t) {
          hit.t = hi; hit.exact = false;
          if (what) { hit.kind = what.parked ? 'parked' : 'world'; hit.ref = what; faceOf(what, ax + dx * hi, ay + dy * hi, az + dz * hi, ax + dx * lo, ay + dy * lo, az + dz * lo, _n); }
          else { hit.kind = water != null && ay + dy * hi < water + 0.05 && !(ay + dy * hi < ground(ax + dx * hi, az + dz * hi) - 0.05) ? 'water' : 'ground'; hit.ref = null; _n.set(0, 1, 0); }
          hit.nx = _n.x; hit.ny = _n.y; hit.nz = _n.z;
        }
        break;
      }
      px = x; py = y; pz = z;
    }
    if (!(hit.t <= 1)) return null;
    hit.x = ax + dx * hit.t; hit.y = ay + dy * hit.t; hit.z = az + dz * hit.t;
    if (hit.kind === 'rider') { const l = Math.hypot(dx, dz) || 1; hit.nx = -dx / l; hit.ny = 0; hit.nz = -dz / l; }
    return hit;
  }
  // a car's box (its length and width, about as tall as its kind): where the line first goes in, and through which face
  // (`pad`: that much bigger all round, and a line starting inside it meets it at once)
  function carBox(v, g, ax, ay, az, dx, dy, dz, tall = 0, pad = 0) {
    const h = tall || (v.big ? 3.4 : /van|pickup|suv|minivan|truck/.test(v.bodyType || '') ? 1.9 : 1.5);
    const cs = Math.cos(v.yaw), sn = Math.sin(v.yaw);
    // car frame: forward (sn, cs), right (cs, -sn)
    const ox = ax - v.x, oz = az - v.z;
    const lo = [ox * cs - oz * sn, ay - g, ox * sn + oz * cs], ld = [dx * cs - dz * sn, dy, dx * sn + dz * cs];
    const half = [(v.halfWidth || 0.9) + pad, h / 2 + pad, (v.half || 2.2) + pad], mid = [0, h / 2 + 0.1, 0];
    let t0 = 0, t1 = 1, axis = -1, sign = 0;
    for (let k = 0; k < 3; k++) {
      const o = lo[k] - mid[k], d = ld[k];
      if (Math.abs(d) < 1e-9) { if (Math.abs(o) > half[k]) return Infinity; continue; }
      let ta = (-half[k] - o) / d, tb = (half[k] - o) / d, s = -1;
      if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; s = 1; }
      if (ta > t0) { t0 = ta; axis = k; sign = s; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) return Infinity;
    }
    if (axis < 0) return pad ? 0 : Infinity; // (starting inside)
    v._paintFace = axis * 2 + (sign > 0 ? 1 : 0);
    return t0;
  }
  function carNormal(v, out) {
    const f = v._paintFace ?? 4, axis = f >> 1, s = f & 1 ? 1 : -1;
    const cs = Math.cos(v.yaw), sn = Math.sin(v.yaw);
    if (axis === 1) return out.set(0, s, 0);
    if (axis === 0) return out.set(cs * s, 0, -sn * s);
    return out.set(sn * s, 0, cs * s);
  }

  // ---- splats ----
  const _pos = new THREE.Vector3(), _nrm = new THREE.Vector3();
  function addSplat(x, y, z, nx, ny, nz, hex, size, attach = null) {
    // past the cap the oldest fades early (not removed at once: it fades over a second)
    if (splats.length >= SPLAT_CAP) {
      let oldest = splats[0];
      for (const s of splats) if (s.born < oldest.born) oldest = s;
      removeSplat(oldest);
    }
    let fading = 0;
    for (const s of splats) if (S.clock - s.born < SPLAT_HOLD && splats.length > SPLAT_CAP * 0.9) { fading++; s.born = Math.min(s.born, S.clock - SPLAT_HOLD); if (fading > 3) break; }
    const s = { i: splats.length, born: S.clock, x, y, z, nx, ny, nz, spin: Math.random() * Math.PI * 2, size, tile: Math.floor(Math.random() * 4), attach, alpha: 1, hex };
    splats.push(s);
    splatMesh.count = splats.length;
    splatMesh.setColorAt(s.i, col.set(hex));
    splatMesh.instanceColor.needsUpdate = true;
    placeSplat(s);
  }
  function removeSplat(s) {
    const last = splats.pop();
    if (last !== s) {
      last.i = s.i;
      splats[s.i] = last;
      splatMesh.setColorAt(last.i, col.set(last.hex));
      splatMesh.instanceColor.needsUpdate = true;
      placeSplat(last);
    }
    splatMesh.count = splats.length;
  }
  function placeSplat(s) {
    const a = s.attach;
    if (a?.body) {
      // (the body's matrix as drawn now; out of traffic, where it was last)
      if (traffic.paintBody?.(a.car, _cm)) { _pos.copy(a.lp).applyMatrix4(_cm); _nrm.copy(a.ln).transformDirection(_cm); }
    } else if (a?.bone != null) {
      const pose = a.ped.rig.pose, o = a.bone * 8;
      _qb.set(pose[o], pose[o + 1], pose[o + 2], pose[o + 3]);
      _pos.copy(a.lp).applyQuaternion(_qb).multiplyScalar(pose[o + 7] || a.ped.rig.s || 1).add(_ob.set(pose[o + 4], pose[o + 5], pose[o + 6]));
      _nrm.copy(a.ln).applyQuaternion(_qb);
    } else if (a?.car) {
      const v = a.car, cs = Math.cos(v.yaw), sn = Math.sin(v.yaw), g = groundHeight(v.x, v.z);
      // (local: right lx, up ly, forward lz)
      _pos.set(v.x + a.lx * cs + a.lz * sn, g + a.ly, v.z - a.lx * sn + a.lz * cs);
      _nrm.set(a.nx * cs + a.nz * sn, a.ny, -a.nx * sn + a.nz * cs);
    } else if (a?.ped) {
      const p = a.ped, rig = p.rig;
      if (p.ragdoll && rig.rag) _pos.set(rig.rag.p[0], rig.rag.p[1] + 0.05, rig.rag.p[2]), _nrm.set(0, 1, 0);
      else {
        const cs = Math.cos(rig.yaw), sn = Math.sin(rig.yaw);
        _pos.set(p.x + a.lx * cs + a.lz * sn, rig.pelvisY + a.ly, p.z - a.lx * sn + a.lz * cs);
        _nrm.set(a.nx * cs + a.nz * sn, 0, -a.nx * sn + a.nz * cs);
      }
    } else {
      _pos.set(s.x, s.y, s.z);
      _nrm.set(s.nx, s.ny, s.nz);
    }
    // (the quad's +z turned to the face's normal, spun about it)
    _q.setFromUnitVectors(_up, _nrm.normalize()).multiply(_qs.setFromAxisAngle(_up, s.spin));
    _m.compose(_pos.addScaledVector(_nrm, a?.bone != null ? 0.006 : 0.012), _q, _s.set(s.size, s.size, s.size));
    splatMesh.setMatrixAt(s.i, _m);
    splatMesh.instanceMatrix.needsUpdate = true;
    splatData.array[s.i * 2] = s.tile;
    splatData.array[s.i * 2 + 1] = s.alpha;
    splatData.needsUpdate = true;
  }
  function updateSplats() {
    const fx = cameraSystem.camera.position.x, fz = cameraSystem.camera.position.z;
    for (let k = splats.length - 1; k >= 0; k--) {
      const s = splats[k];
      const age = S.clock - s.born;
      const a = s.attach;
      // gone with what it was on: a car out of traffic, a person gone home or far off
      const lost = a?.car ? !(a.car.edge || a.car.placed) : a?.ped ? !a.ped.placed || Math.hypot(a.ped.x - fx, a.ped.z - fz) > PEOPLE_NEAR + 15 : false;
      if (age > SPLAT_HOLD + SPLAT_FADE || lost) { removeSplat(s); continue; }
      const alpha = age > SPLAT_HOLD ? 1 - (age - SPLAT_HOLD) / SPLAT_FADE : 1;
      if (a || Math.abs(alpha - s.alpha) > 0.01) { s.alpha = alpha; placeSplat(s); }
    }
  }

  // ---- droplets: a burst of paint at a hit, falling and gone in about 0.4 s ----
  function burst(x, y, z, nx, ny, nz, hex) {
    const n = 6 + Math.floor(Math.random() * 5);
    for (let k = 0; k < n; k++) {
      const d = droplets[dropCursor];
      dropCursor = (dropCursor + 1) % DROPS;
      d.live = true; d.t = 0; d.hex = hex;
      d.x = x + nx * 0.03; d.y = y + ny * 0.03; d.z = z + nz * 0.03;
      const sp = 1.5 + Math.random() * 2.5;
      d.vx = nx * sp + (Math.random() - 0.5) * 3; d.vy = ny * sp + Math.random() * 2; d.vz = nz * sp + (Math.random() - 0.5) * 3;
    }
  }
  function updateDrops(dt) {
    let n = 0;
    for (const d of droplets) {
      if (!d.live) continue;
      d.t += dt;
      if (d.t > 0.4) { d.live = false; continue; }
      d.vy -= 9.8 * dt;
      d.x += d.vx * dt; d.y += d.vy * dt; d.z += d.vz * dt;
      const k = 1 - d.t / 0.4;
      _m.makeScale(k, k, k).setPosition(d.x, d.y, d.z);
      drops.setMatrixAt(n, _m);
      drops.setColorAt(n, col.set(d.hex));
      n++;
    }
    drops.count = n;
    if (n) { drops.instanceMatrix.needsUpdate = true; drops.instanceColor.needsUpdate = true; }
  }

  // ---- shouts: a speech bubble over someone up again after a hit ----
  function say(p) {
    let b = bubbles.find((x) => !x.until || x.until < S.clock);
    if (!b) {
      if (bubbles.length >= 6) return;
      const el = document.createElement('div');
      el.className = 'pb-say';
      ui.appendChild(el);
      b = { el, p: null, until: 0 };
      bubbles.push(b);
    }
    b.p = p; b.until = S.clock + 2.2;
    b.el.textContent = SHOUTS[Math.floor(Math.random() * SHOUTS.length)];
  }
  traffic.pedestrians?.setPaintUpListener?.((p) => {
    const c = cameraSystem.camera.position;
    if (Math.hypot(p.x - c.x, p.z - c.z) < 40) say(p);
  });
  function updateBubbles() {
    const cam = cameraSystem.camera, w = innerWidth, h = innerHeight;
    for (const b of bubbles) {
      const on = b.until > S.clock && b.p?.placed;
      if (on) {
        _v.set(b.p.x, b.p.rig.pelvisY + 1.05 * b.p.rig.s, b.p.z).project(cam);
        if (_v.z > 1 || Math.abs(_v.x) > 1.1 || Math.abs(_v.y) > 1.1) { b.el.classList.remove('on'); continue; }
        b.el.style.left = `${(_v.x * 0.5 + 0.5) * w}px`;
        b.el.style.top = `${(-_v.y * 0.5 + 0.5) * h}px`;
      }
      b.el.classList.toggle('on', !!on);
    }
  }

  // ---- firing ----
  const _dir = new THREE.Vector3(), _muzzle = new THREE.Vector3();
  function trigger() {
    if (!S.drawn || !allowed() || isMapOpen()) return;
    if (S.reloadUntil > S.clock || S.clock < S.nextShot || S.pending) return;
    if (S.hopper <= 0) { reload(); return; }
    if (S.aiming) { shoot(); return; }
    // from the hip: they turn to face the centre of the view first (about 0.1 s), as the camera stays put
    const cam = cameraSystem.camera;
    cam.getWorldDirection(_dir);
    const yaw = Math.atan2(_dir.x, _dir.z);
    S.turnTo = yaw;
    S.turnUntil = S.clock + 0.5;
    S.pending = { at: S.clock + (Math.abs(angleTo(person().heading, yaw)) > 0.25 ? 0.1 : 0) };
  }
  function shoot() {
    const cam = cameraSystem.camera;
    cam.getWorldDirection(_dir);
    // the point at the centre of the view: the first thing the camera's line meets, or out at the range
    const c = cam.position;
    const far = RANGE + 5;
    const t = trace(c.x, c.y, c.z, c.x + _dir.x * far, c.y + _dir.y * far, c.z + _dir.z * far);
    _v2.copy(c).addScaledVector(_dir, t ? Math.max(2, t.t * far) : far);
    marker.updateMatrixWorld(true);
    _muzzle.copy(MUZZLE).applyMatrix4(marker.matrixWorld);
    _v.subVectors(_v2, _muzzle);
    const d = _v.length();
    if (d < 0.5 || _v.dot(_dir) < 0.3 * d) _v.copy(_dir); else _v.divideScalar(d);
    // the spread: a cone about the line, tighter aimed, and wider a moment after a shot
    const spread = (S.aiming ? SPREAD_AIM : SPREAD_HIP) * (1 + S.bloom);
    const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * spread;
    const ux = Math.abs(_v.y) < 0.95 ? new THREE.Vector3(0, 1, 0).cross(_v).normalize() : new THREE.Vector3(1, 0, 0).cross(_v).normalize();
    const uy = new THREE.Vector3().crossVectors(_v, ux);
    _v.addScaledVector(ux, Math.cos(a) * r).addScaledVector(uy, Math.sin(a) * r).normalize();
    const b = flying.find((x) => !x.live);
    if (b) {
      b.live = true; b.t = 0; b.d = 0;
      b.x = _muzzle.x; b.y = _muzzle.y; b.z = _muzzle.z;
      b.vx = _v.x * SPEED; b.vy = _v.y * SPEED; b.vz = _v.z * SPEED;
      b.hex = PALETTE[Math.floor(Math.random() * PALETTE.length)];
    }
    S.hopper--;
    S.nextShot = S.clock + COOLDOWN;
    S.recoil = 1;
    S.bloom = Math.min(1.5, S.bloom + 0.6);
    sound('thup');
    // the people close by hurry off at the sound of it (twice a second at most)
    const p = person();
    if (S.clock - S.scatterAt > 0.5) { S.scatterAt = S.clock; traffic.pedestrians?.scatter?.(p.position.x, p.position.z, 8, p.position.x, p.position.z); }
    if (S.hopper <= 0) reload();
  }

  // a ball's hit
  const _hn = new THREE.Vector3();
  function landed(b, h) {
    const hex = b.hex, x = h.x, y = h.y, z = h.z;
    const L = Math.hypot(b.vx, b.vy, b.vz) || 1, dx = b.vx / L, dz = b.vz / L;
    const fromCam = Math.hypot(x - cameraSystem.camera.position.x, z - cameraSystem.camera.position.z);
    if (h.kind === 'water') { sound('splat', h, 0.3); return; }
    sound('splat', h, fromCam > 40 ? 0.6 : 1);
    burst(x, y, z, h.nx, h.ny, h.nz, hex);
    const pl = person().position;
    if (h.kind === 'person') {
      const p = h.ref, rig = p.rig;
      // the paint on them (while they're close enough to see it), and down they go
      // (on the bone it hit, where it hit: it moves with that arm or leg, and goes down with them)
      if (fromCam < PEOPLE_NEAR && h.exact && h.bone >= 0) {
        const size = Math.min(0.11 + Math.random() * 0.05, h.size * 2.4 + 0.03);
        addSplat(x, y, z, h.nx, h.ny, h.nz, hex, size, { ped: p, bone: h.bone, lp: h.lp.clone(), ln: h.ln.clone() });
      }
      traffic.pedestrians?.paintHit?.(p, dx * 3, b.vy / L * 3, dz * 3);
      struck(p, x, z);
      log(`[paintball] hit a walker ${Math.round(Math.hypot(x - pl.x, z - pl.z))} m off`);
    } else if (h.kind === 'rider') {
      const v = h.ref;
      traffic.paintRider?.(v, dx, dz);
      struck(v, x, z);
      log(`[paintball] knocked a ${v.bodyType} rider off`);
    } else if (h.kind === 'car') {
      const v = h.ref;
      if (h.exact) {
        // (on the panel it hit, in the body's own frame: traffic.js paintBody)
        addSplat(x, y, z, h.nx, h.ny, h.nz, hex, 0.24 + Math.random() * 0.1, { car: v, body: true, lp: h.lp.clone(), ln: h.ln.clone() });
      } else {
        const g = groundHeight(v.x, v.z), cs = Math.cos(v.yaw), sn = Math.sin(v.yaw), ox = x - v.x, oz = z - v.z;
        carNormal(v, _hn);
        addSplat(x, y, z, _hn.x, _hn.y, _hn.z, hex, 0.26 + Math.random() * 0.12,
          { car: v, lx: ox * cs - oz * sn, lz: ox * sn + oz * cs, ly: y - g, nx: _hn.x * cs - _hn.z * sn, ny: _hn.y, nz: _hn.x * sn + _hn.z * cs });
      }
      // the driver honks, and now and then brakes a moment (not a bus)
      if (!v.bus && !(v.paintHonk > S.clock)) {
        v.paintHonk = S.clock + 1.2;
        if (!v.panic) v.warning = true;
        honked.push(v);
        if (Math.random() < 0.3) v.speed *= 0.4;
      }
    } else {
      // (no wider than a thin thing it's on: a post, a hydrant, a trunk)
      const it = h.kind === 'world' ? h.ref?.item : null;
      const most = it ? Math.max(0.12, 2 * (it.kind === 'tree' && it.trunk ? Math.min(it.r, it.trunk) : it.r) + 0.06) : Infinity;
      addSplat(x, y, z, h.nx, h.ny, h.nz, hex, Math.min(most, (h.kind === 'parked' ? 0.24 : 0.3) + Math.random() * 0.15));
    }
    // the walkers near any hit scatter
    if (S.clock - (S.scatterHitAt || -Infinity) > 0.3) { S.scatterHitAt = S.clock; traffic.pedestrians?.scatter?.(x, z, 15, pl.x, pl.z); }
  }
  // someone hit: on the record (wanted.js `paintball`), once for a quick burst on the same person
  function struck(who, x, z) {
    const last = S.lastHit.get(who) ?? -Infinity;
    S.lastHit.set(who, S.clock);
    if (S.clock - last < 0.5) return;
    traffic.offence?.('paintball');
  }
  const honked = [];
  function updateHonks() {
    for (let k = honked.length - 1; k >= 0; k--) {
      const v = honked[k];
      if (v.paintHonk - 0.2 < S.clock) { if (!v.panic) v.warning = false; honked.splice(k, 1); }
    }
  }

  function updateBalls(dt) {
    let n = 0;
    for (const b of flying) {
      if (!b.live) continue;
      const vy = b.vy - GRAVITY * dt;
      const nx = b.x + b.vx * dt, ny = b.y + (b.vy + vy) * 0.5 * dt, nz = b.z + b.vz * dt;
      b.vy = vy;
      const h = trace(b.x, b.y, b.z, nx, ny, nz);
      if (h) { b.live = false; landed(b, h); continue; }
      b.d += Math.hypot(nx - b.x, ny - b.y, nz - b.z);
      b.x = nx; b.y = ny; b.z = nz;
      b.t += dt;
      if (b.t > LIFE || b.d > RANGE) { b.live = false; continue; }
      // (drawn about twice its size, so it can be seen)
      _m.makeScale(2, 2, 2).setPosition(b.x, b.y, b.z);
      balls.setMatrixAt(n, _m);
      balls.setColorAt(n, col.set(b.hex));
      n++;
    }
    balls.count = n;
    if (n) { balls.instanceMatrix.needsUpdate = true; balls.instanceColor.needsUpdate = true; }
  }

  // ---- each frame ----
  // Before the player moves (controllers.js updatePerson reads `aim`): whether they may have it out, the aim, the pose
  function beforeControllers(dt) {
    S.clock += dt;
    const p = person();
    if (S.drawn && !allowed()) draw(false);
    if (S.qHeld && !S.aiming) startAim();
    if (S.aiming && (!S.qHeld || !allowed() || isMapOpen())) stopAim();
    if (S.turnTo != null && S.clock > S.turnUntil) S.turnTo = null;
    if (S.drawn) {
      aimState.active = S.aiming;
      aimState.yaw = S.yaw;
      aimState.pitch = S.pitch;
      aimState.turnTo = S.aiming ? null : S.turnTo;
      p.aim = aimState;
    } else p.aim = null;
    S._heading = p.heading;
    // the pose: in hand, shouldered while aiming, lowered for a run, the kick of a shot
    const rig = p.rig, e = 1 - Math.exp(-dt * 10);
    rig.gun += ((S.drawn ? 1 : 0) - rig.gun) * e;
    if (rig.gun < 0.01) rig.gun = 0;
    rig.gunAim += ((S.aiming || S.pending || S.turnTo != null ? 1 : 0) - rig.gunAim) * (1 - Math.exp(-dt * 14));
    rig.gunLow += ((!S.aiming && Math.abs(p.speed) > 4.5 ? 1 : 0) - rig.gunLow) * e;
    rig.gunPitch = S.aiming ? S.pitch : 0;
    S.recoil *= Math.exp(-dt * 14);
    rig.recoil = S.recoil;
    S.bloom *= Math.exp(-dt * 5);
  }

  // After the player moved, before the camera: a hip shot's turn doesn't swing the camera with it; the aim camera's
  // numbers; the marker in their hands (or on their back)
  function afterControllers(dt) {
    const p = person();
    if (S.turnTo != null && !S.aiming && S._heading != null) cameraSystem.orbitYawOffset -= angleTo(S._heading, p.heading);
    S.blend += ((S.aiming ? 1 : 0) - S.blend) * (1 - Math.exp(-dt * 12));
    if (S.blend < 0.002) S.blend = 0;
    camAim.blend = S.blend; camAim.yaw = S.yaw; camAim.pitch = S.pitch;
    cameraSystem.aim = S.blend && !S.noAimCam ? camAim : null;
    cameraSystem.aimLock = S.aiming;
    placeMarker(p);
  }
  function placeMarker(p) {
    const shown = enabled && cm.activeMode === 'person' && !p.riding && !p.onBus && !p.sitting && !p.golf && !p.fishing && !p.swing
      && !p.chute && !p.swimming && !p.fallen && p.rig.placed !== false;
    marker.visible = shown;
    if (!shown) return;
    const rig = p.rig;
    if (rig.gun > 0.5) {
      // in the right hand, pointing where it's aimed (low and forward at the ready, lower for a run)
      rig.handAt(1, _v);
      const pitch = rig.gunAim > 0.5 ? S.pitch * rig.gunAim : -0.35 - 0.35 * rig.gunLow;
      _e.set(-(pitch + S.recoil * 0.05), S.aiming ? S.yaw : p.heading, 0, 'YXZ');
      marker.quaternion.setFromEuler(_e);
      // (the grip a little forward of the palm)
      marker.position.copy(_v).add(_v2.set(0, -0.03, 0.03).applyQuaternion(marker.quaternion));
      marker.position.addScaledVector(_v2.set(0, 0, -1).applyQuaternion(marker.quaternion), S.recoil * 0.04);
    } else {
      // slung across the back, the barrel up over the left shoulder
      const h = p.heading, sn = Math.sin(h), cs = Math.cos(h);
      marker.position.set(p.position.x - sn * 0.2 + cs * 0.05, rig.pelvisY + 0.3 * rig.s, p.position.z - cs * 0.2 - sn * 0.05);
      _e.set(-1.25, h + Math.PI, 0.55, 'YXZ');
      marker.quaternion.setFromEuler(_e);
    }
    // (the hopper shaken through a reload)
    const hop = marker.userData.hopper;
    hop.rotation.z = S.reloadUntil > S.clock ? Math.sin(S.clock * 40) * 0.25 : 0;
    // (the scene's matrices aren't brought up to date for it each frame: main.js)
    marker.updateMatrixWorld(true);
  }

  // After the camera: the shots, the balls, the paint, the crosshair
  function update(dt) {
    if (S.reloadUntil && S.clock >= S.reloadUntil) { S.reloadUntil = 0; S.hopper = HOPPER; }
    if (S.pending && S.clock >= S.pending.at) {
      const face = S.turnTo == null || Math.abs(angleTo(person().heading, S.turnTo)) < 0.2 || S.clock - S.pending.at > 0.15;
      if (face) { S.pending = null; if (S.drawn && allowed()) shoot(); S.turnUntil = S.clock + 0.35; }
    }
    updateBalls(dt);
    updateDrops(dt);
    updateSplats();
    updateHonks();
    updateBubbles();
    // the crosshair, aiming only: wider with the spread and a shot's bloom
    cross.hidden = !(S.aiming && S.blend > 0.6);
    if (!cross.hidden) {
      const gap = Math.round(5 + S.bloom * 9 + S.recoil * 4);
      if (gap !== S.gap) { S.gap = gap; cross.style.setProperty('--g', `${gap}px`); }
    }
  }

  // the speed gauge shows the hopper while it's out on foot (main.js): '14 / ∞', or 'Reloading'
  function gauge() {
    if (!S.drawn || cm.activeMode !== 'person') return null;
    const reloading = S.reloadUntil > S.clock;
    return { text: reloading ? 'Reloading' : `${S.hopper} / ∞`, fill: reloading ? (1 - (S.reloadUntil - S.clock) / RELOAD) : S.hopper / HOPPER };
  }

  // everything put back: the game reset (main.js resetGame)
  function reset() {
    draw(false);
    S.hopper = HOPPER; S.reloadUntil = 0; S.pending = null; S.turnTo = null;
    for (const b of flying) b.live = false;
    for (const d of droplets) d.live = false;
    while (splats.length) removeSplat(splats[splats.length - 1]);
    balls.count = drops.count = 0;
    for (const b of bubbles) b.until = 0;
  }

  function dispose() {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('pointerlockchange', onLockChange);
    ui.remove();
  }

  return {
    beforeControllers, afterControllers, update, gauge, reset, dispose, trace,
    get enabled() { return enabled; },
    get drawn() { return S.drawn; },
    get aiming() { return S.aiming; },
    get hopper() { return S.hopper; },
    get splats() { return splats.length; },
    get balls() { return flying.filter((b) => b.live).length; },
    // (for a test: fire as a click would, draw it, and what it works with)
    trigger, draw, _debug: { S, cm, traffic, cameraSystem, addSplat, marker }
  };
}

export { createPaintball, SPLAT_CAP };
