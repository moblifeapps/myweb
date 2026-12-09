/**
 * transitions.js — MLApplications
 * GPU transitions between two complete frames (WebGL), in the spirit of FFmpeg's xfade filter,
 * plus matte transitions: a grayscale mask video decides where the next slide shows through
 * (black = slide A, white = slide B) – the same idea as Desktop Live Wallpaper+.
 *
 *   const gl = new TransitionGL();
 *   gl.render(ctx2d, canvasA, canvasB, { kind: 'gl', name: 'circleopen' }, progress);
 *   gl.render(ctx2d, canvasA, canvasB, { kind: 'matte', glow: 0.6 }, progress, matteCanvas);
 */

// Each body returns the output colour for uv (0,0 = top-left). Helpers: A(uv), B(uv), p, res, aspect, soft, rand(), wipe(),
// and for the ShutterStudio ones: PI, rand2(x, y), vnoise(x, y), mirror2(uv), sst(a, b, x) = smoothstep that also allows a > b (as HLSL).
import { MULTI_SCREEN } from './multiscreen-data.js';

export const GL_TRANSITIONS = [
  { id: 'fade',        label: 'Fade',            group: 'Basic',  body: 'return mix(A(uv), B(uv), p);' },
  { id: 'fadeblack',   label: 'Fade to black',   group: 'Basic',  body: 'return p < .5 ? mix(A(uv), vec4(0.,0.,0.,1.), p*2.) : mix(vec4(0.,0.,0.,1.), B(uv), p*2.-1.);' },
  { id: 'fadewhite',   label: 'Fade to white',   group: 'Basic',  body: 'return p < .5 ? mix(A(uv), vec4(1.), p*2.) : mix(vec4(1.), B(uv), p*2.-1.);' },
  { id: 'dissolve',    label: 'Dissolve',        group: 'Basic',  body: 'float r = rand(floor(uv*res/3.)); return mix(A(uv), B(uv), smoothstep(r-.08, r+.08, p*1.16-.08));' },
  { id: 'hblur',       label: 'Blur cross',      group: 'Basic',  body: 'float k = sin(p*3.14159)*.035; vec4 s = vec4(0.); for (int i = -6; i <= 6; i++) { vec2 o = vec2(float(i)*k/6., 0.); s += mix(A(uv+o), B(uv+o), p); } return s/13.;' },
  { id: 'pixelize',    label: 'Pixelize',        group: 'Basic',  body: 'float q = min(p, 1.-p)*2.; float cell = max(1., q*res.y/14.); vec2 c = (floor(uv*res/cell)+.5)*cell/res; return mix(A(c), B(c), smoothstep(.42, .58, p));' },
  { id: 'zoomin',      label: 'Zoom in',         group: 'Basic',  body: 'vec2 c = uv-.5; return mix(A(.5+c/(1.+p*1.4)), B(uv), smoothstep(.15, 1., p));' },
  { id: 'zoomout',     label: 'Zoom out',        group: 'Basic',  body: 'vec2 c = uv-.5; return mix(A(uv), B(.5+c*(1.+(1.-p)*1.4)), smoothstep(0., .85, p));' },

  { id: 'wipeleft',    label: 'Wipe left',       group: 'Wipe & slide', body: 'return mix(A(uv), B(uv), wipe(1.-uv.x));' },
  { id: 'wiperight',   label: 'Wipe right',      group: 'Wipe & slide', body: 'return mix(A(uv), B(uv), wipe(uv.x));' },
  { id: 'wipeup',      label: 'Wipe up',         group: 'Wipe & slide', body: 'return mix(A(uv), B(uv), wipe(1.-uv.y));' },
  { id: 'wipedown',    label: 'Wipe down',       group: 'Wipe & slide', body: 'return mix(A(uv), B(uv), wipe(uv.y));' },
  { id: 'diagonal',    label: 'Diagonal wipe',   group: 'Wipe & slide', body: 'return mix(A(uv), B(uv), wipe((uv.x+uv.y)*.5));' },
  { id: 'slideleft',   label: 'Push left',       group: 'Wipe & slide', body: 'float x = uv.x+p; return x < 1. ? A(vec2(x, uv.y)) : B(vec2(x-1., uv.y));' },
  { id: 'slideright',  label: 'Push right',      group: 'Wipe & slide', body: 'float x = uv.x-p; return x >= 0. ? A(vec2(x, uv.y)) : B(vec2(x+1., uv.y));' },
  { id: 'slideup',     label: 'Push up',         group: 'Wipe & slide', body: 'float y = uv.y+p; return y < 1. ? A(vec2(uv.x, y)) : B(vec2(uv.x, y-1.));' },
  { id: 'slidedown',   label: 'Push down',       group: 'Wipe & slide', body: 'float y = uv.y-p; return y >= 0. ? A(vec2(uv.x, y)) : B(vec2(uv.x, y+1.));' },
  { id: 'coverleft',   label: 'Cover',           group: 'Wipe & slide', body: 'float x = uv.x-(1.-p); return x >= 0. ? B(vec2(x, uv.y)) : A(uv);' },
  { id: 'uncoverleft', label: 'Uncover',         group: 'Wipe & slide', body: 'float x = uv.x+p; return x < 1. ? A(vec2(x, uv.y)) : B(uv);' },

  { id: 'circleopen',  label: 'Circle open',     group: 'Shapes', body: 'vec2 d = (uv-.5)*vec2(aspect, 1.); float R = length(vec2(aspect*.5, .5)); float t = p*(R+soft); return mix(A(uv), B(uv), 1.-smoothstep(t-soft, t, length(d)));' },
  { id: 'circleclose', label: 'Circle close',    group: 'Shapes', body: 'vec2 d = (uv-.5)*vec2(aspect, 1.); float R = length(vec2(aspect*.5, .5)); float t = (1.-p)*(R+soft); return mix(A(uv), B(uv), smoothstep(t-soft, t, length(d)));' },
  { id: 'radial',      label: 'Clock',           group: 'Shapes', body: 'vec2 d = (uv-.5)*vec2(aspect, 1.); float a = atan(d.x, -d.y)/6.2831853+.5; return mix(A(uv), B(uv), 1.-smoothstep(p*1.04-.02, p*1.04, a));' },
  { id: 'diamond',     label: 'Diamond',         group: 'Shapes', body: 'vec2 d = abs(uv-.5)*vec2(aspect, 1.); float t = p*(aspect*.5+.5+soft); return mix(A(uv), B(uv), 1.-smoothstep(t-soft, t, d.x+d.y));' },
  { id: 'blinds',      label: 'Blinds',          group: 'Shapes', body: 'float f = fract(uv.x*10.); return mix(A(uv), B(uv), 1.-smoothstep(p-.04, p+.04, f));' },
  { id: 'squares',     label: 'Squares',         group: 'Shapes', body: 'vec2 g = floor(uv*vec2(16., 9.)); float r = rand(g)*.6; return mix(A(uv), B(uv), smoothstep(r, r+.4, p));' },
  // ── From ShutterStudio (MLApplications.Transitions.Gpu, Shaders_Selected): ported from SM5 HLSL to WebGL GLSL ──
  { id: "fx_flashwhite", label: "Flash white", group: "Light & flare", body: "float flash = sin(p*PI); vec4 src = p < .5 ? A(uv) : B(uv); return mix(src, vec4(1.), flash*.9);" },  // ShutterStudio 001
  { id: "fx_lightleak", label: "Light leak burn", group: "Light & flare", body: "float mid = 1.-abs(p-.5)*2.; float leak = sst(.8, 0., length(uv-vec2(.3+p*.4, .5)))*mid; vec4 r = mix(A(uv), B(uv), sst(0., 1., p)); r.rgb += vec3(1., .6, .2)*leak*2.; return r;" },  // ShutterStudio 005
  { id: "fx_softleak", label: "Soft light leak", group: "Light & flare", body: "vec4 a = A(uv), b = B(uv); vec2 lp = vec2(.3+p*.4, .5); float d = distance(uv, lp); float lr = .4+p*.3; float light = sst(lr, 0., d)*(1.-abs(p-.5)*2.); vec4 bl = vec4(1.-(1.-a.r)*(1.-1.*light*1.5), 1.-(1.-a.g)*(1.-.8*light*1.5), 1.-(1.-a.b)*(1.-.5*light*1.5), a.a); return mix(bl, b, sst(0., 1., p));" },  // ShutterStudio 017
  { id: "fx_anamorphic", label: "Anamorphic streak", group: "Light & flare", body: "vec4 a = A(uv), b = B(uv); float mid = 1.-abs(p-.5)*2.; float st = sst(.02+mid*.05, 0., abs(uv.y-.5)); st *= sst(0., .2, uv.x)*sst(1., .8, uv.x); float s = st*mid*2.; vec4 bl = vec4(1.-(1.-a.r)*(1.-.4*s), 1.-(1.-a.g)*(1.-.6*s), 1.-(1.-a.b)*(1.-1.*s), a.a); return mix(bl, b, sst(0., 1., p));" },  // ShutterStudio 018
  { id: "fx_lensflare", label: "Lens flare wipe", group: "Light & flare", body: "float fx = mix(-.2, 1.2, p); float d = distance(uv, vec2(fx, .5)); float core = sst(.08, 0., d); float st = sst(.03, 0., abs(uv.y-.5))*sst(.4, 0., abs(uv.x-fx)); vec4 r = mix(A(uv), B(uv), sst(.3, .7, p)); float s = core+st*.5; return vec4(r.rgb+vec3(1., .8, .5)*s, r.a);" },  // ShutterStudio 028
  { id: "fx_lightburst", label: "Light burst", group: "Light & flare", body: "vec2 d = uv-.5; float dist = length(d); float ang = atan(d.y, d.x); float mid = 1.-abs(p-.5)*2.; float rays = abs(sin(ang*8.))*sst(.5, 0., dist)*mid; vec4 r = mix(A(uv), B(uv), sst(.2, .8, p)); return vec4(r.rgb+vec3(1., .85, .6)*rays*.8, r.a);" },  // ShutterStudio 031
  { id: "fx_glowbloom", label: "Glow bloom", group: "Light & flare", body: "vec4 c = mix(A(uv), B(uv), p); float lum = dot(c.rgb, vec3(.299, .587, .114)); float k = lum*sin(p*PI)*.8; return vec4(c.rgb*(1.+k), c.a);" },  // ShutterStudio 011
  { id: "fx_lightsweep", label: "Light sweep door", group: "Light & flare", body: "float edge = mix(-.1, 1.1, p); float sf = .05; float mask = sst(edge-sf, edge+sf, uv.x); float g = 1.-sst(0., sf*2., abs(uv.x-edge)); vec4 r = mix(B(uv), A(uv), mask); return vec4(r.rgb+vec3(1., .9, .7)*g*.8, r.a);" },  // ShutterStudio 021
  { id: "fx_leakblinds", label: "Light leak blinds", group: "Light & flare", body: "float sl = 12.; float idx = floor(uv.y*sl); float ph = fract(uv.y*sl); float dl = idx/sl*.3; float lp = clamp((p-dl)/(1.-dl), 0., 1.); float mask = sst(ph-.1, ph+.1, lp); float g = (1.-sst(0., .1, abs(ph-lp)))*sin(p*PI); vec4 r = mix(A(uv), B(uv), mask); return vec4(r.rgb+vec3(1., .8, .6)*g*.5, r.a);" },  // ShutterStudio 025
  { id: "fx_kenburns", label: "Ken Burns zoom", group: "Motion & blur", body: "float e = sst(0., 1., p); vec2 c = vec2(.5); return mix(A(c+(uv-c)*(1.+e*.1)), B(c+(uv-c)*(1.2-e*.2)), e);" },  // ShutterStudio 002
  { id: "fx_whippan", label: "Whip pan", group: "Motion & blur", body: "float mid = 1.-abs(p-.5)*2.; float bl = mid*.1; vec2 ua = uv+vec2(p, 0.), ub = uv-vec2(1.-p, 0.); vec4 a = vec4(0.), b = vec4(0.); for (int i = -1; i <= 1; i++) { a += A(ua+vec2(float(i)*bl, 0.)); b += B(ub+vec2(float(i)*bl, 0.)); } return p < .5 ? a/3. : b/3.;" },  // ShutterStudio Shaders/001
  { id: "fx_crosszoom", label: "Cross zoom", group: "Motion & blur", body: "vec2 c = vec2(.5), d = uv-c; if (p < .5) { float t = p*2.; return mix(A(uv), A(c+d*(1.+t*.8)), t); } float t = (p-.5)*2.; return mix(B(c+d*(1.8-t*.8)), B(uv), t);" },  // ShutterStudio 023
  { id: "fx_radialzoom", label: "Radial zoom blur", group: "Motion & blur", body: "float ph1 = clamp(p/.5, 0., 1.), ph2 = clamp((p-.5)/.5, 0., 1.); float eo = ph1 <= 0. ? 0. : pow(2., 10.*(ph1-1.)); float ei = ph2 >= 1. ? 1. : 1.-pow(2., -10.*ph2); float zA = eo*.35, zB = (1.-ei)*.35, bl = sin(p*PI)*.15; vec2 d = uv-.5; vec4 ca = vec4(0.), cb = vec4(0.); for (int i = 0; i < 12; i++) { float sp = float(i)/11.;   ca += A(mirror2(.5+d*(1.+zA*(sp-.5)-sp*bl))); cb += B(mirror2(.5+d*(1.+zB*(sp-.5)-sp*bl))); } return mix(ca/12., cb/12., sst(.4, .6, p));" },  // ShutterStudio 009
  { id: "fx_blurdissolve", label: "Blur dissolve", group: "Motion & blur", body: "float mid = 1.-abs(p-.5)*2.; vec2 o = vec2(.01)*mid; vec4 blur = (A(uv+o)+A(uv-o)+B(uv+o)+B(uv-o))*.25; return mix(mix(A(uv), B(uv), p), blur, mid*.8);" },  // ShutterStudio 006
  { id: "fx_boxblur", label: "Soft blur", group: "Motion & blur", body: "float r = sin(p*PI)*.012; vec4 a = vec4(0.), b = vec4(0.); for (int x = -2; x <= 2; x++) for (int y = -2; y <= 2; y++) { vec2 o = vec2(float(x), float(y))*r; a += A(uv+o); b += B(uv+o); } return mix(a/25., b/25., p);" },  // ShutterStudio 010
  { id: "fx_dirblur", label: "Directional blur", group: "Motion & blur", body: "float mid = 1.-abs(p-.5)*2.; vec2 d = vec2(mid*.05, 0.); vec4 ab = (A(uv-d)+A(uv)+A(uv+d))/3., bb = (B(uv-d)+B(uv)+B(uv+d))/3.; return mix(p < .5 ? ab : bb, p < .5 ? A(uv) : B(uv), sst(.4, .6, p));" },  // ShutterStudio 024
  { id: "fx_dreamy", label: "Dreamy blur", group: "Motion & blur", body: "float mid = 1.-abs(p-.5)*2.; vec2 o = vec2(.01*mid); vec4 ab = (A(uv+o)+A(uv-o)+A(uv+vec2(o.x, -o.y))+A(uv+vec2(-o.x, o.y)))*.25; vec4 bb = (B(uv+o)+B(uv-o)+B(uv+vec2(o.x, -o.y))+B(uv+vec2(-o.x, o.y)))*.25; vec4 s = p < .5 ? ab : bb; return vec4(s.rgb+vec3(.2, .15, .3)*mid, s.a);" },  // ShutterStudio 026
  { id: "fx_glitchrgb", label: "Glitch RGB split", group: "Glitch & distort", body: "float mid = 1.-abs(p-.5)*2.; float blk = floor(uv.y*20.); float sh = (rand2(blk, floor(p*10.))-.5)*.1*mid; vec4 g = p < .5 ? vec4(A(uv+vec2(sh, 0.)).r, A(uv).g, A(uv-vec2(sh, 0.)).b, 1.) : vec4(B(uv+vec2(sh, 0.)).r, B(uv).g, B(uv-vec2(sh, 0.)).b, 1.); return g;" },  // ShutterStudio 022
  { id: "fx_glitchslice", label: "Glitch slice", group: "Glitch & distort", body: "float sl = floor(uv.y*30.); float sh = (rand2(sl, floor(p*10.))-.5)*.1*(1.-abs(p-.5)*2.); vec2 q = uv+vec2(sh, 0.); return p < .5 ? A(q) : B(q);" },  // ShutterStudio Shaders/013
  { id: "fx_glitchblocks", label: "Glitch blocks", group: "Glitch & distort", body: "float rnd = rand2(floor(uv.x/.08), floor(uv.y/.08)); float lp = clamp((p-rnd*.4)/.6, 0., 1.); float m = step(.5, lp); float sp = sin(lp*PI)*.02; vec4 bs = vec4(B(uv+vec2(sp, 0.)).r, B(uv).g, B(uv-vec2(sp, 0.)).b, 1.); return mix(A(uv), bs, m);" },  // ShutterStudio 029
  { id: "fx_shake", label: "Camera shake", group: "Glitch & distort", body: "float mid = 1.-abs(p-.5)*2.; float t = floor(p*40.); vec2 sh = (vec2(rand2(t, 1.7), rand2(t, 9.2))-.5)*.04*mid; return p < .5 ? A(uv+sh) : B(uv+sh);" },  // ShutterStudio 007
  { id: "fx_turbulent", label: "Turbulent warp", group: "Glitch & distort", body: "float ds = sin(p*PI)*.1; float nx = vnoise(uv.x*3., uv.y*3.)*2.-1., ny = vnoise(uv.x*3.+37.1, uv.y*3.+17.3)*2.-1.; vec2 q = uv+vec2(nx, ny)*ds; return mix(A(q), B(q), p);" },  // ShutterStudio 014
  { id: "fx_wavewarp", label: "Wave warp", group: "Glitch & distort", body: "float w = sin(uv.y*15.+p*10.)*.03*sin(p*PI); vec2 q = vec2(uv.x+w, uv.y); return mix(A(q), B(q), p);" },  // ShutterStudio 016
  { id: "fx_circleglow", label: "Glowing circle", group: "Reveals", body: "vec2 d = (uv-.5)*vec2(aspect, 1.); float dist = length(d)/length(vec2(aspect*.5, .5))*.7071; float rad = p*.8, sf = .05; float m = sst(rad+sf, rad-sf, dist); float e = sst(0., sf, abs(dist-rad)); vec4 r = mix(A(uv), B(uv), m); return vec4(r.rgb+vec3(1., .9, .7)*(1.-e)*.5*step(.001, p)*step(p, .999), r.a);" },  // ShutterStudio 030
  { id: "fx_vignette", label: "Vignette wipe", group: "Reveals", body: "float dist = distance(uv, vec2(.5)); float m = sst(p, p-.2, dist); return mix(A(uv), B(uv), m);" },  // ShutterStudio 008
  { id: "fx_radialscale", label: "Radial scale", group: "Reveals", body: "vec2 c = vec2(.5), d = uv-c; float dist = length(d); float rv = sst(p*.707+.1, p*.707, dist); return mix(A(uv), B(c+d*(.5+p*.5)), rv);" },  // ShutterStudio 020
  { id: "fx_tornedge", label: "Torn edge", group: "Reveals", body: "float n = vnoise(uv.x*5., uv.y*5.); float th = p*1.3-n*.3; return th <= .5 ? A(uv) : B(uv);" },  // ShutterStudio 013
  { id: "fx_lumawipe", label: "Luma wipe", group: "Reveals", body: "vec4 a = A(uv), b = B(uv); float l = dot(b.rgb, vec3(.299, .587, .114)); float th = mix(-.2, 1.2, p); return mix(b, a, sst(th, th+.3, l));" },  // ShutterStudio 019
  { id: "fx_bubbles", label: "Bubble cells", group: "Reveals", body: "vec2 g = floor(uv*10.); float cd = length(fract(uv*10.)-.5); float lp = clamp((p-rand2(g.x, g.y)*.3)/.7, 0., 1.); return mix(A(uv), B(uv), sst(.5, .4, cd+(1.-lp)*.75-lp*.35));" },  // ShutterStudio 027
  { id: "fx_tilezoom", label: "Tile zoom", group: "Reveals", body: "vec2 tile = floor(uv*vec2(16., 9.)), f = fract(uv*vec2(16., 9.)); float rv = rand2(tile.x, tile.y); float tt = sst(rv*.5, rv*.5+.5, p); float fr = tt*1.35; float d = max(abs(f.x-.5), abs(f.y-.5))*2.; float m = sst(fr, fr-.12, d); float z = sin(p*PI)*.03; vec2 c = uv-.5; return mix(A(.5+c*(1.+z)), B(.5+c*(1.-z)), m);" },  // ShutterStudio 032
];

