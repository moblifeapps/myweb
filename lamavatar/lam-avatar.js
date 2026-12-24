// lam-avatar.js — LAM Gaussian-splat talking avatar for mlapplications.com pages.
// Usage:
//   import { LamAvatar } from "./lamavatar/lam-avatar.js";
//   const avatar = new LamAvatar(document.getElementById("avatarBox"), "./lamavatar/avatar.zip");
//   await avatar.load();
//   avatar.setMouth({ jawOpen, mouthClose, mouthFunnel, mouthPucker, mouthSmile });  // every frame while speaking
//   avatar.setMouth(null);                                                          // silent
//   avatar.setTrack(csvText);  await avatar.play(audioUrl);  avatar.stop();         // NeuroSync lip-sync (60 fps CSV) with its audio
//   const blob = await avatar.exportMp4({ audioUrl, width: 1920, height: 1080, fps: 30, background: "#ffffff", onProgress, signal });
// The avatar always idles on its own: resting expression, blinking, small head motion.
// Mouth values are smoothed here, so a coarse track (e.g. 20 rows per second) still looks fluid.

import { GaussianSplatRenderer } from "./gaussian-splat-renderer-for-lam.module.js";
// MP4 writer around the browser's own encoders (WebCodecs): mediabunny (MPL-2.0), the site's copy in /mediabunny, loaded on first export
const loadMediabunny = () => import("../mediabunny/mediabunny.min.mjs");

// the 52 ARKit shapes, in the renderer's order (it expects every one of them each frame)
const NAMES = ["browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight", "cheekPuff", "cheekSquintLeft", "cheekSquintRight", "eyeBlinkLeft", "eyeBlinkRight", "eyeLookDownLeft", "eyeLookDownRight", "eyeLookInLeft", "eyeLookInRight", "eyeLookOutLeft", "eyeLookOutRight", "eyeLookUpLeft", "eyeLookUpRight", "eyeSquintLeft", "eyeSquintRight", "eyeWideLeft", "eyeWideRight", "jawForward", "jawLeft", "jawOpen", "jawRight", "mouthClose", "mouthDimpleLeft", "mouthDimpleRight", "mouthFrownLeft", "mouthFrownRight", "mouthFunnel", "mouthLeft", "mouthLowerDownLeft", "mouthLowerDownRight", "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight", "mouthRollLower", "mouthRollUpper", "mouthShrugLower", "mouthShrugUpper", "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight", "mouthUpperUpLeft", "mouthUpperUpRight", "noseSneerLeft", "noseSneerRight", "tongueOut"];

