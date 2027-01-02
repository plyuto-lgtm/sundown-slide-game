// SUNDOWN SLIDE sound front end: turns car state into parameters and events for the 'll-sound' worklet.
//   const audio = new Audio(); await audio.init(); audio.resume();  (resume from a key press; the first one starts the engine)
//   audio.update(car.state, dt, extra) every frame, also while paused.
// extra (all optional): { impacts:[], wiper:0..1 sweep position, rain:0..1, storm:0..1 cloudburst, fog:0..1 thickness,
//   thunder:[{ delay s, dist m, power 0..1, pan -1..1 }] each strike once, view:'driver'|'close'|'bonnet', paused:bool }
// Slow motion is noticed by itself (state.t runs slower than dt). A hidden tab goes silent.
import { P } from './audio-worklet.js';
import { SOUND } from './config.js';

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;

export class Telemetry {
  constructor() {
    this.p = new Float32Array(P.N); this.seen = new WeakMap(); this.prevW = [0, 0, 0, 0]; this.prevS = [null, null, null, null]; this.cool = [0, 0, 0, 0]; this.cs = [0, 0, 0, 0];
    this.nB = this.nS = null; this.hitKind = 'rail'; this.t = null; this.slow = 1; this.msg = { p: this.p, e: null };
  }
  pack(state, dt, extra = {}) {
    const p = this.p, W = state.wheels || [], spd = Math.abs(state.speed || 0); let ev = null;
    const push = e => (ev || (ev = [])).push(e);
    if (state.t != null && dt > 0) { const d = this.t === null ? dt : state.t - this.t; this.t = state.t; if (d >= 0) this.slow += (Math.min(1, d / dt) - this.slow) * Math.min(1, dt * 12); }
    p[P.rpm] = state.rpm || 750; p[P.throttle] = state.throttle || 0; p[P.load] = state.load ?? state.throttle ?? 0; p[P.boost] = state.boost || 0;
    p[P.over] = state.overrun || 0; p[P.limiter] = +!!state.limiter; p[P.shifting] = +!!state.shifting; p[P.gear] = state.gear ?? 1; p[P.speed] = spd;
    p[P.slip] = spd > 3 ? clamp(state.slip || 0, -1.2, 1.2) : 0; p[P.wiper] = typeof extra.wiper === 'number' ? extra.wiper : -1; p[P.rain] = extra.rain ?? 0.7; p[P.storm] = extra.storm || 0; p[P.fog] = extra.fog || 0;
    p[P.open] = extra.view === 'bonnet' ? 1 : 0; p[P.slow] = this.slow > 0.8 ? 1 : this.slow; p[P.paused] = extra.paused ? 1 : 0; p[P.lat] = state.alat || 0; p[P.abs] = +!!state.abs; p[P.damage] = state.damage || 0;
    for (let i = 0; i < 4; i++) {
      const w = W[i], o = P.W0 + i * P.WN; if (!w) continue;
      const water = w.water || 0, side = i & 1 ? 'right' : 'left', air = (w.load ?? 4000) < 50;
      p[o] = air ? 0 : Math.min(40, Math.abs(w.slipSpeed || 0)); p[o + 1] = w.load ?? 4000; p[o + 2] = water; p[o + 3] = w.hydro || 0;
      p[o + 4] = w.kind === 'gravel' || w.kind === 'rock' ? 1 : 0; p[o + 5] = w.kind === 'grass' ? 1 : 0; p[o + 6] = w.kind === 'paint' ? 1 : 0; p[o + 7] = Math.min(1, Math.abs(Math.sin(w.slipAngle || 0)) * spd / (p[o] + 0.5));
      this.cool[i] -= dt; this.cs[i] -= dt;
      if (extra.paused) continue;
      // a wheel enters a puddle
      if (water > 1.8 && this.prevW[i] <= 1.8 && spd > 4 && this.cool[i] <= 0) { this.cool[i] = 0.35; push({ type: 'splash', side, power: clamp((water - 1) / 4.5 * spd / 24, 0.04, 1) * (i > 1 ? 0.5 : 1) }); }
      this.prevW[i] = water;
      // suspension speed -> knock through the shell
      const susp = w.susp ?? 0;
      if (this.prevS[i] !== null && dt > 0) { const vs = Math.abs(susp - this.prevS[i]) / dt; if (vs > 0.26 && this.cs[i] <= 0 && spd > 2) { this.cs[i] = 0.24; push({ type: 'thud', side, power: clamp((vs - 0.2) / 1.5, 0.03, 1) }); } }
      this.prevS[i] = susp;
    }
    const b = state.blowoff, s = state.shift;
    if (b) { if (this.nB !== null && b.n > this.nB) push({ type: 'bov', power: b.power }); this.nB = b.n; }
    if (s) { if (this.nS !== null && s.n > this.nS) push({ type: 'shift', up: s.up, power: s.power }); this.nS = s.n; }
    for (const list of [extra.impacts, state.impacts]) if (list) for (const m of list) { // once per impact, also if physics recycles its objects
      const stamp = m.t ?? 0; if (this.seen.get(m) === stamp) continue; this.seen.set(m, stamp);
      if (m.kind !== 'scrape') this.hitKind = m.kind === 'rail' ? 'rail' : 'wall'; push({ type: 'crash', kind: m.kind, power: m.power, side: m.side, speed: m.speed, on: m.kind === 'scrape' ? m.on || this.hitKind : undefined }); // a scrape follows a first touch, so it knows what it runs along
    }
    if (extra.thunder) for (const m of extra.thunder) if (!this.seen.has(m)) { this.seen.set(m, 0); push({ type: 'thunder', delay: m.delay, dist: m.dist, power: m.power, pan: m.pan }); }
    this.msg.e = ev; return this.msg;
  }
}

