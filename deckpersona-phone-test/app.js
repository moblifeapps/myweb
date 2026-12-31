// app.js - DeckPersona for phones: 1 start, 2 design, 3 create.
import { PptxRenderer } from '../pptxpackage/pptxsrc/index.js';
import { GL_TRANSITIONS, TransitionGL, AUTO_MULTI, autoMulti, multiMs, sampleFrames } from '../pptxvideo/transitions.js';
import { parseScript, buildPrompt, ASSISTANTS } from '../pptxvideo/dp-script.js';
import { PhoneVideo } from './engine.js?v=4';
import { Presenter } from './presenter.js?v=4';
import * as V from './voice.js?v=4';
import * as B from './backgrounds.js?v=4';

const AVATAR_ZIPS = './avatars/';   // avatar01.zip ... avatar14.zip
const AVATARS = 'FFMMMFMFMFMFMM'.split('').map((g, i) => ({ id: 'avatar' + String(i + 1).padStart(2, '0'), g }));
const PREVIEW_W = 854, VIDEO_W = 1280, FPS = 25;

const $ = id => document.getElementById(id), sleep = ms => new Promise(r => setTimeout(r, ms));
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); for (const k of kids) if (k != null) e.append(k); return e; };
const icon = n => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + n); s.append(u); return s; };
const clock = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
let toastT; const toast = (m, ms = 4000) => { $('toast').textContent = m; $('toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => $('toast').hidden = true, ms); };

/* ---------- state ---------- */
let renderer = null, deck = null, slides = [], cur = 0, avatarId = 'avatar01', step = 1, voiceChosen = false, avatarChosen = false;
const presenter = new Presenter($('lamBox'));
const newSlide = () => ({ title: '', text: '', narrOn: true, voice: null, speed: 1, own: null, clip: null, marks: null, faces: null, sig: '', bg: null, mode: 'blend', trans: null, av: { on: false, place: 'right', size: 48 } });
const talks = s => s.narrOn && !!(s.own || s.text.trim());

/* ---------- steps and the phone's back button ---------- */
function go(n, push = true) {
  if (step === 2 && n !== 2) { stopPlay(); closeSheet(); stopStage(); }
  step = n; document.body.dataset.step = n; if (push) history.pushState({ n }, '');
  if (n === 2) { drawList(); stageSoon(0); } if (n === 1) offerResume();
}
history.replaceState({ n: 1 }, '');
addEventListener('popstate', () => {
  if (job) { history.pushState({ n: 3 }, ''); toast('Tap Stop first if you want to leave.'); return; }
  if (!$('sheet').hidden) { closeSheet(); history.pushState({ n: 2 }, ''); return; }
  if (step === 1 && !$('ideaBox').hidden) return showIdea(false);
  go(Math.max(1, step - 1), false);
});

/* ---------- keep the project on the phone, so a page the phone closed can be opened again ---------- */
const db = () => new Promise((ok, no) => { const r = indexedDB.open('deckpersona-phone', 1); r.onupgradeneeded = () => r.result.createObjectStore('p'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const store = async (mode, fn) => { const d = await db(); return new Promise((ok, no) => { const t = d.transaction('p', mode), r = fn(t.objectStore('p')); t.oncomplete = () => { ok(r.result); d.close(); }; t.onerror = () => { no(t.error); d.close(); }; }); };
let saveT; const save = () => { clearTimeout(saveT); saveT = setTimeout(saveNow, 700); };
function saveNow() {
  if (!deck) return;
  const p = { name: deck.name, file: deck.blob, avatarId, voiceChosen, avatarChosen, cur, slides: slides.map(s => ({ text: s.text, narrOn: s.narrOn, voice: s.voice, speed: s.speed, mode: s.mode, trans: s.trans, av: s.av,
    own: s.own && { rate: s.own.sampleRate, pcm: s.own.getChannelData(0).slice() }, bg: s.bg && { ...s.bg, pos: undefined, progress: undefined, blob: s.bg.dl ? null : s.bg.blob } })) };
  return store('readwrite', o => o.put(p, 'last')).catch(e => console.warn('not saved', e));
}
addEventListener('pagehide', () => { if (deck) saveNow(); });
async function offerResume() { const p = await store('readonly', o => o.get('last')).catch(() => null); $('resume').hidden = !p; if (p) { $('resume').textContent = `Continue “${p.name}”`; $('resume').onclick = () => openDeck(p.file, p.name, { saved: p }); } }

/* ---------- step 1: a presentation ---------- */
const say1 = (m, bad) => { $('s1msg').textContent = m; $('s1msg').classList.toggle('err', !!bad); };
$('pick').onclick = () => $('file').click();
$('file').onchange = () => { const f = $('file').files[0]; $('file').value = ''; if (f) openDeck(f, f.name.replace(/\.pptx$/i, '')); };
let opening = false;
async function openDeck(blob, name, { script, saved } = {}) {
  if (opening) return; opening = true; showIdea(false); say1('Opening the slides…');
  try {
    if (/\.ppt$/i.test(blob.name || '')) throw new Error('This is an old .ppt file. Save it as .pptx in PowerPoint first.');
    const r = new PptxRenderer(); await r.load(await blob.arrayBuffer(), p => say1(`Opening the slides… ${Math.round((p > 1 ? p / 100 : p) * 100) || 0}%`));
    if (!r.slideCount) throw new Error('No slides were found in this file.');
    await V.loadVoices();
    renderer?.destroy?.(); renderer = r; deck = { blob, name }; cur = 0;
    slides = Array.from({ length: r.slideCount }, newSlide); voiceChosen = avatarChosen = false;
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i]; s.text = script ? script.scenes[i]?.say || '' : await r.getSlideNotes(i).catch(() => '');
      s.words = (await r.extractText(i).catch(() => '') || '').replace(/\s+/g, ' ').trim();
      s.title = script?.scenes[i]?.heading || (await r.extractText(i).catch(() => '') || '').split('\n').map(x => x.trim()).find(Boolean) || `Slide ${i + 1}`;
      s.thumb = el('canvas'); await r.renderSlide(i, s.thumb, 320).catch(e => console.warn('thumb', e));
      say1(`Opening the slides… ${i + 1} of ${slides.length}`);
    }
    const all = slides.map(s => s.text).join(' '), lang = script?.header.language || parseScript('--- scene ---\nsay:\n' + (all || slides.map(s => s.words).join(' '))).header.language || 'en';
    const v = V.voiceId(V.voiceFor(lang, script?.header.voice || 'female')); avatarId = script?.header.voice === 'male' ? 'avatar03' : 'avatar01';
    slides.forEach((s, i) => { s.voice = v; const sc = script?.scenes[i]; s.av.on = !!s.text.trim() && (sc ? sc.presenterOn : true); if (sc?.place) s.av.place = sc.place; });
    if (saved) {
      ({ avatarId, voiceChosen, avatarChosen } = saved); cur = Math.min(saved.cur || 0, slides.length - 1);
      saved.slides.forEach((p, i) => { if (!slides[i]) return; const own = p.own; Object.assign(slides[i], p, { own: null }); if (own) { const b = new AudioBuffer({ length: own.pcm.length, sampleRate: own.rate, numberOfChannels: 1 }); b.copyToChannel(own.pcm, 0); slides[i].own = b; } });
      for (const s of slides) if (s.bg?.blob) try { s.bg.blob = new Blob([await s.bg.blob.arrayBuffer()], { type: 'video/mp4' }); } catch { s.bg = s.bg.dl ? { ...s.bg, blob: null } : null; }   // into memory: stored files are unreliable on iPhones
      slides.forEach((s, i) => { if (s.bg && !s.bg.blob) getClip(i); });
    }
    say1(''); go(2); save();
    if (script) autoBackgrounds(script.scenes.map(s => ({ q: s.background, cat: s.category, alt: s.alt })));
    else if (!saved && !all.trim()) toast('This file has no speaker notes. Tap Narration to add what the presenter says.', 7000);
  } catch (e) { console.error(e); say1(e.message || 'This file could not be opened.', true); }
  finally { opening = false; }
}

/* ---------- step 1: an idea ---------- */
const memo = { get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
function showIdea(on) { $('ideaBox').hidden = !on; $('startHome').hidden = on; }
$('idea').onclick = () => { showIdea(true); history.pushState({ n: 1, idea: 1 }, ''); };
$('ideaBack').onclick = () => history.back();
for (const k of ['ideaText', 'ideaLen', 'ideaLang', 'ideaPaste']) { const m = memo.get('dp-' + k); if (m) $(k).value = m; $(k).addEventListener('input', () => memo.set('dp-' + k, $(k).value)); }
const copy = async t => { try { await navigator.clipboard.writeText(t); return true; } catch { const a = el('textarea', { value: t }); a.style.cssText = 'position:fixed;opacity:0'; document.body.append(a); a.select(); const ok = document.execCommand('copy'); a.remove(); return ok; } };
for (const a of [...ASSISTANTS, { name: 'Copy only' }]) $('aiBtns').append(el('button', { textContent: a.name, onclick: () => {
  if (!$('ideaText').value.trim()) { $('copyMsg').textContent = 'Describe your video first.'; $('ideaText').focus(); return; }
  const w = copy(buildPrompt({ request: $('ideaText').value, length: $('ideaLen').value, language: $('ideaLang').value, style: 'friendly', place: 'right' }));
  if (a.url) window.open(a.url, '_blank', 'noopener');
  w.then(ok => $('copyMsg').textContent = !ok ? 'The request could not be copied. Allow copying in your browser and try again.' : a.url ? `Copied. Paste it in ${a.name} and send. Then copy the answer and come back here.` : 'Copied. Paste it into any assistant.');
} }));
let script = null;
function readScript() {
  const t = $('ideaPaste').value, r = t.trim() ? parseScript(t) : null; script = r?.ok ? r : null; $('ideaGo').disabled = !script; $('ideaSum').replaceChildren(); if (!r) return;
  if (!script) { $('ideaSum').append(el('p', { className: 'err', textContent: 'No script was found in this text. Copy the assistant’s whole answer, starting at “DECKPERSONA SCRIPT 1”.' })); return; }
  $('ideaSum').append(el('b', { textContent: `${r.header.title}, ${r.scenes.length} slides, about ${clock(r.seconds)}` }), el('ol', {}, ...r.scenes.map(s => el('li', {}, el('div', { textContent: s.heading || s.quote || s.layout }), el('span', { textContent: s.seconds + ' s' })))));
}
$('ideaPaste').addEventListener('input', readScript); readScript();
$('pasteBtn').onclick = async () => { try { $('ideaPaste').value = await navigator.clipboard.readText(); memo.set('dp-ideaPaste', $('ideaPaste').value); readScript(); } catch { toast('Your browser did not allow it. Touch and hold in the box, then tap Paste.'); $('ideaPaste').focus(); } };
$('ideaGo').onclick = () => script && fromScript(script);
async function fromScript(s) {
  const b = $('ideaGo'); b.disabled = true; b.textContent = 'Creating the slides…'; say1('Creating the slides…');
  try { const { buildDeck } = await import('../pptxvideo/dp-deck.js'), { blob } = await buildDeck(s); await openDeck(blob, s.header.title, { script: s }); }
  catch (e) { console.error(e); toast(e.message || 'The slides could not be created.'); }
  finally { b.disabled = !script; b.textContent = 'Create the slides'; }
}
$('sample').onclick = () => fromScript(parseScript(SAMPLE));
const SAMPLE = `DECKPERSONA SCRIPT 1
title: Coffee at home
language: en
voice: female
presenter: on
theme: dark
accent: #F59E0B
--- scene ---
layout: title
heading: Better coffee at home
subheading: Three small changes
background: coffee cup steam morning
category: food
say:
Good coffee does not need an expensive machine. Here are three small changes you can make tomorrow morning.
--- scene ---
layout: steps
heading: What to change
- Grind just before brewing
- Use fresh, clean water
- Measure your coffee
background: coffee beans grinder
category: food
say:
First, grind the beans just before brewing. Second, use fresh and clean water. Third, measure your coffee, so every cup tastes the same.
--- scene ---
layout: closing
heading: Try one tomorrow
subheading: Then add the next
background: sunrise kitchen window
category: food
say:
Try one of these tomorrow, and add the next one when it feels easy. Enjoy your coffee.`;

/* ---------- step 2: the live stage ---------- */
let pv = null, token = 0, raf = 0, playing = null, stageT = 0;
const need = m => { $('stageNote').textContent = m || ''; $('stageNote').hidden = !m; };
function settings(width) {
  return { width, fps: FPS, holdMs: 4000, clickGapMs: 700, animate: true, transition: { choice: AUTO_MULTI, ms: 1000 }, bgLoop: true, readability: { mode: 'auto', strength: .6 },
    slides: slides.map(s => ({ bg: s.bg?.blob ? { source: s.bg.blob, mode: s.mode, opacity: .85, scale: .8 } : null, trans: s.trans })),
    narration: { clips: slides.map(s => talks(s) ? s.clip : null), leadMs: 400, tailMs: 700 },
    clickTimes: slides.map((s, i) => talks(s) && s.clip ? V.clickTimes(renderer, i, s.text, s.clip, s.marks) : null),
    presenter: { stage: presenter, place: i => slides[i].av.on ? slides[i].av : null, face } };
}
function face(video, ms) { for (const g of video.segs) { if (!g.audio || ms < g.audio.at) continue; const f = slides[g.i].faces, k = Math.floor((ms - g.audio.at) / 1000 * V.FACE_FPS); if (f && k < f.length) return f[k]; } return {}; }
function stopStage() { token++; cancelAnimationFrame(raf); pv?.dispose(); pv = null; }
const stageSoon = (ms = 150) => { clearTimeout(stageT); stageT = setTimeout(stage, ms); };
async function stage() {
  if (step !== 2 || playing || !renderer) return;
  stopStage(); const my = token, p = new PhoneVideo(renderer, settings(PREVIEW_W)); p.live = performance.now() / 1000;
  try { await p.prepareSlide(cur); } catch (e) { console.warn('stage', e); }
  if (my !== token || step !== 2) return p.dispose();
  pv = p; $('canvasBox').replaceChildren(p.out); let last = 0;
  const tick = now => { if (my !== token) return; raf = requestAnimationFrame(tick); if (now - last < 1000 / FPS - 4 || document.hidden) return; last = now; p.live = now / 1000; try { p.liveFrame(); } catch (e) { console.warn(e); } };
  raf = requestAnimationFrame(tick); wantAvatar();
}
async function wantAvatar() {
  if (!slides.some(s => s.av.on)) return;
  const url = new URL(AVATAR_ZIPS + avatarId + '.zip', location.href).href; if (presenter.ready && presenter.url === url && !presenter.lost) return;
  if (presenter.loading && presenter.url === url) return;
  if (!playing) need('Loading the avatar…');
  try { await presenter.load(url, p => { if (!playing && step === 2) need(`Loading the avatar… ${Math.round(p * 100)}%`); }); if (!playing) need(''); } catch (e) { console.error(e); need(''); toast(e.message); }
}

/* voice and lips for one slide */
async function narrate(i, onStep) {
  const s = slides[i]; if (!talks(s)) { s.clip = null; return; }
  if (s.own) { if (s.sig !== 'own') { s.clip = s.own; s.marks = null; s.faces = null; s.sig = 'own'; } }
  else { const sig = [s.voice, s.speed, s.text].join('|'); if (sig !== s.sig) { const r = await V.speak(s.text, V.findVoice(s.voice), s.speed, (k, p) => onStep?.(k, p)); if (s.own || [s.voice, s.speed, s.text].join('|') !== sig) return narrate(i, onStep); s.clip = r.clip; s.marks = r.marks; s.faces = null; s.sig = sig; } }
  if (s.av.on && !s.faces) { onStep?.('lips', 0); const c = s.clip, f = await V.lipSync(c); if (s.clip === c) s.faces = f; }
}
const stepText = (k, p) => k === 'download' ? p >= .995 ? 'Starting the voice…' : `Downloading the voice, first time only… ${Math.round(p * 100)}%` : k === 'lips' ? 'Matching the lips…' : 'Creating the voice…';

let ac = null, node = null;
function sound() { try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {} ac ??= new (window.AudioContext || window.webkitAudioContext)(); ac.resume?.(); return ac; }
function stopPlay() { playing?.abort(); playing = null; try { node?.stop(); } catch {} node = null; $('play').replaceChildren(icon('play')); $('play').setAttribute('aria-label', 'Play this slide'); need(''); }
async function playSlide() {
  if (playing) { stopPlay(); return stage(); }
  const a = sound(), i = cur, my = playing = new AbortController(); $('play').replaceChildren(icon('stop')); $('play').setAttribute('aria-label', 'Stop');
  try {
    if (slides[i].av.on) await wantAvatar();
    if (my.signal.aborted) return;
    await narrate(i, (k, p) => { if (playing === my) need(stepText(k, p)); }); drawList();
    if (my.signal.aborted) return;
    need(''); stopStage(); const t = token, p = new PhoneVideo(renderer, settings(PREVIEW_W)); p.live = null; pv = p; $('canvasBox').replaceChildren(p.out);
    await p.playRealtime({ only: i, signal: my.signal, onSegmentStart: g => { if (!g.audio) return; node = a.createBufferSource(); node.buffer = g.audio.buffer; node.connect(a.destination); node.start(a.currentTime + g.audio.lead / 1000); } });
  } catch (e) { console.error(e); if (playing === my) toast('The narration could not be made: ' + e.message, 7000); }
  if (playing === my) { stopPlay(); stage(); }
}
$('play').onclick = playSlide;
async function playTransition(i) {
  stopPlay(); stopStage(); const my = playing = new AbortController(), p = new PhoneVideo(renderer, settings(PREVIEW_W)); pv = p; p.live = performance.now() / 1000; $('canvasBox').replaceChildren(p.out); $('play').replaceChildren(icon('stop'));
  try { await p.playTransitionLoop(i, { signal: my.signal, holdMs: 500, onFrame: () => p.live = performance.now() / 1000 }); } catch (e) { console.warn(e); }
}

/* slide list */
function choose(i) { if (i < 0 || i >= slides.length || i === cur && !playing) return; cur = i; stopPlay(); drawList(); stageSoon(0); if (sheetKind && sheetKind !== 'trans') openSheet(sheetKind); else closeSheet(); document.querySelector('.sl[aria-current=true]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
const transName = i => { const t = slides[i].trans; if (!t || t.type === AUTO_MULTI) return 'Automatic'; return t.type === 'cut' ? 'No transition' : t.type === 'file' ? 'From PowerPoint' : GL_TRANSITIONS.find(x => x.id === t.type)?.label || 'Automatic'; };
let tiles = null;
function tile(id) {                        // a small picture of a transition halfway through
  if (!tiles) { tiles = new Map(); const g = new TransitionGL(), { A, B: b } = sampleFrames(192, 108); for (const t of GL_TRANSITIONS) { const c = el('canvas', { width: 192, height: 108 }); try { g.render(c.getContext('2d'), A, b, { kind: 'gl', name: t.id }, t.multi ? .4 : .5); } catch {} tiles.set(t.id, c); } g.dispose(); }
  const c = el('canvas', { width: 192, height: 108 }), s = tiles.get(id); if (s) c.getContext('2d').drawImage(s, 0, 0); return c;
}
const listKeys = [];
function drawList() {
  if (!slides.length) return; const keep = $('slides').scrollTop, out = [];
  slides.forEach((s, i) => {
    if (i) { const id = !s.trans || s.trans.type === AUTO_MULTI ? autoMulti(i) : s.trans.type; out.push(el('li', {}, el('button', { className: 'tr', ariaLabel: `Transition to slide ${i + 1}: ${transName(i)}`, onclick: () => { cur = i; drawList(); openSheet('trans'); } }, icon('swap'), GL_TRANSITIONS.some(t => t.id === id) ? tile(id) : null, transName(i)))); }
    const th = el('div', { className: 'th ' + (s.bg ? s.mode : '') }, s.thumb); if (s.bg?.poster) th.style.backgroundImage = `url("${s.bg.poster}")`;
    const bd = el('div', { className: 'bd' }); if (talks(s)) { const x = icon('mic'); x.classList.add('t-narr'); bd.append(x); } if (s.bg) { const x = icon('film'); x.classList.add('t-bg'); bd.append(x); } if (s.av.on) { const x = icon('user'); x.classList.add('t-av'); bd.append(x); }
    if (s.clip && talks(s)) bd.append(clock(s.clip.duration));
    const b = el('button', { className: 'sl', onclick: () => choose(i) }, th, el('div', { className: 'tx' }, el('b', { textContent: `${i + 1}. ${s.title}` }), bd)); b.setAttribute('aria-current', i === cur); out.push(el('li', {}, b));
  });
  $('slides').replaceChildren(...out); $('slides').scrollTop = keep;
  const s = slides[cur], t = document.querySelectorAll('#tools span');
  t[0].textContent = !s.bg ? 'None' : s.bg.blob ? s.bg.title : s.bg.error ? 'Not downloaded' : `Loading ${Math.round((s.bg.progress || 0) * 100)}%`;
  t[1].textContent = !talks(s) ? 'None' : s.own ? 'Your recording' : V.findVoice(s.voice)[1];
  t[2].textContent = s.av.on ? { left: 'On the left', center: 'In the centre', right: 'On the right' }[s.av.place] : 'Off';
  $('deckName').textContent = deck.name; $('deckInfo').textContent = `${slides.length} slide${slides.length > 1 ? 's' : ''}`; $('stageNo').textContent = `${cur + 1} / ${slides.length}`;
}
let sx = null; $('stage').addEventListener('touchstart', e => sx = e.touches[0].clientX, { passive: true });
$('stage').addEventListener('touchend', e => { const d = e.changedTouches[0].clientX - sx; if (Math.abs(d) > 60) choose(cur + (d < 0 ? 1 : -1)); }, { passive: true });

/* ---------- step 2: the sheets ---------- */
let sheetKind = null;
const changed = (list = true) => { if (list) drawList(); stageSoon(); save(); };
function closeSheet() { if ($('sheet').hidden) return; const was = sheetKind; sheetKind = null; $('sheet').hidden = true; rec?.stop?.(); if (was === 'trans') { stopPlay(); stageSoon(0); } if (was === 'narr') changed(); }
function openSheet(kind) {
  if (sheetKind === 'trans' && kind !== 'trans') { stopPlay(); stageSoon(0); }
  sheetKind = kind; const b = $('sheetBody'); b.replaceChildren(...SHEETS[kind]()); b.scrollTop = 0;
  $('sheet').hidden = false; const r = $('stage').getBoundingClientRect(); $('sheet').style.top = r.bottom + 'px';
  $('sheetTitle').textContent = { bg: `Background, slide ${cur + 1}`, narr: `Narration, slide ${cur + 1}`, av: 'Avatar', trans: `Slide ${cur} to ${cur + 1}` }[kind];
  if (kind === 'trans') playTransition(cur);
}
$('sheetX').onclick = closeSheet; for (const b of document.querySelectorAll('#tools button')) b.onclick = () => openSheet(b.dataset.sheet);
addEventListener('resize', () => { if (!$('sheet').hidden) $('sheet').style.top = $('stage').getBoundingClientRect().bottom + 'px'; });
const seg = (opts, val, on) => { const d = el('div', { className: 'seg' }); for (const [v, n] of opts) { const b = el('button', { textContent: n, onclick: () => { for (const x of d.children) x.setAttribute('aria-pressed', x === b); on(v); } }); b.setAttribute('aria-pressed', v === val); d.append(b); } return d; };
const toggle = (label, val, on) => { const i = el('input', { type: 'checkbox', checked: val }); i.onchange = () => on(i.checked); return el('label', { className: 'sw' }, label, i); };
const press = (box, b) => { for (const x of box.querySelectorAll('[aria-pressed]')) x.setAttribute('aria-pressed', x === b); };

function getClip(i) {
  const s = slides[i], g = s.bg; if (!g || g.blob) return Promise.resolve(); g.error = false;
  return B.download(g, p => { const q = Math.floor(p * 20) / 20; if (q !== g.progress) { g.progress = q; if (step === 2 && i === cur) drawList(); } }).then(b => { g.blob = b; if (s.bg === g) { if (step === 2) { drawList(); if (i === cur && !playing) stageSoon(); } save(); } }, e => { g.error = true; if (step === 2) { drawList(); toast(e.message); } });
}
const setBg = (i, v) => { slides[i].bg = v && { ...v }; if (v && !v.blob) getClip(i); };
async function autoBackgrounds(specs) { const used = new Set(), mine = slides; for (let i = 0; i < specs.length; i++) { const v = await B.pick(specs[i], used).catch(() => null); if (slides !== mine) return; if (v && !slides[i].bg) { setBg(i, v); if (step === 2) drawList(); } } save(); }

const SHEETS = {
  bg() {
    const s = slides[cur], g = el('div', { className: 'grid' }), info = el('p', { className: 'note' }), q = el('input', { type: 'search', placeholder: 'Search Pixabay videos', enterKeyHint: 'search' }), cats = el('div', { className: 'hs' });
    let items = [], shown = 0; const more = el('button', { textContent: 'Show more', hidden: true, onclick: () => add() });
    const up = el('input', { type: 'file', accept: 'video/*', hidden: true, onchange: () => { const f = up.files[0]; if (f) { setBg(cur, { id: 'own' + Date.now(), title: f.name, blob: f }); changed(); } } });
    const none = el('button', { onclick: () => { slides[cur].bg = null; press(g, none); changed(); } }, el('span', { className: 'plain', textContent: 'No video' }), el('span', { textContent: 'None' })); none.setAttribute('aria-pressed', !s.bg);
    const add = () => { for (const v of items.slice(shown, shown + 24)) { const b = el('button', { title: v.tags.slice(0, 5).join(', '), onclick: () => { press(g, b); setBg(cur, v); changed(); } }, el('img', { src: v.poster, alt: '', loading: 'lazy' }), el('span', { textContent: v.title })); b.setAttribute('aria-pressed', slides[cur].bg?.id === v.id); g.append(b); } shown += 24; more.hidden = shown >= items.length; };
    const show = (list, msg) => { items = list; shown = 0; g.replaceChildren(none); add(); info.textContent = msg || 'Free videos from Pixabay.'; };
    const cat = (c, b) => { press(cats, b); q.value = ''; show(B.byCategory(c)); };
    B.loadList().then(cs => { for (const c of cs) { const b = el('button', { textContent: c[0].toUpperCase() + c.slice(1), onclick: () => cat(c, b) }); b.setAttribute('aria-pressed', false); cats.append(b); } if (cs.length) cat(cs[0], cats.firstChild); else show([], 'The video list could not be loaded. Check the connection.'); });
    let t; const find = async () => { const w = q.value.trim(); if (w.length < 3) return; press(cats, null); info.textContent = 'Searching…'; const r = await B.search(w); if (q.value.trim() === w) show(r.items, r.items.length ? '' : r.failed ? 'The search did not answer. Check the connection.' : 'Nothing found. Try another word in English.'); };
    q.oninput = () => { clearTimeout(t); t = setTimeout(find, 600); };
    return [seg([['blend', 'Blend'], ['transparent', 'Full'], ['inset', 'Frame']], s.mode, v => { slides[cur].mode = v; changed(); }),
      el('div', { className: 'btns' }, el('button', { textContent: 'My own video', onclick: () => up.click() }), el('button', { textContent: 'Use on every slide', onclick: () => { const x = slides[cur]; slides.forEach((o, i) => { if (o !== x) { o.mode = x.mode; setBg(i, x.bg); } }); changed(); toast(x.bg ? 'This video is now on every slide.' : 'Backgrounds removed from every slide.'); } })), up,
      el('div', { style: 'height:10px' }), q, cats, info, g, more];
  },
  narr() {
    const s = slides[cur], out = [], ta = el('textarea', { rows: 5, value: s.text, placeholder: 'What the presenter says on this slide' });
    ta.oninput = () => { const had = talks(s); s.text = ta.value; s.narrOn = true; if (!had && talks(s) && !s.av.off) { s.av.on = true; wantAvatar(); } save(); };
    if (s.own) out.push(el('p', { textContent: `Your own recording, ${clock(s.own.duration)}.` }), el('button', { textContent: 'Remove the recording', onclick: () => { s.own = null; s.sig = ''; s.clip = null; openSheet('narr'); changed(); } }));
    else {
      out.push(toggle('Narration on this slide', s.narrOn, v => { s.narrOn = v; changed(); }), ta);
      if (!s.text.trim() && s.words) out.push(el('button', { textContent: 'Read the words on the slide', onclick: () => { s.text = s.words; s.narrOn = true; if (!s.av.off) s.av.on = true; openSheet('narr'); changed(); } }));
      const vs = el('select'), sp = el('select'), groups = new Map();
      for (const v of V.VOICES) { const l = v[0].split('-')[0]; if (!groups.has(l)) groups.set(l, el('optgroup', { label: V.langName(l) })); groups.get(l).append(new Option(v[1] + (v[2] ? v[2] === 'F' ? ' (female)' : ' (male)' : ''), V.voiceId(v))); }
      vs.append(...[...groups.values()].sort((a, b) => a.label.localeCompare(b.label))); vs.value = s.voice;
      for (const [v, n] of [[.85, 'Slower'], [1, 'Normal'], [1.15, 'Faster']]) sp.append(new Option(n, v)); sp.value = s.speed;
      let every = !slides.some(x => x.voice !== s.voice || x.speed !== s.speed);
      const set = () => { voiceChosen = true; for (const x of every ? slides : [s]) { x.voice = vs.value; x.speed = +sp.value; } changed(); }; vs.onchange = sp.onchange = set;
      out.push(el('div', { className: 'two' }, el('label', {}, 'Voice', vs), el('label', {}, 'Speed', sp)), toggle('Same voice on every slide', every, v => { every = v; if (v) set(); }));
    }
    out.push(el('div', { className: 'btns' }, el('button', { className: 'main', textContent: 'Listen', onclick: () => { if (!talks(s)) return toast('Write what the presenter says first.'); if (playing) stopPlay(); playSlide(); } }), recButton(s)));
    return out;
  },
  av() {
    const s = slides[cur], g = el('div', { className: 'grid av' }), sz = el('input', { type: 'range', min: 30, max: 85, value: s.av.size, ariaLabel: 'Avatar size' });
    const put = (on) => { s.av.on = on; s.av.off = !on; };
    for (const a of AVATARS) { const b = el('button', { ariaLabel: 'Avatar ' + +a.id.slice(6), onclick: () => { avatarId = a.id; avatarChosen = true; press(g, b); if (!s.av.on) { put(true); sw.querySelector('input').checked = true; } matchVoice(a.g); changed(); wantAvatar(); } }, el('img', { src: `./thumbs/${a.id}.webp`, alt: '', loading: 'lazy' })); b.setAttribute('aria-pressed', a.id === avatarId); g.append(b); }
    const sw = toggle('Avatar on this slide', s.av.on, v => { put(v); changed(); wantAvatar(); });
    sz.oninput = () => { s.av.size = +sz.value; save(); };
    return [sw, g, el('p', { className: 'note', textContent: 'One avatar presents the whole video. Its place and size can change on each slide.' }),
      seg([['left', 'Left'], ['center', 'Centre'], ['right', 'Right']], s.av.place, v => { s.av.place = v; drawList(); save(); }), el('label', { style: 'margin-top:12px' }, 'Size', sz),
      el('div', { className: 'btns' }, el('button', { className: 'main', textContent: 'See it talk', onclick: () => { if (!talks(s)) return toast('Add narration to this slide first.'); if (playing) stopPlay(); playSlide(); } }), el('button', { textContent: 'Same on every slide', onclick: () => { for (const x of slides) x.av = { ...s.av }; changed(); toast(s.av.on ? 'Done on every slide.' : 'The avatar is off on every slide.'); } }))];
  },
  trans() {
    const i = cur, s = slides[i], out = [], now = s.trans?.type || AUTO_MULTI, box = el('div');
    const set = (type, b) => { const def = multiMs(type); slides[i].trans = type === AUTO_MULTI ? null : { type, ms: def || slides[i].trans?.ms || 1000 }; press(box, b); drawList(); save(); playTransition(i); };
    const tl = (id, label, pic) => { const b = el('button', { onclick: () => set(id, b) }, pic, el('span', { textContent: label })); b.setAttribute('aria-pressed', id === now); return b; };
    const plain = t => el('span', { className: 'plain', textContent: t });
    box.append(el('div', { className: 'grid' }, tl(AUTO_MULTI, 'Automatic', tile(autoMulti(i))), tl('cut', 'No transition', plain('Cut')), tl('file', 'From PowerPoint', plain('PPTX'))));
    const groups = new Map(); for (const t of GL_TRANSITIONS) { const k = t.multi ? `${t.multi} screens` : t.group; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
    for (const [k, ts] of [...groups].sort((a, b) => /screens/.test(b[0]) - /screens/.test(a[0]))) box.append(el('p', { className: 'gh', textContent: k }), el('div', { className: 'grid' }, ...ts.map(t => tl(t.id, t.label, tile(t.id)))));
    out.push(el('div', { className: 'btns' }, el('button', { textContent: 'Use everywhere', onclick: () => { slides.forEach((x, k) => { if (k) x.trans = slides[i].trans && { ...slides[i].trans }; }); drawList(); save(); toast('Used between all slides.'); } }), el('button', { textContent: 'Surprise me', onclick: () => { slides.forEach((x, k) => { if (k) { const t = GL_TRANSITIONS[Math.floor(Math.random() * GL_TRANSITIONS.length)]; x.trans = { type: t.id, ms: t.ms || 1000 }; } }); drawList(); save(); openSheet('trans'); } })), box);
    return out;
  },
};
/** Keep the voice and the avatar the same gender until the user picks a voice. */
function matchVoice(g) { if (voiceChosen) return; for (const s of slides) { const v = V.findVoice(s.voice), o = v[2] && v[2] !== g && V.VOICES.find(x => x[0].split('_')[0] === v[0].split('_')[0] && x[2] === g); if (o) s.voice = V.voiceId(o); } }
let rec = null;
function recButton(s) {
  const b = el('button', { textContent: 'Record my voice' });
  b.onclick = async () => {
    if (rec) return rec.stop();
    try {
      stopPlay(); const st = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true } }), r = new MediaRecorder(st), parts = [], a = sound(); try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch {}
      const t0 = Date.now(), t = setInterval(() => b.textContent = `Stop, ${clock((Date.now() - t0) / 1000)}`, 250); b.textContent = 'Stop, 0:00'; b.classList.add('main');
      r.ondataavailable = e => parts.push(e.data);
      r.onstop = async () => { clearInterval(t); rec = null; st.getTracks().forEach(x => x.stop()); try { const d = await a.decodeAudioData(await new Blob(parts, { type: r.mimeType }).arrayBuffer()); const m = new AudioBuffer({ length: d.length, sampleRate: d.sampleRate, numberOfChannels: 1 }); m.copyToChannel(d.getChannelData(0), 0); s.own = m; s.narrOn = true; if (!s.av.off) s.av.on = true; s.sig = ''; changed(); if (sheetKind === 'narr') openSheet('narr'); } catch { toast('The recording could not be read. Try again.'); if (sheetKind === 'narr') openSheet('narr'); } };
      rec = r; r.start();
    } catch { toast('The microphone is not available. Allow it for this page in your browser.'); }
  };
  return b;
}

/* ---------- step 3: create ---------- */
let job = null, result = null, resultUrl = null;
const panel = id => { for (const x of ['making', 'finished', 'failed']) $(x).hidden = x !== id; };
$('create').onclick = create; $('retry').onclick = create; $('edit').onclick = $('edit2').onclick = () => go(2); $('toStart').onclick = () => history.back();
$('again').onclick = () => { $('vid').pause(); go(1); }; $('mkStop').onclick = () => { job?.abort(); $('mkMsg').textContent = 'Stopping…'; };
async function create() {
  if (job) return; sound(); if (step !== 3) go(3); panel('making'); job = new AbortController(); const sig = job.signal, T0 = performance.now(); let lock = null, pvx = null;
  const wake = async () => { try { if (!document.hidden) lock = await navigator.wakeLock?.request('screen'); } catch {} }; wake(); document.addEventListener('visibilitychange', wake);
  const say = (m, p) => { $('mkMsg').textContent = m; if (p != null) $('mkBar').value = p; }, stop = () => { if (sig.aborted) throw new DOMException('Stopped', 'AbortError'); };
  $('mkCanvas').replaceChildren(); $('mkBar').value = 0; $('mkTitle').textContent = 'Creating your video';
  try {
    await saveNow(); const n = slides.length;
    for (let i = 0; i < n; i++) { stop(); say(`Voice, slide ${i + 1} of ${n}`, .3 * i / n); await narrate(i, (k, p) => say(k === 'download' ? stepText(k, p) : `Voice, slide ${i + 1} of ${n}`)); }
    V.release();                             // the drawing needs the memory more
    stop(); if (slides.some(s => s.bg && !s.bg.blob)) { say('Downloading the background videos…', .3); await Promise.all(slides.map((s, i) => getClip(i))); }
    stop(); if (slides.some(s => s.av.on)) { say('Preparing the avatar…', .32); await presenter.load(new URL(AVATAR_ZIPS + avatarId + '.zip', location.href).href); }
    stop(); pvx = new PhoneVideo(renderer, settings(VIDEO_W)); $('mkCanvas').replaceChildren(pvx.out); const t = performance.now(); let done0 = null;
    const blob = await pvx.exportPhone({ signal: sig, onPause: on => say(on ? 'Paused while DeckPersona was in the background…' : 'Carrying on…'), onProgress: (d, all) => { done0 ??= d; const el = (performance.now() - t) / 1000, left = d > 40 ? Math.ceil(el / d * (all - d)) : 0; say(`Drawing the video, ${Math.floor(d / all * 100)}%` + (left ? `, about ${left > 90 ? Math.ceil(left / 60) + ' min' : left + ' s'} left` : ''), .35 + .63 * d / all); } });
    result = new File([blob], (deck.name.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'DeckPersona video') + '.mp4', { type: 'video/mp4' });
    if (resultUrl) URL.revokeObjectURL(resultUrl); resultUrl = URL.createObjectURL(result); $('vid').src = resultUrl; $('dl').href = resultUrl; $('dl').download = result.name; $('share').hidden = !navigator.canShare?.({ files: [result] });
    $('fnInfo').textContent = `${clock(pvx.totalMs / 1000)} long, ${(blob.size / 1e6).toFixed(1)} MB, made in ${clock((performance.now() - T0) / 1000)}${pvx.resumed ? `, resumed ${pvx.resumed} time${pvx.resumed > 1 ? 's' : ''}` : ''}${pvx.skipped ? '. One background video could not be read and was left out' : ''}.`;
    window.__test = { resumed: pvx.resumed, voice: V.voiceSource() };
    panel('finished');
  } catch (e) { if (e.name === 'AbortError') { job = null; go(2); } else { console.error(e); $('flMsg').textContent = e.message || String(e); panel('failed'); } }
  finally { job = null; pvx?.dispose(); document.removeEventListener('visibilitychange', wake); try { lock?.release(); } catch {} }
}
$('share').onclick = () => navigator.share({ files: [result] }).catch(e => { if (e.name !== 'AbortError') toast('Sharing did not work. Use Download MP4.'); });

offerResume();
