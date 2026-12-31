// engine.js - DeckPersona's own video engine (../pptxvideo/pptx-video.js) with two additions for phones:
//  1. the LAM presenter is part of every slide's frame, so transitions carry it along
//  2. the video is encoded in short pieces: when the phone suspends the page (another app, a locked screen),
//     only the current piece is made again
import { PptxVideo } from '../pptxvideo/pptx-video.js';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Reads a background clip frame by frame, looping. */
class Clip {
  constructor(MB, blob, W, H) { Object.assign(this, { MB, blob, W, H }); }
  async open() {
    const { Input, ALL_FORMATS, BlobSource, CanvasSink } = this.MB;
    this.input = new Input({ formats: ALL_FORMATS, source: new BlobSource(this.blob) });
    const tr = await this.input.getPrimaryVideoTrack(); if (!tr || !await tr.canDecode()) throw new Error('not readable');
    this.dur = await tr.computeDuration(); this.sink = new CanvasSink(tr, { width: this.W, height: this.H, fit: 'cover', poolSize: 4 }); return this;
  }
  async at(t) {
    const tt = t % this.dur;
    if (!this.it || tt < this.last) { await this.it?.return?.(); this.it = this.sink.canvases(); this.cur = (await this.it.next()).value || null; this.nxt = (await this.it.next()).value || null; }
    this.last = tt;
    while (this.nxt && this.nxt.timestamp <= tt) { this.cur = this.nxt; this.nxt = (await this.it.next()).value || null; }
    return this.cur?.canvas || null;
  }
  async close() { try { await this.it?.return?.(); } catch {} try { this.input?.dispose?.(); } catch {} }
}

/** A background clip playing in the preview. It is decoded like in the export, because iPhones often give no
 *  pictures from a <video> element that is not visible on the page. */
class LiveClip {
  constructor(blob, W, H) { Object.assign(this, { blob, W, H, frame: null, on: false, errors: 0 }); }
  play(pos) { this.t0 = performance.now() - pos * 1000; if (this.on) return; this.on = true; this.run = this._run(); }
  async _run() {
    while (this.on && !this.gone) {
      const began = performance.now();
      try {
        this.clip ??= await new Clip(await import('mediabunny'), this.blob, this.W, this.H).open();
        if (document.hidden) { await sleep(200); continue; }
        const c = await this.clip.at(Math.max(0, performance.now() - this.t0) / 1000);
        if (c) { this.frame = c; this.errors = 0; }
        if (performance.now() - began > 700) this.t0 += performance.now() - began;      // too slow or just back: carry on from here
      } catch (e) {                          // the phone closes decoders of a page in the background: open it again
        const old = this.clip; this.clip = null; await old?.close(); if (++this.errors > 3) { console.warn('background preview', e); this.bad = true; break; } await sleep(300);
      }
      await sleep(Math.max(4, 38 - (performance.now() - began)));
    }
    this.on = false;
  }
  /** Resolves when there is a picture (or none will come). */
  async first() { const t = performance.now(); while (!this.frame && !this.bad && !this.gone && performance.now() - t < 5000) await sleep(20); }
  pause() { this.on = false; }
  async close() { this.gone = true; this.on = false; await this.run; await this.clip?.close(); this.clip = null; }
}

export class PhoneVideo extends PptxVideo {
  /** settings.presenter = { place(i) -> { place, size } | null, face(i, ms) -> shapes, stage: Presenter } */
  _compose(seg, t, bgs = {}) { this._now = this.live != null ? null : seg.t0 + Math.min(t, seg.ms); super._compose(seg, t, bgs); }
  _composeSlide(ctx, i, frame, bg) {
    super._composeSlide(ctx, i, frame, bg);
    const p = this.s.presenter, cfg = p?.place(i); if (!cfg || !p.stage.ready) return;
    const live = this._now == null, c = p.stage.draw(live ? {} : p.face(this, this._now), live ? this.live : this._now / 1000);
    if (!c) return;
    const s = this.H * cfg.size / 100, m = this.W * .015, x = cfg.place === 'left' ? m : cfg.place === 'center' ? (this.W - s) / 2 : this.W - s - m;
    ctx.drawImage(c, x, this.H - s, s, s);
  }
  /* background clips in the preview (these replace the desktop engine's <video> elements) */
  async _syncVideos(indices, tg, play) {
    this.clips ??= new Map(); const want = new Map(); for (const i of indices) if (this.bgs[i]) want.set(this.bgs[i].source, i);
    for (const [src, c] of this.clips) if (!want.has(src)) c.pause();
    for (const [src, i] of want) { let c = this.clips.get(src); if (!c) this.clips.set(src, c = new LiveClip(src, this.W, this.H)); if (!c.on) await c.run; if (this.gone) return; c.play(this.bgTime(i, tg)); }
    await Promise.all([...want.keys()].map(src => this.clips.get(src).first()));
    if (!play) for (const src of want.keys()) this.clips.get(src).pause();
  }
  _videoFrames(indices) { const o = {}; for (const i of indices) { const c = this.bgs[i] && this.clips?.get(this.bgs[i].source)?.frame; if (c) o[i] = { src: c, w: c.width, h: c.height }; } return o; }
  pauseVideos() { for (const c of this.clips?.values() || []) c.pause(); }
  dispose() { this.gone = true; for (const c of this.clips?.values() || []) c.close(); this.clips?.clear(); super.dispose(); }

