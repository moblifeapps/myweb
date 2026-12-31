// presenter.js - the LAM talking presenter for DeckPersona on phones.
// One avatar is loaded at a time. The page decides when it is drawn, so preview and export use the same code.
// Head motion, camera angle and resting expression come from ImTalking's lam-avatar.js.
const NAMES = 'browDownLeft browDownRight browInnerUp browOuterUpLeft browOuterUpRight cheekPuff cheekSquintLeft cheekSquintRight eyeBlinkLeft eyeBlinkRight eyeLookDownLeft eyeLookDownRight eyeLookInLeft eyeLookInRight eyeLookOutLeft eyeLookOutRight eyeLookUpLeft eyeLookUpRight eyeSquintLeft eyeSquintRight eyeWideLeft eyeWideRight jawForward jawLeft jawOpen jawRight mouthClose mouthDimpleLeft mouthDimpleRight mouthFrownLeft mouthFrownRight mouthFunnel mouthLeft mouthLowerDownLeft mouthLowerDownRight mouthPressLeft mouthPressRight mouthPucker mouthRight mouthRollLower mouthRollUpper mouthShrugLower mouthShrugUpper mouthSmileLeft mouthSmileRight mouthStretchLeft mouthStretchRight mouthUpperUpLeft mouthUpperUpRight noseSneerLeft noseSneerRight tongueOut'.split(' ');
const PX = 480, BOX = 240;                 // drawn size in pixels, and the size of its (invisible) box on the page
const sleep = ms => new Promise(r => setTimeout(r, ms));
const qmul = (a, b) => ({ w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z, x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x, z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w });
const qinv = a => ({ x: -a.x, y: -a.y, z: -a.z, w: a.w }), qof = o => ({ x: o.quaternion.x, y: o.quaternion.y, z: o.quaternion.z, w: o.quaternion.w });
const qeuler = (yaw, pitch, roll) => { const r = Math.PI / 360; return qmul(qmul({ x: 0, y: Math.sin(yaw * r), z: 0, w: Math.cos(yaw * r) }, { x: Math.sin(pitch * r), y: 0, z: 0, w: Math.cos(pitch * r) }), { x: 0, y: 0, z: Math.sin(roll * r), w: Math.cos(roll * r) }); };

export class Presenter {
  constructor(box) { this.box = box; this.av = null; this.ready = false; this.url = null; this.face = {}; this.bones = []; this.lastT = null; this.queue = Promise.resolve(); }
  get canvas() { return this.av?.viewer.renderer.domElement || null; }
  get lost() { return !!this.av && this.av.viewer.renderer.getContext().isContextLost(); }

  /** Load an avatar zip (one after another when called quickly; only the newest one matters). */
  load(url, onProgress) {
    if (url === this.url && (this.ready || this.loading) && !this.lost) return this.queue;
    this.url = url; this.ready = false; this.loading = true;
    this.queue = this.queue.catch(() => {}).then(async () => {
      if (this.url !== url) return;
      try { await this._load(url, onProgress); } finally { if (this.url === url) this.loading = false; }
    });
    this.queue.catch(() => { if (this.url === url) this.url = null; });
    return this.queue;
  }
  async _load(url, onProgress) {
    const LAM = this.LAM ??= (await import('lam')).GaussianSplatRenderer;
    if (this.av) { this.av.render = () => {}; try { this.av.dispose(); } catch {} this.av = null; await sleep(100); }
    LAM.instance = undefined; this.box.replaceChildren(); LAM._canvas = document.createElement('canvas');
    this.face = {}; this.bones = [];
    let loaded; const drawn = new Promise(r => loaded = r);
    const av = await LAM.getInstance(this.box, url, { getChatState: () => 'Idle', getExpressionData: () => this._full(), backgroundColor: '0x000000',
      downloadProgress: p => onProgress?.(p), loadProgress: p => { if (p >= 1) loaded(); } });
    if (!av) throw new Error('This avatar could not be opened. Check the connection and try again.');
    const v = av.viewer; v.gpuAcceleratedSort = false;      // sort in the worker: phones stall when reading back from the GPU
    await Promise.race([drawn, sleep(90000).then(() => { throw new Error('The avatar took too long to load.'); })]);
    cancelAnimationFrame(v.requestFrameId);
    av.render = () => {};
    av.clock = { getDelta: () => 0 };
    const k = PX / BOX; v.devicePixelRatio = k; v.splatMesh.devicePixelRatio = k; v.renderer.setPixelRatio(k);
    v.renderer.setClearColor(0x000000, 0); v.shouldRender = () => true; v.renderer.domElement.style.pointerEvents = 'none';
    for (const c of new Set([v.perspectiveControls, v.orthographicControls, v.controls])) { if (!c) continue; try { if (c._domElementKeyEvents) c.stopListenToKeyEvents(); } catch {} c.keys = {}; c.enabled = false; }
    this.av = av; this._takeHead(v); await this._frame(); this.lastT = null; this.ready = true;
  }
  _full() {                                 // the face of this frame over a gently smiling resting expression
    const f = this.face, o = {}, k = Math.max(0, 1 - 2.5 * (f.jawOpen || 0)); for (const n of NAMES) o[n] = f[n] || 0;
    o.mouthPressLeft += .2 * k; o.mouthPressRight += .2 * k; o.mouthSmileLeft += .06; o.mouthSmileRight += .06;
    for (const n of NAMES) o[n] = Math.min(1, o[n]); return o;
  }
  _takeHead(v) {                            // LAM's own clips turn the head too far, so it is moved here instead
    const av = this.av; if (!av.mixer) return; av.mixer.stopAllAction(); if (av.animManager) av.animManager.update = () => {};
    const all = v.skinModel?.skeleton?.bones ?? [], world = o => { const c = []; for (let p = o; p; p = p.parent) c.unshift(p); return c.reduce((q, p) => qmul(q, qof(p)), { x: 0, y: 0, z: 0, w: 1 }); };
    for (const [name, share] of [['neckLower', .3], ['neckUpper', .3], ['head', .4]]) { const b = all.find(x => x.name === name); if (b) this.bones.push({ b, share, rest: qof(b), parent: b.parent ? world(b.parent) : { x: 0, y: 0, z: 0, w: 1 } }); }
  }
  _moveHead(t, jaw) {
    const S = (f, a) => Math.sin(Math.PI * 2 * f * t + a), s = Math.min(1, jaw / .2);
    const yaw = 1.4 * S(.11, .3) + .7 * S(.23, 1.7), pitch = .9 * S(.17, 2.1) + .5 * S(.31, 0) + s * S(1.3, 0), roll = .7 * S(.07, .9) + .3 * S(.19, 2.6);
    for (const { b, share, rest, parent } of this.bones) { const q = qmul(qmul(qmul(qinv(parent), qeuler(yaw * share, pitch * share, roll * share)), parent), rest); b.quaternion.set(q.x, q.y, q.z, q.w); }
  }
  _render() { this.LAM.prototype.render.call(this.av); cancelAnimationFrame(this.av.viewer.requestFrameId); }

