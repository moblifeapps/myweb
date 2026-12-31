// voice.js - narration: Piper in the site's own worker, lip-sync, and the timing of bullets.
import { clickTargets } from '../pptxvideo/pptx-video.js';
const R2 = 'https://voices.mlapplications.com/piper/', HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
export const FACE_FPS = 25;
export let VOICES = [];                   // [key, name, 'F' | 'M' | '', speaker]
export const loadVoices = async () => VOICES.length ? VOICES : (VOICES = await (await fetch('./voices.json')).json());
export const voiceId = v => v[0] + '#' + v[3];
export const findVoice = id => VOICES.find(v => voiceId(v) === id) || VOICES.find(v => v[0].startsWith('en_US')) || VOICES[0];
export const langName = code => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code.replace('_', '-')); } catch { return code; } };
/** A voice for a language and gender, e.g. ('el', 'female'). */
export function voiceFor(lang, gender) {
  const g = gender === 'male' ? 'M' : 'F', l = VOICES.filter(v => v[0].startsWith(lang + '_'));
  return l.find(v => v[2] === g) || l[0] || findVoice('');
}

let worker = null, seq = 0; const jobs = new Map(); let loaded = null, base = null, mb = 1024;
/** Stop the voice engine and give its memory back. It starts again by itself when needed. */
export function release() { worker?.terminate(); worker = null; loaded = null; for (const j of jobs.values()) j.no(new Error('Stopped')); jobs.clear(); }
function post(msg, onProgress) {
  worker ??= Object.assign(new Worker(new URL('./voice-worker.js?v=4&mb=' + mb, import.meta.url)), {
    onmessage: e => { const m = e.data, j = jobs.get(m.id); if (!j) return; if (m.type === 'progress') return j.p?.(m); jobs.delete(m.id); m.type === 'error' ? j.no(new Error(m.message)) : j.ok(m); },
    onerror: e => { const all = [...jobs.values()]; jobs.clear(); worker?.terminate(); worker = null; loaded = null; for (const j of all) j.no(new Error(e.message || 'The voice engine could not start.')); },
  });
  return new Promise((ok, no) => { const id = ++seq; jobs.set(id, { ok, no, p: onProgress }); worker.postMessage({ ...msg, id }); });
}
const noRoom = e => /memory|backend|allocat|RangeError|bad_alloc|Aborted/i.test(e?.message || '');
/** Run a job; when the phone is short of memory, start a fresh engine with a smaller limit and try again. */
async function roomy(job) {
  for (;;) {
    try { return await job(); }
    catch (e) { if (!noRoom(e)) throw e; release(); if (mb <= 256) throw new Error('the phone is short of memory. Close other tabs and apps, then try again.'); console.warn('less memory', mb, e.message); mb /= 2; await new Promise(r => setTimeout(r, 500)); }
  }
}
async function loadVoice(key, onProgress) {
  if (loaded === key) return;
  const [lang, name, q] = key.split('-'), hf = `${lang.split('_')[0]}/${lang}/${name}/${q}/${key}.onnx`, own = `${key}/${key}.onnx`;
  const go = (b, f) => post({ type: 'load', base: b, voice: { key, files: { [f]: {}, [f + '.json']: {} } } }, m => onProgress?.(m.total ? m.loaded / m.total : 0));
  loaded = null;
  try { await go(R2, own); loaded = key; base = R2; return; } catch (e) { if (noRoom(e)) throw e; console.warn('This voice is not reachable on R2, using Hugging Face:', e.message); }   // decided for each voice
  await go(HF, hf); base = HF; loaded = key;
}
export const voiceSource = () => base === R2 ? 'voices.mlapplications.com' : base === HF ? 'Hugging Face' : '';
/** Speak a text. Returns { clip: AudioBuffer, marks } - marks say when each sentence is spoken. */
export const speak = (...a) => roomy(() => speakOnce(...a));
async function speakOnce(text, voice, speed, onProgress) {
  await loadVoice(voice[0], p => onProgress?.('download', p));
  onProgress?.('speak', 0);
  const marks = []; let from = 0; const flat = text.replace(/\[(smile|happy|serious|surprised|neutral)\]/gi, m => ' '.repeat(m.length));
  const r = await post({ type: 'speak', text: flat, speed: speed || 1, speaker: voice[3] }, m => {
    if (m.label !== 'sentence-done') return;
    const w = m.text.slice(0, 12), at = flat.indexOf(w, from), s = at < 0 ? from : at; from = s + m.text.length;
    marks.push({ start: s, end: from, t0: m.start, t1: m.start + m.audioSec }); onProgress?.('speak', m.index / m.total);
  });
  const clip = new AudioBuffer({ length: Math.max(1, r.pcm.length), sampleRate: r.sampleRate, numberOfChannels: 1 }); clip.copyToChannel(r.pcm, 0);
  return { clip, marks };
}

/** The face for every 1/25 s of a clip: ARKit shapes from the small lip-sync ONNX. */
export async function lipSync(clip) {
  const n = Math.ceil(clip.duration * FACE_FPS), c = new OfflineAudioContext(1, n * 640, 16000), s = c.createBufferSource(); s.buffer = clip; s.connect(c.destination); s.start();
  const pcm = (await c.startRendering()).getChannelData(0);
  return (await roomy(() => post({ type: 'lips', pcm }))).frames;
}

/** When each on-click group should come in (ms from the start of the speech). Same rule as the desktop app. */
export function clickTimes(renderer, i, text, clip, marks) {
  let targets; try { targets = clickTargets(renderer, i); } catch { return null; }
  const idx = targets.map((g, k) => g.click ? k : -1).filter(k => k >= 0); if (!idx.length) return null;
  const dur = clip.duration, stem = w => w.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').slice(0, 5);
  const words = [...text.matchAll(/[\p{L}\p{N}]{4,}/gu)].map(m => ({ st: stem(m[0]), pos: m.index }));
  const timeAt = pos => { const m = marks?.find(x => pos >= x.start && pos <= x.end); return m ? m.t0 + (m.t1 - m.t0) * (pos - m.start) / Math.max(1, m.end - m.start) : dur * Math.min(1, pos / Math.max(1, text.length)); };
  let from = 0;
  const at = idx.map(k => {
    const want = new Set((targets[k].text.match(/[\p{L}\p{N}]{4,}/gu) || []).map(stem)); if (!want.size) return null; const need = Math.min(2, want.size);
    for (let j = from; j < words.length; j++) { if (!want.has(words[j].st)) continue; const seen = new Set(words.slice(j, j + 12).map(w => w.st).filter(x => want.has(x))); if (seen.size >= need) { from = j + 1; return Math.max(0, timeAt(words[j].pos) - .3); } }
    return null;
  });
  const n = at.length, found = at.slice(), s0 = dur * .06, s1 = dur * .85;
  for (let k = 0; k < n; k++) {
    if (found[k] != null) continue; let a = k - 1; while (a >= 0 && found[a] == null) a--; let b = k + 1; while (b < n && found[b] == null) b++;
    at[k] = a >= 0 && b < n ? found[a] + (found[b] - found[a]) * (k - a) / (b - a) : b < n ? s0 + (found[b] - s0) * k / b : a >= 0 ? found[a] + (s1 - found[a]) * (k - a) / (n - a) : s0 + (s1 - s0) * k / Math.max(1, n);
  }
  for (let k = 1; k < n; k++) at[k] = Math.max(at[k], at[k - 1] + .4);
  const out = targets.map(() => null); idx.forEach((k, j) => out[k] = Math.round(at[j] * 1000)); return out;
}