  /** Make the MP4. o = { signal, onProgress(done, total), onPause(bool) } */
  async exportPhone({ signal, onProgress, onPause } = {}) {
    const MB = await import('mediabunny'), fps = this.s.fps, total = Math.max(1, Math.round(this.totalMs / 1000 * fps));
    const codec = await MB.getFirstEncodableVideoCodec(['avc'], { width: this.W, height: this.H, bitrate: 4e6 });
    if (!codec) throw new Error('This browser cannot create H.264 videos. Use an up-to-date Chrome on Android, or Safari on iPhone.');
    if (!await MB.canEncodeAudio('aac', { numberOfChannels: 1, sampleRate: 48000, bitrate: 128e3 })) (await import('aac')).registerAacEncoder();
    this.live = null; this.resumed = 0;
    const abort = () => { if (signal?.aborted) throw new DOMException('Stopped', 'AbortError'); };
    let piece = Math.round(fps * 6), packets = [], config = null, fails = 0;
    for (let a = 0; a < total;) {
      abort();
      const b = Math.min(total, a + piece), seen = { hidden: document.hidden }, onHide = () => { if (document.hidden) seen.hidden = true; };
      document.addEventListener('visibilitychange', onHide);
      try {
        const got = await this._piece(MB, codec, a, b, total, signal, onProgress);
        if (config && !sameBytes(config.description, got.config?.description)) {   // pieces must share one H.264 header
          if (piece < total) { piece = total; packets = []; config = null; a = 0; continue; }
        }
        config ??= got.config; packets.push(...got.packets); a = b; fails = 0;
      } catch (e) {
        abort();
        if (!seen.hidden && !this.s.presenter?.stage.lost && ++fails > 2) throw e;
        console.warn('[piece again]', a, e);
        this.resumed++; onPause?.(true);
        while (document.hidden) { await sleep(300); abort(); }
        await sleep(600); await this._recover(); onPause?.(false);
      } finally { document.removeEventListener('visibilitychange', onHide); }
    }
    for (let k = 0; ; k++) {                 // sound is encoded, and the file written, once all pictures exist
      abort();
      try { return await this._mux(MB, codec, packets, config); }
      catch (e) { if (k > 2) throw e; console.warn('[file again]', e); while (document.hidden) await sleep(300); await sleep(600); }
    }
  }
  async _recover() {
    if (this._gl?.gl?.isContextLost?.()) this._gl = null;
    const st = this.s.presenter?.stage; if (st?.lost) { const u = st.url; st.url = null; await st.load(u); }
  }
  async _piece(MB, codec, a, b, total, signal, onProgress) {
    const packets = []; let config = null, ticks = 0, bad;
    const stuck = new Promise((_, no) => bad = no), timer = setInterval(() => { if (!document.hidden && ++ticks > 25) bad(new Error('The video encoder stopped responding.')); }, 1000);
    const safe = p => Promise.race([p, stuck]); stuck.catch(() => {});
    const out = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'fragmented' }), target: new MB.NullTarget() });
    const src = new MB.CanvasSource(this.out, { codec, bitrate: 4e6, keyFrameInterval: 2, onEncodedPacket: (p, m) => { if (m?.decoderConfig) config ??= m.decoderConfig; packets.push(p); } });
    const clips = new Map(), clip = s => { if (!clips.has(s)) clips.set(s, new Clip(MB, s, this.W, this.H).open().catch(e => { console.warn('background left out', e); (this.skipped ??= new Set()).add(s); return null; })); return clips.get(s); };
    try {
      out.addVideoTrack(src, { frameRate: this.s.fps }); await safe(out.start());
      let seg = null;
      for (let n = a; n < b; n++) {
        if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
        const tg = n * 1000 / this.s.fps, s = this.segs.find(x => tg < x.t0 + x.ms) || this.segs.at(-1);
        if (s !== seg) { seg = s; await safe(this._ensure(seg)); }
        const bgs = {};
        for (const i of this._segIdx(seg)) { const cfg = this.bgs[i]; if (!cfg) continue; const r = await safe(clip(cfg.source)), c = r && await safe(r.at(this._bgT(i, tg, seg))); bgs[i] = c ? { src: c, w: c.width, h: c.height } : null; }
        if (this.s.presenter?.stage.ready) await safe(this.s.presenter.stage.sortIdle());
        this._compose(seg, tg - seg.t0, bgs);
        if (this.s.presenter?.stage.lost) throw new Error('The phone stopped the 3D presenter.');
        await safe(src.add(n / this.s.fps, 1 / this.s.fps)); ticks = 0;
        if (n % 5 === 0) { onProgress?.(n, total); await sleep(0); }
      }
      await safe(out.finalize());
      if (!packets.length) throw new Error('No pictures were encoded.');
      return { packets, config };
    } catch (e) { out.cancel().catch(() => {}); throw e; }
    finally { clearInterval(timer); for (const p of clips.values()) p.then(r => r?.close()); }
  }
  async _mux(MB, codec, packets, config) {
    const out = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
    const v = new MB.EncodedVideoPacketSource(codec); out.addVideoTrack(v, { frameRate: this.s.fps });
    let a = null; if (this.hasNarration) { a = new MB.AudioBufferSource({ codec: 'aac', bitrate: 128e3 }); out.addAudioTrack(a); }
    await out.start();
    if (a) { await a.add(await this.narrationTrack(48000)); a.close(); }
    let first = true; for (const p of packets) { await v.add(p, first ? { decoderConfig: config } : undefined); first = false; }
    v.close(); await out.finalize();
    return new Blob([out.target.buffer], { type: 'video/mp4' });
  }
}
function sameBytes(a, b) {
  if (!a || !b) return a === b; const u = x => new Uint8Array(x.buffer || x, x.byteOffset || 0, x.byteLength), p = u(a), q = u(b);
  return p.length === q.length && p.every((x, i) => x === q[i]);
}