// Multi-screen transitions: several videos in moving panels (rectangles, slanted quads, rounded cards, circles,
// diamonds) that end with the next slide full screen. Each one is keyframe data (30 fps) traced from a reference
// animation, played by TransitionGL.renderMulti(). Media 1 = the next slide, media 2 = the current slide,
// media 3+ = other videos of the deck (or a vignette / black & white / luma-shifted copy when there are none).
const MULTI = new Map(MULTI_SCREEN.items.map(t => [t.id, t]));
for (const t of MULTI_SCREEN.items)
  GL_TRANSITIONS.push({ id: t.id, label: t.label, group: `Multi-screen · ${t.n}`, multi: t.n, ms: Math.round(t.f.length / MULTI_SCREEN.fps * 1000) });
/** Number of screens of a multi-screen transition (0 = not one). */
export function multiScreens(id) { return MULTI.get(id)?.n || 0; }
/** "Auto multi-screen": the screen counts used in turn between slides (counts without transitions are skipped). */
export const AUTO_MULTI = 'auto-ms';
const AUTO_PATTERN = [4, 3, 5];
/** Multi-screen transitions in the free version (the others need DeckPersona Pro). */
export const MS_FREE = ['ms2_01', 'ms2_02', 'ms3_01', 'ms3_02'];
let msFreeOnly = false;
/** Free version: auto mode uses only the free multi-screen transitions. */
export function setMultiFreeOnly(on) { msFreeOnly = !!on; }
/** True for a multi-screen transition that needs Pro. */
export function multiLocked(id) { return MULTI.has(id) && !MS_FREE.includes(id); }
/** The multi-screen transition auto mode uses into slide `to` (1 = between the first two slides). */
export function autoMulti(to) {
  const pool = MULTI_SCREEN.items.filter(t => !msFreeOnly || MS_FREE.includes(t.id));
  const counts = (msFreeOnly ? [3, 2] : AUTO_PATTERN).filter(n => pool.some(t => t.n === n));
  if (!counts.length) return null;
  const k = Math.max(0, to - 1), n = counts[k % counts.length];
  const ids = pool.filter(t => t.n === n).map(t => t.id);
  return ids[Math.floor(k / counts.length) % ids.length];   // a different one of that count each time round
}
/** Natural length (ms) of a multi-screen transition. */
export function multiMs(id) { const t = MULTI.get(id); return t ? Math.round(t.f.length / MULTI_SCREEN.fps * 1000) : 0; }

