// lam-avatar.js — LAM Gaussian-splat talking avatar for mlapplications.com pages.
// Usage:
//   import { LamAvatar } from "./lamavatar/lam-avatar.js";
//   const avatar = new LamAvatar(document.getElementById("avatarBox"), "./lamavatar/avatar.zip");
//   await avatar.load();
//   avatar.setMouth({ jawOpen, mouthClose, mouthFunnel, mouthPucker, mouthSmile });  // every frame while speaking
//   avatar.setMouth(null);                                                          // silent
// The avatar always idles on its own: resting expression, blinking, small head motion.
// Mouth values are smoothed here, so a coarse track (e.g. 20 rows per second) still looks fluid.

import { GaussianSplatRenderer } from "./gaussian-splat-renderer-for-lam.module.js";

// the 52 ARKit shapes, in the renderer's order (it expects every one of them each frame)
const NAMES = ["browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight", "cheekPuff", "cheekSquintLeft", "cheekSquintRight", "eyeBlinkLeft", "eyeBlinkRight", "eyeLookDownLeft", "eyeLookDownRight", "eyeLookInLeft", "eyeLookInRight", "eyeLookOutLeft", "eyeLookOutRight", "eyeLookUpLeft", "eyeLookUpRight", "eyeSquintLeft", "eyeSquintRight", "eyeWideLeft", "eyeWideRight", "jawForward", "jawLeft", "jawOpen", "jawRight", "mouthClose", "mouthDimpleLeft", "mouthDimpleRight", "mouthFrownLeft", "mouthFrownRight", "mouthFunnel", "mouthLeft", "mouthLowerDownLeft", "mouthLowerDownRight", "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight", "mouthRollLower", "mouthRollUpper", "mouthShrugLower", "mouthShrugUpper", "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight", "mouthUpperUpLeft", "mouthUpperUpRight", "noseSneerLeft", "noseSneerRight", "tongueOut"];

// how far the visitor may turn the avatar with the mouse
const YAW_DEG = 8, PITCH_DEG = 4;
// framing: head and shoulders, centred (LAM heads stand about 1.5-1.8 m high in their own scene)
const LOOK_AT = [0, 1.615, 0];
const CAMERA = [0, 1.64, 0.52];

// resting expression: lips gently closed, a hint of a smile. Lip-closing shapes fade out while the jaw opens.
const REST = { mouthPressLeft: 0.2, mouthPressRight: 0.2, mouthSmileLeft: 0.06, mouthSmileRight: 0.06 };
const FADE = ["mouthPressLeft", "mouthPressRight", "mouthClose", "mouthRollLower", "mouthRollUpper"];

// ---- small quaternion helpers ({x,y,z,w}) for the head motion ----
const qmul = (a, b) => ({
  w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
  y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
  z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
});
const qinv = (a) => ({ x: -a.x, y: -a.y, z: -a.z, w: a.w });
const qeuler = (yaw, pitch, roll) => {                    // degrees; yaw (Y), pitch (X), roll (Z)
  const r = Math.PI / 360;
  const qy = { x: 0, y: Math.sin(yaw * r), z: 0, w: Math.cos(yaw * r) };
  const qx = { x: Math.sin(pitch * r), y: 0, z: 0, w: Math.cos(pitch * r) };
  const qz = { x: 0, y: 0, z: Math.sin(roll * r), w: Math.cos(roll * r) };
  return qmul(qmul(qy, qx), qz);
};

export class LamAvatar {
  constructor(container, zipUrl, opts = {}) {
    this.container = container;
    this.zipUrl = zipUrl;
    this.opts = opts;                      // { onProgress(0..1), headMotion: 1, gpuSort: false }
    this.renderer = null;
    this.target = null;                    // latest mouth values from the page (null = silent)
    this.mouth = { jawOpen: 0, mouthClose: 0, mouthFunnel: 0, mouthPucker: 0, mouthSmile: 0 };
    this.lastT = performance.now() / 1000;
    this.headMotion = opts.headMotion ?? 1;
    this.bones = [];
    this.nextBlink = 2 + Math.random() * 3;
  }

