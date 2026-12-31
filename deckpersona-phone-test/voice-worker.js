/* voice-worker.js - the site's own Piper worker plus lip-sync, on ONE copy of ONNX Runtime.
 * ONNX Runtime reserves up to 4 GB of address space when it starts. iPhones refuse a second reservation of that size
 * ("RangeError: Out of memory"), so voice and lips share one copy here, and its limit is lowered (?mb=...).
 * Extra message: { type:'lips', id, pcm: Float32Array at 16 kHz } -> { type:'lips', id, frames } */
const CAP = Math.max(64, +(new URL(self.location.href).searchParams.get('mb') || 1024)) * 16;   // in 64 KB pages
const Memory0 = WebAssembly.Memory;
WebAssembly.Memory = function (d) { return new Memory0(d && d.maximum > CAP ? { ...d, maximum: CAP } : d); };
WebAssembly.Memory.prototype = Memory0.prototype;

self.WORKER_URL = new URL('../pptxvideo/tts-piper-worker.js', self.location.href).href;     // where that worker finds its files
importScripts(self.WORKER_URL);
const piper = self.onmessage, LIB = 'https://cdn.jsdelivr.net/npm/callable-lipsync@0.9.0/';
let lip = null;
async function lips(pcm) {
  lip ??= (async () => {
    const { LipSync, Arkit } = await import(LIB + 'js/index.js');
    return { LipSync, sync: await LipSync.load(ort, { model: 'nano', base: LIB + 'models/nano/', seed: 7 }), ak: await Arkit.load({ model: 'nano', base: LIB + 'models/arkit/' }) };
  })().catch(e => { lip = null; throw e; });
  const { sync, ak } = await lip, raw = []; sync.reset?.();
  for (let i = 0; i < pcm.length; i += 16000) raw.push(...await sync.process(pcm.slice(i, i + 16000)));
  raw.push(...await sync.flush());
  return raw.map(f => { const w = ak.convert(f), o = {}; ak.names.forEach((k, i) => { if (w[i] > .004) o[k] = Math.round(w[i] * 1000) / 1000; }); return o; });
}
// one job at a time: the engine cannot run two at once
let line = Promise.resolve();
self.onmessage = e => {
  const m = e.data; if (m.type === 'cancel') return piper(e);
  line = line.then(async () => {
    try {
      if (m.type === 'lips') return postMessage({ type: 'lips', id: m.id, frames: await lips(m.pcm) });
      if (m.type === 'load' && loadedKey && loadedKey !== m.voice.key) { const old = session; session = null; loadedKey = null; await old?.release?.(); }   // free the last voice first
      await piper(e);
    } catch (err) { postMessage({ type: 'error', id: m.id, message: String(err?.message || err) }); }
  });
};