const MS_FRAG = `precision highp float;
varying vec2 uv;
uniform sampler2D tS;
uniform vec2 res;
uniform int kind;            // 0 = convex polygon (eroded by rad, then rounded), 1 = ellipse, 2 = full frame
uniform vec2 V[9];           // polygon vertices in pixels, V[nv] = V[0]
uniform int nv;
uniform float orient, rad;
uniform vec4 E;              // ellipse: centre (px), radii (px)
uniform float eAng;
uniform vec2 C;              // media centre (px)
uniform float K, ang;        // media scale and rotation
uniform int variant;         // 0 none, 1 vignette, 2 black & white, 3 luma shift
uniform float bright;
float sdPoly(vec2 P) {
  float hmax = -1e9, dmin = 1e9;
  for (int i = 0; i < 8; i++) {
    if (i >= nv) break;
    vec2 a = V[i], b = V[i+1], e = b-a;
    float L = max(length(e), 1e-4);
    vec2 n = vec2(e.y, -e.x)/L*orient;
    hmax = max(hmax, dot(P-a, n));
    float t = clamp(dot(P-a, e)/(L*L), 0., 1.);
    dmin = min(dmin, length(P-(a+e*t)));
  }
  return (hmax > 0. ? dmin : hmax) - rad;
}
float sdEll(vec2 P) {
  vec2 d = P-E.xy; float c = cos(eAng), s = sin(eAng);
  vec2 q = vec2(c*d.x+s*d.y, -s*d.x+c*d.y);
  vec2 ab = max(E.zw, vec2(1e-3));
  float k0 = length(q/ab), k1 = length(q/(ab*ab));
  return k1 > 0. ? k0*(k0-1.)/k1 : -min(ab.x, ab.y);
}
void main() {
  vec2 P = uv*res;
  float sd = kind == 0 ? sdPoly(P) : kind == 1 ? sdEll(P) : -1e3;
  float a = clamp(.5-sd, 0., 1.);
  if (a <= 0.) discard;
  vec2 d = P-C; float c = cos(ang), s = sin(ang);
  vec2 m = vec2(c*d.x+s*d.y, -s*d.x+c*d.y)/K + res*.5;
  vec2 tuv = m/res;
  vec3 col = texture2D(tS, clamp(tuv, 0., 1.)).rgb;
  if (variant == 1) col *= mix(1., smoothstep(.95, .25, length((tuv-.5)*vec2(1.15, 1.))), .9);
  else if (variant == 2) col = vec3(dot(col, vec3(.299, .587, .114)));
  else if (variant == 3) { float l = dot(col, vec3(.299, .587, .114)); col = clamp(col*.55 + vec3(pow(l, .6))*.6 + vec3(.05, .02, -.02), 0., 1.); }
  gl_FragColor = vec4(col*bright, a);
}`;