// how far the visitor may turn the avatar with the mouse
const YAW_DEG = 8, PITCH_DEG = 4;
// Camera: a portrait lens (20°) from about 1 m, a little above the eyes, looking slightly down (ELEV_DEG): the
// most natural pose (a wide lens close to the face, or a camera below the eyes, makes the head look tilted back).
// Each avatar is framed by its own outline, measured once after loading (fitToAvatar): the bottom of the picture
// where the body is still solid (LAM avatars fade out below the shoulders, at a height that depends on the
// photo), the top of the hair with a little room above it. The eyes are at y = 1.678 in every LAM avatar.
const EYE_Y = 1.678, FOV = 20, ELEV_DEG = 6;
export const FRAMINGS = {
  closeup:   { h: [0.26, 0.36], headroom: 0.06, fallback: 0.000 },   // visible height at the face, metres (default)
  shoulders: { h: [0.36, 0.50], headroom: 0.09, fallback: -0.030 },  // head and shoulders
};   // no wider shot: LAM avatars end just below the shoulders
const T0 = [0, EYE_Y - 0.04, 0];                       // the reference point the framing is measured from
const RAD = Math.PI / 180;
const VIEW = { dir: [0, Math.sin(ELEV_DEG * RAD), Math.cos(ELEV_DEG * RAD)],   // from the target to the camera
               up:  [0, Math.cos(ELEV_DEG * RAD), -Math.sin(ELEV_DEG * RAD)] }; // "up" in the picture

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
    this.framing = FRAMINGS[opts.framing] ? opts.framing : "closeup";
    this.expression = opts.expression ?? 1;  // scales the lip-sync track (the page's "Expression Scale")
    this.track = null;                     // { fps, frames: [[52 values in NAMES order]] }
    this.audio = new Audio();
    this.audio.addEventListener("ended", () => this.opts.onPlayEnd?.());
    this.exportT = null;                   // while exporting, time comes from the frame number
  }

  // ---------- lip-sync track (NeuroSync / LiveLink CSV: Timecode,BlendshapeCount,EyeBlinkLeft,...) ----------
  setTrack(csvText, fps = 60) {
    if (!csvText) { this.track = null; return; }
    const lines = csvText.trim().split(/\r?\n/);
    const head = lines[0].split(",").map(h => h.trim().toLowerCase());
    const idx = NAMES.map(n => head.indexOf(n.toLowerCase()));
    const frames = lines.slice(1).map(l => { const c = l.split(","); return idx.map(j => (j >= 0 ? parseFloat(c[j]) || 0 : 0)); });
    this.track = { fps, frames };
  }
  get trackSeconds() { return this.track ? this.track.frames.length / this.track.fps : 0; }
  /** plays the audio with the lip-sync track from the start */
  async play(audioUrl) {
    if (audioUrl && this.audio.src !== new URL(audioUrl, location.href).href) this.audio.src = audioUrl;
    this.audio.currentTime = 0;
    await this.audio.play();
  }
  stop() { this.audio.pause(); this.audio.currentTime = 0; }
  get playing() { return !this.audio.paused && !this.audio.ended; }
  now() { return this.exportT ?? performance.now() / 1000; }
  trackTime() {
    if (this.exportT != null) return this.exportT;
    return this.playing ? this.audio.currentTime : null;
  }
  trackRow(t) {
    const tr = this.track;
    if (!tr || t == null || !tr.frames.length) return null;
    const i = Math.floor(t * tr.fps);
    return i >= 0 && i < tr.frames.length ? tr.frames[i] : null;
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
    try { await this.fitToAvatar(); } catch (e) { console.warn("framing:", e); }
    this.limitCamera();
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
    const t = this.now();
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
    const row = this.trackRow(this.trackTime());
    let out, jaw;
    if (row) {
      // NeuroSync lip-sync: every shape of the row, scaled by the page's Expression Scale
      out = {};
      NAMES.forEach((n, k) => { if (row[k]) out[n] = row[k] * this.expression; });
      jaw = out.jawOpen ?? 0;
    } else {
    // page track (5 values) -> ARKit shapes of the avatar. Scaled down: the track's full values open the
    // avatar's mouth much wider than real speech.
    jaw = m.jawOpen * 0.55;
    out = {
      jawOpen: jaw,
      mouthLowerDownLeft: jaw * 0.5, mouthLowerDownRight: jaw * 0.5,      // lower lip follows the jaw (teeth show)
      mouthFunnel: m.mouthFunnel * 0.6,
      mouthPucker: m.mouthPucker * 0.6,
      mouthSmileLeft: m.mouthSmile * 0.45, mouthSmileRight: m.mouthSmile * 0.45,
      mouthPressLeft: m.mouthClose * 0.5, mouthPressRight: m.mouthClose * 0.5,   // "p b m": lips pressed
    };
    }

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

  // ---------- video: render frame by frame at a fixed time step and encode an MP4 in the page ----------
  // The library's own loop (requestAnimationFrame + wall clock) is stopped. For each frame we do what its render()
  // does, with dt = 1/fps, at the video's own size, and copy the canvas to the encoder in the same task.
  /** resolves when the splat sort (in its worker) is idle, so a frame is drawn with its own depth order */
  async sortIdle(maxMs = 1500) {
    const v = this.renderer.viewer, t0 = performance.now();
    while (v.sortRunning && performance.now() - t0 < maxMs) await new Promise(res => setTimeout(res, 1));
  }
  async stepFrame(dt) {
    const r = this.renderer, v = r.viewer;
    await this.sortIdle();                     // a sort still running would make update() skip this frame's sort
    r.chatState = "Idle";
    r.expressionData = r.updateBS(this.frame());
    if (r.mixer) r.mixer.update(dt);
    if (r.motioncfg) {
      for (const k in r.expressionData) {
        const off = r.motioncfg.offset[k], sc = r.motioncfg.scale[k];
        if (off !== undefined && sc !== undefined) r.expressionData[k] = r.expressionData[k] * sc + off;
      }
    }
    r.setExpression();
    v.update(v.renderer, v.camera);            // moves the splats and starts their sort
    await this.sortIdle();
    v.render();
  }

  /** the viewer renders at exactly w x h (device pixels) until the returned function is called */
  renderAtSize(w, h) {
    const v = this.renderer.viewer, gl = v.renderer, mesh = v.splatMesh;
    const saved = { dims: v.getRenderDimensions, vdpr: v.devicePixelRatio, mdpr: mesh?.devicePixelRatio, pr: gl.getPixelRatio() };
    v.resizeObserver?.disconnect();
    v.getRenderDimensions = (o) => { o.x = w; o.y = h; };
    v.devicePixelRatio = 1;
    if (mesh) mesh.devicePixelRatio = 1;
    gl.setPixelRatio(1);
    gl.setSize(w, h, false);
    return () => {
      v.getRenderDimensions = saved.dims;
      v.devicePixelRatio = saved.vdpr;
      if (mesh) mesh.devicePixelRatio = saved.mdpr;
      gl.setPixelRatio(saved.pr);
      const d = { x: 0, y: 0 }; v.getRenderDimensions(d);
      gl.setSize(d.x, d.y, false);
      v.resizeObserver?.observe(v.rootElement);
    };
  }

  /**
   * @param o { audioUrl, width, height, fps, tail (s of silence after the voice), maxSeconds,
   *            background: "#rrggbb" | { type: "image", url } | { type: "video", url } (filled to the frame, a video loops),
   *            onProgress(done 0..1, frame, total), signal (AbortSignal) }
   * @returns Blob (video/mp4)
   */
  async exportMp4(o) {
    if (!this.track) throw new Error("No lip-sync track.");
    const r = this.renderer, v = r?.viewer;
    if (!v) throw new Error("The avatar is not loaded.");
    if (!window.isSecureContext || !("VideoEncoder" in window)) throw new Error("This browser can't encode video (WebCodecs).");
    const mb = await loadMediabunny();
    const fps = o.fps || 30, W = (o.width || 1280) & ~1, H = (o.height || 720) & ~1;

    // the audio, decoded at 48 kHz, with a short silence at the end so the last word isn't cut
    const bytes = await (await fetch(o.audioUrl)).arrayBuffer();
    const ac = new OfflineAudioContext(1, 48000, 48000);
    const voice = await ac.decodeAudioData(bytes);
    const tail = o.tail ?? 0.4;
    const pcm = new AudioBuffer({ numberOfChannels: voice.numberOfChannels, sampleRate: 48000,
                                  length: Math.ceil((voice.duration + tail) * 48000) });
    for (let c = 0; c < voice.numberOfChannels; c++) pcm.copyToChannel(voice.getChannelData(c), c);
    if (o.maxSeconds && voice.duration > o.maxSeconds)
      throw new Error(`The speech is ${Math.ceil(voice.duration / 60)} minutes long: a video can be ${Math.round(o.maxSeconds / 60)} minutes at most.`);
    const total = Math.max(1, Math.round(pcm.duration * fps));

    const vcodec = await mb.getFirstEncodableVideoCodec(["avc", "hevc", "vp9", "av1"], { width: W, height: H });
    const acodec = await mb.getFirstEncodableAudioCodec(["aac", "opus"], { numberOfChannels: pcm.numberOfChannels, sampleRate: 48000 });
    if (!vcodec || !acodec) throw new Error(`No encoder on this PC for ${W}x${H} (video: ${vcodec ?? "none"}, audio: ${acodec ?? "none"}).`);

    const out = document.createElement("canvas");
    out.width = W; out.height = H;
    const ctx = out.getContext("2d");
    const bg = await this.backgroundPainter(o.background, W, H, fps, total, mb);
    const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: "in-memory" }), target: new mb.BufferTarget() });
    const video = new mb.CanvasSource(out, { codec: vcodec, bitrate: mb.QUALITY_HIGH, keyFrameInterval: 2 });
    output.addVideoTrack(video, { frameRate: fps });
    const audio = new mb.AudioBufferSource({ codec: acodec, bitrate: mb.QUALITY_HIGH });
    output.addAudioTrack(audio);
    await output.start();
    await audio.add(pcm);
    audio.close();

    this.stop();
    cancelAnimationFrame(v.requestFrameId);
    this.nextBlink = 1.2;                                // blinks on the video's own clock
    const restoreSize = this.renderAtSize(W, H);
    const gl = v.renderer.domElement;
    // one display frame per video frame lets the splat sort (in a worker) keep up; the timer keeps going if the
    // window is hidden and the browser stops drawing
    const tick = () => new Promise(res => { let done = false; const go = () => { if (!done) { done = true; res(); } };
                                           requestAnimationFrame(go); setTimeout(go, 50); });
    // the avatar's fade-in ("scene reveal") goes on a step per update: finish it, then a few unrecorded frames
    const mesh = v.splatMesh;
    if (mesh) {
      const full = mesh.visibleRegionBufferRadius || mesh.maxSplatDistanceFromSceneCenter || mesh.visibleRegionRadius;
      mesh.visibleRegionRadius = mesh.visibleRegionFadeStartRadius = full;
      if (mesh.firstRenderTime > 0) mesh.firstRenderTime = performance.now() - 60000;
    }
    this.exportT = 0;
    // warm-up frames, until the avatar is really on the canvas (right after loading, the first draws can be empty)
    const probe = document.createElement("canvas"); probe.width = probe.height = 16;
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    for (let k = 0; k < 40; k++) {
      await tick(); await this.stepFrame(0);
      if (k < 2) continue;
      pctx.clearRect(0, 0, 16, 16); pctx.drawImage(gl, 0, 0, 16, 16);
      const px = pctx.getImageData(0, 0, 16, 16).data;
      let drawn = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 20) drawn++;
      if (drawn > 4) break;
    }
    let pending = null;
    try {
      for (let n = 0; n < total; n++) {
        if (o.signal?.aborted) throw new DOMException("Stopped.", "AbortError");
        await tick();
        this.exportT = n / fps;
        await this.stepFrame(1 / fps);
        await bg.paint(ctx, n);                          // under the half-transparent edges of the splats
        ctx.drawImage(gl, 0, 0, W, H);                   // same task as the render: the frame is still there
        if (pending) await pending;
        pending = video.add(n / fps, 1 / fps);           // the canvas is copied now, encoding runs meanwhile
        if (n % 5 === 0) o.onProgress?.(n / total, n, total);
      }
      if (pending) await pending;
      video.close();
      await output.finalize();
    } catch (e) {
      await output.cancel().catch(() => {});
      throw e;
    } finally {
      bg.close();
      this.exportT = null;
      this.nextBlink = performance.now() / 1000 + 2;
      restoreSize();
      r.clock?.getDelta();                               // no jump in the idle motion after the pause
      r.render();                                        // the library's live loop again
    }
    o.onProgress?.(1, total, total);
    return new Blob([output.target.buffer], { type: "video/mp4" });
  }

  /** draws the video's background for frame n: a colour, a picture (cover) or a looping video (cover, frame-exact) */
  async backgroundPainter(bg, W, H, fps, total, mb) {
    const cover = (ctx, img, iw, ih) => {
      const k = Math.max(W / iw, H / ih), w = iw * k, h = ih * k;
      ctx.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
    };
    if (bg && bg.type === "image") {
      const img = await createImageBitmap(await (await fetch(bg.url)).blob());
      return { paint: (ctx) => { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H); cover(ctx, img, img.width, img.height); },
               close: () => img.close() };
    }
    if (bg && bg.type === "video") {
      const input = new mb.Input({ source: new mb.BlobSource(await (await fetch(bg.url)).blob()), formats: mb.ALL_FORMATS });
      const track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) throw new Error("This background video can't be decoded here: use an MP4 (H.264) or WebM video.");
      const first = await track.getFirstTimestamp(), dur = Math.max(0.04, (await track.computeDuration()) - first);
      // one pass in time order, looping: frame n shows the video at (n / fps) modulo its length
      function* times() { for (let n = 0; n < total; n++) yield first + ((n / fps) % dur); }
      const sink = new mb.CanvasSink(track, { width: W, height: H, fit: "cover", poolSize: 2 });
      const it = sink.canvasesAtTimestamps(times());
      let last = null;
      return {
        paint: async (ctx) => {
          const r = await it.next();
          if (!r.done && r.value) last = r.value.canvas;
          ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
          if (last) ctx.drawImage(last, 0, 0, W, H);
        },
        close: () => { try { it.return?.(); } catch { } try { input.dispose?.(); } catch { } },
      };
    }
    const color = typeof bg === "string" && bg ? bg : "#ffffff";
    return { paint: (ctx) => { ctx.fillStyle = color; ctx.fillRect(0, 0, W, H); }, close: () => {} };
  }

  // ---------- camera: a few degrees of turn only, no zoom, no pan ----------
  /** "closeup" | "shoulders" | "wide": moves the camera there, facing the avatar */
  setFraming(name) {
    if (!FRAMINGS[name]) return;
    this.framing = name;
    this.limitCamera();
  }
  /** camera target and position for a framing: from the avatar's measured outline, or a fixed fallback */
  placement(name = this.framing) {
    const f = FRAMINGS[name] || FRAMINGS.closeup, tan = Math.tan(FOV * RAD / 2);
    let H = f.h[1], center = f.fallback;                 // centre: along the picture's "up", from T0
    if (this.fit) {
      const { top, cut } = this.fit;
      let bottom = cut + 0.010;                          // a centimetre above the fade: all solid in the picture
      H = (top - bottom) / (1 - f.headroom);
      if (H > f.h[1]) { H = f.h[1]; bottom = top + f.headroom * H - H; }   // long bust: keep the face big
      if (H < f.h[0]) H = f.h[0];                                          // short bust: more room above
      center = bottom + H / 2;
    }
    const target = T0.map((x, i) => x + VIEW.up[i] * center);
    const D = H / (2 * tan);
    return { target, camera: target.map((x, i) => x + VIEW.dir[i] * D), height: H };
  }

  /**
   * Measures the avatar's outline once: one small frame from far away (hidden: the loop is paused), then from its
   * alpha the top of the hair and the lowest height where the body is still solid, in metres along the picture's
   * up direction from T0. -> this.fit = { top, cut }
   */
  async fitToAvatar() {
    const r = this.renderer, v = r?.viewer, c = v?.controls;
    if (!c) return;
    const N = 192, H0 = 0.72, D0 = H0 / (2 * Math.tan(FOV * RAD / 2));
    if (v.camera.isPerspectiveCamera && v.camera.fov !== FOV) { v.camera.fov = FOV; v.camera.updateProjectionMatrix(); }
    c.minAzimuthAngle = c.minPolarAngle = -Infinity; c.maxAzimuthAngle = c.maxPolarAngle = Infinity;
    c.minPolarAngle = 0; c.maxPolarAngle = Math.PI;
    c.target.set(...T0);
    v.camera.position.set(...T0.map((x, i) => x + VIEW.dir[i] * D0));
    c.update();
    cancelAnimationFrame(v.requestFrameId);
    const restore = this.renderAtSize(N, N);
    const gl = v.renderer.domElement;
    const probe = document.createElement("canvas"); probe.width = probe.height = N;
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    const mesh = v.splatMesh;
    if (mesh) { const full = mesh.visibleRegionBufferRadius || mesh.maxSplatDistanceFromSceneCenter || mesh.visibleRegionRadius;
                mesh.visibleRegionRadius = mesh.visibleRegionFadeStartRadius = full; }
    const wasT = this.exportT, wasHead = this.headMotion;
    this.exportT = 0; this.headMotion = 0;
    let px = null;
    try {
      for (let k = 0; k < 40; k++) {
        await new Promise(res => setTimeout(res, 0));
        await this.stepFrame(0);
        ctx.clearRect(0, 0, N, N); ctx.drawImage(gl, 0, 0, N, N);
        const d = ctx.getImageData(0, 0, N, N).data;
        let drawn = 0; for (let i = 3; i < d.length; i += 16) if (d[i] > 200) drawn++;
        if (k >= 3 && drawn > N) { px = d; break; }
      }
    } finally {
      this.exportT = wasT; this.headMotion = wasHead;
      restore();
      r.clock?.getDelta();
      r.render();                                        // the live loop again
    }
    if (!px) return;
    const a = (x, y) => px[(y * N + x) * 4 + 3];
    let topRow = -1, cutRow = -1;
    for (let y = 0; y < N && topRow < 0; y++) { let n = 0; for (let x = 0; x < N; x++) if (a(x, y) > 100) n++; if (n >= 3) topRow = y; }
    const x0 = Math.round(N * 0.42), x1 = Math.round(N * 0.58);
    for (let y = N - 1; y >= 0 && cutRow < 0; y--) {      // the lowest row whose middle is solid (neck, chest)
      let sum = 0; for (let x = x0; x < x1; x++) sum += a(x, y);
      if (sum / (x1 - x0) >= 245) cutRow = y;
    }
    if (topRow < 0 || cutRow <= topRow) return;
    const u = row => H0 * (0.5 - (row + 0.5) / N);
    this.fit = { top: u(topRow), cut: u(cutRow) };
  }

  limitCamera() {
    const v = this.renderer?.viewer, c = v?.controls;
    if (!c) return;
    const pl = this.placement();
    if (v.camera.isPerspectiveCamera && v.camera.fov !== FOV) { v.camera.fov = FOV; v.camera.updateProjectionMatrix(); }
    c.minAzimuthAngle = c.minPolarAngle = -Infinity; c.maxAzimuthAngle = c.maxPolarAngle = Infinity;
    c.minPolarAngle = 0; c.maxPolarAngle = Math.PI;
    c.target.set(...pl.target);
    v.camera.position.set(...pl.camera);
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
