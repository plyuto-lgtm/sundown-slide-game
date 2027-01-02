// The eye: a 25 mm full-frame-like lens on the driver's head. Eye in car-local metres, angles relative to the car body.
import { wrapDelta, clamp } from './math.js';
import { fovOf } from './look.js';
const D = Math.PI / 180;
const VIEWS = {
  driver: { eye: [-0.37, 1.15, 0.13], pitch: -0.07, fov: 72, head: 1 },
  close: { eye: [-0.37, 1.14, 0.06], pitch: -0.07, fov: 69, head: 0.8 },
  bonnet: { eye: [0, 1.14, -1.16], pitch: -0.07, fov: 74, head: 0.35 },
};
export const ORDER = ['close', 'driver', 'bonnet'], FIRST = VIEWS[ORDER[0]]; // the first one is where everybody starts
const TURN = Math.PI / 6; // the head turns 30 degrees at most to either side, up and down
const smooth = (a, b, x) => { x = clamp((x - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); };
const angle = a => Math.atan2(Math.sin(a), Math.cos(a));
// band-limited 1D noise, -1..1
const h1 = n => { const s = Math.sin(n * 127.1) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
const noise = x => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return h1(i) * (1 - u) + h1(i + 1) * u; };
// critically or under-damped spring, stable for any dt
class Spring { constructor(hz, z = 1) { this.w = hz * 2 * Math.PI; this.z = z; this.x = 0; this.v = 0; }
  step(to, dt) { const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n, w = this.w; for (let i = 0; i < n; i++) { this.v += (w * w * (to - this.x) - 2 * this.z * w * this.v) * h; this.x += this.v * h; } return this.x; }
  set(x) { this.x = x; this.v = 0; return x; } }

export class Camera {
  constructor(game) { this.view = ORDER[0]; this.eye = [...FIRST.eye]; this.yaw = 0; this.pitch = FIRST.pitch; this.roll = 0; this.hfov = FIRST.fov * D;
    this.hx = new Spring(1.9, .75); this.hy = new Spring(3.2, .6); this.hz = new Spring(1.7, .8); this.hr = new Spring(1.8, .8); this.look = new Spring(.62, 1); this.zoom = new Spring(.35, 1);
    this.base = FIRST.eye.map(v => { const s = new Spring(1.6, 1); s.set(v); return s; }); this.bp = new Spring(1.6, 1); this.bp.set(this.pitch); this.bf = new Spring(1.6, 1); this.bf.set(FIRST.fov);
    this.t = 0; this.trauma = 0; this.kick = [0, 0]; this.still = matchMedia?.('(prefers-reduced-motion: reduce)').matches ? .35 : 1; this.p = {};
    game?.on?.('code', c => { if (c === 'KeyC' && !game.paused) this.next(); }); this.#look(game?.canvas); }
  // drag to look around the cabin; the view returns to the road once the car moves
  #look(cv) { const o = this.free = { x: 0, y: 0, tx: 0, ty: 0, hold: false }; if (!cv?.addEventListener) return; cv.style.touchAction = 'none'; cv.style.cursor = 'grab'; let px = 0, py = 0;
    cv.addEventListener('pointerdown', e => { if (e.button) return; o.hold = true; px = e.clientX; py = e.clientY; cv.setPointerCapture(e.pointerId); cv.style.cursor = 'grabbing'; });
    cv.addEventListener('pointermove', e => { if (!o.hold) return; const k = this.hfov / Math.max(cv.clientWidth, 1) * 1.15; o.tx = clamp(o.tx + (e.clientX - px) * k, -TURN, TURN); o.ty = clamp(o.ty + (e.clientY - py) * k, -TURN, TURN); px = e.clientX; py = e.clientY; });
    const end = () => { o.hold = false; cv.style.cursor = 'grab'; }; cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end); cv.addEventListener('dblclick', () => { o.tx = o.ty = 0; }); }
  next() { this.setView(ORDER[(ORDER.indexOf(this.view) + 1) % ORDER.length]); }
  setView(v, now) { if (!VIEWS[v]) return; const jump = now || v === 'bonnet' || this.view === 'bonnet'; this.view = v; if (jump) { VIEWS[v].eye.forEach((e, i) => this.base[i].set(e)); this.bp.set(VIEWS[v].pitch); this.bf.set(VIEWS[v].fov); } }
  update(dt, game) { const S = game.state, V = VIEWS[this.view], h = V.head * this.still; if (!S || this.lock) return; this.t += dt; const t = this.t; const first = this.vy0 === undefined;
    // body attitude: the eyes stay level while the body moves quickly under them
    const k = 1 - Math.exp(-dt / .7); if (first) { this.lp = S.pitch || 0; this.lr = S.roll || 0; this.vy0 = S.vy || 0; this.ay = 0; }
    this.lp += angle((S.pitch || 0) - this.lp) * k; this.lr += angle((S.roll || 0) - this.lr) * k; const dp = clamp(angle((S.pitch || 0) - this.lp), -.12, .12), dr = clamp(angle((S.roll || 0) - this.lr), -.15, .15);
    this.ay += (clamp(((S.vy || 0) - this.vy0) / Math.max(dt, 1e-3), -25, 25) - this.ay) * (1 - Math.exp(-dt / .03)); this.vy0 = S.vy || 0;
    // head on the neck
    const ax = clamp(S.alat || 0, -14, 14), az = clamp(S.along || 0, -14, 14);
    const x = this.hx.step(-ax * .0030, dt), z = this.hz.step(az * .0027, dt), y = this.hy.step(-this.ay * .0011, dt), r = this.hr.step(ax * .0030, dt);
    // look where the car is going: at the road ~1 s ahead, more so while sliding
    let look = 0; const sp = Math.max(0, S.speed || 0); if (sp > 2 && !S.crashed && game.road) { const q = game.road.sample((S.s || 0) + 9 + sp * .95, this.p); const a = angle(Math.atan2(-wrapDelta(q.x - S.x), -wrapDelta(q.z - S.z)) - S.yaw);
      const slide = smooth(.06, .4, Math.abs(S.slip || 0)); look = clamp(a * (.36 + .22 * slide), -.42, .42) * smooth(2, 9, sp) * (1 - smooth(1.1, 1.9, Math.abs(a))); }
    const ly = first ? this.look.set(look) : this.look.step(look, dt);
    // vibration: road texture, engine, impacts
    let rough = 0; for (const w of S.wheels || []) rough += w.kind === 'gravel' || w.kind === 'rock' ? 5 : w.kind === 'grass' ? 4 : 1; rough = (rough / 4 || 1) * Math.min(1.15, .22 * smooth(2, 10, sp) + sp / 34); // felt from walking pace on: the head never quite rests while the road runs below
    const idle = clamp(1 - ((S.rpm || 800) - 700) / 2200, .15, 1) * .00010, hard = (S.limiter ? .0004 : 0);
    for (const i of game.car?.takeImpacts?.('camera') || []) { const p = clamp(i.power || 0, 0, 1); if (i.kind === 'scrape') this.trauma = Math.max(this.trauma, .12 + .2 * p); else { this.trauma = Math.min(1, this.trauma + .25 + .75 * p); const s = i.side === 'left' ? -1 : i.side === 'right' ? 1 : 0, f = i.side === 'front' ? -1 : i.side === 'rear' ? 1 : 0; this.hx.v += s * p * .9; this.hz.v += f * p * 1.1; this.hy.v -= p * .25; } }
    this.trauma = Math.max(0, this.trauma - dt * 1.5); const q = this.trauma ** 2 * this.still;
    const n = (f, o) => noise(t * f + o); const m = (.00055 * rough) * this.still;
    const e = V.eye.map((v, i) => this.base[i].step(v, dt));
    this.eye[0] = e[0] + h * clamp(x, -.05, .05) + m * n(13, 3) + q * .016 * n(12, 31);
    this.eye[1] = e[1] + h * clamp(y, -.022, .022) + m * 1.6 * n(15, 7) + q * .016 * n(14, 37);
    this.eye[2] = e[2] + h * clamp(z, -.045, .05) + q * .010 * n(11, 41);
    this.yaw = ly * (this.view === 'bonnet' ? .6 : 1) - clamp((S.yawRate || 0) * .012, -.02, .02) + m * .5 * n(9, 11) + q * .018 * n(10, 43);
    this.pitch = this.bp.step(V.pitch, dt) - dp * .5 * this.still - clamp(z * (z < 0 ? -.2 * this.still : .33), -.012, .012) /* on the brake the head nods, it does not look up */ + m * .9 * n(12, 17) + (idle + hard) * n(23, 19) + q * .022 * n(13, 47);
    const o = this.free; if (!o.hold && sp > 3) { const f = Math.exp(-dt / .45); o.tx *= f; o.ty *= f; } const g = 1 - Math.exp(-dt / .07); o.x += (o.tx - o.x) * g; o.y += (o.ty - o.y) * g; this.yaw = clamp(this.yaw + o.x, -TURN, TURN); this.pitch = clamp(this.pitch + o.y, -TURN, TURN);
    this.roll = -dr * .5 * this.still - this.lr * .18 + h * clamp(r, -.03, .03) + m * .5 * n(8, 23) + idle * n(21, 29) + q * .02 * n(9, 53);
    // lens: 72 deg at 16:10, wider windows get a little more, speed opens it up
    const asp = game.ctx ? game.ctx.w / game.ctx.h : 1.6, wide = this.zoom.step(7 * smooth(5, 52, sp), dt), lens = this.view === 'bonnet' || !game.post?.L ? V.fov : fovOf(game.post.L.mm, game.post.L.fish) / D; this.hfov = 2 * Math.atan(Math.tan(((first ? this.bf.set(lens) /* no zoom in the first half second, while the picture of the loading fades */ : this.bf.step(lens, dt)) + wide) * D / 2) * Math.pow(clamp(asp / 1.6, .4, 1.6), .45)); }
}