const VERT = `attribute vec2 pos; varying vec2 uv;
void main() { uv = vec2(pos.x*.5+.5, .5-pos.y*.5); gl_Position = vec4(pos, 0., 1.); }`;

const HEAD = `precision highp float;
varying vec2 uv;
uniform sampler2D tA, tB, tM;
uniform float p, soft, glow, aspect;
uniform vec2 res;
uniform vec3 glowColor;
vec4 A(vec2 u) { return texture2D(tA, clamp(u, 0., 1.)); }
vec4 B(vec2 u) { return texture2D(tB, clamp(u, 0., 1.)); }
float rand(vec2 co) { return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453); }
float wipe(float x) { float t = p*(1.+2.*soft)-soft; return 1.-smoothstep(t-soft, t+soft, x); }
const float PI = 3.14159265;
float rand2(float x, float y) { return fract(sin(x*12.9898 + y*78.233) * 43758.5453); }
float vnoise(float x, float y) {
  float xi = floor(x), yi = floor(y), xf = x-xi, yf = y-yi;
  float tl = rand2(xi, yi), tr = rand2(xi+1., yi), bl = rand2(xi, yi+1.), br = rand2(xi+1., yi+1.);
  float su = xf*xf*(3.-2.*xf), sv = yf*yf*(3.-2.*yf);
  return mix(mix(tl, tr, su), mix(bl, br, su), sv);
}
float sst(float a, float b, float x) { float k = clamp((x-a)/(b-a), 0., 1.); return k*k*(3.-2.*k); }
vec2 mirror2(vec2 q) { vec2 m = fract(q*.5)*2.; return vec2(m.x > 1. ? 2.-m.x : m.x, m.y > 1. ? 2.-m.y : m.y); }
`;