  /** resolves when the avatar is fully loaded and drawn */
  async load() {
    let ready;
    const drawn = new Promise(res => (ready = res));
    // the library is built around one avatar per page (a singleton)
    this.renderer = await GaussianSplatRenderer.getInstance(this.container, this.zipUrl, {
      getChatState: () => "Idle",
      getExpressionData: () => this.frame(),
      backgroundColor: "0xffffff",
      gpuAcceleratedSort: !!this.opts.gpuSort,  // false: splat depth sorting fully in the sort worker (no GPU read-back stalls)
      alpha: 0,                            // transparent: the box's own CSS background shows through
      downloadProgress: p => this.opts.onProgress?.(0.6 * p),
      loadProgress: p => { this.opts.onProgress?.(0.6 + 0.4 * p); if (p >= 1) ready(); },
    });
    if (!this.renderer) throw new Error("the avatar could not be loaded (see the console)");
    this.limitCamera();
    this.takeOverHeadMotion();
    this.countFrames();
    await drawn;                           // the splats arrive after the head model
    await new Promise(res => setTimeout(res, 1500));  // ... and fade in
    return this;
  }

  // ---------- performance counters: drawn frames and finished splat sorts ----------
  countFrames() {
    const v = this.renderer?.viewer;
    this.counts = { frames: 0, sorts: 0, t: performance.now() };
    if (!v) return;
    const render = v.render.bind(v);
    v.render = (...a) => { this.counts.frames++; return render(...a); };
  }
  /** frames drawn and sorts finished per second since the last call */
  stats() {
    const c = this.counts; if (!c) return { fps: 0, sortsPerSec: 0 };
    const now = performance.now(), s = Math.max(0.001, (now - c.t) / 1000);
    const out = { fps: c.frames / s, sortsPerSec: c.sorts / s };
    c.frames = 0; c.sorts = 0; c.t = now;
    return out;
  }

  /** mouth values for this moment, or null when not speaking */
  setMouth(values) { this.target = values; }

  // ---------- called by the renderer once per frame ----------
  frame() {
    const t = performance.now() / 1000;
    const sorting = !!this.renderer?.viewer?.sortRunning;          // count finished splat sorts
    if (this.counts && this.wasSorting && !sorting) this.counts.sorts++;
    this.wasSorting = sorting;
    const dt = Math.min(0.1, Math.max(0, t - this.lastT));
    this.lastT = t;

    // smooth the mouth: opens a little faster than it closes, like real speech
    const goal = this.target || { jawOpen: 0, mouthClose: 0, mouthFunnel: 0, mouthPucker: 0, mouthSmile: 0 };
    for (const k in this.mouth) {
      const g = goal[k] ?? 0, tau = g > this.mouth[k] ? 0.045 : 0.07;
      this.mouth[k] += (g - this.mouth[k]) * (1 - Math.exp(-dt / tau));
    }
    const m = this.mouth;

    // page track (5 values) -> ARKit shapes of the avatar. Scaled down: the track's full values open the
    // avatar's mouth much wider than real speech.
    const jaw = m.jawOpen * 0.55;
    const out = {
      jawOpen: jaw,
      mouthLowerDownLeft: jaw * 0.5, mouthLowerDownRight: jaw * 0.5,      // lower lip follows the jaw (teeth show)
      mouthFunnel: m.mouthFunnel * 0.6,
      mouthPucker: m.mouthPucker * 0.6,
      mouthSmileLeft: m.mouthSmile * 0.45, mouthSmileRight: m.mouthSmile * 0.45,
      mouthPressLeft: m.mouthClose * 0.5, mouthPressRight: m.mouthClose * 0.5,   // "p b m": lips pressed
    };

    // resting expression underneath
    const fade = Math.max(0, 1 - 2.5 * jaw);
    for (const k in REST) out[k] = (out[k] ?? 0) + REST[k] * (FADE.includes(k) ? fade : 1);

    // blink every 2.5-6 s
    if (t > this.nextBlink + 0.16) this.nextBlink = t + 2.5 + Math.random() * 3.5;
    const ph = t - this.nextBlink;
    const b = ph > 0 && ph < 0.16 ? Math.sin((ph / 0.16) * Math.PI) : 0;
    out.eyeBlinkLeft = Math.max(out.eyeBlinkLeft ?? 0, b);
    out.eyeBlinkRight = Math.max(out.eyeBlinkRight ?? 0, b);

    const full = {};
    for (const n of NAMES) full[n] = Math.min(1, Math.max(0, out[n] ?? 0));
    this.applyHeadMotion(t, jaw);
    return full;
  }

