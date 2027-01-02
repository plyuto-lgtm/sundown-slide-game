// The door: decides before anything heavy is downloaded whether the game can start here, and shows one finished screen where it can not.
// index.html loads only this file, country.js and config.js; the rest of the game is asked for in go(). LL_OPTS: manual or nogate = always open, bench = does nothing by itself (tools/uibench.html).
import { blocked } from './country.js';
import { LINK, SOURCE } from './config.js';
const O = globalThis.LL_OPTS || {}, D = globalThis.document;
export const LIMIT = { w: 760, h: 460, more: 24 }; // the smallest frame in CSS px, and how much more it takes to open again
/* f: { closed: the country, touch: number of touch points, fine: there is a mouse, trackpad or pen, coarse: the finger is the main pointer, side: shorter side of the screen, w, h: the frame, was: what is shown now } -> '' | 'country' | 'touch' | 'small' */
export function decide(f) {
  if (f.closed) return 'country';
  if (f.touch > 0 && (!f.fine || f.coarse && f.side < 600)) return 'touch'; // a phone with a pen has a fine pointer as well, but the screen of a phone
  const more = f.was === 'small' ? LIMIT.more : 0; return f.w < LIMIT.w + more || f.h < LIMIT.h + more ? 'small' : '';
}
export { chromium } from './config.js';

/* ---- the screen: the picture, the title of the start page, a line or two and, on a phone, the way to a computer ---- */
const TEXT = { country: ['Not available in your country.'], touch: ['Made for a keyboard.', 'Open it on a computer.'], small: ['Make the window larger.'] }, at = f => new URL('../assets/' + f, import.meta.url).href;
export const POSTER = at('poster.webp'); // also behind the loading list
export function screen(why) { const e = D.createElement('div'); e.id = 'gate'; e.dataset.why = why; e.setAttribute('role', 'dialog'); e.setAttribute('aria-labelledby', 'll-gate');
  e.innerHTML = `<picture><source media="(max-aspect-ratio:4/5)" srcset="${at('poster-tall.webp')}"><img src="${POSTER}" alt="" fetchpriority="high"></picture><h1 id="ll-gate">Sundown Slide</h1>
<div><p>${TEXT[why].map(t => `<span>${t}</span>`).join(' ')}</p>${why === 'touch' ? `<button aria-live="polite">Copy link</button><output hidden>${LINK.replace(/[^/]+$/, '<wbr>$&')}</output><small>Best in Chrome</small><a href="${SOURCE}" target="_blank" rel="noopener">GitHub</a>` : ''}</div>`;
  const b = e.querySelector('button'); if (b) b.onclick = () => copy(b, e.querySelector('output')); return e; }
/* The frame around the page can forbid the clipboard. Then the old way, with the address selected; where that is refused too, the address stays to be copied by hand. */
async function copy(b, out) { try { await navigator.clipboard.writeText(LINK); } catch { b.hidden = !(out.hidden = false); getSelection().selectAllChildren(out); let ok = false; try { ok = D.execCommand('copy'); } catch { } if (!ok) return; getSelection().removeAllRanges(); b.hidden = !(out.hidden = true); } b.textContent = 'Copied'; }

/* ---- the check: at the start for everything, later only for the size of the window ---- */
let el = null, started = false, tell = null; const media = q => matchMedia(q).matches;
const facts = () => ({ closed: !started && blocked(), touch: started ? 0 : navigator.maxTouchPoints || 0, fine: media('(any-pointer:fine)'), coarse: media('(pointer:coarse)'), side: Math.min(globalThis.screen.width, globalThis.screen.height), w: innerWidth, h: innerHeight, was: el?.dataset.why });
function check() { const why = decide(facts()); if (why === (el?.dataset.why || '')) return;
  const old = el; el = why ? screen(why) : null; if (el) D.body.append(el); if (old) { old.classList.add('off'); setTimeout(() => old.remove(), 400); }
  if (!why && !started) go(); if (started) tell?.(!!why); }
export const watch = f => { tell = f; if (el) f(true); }; // f(true) when the screen comes over the running game, f(false) when it goes
// asked for side by side as soon as the door is open; the order is the order of need
const CODE = 'main load sizes ui loading run records regions road physics camera terrain trees props roadsurface particles crest sky gi probe look weather nav map cockpit-dials cockpit glass post audio'.split(' ').map(n => `src/${n}.js`), BIG = ['assets/geo/route.js', 'assets/veg/plants.js'];
function go() { started = true; const ask = (rel, href, as) => { const l = D.createElement('link'); l.rel = rel; if (as) l.as = as; l.href = href; D.head.append(l); };
  if (!O.manual) ask('preload', POSTER, 'image'); for (const f of [...CODE, ...BIG]) ask('modulepreload', new URL('../' + f, import.meta.url).href); import('./boot.js'); }

if (D && !O.bench) { if (O.manual || O.nogate) go(); else { check(); if (!el && !started) go();
  addEventListener('resize', check); matchMedia('(any-pointer:fine)').addEventListener?.('change', () => started || check()); // a trackpad was connected to the tablet
  addEventListener('keydown', e => { if (el && started && !e.metaKey && !e.ctrlKey && !e.altKey) { e.stopImmediatePropagation(); e.preventDefault(); } }, true); } } // the menu under the screen does not hear the keys; this listener is there before its own
