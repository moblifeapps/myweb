// backgrounds.js - Pixabay clips: the site's own list, live search and downloads through the existing Worker.
const PROXY = 'https://pixquery.mlapplications.com', CACHE = 'pptx-bg-pixabay';
const plain = s => (s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''), stem = w => w.replace(/(ing|es|s)$/, '');
let list = null; const asked = new Map(), have = new Map(), files = new Map();
const entry = x => { const tags = (x.t || '').split(',').map(t => t.trim()).filter(Boolean); return { id: x.i, tags, cat: x.c, poster: x.th, dl: x.m, user: x.a, page: x.p, w: x.w, h: x.h,
  title: tags.slice(0, 2).join(' & ').replace(/(^|\s)\S/g, c => c.toUpperCase()) || 'Pixabay video' }; };
export const loadList = () => list ??= fetch('../pixabay_videos.json').then(r => r.json()).then(d => { for (const x of d.items) if (x.i && x.m && !have.has(x.i)) have.set(x.i, entry(x)); return d.categories; }).catch(() => { list = null; return []; });
const wide = v => !(v.h > v.w);
export const byCategory = c => [...have.values()].filter(v => v.cat === c && wide(v));
async function ask(q, cat) {
  const k = q + '|' + (cat || ''); if (q.length < 3) return;
  if (!asked.has(k)) asked.set(k, fetch(`${PROXY}/videos?q=${encodeURIComponent(q)}&per_page=${cat ? 100 : 200}${cat ? '&category=' + cat : ''}`, { credentials: 'omit' }).then(r => r.json()).then(d => { for (const x of d.items || []) { if (x?.i && x.m && !have.has(x.i)) have.set(x.i, { ...entry(x), cat: x.c || cat }); } }).catch(e => { asked.delete(k); throw e; }));
  return asked.get(k);
}
function score(v, words, cat) {
  let s = 0, hits = 0; const pos = v.pos ??= (() => { const m = new Map(); v.tags.forEach((t, j) => { for (const w of plain(t).split(/\s+/)) if (w.length > 2 && !m.has(stem(w))) m.set(stem(w), j); }); return m; })();
  words.forEach((w, k) => { const j = pos.get(w); if (j == null) return; hits++; s += (j < 3 ? 3 : j < 8 ? 2 : 1) * (k ? 1 : 1.5); });
  return hits ? s + hits * hits * .5 + (cat && v.cat === cat ? 2 : 0) : 0;
}
const terms = q => plain(q).split(/[^a-z0-9]+/).filter(w => w.length > 2).map(stem);
const rank = (q, cat) => { const w = terms(q); return [...have.values()].filter(wide).map(v => [v, score(v, w, cat)]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]); };
export async function search(q) { await loadList(); let failed = false; await ask(plain(q).trim()).catch(() => failed = true); return { items: rank(q).map(x => x[0]), failed }; }
/** The best clip for a scene of an AI script; never the same clip twice. */
export async function pick({ q, cat, alt }, used) {
  if (!q) return null; await loadList();
  const best = async kw => { await Promise.all([cat ? ask(plain(kw), cat).catch(() => {}) : 0, ask(plain(kw)).catch(() => {})]); return rank(kw, cat).find(x => !used.has(x[0].id)); };
  let r = await best(q); if (alt && (!r || r[1] < 5)) { const b = await best(alt); if (b && (!r || b[1] > r[1])) r = b; }
  const v = r?.[0] || byCategory(cat).find(x => !used.has(x.id)); if (v) used.add(v.id); return v || null;
}
/** Download a clip once (kept in the browser's cache). */
export function download(v, onProgress) {
  if (!files.has(v.id)) files.set(v.id, (async () => {
    let cache, r; try { cache = await caches.open(CACHE); r = await cache.match(v.dl); } catch {}
    if (r) return new Blob([await r.arrayBuffer()], { type: 'video/mp4' });
    try { r = await fetch(v.dl, { credentials: 'omit' }); if (!r.ok) throw 0; } catch { r = await fetch(`${PROXY}/file?u=${encodeURIComponent(v.dl)}`, { credentials: 'omit' }); if (!r.ok) throw new Error('This clip could not be downloaded. Try another one.'); }
    const total = +r.headers.get('content-length') || 0, rd = r.body.getReader(), parts = []; let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; if (total) onProgress?.(n / total); }
    const blob = new Blob(parts, { type: 'video/mp4' }); try { await cache?.put(v.dl, new Response(blob, { headers: { 'content-type': 'video/mp4' } })); } catch {} return blob;
  })().catch(e => { files.delete(v.id); throw e; }));
  return files.get(v.id);
}