  // ---------- camera: a few degrees of turn only, no zoom, no pan ----------
  limitCamera() {
    const v = this.renderer?.viewer, c = v?.controls;
    if (!c) return;
    c.target.set(...LOOK_AT);
    v.camera.position.set(...CAMERA);
    c.update();
    const az = c.getAzimuthalAngle(), pol = c.getPolarAngle(), d = Math.PI / 180;
    c.minAzimuthAngle = az - YAW_DEG * d; c.maxAzimuthAngle = az + YAW_DEG * d;
    c.minPolarAngle = pol - PITCH_DEG * d; c.maxPolarAngle = pol + PITCH_DEG * d;
    c.enableZoom = false; c.enablePan = false; c.enableKeys = false;
    // The renderer makes TWO orbit controls (perspective + orthographic) and both listen to W/A/S/D on the whole
    // window, cancelling those keys - so text boxes on the page lost a/w/s/d (and Greek α, ς/σ, δ). Stop both.
    for (const k of [v.perspectiveControls, v.orthographicControls, c]) {
      if (!k) continue;
      try { if (k._domElementKeyEvents) k.stopListenToKeyEvents(); } catch { }
      k.keys = {}; k.enablePan = false;
    }
    this.home = { pos: v.camera.position.clone(), target: c.target.clone() };
  }
  /** the angle the user chose (camera position and target), so the video can use the same view */
  getView() {
    const v = this.renderer?.viewer;
    if (!v?.controls) return null;
    const p = v.camera.position, t = v.controls.target;
    return { position: [p.x, p.y, p.z], target: [t.x, t.y, t.z] };
  }
  resetAngle() {
    const v = this.renderer?.viewer;
    if (!v?.controls || !this.home) return;
    v.camera.position.copy(this.home.pos); v.controls.target.copy(this.home.target); v.controls.update();
  }

  // ---------- head motion: LAM's own clips turn the head up to 12 degrees at random, so we drive it ----------
  takeOverHeadMotion() {
    const r = this.renderer;
    if (!r?.mixer) return;
    r.mixer.stopAllAction();
    if (r.animManager) r.animManager.update = () => {};
    const bones = r.viewer?.skinModel?.skeleton?.bones ?? [];
    const world = (o) => {
      const chain = [];
      for (let p = o; p; p = p.parent) chain.unshift(p);
      return chain.reduce((q, p) => qmul(q, { x: p.quaternion.x, y: p.quaternion.y, z: p.quaternion.z, w: p.quaternion.w }), { x: 0, y: 0, z: 0, w: 1 });
    };
    for (const [name, share] of [["neckLower", 0.3], ["neckUpper", 0.3], ["head", 0.4]]) {
      const b = bones.find(x => x.name === name);
      if (b) this.bones.push({ bone: b, share, rest: { x: b.quaternion.x, y: b.quaternion.y, z: b.quaternion.z, w: b.quaternion.w },
                               parent: b.parent ? world(b.parent) : { x: 0, y: 0, z: 0, w: 1 } });
    }
  }
  applyHeadMotion(t, jaw) {
    if (!this.bones.length) return;
    const a = this.headMotion, TAU = Math.PI * 2, s = Math.min(1, jaw / 0.2);
    const yaw = a * (1.4 * Math.sin(TAU * 0.11 * t + 0.3) + 0.7 * Math.sin(TAU * 0.23 * t + 1.7));
    const pitch = a * (0.9 * Math.sin(TAU * 0.17 * t + 2.1) + 0.5 * Math.sin(TAU * 0.31 * t) + 1.0 * s * Math.sin(TAU * 1.3 * t));
    const roll = a * (0.7 * Math.sin(TAU * 0.07 * t + 0.9) + 0.3 * Math.sin(TAU * 0.19 * t + 2.6));
    for (const b of this.bones) {
      const D = qeuler(yaw * b.share, pitch * b.share, roll * b.share);     // in viewer axes ...
      const q = qmul(qmul(qmul(qinv(b.parent), D), b.parent), b.rest);   // ... turned into the bone's own frame
      b.bone.quaternion.set(q.x, q.y, q.z, q.w);
    }
  }
}