  /** Draw the presenter with this face at time t (seconds). Returns its canvas; the same t is drawn only once. */
  draw(face, t) {
    if (!this.ready) return null;
    if (t !== this.lastT) {
      const f = { ...face }, slot = Math.floor(t / 4), at = slot * 4 + 1 + (Math.sin(slot * 12.9898) * 43758.5453 % 1 + 1) % 1 * 2, d = t - at;
      const k = d < 0 || d > .24 ? 0 : d < .08 ? d / .08 : d < .12 ? 1 : 1 - (d - .12) / .12;    // a blink every 3 to 5 seconds
      f.eyeBlinkLeft = Math.max(f.eyeBlinkLeft || 0, k); f.eyeBlinkRight = Math.max(f.eyeBlinkRight || 0, k);
      this.face = f; this._moveHead(t, f.jawOpen || 0); this._render(); this.lastT = t;
    }
    return this.canvas;
  }
  /** Resolves when the depth sort in the worker is idle, so exported frames have the right order. */
  async sortIdle() { const v = this.av?.viewer; if (!v) return; const t0 = performance.now(); while (v.sortRunning && performance.now() - t0 < 1500) await sleep(0); }

  async _frame() {                          // measure the outline, then zoom so the presenter stands on the bottom edge
    const N = 192, v = this.av.viewer, cam = v.camera, c = document.createElement('canvas'), R = Math.PI / 180; c.width = c.height = N; const g = c.getContext('2d', { willReadFrequently: true });
    const D = .72 / (2 * Math.tan(10 * R)), eye = 1.638;
    cam.fov = 20; v.controls?.target.set(0, eye, 0); cam.position.set(0, eye + Math.sin(6 * R) * D, Math.cos(6 * R) * D); cam.lookAt(0, eye, 0); cam.updateProjectionMatrix();
    const mesh = v.splatMesh, full = mesh.visibleRegionBufferRadius || mesh.maxSplatDistanceFromSceneCenter || mesh.visibleRegionRadius;
    mesh.visibleRegionRadius = mesh.visibleRegionFadeStartRadius = full; if (mesh.firstRenderTime > 0) mesh.firstRenderTime = performance.now() - 60000;
    let d, n = 0, was = -1, same = 0;
    for (let i = 0; i < 80 && same < 3; i++) {
      await this.sortIdle(); this._moveHead(0, 0); this._render(); g.clearRect(0, 0, N, N); g.drawImage(this.canvas, 0, 0, N, N); d = g.getImageData(0, 0, N, N).data;
      n = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 100) n++; same = n > N && Math.abs(n - was) < n * .01 ? same + 1 : 0; was = n; await sleep(16);
    }
    if (n < N) throw new Error('The avatar loaded but nothing was drawn. This phone may not support it.');
    const A = (x, y) => d[(y * N + x) * 4 + 3]; let top = -1, cut = N - 1;
    for (let y = 0; y < N && top < 0; y++) { let k = 0; for (let x = 0; x < N; x++) if (A(x, y) > 100) k++; if (k >= 3) top = y; }
    for (let y = N - 1; y > top; y--) { let k = 0; for (let x = 80; x < 112; x++) k += A(x, y); if (k / 32 >= 245) { cut = y - 2; break; } }
    let x0 = N, x1 = 0; for (let y = top; y < cut; y++) for (let x = 0; x < N; x++) if (A(x, y) > 30) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); }
    const side = Math.min(N, Math.max((x1 - x0) * 1.06, (cut - top) * 1.1));
    cam.setViewOffset(N, N, (x0 + x1) / 2 - side / 2, cut - side, side, side);
  }
}
