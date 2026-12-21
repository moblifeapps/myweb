/* piper-lipsync-worker.js — MLApplications
 * Classic worker: Piper TTS (VITS ONNX voices) + the timing of every phoneme, for lip-sync without any lip-sync model.
 * Piper's model computes how many audio frames each phoneme lasts (a "Ceil" step inside the network). We add that
 * step's result as an extra output of the model when it is loaded, so every sentence comes back with exact timings.
 *
 * Messages in:
 *   { type:'load',  id, voice: {key, files} }        -> { type:'loaded', id, ms }
 *   { type:'speak', id, text, speed }                 -> one { type:'sentence', id, index, total, pcm, sampleRate,
 *                                                         visemes, vtimes, vdurations, words, wtimes, ms } per sentence,
 *                                                       then { type:'done', id }
 * Progress out: { type:'progress', id, loaded, total, label }
 */
/* global ort, createPiperPhonemize */
const HERE = self.location.href.replace(/[^/]*$/, '');          // .../tts/
importScripts(HERE + 'ort/ort.wasm.min.js', HERE + 'piper/piper_phonemize.js');

ort.env.wasm.wasmPaths = HERE + 'ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const HF_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
const OWN_BASE = HERE + 'voices/piper/';                       // our own copy (same paths as in voices.json)
const CACHE = 'mla-piper-voices-v1';                              // same cache as DeckPersona's page: voices download once

let session = null, config = null, loadedKey = null, durName = null;
let phonemizeWasm = null, phonemizeData = null;