const MATTE_BODY = `float m = texture2D(tM, uv).r;
  m = smoothstep(.5-soft, .5+soft, m);
  vec4 c = mix(A(uv), B(uv), m);
  float e = 1.-abs(m*2.-1.);
  c.rgb += glowColor*glow*e*e;
  return c;`;

/** Calm, cinematic ones the "In a hurry?" wizard may pick between slides (with the matte transitions). */
export const QUICK_GL = ['fx_lightleak', 'fx_softleak', 'fx_lensflare', 'fx_lightburst', 'fx_anamorphic', 'fx_kenburns', 'fx_crosszoom',
  'fx_radialzoom', 'fx_dreamy', 'fx_blurdissolve', 'fx_whippan', 'fx_circleglow', 'fx_lightsweep'];

export class TransitionGL {
  constructor() {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false })
      || this.canvas.getContext('experimental-webgl');
    this.gl = gl || null;
    this.programs = new Map();
    if (!gl) return;
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.tex = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(() => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    });
  }
  get ok() { return !!this.gl; }

  _program(key, body) {
    if (this.programs.has(key)) return this.programs.get(key);
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Transition shader: ' + gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, HEAD + `vec4 tr(vec2 uv) { ${body} }\nvoid main() { gl_FragColor = tr(uv); }`));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Transition program: ' + gl.getProgramInfoLog(prog));
    const u = (n) => gl.getUniformLocation(prog, n);
    const entry = { prog, pos: gl.getAttribLocation(prog, 'pos'),
      tA: u('tA'), tB: u('tB'), tM: u('tM'), p: u('p'), soft: u('soft'), glow: u('glow'), aspect: u('aspect'), res: u('res'), glowColor: u('glowColor') };
    this.programs.set(key, entry);
    return entry;
  }

  _upload(unit, src) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[unit]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  }

  /**
   * Draw the transition frame into ctx (same size as A/B).
   * def: { kind: 'gl', name } | { kind: 'matte', soft?, glow?, glowColor? };  matte: canvas/image/video for 'matte'
   * Returns false when WebGL is unavailable (caller should fall back).
   */
  render(ctx, A, B, def, p, matte = null, extras = null) {
    if (!this.gl) return false;
    if (def.kind === 'gl' && MULTI.has(def.name)) return this.renderMulti(ctx, A, B, extras, def.name, p);
    const gl = this.gl;
    const W = A.width, H = A.height;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    let pr;
    if (def.kind === 'matte') {
      if (!matte) return false;
      pr = this._program('matte', MATTE_BODY);
    } else {
      const t = GL_TRANSITIONS.find(x => x.id === def.name) || GL_TRANSITIONS[0];
      pr = this._program(t.id, t.body);
    }
    gl.viewport(0, 0, W, H);
    gl.useProgram(pr.prog);
    gl.enableVertexAttribArray(pr.pos);
    gl.vertexAttribPointer(pr.pos, 2, gl.FLOAT, false, 0, 0);
    this._upload(0, A); gl.uniform1i(pr.tA, 0);
    this._upload(1, B); gl.uniform1i(pr.tB, 1);
    if (def.kind === 'matte') { this._upload(2, matte); gl.uniform1i(pr.tM, 2); }
    gl.uniform1f(pr.p, Math.max(0, Math.min(1, p)));
    gl.uniform1f(pr.soft, def.kind === 'matte' ? (def.soft ?? 0.06) : (def.soft ?? 0.02));
    gl.uniform1f(pr.glow, def.glow ?? 0);
    gl.uniform1f(pr.aspect, W / H);
    gl.uniform2f(pr.res, W, H);
    const gc = def.glowColor || [1, 0.85, 0.55];
    gl.uniform3f(pr.glowColor, gc[0], gc[1], gc[2]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    ctx.drawImage(this.canvas, 0, 0, W, H);
    return true;
  }
}