export class Audio {
  constructor() { this.ctx = null; this.node = null; this.out = null; this.muted = false; this.hidden = false; this.started = false; this.ready = false; this.tm = new Telemetry(); }
  async init() {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return;
    try {
      this.ctx = new AC({ latencyHint: 'interactive' });
      await this.ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
      this.node = new AudioWorkletNode(this.ctx, 'll-sound', { numberOfInputs: 0, outputChannelCount: [2] });
      this.out = this.ctx.createGain(); this.out.gain.value = this.muted ? 0 : 1;
      this.node.connect(this.out).connect(this.ctx.destination);
      globalThis.document?.addEventListener('visibilitychange', () => this.hide(document.hidden));
      this.bank().catch(e => console.info('recordings missing, synthetic only: ' + e.message)); // the engine runs without them
      this.engine();
    } catch (e) { console.warn('audio unavailable', e); this.node = null; }
  }
  async bank() {
    const at = f => new URL('../assets/audio/' + f, import.meta.url), get = async f => { const r = await fetch(at(f)); if (!r.ok) throw new Error(f + ' ' + r.status); return r; };
    const [ix, mp3] = await Promise.all([get('bank.json').then(r => r.json()), get('bank.mp3').then(r => r.arrayBuffer())]);
    const buf = await this.decode(mp3), data = new Float32Array(buf.getChannelData(0));
    this.node.port.postMessage({ bank: data, sr: buf.sampleRate, clips: ix.clips }, [data.buffer]);
  }
  // the licensed engine recording, only where the server has it; without it the synthetic engine stays
  async engine() {
    if (!SOUND) return;
    try {
      const get = async f => { const r = await fetch(`${SOUND}/${f}`, { priority: 'low' } /* after everything the picture waits for */); if (!r.ok) throw new Error(f + ' ' + r.status); return r; };
      const [ix, mp3] = await Promise.all([get('m4.json').then(r => r.json()), get('m4.mp3').then(r => r.arrayBuffer())]);
      const buf = await this.decode(mp3), rec = new Float32Array(buf.getChannelData(0));
      this.node.port.postMessage({ rec, sr: buf.sampleRate, runs: ix.runs }, [rec.buffer]);
    } catch {}
  }
  decode(bytes) { return new Promise((ok, no) => { const q = this.ctx.decodeAudioData(bytes, ok, no); q?.then?.(ok, no); }); }
  // call from a user gesture; safe to call repeatedly and before init() has finished
  resume() {
    if (!this.ctx) return;
    if (this.ctx.state !== 'running' && !this.hidden) this.ctx.resume().catch(() => {});
    this.ready = true;
  }
  setMuted(b) { this.muted = !!b; this.fade(); }
  hide(b) { this.hidden = b; this.fade(); if (b) setTimeout(() => { if (this.hidden) this.ctx?.suspend().catch(() => {}); }, 400); else if (this.ready) this.ctx?.resume().catch(() => {}); }
  fade() { if (this.out) this.out.gain.setTargetAtTime(this.muted || this.hidden ? 0 : 1, this.ctx.currentTime, 0.06); }
  update(state, dt, extra = {}) {
    if (!this.node || !state) return;
    const m = this.tm.pack(state, dt, extra);
    if (this.ctx.state !== 'running') return;
    if (!this.started) { this.started = true; (m.e || (m.e = [])).push({ type: 'start', short: state.throttle > 0.2 || state.speed > 2 }); }
    this.node.port.postMessage(m);
  }
}