async function cachedFetch(url, onProgress) {
  let cache = null;
  try { cache = await caches.open(CACHE); const hit = await cache.match(url); if (hit) return await hit.arrayBuffer(); } catch {}
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Download failed (${r.status}): ${url}`);
  const total = +r.headers.get('content-length') || 0;
  const reader = r.body.getReader();
  const parts = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    onProgress?.(got, total);
  }
  const blob = new Blob(parts);
  try { await cache?.put(url, new Response(blob)); } catch {}
  return await blob.arrayBuffer();
}

let threadScriptDone = false;
async function threadScript() {                                  // see tts-piper-worker.js: thread workers from a blob
  if (threadScriptDone || ort.env.wasm.numThreads <= 1) return;
  threadScriptDone = true;
  try {
    const r = await fetch(HERE + 'ort/ort-wasm-simd-threaded.mjs');
    if (!r.ok) throw new Error(r.status);
    const mjs = URL.createObjectURL(new Blob([await r.text()], { type: 'text/javascript' }));
    ort.env.wasm.wasmPaths = { mjs, wasm: HERE + 'ort/ort-wasm-simd-threaded.wasm' };
  } catch (e) { ort.env.wasm.numThreads = 1; }
}

async function ensurePhonemizer() {
  if (phonemizeWasm) return;
  const [w, d] = await Promise.all([
    fetch(HERE + 'piper/piper_phonemize.wasm').then(r => r.arrayBuffer()),
    fetch(HERE + 'piper/piper_phonemize.data').then(r => r.arrayBuffer()),
  ]);
  phonemizeWasm = w; phonemizeData = d;
}

async function phonemesMany(texts, espeakVoice) {
  await ensurePhonemizer();
  return await new Promise((resolve, reject) => {
    const out = [];
    createPiperPhonemize({
      wasmBinary: phonemizeWasm,
      getPreloadedPackage: () => phonemizeData,
      print: (line) => { try { out.push(JSON.parse(line)); } catch {} },
      printErr: () => {},
      locateFile: (u) => HERE + 'piper/' + u,
    }).then((m) => {
      try {
        m.callMain(['-l', espeakVoice, '--input', JSON.stringify(texts.map(text => ({ text }))), '--espeak_data', '/espeak-ng-data']);
        if (out.length === texts.length) resolve(out); else reject(new Error('Phonemizer returned ' + out.length + '/' + texts.length));
      } catch (e) { reject(e); }
    }, reject);
  });
}

/** Adds the outputs of every node of the given op type (e.g. "Ceil") as extra graph outputs of an ONNX model.
 *  Works on the raw protobuf bytes, so any Piper voice can report its phoneme durations. Returns {bytes, names}. */
function exposeOpOutputs(buf, opType) {
  const b = new Uint8Array(buf);
  const rv = (p) => { let x = 0, s = 1, c; do { c = b[p++]; x += (c & 127) * s; s *= 128; } while (c & 128); return [x, p]; };
  const each = (start, end, fn) => {
    let p = start;
    while (p < end) {
      const h = p; let key; [key, p] = rv(p);
      const no = Math.floor(key / 8), wt = key & 7;
      let s = p, e;
      if (wt === 0) { [, e] = rv(p); }
      else if (wt === 1) e = p + 8;
      else if (wt === 5) e = p + 4;
      else if (wt === 2) { let len; [len, s] = rv(p); e = s + len; }
      else throw new Error('Unsupported ONNX wire type ' + wt);
      if (fn(no, wt, s, e, h) === false) return;
      p = e;
    }
  };
  let g = null;
  each(0, b.length, (no, wt, s, e, h) => { if (no === 7 && wt === 2) { g = { s, e, h }; return false; } });
  if (!g) throw new Error('No graph in the model');
  const dec = new TextDecoder(), names = [];
  each(g.s, g.e, (no, wt, s, e) => {
    if (no !== 1 || wt !== 2) return;                 // nodes only
    let op = '', outs = [];
    each(s, e, (n2, w2, s2, e2) => {
      if (n2 === 2 && w2 === 2) outs.push(dec.decode(b.subarray(s2, e2)));
      if (n2 === 4 && w2 === 2) op = dec.decode(b.subarray(s2, e2));
    });
    if (op === opType) names.push(...outs);
  });
  if (!names.length) return { bytes: buf, names };
  const enc = new TextEncoder();
  const varint = (n) => { const o = []; while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
  const extra = [];
  for (const n of names) {
    const nb = [...enc.encode(n)];
    const vi = [0x0A, ...varint(nb.length), ...nb, 0x12, 4, 0x0A, 2, 0x08, 1];     // name + float tensor type
    extra.push(0x62, ...varint(vi.length), ...vi);                                // GraphProto.output (field 12)
  }
  const glen = g.e - g.s + extra.length;
  const head = [0x3A, ...varint(glen)];                                           // ModelProto.graph (field 7)
  const out = new Uint8Array(g.h + head.length + glen + (b.length - g.e));
  out.set(b.subarray(0, g.h), 0);
  let o = g.h; out.set(head, o); o += head.length;
  out.set(b.subarray(g.s, g.e), o); o += g.e - g.s;
  out.set(extra, o); o += extra.length;
  out.set(b.subarray(g.e), o);
  return { bytes: out.buffer, names };
}

/** a voice file from our website, or from Hugging Face when we don't have it */
async function voiceFile(path, onProgress) {
  try { return await cachedFetch(OWN_BASE + path, onProgress); }
  catch (e) { return await cachedFetch(HF_BASE + path, onProgress); }
}

async function load(id, voice) {
  if (loadedKey === voice.key && session) return;
  const t0 = performance.now();
  const files = Object.keys(voice.files || {});
  const model = files.find(f => f.endsWith('.onnx'));
  const cfg = files.find(f => f.endsWith('.onnx.json'));
  if (!model || !cfg) throw new Error('Voice has no model files: ' + voice.key);
  config = JSON.parse(new TextDecoder().decode(await voiceFile(cfg)));
  const size = voice.files[model]?.size_bytes || 0;
  const buf = await voiceFile(model, (got, total) =>
    postMessage({ type: 'progress', id, loaded: got, total: total || size, label: voice.key }));
  let bytes = buf, names = [];
  try { ({ bytes, names } = exposeOpOutputs(buf, 'Ceil')); } catch (e) { bytes = buf; names = []; }
  await threadScript();
  session = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ['wasm'] });
  durName = names.find(n => session.outputNames.includes(n)) || null;
  loadedKey = voice.key;
  await ensurePhonemizer();
  return performance.now() - t0;
}

// ---- phonemes (IPA, as espeak-ng writes them) -> Oculus visemes ----
const VIS = {};
const set = (v, chars) => { for (const c of chars) VIS[c] = v; };
set('PP', 'pbmɱ'); set('FF', 'fvʋ'); set('TH', 'θð'); set('DD', 'tdʈɖ'); set('kk', 'kɡgqŋxɣχʔh');
set('CH', 'ʃʒʧʤɕʑcɟçʝ'); set('SS', 'szʂʐ'); set('nn', 'nlɲɳɾɫʎɭ'); set('RR', 'ɹrɻʁʀ');
set('aa', 'aɑɐæʌä'); set('E', 'eɛəɚɜɝø'); set('I', 'iɪjyʏɨ'); set('O', 'oɔɒœ'); set('U', 'uʊwɯ');
const visemeOf = (p, prev) => {
  if (p === ' ' || /[.,!?;:…"'«»()\-—]/.test(p)) return 'sil';
  return VIS[p] || prev || 'sil';                                // stress/length marks keep the previous mouth
};

/** ids exactly like Piper ("^", phoneme + "_" ..., "$") with a label per id: the phoneme, or null for "_"/"^"/"$" */
function voiceIds(ph) {
  const map = config.phoneme_id_map;
  const ids = [], labels = [];
  if (!map) { const n = config.num_symbols || 256; for (const i of ph.phoneme_ids) if (i < n) { ids.push(i); labels.push(null); } return { ids, labels }; }
  const pad = map['_'] || [0];
  for (const i of (map['^'] || [1])) { ids.push(i); labels.push(null); }
  for (const p of ph.phonemes || []) if (map[p]) {
    for (const i of map[p]) { ids.push(i); labels.push(p); }
    for (const i of pad) { ids.push(i); labels.push('_'); }
  }
  for (const i of (map['$'] || [2])) { ids.push(i); labels.push(null); }
  return { ids, labels };
}

function sentences(text) {
  const parts = text.replace(/\s+/g, ' ').match(/[^.!?;:…。]+[.!?;:…。]*\s*/g) || [text];
  return parts.map(s => s.trim()).filter(Boolean);
}

/** viseme track for one sentence from the phoneme labels and their sample counts */
function track(labels, samples, sr, sentence) {
  const visemes = [], vtimes = [], vdurations = [], wstarts = [];
  let t = 0, prev = 'sil', inWord = false;
  for (let i = 0; i < labels.length; i++) {
    const ms = samples[i] / sr * 1000;
    const p = labels[i];
    let v;
    if (p === null) v = 'sil';
    else if (p === '_') v = prev;                                // the blank after a phoneme belongs to it
    else v = visemeOf(p, prev);
    if (p !== null && p !== '_') {
      const isSpace = p === ' ';
      if (!isSpace && !inWord) wstarts.push(t);
      inWord = !isSpace;
    }
    if (ms > 0) {
      if (visemes.length && visemes[visemes.length - 1] === v && vtimes[vtimes.length - 1] + vdurations[vdurations.length - 1] === t) vdurations[vdurations.length - 1] += ms;
      else { visemes.push(v); vtimes.push(t); vdurations.push(ms); }
    }
    t += ms; prev = v === 'sil' && p !== '_' ? 'sil' : v;
  }
  // words of the sentence, each with the start time of its phoneme group (counts can differ a little: numbers etc.)
  const words = sentence.split(/\s+/).filter(Boolean);
  const wtimes = words.map((_, i) => wstarts.length ? wstarts[Math.min(wstarts.length - 1, Math.floor(i * wstarts.length / words.length))] : (t * i / words.length));
  return { visemes, vtimes, vdurations, words, wtimes };
}

async function speak(id, text, speed = 1) {
  if (!session || !config) throw new Error('No Piper voice loaded');
  const sr = config.audio.sample_rate;
  const inf = config.inference || {};
  const scales = new Float32Array([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / Math.max(0.3, speed), inf.noise_w ?? 0.8]);
  const multi = Object.keys(config.speaker_id_map || {}).length > 0;
  const list = sentences(text);
  const allPh = await phonemesMany(list, config.espeak.voice);
  for (let k = 0; k < list.length; k++) {
    if (cancelled.has(id)) { cancelled.delete(id); throw new Error('Cancelled'); }
    const t0 = performance.now();
    const { ids, labels } = voiceIds(allPh[k]);
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor('float32', scales, [3]),
    };
    if (multi) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
    const res = await session.run(feeds);
    const pcm = res.output.data;
    // samples per phoneme: from the model's own durations, else spread evenly (fallback)
    let samples;
    const dur = durName && res[durName]?.data;
    if (dur && dur.length === ids.length) {
      const frames = Array.from(dur, Number), sum = frames.reduce((a, b) => a + b, 0) || 1;
      const hop = pcm.length / sum;                              // 256 for Piper voices
      samples = frames.map(f => f * hop);
    } else {
      samples = ids.map(() => pcm.length / ids.length);
    }
    const tr = track(labels, samples, sr, list[k]);
    const out = new Float32Array(pcm);
    postMessage({ type: 'sentence', id, index: k, total: list.length, pcm: out, sampleRate: sr, ...tr,
                  exact: !!(dur && dur.length === ids.length), ms: performance.now() - t0 }, [out.buffer]);
  }
}

const cancelled = new Set();
self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'cancel') { cancelled.add(m.target); return; }
  try {
    if (m.type === 'load') {
      const ms = await load(m.id, m.voice);
      postMessage({ type: 'loaded', id: m.id, ms, threads: ort.env.wasm.numThreads, durations: !!durName });
    } else if (m.type === 'speak') {
      await speak(m.id, m.text, m.speed);
      postMessage({ type: 'done', id: m.id });
    }
  } catch (err) {
    postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
  }
};