// ── multi-screen ──────────────────────────────────────────────────────────────
/** Interpolated panels at progress p: [{m, t, c:[x,y], k, a, r, g:[...]}] in draw order (normalised 0..1). */
function multiPanels(T, p) {
  const F = T.f.length, x = Math.max(0, Math.min(1, p))*(F-1);
  const i0 = Math.floor(x), i1 = Math.min(F-1, i0+1), w = x-i0;
  const P0 = T.f[i0], P1 = T.f[i1];
  const same = (a, b) => a && b && a[0] === b[0] && a[1] === b[1] && a.length === b.length;
  return P0.map((a, j) => {
    let b = P1[j];
    if (!same(a, b)) b = P1.find(q => same(a, q)) || a;
    const v = a.map((x, k) => k < 2 ? x : x + (b[k]-x)*w);
    return { m: v[0], t: v[1], c: [v[2], v[3]], k: v[4], a: v[5], r: v[6], g: v.slice(7) };
  });
}
/** Gives the WebGL context back at once. The browser keeps only about 16 alive: every preview and every video made
 *  a new one and never released it, so after many videos the oldest were lost and the graphics chip ran short
 *  (the video encoder then failed until the app was restarted). */
TransitionGL.prototype.dispose = function () {
  const gl = this.gl;
  this.gl = null;
  this.programs?.clear?.();
  this._ms = null;
  if (gl) { try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch {} }
  this.canvas.width = this.canvas.height = 0;
};

