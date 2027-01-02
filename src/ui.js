// Sundown Slide interface: one menu for start, pause, handling, settings, map and finish, and the display while driving. DOM + one small 2D canvas for the map.
// The map and the bend arrow come from nav.js, like the picture on the centre screen; what counts is in run.js. Reads game.state / game.road; writes game.paused, game.quality, game.aa, the sound, car.reset() and, behind the finish, the keys.
import { bendArrow, bends, metres, nextBend, strip } from './nav.js';
import { KINDS, LAP, stretches } from './regions.js';
import { Run } from './run.js';
import { NAME, Records, typed } from './records.js';
import { SOURCE } from './config.js';
import { country, flag } from './country.js';
import { Loading } from './loading.js';
import { ORDER } from './camera.js';
const WASD = { KeyW: 'ArrowUp', KeyA: 'ArrowLeft', KeyS: 'ArrowDown', KeyD: 'ArrowRight' };
const START_S = globalThis.LL_OPTS?.s ?? 60, STORE = 'lastlight.v1';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const L = 8192, wd = d => d - L * Math.round(d / L);
const num = n => Math.round(n).toLocaleString('en-US'), km = m => `${(m / 1000).toFixed(1)} km`, kmh = v => `${Math.round(v * 3.6)} km/h`, clock = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`, cap = s => s[0].toUpperCase() + s.slice(1), nth = n => n + (n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
// brake colour: near-white while the present speed is fine for the road ahead -> orange: brake -> red: too late to do it gently
const WHITE = [240, 238, 232], AMBER = [250, 150, 66], RED = [238, 64, 24];
const heat = t => { const [p, q, u] = t < .5 ? [WHITE, AMBER, t * 2] : [AMBER, RED, t * 2 - 1]; return `rgb(${p.map((v, j) => Math.round(v + (q[j] - v) * u)).join(',')})`; };
const HOLD = 6.6, STOP = 5; // m/s2 the wet road gives sideways, and on the brake
const hurry = (k, d, v, rain) => clamp((v / Math.sqrt(HOLD * (1 - .1 * rain) / Math.max(Math.abs(k), 1e-4) + 2 * STOP * Math.max(0, d - .35 * v)) - .92) / .32, 0, 1); // 0 fine .. 1 far too fast for a bend of curvature k in d metres

function load() { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } }

// car.aids: what the car does by itself, 0 off, .5 light (exact hands, no knowledge of the road), 1 full; drift 2: it never slides
export const AIDS = ['steer', 'speed', 'drift', 'abs', 'tc'], MODES = { grip: [1, 1, 2, 1, 1], easy: [1, 1, 1, 1, 1], natural: [.5, 0, .5, 1, 1], pro: [0, 0, 0, 1, 1] }, STEPS = { steer: [0, .5, 1], drift: [0, .5, 1, 2] };
const drive = m => Object.fromEntries(AIDS.map((k, i) => [k, MODES[m][i]])), modeOf = A => Object.keys(MODES).find(m => AIDS.every((k, i) => A[k] === MODES[m][i])) || 'custom', stepsOf = k => STEPS[k] || [0, 1];

// every page of the menu: its title and its rows [action, label]. The last row stands at the same place on all of them; the first one is the main action where there is one
const PAGES = {
  start: ['Sundown Slide', [['drive', 'Drive'], ['map', 'Map'], ['rec', 'Records'], ['set', 'Settings'], ['git', 'GitHub']]],
  pause: ['Paused', [['resume', 'Resume'], ['restart', 'Restart'], ['map', 'Map'], ['rec', 'Records'], ['set', 'Settings'], ['git', 'GitHub']]],
  aids: ['Handling', [['mode', 'Mode'], ...AIDS.map((k, i) => ['aid', ['Steering', 'Speed', 'Drift', 'ABS', 'Traction'][i], k]), ['back', 'Back']]],
  set: ['Settings', [['aids', 'Handling'], ['sound', 'Sound'], ['quality', 'Quality'], ['aa', 'Anti-aliasing'], ['lens', 'Lens'], ['view', 'View'], ['back', 'Back']]],
  map: ['Map', [['back', 'Back']]],
  rec: ['Records', [['back', 'Back']]],
  name: ['Finish', [['named', 'Save']]], // asked once behind the line, before the result; the name of the last time stands there already
  finish: ['Finish', [['restart', 'Drive again'], ['on', 'Keep driving']]] };
const LEAD = ['start', 'pause', 'name', 'finish'], VALUE = ['sound', 'quality', 'aa', 'lens', 'view', 'mode', 'aid'];
const keycap = (caps, name) => `<div>${caps}<small>${name}</small></div>`;
const AA = ['auto', 'off', '1x', '2x', '4x'], LENS = ['straight', 'wide', 'fisheye'], QUALITY = ['auto', 'low', 'medium', 'high'];
const HTML = `
<div class="veil" aria-hidden="true"></div>
<div class="hud" aria-hidden="true">
  <div class="total"></div>
  <div class="top"><span class="fps"></span>${[['q', 'Quality', QUALITY], ['s', 'Anti-aliasing', AA]].map(([a, name, T]) => `<div class="pick"><button data-a="pick" data-k="${a}" tabindex="-1">${name}<b></b><svg viewBox="0 0 10 6"><path d="M1 1l4 4 4-4"/></svg></button><ul>${T.map(q => `<li><button data-a="${a}" data-k="${q}" tabindex="-1">${cap(q)}</button></li>`).join('')}</ul></div>`).join('')}</div>
  <div class="drift"><b></b><div><span class="ang"></span><span class="combo"></span></div></div>
  <div class="speed"><b></b><small>km/h</small></div>
  <div class="way"><p><b></b><small></small><span></span></p><div><i></i><i></i><s></s><svg viewBox="0 0 16 16"><path d="M3 1.4v13.2"/><path d="M3 2h10.5v6.6H3z"/><path class="on" d="M3 2h3.5v3.3H3zM10 2h3.5v3.3H10zM6.5 5.3H10v3.3H6.5z"/></svg></div></div>
  <div class="nav">
    <div class="turn"><svg viewBox="0 0 32 32"><path/><path/></svg><span></span></div>
    <canvas class="map"></canvas>
  </div>
</div>
<div class="scrim" aria-hidden="true"></div><div class="deep" aria-hidden="true"></div>
<div class="menu open" role="dialog" aria-modal="true" aria-labelledby="ll-title">
  <div class="atlas"><canvas aria-hidden="true"></canvas><svg></svg></div>
  <header data-solid><h1 id="ll-title"></h1><p></p></header>
  <p class="err" role="alert"></p><i class="load" role="progressbar" aria-label="Loading" aria-valuemin="0" aria-valuemax="100"></i>
  <div class="result"><b></b><dl></dl><label class="who"><input aria-label="Your name" placeholder="Your name" maxlength="${NAME}" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="done"></label></div>
  <table class="laps" aria-label="Records"></table>
${Object.entries(PAGES).map(([p, [, rows]]) => `  <div class="rows ${p}">${rows.map(([a, t, k], i) => `<button data-a="${a}"${k ? ` data-k="${k}"` : ''}${p === 'map' ? ' data-solid' : ''}${i || !LEAD.includes(p) ? '' : ' class="lead"'}><em>${t}</em>${VALUE.includes(a) || a === 'aids' ? '<span></span>' : ''}</button>`).join('')}</div>`).join('\n')}
  <div class="keys" role="img" aria-label="Arrow keys or W, A, S, D drive, Space is the handbrake, C changes the view, M shows the map, Escape pauses">${keycap('<b><span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd></span><span><kbd>↑</kbd><kbd>←</kbd><kbd>↓</kbd><kbd>→</kbd></span></b>', 'Drive')}${keycap('<kbd class="space">Space</kbd>', 'Handbrake')}${keycap('<kbd>C</kbd>', 'View')}${keycap('<kbd>M</kbd>', 'Map')}${keycap('<kbd>Esc</kbd>', 'Pause')}</div>
  <dl class="facts"></dl>