TransitionGL.prototype._msProgram = function () {
  if (this._ms) return this._ms;
  const gl = this.gl;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Multi-screen shader: ' + gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, MS_FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Multi-screen program: ' + gl.getProgramInfoLog(prog));
  const u = {};
  for (const n of ['tS', 'res', 'kind', 'V', 'nv', 'orient', 'rad', 'E', 'eAng', 'C', 'K', 'ang', 'variant', 'bright']) u[n] = gl.getUniformLocation(prog, n);
  return (this._ms = { prog, pos: gl.getAttribLocation(prog, 'pos'), u });
};
/**
 * Draw multi-screen transition `id` at progress p. A = current slide (media 2), B = next slide (media 1),
 * extras = [{ src, variant }] for media 3, 4, … (variant 0 none, 1 vignette, 2 black & white, 3 luma shift).
 * Missing extras are made from A.
 */
TransitionGL.prototype.renderMulti = function (ctx, A, B, extras, id, p) {
  const T = MULTI.get(id);
  if (!this.gl || !T) return false;
  const gl = this.gl;
  const W = A.width, H = A.height;
  if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
  const pr = this._msProgram(), u = pr.u;
  gl.viewport(0, 0, W, H);
  gl.useProgram(pr.prog);
  gl.enableVertexAttribArray(pr.pos);
  gl.vertexAttribPointer(pr.pos, 2, gl.FLOAT, false, 0, 0);
  gl.uniform2f(u.res, W, H);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  // media → texture unit (+ variant); every source uploaded once per frame
  const units = new Map();
  const unitOf = (src) => {
    if (units.has(src)) return units.get(src);
    const k = units.size;
    if (k >= Math.min(this.tex.length, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS))) return 0;
    this._upload(k, src); units.set(src, k); return k;
  };
  const media = (m) => {
    if (m === 1) return { src: B, v: 0 };
    if (m === 2) return { src: A, v: 0 };
    const x = extras?.[m-3];
    return x?.src ? { src: x.src, v: x.variant || 0 } : { src: A, v: 1 + ((m-3) % 3) };
  };
  const set = (src, v, bright = 1) => {
    gl.activeTexture(gl.TEXTURE0 + unitOf(src));
    gl.uniform1i(u.tS, unitOf(src));
    gl.uniform1i(u.variant, v);
    gl.uniform1f(u.bright, bright);
  };
  // the current slide dims to black under the panels as they fly in
  const secs = p * T.f.length / MULTI_SCREEN.fps;
  const dim = 1 - Math.min(1, secs / 0.25);
  if (dim > 0) {
    set(A, 0, dim); gl.uniform1i(u.kind, 2);
    gl.uniform2f(u.C, W/2, H/2); gl.uniform1f(u.K, 1); gl.uniform1f(u.ang, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  for (const q of multiPanels(T, p)) {
    const { src, v } = media(q.m);
    set(src, v);
    gl.uniform2f(u.C, q.c[0]*W, q.c[1]*H);
    gl.uniform1f(u.K, q.k); gl.uniform1f(u.ang, q.a);
    if (q.t === 1) {
      gl.uniform1i(u.kind, 1);
      gl.uniform4f(u.E, q.g[0]*W, q.g[1]*H, q.g[2]*H, q.g[3]*H);
      gl.uniform1f(u.eAng, q.g[4]);
    } else {
      let pts = [];
      for (let i = 0; i + 1 < q.g.length; i += 2) pts.push([q.g[i]*W, q.g[i+1]*H]);
      let area = 0;
      for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i+1) % pts.length]; area += a[0]*b[1] - b[0]*a[1]; }
      const orient = area > 0 ? 1 : -1;
      const r = q.r * H;
      if (r > 0.5) pts = erode(pts, r, orient);
      const n = Math.min(8, pts.length);
      const flat = new Float32Array(18);
      for (let i = 0; i <= n; i++) { const pt = pts[i % n]; flat[i*2] = pt[0]; flat[i*2+1] = pt[1]; }
      gl.uniform1i(u.kind, 0);
      gl.uniform2fv(u.V, flat); gl.uniform1i(u.nv, n);
      gl.uniform1f(u.orient, orient); gl.uniform1f(u.rad, r > 0.5 ? r : 0);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  gl.disable(gl.BLEND);
  ctx.drawImage(this.canvas, 0, 0, W, H);
  return true;
};
/** Move every edge of a convex polygon inwards by r (for rounded corners: the shader adds r back). */
function erode(pts, r, orient) {
  const n = pts.length, lines = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i+1) % n], ex = b[0]-a[0], ey = b[1]-a[1], L = Math.hypot(ex, ey) || 1;
    const nx = ey/L*orient, ny = -ex/L*orient;          // outward normal (as in the shader)
    lines.push({ px: a[0]-nx*r, py: a[1]-ny*r, dx: ex/L, dy: ey/L });
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const l1 = lines[(i+n-1) % n], l2 = lines[i];
    const det = l1.dx*(-l2.dy) - l1.dy*(-l2.dx);
    if (Math.abs(det) < 1e-6) { out.push([l2.px, l2.py]); continue; }
    const t = ((l2.px-l1.px)*(-l2.dy) - (l2.py-l1.py)*(-l2.dx)) / det;
    out.push([l1.px + l1.dx*t, l1.py + l1.dy*t]);
  }
  return out;
}

/** Two little sample frames (A: blue, B: orange) for picker thumbnails. */
export function sampleFrames(w = 192, h = 108) {
  const mk = (c1, c2, letter) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, c1); g.addColorStop(1, c2);
    x.fillStyle = g; x.fillRect(0, 0, w, h);
    x.fillStyle = 'rgba(255,255,255,.9)';
    x.font = `bold ${Math.round(h * 0.42)}px system-ui, sans-serif`;
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText(letter, w / 2, h / 2 + 2);
    return c;
  };
  return { A: mk('#1e3a8a', '#3b82f6', 'A'), B: mk('#c2410c', '#fbbf24', 'B') };
}