</div>`;

export class UI {
  constructor(root, game) {
    this.root = root; this.game = game;
    const s = load(), n = v => Math.max(0, Math.round(+v) || 0);
    this.save = { best: n(s.best), last: n(s.last), bestDrift: n(s.bestDrift), muted: !!s.muted, quality: QUALITY.includes(s.quality) ? s.quality : 'auto', aa: AA.includes(s.aa) ? s.aa : { high: '4x', low: '1x', standard: '1x' }[s.aa] || 'auto', lens: s.base >= 4 && LENS.includes(s.lens) ? s.lens : LENS[0], view: s.base >= 3 && ORDER.includes(s.view) ? s.view : ORDER[0], base: 4 /* 3: close is the view everybody starts with; 4: straight is the lens */, drive: Object.fromEntries(AIDS.map((k, i) => [k, stepsOf(k).includes(s.drive?.[k]) ? s.drive[k] : MODES.natural[i]])) };
    game.quality = this.save.quality; game.aa = this.save.aa;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)');
    root.innerHTML = HTML; root.dataset.state = 'loading'; root.classList.add('dim');
    const $ = q => root.querySelector(q);
    this.el = { menu: $('.menu'), title: $('h1'), sub: $('header p'), load: $('.load'), err: $('.err'), sum: $('.result b'), parts: $('.result dl'), facts: $('.facts'), atlas: $('.atlas'), total: $('.total'), fps: $('.fps'), drift: $('.drift'), pts: $('.drift b'), ang: $('.ang'), combo: $('.combo'), speed: $('.speed'), speedN: $('.speed b'), way: $('.way'), left: $('.way b'), unit: $('.way small'), lap: $('.way span'), turn: $('.turn'), turnP: root.querySelectorAll('.turn path'), turnD: $('.turn span'), map: $('.map'), name: $('.who input'), laps: $('.laps') };
    this.rec = new Records(); this.save.best = Math.max(this.save.best, this.rec.best);
    this.ready_ = false; this.n = 0; this.yaw = null; this.deaf = 0; this.down = new Set(); this.stale = new Set();
    for (const b of root.querySelectorAll('button')) b.disabled = true; // the page is complete from the first moment, it only can not be used yet
    this.#events(); this.#page('start'); this.loading = new Loading(root);
  }

  /* ---- boot hooks ---- */
  ready() {
    const g = this.game; this.loading.end(); this.ready_ = true; this.root.dataset.state = 'start'; this.run = new Run(g.road?.length || LAP); this.run.reset(START_S); this.#way(); this.#sub();
    g.audio?.setMuted(this.save.muted); g.quality = this.save.quality; g.aa = this.save.aa; if (g.post) g.post.lens = this.save.lens; g.camera?.setView?.(this.save.view, true);
    this.#aids(); this.#labels(); for (const b of this.root.querySelectorAll('button')) b.disabled = false;
    if (g.road?.ahead) bends(g.road); // found once, before the drive
    if (g.ctx) g.ctx.onlost = () => this.fail(new Error('lost'));
    g.on('frame', dt => this.#frame(dt));
    import('./map.js').then(m => { this.Map = m.RoadMap; m.RoadMap.prepare(g); if (this.page === 'map') this.#page('map'); }, e => console.info('no map ' + e.message)); // small, and everything it needs is loaded by now; it does nothing before its page is opened
    this.#focus();
  }
  fail(err) {
    const m = String(err?.message || err); this.loading.stop();
    if (m === 'lost') try { const t = +sessionStorage.lost || 0; sessionStorage.lost = Date.now(); if (Date.now() - t > 6e4) { location.reload(); return; } } catch { } // starts again by itself, with a smaller picture; not twice within a minute
    if (this.page !== 'start') this.#page('start'); this.#open(true); this.root.dataset.state = 'error'; this.ready_ = false; for (const b of this.root.querySelectorAll('button')) b.disabled = true;
    this.el.err.textContent = m === 'nogpu' ? 'This game needs WebGPU, so open it in a recent Chrome, Edge or Safari.'
      : m === 'lost' ? 'The graphics device stopped, so reload the page to drive again.' : 'The game could not start, so reload the page to try again.';
  }

  /* ---- input ---- */
  #events() {
    const g = this.game;
    addEventListener('keydown', e => { const old = this.down.has(e.code); this.down.add(e.code); this.#key(e, old || e.repeat); }, true);
    addEventListener('keyup', e => { this.down.delete(e.code); this.stale.delete(e.code); if (e.target === this.el.name) e.stopImmediatePropagation(); /* a space in the name does not let go of the handbrake */ if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault(); }, true); addEventListener('blur', () => { this.down.clear(); this.stale.clear(); });
    addEventListener('pointerdown', e => { window.focus(); if (!e.target.closest?.('button,.who')) { if (this.open_) e.preventDefault(); else g.canvas?.focus({ preventScroll: true }); } });
    document.addEventListener('visibilitychange', () => { if (document.hidden) { this.#persist(); this.pause(); } });
    addEventListener('pagehide', () => { this.#persist(); this.#sign(); });
    this.root.querySelector('.top').addEventListener('pointerdown', e => e.preventDefault()); // the keyboard stays with the car
    addEventListener('pointerdown', e => { if (!e.target.closest?.('.pick')) this.#unpick(); }, true);
    this.root.addEventListener('click', e => { const b = e.target.closest('button'); if (b) this.#act(b.dataset.a, 1, b.dataset.k); });
    this.el.menu.addEventListener('mousemove', e => { const b = e.target.closest('button'); if (b && b !== document.activeElement && !b.disabled && this.page !== 'name') b.focus({ preventScroll: true }); }); // one highlight, whoever moves it
    const name = this.el.name, put = e => { if (e.isComposing) return; const v = typed(name.value), at = Math.max(0, v.length - name.value.length + name.selectionEnd); if (v !== name.value) { name.value = v; name.setSelectionRange(at, at); }
      clearTimeout(this.later); this.later = setTimeout(() => this.rec.rename(this.lap, name.value), 300); }; // stored while it is typed, so nothing is lost by just driving on
    name.addEventListener('input', put); name.addEventListener('compositionend', put);
  }
  get open_() { return this.root.classList.contains('dim'); }
  #open(v) { this.root.classList.toggle('dim', v); this.el.menu.classList.toggle('open', v); }
  /* In the name every key writes, except those that leave it. */
  #write(e) {
    e.stopImmediatePropagation(); const c = e.code; if (this.stale.has(c) || performance.now() < this.deaf) return e.preventDefault(); if (e.isComposing) return;
    if (c === 'Enter' || c === 'NumpadEnter' || c === 'Escape') { e.preventDefault(); if (!e.repeat) this.#act('named'); }
    else if (c === 'Tab' || c === 'ArrowUp' || c === 'ArrowDown') return true;
  }
  #sign() { if (!this.lap) return; clearTimeout(this.later); this.rec.rename(this.lap, this.el.name.value); this.rec.share(this.lap); }
  #key(e, repeat) {
    if (this.page === 'name' && this.open_ && e.isTrusted && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && e.code !== 'Space') this.el.name.focus({ preventScroll: true }); // a letter always goes into the name
    if (document.activeElement === this.el.name && e.isTrusted && !this.#write(e)) return;
    if (!e.isTrusted || e.metaKey || e.ctrlKey || e.altKey) return;
    const c = WASD[e.code] || e.code, state = this.root.dataset.state; if (c.startsWith('Arrow') || c === 'Space') e.preventDefault(); if (!this.ready_) return;
    if (!this.open_ && c === 'Escape' && this.#unpick()) return;
    if (!this.open_) { if (!repeat) { if (c === 'Escape' || c === 'KeyP') this.pause(); else if (c === 'KeyM') this.pause('map'); } return; }
    if (!this.el.menu.contains(document.activeElement)) this.#focus(); // the page around the game had the keyboard in between
    const btns = [...this.el.menu.querySelectorAll(this.page === 'map' ? '[data-z],.rows.map button' : `${this.page === 'name' ? '.who input,' : ''}.rows.${this.page} button`)], i = btns.indexOf(document.activeElement), a = btns[i]?.dataset.a, k = btns[i]?.dataset.k, home = this.#home();
    // on the start page the arrows are the pedals already: gas or a turn drives off at once, only down goes through the list
    if (this.page === 'start' && !repeat && (c === 'ArrowLeft' || c === 'ArrowRight' || c === 'ArrowUp' && i <= 0)) return this.#go();
    if (/^F\d/.test(c)) return; e.stopImmediatePropagation(); e.preventDefault(); // the menu owns the keyboard; the car never sees these
    if (this.stale.has(e.code) || performance.now() < this.deaf) return; // a pedal that was down when the page opened is not a choice
    const move = d => { const b = btns[(Math.max(i, 0) + d + btns.length) % btns.length]; b.focus({ preventScroll: true }); b.select?.(); };
    if (c === 'Tab') move(e.shiftKey ? -1 : 1);
    else if (c === 'ArrowUp') move(-1);
    else if (c === 'ArrowDown') move(1);
    else if ((c === 'ArrowLeft' || c === 'ArrowRight') && VALUE.includes(a)) this.#act(a, c === 'ArrowLeft' ? -1 : 1, k);
    else if (this.page === 'map' && c.startsWith('Arrow')) move(c === 'ArrowLeft' ? -1 : 1);
    else if (repeat) return;
    else if (c === 'Enter' || c === 'NumpadEnter' || c === 'Space') { if (a) this.#act(a, 1, k); else if (this.page === 'name' && c !== 'Space') this.#act('named'); }
    else if (c === 'Escape' && this.page === 'name') this.#act('named');
    else if (c === 'KeyC') this.#act('view', 1);
    else if (state === 'finish') return;
    else if (c === 'KeyM') { if (this.page !== 'map') this.#page('map'); else if (state === 'start') this.#page('start'); else this.resume(); }
    else if (c === 'Escape' && this.page !== home) this.#page(this.#up());
    else if ((c === 'Escape' || c === 'KeyP') && state === 'drive') this.resume();
  }

  /* ---- the pages ---- */
  #home() { return { start: 'start', finish: 'finish' }[this.root.dataset.state] || 'pause'; }
  #up() { return this.page === 'aids' ? 'set' : this.#home(); } // where Back and Esc lead
  #unpick() { const p = this.root.querySelector('.pick.open'); p?.classList.remove('open'); return !!p; } // the lists beside the frames per second
  #free() { const I = this.game.input; for (const k in I) I[k] = false; }
  #show(p) { this.#unpick(); this.#free(); for (const c of this.down) this.stale.add(c); this.#page(p); this.#open(true); this.#focus(); }
  #close() { const g = this.game; this.#open(false); document.activeElement?.blur?.(); g.canvas?.focus({ preventScroll: true }); g.paused = false; this.chart?.close(); }
  #page(p) {
    const was = this.page; this.page = this.root.dataset.page = p; this.el.title.textContent = PAGES[p][0]; this.#sub(); this.#labels();
    if (p === 'map') { if (this.Map) { const R = this.run, a = R.lap > 1 ? 0 : START_S; (this.chart ||= new this.Map(this.el.atlas, this.game)).open(a, R.at - R.goal + R.L - a); } } else this.chart?.close();
    if (p === 'rec') { const show = () => { this.asks = false; if (this.page === 'rec') this.#laps(); }; this.asks = true; this.#laps(); this.rec.read().then(show); setTimeout(show, 1500); } // nobody is told that there are no laps while others may still be on their way
    if (this.open_ && was && was !== p) this.#focus(was);
  }
  #focus(from) { if (!this.ready_) return; if (this.page === 'name') { this.el.name.focus({ preventScroll: true }); return this.el.name.select(); } const m = this.el.menu, R = `.rows.${this.page} `; (from && m.querySelector(`${R}[data-a="${from}"]`) || m.querySelector(R + 'button')).focus({ preventScroll: true }); }
  /* the line under the title: a few numbers, each with a small name before it */
  #sub() {
    const S = this.save, R = this.run, lap = ['Lap', km(this.game.road?.length || LAP)], drives = this.root.dataset.state === 'drive', left = R && ['Finish', this.#left().join(' ')];
    const T = { start: [lap, S.best && ['Best', num(S.best)], S.last && ['Last', num(S.last)]], pause: drives && [left, ['Time', clock(R.time)], ['Score', num(R.total)]], map: [lap, drives && left], rec: !this.asks && !this.rec.top.length && [['No laps yet', '']], finish: [this.at && ['', nth(this.at)], this.fresh && ['', 'New best'], R?.done && R.before && [`Lap ${R.lap}`, num(R.done.total)], !this.fresh && ['Best', num(S.best)]] }[this.page === 'name' ? 'finish' : this.page] || [];
    this.el.sub.innerHTML = T.filter(Boolean).map(([a, b]) => `<span${a ? '' : ' class="new"'}>${a ? `<small>${a}</small>` : ''}${b}</span>`).join('');
  }
  /* The table: the twenty best. The own lap is marked. */
  #laps() {
    const t = this.el.laps, px = Math.round(parseFloat(getComputedStyle(t).fontSize) * .3) * 4;
    t.replaceChildren(...this.rec.top.map((r, i) => { const row = document.createElement('tr'), f = document.createElement('td'); f.append(flag(r.c, px)); row.classList.toggle('me', this.rec.url ? this.rec.mine(r.id) : r.id === this.rec.last);
      const [n, ...v] = [i + 1, r.name || 'Driver', num(r.score), clock(r.time)].map(x => { const d = document.createElement('td'); d.textContent = x; return d; }); row.append(n, f, ...v); return row; })); this.#sub();
  }
  #left() { const m = this.run.left; return m < 1000 ? [String(Math.ceil(m / 10) * 10), 'm'] : [(m / 1000).toFixed(1), 'km']; }

  /* ---- start, pause, finish ---- */
  #drives() { this.#sign(); this.rec.begin(); this.lap = ''; this.root.dataset.state = 'drive'; this.roll = null; this.sliding = false; this.el.drift.classList.remove('on', 'bank', 'lost'); this.#free(); this.#total(); this.#way(); this.#close(); }
  #go() { if (this.root.dataset.state !== 'start') return; this.game.started = true; this.#drives(); }
  pause(page = 'pause') { if (this.ready_ && this.root.dataset.state === 'drive' && !this.open_) { this.game.paused = true; this.#show(page); } }
  resume() { this.#close(); }
  restart() { this.game.car.reset(START_S); this.run.reset(START_S); this.yaw = null; this.#drives(); }
  /* The line is crossed: the car rolls out by itself, the result comes up. The big number runs up to the score. */
  #finish(S) {
    const R = this.run, D = R.done, s = this.save, e = this.el; this.root.dataset.state = 'finish'; this.fresh = D.total > s.best; s.best = Math.max(s.best, D.total); s.last = D.total; s.bestDrift = Math.max(s.bestDrift, R.best); this.#persist(); this.roll = { v: Math.max(S.speed, 7), t: 0 }; this.deaf = performance.now() + 900;
    const rec = this.rec, put = () => { this.at = rec.place(this.lap); }; this.lap = rec.add({ score: D.total, drift: D.drift, time: R.time, drifts: R.drifts, c: country(), build: document.querySelector('meta[name=build]')?.content }); put(); e.name.value = rec.name;
    rec.read().then(ok => { if (ok && this.lap) { put(); this.#sub(); } }); // the place is that in the table of everybody, as soon as it is known
    const rows = T => T.map(q => `<div>${q.map((v, i) => i ? `<dd>${v}</dd>` : `<dt>${v}</dt>`).join('')}</div>`).join('');
    e.parts.innerHTML = rows([...(R.before ? [[R.lap > 2 ? `Laps 1-${R.lap - 1}` : 'Lap 1', '', num(R.before)]] : []), ['Drifts', R.drifts, num(D.drift)], ['Time', clock(R.time), num(D.time)]]);
    e.facts.innerHTML = rows([['Best drift', num(R.best)], ['Average', kmh(R.driven / Math.max(1, R.time))], ['Top speed', kmh(R.top)], ['Driven', km(R.driven)]]);
    this.#show(this.at ? 'name' : 'finish'); e.menu.classList.add('count'); const t0 = performance.now(), T = this.reduced.matches ? 1 : 1400, step = () => { const u = Math.min(1, (performance.now() - t0) / T); e.sum.textContent = num(R.total * (1 - (1 - u) ** 4)); if (u < 1 && this.root.dataset.state === 'finish') requestAnimationFrame(step); else e.menu.classList.remove('count'); }; step();
  }
  #aids() { const c = this.game.car; this.game.modeName = modeOf(this.save.drive); if (c?.aids) Object.assign(c.aids, this.save.drive); }
  #act(a, dir, k) {
    if (a === 'git') return void window.open(SOURCE, '_blank', 'noopener');
    const g = this.game, S = this.save, turn = (T, v) => T[(T.indexOf(v) + dir + T.length) % T.length];
    const open = this.root.querySelector('.pick.open'); open?.classList.remove('open'); if (a === 'pick') { const p = this.root.querySelector(`[data-a=pick][data-k=${k}]`).parentElement; if (p !== open) p.classList.add('open'); return; }
    if (a === 'q' || a === 's') { if (a === 'q') S.quality = g.quality = k; else S.aa = g.aa = k; this.#labels(); return this.#persist(); } // beside the frames per second, while driving
    if (a === 'drive') return this.#go();
    if (a === 'resume') return this.resume();
    if (a === 'restart') return this.restart();
    if (a === 'named') { this.#sign(); return this.#page('finish'); }
    if (a === 'on') { this.run.next(); return this.#drives(); }
    if (a === 'back') return this.#page(this.#up());
    if (a === 'map' || a === 'rec' || a === 'aids' || a === 'set') return this.#page(a);
    if (a === 'mode') { const M = Object.keys(MODES), i = M.indexOf(modeOf(S.drive)); S.drive = drive(i < 0 ? 'natural' : M[(i + dir + M.length) % M.length]); this.#aids(); }
    else if (a === 'aid') { S.drive[k] = turn(stepsOf(k), S.drive[k]); this.#aids(); }
    else if (a === 'sound') { S.muted = !S.muted; g.audio?.resume?.(); g.audio?.setMuted(S.muted); }
    else if (a === 'quality') S.quality = g.quality = turn(QUALITY, S.quality);
    else if (a === 'aa') S.aa = g.aa = turn(AA, S.aa);
    else if (a === 'lens') { S.lens = turn(LENS, S.lens); if (g.post) g.post.lens = S.lens; }
    else if (a === 'view') { g.camera?.next?.(); S.view = g.camera?.view || S.view; }
    this.#labels(); this.#persist();
  }
  #labels() {
    for (const p of this.root.querySelectorAll('.pick')) { const h = p.firstElementChild, v = h.dataset.k === 'q' ? this.save.quality : this.save.aa; h.querySelector('b').textContent = cap(v); for (const b of p.querySelectorAll('li button')) b.classList.toggle('on', b.dataset.k === v); }
    const S = this.save, A = S.drive, v = (q, t) => { for (const e of this.root.querySelectorAll(`[data-a="${q}"] span`)) e.textContent = cap(t); };
    v('sound', S.muted ? 'off' : 'on'); v('quality', S.quality); v('aa', S.aa); v('lens', S.lens); v('aids', modeOf(A)); v('mode', modeOf(A)); v('view', String(this.game.camera?.view || S.view));
    for (const b of this.root.querySelectorAll('[data-a=aid]')) { const k = b.dataset.k, x = A[k]; b.lastElementChild.textContent = x === 0 ? 'Off' : !STEPS[k] ? 'On' : x < 1 ? 'Light' : x > 1 ? 'None' : 'Full'; }
  }
  #persist() { try { localStorage.setItem(STORE, JSON.stringify(this.save)); } catch { /* private mode or blocked storage */ } }

  /* ---- per frame ---- */
  #frame(dt) {
    const g = this.game, S = g.state, R = this.run, state = this.root.dataset.state; if (!S) return;
    this.n++;
    if (state === 'finish') { R.step(S); const q = this.roll; if (q) { q.t += dt; const v = q.v * Math.exp(-q.t / 7); if (v > 1.5) g.autopilot?.(v); else { this.#free(); g.input.hand = true; this.roll = null; } } return; } // rolls out and stands
    if (state !== 'drive') return;
    if (!this.open_) this.#map(dt, S);
    if (g.paused) return;
    if (g.camera.view !== this.save.view) { this.save.view = g.camera.view; this.#persist(); }
    if (this.n % 15 === 1) { const f = Math.round(g.fps || 0); if (f !== this.fpsWas) this.el.fps.textContent = `${this.fpsWas = f} fps`; }
    const bonnet = g.camera.view === 'bonnet'; if (bonnet !== this.bonnet) this.el.speed.classList.toggle('on', this.bonnet = bonnet);
    if (bonnet) this.el.speedN.textContent = Math.round((g.cockpit?.trip?.v ?? Math.abs(S.speed)) * 3.6);
    const end = R.step(S); this.#drift(S.drift); if (end) return this.#finish(S);
    const back = S.recovering > 0 && S.recovering < .7; if (back !== this.back) this.root.classList.toggle('back', this.back = back); // a blink while the car is put back on the road
    if (this.n % 6 === 0) { this.#way(); this.#turn(S); }
  }
  #drift(D) {
    const el = this.el, c = el.drift.classList, R = this.run;
    if (D?.active && !R.skip && R.chain >= 1) {
      if (!this.sliding) { this.sliding = true; c.remove('bank', 'lost'); c.add('on'); }
      el.pts.textContent = num(R.chain);
      el.ang.textContent = `${Math.round(Math.abs(D.angle || 0) * 180 / Math.PI)}°`;
      el.combo.textContent = D.combo > 1 ? `×${D.combo}` : '';
      el.drift.style.setProperty('--grow', this.reduced.matches ? 1 : 1 + .3 * (1 - Math.exp(-R.chain / 1500)));
    } else if (this.sliding) { this.sliding = false; c.remove('on'); if (R.banked) { c.add('bank'); this.#total(); } else if (R.lost) c.add('lost'); } // it travels into the total, or falls
  }
  #total() { const t = this.run.total; this.el.total.textContent = num(t); this.el.total.classList.toggle('on', t > 0); }
  /* What is left to the finish: the loop as one straight line in the colours of the map. */
  #way() {
    const R = this.run, e = this.el, [n, u] = this.#left(), t = n + u + R.lap;
    if (!this.painted) { this.painted = true; const P = v => `${(v / R.L * 100).toFixed(2)}%`; e.way.style.setProperty('--zones', `linear-gradient(90deg,${stretches().map(z => { const c = KINDS[z.kind][1], a = z.a ? `calc(${P(z.a)} + 1px)` : '0%', b = `calc(${P(z.b)} - 1px)`; return `transparent ${a},${c} ${a},${c} ${b},transparent ${b}`; }).join(',')})`); }
    e.way.style.setProperty('--at', R.share.toFixed(4)); if (t === this.leftWas) return; this.leftWas = t; e.left.textContent = n; e.unit.textContent = u; e.way.classList.toggle('near', u === 'm'); e.lap.textContent = R.lap > 1 ? `Lap ${R.lap}` : '';
  }
  #turn(S) {
    const n = this.game.road?.ahead && nextBend(this.game.road, S.s, this.nb ||= {}), el = this.el, on = !!n && n.d < 400; el.turn.classList.toggle('on', on); if (!on) return;
    el.turnD.textContent = n.d < 5 ? '' : `${metres(n.d)} m`; el.turn.style.color = heat(hurry(n.b.k, n.d, Math.abs(S.speed), this.game.wx?.rain || 0)); if (n.b === this.turnB) return; this.turnB = n.b;
    const q = bendArrow(n.b), [a, h] = el.turnP; a.setAttribute('d', q.d); a.style.strokeWidth = q.w; h.setAttribute('d', q.h);
  }
  #map(dt, S) {
    const road = this.game.road, cv = this.el.map; if (!road) return;
    this.mapDt = (this.mapDt || 0) + dt; if (this.n & 1) return; dt = this.mapDt; this.mapDt = 0; // 30 times a second is enough for a small map
    if (!this.mapW || this.n % 60 === 0) { this.mapW = Math.min(cv.clientWidth, 240); this.mapH = Math.min(cv.clientHeight, 300); } // reading the size every frame can force a layout
    const w = this.mapW, h = this.mapH, dpr = clamp(devicePixelRatio || 1, 2, 3); if (!w) return; // never below two samples a pixel: thin curves stay smooth on a plain display
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const c = this.c2d ||= cv.getContext('2d'), u = h / 180, v = Math.abs(S.speed || 0), rain = this.game.wx?.rain || 0;
    // heading up, eased so a big slide swings the map without jitter; tilted forward and wider at speed, like the one on the centre screen
    if (this.yaw === null) this.yaw = S.yaw; else this.yaw += Math.atan2(Math.sin(S.yaw - this.yaw), Math.cos(S.yaw - this.yaw)) * (1 - Math.exp(-dt * 7));
    const zt = 1.05 - .37 * clamp((v - 8) / 30, 0, 1); this.zoom = this.zoom ? this.zoom + (zt - this.zoom) * (1 - Math.exp(-dt * .8)) : zt;
    const BACK = 40, STEP = 4, N = 101, at = BACK / STEP, a = road.ahead(S.s - BACK, STEP * (N - 1), N, this.rd ||= new Float32Array(N * 3)), o = road.sample(S.s - BACK, this.q ||= {}), ox = wd(o.x - S.x), oz = wd(o.z - S.z), sn = Math.sin(this.yaw), cs = Math.cos(this.yaw), k = u * this.zoom, cx = w / 2, cy = h * .82;
    const X = this.X ||= new Float32Array(N), Y = this.Y ||= new Float32Array(N), W = this.W ||= new Float32Array(N), T = this.T ||= new Float32Array(N);
    for (let i = 0; i < N; i++) { const x = ox + a[i * 3], z = oz + a[i * 3 + 1], t = 1 / (1 + Math.max(-150, -(x * sn + z * cs)) * .0018); X[i] = cx + (x * cs - z * sn) * k * t; Y[i] = cy + (x * sn + z * cs) * k * t; W[i] = u * (1.2 + 3.4 * t); T[i] = i < at ? 0 : hurry(a[i * 3 + 2], (i - at) * STEP, v, rain); }
    for (let r = 0; r < 2; r++) for (let i = at + 1, p = T[at]; i < N - 1; i++) { const q = T[i]; T[i] = (p + 2 * q + T[i + 1]) / 4; p = q; } // no hard edges between white and orange
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
    strip(c, X, Y, N, 0, N - 1, i => W[i] + 3.6 * u); c.fillStyle = 'rgba(8,10,13,.6)'; c.fill();
    strip(c, X, Y, N, 0, at, i => W[i] * .7); c.fillStyle = 'rgba(150,157,164,.75)'; c.fill(); // driven
    strip(c, X, Y, N, at, N - 1, i => W[i]); c.fillStyle = heat(0); c.fill();
    for (let i = at; i < N - 1; i += 2) { const j = Math.min(i + 2, N - 1), e = Math.min(j + 1, N - 1); if (T[i] < .01 && T[j] < .01) continue; // the colour runs along the road; every piece overlaps the next one, so there is no seam
      const g = c.createLinearGradient(X[i], Y[i], X[j], Y[j]); g.addColorStop(0, heat(T[i])); g.addColorStop(1, heat(T[j])); strip(c, X, Y, N, i, e, q => W[q] + .3 * u); c.fillStyle = g; c.fill(); }
    // both ends dissolve instead of being clipped
    c.globalCompositeOperation = 'destination-in';
    const gr = this.mapFade ||= (() => { const g = c.createRadialGradient(0, 0, .62, 0, 0, 1); g.addColorStop(0, '#000'); g.addColorStop(1, 'transparent'); return g; })();
    c.save(); c.translate(w / 2, h * .5); c.scale(w * .56, h * .5); c.fillStyle = gr; c.fillRect(-1, -1, 2, 2); c.restore();
    c.globalCompositeOperation = 'source-over';
    // the car, turned by how far the body is off the map's heading
    c.save(); c.translate(cx, cy); c.rotate(this.yaw - S.yaw); c.scale(u, u); c.beginPath(); c.moveTo(0, -8.4); c.lineTo(5.8, 6.2); c.lineTo(0, 3.1); c.lineTo(-5.8, 6.2); c.closePath();
    c.lineJoin = 'round'; c.lineWidth = 3; c.strokeStyle = 'rgba(8,10,13,.8)'; c.stroke(); c.fillStyle = '#fff'; c.fill(); c.restore();
  }
}
