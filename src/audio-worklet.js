// SUNDOWN SLIDE sound: the whole DSP and mix. Importable anywhere (no AudioContext needed);
// registers the 'll-sound' processor only inside an AudioWorklet.
//
// Sources write into six buses; a partitioned convolution turns them into what the driver hears:
//   XA XB  exhaust of cylinders 1-3 / 4-6 (rear left / rear right)      BAY  engine bay: mounts, intake, valve train, turbo
//   BODY   forces that reach the shell (road, suspension, hits)         AL AR  air outside, left / right: tyres, water, stones, metal
//   DL DR  already inside: rain on the roof (recorded in cars), wind at the pillars, wipers, trim
// The impulse responses are built once from dense random modes under a drawn frequency curve (closed small cabin, T60 about 0.1 s):
// that gives the irregular harmonics of a recording. The engine is a live gas model of a straight-six; rain, skid, splash,
// stones, sheet metal and glass are grains of CC0 recordings (assets/audio/bank.*, see assets/CREDITS.md).

// ---- director's mix (linear gains, 1 = as tuned) ----
export const MIX = {
  master: 1,
  model: 0.32,         // tone of the gas model that stays under the recorded engine
  recBay: 2.6, recExhaust: 0.8, // recorded engine against the model it replaces
  engine: 1.25, exhaust: 1, intake: 1, mounts: 1, knock: 1, flow: 1, mech: 1, flap: 1, turbo: 1, whistle: 1, bov: 1, burble: 1, pops: 1, crack: 1, shift: 1, starter: 1,
  road: 1, roadRec: 1, hiss: 1, wetHiss: 1, scrub: 1, growl: 1, squeal: 1, howl: 1, spray: 1, splash: 1, gravel: 1, paint: 1,
  wind: 1, rain: 1, ticks: 1, wiper: 1, storm: 1, gust: 1, thunder: 1, body: 1, abs: 1, scrape: 1, crash: 1,
  duckEngine: 0.30,    // how far the engine steps back (0..1) while the tyres slide
  duckRain: 0.30,      // how far heavy rain steps back at full throttle or in a slide
  thunderTop: 9.4,     // dB, a near strike of full power over the driving bed before the bus compressor (after it about 2..3 dB less)
  comp: 0.45,          // bus compression 0..1 (0.45 = ratio about 1.8 above the threshold)
  compAt: 0.115,       // rms where the compression starts
  ceiling: 0.80,       // sample peak ceiling, true peak stays below -1 dB
};

export const B = 128;                         // block
const TAU = Math.PI * 2, HALFPI = Math.PI / 2;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const smooth = (a, b, v) => { v = clamp((v - a) / (b - a), 0, 1); return v * v * (3 - 2 * v); };

// parameter vector sent by audio.js, WN values per wheel from W0 on: slip m/s, load N, water mm, hydro, gravel, grass, paint, sideways share of the slip 0..1
export const P = { rpm: 0, throttle: 1, load: 2, boost: 3, over: 4, limiter: 5, shifting: 6, gear: 7, speed: 8, slip: 9, wiper: 10, rain: 11, open: 12, slow: 13, paused: 14, lat: 15, abs: 16, damage: 17, W0: 18, WN: 8, storm: 50, fog: 51, N: 52 };

class Rng {
  constructor(seed) { this.s = seed | 0 || 1; }
  u() { let s = this.s; s ^= s << 13; s ^= s >>> 17; s ^= s << 5; this.s = s; return (s >>> 0) * 2.3283064365386963e-10; }
  n() { return this.u() * 2 - 1; }
}

// white noise comes from a table that every user enters at a random place each block
const NOISE = 1 << 17, white = new Float32Array(NOISE + 256);
{ const r = new Rng(20261224); for (let i = 0; i < white.length; i++) white[i] = (r.u() + r.u() + r.u() - 1.5) * 1.4; }
const at = r => (r.u() * (NOISE - 1)) | 0;

class Biquad {
  constructor(sr, type, f, q = 0.707, db = 0) { this.sr = sr; this.type = type; this.z1 = 0; this.z2 = 0; this.b0 = 0.1; this.b1 = 0.1; this.b2 = 0.1; this.a1 = 0.1; this.a2 = 0.1; this.set(f, q, db); }
  set(f, q = 0.707, db = 0) {
    f = clamp(f, 8, this.sr * 0.45);
    const w = TAU * f / this.sr, c = Math.cos(w), al = Math.sin(w) / (2 * q), T = this.type;
    let b0, b1, b2, a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
    if (T === 'lp') { b1 = 1 - c; b0 = b2 = b1 / 2; }
    else if (T === 'hp') { b1 = -(1 + c); b0 = b2 = -b1 / 2; }
    else if (T === 'bp') { b0 = al; b1 = 0; b2 = -al; }
    else { const A = Math.pow(10, db / 40); b0 = 1 + al * A; b1 = a1; b2 = 1 - al * A; a0 = 1 + al / A; a2 = 1 - al / A; }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
    return this;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}
const pole = (f, sr) => 1 - Math.exp(-TAU * f / sr);

class Delay {
  constructor(n) { let s = 1; while (s <= n + 1) s <<= 1; this.b = new Float32Array(s); this.m = s - 1; this.i = 0; this.n = n; }
  read() { return this.b[(this.i - this.n) & this.m]; }
  write(x) { this.b[this.i] = x; this.i = (this.i + 1) & this.m; }
  bent(k) { const b = this.b, m = this.m, i = this.i - this.n; let d = k * b[i & m]; d = d > 40 ? 40 : d < -20 ? -20 : d; const y = i + 40 + d, j = Math.floor(y), a = b[(j - 40) & m]; return a + (b[(j - 39) & m] - a) * (y - j); } // read earlier where the value is high
}

// ------------------------------------------------------------------ cabin
class FFT {
  constructor(n) {
    this.n = n; this.rev = new Uint16Array(n); this.c = new Float64Array(n / 2); this.s = new Float64Array(n / 2);
    let bits = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let k = 0; k < bits; k++) if (i >> k & 1) r |= 1 << (bits - 1 - k); this.rev[i] = r; }
    for (let i = 0; i < n / 2; i++) { this.c[i] = Math.cos(TAU * i / n); this.s[i] = -Math.sin(TAU * i / n); }
  }
  run(re, im) { // in place, forward
    const n = this.n, rev = this.rev, C = this.c, S = this.s;
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let i = 0; i < n; i += 4) { // the first two stages need no multiplication
      const ar = re[i] + re[i + 1], ai = im[i] + im[i + 1], br = re[i] - re[i + 1], bi = im[i] - im[i + 1], cr = re[i + 2] + re[i + 3], ci = im[i + 2] + im[i + 3], dr = re[i + 2] - re[i + 3], di = im[i + 2] - im[i + 3];
      re[i] = ar + cr; im[i] = ai + ci; re[i + 2] = ar - cr; im[i + 2] = ai - ci; re[i + 1] = br + di; im[i + 1] = bi - dr; re[i + 3] = br - di; im[i + 3] = bi + dr;
    }
    for (let len = 8; len <= n; len <<= 1) {
      const h = len >> 1, st = n / len;
      for (let i = 0; i < n; i += len) for (let k = 0, w = 0; k < h; k++, w += st) {
        const a = i + k, b = a + h, c = C[w], s = S[w], xr = re[b] * c - im[b] * s, xi = re[b] * s + im[b] * c;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
}
const curve = (pts, f) => { // dB, log-frequency interpolation
  if (f <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) if (f < pts[i][0]) { const a = pts[i - 1], b = pts[i]; return a[1] + (b[1] - a[1]) * Math.log(f / a[0]) / Math.log(b[0] / a[0]); }
  return pts[pts.length - 1][1];
};
// what reaches the driver's ears, dB
const TO_EAR = {
  exhaust: [[25, -20], [40, -8], [60, -1], [95, 2], [150, 2], [230, 1], [350, 0], [520, -1], [800, -2], [1200, -5], [2000, -11], [3500, -20], [6000, -34], [12000, -60]],
  bay: [[25, -18], [50, -7], [90, -2], [150, 0], [250, 0], [400, -1], [700, -4], [1200, -9], [2000, -16], [3500, -26], [6000, -38], [12000, -58]],
  body: [[20, -22], [35, -9], [60, -1], [95, 2], [150, 2], [250, -1], [400, -5], [800, -13], [1500, -23], [3000, -36], [8000, -60]],
  near: [[40, -12], [100, -6], [250, -2], [500, 0], [900, -1], [1600, -5], [3000, -11], [5000, -18], [8000, -27], [14000, -44]],
  far: [[40, -12], [100, -6], [250, -4], [500, -5], [900, -7], [1600, -12], [3000, -20], [5000, -29], [8000, -40], [14000, -60]],
};
// one source to both ears; width 0..1 = how different the two ears are above about 300 Hz
function modes(sr, r, len, pre, cL, cR, width) {
  const L = new Float32Array(len), R = new Float32Array(len), d0 = pre * sr | 0;
  let f = 24 + r.u() * 8;
  while (f < Math.min(13000, sr * 0.42)) {
    const dens = f < 1800 ? 0.075 + 0.07 * Math.min(1, f / 500) : 0.05;                  // modes per Hz
    const tau = f < 160 ? 7.5 / (Math.PI * Math.max(f, 34)) : 0.0075 + 0.0075 / (1 + Math.pow(f / 700, 1.2));
    const g = Math.sqrt(8 / (tau * dens)) / sr, spread = width * smooth(110, 650, f), p0 = r.u() * TAU, w = TAU * f / sr, rot = Math.exp(-1 / (tau * sr));
    const c = 2 * rot * Math.cos(w), q = rot * rot, n = Math.min(len, d0 + tau * 7 * sr | 0), rnd = Math.sqrt(-2 * Math.log(1e-6 + r.u())) * 0.55 + 0.32;
    for (let e = 0; e < 2; e++) {
      const o = e ? R : L, amp = g * rnd * (1 + spread * 0.5 * r.n()) * Math.pow(10, curve(e ? cR : cL, f) / 20), ph = p0 + spread * r.n() * Math.PI;
      let y1 = amp * Math.sin(ph - w) / rot, y2 = amp * Math.sin(ph - 2 * w) / q;
      for (let i = d0; i < n; i++) { const y = c * y1 - q * y2; o[i] += y; y2 = y1; y1 = y; }
    }
    f += (0.4 + 1.2 * r.u()) / dens;
  }
  for (const o of [L, R]) { for (let i = 0; i < 12; i++) o[d0 + i] *= (i + 1) / 13; for (let i = 0, k = len >> 2; i < k; i++) o[len - 1 - i] *= 0.5 - 0.5 * Math.cos(Math.PI * i / k); }
  return [L, R];
}
// Halves the hills and holes (in dB) that the random modes leave between 60 Hz and top, with a minimum-phase filter:
// the note keeps the unevenness of a real cabin, but no single engine speed whistles or drops out.
function even(sr, h, fft, top) {
  const N = fft.n, re = new Float64Array(N), im = new Float64Array(N), g = new Float64Array(N / 2 + 1); for (let i = 0; i < h.length; i++) re[i] = h[i];
  fft.run(re, im); for (let i = 0; i <= N / 2; i++) g[i] = Math.log(re[i] * re[i] + im[i] * im[i] + 1e-12) / 2;
  const hr = Float64Array.from(re), hi = Float64Array.from(im), cum = new Float64Array(N / 2 + 2); for (let i = 0; i <= N / 2; i++) cum[i + 1] = cum[i] + g[i];
  for (let i = 0; i <= N / 2; i++) {
    const f = i * sr / N, w = Math.max(3, i * 0.32 | 0), a = Math.max(0, i - w), b = Math.min(N / 2, i + w), avg = (cum[b + 1] - cum[a]) / (b - a + 1);
    re[i] = clamp((avg - g[i]) * 0.5, -0.7, 1.0) * smooth(50, 75, f) * (1 - smooth(top * 0.8, top * 1.3, f)); im[i] = 0; if (i && i < N / 2) { re[N - i] = re[i]; im[N - i] = 0; }
  }
  fft.run(re, im); // real cepstrum (even input: forward = inverse), folded to minimum phase
  for (let i = 0; i < N; i++) { re[i] *= (i === 0 || i === N / 2 ? 1 : i < N / 2 ? 2 : 0) / N; im[i] = 0; }
  fft.run(re, im);
  for (let i = 0; i < N; i++) { const m = Math.exp(re[i]), c = m * Math.cos(im[i]), d = m * Math.sin(im[i]), x = hr[i] * c - hi[i] * d, y = hr[i] * d + hi[i] * c; re[i] = x; im[i] = -y; }
  fft.run(re, im);
  for (let i = 0, k = h.length >> 2; i < h.length; i++) h[i] = re[i] / N * (i > h.length - k ? 0.5 + 0.5 * Math.cos(Math.PI * (i - h.length + k) / k) : 1);
  return h;
}
class Cabin {
  constructor(sr) {
    const r = new Rng(77003), T = TO_EAR, k = n => Math.ceil(n * sr / B);
    this.fft = new FFT(2 * B); const big = new FFT(16384);
    const defs = [ // in bus order XA XB BAY BODY AL AR
      [k(0.088), 0.0045, T.exhaust, T.exhaust, 0.9], [k(0.088), 0.0048, T.exhaust, T.exhaust, 0.9],
      [k(0.064), 0.0022, T.bay, T.bay, 0.55], [k(0.088), 0.0006, T.body, T.body, 0.8],
      [k(0.040), 0.0010, T.near, T.far, 1], [k(0.040), 0.0010, T.far, T.near, 1]];
    this.in = defs.map(([p, pre, a, b, w], n) => {
      const ir = modes(sr, r, p * B, pre, a, b, w); ir.forEach(h => even(sr, h, big, n < 4 ? 1250 : 4500)); const H = ir.map(h => {
        const re = new Float32Array(p * (B + 1)), im = new Float32Array(p * (B + 1)), x = new Float64Array(2 * B), y = new Float64Array(2 * B);
        for (let q = 0; q < p; q++) { x.fill(0); y.fill(0); for (let i = 0; i < B; i++) x[i] = h[q * B + i]; this.fft.run(x, y); for (let i = 0; i <= B; i++) { re[q * (B + 1) + i] = x[i]; im[q * (B + 1) + i] = y[i]; } }
        return [re, im];
      });
      const top = [64, 64, 64, 40, 100, 100][n], nb = new Uint8Array(p); // bins that are computed: these buses carry nothing above (187.5 Hz each); error about -60 dB
      { // high modes die first, so late partitions need only their lowest bins: what is left out stays 40 dB or more under the response at the same pitch
        const M = B + 1, all = new Float64Array(top), e = (q, i) => { let y = 0; for (const h of H) y += h[0][q * M + i] ** 2 + h[1][q * M + i] ** 2; return y; }; let mx = 0;
        for (let i = 0; i < top; i++) { for (let q = 0; q < p; q++) all[i] += e(q, i); mx = Math.max(mx, all[i]); }
        for (let q = 0; q < p; q++) { let i = top; while (i > 4 && e(q, i - 1) < 3e-5 * all[i - 1] * Math.min(6, Math.sqrt(mx / all[i - 1]))) i--; nb[q] = i; } }
      return { p, nb, pos: 0, x: new Float32Array(p * (B + 1) * 2), last: new Float32Array(B), h: Float32Array.from({ length: p * (B + 1) * 4 }, (_, i) => H[i >> 1 & 1][i & 1][i >> 2]) };
    });
    this.re = new Float64Array(2 * B); this.im = new Float64Array(2 * B);
    this.yr = new Float64Array(B + 1); this.yi = new Float64Array(B + 1); this.zr = new Float64Array(B + 1); this.zi = new Float64Array(B + 1);
  }
  run(bus, L, R) { // bus: six blocks in; L, R: written
    const re = this.re, im = this.im, N = 2 * B, M = B + 1, yr = this.yr, yi = this.yi, zr = this.zr, zi = this.zi;
    yr.fill(0); yi.fill(0); zr.fill(0); zi.fill(0);
    for (let c = 0; c < 6; c += 2) { // two real inputs per transform
      const a = this.in[c], b = this.in[c + 1], xa = bus[c], xb = bus[c + 1];
      for (let i = 0; i < B; i++) { re[i] = a.last[i]; im[i] = b.last[i]; re[B + i] = a.last[i] = xa[i]; im[B + i] = b.last[i] = xb[i]; }
      this.fft.run(re, im);
      if (--a.pos < 0) a.pos = a.p - 1; if (--b.pos < 0) b.pos = b.p - 1;
      const oa = a.pos * M * 2, ob = b.pos * M * 2, ax = a.x, bx = b.x;
      for (let i = 0; i <= B; i++) {
        const j = (N - i) & (N - 1), pr = re[i], pi = im[i], qr = re[j], qi = im[j];
        ax[oa + 2 * i] = (pr + qr) * 0.5; ax[oa + 2 * i + 1] = (pi - qi) * 0.5; bx[ob + 2 * i] = (pi + qi) * 0.5; bx[ob + 2 * i + 1] = (qr - pr) * 0.5;
      }
    }
    for (let c = 0; c < 6; c++) {
      const a = this.in[c], X = a.x, H = a.h;
      for (let q = 0; q < a.p; q++) {
        let s = a.pos + q; if (s >= a.p) s -= a.p;
        const nb = a.nb[q];
        for (let i = 0, x = s * M * 2, h = q * M * 4; i < nb; i++, x += 2, h += 4) {
          const ur = X[x], ui = X[x + 1], lr = H[h], li = H[h + 1], rr = H[h + 2], ri = H[h + 3];
          yr[i] += ur * lr - ui * li; yi[i] += ur * li + ui * lr; zr[i] += ur * rr - ui * ri; zi[i] += ur * ri + ui * rr;
        }
      }
    }
    // Y = L + iR, inverse through conj(FFT(conj))
    for (let i = 0; i <= B; i++) { re[i] = yr[i] - zi[i]; im[i] = -(yi[i] + zr[i]); }
    for (let i = 1; i < B; i++) { re[N - i] = yr[i] + zi[i]; im[N - i] = yi[i] - zr[i]; }
    this.fft.run(re, im);
    for (let i = 0; i < B; i++) { L[i] = re[B + i] / N; R[i] = -im[B + i] / N; }
  }
}

// ------------------------------------------------------------------ engine
// A live gas model of a twin-turbo straight-six, always computed at 48 kHz: six cylinders that fill, burn, expand and blow down through real valve
// areas; from there two manifolds, two turbines, catalysts, front pipes with a cross-over, rear silencers and two open ends. Pipes are pairs of
// travelling waves; strong waves run faster than weak ones and steepen into fronts (that is the rasp, and why it repeats in every cycle and is not hiss).
// Nothing is a loop and no partial is drawn: load, lift-off, a cut spark or a burning pocket in the pipe change the pressures, the sound follows.
// Units inside: pressure atm, volume litre, temperature 293 K = 1, gas amount atm * litre. Idea of the method: engine-sim (Ange Yaghi, MIT); code and data are our own.
const FS = 48000, GAM = 1.34, KF = 2.9e5 / FS, VD = 0.4966, VC = VD / 9.2, FIRE = [0, 4, 2, 5, 1, 3];       // cylinder that fires at k/6 of the cycle: 1-5-3-6-2-4
const PT = 4096, ptab = f => { const t = new Float64Array(PT + 2); for (let i = 0; i <= PT + 1; i++) t[i] = f((i % PT) / PT); return t; };
const piston = x => { const a = x * 2 * TAU, l = 3.23; return 0.5 * (1 - Math.cos(a)) + 0.5 * (l - Math.sqrt(l * l - Math.sin(a) ** 2)); };      // 0 top .. 1 bottom, x in cycles, 0 = firing top
const VOL = ptab(x => VC + VD * piston(x)), LEV = ptab(x => (piston(x + 1e-4) - piston(x - 1e-4)) / 2e-4 / 12);
const lobe = (a, b, k) => ptab(x => { const y = (x - a) / (b - a); return y > 0 && y < 1 ? Math.pow(Math.sin(Math.PI * y), k) : 0; });
const EVO = (180 - 52) / 720, EVC = (360 + 8) / 720, IVO = (360 - 10) / 720, IVC = (540 + 42) / 720, EXV = lobe(EVO, EVC, 1.5), INV = lobe(IVO, IVC, 1.6);
const WN = 512, WIEBE = new Float64Array(WN + 2); { let p = 0; for (let i = 0; i <= WN; i++) { const y = 1 - Math.exp(-5.3 * Math.pow((i + 1) / WN, 2.6)); WIEBE[i] = (y - p) * WN; p = y; } }
const PL = 256, PM = PL - 1, MINT = 160; // samples per pipe; longest internal block
export const PIPE = { shock: 1, runN: 0.055, turbN: 0.085, tailN: 0.020, cov: 1.5, heat: 6.4 };

class Gas {
  constructor(seed) {
    this.r = new Rng(seed); const S = []; // L m, d m, gas temperature, gain per metre, corner of the wall loss
    const seg = (L, d, T, g, fc) => { const c = Math.sqrt(GAM * 84100 * T), n = Math.max(2, Math.round(L / c * FS)); S.push({ n, Y: Math.PI * d * d / 4 * 84100e3 / c / FS, g: Math.pow(g, L), k: 1 - Math.exp(-TAU * fc / FS), bend: 0.87 * n }); return S.length - 1; };
    this.run = [[0.105, 0.150, 0.225], [0.135, 0.190, 0.270]].map(b => b.map(L => seg(L, 0.036, 3.7, 0.9, 9000))); // runners; the bank at the bulkhead has the longer ones
    this.dp = [0.62, 0.70].map(L => seg(L, 0.066, 3.1, 0.93, 9000)); this.mid = [1.42, 1.47].map(L => seg(L, 0.060, 2.6, 0.93, 8000)); this.rear = [1.02, 1.09].map(L => seg(L, 0.060, 2.3, 0.93, 8000));
    this.ch1 = [0.33, 0.30].map(L => seg(L, 0.150, 2.1, 0.50, 3000)); this.neck = [0.14, 0.17].map(L => seg(L, 0.052, 2.1, 0.8, 6000)); this.ch2 = [0.21, 0.25].map(L => seg(L, 0.150, 2.1, 0.50, 3000)); this.tail = [0.42, 0.42].map(L => seg(L, 0.064, 2.0, 0.93, 9000));
    const N = this.N = S.length, f = k => Float64Array.from(S, s => s[k]), z = n => new Float64Array(n); this.n = Int32Array.from(S, s => s.n); this.Y = f('Y'); this.g = f('g'); this.k = f('k'); this.bend = f('bend');
    this.F = new Float32Array(N * PL); this.G = new Float32Array(N * PL); this.fz = z(N); this.gz = z(N); this.sh = z(N); this.fa = z(N); this.ba = z(N); this.fo = z(N); this.bo = z(N); this.w = 4096;
    this.p = z(6).fill(1); this.m = z(6).fill(0.3); this.x0 = z(6); this.v0 = z(6); this.bs = z(6); this.bd = z(6).fill(1); this.be = z(6); this.bon = new Uint8Array(6); this.dr = z(6).fill(1);
    this.gain = [1, 0.945, 1.045, 0.965, 1.055, 0.98]; this.adv = [0, 0.0019, -0.0014, 0.0009, -0.0021, 0.0012]; // no two cylinders are quite alike: the quiet half orders
    this.ph = 0.03; this.tq = 0.001; this.rip = 0.0001; this.tz = z(2); this.ul = z(2); this.by = z(2); this.byb = [new Float32Array(PL), new Float32Array(PL)]; this.pl = 0.0001; this.ip = 0.0001; this.nl = z(4);
    this.fuel = 1; this.late = 0; this.ld = 0.1; this.idle = 1; this.knock = 0; this.gate = 0.001; this.fl0 = 0.3; this.fl1 = 0.3; this.pm0 = 0.3; this.pm1 = 0.3; // set by the engine
    this.pops = []; for (let i = 0; i < 12; i++) this.pops.push({ on: false, t: 0, a: 0.001, r: 0.5, d: 0.5, e: 0.001, h: 0.001, q: 0.5, s: 0, b: 0, nz: 0.001 });
    this.XL = new Float32Array(MINT + 2); this.XR = new Float32Array(MINT + 2); this.IN = new Float32Array(MINT + 2); this.TQ = new Float32Array(MINT + 2); this.KN = new Float32Array(MINT + 2);
  }
  // a pocket of unburnt gas lights in the pipe: a (atm) rises within `rise` s, falls within `dec` s, then the gas cools and pulls. where: 0 behind the turbine, 1 front pipe, 2 before the silencer
  burst(delay, a, rise, dec, where, bank, rough) {
    let s = null; for (const q of this.pops) if (!q.on) { s = q; break; } if (!s) return;
    s.on = true; s.t = -(delay * FS | 0); s.a = a; s.r = 1 - Math.exp(-1 / (rise * FS)); s.d = Math.exp(-1 / (dec * FS)); s.q = 1 - Math.exp(-1 / (dec * 2.6 * FS)); s.e = 1; s.h = 0; s.u = 0; s.nz = rough; s.s = (where === 0 ? this.dp : where === 1 ? this.mid : this.rear)[bank]; s.b = where === 0 ? -1 : (where === 1 ? this.dp : this.mid)[bank];
  }
  step(n, rpm0, rpm1, o0) { // n samples, written from index o0 on
    const { r, F, G, fz, gz, sh, fa, ba, fo, bo, Y, g, k, bend, p, m, x0, v0, run, dp, mid, rear, ch1, neck, ch2, tail, XL, XR, IN, TQ, KN } = this, nl = this.n, N = this.N, T = PIPE;
    let w = this.w, ph = this.ph, rip = this.rip, tqm = this.tq, pl = this.pl, ip = this.ip; const { bon, bs, bd, be: bE, adv, tz, ul, by: byo, byb } = this, inc0 = rpm0 / 120 / FS, dinc = (rpm1 - rpm0) / 120 / FS / n, na = at(r), nb = at(r), nc = at(r);
    const Ae = 6.6e-4 * KF, Ai = 7.6e-4 * KF, Yr = Y[run[0][0]], Zr = 1 / Yr, Zt = Zr / 3, At = 1.0e-3 * KF * (1 + 0.5 * this.gate), Ti = 1.12, cT = At * At * 1.5 / 3.4, kt = 1 - Math.exp(-TAU * (4500 + 5200 * this.gate) / FS);
    const Ym = Y[mid[0]], Yh = Ym * 1.0, D0 = (2 * Ym + Yh) ** 2 - Yh * Yh, m1 = (2 * Ym + Yh) * 2 * Ym / D0, m2 = Yh * 2 * Ym / D0, jw = 0.0009 / Math.max(0.2, (rpm1 / 1000) ** 2), Zd0 = 1 / Y[dp[0]], cq = 1 / (Zd0 * 1.35 + 1 / Ym), nf = this.nl, shock = T.shock * clamp(1.72 - rpm1 / 8200, 0.8, 1.6);
    let live = false; for (const s of this.pops) if (s.on) live = true;
    for (let i = 0; i < n; i++) {
      const u = i / n, pm = this.pm0 + (this.pm1 - this.pm0) * u, flap = this.fl0 + (this.fl1 - this.fl0) * u, x1 = white[na + i], x2 = white[nb + i], x3 = white[nc + i];
      nf[0] += (x2 - nf[0]) * 0.22; nf[1] += (x3 - nf[1]) * 0.22; nf[2] += (x1 - nf[2]) * 0.11; nf[3] += (x3 - nf[3]) * 0.11; // the gas is rough, but not hissy
      for (let s = 0, o = 0; s < N; s++, o += PL) { // the waves arrive; a high forward wave runs ahead of a low one
        const L = nl[s], be = bend[s] * shock; let a = F[o + ((w - L) & PM)];
        if (be > 14) { const y = w - L + sh[s], j = y | 0, v = y - j, a0 = F[o + (j & PM)]; a = a0 + (F[o + ((j + 1) & PM)] - a0) * v; let d = be * a; d = d > L * 0.3 ? L * 0.3 : d < -L * 0.2 ? -L * 0.2 : d; sh[s] = d; }
        fz[s] += (a - fz[s]) * k[s]; fa[s] = fz[s] * g[s]; gz[s] += (G[o + ((w - L) & PM)] - gz[s]) * k[s]; ba[s] = gz[s] * g[s];
      }
      const inc = inc0 + dinc * i; ph += inc * (1 - rip); if (ph >= 1) ph -= 1;
      let tq = 0, kn = 0, qi = 0; const pin = pm + pl;
      for (let q = 0; q < 6; q++) {
        const c = FIRE[q]; let x = ph - q / 6 + adv[c]; if (x < 0) x += 1; else if (x >= 1) x -= 1; const X = x * PT, j = X | 0, f = X - j;
        const V = VOL[j] + (VOL[j + 1] - VOL[j]) * f, dV = V - v0[c], xp = x0[c]; v0[c] = V; x0[c] = x; if (xp < IVC && x >= IVC) this.charge(c); // valves shut: what burns, and when
        let P = p[c], M = m[c], e = dV > 0.1 || dV < -0.1 ? 0 : -GAM * P * dV;
        if (bon[c]) { let y = x - bs[c]; if (y < -0.5) y += 1; if (y >= 0) { y /= bd[c]; if (y >= 1) bon[c] = 0; else e += bE[c] * WIEBE[(y * WN) | 0] * inc / bd[c]; } }
        let Tc = P * V / M; Tc = Tc < 0.6 ? 0.6 : Tc > 14 ? 14 : Tc; const R = run[c < 3 ? 0 : 1][c % 3];
        if (x > EVO && x < EVC) {
          const A = Ae * (EXV[j] + (EXV[j + 1] - EXV[j]) * f), b = ba[R], D = P - 1 - 2 * b; let Q;
          if (D > 0) { const C = A * A * 1.5 / Tc * P, h = C * Zr * 0.5; Q = Math.sqrt(h * h + C * D) - h; const mx = 0.67 * A * P / Math.sqrt(Tc); if (Q > mx) Q = mx; Q *= 1 + x1 * T.runN; e -= GAM * Tc * Q; }
          else { const pu = 1 + 2 * b, C = A * A * 0.417 * (pu > 0.2 ? pu : 0.2), h = C * Zr * 0.5; Q = h - Math.sqrt(h * h - C * D); e -= GAM * 3.6 * Q; }
          M -= Q; fo[R] = b + Q * Zr;
        } else fo[R] = ba[R] * 0.97;
        if (x > IVO && x < IVC) {
          const A = Ai * (INV[j] + (INV[j + 1] - INV[j]) * f), D = pin - P; let Q;
          if (D > 0) { Q = A * Math.sqrt(1.5 * pin * D / Ti); const mx = 0.67 * A * pin; if (Q > mx) Q = mx; e += GAM * Ti * Q; } else { Q = -A * Math.sqrt(-1.5 * P * D / Tc); const mx = -0.67 * A * P / Math.sqrt(Tc); if (Q < mx) Q = mx; e += GAM * Tc * Q; }
          M += Q; qi += Q;
        }
        P += e / V; if (!(P > 0.05)) P = 0.05; if (!(M > 0.004)) M = 0.004; kn += P - p[c]; p[c] = P; m[c] = M; tq += (P - 1) * (LEV[j] + (LEV[j + 1] - LEV[j]) * f);
      }
      tqm += (tq - tqm) * 0.0012; rip = (tqm - tq) * jw; rip = rip > 0.12 ? 0.12 : rip < -0.12 ? -0.12 : rip; // the crank slows before each firing: the lope of the idle
      for (let b = 0; b < 2; b++) {
        const R = run[b], a0 = R[0], a1 = R[1], a2 = R[2], pt = (fa[a0] + fa[a1] + fa[a2]) * 2 / 3, D = dp[b], bk = ba[D], del = pt - 2 * bk, h = cT * (Zt + Zd0) * 0.5, Q = del > 0 ? Math.sqrt(h * h + cT * del) - h : h - Math.sqrt(h * h - cT * del); // the turbine is a throat
        const pn = pt - Q * Zt; bo[a0] = pn - fa[a0]; bo[a1] = pn - fa[a1]; bo[a2] = pn - fa[a2]; tz[b] += (Q - tz[b]) * kt; fo[D] = bk + tz[b] * (1 + nf[b] * T.turbN) * Zd0;
        const M = mid[b], q2 = 2 * (fa[D] - ba[M]) * cq; bo[D] = fa[D] - q2 * Zd0; fo[M] = ba[M] + q2 / Ym; // the catalyst is a resistance
      }
      { const a = mid[0], b = mid[1], c = rear[0], d = rear[1], A = fa[a] + ba[c], E = fa[b] + ba[d], pA = m1 * A + m2 * E, pB = m1 * E + m2 * A; bo[a] = pA - fa[a]; bo[b] = pB - fa[b]; fo[c] = pA - ba[c]; fo[d] = pB - ba[d]; } // cross-over
      for (let b = 0; b < 2; b++) {
        let s = rear[b], v = ch1[b], pj = 2 * (Y[s] * fa[s] + Y[v] * ba[v]) / (Y[s] + Y[v]); bo[s] = pj - fa[s]; fo[v] = pj - ba[v];
        s = v; v = neck[b]; pj = 2 * (Y[s] * fa[s] + Y[v] * ba[v]) / (Y[s] + Y[v]); bo[s] = pj - fa[s]; fo[v] = pj - ba[v];
        s = v; v = ch2[b]; pj = 2 * (Y[s] * fa[s] + Y[v] * ba[v]) / (Y[s] + Y[v]); bo[s] = pj - fa[s]; fo[v] = pj - ba[v];
        s = v; v = tail[b]; pj = 2 * (Y[s] * fa[s] + Y[v] * ba[v]) / (Y[s] + Y[v]); bo[s] = pj - fa[s]; fo[v] = pj - ba[v];
        const fe = fa[v], by = byb[b]; ul[b] += (fe - ul[b]) * 0.32; bo[v] = -0.96 * ul[b]; by[w & PM] = fa[rear[b]]; // open end: the lows turn back, the highs leave; past the open flap the wave goes straight out
        const U = fe - bo[v] + flap * 0.9 * by[(w - 47 - 9 * b) & PM], sig = U - byo[b] + U * nf[2 + b] * T.tailN; byo[b] = U; if (b) XR[o0 + i] = sig; else XL[o0 + i] = sig;
      }
      if (live) for (const s of this.pops) if (s.on && ++s.t > 0) {
        s.u += (1 - s.u) * s.r; s.e *= s.d; s.h += (s.e - s.h) * s.q; const y = s.a * (s.u * s.e - 0.55 * s.h * s.u) * (1 + s.nz * (x1 + nf[3] * 2)); fo[s.s] += y; if (s.b >= 0) bo[s.b] += y; if (s.e < 1e-3 && s.h < 2e-3) s.on = false;
      }
      for (let s = 0, o = w & PM; s < N; s++, o += PL) { F[o] = fo[s] + 1e-20; G[o] = bo[s]; } w++;
      pl -= qi * 0.055 + pl * 0.0007 + ip * 0.020; ip += pl * 0.020 - ip * 0.0011; // plenum and duct swing at about 150 Hz
      IN[o0 + i] = qi; TQ[o0 + i] = tq; KN[o0 + i] = kn;
    }
    this.w = w > 0x3fffff00 ? (w & PM) + 4096 : w; this.ph = ph; this.rip = rip; this.tq = tqm; this.pl = pl; this.ip = ip;
  }
  charge(c) { // one new cycle of one cylinder: never twice the same
    const r = this.r, g = () => (r.u() + r.u() + r.u() - 1.5) * 1.633, ld = this.ld; this.dr[c] += g() * 0.016 - (this.dr[c] - 1) * 0.06; const br = 1 + clamp(g() * (0.012 + 0.10 * (1 - ld) * (1 - this.fuel)), -0.35, 0.35); this.m[c] *= br; this.p[c] *= br; // no two breaths alike, least of all with the throttle shut
    if (r.u() < this.fuel) { const cov = (0.02 + 0.05 * (1 - ld) + 0.05 * this.idle) * PIPE.cov; this.bon[c] = 1; this.be[c] = this.m[c] * PIPE.heat * this.gain[c] * this.dr[c] * clamp(1 + g() * cov, 0.2, 1.4); this.bs[c] = 1 - (16 + 6 * this.idle) / 720 + g() * (2.2 + 4 * (1 - ld)) / 720; this.bd[c] = (50 + 26 * (1 - ld)) / 720 * (1 + 0.12 * g()); }
    else if (r.u() < this.late) { const u = r.u(); this.bon[c] = 1; this.be[c] = this.m[c] * PIPE.heat * (0.2 + 1.1 * u * u); this.bs[c] = (25 + 75 * r.u()) / 720; this.bd[c] = (50 + 60 * r.u()) / 720; } // the spark comes late: it still burns when the valve opens
  }
}

// loudness of the bare model is right in its shape but far too wide for a game: 40 dB from idle to full load. dB added over rpm (tests/audio/level.mjs measures it)
export const LR = [750, 1000, 1500, 2000, 2500, 3000, 3750, 4500, 5250, 6000, 6750, 7400], LV = { full: [20.5, 11.7, 12.6, 8.3, 4.4, 9, 10.2, 6.8, 9.3, 5.5, 7.6, 6.5], half: [20.5, 14.2, 15, 11.1, 9.3, 20, 17.1, 16, 19, 18.2, 19.3, 18.1], light: [20.5, 14.4, 14.7, 12.8, 10.6, 20.7, 16.9, 18, 19.1, 20.4, 20.2, 19.5], over: [20.5, 17.5, 15.4, 17.1, 15.2, 15.4, 13.8, 15.1, 14.8, 14.1, 13, 11.5] };
const SINE = new Float32Array(4098); for (let i = 0; i < 4098; i++) SINE[i] = Math.sin(TAU * i / 4096);
const sine = x => { x = (x - Math.floor(x)) * 4096; const j = x | 0; return SINE[j] + (SINE[j + 1] - SINE[j]) * (x - j); }; // x in turns

class Engine {
  constructor(sr) {
    this.sr = sr; const r = this.r = new Rng(9127); this.gas = new Gas(9127); this.pos = 0; this.first = true;
    this.rpm = 750; this.r1 = 750; this.load = 0.001; this.thr = 0.001; this.boost = 0.001; this.over = 0.001; this.pm = 0.34; this.fuel = 1.001; this.fuelS = 1.001; this.fuelF = 1.001; this.flap = 0.3; this.calm = 0.001; this.run = 1.001; this.g0 = 0.0001;
    this.wander = 0.001; this.wTo = 0.001; this.wT = 0.001; this.hx = [0.001, 0.001]; this.sx = [0.001, 0.001]; this.tqD = 0.001; this.inD = 0.001; const q = (t, f, k) => new Biquad(sr, t, f, k);
    this.tqL = q('lp', 170, 0.7); this.in1 = q('bp', 165, 1.1); this.in2 = q('bp', 390, 1.3); this.in3 = q('bp', 760, 1.3); this.kn = [q('bp', 520, 2.2), q('bp', 1050, 2.6), q('bp', 1900, 2.6), q('bp', 3100, 2)];
    this.kh1 = q('hp', 900, 0.7); this.kh2 = q('hp', 700, 0.7); this.tk = q('bp', 2300, 1.6); this.tk2 = q('bp', 1150, 1.8); this.vn = 0; this.tE = 0.001; this.tG = 0.001; this.cph = 0.001;
    this.wh = q('bp', 2400, 0.9); this.wp1 = 0.001; this.wp2 = 0.5; this.spool = 0.001; this.wf = 1000.1; this.wj = 0.001; this.wjT = 0.001; this.wT2 = 0.001; this.wgL = 0.001; this.whL = 0.001;
    this.bo = q('bp', 900, 0.8); this.bo2 = q('bp', 4200, 0.6); this.bT = 9.001; this.bA = 0.001; this.bP = 1.001; this.bV = 1.001; this.flP = 0.001;
    this.heat = 0.001; this.lift = 9.001; this.liftOn = false; this.wet = 0.1; this.bud = 0.001; this.gap = 0.001; this.big = [9.1, 9.1, 9.1]; this.lastThr = 0.001; this.lastB = 0.001; this.lim = false; this.shT = 9.001; this.count = 0;
    this.rec = null; this.syn = 1.001; this.rX = 0.0001; this.rB = 0.0001;
    this.st = -1.001; this.stLen = 0.55; this.sPh = 0.001; this.sG = 0.001;
  }
  start(short) { this.st = 0; this.stLen = short ? 0.42 : 0.72; this.rpm = this.r1 = 20; this.run = 0; }
  blowOff(p) { // no two alike, and one after the other gets smaller: a driver who dabs the pedal hears breath, not a siren
    const r = this.r; this.bA = (0.25 + 0.75 * p * p) * (0.8 + 0.4 * r.u()) * (1 - 0.62 * Math.exp(-this.bT / 2.6)); this.bT = 0; this.bP = clamp(p - 0.3 * r.u(), 0, 1); this.bV = 0.86 + 0.28 * r.u(); this.flP = 0; }
  // ---- afterfire. size 0..1: small ones are short, steep and light, big ones are slower, deeper and lie further forward in the pipe
  crack(delay, size) {
    const r = this.r, z = clamp(size, 0.03, 1.2), big = z > 0.55, w = r.u(); this.count++;
    this.gas.burst(delay, (0.22 + 1.15 * z) * (0.8 + 0.4 * r.u()) * MIX.pops, (big ? 0.00016 : 0.00005) * (0.6 + 1.6 * r.u()) / Math.max(0.3, MIX.crack), (0.0005 + 0.0035 * z * z) * (0.6 + 0.9 * r.u()), big ? (w < 0.6 ? 0 : 1) : w < 0.35 ? 0 : w < 0.75 ? 1 : 2, r.u() < 0.5 ? 0 : 1, 0.25 + 0.5 * r.u());
  }
  cluster(delay, size) { this.crack(delay, size); const r = this.r; if (r.u() < 0.36) for (let i = 0, n = 1 + r.u() * r.u() * 4 | 0, t = delay; i < n; i++) { t += 0.005 + 0.06 * r.u() * r.u(); this.crack(t, size * (0.25 + 0.85 * r.u())); this.gap = Math.max(this.gap, t + 0.015 + 0.05 * r.u()); } }
  shift(up, power) { // the spark is cut for a moment, the box blips: some of it lights in the pipe
    const r = this.r, h = smooth(2600, 5200, this.rpm); this.shT = 0;
    if (up) { if (power > 0.45 && r.u() < 0.85 * h) this.cluster(0.035 + 0.05 * r.u(), (0.22 + 0.5 * r.u()) * power); }
    else if (r.u() < 0.65 * h) { this.cluster(0.05 + 0.13 * r.u(), 0.12 + 0.3 * r.u()); if (this.lift < 3) this.bud = Math.max(this.bud, 0.4 * h * this.heat); }
  }
  afterfire(p, dt, rpm) {
    const r = this.r, foot = p[P.throttle], M = MIX.burble; this.lift += dt; this.gap -= dt; this.shT += dt;
    const h = clamp(p[P.load], 0, 1) * smooth(1800, 5500, rpm) * (0.45 + 0.55 * this.boost); if (foot > 0.2) this.heat += (h - this.heat) * dt * (h > this.heat ? 0.9 : 0.25); else this.heat += -this.heat * dt * 0.35;
    if (this.lastThr - foot > 0.25 && foot < 0.3 && rpm > 2500 && this.lift > 0.35 && !(p[P.shifting] > 0.5)) { // the foot comes off: fuel that did not burn meets the hot pipe
      this.lift = 0; this.wet = 0.010 + 0.060 * r.u(); this.bud = clamp(0.22 + 1.15 * this.heat, 0, 1) * smooth(2400, 5000, rpm) * (0.45 + 0.55 * this.lastB); const b = this.bud;
      this.big[0] = r.u() < b * 1.3 ? this.wet + 0.04 + 0.36 * r.u() : 99; this.big[1] = r.u() < b * 0.75 ? 0.25 + 0.6 * r.u() : 99; this.big[2] = r.u() < b * 0.4 ? 0.8 + 1.1 * r.u() : 99;
    }
    this.lastThr += (foot - this.lastThr) * Math.min(1, dt * 9); this.lastB += (this.boost - this.lastB) * Math.min(1, dt * (this.boost > this.lastB ? 20 : 2.2));
    if (foot < 0.35 && this.lift < 6 && this.run > 0.9) {
      const t = this.lift - this.wet, f = smooth(1500, 3600, rpm);
      if (t > 0) {
        for (let i = 0; i < 3; i++) if (t > this.big[i]) { this.big[i] = 99; if (r.u() < f) this.cluster(0.002 * r.u(), (0.55 + 0.6 * r.u()) * (0.5 + 0.5 * this.bud)); }
        const rate = this.bud * f * (42 * Math.exp(-t / 0.22) + 3.0 * Math.exp(-t / 1.1)) * M; if (this.gap < 0 && r.u() < rate * dt) { const u = r.u(); this.gap = 0.010 + 0.035 * r.u(); this.cluster(dt * r.u(), 0.05 + 0.42 * u * u * (0.4 + 0.6 * Math.exp(-t / 0.7))); }
      }
      this.gas.late = 0.42 * this.bud * f * Math.exp(-this.lift / 0.75) * M;
    } else this.gas.late = 0;
    const cut = p[P.limiter] > 0.5; if (this.lim && !cut && this.thr > 0.3 && r.u() < 0.5) this.cluster(0.004 * r.u(), 0.10 + 0.42 * r.u() * r.u()); this.lim = cut; // the spark is back: what lay in the pipe goes off
  }
  level(rpm, pm, dead) { // dB
    let i = 0; while (i < LR.length - 2 && rpm > LR[i + 1]) i++; const f = clamp((rpm - LR[i]) / (LR[i + 1] - LR[i]), 0, 1), v = n => { const t = LV[n]; return t ? t[i] + (t[i + 1] - t[i]) * f : 0; };
    const a = clamp((pm - 0.40) / 0.45, 0, 1), b = clamp((pm - 0.85) / 0.95, 0, 1), on = pm < 0.85 ? v('light') + (v('half') - v('light')) * a : v('half') + (v('full') - v('half')) * b; return on + (v('over') - on) * dead * (1 - smooth(0.35, 0.8, pm));
  }
  // the recording, in step with the crank and as loud as the model. eX, eB: how loud the model was in this block, at the tailpipes and in the bay
  recorded(dt, pf, rpm, ph0, ph1, hot, eX, eB, XA, XB, BAY) {
    const R = this.rec, tau = 0.006 + 0.7 * 20 / Math.max(300, rpm), f = Math.min(1, dt / tau), M = MIX; if (!hot || eX < this.rX) this.rX += (eX - this.rX) * f; this.rB += (eB - this.rB) * f;
    let d = ph1 - ph0; if (d < 0) d += 1; d /= B; const on = clamp((this.pm - 0.42) / 0.5, 0, 1), dead = 1 - this.fuelS, full = smooth(0.25, 0.9, on) * smooth(3900, 4700, rpm) * (1 - dead), over = Math.max(dead, (1 - smooth(0.02, 0.15, on)) * 0.6) * smooth(1500, 2100, rpm), part = Math.max(0, 1 - full - over), low = 1 - smooth(950, 1500, rpm), q = Math.sqrt, run = this.run;
    const gB = this.rB * M.recBay * 10 * run * (0.30 + 1.25 * on * (1 - dead)), /* with the foot down the bay comes forward: that is the bite of a pull */ gX = this.rX * M.recExhaust * 10 * run;
    R.add('full', BAY, gB * q(full), rpm, ph0, d); R.add('part', BAY, gB * q(part), rpm, ph0, d); R.add('over', BAY, gB * q(over), rpm, ph0, d);
    R.add('xidle', XA, gX * q(low), rpm, ph0, d, XB); R.add('xpart', XA, gX * q((1 - low) * (1 - over)), rpm, ph0, d, XB); R.add('xover', XA, gX * q((1 - low) * over), rpm, ph0, d, XB);
  }
  // one block; p = parameter vector, pf = pitch factor of slow motion
  render(p, dt, pf, XA, XB, BAY, AL, AR, DL, DR, BODY) {
    const sr = this.sr, r = this.r, M = MIX, e1 = M.engine, gas = this.gas;
    // ---- controls
    let tr = clamp(p[P.rpm], 300, 8200), run = 1;
    if (tr < 1150 && p[P.throttle] < 0.08) { this.wT -= dt; if (this.wT < 0) { this.wT = 0.1 + r.u() * 0.35; this.wTo = r.n() * 13; } this.wander += (this.wTo - this.wander) * dt * 6; } else this.wander *= 0.97;
    tr += this.wander;
    if (this.st >= 0) { // starter, first fire, flare, settle
      this.st += dt; const t = this.st - this.stLen;
      if (t < 0) { run = 0; tr = 235 * Math.min(1, this.st / 0.12); this.rpm += (tr - this.rpm) * dt * 25; this.r1 = this.rpm; }
      else { run = 1; const fl = 1480 * Math.min(1, t / 0.28 + 0.17) * Math.exp(-Math.max(0, t - 0.32) * 1.35); tr = Math.max(fl, Math.min(tr, 240 + t * 9000)); if (t > 2.6) this.st = -1; }
    }
    this.run += (run - this.run) * Math.min(1, dt * 30);
    const k = 1 - Math.exp(-dt / 0.011); this.r1 += (tr - this.r1) * k; const rpm0 = this.rpm, rpm1 = rpm0 + (this.r1 - rpm0) * k; this.rpm = rpm1;
    const ov = this.over += (p[P.over] - this.over) * Math.min(1, dt * 18), thr = this.thr += (p[P.throttle] - this.thr) * Math.min(1, dt * 22), cut = p[P.limiter] > 0.5, gap = p[P.shifting] > 0.5 && p[P.throttle] > 0.3;
    this.boost += (p[P.boost] - this.boost) * Math.min(1, dt * 12); const ld = this.load += ((cut || gap ? 0.2 : clamp(p[P.load], 0, 1)) - this.load) * Math.min(1, dt * 40), rn = rpm1 / 7000, idle = 1 - smooth(1000, 1700, rpm1);
    const flare = this.st >= 0 ? 0.25 : 0, pT = 0.30 + 0.05 * idle * this.run + flare + 0.68 * Math.pow(thr, 0.75) + 0.95 * this.boost * thr - 0.07 * smooth(0.05, 0.4, ov), pm0 = this.pm; this.pm += (pT - pm0) * Math.min(1, dt * (pT < pm0 ? 17 : 24)); // the plenum fills and empties in a few strokes: first the edge goes, then the weight
    this.fuel = this.run < 0.5 || cut || (gap && this.shT < 0.09) ? 0 : 1 - smooth(0.12, 0.45, ov); this.fuelS += (this.fuel - this.fuelS) * Math.min(1, dt * 22); this.fuelF += (this.fuel - this.fuelF) * Math.min(1, dt * 190);
    this.afterfire(p, dt, rpm1);
    const flT = 0.10 + 0.9 * Math.max(smooth(0.30, 0.95, ld), 0.75 * this.bud * smooth(2.5, 0.3, this.lift) * smooth(1800, 3500, rpm1)), fl0 = this.flap; this.flap += (flT - fl0) * Math.min(1, dt * 14); // the flap in the silencer opens with load and stays open for a while after a hard pull
    gas.pm0 = pm0; gas.pm1 = this.pm; gas.fl0 = fl0 * M.flap; gas.fl1 = this.flap * M.flap; gas.fuel = this.fuel; gas.ld = clamp((this.pm - 0.35) / 1.2, 0, 1); gas.idle = idle; gas.gate = smooth(0.55, 1, this.boost) * smooth(3500, 6500, rpm1);
    const sT = clamp(0.14 * rn + Math.sqrt(clamp(this.boost, 0, 1)) * (0.50 + 0.36 * rn), 0, 1), sp = this.spool += (sT - this.spool) * Math.min(1, dt * (sT > this.spool ? 3.6 : 1.7)); this.bT += dt; // two small rotors: quick up, slow down
    // ---- the gas, at its own 48 kHz; slow motion and other sample rates read it at another speed
    const q = FS * pf / sr, end = this.pos + q * B, n = Math.floor(end), bufs = [gas.XL, gas.XR, gas.IN, gas.TQ, gas.KN]; if (this.first) { this.first = false; for (let i = 0; i < 40; i++) gas.step(128, rpm0, rpm0, 2); }
    const gph = gas.ph; for (const b of bufs) { b[0] = this.keep ? this.keep[bufs.indexOf(b) * 2] : 0; b[1] = this.keep ? this.keep[bufs.indexOf(b) * 2 + 1] : 0; } if (n > 0) gas.step(n, rpm0, rpm1, 2);
    const g1 = Math.pow(10, (this.level(rpm1, this.pm, 1 - this.fuelS) - 15 * (1 - this.fuelF) * smooth(0.7, 1.2, this.pm)) / 20) * e1 * (1 - 0.42 * this.calm) * (0.25 + 0.75 * this.run), g0 = this.g0 || g1; this.g0 = g1; let pos = this.pos;
    // turbo: the rotors sing faintly, the charge air rushes; both follow the spool, not the crank
    if ((this.wT2 -= dt) < 0) { this.wT2 = 0.05 + 0.1 * r.u(); this.wjT = r.n(); } this.wj += (this.wjT - this.wj) * dt * 9;
    const wf0 = this.wf, wf1 = this.wf = (950 + 2650 * Math.pow(sp, 1.2)) * (1 + 0.007 * this.wj) * pf, bo2 = this.boost * this.boost;
    const wg0 = this.wgL, wg1 = this.wgL = Math.min(1, sp * 1.25) * sp * (0.25 + 0.75 * this.boost) * smooth(0.16, 0.42, sp) * M.whistle * M.turbo * 0.0026 * (1 + 0.45 * this.wj), wh0 = this.whL, wh1 = this.whL = bo2 * (0.35 + 0.65 * thr) * (0.5 + 0.5 * rn) * M.turbo * 0.0036;
    this.wh.set((1900 + 1700 * sp) * pf, 0.8);
    const bon = this.bT < 1.1, bG = bon ? this.bA * M.bov * 0.62 : 0; if (bon) { this.bo.set((820 + 1700 * Math.exp(-this.bT * 7)) * this.bV * pf, 0.75); this.bo2.set((2500 + 1500 * Math.exp(-this.bT * 9)) * this.bV * pf, 0.8); }
    const surge = 0.55 * (1 - 0.7 * this.bP), na = at(r), nb = at(r), nc = at(r), kh = pole(45, sr), kd = pole(60, sr), kq = pole(420 * pf, sr), hq = 0.50 + 0.58 * this.flap, starting = this.st >= 0 && this.st < this.stLen + 0.12;
    const mechG = (0.010 + 0.017 * rn) * M.mech * (0.35 + 0.65 * this.run), gX = 14 * M.exhaust, gI = 14 * M.intake * (0.25 + 0.75 * thr), gT = 0.0021 * M.mounts, gK = 0.012 * M.knock, wob = M.flow * 0.22 * thr; this.in1.set((150 + 40 * rn) * pf, 1.1); this.in2.set((370 + 90 * rn) * pf, 1.3); this.in3.set((740 + 220 * rn) * pf, 1.3);
    this.cph += rpm1 / 120 * dt * pf; const cp0 = this.cph - rpm1 / 120 * dt * pf, cpi = rpm1 / 120 / sr * pf; if (this.cph >= 1) this.cph -= Math.floor(this.cph);
    const KX = gas.XL, KY = gas.XR, KI = gas.IN, KT = gas.TQ, KK = gas.KN;
    // with a recording loaded the model keeps the weight, the cracks and a little of its tone
    let hot = false; for (const s of gas.pops) if (s.on && s.t > 0) hot = true; const s0 = this.syn, s1 = this.syn = s0 + ((this.rec ? (hot ? 0.75 : M.model) : 1) - s0) * Math.min(1, dt * (hot ? 220 : 16)); let eX = 0, eB = 0;
    // ---- samples
    for (let i = 0; i < B; i++) {
      const j = pos | 0, f = pos - j, t = i / B, lv = g0 + (g1 - g0) * t; pos += q; const j1 = j + 1, n1 = white[na + i], n2 = white[nb + i], n3 = white[nc + i];
      let ya = (KX[j] + (KX[j1] - KX[j]) * f) * gX, yb = (KY[j] + (KY[j1] - KY[j]) * f) * gX; this.hx[0] += (ya - this.hx[0]) * kd; this.hx[1] += (yb - this.hx[1]) * kd; ya -= this.hx[0] * 0.8; yb -= this.hx[1] * 0.8; this.sx[0] += (ya - this.sx[0]) * kq; this.sx[1] += (yb - this.sx[1]) * kq; const xa = (this.sx[0] + (ya - this.sx[0]) * hq) * lv, xb = (this.sx[1] + (yb - this.sx[1]) * hq) * lv, sy = s0 + (s1 - s0) * t; eX += xa * xa + xb * xb; XA[i] += xa * sy; XB[i] += xb * sy;
      // engine bay: torque on the mounts, breath of the intake, knock of the combustion, valve train
      const tq = KT[j] + (KT[j1] - KT[j]) * f; this.tqD += (tq - this.tqD) * kh; const mt = this.tqL.run((tq - this.tqD) * gT), s = (KI[j] + (KI[j1] - KI[j]) * f) * (1 + wob * n2) * gI, inn = this.in1.run(s) + this.in2.run(s) * 0.9 + this.in3.run(s) * 0.7, x = this.kh2.run(this.kh1.run(KK[j] + (KK[j1] - KK[j]) * f)) * gK, K = this.kn, kk = K[0].run(x) + K[1].run(x) * 1.8 + K[2].run(x) * 4 + K[3].run(x) * 6;
      const vn = ((cp0 + cpi * i) * 24) | 0; if (vn !== this.vn) { this.vn = vn; this.tG = 0.35 + r.u() * 0.65; } this.tE += (this.tG - this.tE) * 0.12; this.tG *= 0.9955; const tn = n1 * this.tE, me = (this.tk.run(tn) + 0.8 * this.tk2.run(tn)) * mechG;
      const wf = (wf0 + (wf1 - wf0) * t) / sr; this.wp1 += wf; if (this.wp1 >= 1) this.wp1 -= 1; this.wp2 += wf * 1.009; if (this.wp2 >= 1) this.wp2 -= 1;
      const wg = wg0 + (wg1 - wg0) * t, rush = this.wh.run(n3) * (wh0 + (wh1 - wh0) * t); let tl = sine(this.wp1) * wg + rush, tr2 = sine(this.wp2) * wg * 0.8 + rush * 0.8, tu = rush * 12;
      if (bon) {
        const e = Math.min(1, this.bT / 0.012) * (Math.exp(-this.bT * 6.5 / this.bV) + 0.12 * Math.exp(-this.bT * 2.6) * Math.max(0, 1 - this.bT / 1.1)); this.flP += (30 - 9 * Math.min(1, this.bT * 2)) * pf / sr;
        const f = (1 - surge + surge * sine(this.flP + 0.25) * Math.exp(-this.bT * 1.5)) * e * bG, h = this.bo.run(n2) * f, h2 = this.bo2.run(n1) * f * Math.exp(-this.bT * 3); tu += h * 3.2; tl += h * 0.10 + h2 * 0.09; tr2 += h * 0.12 + h2 * 0.12;
      }
      DL[i] += tl * e1; DR[i] += tr2 * e1; AL[i] += (tl * 2.5) * e1; AR[i] += (tr2 * 2.5) * e1;
      let sta = 0;
      if (starting || this.sG > 0.001) { // starter gear, loaded by each compression
        this.sG += ((this.st >= 0 && this.st < this.stLen ? 1 : 0) - this.sG) * 0.0012; const c6 = 6 * (cp0 + cpi * i); this.sPh += rpm0 / 60 * 118 / sr * (1 - 0.055 * sine(c6 + 0.1)); if (this.sPh >= 1) this.sPh -= 1;
        const l = 0.55 + 0.45 * sine(c6 + 0.25); sta = ((sine(this.sPh + 0.08 * n2) + 0.5 * sine(2 * this.sPh + 0.16)) * 0.030 + n1 * 0.07) * l * this.sG * M.starter;
      }
      const by = (mt * 0.5 + inn + kk) * lv; eB += by * by; BODY[i] += mt * 0.7 * lv; BAY[i] += by * sy + me * e1 * (1 - 0.42 * this.calm) + tu * 0.28 * e1 + sta;
    }
    if (this.rec) this.recorded(dt, pf, rpm1, gph, gas.ph, hot, Math.sqrt(eX / B / 2), Math.sqrt(eB / B), XA, XB, BAY);
    this.pos = end - n; const K = this.keep || (this.keep = new Float64Array(10)); bufs.forEach((b, i) => { K[2 * i] = b[n]; K[2 * i + 1] = b[n + 1]; });
  }
}

// ------------------------------------------------------------------ recorded engine
// A real straight-six turbo, cut into whole engine cycles. It is played cycle by cycle in step with the crank of the gas model, so the pitch follows
// the game exactly and the recording is hardly ever bent: each piece comes from a moment when the real engine ran at this speed. Loudness comes from the model.
// runs: [{ l: layer, at: first cycle in samples of 48 kHz from the sync click, d: [cycle lengths in 1/8 sample] }]
class Recorded {
  constructor(data, sr, runs, seed) {
    let k = 0, m = 0; for (let i = 0, n = sr * 0.14 | 0; i < n; i++) { const a = Math.abs(data[i]); if (a > m) { m = a; k = i; } }
    this.d = data; this.r = new Rng(seed); this.L = {}; this.all = runs.map(q => { const n = q.d.length, at = new Float64Array(n + 1); const u = sr / 48000; let p = k + q.at * u; for (let i = 0; i < n; i++) { at[i] = p; p += q.d[i] / 8 * u; } at[n] = p; const rp = new Float32Array(n); for (let i = 0; i < n; i++) { const a = Math.max(0, i - 2), b = Math.min(n, i + 3); rp[i] = 120 * sr * (b - a) / (at[b] - at[a]); } const o = { at, rp, n }; (this.L[q.l] ||= []).push(o); return o; });
    this.t = {}; for (const l in this.L) this.t[l] = { g: 0.0001, v: [this.cut(), this.cut()], cur: 0 };
  }
  cut() { return { on: false, q: this.all[0], c: 0, n: 2, k: 0.001 }; } // run, first cycle, length in cycles, cycles played
  // where to go on: along the same run while its speed still fits, else one of the best places elsewhere
  next(l, rpm, old, from) {
    const v = old, r = this.r, n = clamp(Math.round(rpm / 120 * 0.20), 2, 12), q0 = from && from.q; v.n = n; v.k = 0; v.on = true;
    if (q0) { const c = from.c + Math.floor(from.k + 0.5); if (c + n < q0.n && Math.abs(q0.rp[c + (n >> 1)] / rpm - 1) < 0.035) { v.q = q0; v.c = c; return; } }
    let best = 1e9, bq = this.L[l][0], bc = 0; for (const q of this.L[l]) { const m = q.n - n - 1; if (m < 1) continue; for (let c = 0; c < m; c++) { const e = Math.abs(q.rp[c + (n >> 1)] / rpm - 1) + 0.03 * r.u() + (q === q0 ? 0.015 : 0); if (e < best) { best = e; bq = q; bc = c; } } }
    v.q = bq; v.c = bc;
  }
  // adds a layer for the crank going from ph0 to ph1 (cycles, ph1 may pass 1) over the block
  // two: the other tailpipe. Each pipe carries three cylinders, the second bank fires a sixth of a cycle later, so what drones in one pipe alone cancels between both
  add(l, out, g1, rpm, ph0, dph, two) {
    const T = this.t[l]; if (!T) return; const g0 = T.g; T.g = g1; if (g0 < 1e-5 && g1 < 1e-5) { T.v[0].on = T.v[1].on = false; return; }
    const d = this.d; if (!T.v[T.cur].on) { this.next(l, rpm, T.v[T.cur], null); T.v[T.cur].k = ph0; }
    for (let s = 0; s < 2; s++) { const v = T.v[s]; if (!v.on) continue; const at = v.q.at, n = v.n, e = n * 0.5; let k = v.k;
      for (let i = 0; i < B; i++) { k += dph; if (k >= n) { v.on = false; break; } const j = k | 0, a = at[v.c + j], p = a + (at[v.c + j + 1] - a) * (k - j), z = p | 0, w = k < e ? k / e : (n - k) / e, x = d[z], g = Math.sin(HALFPI * w) * (g0 + (g1 - g0) * i / B) * 0.9, y = (x + (d[z + 1] - x) * (p - z)) * g;
        if (!two) out[i] += y; else { const k2 = k + 1 / 6, j2 = k2 | 0, a2 = at[v.c + j2], p2 = a2 + (at[v.c + j2 + 1] - a2) * (k2 - j2), z2 = p2 | 0, x2 = d[z2], y2 = (x2 + (d[z2 + 1] - x2) * (p2 - z2)) * g; out[i] += 0.66 * y + 0.34 * y2; two[i] += 0.34 * y + 0.66 * y2; } } // in the car both are heard by both ears
      v.k = k; if (v.on && s === T.cur && k >= e) { const o = T.v[1 - s]; if (!o.on) { this.next(l, rpm, o, v); o.k = k - Math.floor(k); T.cur = 1 - s; } } }
  }
}

// ------------------------------------------------------------------ recordings
// endless texture from a short recording: random overlapping cuts, so nothing repeats audibly
class Stream {
  constructor(seed, names, lo, hi, xf) { this.r = new Rng(seed); this.names = names; this.lo = lo; this.hi = hi; this.xf = xf; this.v = [this.cut(), this.cut()]; this.cur = 0; this.g = 0.0001; }
  cut() { return { on: false, p: 0.001, n: 0.001, len: 1.001, base: 0, rate: 1.001 }; }
  next(bank, v) {
    const r = this.r, c = bank.clips[this.names[(r.u() * this.names.length) | 0]], len = Math.min(c.n - 8, (this.lo + (this.hi - this.lo) * r.u()) * bank.sr);
    v.base = c.at; v.len = len; v.p = 2 + r.u() * (c.n - 6 - len); v.n = 0; v.rate = 0.97 + 0.06 * r.u(); v.on = true;
  }
  add(bank, out, g1, rate, sr) {
    const g0 = this.g; this.g = g1; if (!bank || (g0 < 1e-5 && g1 < 1e-5)) return;
    const d = bank.data, k = bank.sr / sr * rate, xf = this.xf * bank.sr;
    if (!this.v[this.cur].on) this.next(bank, this.v[this.cur]);
    for (let q = 0; q < 2; q++) { // the fades are slow (0.2 s and more): straight lines inside a block are exact enough
      const v = this.v[q]; if (!v.on) continue; const st = k * v.rate, at = n => n < xf ? Math.sin(HALFPI * n / xf) : v.len - n < xf ? Math.sin(HALFPI * Math.max(0, v.len - n) / xf) : 1, m = Math.min(B, Math.ceil((v.len - v.n) / st)), base = v.base;
      let w = at(v.n) * g0, p = v.p; const dw = (at(v.n + st * B) * g1 - w) / B;
      for (let i = 0; i < m; i++) { const j = p | 0, x = d[base + j]; out[i] += (x + (d[base + j + 1] - x) * (p - j)) * w; w += dw; p += st; }
      v.p = p; v.n += st * B; if (v.n >= v.len) v.on = false;
      if (v.len - v.n <= xf + st * B && q === this.cur) { const o = this.v[1 - q]; if (!o.on) { this.next(bank, o); this.cur = 1 - q; } }
    }
  }
}
// one-shots: a cut of the bank or a synthetic tone / noise burst
class Voice {
  constructor(sr, seed) { this.sr = sr; this.on = false; this.r = new Rng(seed); this.f = new Biquad(sr, 'lp', 1000); this.t = 0.001; this.p = 0.001; this.ph = 0.001; this.l = 0.001; this.gr = 1.001; this.k = 0.5;
    this.clip = null; this.src = null; this.tone = 0.001; this.drop = 0.001; this.att = 0.001; this.dec = 0.1; this.gain = 0.001; this.rate = 1.001; this.pan = 0.001; this.bus = 0; this.grain = 0.001; }
  render(bank, bus, pf) { if (this.src) bank = this.src;
    const sr = this.sr, dt = pf / sr, o0 = bus[this.bus], o1 = bus[this.bus + 1], mono = this.bus === 3, gl = this.gain * (mono ? 1 : 1 - Math.max(0, this.pan)), gr = this.gain * (1 + Math.min(0, this.pan));
    const na = at(this.r), c = this.clip, d = bank && bank.data, st = c ? bank.sr / sr * this.rate * pf : 0;
    for (let i = 0; i < B; i++) {
      this.t += dt; if (this.t < 0) continue;
      const env = (this.t < this.att ? this.t / this.att : 1) * Math.exp(-this.t / this.dec);
      let x;
      if (c) { const j = this.p | 0; if (j >= c.n - 2) { this.on = false; return; } x = d[c.at + j] + (d[c.at + j + 1] - d[c.at + j]) * (this.p - j); this.p += st; this.l += (x - this.l) * this.k; x = this.l; }
      else if (this.tone) { this.ph += this.tone * (1 + this.drop * Math.exp(-this.t * 28)) * dt; x = Math.sin(TAU * this.ph); }
      else { if (this.grain && this.r.u() < this.grain * dt) { const u = this.r.u(); this.gr = u * u * 2.6; } x = this.f.run(white[na + i] * this.gr); }
      x *= env; o0[i] += x * gl; if (!mono) o1[i] += x * gr;
    }
    if (this.t > this.dec * 8) this.on = false;
  }
}

// ------------------------------------------------------------------ one tyre
class Tyre {
  constructor(sr, seed, rear) {
    this.r = new Rng(seed); this.rear = rear; this.s = 0.001; this.ld = 1.001; this.w = 0.4; this.hy = 0.001; this.gv = 0.001; this.gs = 0.001; this.pt = 0.001;
    this.bp = new Biquad(sr, 'bp', 1100, 0.6); this.gb = new Biquad(sr, 'bp', 105, 1.1); this.am = 1.001; this.amT = 1.001; this.amN = 0; this.ju = 1.001; this.juT = 1.001; this.g = 0.001; this.sq = 0.001; this.sqW = 0.5; this.sqT = 0.5; this.sqN = 0.001; this.wob = 0.001; this.wobT = 0.001;
    this.str = new Stream(seed * 31 + 7, ['skid'], 0.5, 1.3, 0.18); this.sr = sr; this.lat = 0.5; this.f0 = 700.1; this.qp = 0.001; this.qj = 0.001; this.qk = 0.001; this.qa = 1.001; this.qs = 0.001; this.qr = new Biquad(sr, 'bp', 900, 9); this.hd = 0.001;
  }
  control(p, o, dt) {
    const e = (a, b, u, d) => a + (b - a) * Math.min(1, dt * (b > a ? u : d));
    this.s = e(this.s, p[o], 26, 10); this.ld = e(this.ld, clamp(p[o + 1] / 4000, 0, 2), 25, 25); this.w = e(this.w, p[o + 2], 20, 9); this.hy = e(this.hy, p[o + 3], 20, 12);
    this.gv = e(this.gv, p[o + 4], 30, 12); this.gs = e(this.gs, p[o + 5], 30, 12); this.pt = e(this.pt, p[o + 6], 30, 12); this.lat = e(this.lat, p[o + 7], 12, 12);
    if ((this.sqN -= dt) < 0) { // the tread bites and lets go: on a wet road it sings in phrases, never as one long note
      const u = this.r.u(), dry = 1 - clamp((this.w - 0.12) / 1.1, 0, 1); this.sqN = 0.12 + 0.75 * this.r.u(); this.sqT = u < 0.22 + 0.6 * dry ? 0.45 + 0.55 * this.r.u() : 0.03 + 0.12 * this.r.u(); this.wobT = this.r.n();
    }
    this.sqW += (this.sqT - this.sqW) * Math.min(1, dt * 7); this.wob += (this.wobT - this.wob) * Math.min(1, dt * 4);
  }
  // Stick-slip of the tread blocks: one unsteady tone whose pitch climbs with the sliding speed and sinks under load.
  // A tyre pushed sideways sings lower and cleaner than one that spins.
  squeal(out, g1, w, pf) {
    const s = Math.min(this.s, 24), fT = (w > 1 ? 640 : 720) * (1 + 0.030 * (w & 1)) + 21 * s + 190 * (1 - this.lat) - 90 * clamp(this.ld - 1, -0.5, 0.8), sr = this.sr, g0 = this.qs; this.f0 += (fT * (1 + 0.085 * this.wob) - this.f0) * 0.035; this.qs = g1;
    if (g0 < 1e-4 && g1 < 1e-4) return this.f0;
    const r = this.r, a = at(r), b = at(r), f = this.f0 * pf / sr, n = 0.35 + 0.35 * (1 - this.lat), G = 0.18 * MIX.howl; this.qr.set(this.f0 * pf, 7);
    let j = this.qj, k = this.qk, A = this.qa, q = this.qp;
    for (let i = 0; i < B; i++) {
      const x = white[a + i]; j += (x - j) * 0.010; k += (white[b + i] - k) * 0.0035; A += (clamp(0.75 + k * 16, 0.12, 1.7) - A) * 0.01; // pitch flutter, breaks in the tone
      q += f * (1 + j * 0.42); if (q >= 1) q -= 1; const y = q * 2048, h = y | 0, tone = SKREE[h] + (SKREE[h + 1] - SKREE[h]) * (y - h);
      out[i] += (tone * A * (1 - n) + this.qr.run(x) * n * 3.2) * (g0 + (g1 - g0) * i / B) * G;
    }
    this.qj = j; this.qk = k; this.qa = A; this.qp = q; return this.f0;
  }
}

// block-wise wave of a squealing tread: harmonics as in a recorded skid (0, -6, -11, -12 dB, then falling)
const SKREE = new Float32Array(2050); for (let i = 0; i < 2050; i++) { const a = TAU * i / 2048; SKREE[i] = Math.sin(a) + 0.50 * Math.sin(2 * a + 0.9) + 0.29 * Math.sin(3 * a + 2.1) + 0.24 * Math.sin(4 * a + 0.4) + 0.11 * Math.sin(5 * a + 3) + 0.06 * Math.sin(6 * a + 1); }

// ------------------------------------------------------------------ hits and scraping
// Every hit is a row of short pushes (contacts): the first blow, the rebounds, and dozens of small ones while sheet metal folds. The pushes drive two sets of
// vibrating modes, the rail (thin steel on posts, rings for a second and more) and the shell of the car (damped, a knock), and the body as a whole (thump).
// A rock wall has no modes of its own: it is dull, but it breaks things: grit, plastic, stones that fall. Position, pitch and order are new each time.
// The rail itself: 3 mm steel, four metres between two posts, has a mode every few hertz. Drawn once at the start, three places on the beam; a hit plays them at
// other speeds, so it clangs like sheet steel and never like a bell. High bending waves run ahead of the low ones: the clang falls by a hair.
function drawRail(sr) {
  const r = new Rng(424243), n = 1.7 * sr | 0, clips = {}, data = new Float32Array(3 * (n + 8));
  for (let c = 0; c < 3; c++) {
    const o = c * (n + 8); clips['rail' + c] = { at: o, n };
    for (let f = 95 + 30 * r.u(); f < Math.min(7000, sr * 0.42);) {
      const strong = r.u() < 0.10 ? 2.1 : 1, tau = (0.42 / (1 + Math.pow(f / 1400, 0.95)) + 0.012) * (0.45 + 0.8 * r.u()) * (f < 180 ? 0.6 : 1), w = TAU * f / sr, k = Math.exp(-1 / (tau * sr)), a1 = 2 * k * Math.cos(w), a2 = -k * k, ph = r.u() * TAU, a = strong * Math.sqrt(-2 * Math.log(1e-6 + r.u())) * Math.pow(f / 700, 0.12) / (1 + Math.pow(f / 3600, 3)), i0 = 0.55 / Math.sqrt(f) * (0.3 + r.u()) * sr | 0, m = Math.min(n - i0, tau * 6.5 * sr | 0);
      let y1 = a * Math.sin(ph - w), y2 = a * Math.sin(ph - 2 * w); for (let i = 0; i < m; i++) { const y = a1 * y1 + a2 * y2; data[o + i0 + i] += i < 24 ? y * i / 24 : y; y2 = y1; y1 = y; }
      f += (f < 900 ? 9 : f < 2500 ? 13 : 24) * (0.3 + 1.4 * r.u());
    }
    let e = 0; for (let i = 0; i < 4800; i++) e += data[o + i] ** 2; const g = 0.20 / Math.sqrt(e / 4800); for (let i = 0; i < n; i++) data[o + i] = 0.8 * Math.tanh(data[o + i] * g / 0.8) * (i > n - 2400 ? (n - i) / 2400 : 1);
  }
  return { data, sr, clips };
}
class Modes {
  constructor(sr, n) { this.sr = sr; this.n = n; const z = () => new Float64Array(n); this.a1 = z(); this.a2 = z(); this.g = z(); this.y1 = z(); this.y2 = z(); this.f = z(); this.d = z(); this.h = z(); this.e = 0; }
  tune(r, spread, dull, pf = 1) { // a new place on the metal: other modes answer
    const x = 0.08 + 0.84 * r.u(), k = 1 + spread * r.n(); for (let i = 0; i < this.n; i++) { const w = TAU * clamp(this.f[i] * k * (1 + 0.35 * spread * r.n()) * pf, 20, this.sr * 0.44) / this.sr, R = Math.exp(-1 / (this.d[i] * dull * this.sr)); this.a1[i] = 2 * R * Math.cos(w); this.a2[i] = -R * R; this.g[i] = Math.sin(w) * this.h[i] * (0.18 + Math.abs(Math.sin((i + 1.5) * Math.PI * x))) * (0.6 + 0.8 * r.u()); }
  }
  run(F, out) { // out: added
    let e = 0; for (let m = 0; m < this.n; m++) { const a1 = this.a1[m], a2 = this.a2[m], g = this.g[m]; let y1 = this.y1[m], y2 = this.y2[m]; for (let i = 0; i < B; i++) { const y = g * F[i] + a1 * y1 + a2 * y2; y2 = y1; y1 = y; out[i] += y; } if (Math.abs(y1) + Math.abs(y2) < 1e-9) y1 = y2 = 0; this.y1[m] = y1; this.y2[m] = y2; e += y1 * y1 + y2 * y2; } this.e = e;
  }
}
class Crash {
  constructor(sr) {
    this.sr = sr; const r = this.r = new Rng(31337); this.c = []; for (let i = 0; i < 120; i++) this.c.push({ on: false, t: 0, n: 1, a: 0.001, z: 0.001, R: 0.001, S: 0.001, T: 0.001 }); this.k = 0;
    const L = this.rail = new Modes(sr, 38), S = this.shell = new Modes(sr, 26);
    for (let i = 0; i < 38; i++) { const f = 62 * Math.pow(i + 1, 1.22) * (1 + 0.10 * r.n()); L.f[i] = f; L.d[i] = 0.34 / (1 + Math.pow(f / 1700, 1.1)) * (0.7 + 0.6 * r.u()) * (f < 130 ? 0.5 : 1); L.h[i] = 0.20 * Math.pow(f / 400, 0.45) * (0.5 + r.u()); }      // bending and profile modes between two posts
    for (let i = 0; i < 26; i++) { const f = 78 * Math.pow(i + 1, 1.05) * (1 + 0.12 * r.n()); S.f[i] = f; S.d[i] = (0.030 / (1 + f / 900) + 0.004) * (0.7 + 0.6 * r.u()); S.h[i] = 0.40 * (0.5 + r.u()); }        // doors, wings, sills: painted, filled with foam and wax
    L.tune(r, 0.05, 1); S.tune(r, 0.08, 1); this.FR = new Float32Array(B); this.FS = new Float32Array(B); this.o = new Float32Array(B); this.q = new Float32Array(B); this.lp = 0.0001; this.lp2 = 0.0001; this.pan = 0.001; this.span = 0.001; this.live = 0;
    const b = (t, f, q) => new Biquad(sr, t, f, q); this.gr = [b('bp', 700, 0.6), b('bp', 2300, 0.7)]; this.gA = 0.0001; this.gD = 0.5; this.gN = 1.001; this.gT = 1.001; this.gP = 0.001;   // grit
    this.s = 0.0001; this.sT = 0.001; this.sC = 0.001; this.on = 'rail'; this.post = 0.5; this.rub = b('bp', 900, 0.7); this.rum = b('lp', 160, 0.7); this.grind = b('bp', 1700, 0.8); this.eek = b('bp', 2600, 22); this.eF = 2600.1; this.eA = 0.001; this.eT = 0.001; this.wN = 1.001; this.wT = 1.001; this.wS = 1.001; this.wU = 1.001; this.stick = 0.001; this.sJ = 0.001;
  }
  // one push: delay s, length s, strength, roughness 0..1, share for rail / shell / the whole body
  push(delay, len, a, z, R, S, T) { const q = this.c[this.k]; this.k = (this.k + 1) % 120; q.on = true; q.t = -(delay * this.sr | 0); q.n = Math.max(3, len * this.sr | 0); q.a = a * 1.6 / q.n; q.z = z; q.R = R; q.S = S; q.T = T * q.n * 0.6; this.live = 2.5; }
  hit(kind, p, pan, core, pf) {
    const r = this.r, u = () => r.u(), M = MIX.crash, rail = kind === 'rail', soft = kind === 'ground', AIR = 4, DIR = 6, hard = smooth(0.42, 0.85, p), mid = smooth(0.12, 0.45, p), A = (0.035 + 0.965 * Math.pow(p, 1.05)) * M; this.on = rail ? 'rail' : 'wall'; this.pan = this.pan * 0.2 + pan * 0.8;
    const V = o => core.voice(o), clang = 0.55 + 0.9 * u(), fold = 0.5 + u(), broke = 0.5 + u(), dark = 0.6 + 0.8 * u(); if (rail) this.rail.tune(r, 0.07, 1, pf); this.shell.tune(r, 0.10, 1, pf);
    // the first blow. Steel on steel is short, a car against rock is one long heavy push
    const t0 = (rail ? 0.0075 - 0.005 * p : soft ? 0.012 : 0.011 - 0.005 * p) * (0.8 + 0.5 * u()); this.push(0, t0, A * 1.0, 0.35, rail ? 1.15 : 0, rail ? 0.8 : 1.15, rail ? 0.55 : 0.75);
    V({ tone: (rail ? 58 : 46) + 10 * u(), drop: 0.8, att: 0.003, dec: (rail ? 0.045 : 0.065) + 0.07 * p, gain: (rail ? 0.20 : 0.34) * A * (0.5 + 0.5 * mid), bus: 3 });
    if (p > 0.10) V({ type: 'lp', f: rail ? 300 : 210, att: 0.003, dec: 0.05 + 0.09 * p, gain: (rail ? 0.55 : 1.05) * A * mid, bus: 3 });
    // rebounds: it comes back once or twice, harder hits chatter longer
    let t = 0; for (let i = 0, n = 1 + p * 5 + u() * 2 | 0; i < n; i++) { t += (0.014 + 0.035 * u()) * (1 + i * 0.35); this.push(t, t0 * (0.35 + 0.5 * u()), A * (0.20 + 0.45 * u()) / (1 + i * 0.55), 0.5, rail ? 1 : 0, 0.8, 0.25); }
    if (rail) for (let i = 0, n = 1 + p * 3 | 0; i < n; i++) this.push(0.03 + 0.13 * u(), 0.0012, A * 0.30 * (0.3 + u()), 0.6, 1.2, 0, 0);                                           // bolts and the overlap of two beams slap
    if (p > 0.45 && !soft) { const d = 0.10 + 0.13 * u(), g = A * (0.45 + 0.35 * u()); this.push(d, t0 * 1.5, g, 0.45, rail ? 0.8 : 0, 1, 0.8); V({ tone: 48 + 14 * u(), drop: 0.7, att: 0.004, dec: 0.08, gain: 0.26 * g, delay: d, bus: 3 }); V({ clip: rail ? 'rail' + (u() * 3 | 0) : 'rock' + (u() * 3 | 0), rate: rail ? 0.7 + 0.3 * u() : 0.45 + 0.2 * u(), gain: (rail ? 0.6 : 1.1) * g, att: 0.001, dec: 0.5, lp: 4200, delay: d, pan: pan * 0.5, bus: AIR }); } // the tail swings in after the nose
    // sheet metal folds: many small cracks, a few large, most of them early
    const T = (0.05 + 0.16 * p) * (0.7 + 0.8 * u()), nF = mid * (rail ? 34 : 52) * (0.35 + 0.65 * p) | 0; for (let i = 0; i < nF; i++) { const w = u(), a = Math.pow(1 - w * 0.97, -0.55) - 0.95; this.push(T * Math.pow(u(), 1.4), 0.0003 + 0.0016 * u(), A * 0.085 * fold * Math.min(4, a), 0.9, rail ? 0.35 : 0, 1.6, 0.12); }
    // what breaks and grinds, near the ear
    this.gA = Math.max(this.gA, (rail ? 0.10 : 0.42) * A * broke * (0.25 + 0.75 * mid)); this.gD = Math.exp(-B / this.sr / ((rail ? 0.05 : 0.10) + (rail ? 0.07 : 0.20) * p)); this.gP = pan; this.gr[0].set((rail ? 900 : 560) * (0.85 + 0.3 * u()) * pf, 0.6); this.gr[1].set((rail ? 2600 : 1900) * (0.85 + 0.3 * u()) * pf, 0.7);
    // recordings lie over it: the grain of real metal, stone and glass
    V({ clip: 'plate' + (u() * 3 | 0), rate: 0.60 + 0.35 * u(), gain: 0.62 * A * fold, lp: (1500 + 3600 * p) * dark, pan: pan * 0.6, bus: AIR }); V({ clip: 'punch' + (u() * 2 | 0), rate: 0.62 + 0.25 * u(), gain: 0.42 * A, lp: 900 + 1500 * p, pan: pan * 0.4, bus: DIR });
    if (rail) {
      V({ clip: 'rail' + (u() * 3 | 0), rate: 0.72 + 0.58 * u(), gain: 1.05 * A * clang, att: 0.0006, dec: (0.22 + 1.5 * p) * (0.7 + 0.8 * u()), lp: (1800 + 7000 * p) * dark, pan: pan * 0.8, bus: AIR }); for (let i = 0, n = 1 + 2.6 * p | 0, t = 0; i < n; i++) { t += 0.018 + 0.05 * u(); V({ clip: 'rail' + (u() * 3 | 0), rate: 0.74 + 0.6 * u(), gain: A * clang * (0.25 + 0.65 * u()) / (1 + 0.5 * i), att: 0.001, dec: 0.12 + 1.1 * p * u(), lp: 1500 + 5000 * p, delay: t, pan, bus: AIR }); }
      if (p > 0.15) V({ clip: 'slam', rate: 0.58 + 0.26 * u(), gain: 1.05 * A * mid * broke, lp: (3000 + 3500 * p) * dark, pan, bus: AIR }); V({ clip: 'sheet' + (u() * 3 | 0), rate: 0.55 + 0.3 * u(), gain: 0.60 * A * fold, lp: 5000, delay: 0.008 + 0.02 * u(), pan, bus: AIR }); }
    else {
      V({ clip: 'rock' + (u() * 3 | 0), rate: 0.42 + 0.22 * u(), gain: 1.5 * A * clang, lp: (2200 + 2600 * p) * dark, pan, bus: AIR }); if (p > 0.2) V({ clip: 'rock' + (u() * 3 | 0), rate: 0.7 + 0.4 * u(), gain: 0.8 * A, lp: 4200, delay: 0.02 + 0.05 * u(), pan: pan * 0.7, bus: AIR });
      for (let i = 0, n = 2 + p * 12 | 0; i < n; i++) V({ clip: 'crunch' + (u() * 5 | 0), rate: 0.55 + 0.9 * u(), gain: 0.55 * A * broke * (0.3 + u()), lp: 3000 + 2500 * u(), delay: 0.015 + (0.12 + 0.5 * p) * u() * u(), pan: pan * (0.4 + 0.6 * u()), bus: AIR });
      for (let i = 0, n = mid * (2 + 7 * p) | 0; i < n; i++) V({ clip: u() < 0.5 ? 'rock' + (1 + u() * 2 | 0) : 'crunch' + (u() * 5 | 0), rate: 0.9 + 0.9 * u(), gain: 0.30 * A * u(), lp: 3800, delay: 0.30 + 1.1 * u(), pan: pan * u(), bus: AIR });         // stones come down
    }
    if (p > 0.25 && !soft) for (let i = 0, n = 1 + 4 * p | 0; i < n; i++) V({ type: 'bp', f: 1300 + 2600 * u(), q: 1.4 + 2 * u(), att: 0.0004, dec: 0.004 + 0.012 * u(), gain: (rail ? 0.30 : 0.5) * A * (0.3 + u()), delay: 0.002 + 0.09 * u() * u(), pan: pan * u(), bus: DIR });     // plastic snaps
    if (hard > 0.05 && !soft) { V({ clip: 'glass' + (u() * 3 | 0), rate: 0.72 + 0.3 * u(), gain: 0.20 * hard * M, att: 0.006, dec: 0.6, lp: 5200, delay: 0.03 + 0.05 * u(), pan: pan * 0.8, bus: DIR }); V({ clip: 'fall0', rate: 0.7 + 0.25 * u(), gain: 0.42 * hard * M, lp: 4200, delay: 0.22 + 0.25 * u(), pan, bus: AIR }); }
    for (let i = 0, n = 1 + p * 9 | 0; i < n; i++) V({ clip: u() < 0.55 ? 'soft1' : 'crunch' + (u() * 5 | 0), rate: 0.9 + 1.1 * u(), gain: 0.11 * (0.25 + 0.75 * p) * (0.35 + u()) * M, lp: 2600, delay: 0.05 + (0.3 + 0.8 * p) * u() * u(), pan: r.n() * 0.7, bus: DIR });   // the cabin rattles and settles
  }
  scrape(p, pan, on, v) { this.sT = 0.13; this.s = Math.max(this.s, 0.01); this.sC = (0.30 + 0.70 * Math.pow(p, 0.6)) * 0.36; this.span = pan; if (on === 'rail' || on === 'wall') this.on = on; if (this.on === 'wall') this.sC *= 0.72; this.live = 2.5; }
  render(core, v, dt, pf, AL, AR, BODY, DL, DR) {
    this.sT -= dt; const g0 = this.s, want = this.sT > 0 ? this.sC * smooth(0.5, 6, v) : 0; this.s += (want - g0) * Math.min(1, dt * (want > g0 ? 18 : 8)); const g1 = this.s, sc = g0 > 0.002 || g1 > 0.002; if (!sc && (this.live -= dt) < 0) return;
    const { r, FR, FS: FB, o, q, sr } = this, u = () => r.u(), rail = this.on === 'rail', MS = MIX.scrape; FR.fill(0); FB.fill(0); o.fill(0); q.fill(0); const a = at(r), b = at(r), c = at(r);
    for (const k of this.c) if (k.on) { // pushes that are under way
      for (let i = 0; i < B; i++) { const t = k.t++; if (t < 0) continue; if (t >= k.n) { k.on = false; break; } const y = Math.sin(Math.PI * (t + 0.5) / k.n) * k.a * (1 + k.z * 1.6 * white[a + i]); FR[i] += y * k.R; FB[i] += y * k.S; BODY[i] += y * k.T * 0.5; }
    }
    if (sc) {
      const pan = this.span, near = pan ? pan : 0, V = x => core.voice(x), vn = clamp(v / 22, 0.1, 1.6);
      if (rail) { // steel along steel: it sticks and slips, sings in phrases, and knocks at each post, 4 m apart
        if ((this.post -= dt * v / 4) < 0) { this.post = 0.9 + 0.2 * u(); const k = g1 * MS * (0.6 + 0.8 * u()); this.push(0, 0.003, 0.34 * k, 0.4, 0.9, 1, 0.35); this.push(0.012 + 0.012 * u(), 0.002, 0.16 * k, 0.5, 0.8, 0.6, 0.1); if (u() < 0.8) V({ clip: 'rail' + (u() * 3 | 0), rate: 0.85 + 0.5 * u(), gain: 0.55 * k, att: 0.002, dec: 0.13, lp: 3800, pan, bus: 4 }); if (u() < 0.6) V({ clip: 'plate' + (u() * 3 | 0), rate: 0.7 + 0.35 * u(), gain: 0.42 * k, lp: 3400, dec: 0.12, pan, bus: 4 }); if (u() < 0.35) this.rail.tune(r, 0.05, 0.8, pf); }
        if (u() < dt * 16) V({ clip: 'rail' + (u() * 3 | 0), rate: 0.7 + 0.8 * u(), gain: 0.34 * g1 * MS * (0.2 + u() * u()), att: 0.012, dec: 0.12, lp: 4200, pan, bus: 4 }); if (u() < dt * 7) V({ clip: 'sheet' + (u() * 3 | 0), rate: 0.45 + 0.4 * u(), gain: 0.36 * g1 * MS, att: 0.03, dec: 0.16, lp: 4600, pan, bus: 4 });
        if (u() < dt * 7) { this.eT = u() < 0.45 ? 0.25 + u() : 0; this.eF = 1700 + 2300 * u(); }
      } else { // paint, plastic and steel over rock: a low roar whose grain is the roughness of the stone going past
        this.eT = 0; if (u() < dt * (8 + 16 * vn)) V({ clip: u() < 0.7 ? 'crunch' + (u() * 5 | 0) : 'rock' + (u() * 3 | 0), rate: 0.5 + 0.8 * u(), gain: 0.55 * g1 * MS * (0.2 + u() * u()), lp: 3600, dec: 0.14, pan: near * (0.5 + 0.5 * u()), bus: 4 });
        if (u() < dt * (3 + 6 * vn)) this.push(0, 0.004 + 0.004 * u(), 0.30 * g1 * MS * (0.2 + u() * u()), 0.8, 0, 1.3, 0.5);
      }
      this.eA += (this.eT - this.eA) * Math.min(1, dt * 14); this.eek.set(this.eF * (0.97 + 0.06 * u()) * pf, 24); this.rub.set((620 + 420 * vn) * pf * (0.9 + 0.2 * u()), 0.7); this.grind.set((1500 + 900 * vn) * pf * (0.9 + 0.2 * u()), 0.8); this.rum.set((110 + 90 * vn) * pf, 0.7);
      const fast = (rail ? 55 + 130 * vn : 90 + 260 * vn) / sr, slow = (3 + 7 * vn) / sr, gl = 1 - Math.max(0, near), gr = 1 + Math.min(0, near);
      for (let i = 0; i < B; i++) {
        if (r.u() < fast) { const x = r.u(); this.wT = 0.12 + 1.9 * x * x * x; } if (r.u() < slow) this.wU = 0.45 + 1.1 * r.u(); this.wN += (this.wT - this.wN) * (rail ? 0.05 : 0.03); this.wS += (this.wU - this.wS) * 0.0012;
        const g = (g0 + (g1 - g0) * i / B) * MS * this.wS, w = this.wN * g, x = white[b + i], y = white[c + i];
        if (rail) { FR[i] += x * w * 0.0035; FB[i] += x * w * 0.022; const m = this.rub.run(x * w) * 0.42 + this.grind.run(y * w) * 0.34 + this.eek.run(x * w) * 1.9 * this.eA; AL[i] += m * gl; AR[i] += m * gr; BODY[i] += this.rum.run(x * w) * 0.8; }
        else { FB[i] += x * w * 0.055; const m = this.rub.run(x * w) * 0.95 + this.grind.run(y * w) * 0.55 * this.wN; AL[i] += m * gl; AR[i] += m * gr; BODY[i] += this.rum.run(x * w) * 2.6; }
      }
    }
    if (this.gA > 1e-5) { // grit and splinters: grains, not hiss
      const d = Math.pow(this.gD, pf), gl = 1 - 0.7 * Math.max(0, this.gP), gr = 1 + 0.7 * Math.min(0, this.gP), e0 = this.gA, e1 = this.gA = e0 * d; for (let i = 0; i < B; i++) { if (r.u() < 520 / sr) { const x = r.u(); this.gT = 3.2 * x * x * x; } this.gN += (this.gT - this.gN) * 0.06; const x = white[b + 60 + (i & 63)] * this.gN * (e0 + (e1 - e0) * i / B), m = this.gr[0].run(white[c + i] * this.gN * (e0 + (e1 - e0) * i / B)) * 1.5 + this.gr[1].run(x) * 1.2; AL[i] += m * gl; AR[i] += m * gr; }
    } else this.gA = 0;
    this.rail.run(FR, o); this.shell.run(FB, q); const lp = pole(600 * pf, sr), P = sc ? this.span : this.pan, gl = 1 - 0.95 * Math.max(0, P), gr = 1 + 0.95 * Math.min(0, P);
    for (let i = 0; i < B; i++) { const R = o[i], S = q[i]; this.lp += (S - this.lp) * lp; AL[i] += (R * 1.0 + S * 0.55) * gl; AR[i] += (R * 1.0 + S * 0.55) * gr; BODY[i] += this.lp * 0.9 + R * 0.12; DL[i] += (R * 0.055 + this.lp * 0.10) * gl; DR[i] += (R * 0.055 + this.lp * 0.10) * gr; }
    if (this.rail.e + this.shell.e > 1e-9) this.live = Math.max(this.live, 0.3);
  }
}

// ------------------------------------------------------------------ cloudburst
// Heavy rain as it sounds under a car roof, drawn drop by drop once at the start and then played like the recordings (Stream).
// Sizes follow Marshall-Palmer for 100 mm/h, falling speed Atlas; the push of a drop goes with (size * speed)^2, so a few big ones carry the drumming.
// pour: the whole roof, 2000 drops a second. patter: only big drops, countable. glass: windscreen, near and bright.
function drawRain(sr) {
  const r = new Rng(60611), S = { pour: 5, patter: 5, glass: 4 }, clips = {}; let n = 0; for (const k in S) { clips[k] = { at: n, n: S[k] * sr | 0 }; n += (S[k] * sr | 0) + 8; }
  const data = new Float32Array(n), mode = (o, len, at, f, Q, a) => { // one damped mode from rest; wraps around, so the end meets the start. Q 3..7: damped steel and laminated glass knock, they do not ring
    const tau = Q / (Math.PI * f), w = TAU * Math.min(f, sr * 0.4) / sr, R = Math.exp(-1 / (tau * sr)), c = 2 * R * Math.cos(w), q = R * R, m = tau * sr * Math.min(6, Math.log(1 + Math.abs(a) * 900)) | 0; let y1 = a * Math.sin(w), y2 = 0, j = at;
    for (let i = 0; i < m; i++) { data[o + j] += y1; const y = c * y1 - q * y2; y2 = y1; y1 = y; if (++j >= len) j = 0; } };
  const drop = (min, mean) => { const d = Math.min(5.5, min - mean * Math.log(1e-6 + r.u())), v = 9.65 - 10.3 * Math.exp(-0.6 * d); return (d * v) ** 2 / 2500; }, lg = (a, b) => a * Math.pow(b / a, r.u());
  for (const [k, rate, min, mean] of [['pour', 2000, 1.0, 0.64], ['patter', 70, 2.6, 0.8], ['glass', 230, 1.2, 0.8]]) {
    const { at: o, n: len } = clips[k];
    for (let i = 0, m = rate * S[k]; i < m; i++) {
      const a = drop(min, mean) ** (k === 'pour' ? 0.72 : k === 'glass' ? 0.55 : 0.8) * (0.6 + 0.8 * r.u()), t = r.u() * len | 0;
      if (k === 'glass') { const q = 2 + 2.4 * r.u(); mode(o, len, t, lg(330, 700), 3.5, a * 0.5); mode(o, len, t, lg(850, 2300), q, a * 1.3); mode(o, len, t, lg(2400, 6200), q, a * 1.5); continue; }
      if (a > 0.12) mode(o, len, t, lg(72, 125), 5 + 3 * r.u(), a * 0.32);                      // the panel as a whole
      mode(o, len, t, lg(135, 430), 3.5 + 3 * r.u(), a * 0.66); mode(o, len, t, lg(430, 1250), 3 + 2.5 * r.u(), a * 0.86); // its fields between the bows, through the headliner
      if (a > 0.03) mode(o, len, t, lg(1500, 3800), 2 + 1.5 * r.u(), a * 0.6);
    }
    let e = 0; for (let i = 0; i < len; i++) e += data[o + i] ** 2; const g = (k === 'glass' ? 0.042 : 0.093) / Math.sqrt(e / len); // peaks as in the recordings from parked cars: 12..15 dB over the mean
    for (let i = 0; i < len; i++) data[o + i] = 0.45 * Math.tanh(data[o + i] * g / 0.45); for (let i = 0; i < 8; i++) data[o + len + i] = data[o + i];
  }
  return { data, sr, clips };
}

// ------------------------------------------------------------------ thunder
// Every strike is a new crooked channel in space, 40..150 m between its bends, thousands of short pieces that all bang at once.
// Each piece sends an N-shaped shock; when it arrives is the distance, how loud is 1/r and the angle (a piece seen from the side is loud,
// one seen from its end is weak). Claps, peals and the rolling tail follow from that; nothing is an envelope. Near the car the first
// metres tear and crack, far away the air and the hills leave only the low part.
const TH_OUT = 1.22, TN = 4096, TM = TN - 1, TMAX = 4000, SND = 343;
class Thunder {
  constructor(sr) {
    this.sr = sr; this.st = []; this.sl = []; for (let i = 0; i < 6; i++) { this.st.push(new Float32Array(TN)); this.sl.push(new Float32Array(TN)); } // bright mid dull, left right: steps and slopes of the shocks
    this.y = new Float64Array(6); this.g = new Float64Array(6); this.a = new Float64Array(6); this.b = new Float64Array(6); this.c = new Float64Array(2); this.d = new Float64Array(4); this.w = 0; this.idle = 1; this.rest = 0; this.e = 1e-9; this.lim = 1.0001; this.top = 0.001; this.sl0 = 0.0001; this.sr0 = 0.0001;
    this.val = [0.1132, 0.1493, 0.1971, 0.2413].map(t => new Delay(t * sr | 0)); // the valley: four long ways back and forth, about 1.5 s
   
    this.slot = []; for (let i = 0; i < 6; i++) this.slot.push({ on: false, top: 0.001, t: 0.001, n: 0, i: 0, key: new Float64Array(TMAX), at: new Float32Array(TMAX), amp: new Float32Array(TMAX), len: new Float32Array(TMAX), pan: new Float32Array(TMAX), r: new Float32Array(TMAX) });
  }
  strike(e, r) {
    let q = this.slot[0]; for (const s of this.slot) { if (!s.on) { q = s; break; } if (s.t > q.t) q = s; }
    const D = clamp(e.dist ?? 2000, 40, 12000), P = clamp(e.power ?? 0.7, 0, 1), near = smooth(900, 500, D), az = clamp(e.pan ?? 0, -1, 1) * 1.35, u = () => r.u(), tail = (near > 0.5 ? 4.6 + 2.8 * u() : 6.6 + 4.6 * u()), rMax = D + SND * tail;
    let n = 0; const put = (t, a, T, pan, rr) => { if (n >= TMAX || t < 0 || a < 1e-4) return; q.at[n] = t; q.amp[n] = r.u() < 0.5 ? a : -a * 0.8; q.len[n] = T; q.pan[n] = clamp(pan, -1, 1); q.r[n] = rr; n++; };
    const pre = near * (0.07 + 0.13 * u()), strokes = near > 0.1 ? 1 + (u() * 3.2 | 0) : 1, so = [0], sa = [1], swell = 0.6 + 1.3 * u(); for (let i = 1; i < strokes; i++) { so.push(so[i - 1] + 0.036 + 0.06 * u()); sa.push(0.35 + 0.5 * u()); }
    // walk along the channel: from the ground up, then through the cloud away from the car
    const walk = (x, y, z, dx, dy, dz, gain, top, max) => {
      const bx = u() * 2 - 1, bz = 0.35 + u(); let made = 0;
      while (made < max && n < TMAX - 40) {
        const L = 40 + 110 * u() * u() + 25 * u(), up = y < top ? 0.95 : 0.04; let ax = dx * 0.35 + r.n() * 0.75 + (y < top ? 0 : bx * 0.8), ay = dy * 0.35 + r.n() * 0.45 + up, bz2 = dz * 0.35 + r.n() * 0.75 + (y < top ? 0.10 : bz);
        const k = 1 / Math.hypot(ax, ay, bz2); dx = ax * k; dy = ay * k; dz = bz2 * k; if (y + dy * L < 5) dy = Math.abs(dy);
        const r0 = Math.hypot(x, y, z), side = Math.asin(Math.min(1, Math.abs(dx * x + dy * y + dz * z) / r0)), dir = Math.exp(-((side / 0.55) ** 2)) + 0.05, step = r0 < 700 ? 4 : 6.5, loud = gain * dir * (0.55 + 0.9 * u());
        for (let s = step * u(); s < L; s += step * (0.5 + u())) {
          const px = x + dx * s + r.n() * 3, py = y + dy * s + r.n() * 2, pz = z + dz * s + r.n() * 3, rr = Math.hypot(px, py, pz), t = (rr - D) / SND, h = u(); if (rr > rMax || t < 0 && near < 0.5) continue;
          const T = (1.2 + 1.9 * u()) * (1 + rr / 7000) / SND, a = loud * (0.35 + 1.3 * h * h) * Math.pow(D / rr, 0.62) * (near + (1 - near) * (0.06 + 0.94 * smooth(0, D * 0.32 + 200, py))), // from afar the ground part is bent away upwards: the roll swells out of nothing
            fade = smooth(rMax, D + (rMax - D) * 0.55, rr), pa = Math.sin(Math.atan2(px, pz)), tt = pre + Math.max(0, t);
          put(tt, a * fade, T, pa, rr); if (t < 0.45) for (let i = 1; i < strokes; i++) put(tt + so[i], a * sa[i], T, pa, rr);
          if (dir > 0.3 && u() < 0.30) put(tt + 0.25 + 2.1 * u(), a * fade * (0.18 + 0.25 * u()), T * 1.5, r.n(), rr + 1200 + 900 * u());  // back from the slopes
        }
        x += dx * L; y += dy * L; z += dz * L; if (Math.hypot(x, y, z) > rMax) break; made++;
      }
      return [x, y, z];
    };
    const X = D * Math.sin(az), Z = D * Math.cos(az), top = 1300 + 1900 * u(); walk(X, 0, Z, 0, 1, 0, 1, top, 90);
    for (let i = 0, m = 2 + u() * 4 | 0; i < m; i++) { const h = 60 + 700 * u() * (0.4 + D / 1500); walk(X + r.n() * h * 0.3, h, Z + r.n() * h * 0.2, r.n(), -0.6 * u(), r.n(), 0.30 + 0.25 * u(), 0, 3 + u() * 6 | 0); }
    if (near > 0.05) { // the air tears: leaders near the ground, dense small clicks that end in the crack
      const m = 110 + 110 * u() | 0; for (let i = 0; i < m; i++) { const x = Math.sqrt(u()); put(pre * x, near * (0.08 + 0.55 * x * x * u()), 0.0003 + 0.0009 * u(), Math.sin(az) + r.n() * 0.4, 120); }
      for (let i = 0, k = 3 + u() * 4 | 0; i < k; i++) put(pre + 0.022 * i * u(), near * (0.9 + 0.9 * u()), 0.004 + 0.006 * u(), Math.sin(az) + r.n() * 0.25, D * 0.7);
      for (let i = 0; i < 260; i++) { const x = u(); put(pre + 0.01 + 0.9 * x * x * x, near * 0.75 * u() * (1 - x), 0.0004 + 0.0018 * u(), Math.sin(az) + r.n() * 0.7, 250); }
    }
    // the ear and the hills even out what the bare geometry leaves: weak stretches are lifted by a third of their distance (dB) to the loudest
    const W = 0.05, en = new Float64Array(400), sum = () => { en.fill(0); for (let i = 0; i < n; i++) en[Math.min(399, q.at[i] / W | 0)] += q.amp[i] ** 2 * q.len[i] * this.share(q.r[i]); };
    sum(); { const sm = new Float64Array(400); let top = 1e-12; for (let i = 0; i < 400; i++) { let e = 0; for (let k = -6; k <= 6; k++) e += en[clamp(i + k, 0, 399)] / 13; sm[i] = e; top = Math.max(top, e); } for (let i = 0; i < n; i++) q.amp[i] *= Math.min(5, Math.pow(top / Math.max(1e-12, sm[Math.min(399, q.at[i] / W | 0)]), 0.08 + 0.18 * near)) * (near + (1 - near) * (0.02 + 0.98 * smooth(-0.1, swell, q.at[i]))); } sum();
    // loudest 0.1 s (far: half a second) = 1; the level over the bed comes from distance and power
    let mx = 1e-12; const wn = near > 0.5 ? 2 : 10; for (let i = 0; i < 400 - wn; i++) { let e = 0; for (let k = 0; k < wn; k++) e += en[i + k]; mx = Math.max(mx, e); }
    q.top = MIX.thunderTop + curve([[60, 0], [450, -0.5], [700, -2.5], [950, -6], [1500, -6.8], [3000, -8], [6000, -9.5], [12000, -13]], D) + 6 * (P - 1); q.gain = Math.sqrt(3 * W * wn / mx) * Math.pow(10, q.top / 20);
    for (let i = 0; i < n; i++) q.key[i] = Math.round(q.at[i] * 48000) * TMAX + i; q.key.subarray(0, n).sort();
    q.n = n; q.i = 0; q.t = -(e.delay ?? D / SND); q.on = true;
  }
  share(r) { return 0.35 + 0.65 * Math.exp(-r / 2500); } // rough part of the energy that is left of a shock after the filters below
  // one block; bed = rms of everything else, pf = pitch factor of slow motion
  render(bed, pf, AL, AR, BODY, DL, DR) {
    const sr = this.sr, dt = B / sr * pf, w0 = this.w; this.w = (w0 + B) & TM; let any = false, top = -30;
    for (const q of this.slot) if (q.on) {
      const t0 = q.t; q.t += dt; if (q.t < 0) continue; any = true; top = Math.max(top, q.top);
      while (q.i < q.n) {
        const j = q.key[q.i] % TMAX, t = q.at[j]; if (t >= q.t) break; q.i++;
        const len = Math.max(6, Math.min(TN - 2 * B, q.len[j] / pf * sr | 0)), at = (w0 + (clamp((t - t0) / dt, 0, 0.999) * B | 0)) & TM, end = (at + len) & TM, R = q.r[j], A = q.amp[j] * q.gain * bed;
        const wb = Math.exp(-R / 420), wd = 1 - Math.exp(-R / 1500), wm = Math.max(0, 0.95 - wb * 0.8 - wd * 0.80), pl = 1 - Math.max(0, q.pan[j]) * 0.92, pr = 1 + Math.min(0, q.pan[j]) * 0.92;
        for (let c = 0; c < 6; c++) { const a = A * (c < 2 ? wb : c < 4 ? wm : wd) * (c & 1 ? pr : pl), s = this.st[c], g = this.sl[c]; if (Math.abs(a) < 1e-7) continue; s[at] += a; g[at] -= 2 * a / len; g[end] += 2 * a / len; s[end] += a; }
      }
      if (q.i >= q.n) q.on = false;
    }
    if (any) { this.rest = 1.8; this.top = top; } else if ((this.rest -= dt) < 0) { if (!this.idle) { for (let c = 0; c < 6; c++) { this.st[c].fill(0); this.sl[c].fill(0); this.y[c] = this.g[c] = this.a[c] = this.b[c] = 0; } this.c.fill(0); this.d.fill(0); for (const v of this.val) v.b.fill(0); this.e = 1e-9; this.idle = 1; } return; }
    this.idle = 0; const { y, g, a, b, c: lo, d, st, sl, val } = this, kb = pole(6500 * pf, sr), km = pole(760 * pf, sr), kd = pole(320 * pf, sr), ks = pole(700 * pf, sr), kv = pole(560, sr), G0 = this.lim; let e = 0;
    // governor: whatever piles up, the thunder stays a fixed step over the bed
    const cap = bed / TH_OUT * Math.pow(10, (this.top + 1.5) / 20), now = Math.sqrt(this.e); this.lim += (Math.min(1, cap / now) - this.lim) * (cap < now * this.lim ? 0.6 : 0.02); const G1 = this.lim, soft = cap * (this.top > MIX.thunderTop - 4 ? 3.2 : 2.0), kx = pole(170 * pf, sr), leak = 1 - pole(34, sr);
    for (let i = 0; i < B; i++) {
      const p = (w0 + i) & TM, G = (G0 + (G1 - G0) * i / B) * MIX.thunder;
      for (let c = 0; c < 6; c++) { const s = st[c], h = sl[c], k = c < 2 ? kb : c < 4 ? km : kd; g[c] += h[p]; y[c] = y[c] * leak + s[p] + g[c]; s[p] = 0; h[p] = 0; a[c] += (y[c] - a[c]) * k; b[c] += (a[c] - b[c]) * k; }
      lo[0] += (b[0] - lo[0]) * ks; lo[1] += (b[1] - lo[1]) * ks; // steep fronts: the crack is mostly what lies above
      for (let k = 0; k < 4; k++) d[k] += (val[k].read() - d[k]) * kv;
      const il = lo[0] * 0.35 + b[2] + b[4], ir = lo[1] * 0.35 + b[3] + b[5], h0 = d[0] + d[1], h1 = d[0] - d[1], h2 = d[2] + d[3], h3 = d[2] - d[3];
      val[0].write(il + 0.29 * (h0 + h2)); val[1].write(ir + 0.29 * (h1 + h3)); val[2].write(il + 0.29 * (h0 - h2)); val[3].write(ir + 0.29 * (h1 - h3));
      const rl = (d[0] + d[2]) * 0.5, rr = (d[1] + d[3]) * 0.5, h5 = (b[0] - lo[0]) * 11, h6 = (b[1] - lo[1]) * 11, l = lo[0] + h5 + b[2] * 2.4 + b[4] + rl, q = lo[1] + h6 + b[3] * 2.4 + b[5] + rr;
      e += l * l + q * q; let L = l * G, R = q * G; const sat = soft / (soft + Math.max(Math.abs(L), Math.abs(R))) * 1.3; L *= sat; R *= sat; // the loudest fronts are pressed together: dense, not spiky
      this.sl0 += (L - this.sl0) * kx; this.sr0 += (R - this.sr0) * kx; const u = this.sl0, v = this.sr0; AL[i] += L - u * 0.8; AR[i] += R - v * 0.8; BODY[i] += (u + v) * 0.5; DL[i] += u * 0.22 + h5 * G * sat * 0.16; DR[i] += v * 0.22 + h6 * G * sat * 0.16; // the low part comes through the shell, the rest through glass and doors
    }
    this.e += (e / B / 2 - this.e) * 0.25;
  }
}

// ------------------------------------------------------------------ everything together
export class SoundCore {
  constructor(sr) {
    this.sr = sr; const r = this.r = new Rng(4242);
    this.p = new Float32Array(P.N); this.p[P.rpm] = 750; this.p[P.rain] = 0.7; this.p[P.slow] = 1; this.p[P.wiper] = -1; this.p[P.storm] = this.p[P.fog] = 0; for (let i = 0; i < 4; i++) { this.p[P.W0 + i * P.WN + 1] = 4000; this.p[P.W0 + i * P.WN + 2] = 0.4; }
    this.eng = new Engine(sr); this.cab = new Cabin(sr); this.bank = null;
    this.bus = []; for (let i = 0; i < 8; i++) this.bus.push(new Float32Array(B)); // XA XB BAY BODY AL AR DL DR
    this.cl = new Float32Array(B); this.cr = new Float32Array(B); this.oL = new Float32Array(B); this.oR = new Float32Array(B); this.rd = B; this.stale = 0.001;
    this.ty = [new Tyre(sr, 11, 0), new Tyre(sr, 23, 0), new Tyre(sr, 37, 1), new Tyre(sr, 51, 1)];
    this.voices = []; for (let i = 0; i < 64; i++) this.voices.push(new Voice(sr, 1000 + i * 7919));
    this.rainS = [new Stream(5, ['roofA', 'roofB'], 1.1, 2.3, 0.35), new Stream(6, ['roofA', 'roofB'], 1.1, 2.3, 0.35), new Stream(7, ['roofC', 'roofB'], 1.1, 2.3, 0.35), new Stream(8, ['roofC', 'roofA'], 1.1, 2.3, 0.35)];
    this.outS = [new Stream(15, ['rainOut'], 1, 2, 0.4), new Stream(16, ['rainOut'], 1, 2, 0.4)]; this.wetB = drawRain(sr); const st = (n, names) => new Stream(n, names, 0.9, 2.1, 0.3); this.pourS = [st(61, ['pour']), st(62, ['pour'])]; this.patS = [st(63, ['patter']), st(64, ['patter'])]; this.glsS = [st(65, ['glass']), st(66, ['glass'])];
    this.th = new Thunder(sr); this.bed = 0.03; this.storm = 0.001; this.fog = 0.001; this.gust = 0.601; this.gustT = 0.6; this.gustN = 0.001; this.gsd = 0.001; this.gsdT = 0.001; this.rduck = 1.001; this.fogG = 1.001; this.roadS = [new Stream(25, ['road'], 1.2, 2.4, 0.4), new Stream(26, ['road'], 1.2, 2.4, 0.4)];
    this.v = 0.001; this.rain = 0.5; this.open = 0.001; this.pf = 1.001; this.drv = 1.001; this.slide = 0.001; this.dk = 1.001; this.foot = 0.001; this.calm = 0.001;
    // road and wind
    this.br = 0.001; this.brL = new Biquad(sr, 'lp', 150, 0.7); this.cav = new Biquad(sr, 'bp', 216, 5); this.hop = 1.001; this.hopT = 1.001; this.pat = 1.001; this.patT = 1.001; this.crack = 1.001;
    const two = (t, f, q) => [new Biquad(sr, t, f, q), new Biquad(sr, t, f, q)];
    this.hh = two('hp', 380, 0.6); this.hl = two('lp', 1500, 0.6); this.wh = two('hp', 1300, 0.6); this.wl = two('lp', 5200, 0.6); this.sp = two('bp', 620, 0.55); this.sG = [1.001, 1.001]; this.sT = [1.001, 1.001];
    this.wdL = two('lp', 260, 0.6); this.wdH = two('hp', 42, 0.7); this.wdP = two('bp', 640, 0.7); this.gu = [1.001, 1.001]; this.guT = [1.001, 1.001]; this.guN = [0.001, 0.001]; this.lvR = 0.001; this.lvH = 0.001; this.lvW = 0.001; this.lvWi = 0.001; this.lvS = [0.001, 0.001];
    // rain drops that hit near the head
    this.drops = []; for (let i = 0; i < 12; i++) this.drops.push({ y1: 0.0001, y2: 0.0001, a1: 0.1, a2: 0.1, n: 0, gl: 0.1, gr: 0.1 });
    // wiper
    this.wp = -1.001; this.wAge = 0.001; this.wV = 0.001; this.wVt = 0.001; this.wDir = 0; this.wPh = 0.001; this.wN = new Biquad(sr, 'bp', 900, 0.9); this.wM = new Biquad(sr, 'lp', 420, 0.8);
    this.cr0 = new Crash(sr); this.own = drawRail(sr);
    this.absT = 0.001;
    // master
    this.hp = [new Biquad(sr, 'hp', 27, 0.7), new Biquad(sr, 'hp', 27, 0.7)]; this.slL = [new Biquad(sr, 'lp', 16000, 0.6), new Biquad(sr, 'lp', 16000, 0.6)]; this.pk = [new Biquad(sr, 'pk', 3200, 0.7, -2.5), new Biquad(sr, 'pk', 3200, 0.7, -2.5)];
    this.dryL = [0.001, 0.001]; this.xL = 0.001; this.xR = 0.001; this.ecL = 0.001; this.ecR = 0.001; this.gnd = [new Delay(0.0021 * sr | 0), new Delay(0.0025 * sr | 0)]; this.echo = [new Delay(0.131 * sr | 0), new Delay(0.227 * sr | 0), new Delay(0.163 * sr | 0)]; this.rms = 0.0001; this.cg = 1.001; this.look = [new Delay(96), new Delay(96)]; this.env = 0.001; this.hold = 0; this.lg = 1.001; this.fade = 0.0001; this.eg = 1.001;
  }
  set(p) { this.p.set(p); this.stale = 0; }
  // data: Float32Array sprite, clips: name -> [start s, length s] counted from the sync click
  loadBank(data, sr, clips) {
    let k = 0, m = 0; for (let i = 0, n = sr * 0.17 | 0; i < n; i++) { const a = Math.abs(data[i]); if (a > m) { m = a; k = i; } }
    const c = {}; for (const n in clips) { const a = k + Math.round(clips[n][0] * sr), l = Math.round(clips[n][1] * sr); c[n] = { at: a, n: Math.min(l, data.length - a - 2) }; }
    this.bank = { data, sr, clips: c };
  }
  loadEngine(data, sr, runs) { this.eng.rec = new Recorded(data, sr, runs, 77); }
  voice(o) {
    let v = null; for (const q of this.voices) if (!q.on) { v = q; break; }
    if (!v) { v = this.voices[0]; for (const q of this.voices) if (q.t / q.dec > v.t / v.dec) v = q; }
    const own = o.clip && this.own.clips[o.clip] ? this.own : null, c = own ? own.clips[o.clip] : o.clip ? this.bank && this.bank.clips[o.clip] : null; v.src = own; if (o.clip && !c) return;
    v.clip = c; v.t = -(o.delay || 0); v.p = 1; v.l = 0; v.k = pole(o.lp || 16000, this.sr); v.ph = 0; v.tone = o.tone || 0; v.drop = o.drop || 0; v.att = o.att || 0.001; v.dec = o.dec || 3; v.gain = o.gain; v.rate = o.rate || 1; v.pan = o.pan || 0; v.bus = o.bus; v.grain = o.grain || 0; v.gr = 1;
    if (!c && !v.tone) { v.f.type = o.type || 'lp'; v.f.set(o.f, o.q || 0.7); v.f.z1 = v.f.z2 = 0; } v.on = true;
  }
  event(e) {
    const r = this.r, p = clamp(e.power ?? 0.5, 0, 1), pan = e.side === 'left' ? -0.75 : e.side === 'right' ? 0.75 : 0, BODY = 3, AIR = 4, DIR = 6, u = () => r.u();
    switch (e.type) {
      case 'start': this.eng.start(e.short); this.voice({ clip: 'soft0', rate: 0.8, gain: 0.10 * MIX.starter, lp: 900, bus: DIR }); break;
      case 'bov': this.eng.blowOff(p); break;
      case 'shift': {
        const g = (0.35 + 0.65 * p) * MIX.shift;
        this.voice({ tone: 58 + u() * 8, drop: 0.5, att: 0.004, dec: 0.045, gain: 0.11 * g, delay: 0.03, bus: BODY });
        this.voice({ clip: 'soft1', rate: 0.75 + 0.1 * u(), gain: 0.07 * g, lp: 700, delay: 0.035, bus: DIR });
        this.eng.shift(e.up, p); break; }
      case 'splash': {
        const g = (0.3 + 0.7 * p) * 0.30 * MIX.splash;
        this.voice({ tone: 54 + u() * 16, drop: 0.5, att: 0.008, dec: 0.075, gain: 0.34 * g, bus: BODY });
        this.voice({ type: 'lp', f: 260, att: 0.008, dec: 0.10 + 0.06 * p, gain: 0.55 * g, bus: BODY });
        this.voice({ type: 'bp', f: 640 + u() * 260, q: 0.5, att: 0.02, dec: 0.15 + 0.16 * p, gain: 0.85 * g, grain: 420, pan, bus: AIR });
        this.voice({ clip: 'splash' + (u() * 5 | 0), rate: 0.45 + 0.2 * u(), gain: 0.95 * g, att: 0.01, dec: 0.55, lp: 5200, delay: 0.015, pan, bus: AIR });
        this.voice({ clip: 'splash' + (u() * 5 | 0), rate: 0.62 + 0.2 * u(), gain: 0.5 * g, att: 0.02, dec: 0.4, lp: 5200, delay: 0.09 + 0.05 * u(), pan: pan * 0.6, bus: AIR }); break; }
      case 'thunder': this.th.strike(e, r); break;
      case 'thud': {
        const g = p * 0.5 * MIX.body;
        this.voice({ tone: 44 + u() * 16, drop: 0.35, att: 0.007, dec: 0.055, gain: 0.30 * g, bus: BODY });
        this.voice({ type: 'lp', f: 190, att: 0.004, dec: 0.04, gain: 0.5 * g, bus: BODY });
        this.voice({ clip: u() < 0.5 ? 'soft0' : 'punch1', rate: 0.8 + 0.25 * u(), gain: 0.16 * g, lp: 1100, pan: pan * 0.5, bus: AIR }); break; }
      case 'crash': if (e.kind === 'scrape') this.cr0.scrape(p, pan, e.on, this.v); else this.cr0.hit(e.kind, p, pan, this, this.pf); break;
    }
  }

  render(L, R) { // any length; computed in blocks of 128
    for (let i = 0, n = L.length; i < n; i++) { if (this.rd >= B) { this.block(); this.rd = 0; } L[i] = this.oL[this.rd]; R[i] = this.oR[this.rd++]; }
  }
  block() {
    const sr = this.sr, dt = B / sr, r = this.r, p = this.p, M = MIX, bus = this.bus, bank = this.bank, eng = this.eng, k = q => Math.min(1, dt * q);
    for (const b of bus) b.fill(0);
    if ((this.stale += dt) > 0.7) p[P.paused] = 1; // the game stopped sending: fall quiet
    const [XA, XB, BAY, BODY, AL, AR, DL, DR] = bus;
    const v = this.v += (p[P.speed] - this.v) * k(9), vn = v / 22.2, rain = this.rain += (p[P.rain] - this.rain) * k(1.5), open = this.open += (p[P.open] - this.open) * k(12);
    this.drv += ((p[P.paused] > 0.5 ? 0 : 1) - this.drv) * k(p[P.paused] > 0.5 ? 7 : 12);
    const slowT = 1 - 0.42 * smooth(0.95, 0.3, p[P.slow]); this.pf += (slowT - this.pf) * k(7); const pf = this.pf, rate = pf;
    const storm = this.storm += (clamp(p[P.storm], 0, 1) - this.storm) * k(2), fog = this.fog += (clamp(p[P.fog], 0, 1) * (1 - 0.75 * storm) - this.fog) * k(1.2);
    // gusts: slow, uneven, from changing sides; they push the wind and throw the rain in sheets
    if ((this.gustN -= dt) < 0) { const u = r.u(); this.gustN = 0.5 + 2.6 * r.u(); this.gustT = u < 0.3 ? 1.1 + 0.5 * r.u() : 0.25 + 0.65 * r.u(); this.gsdT = r.n(); }
    const gust = this.gust += (this.gustT - this.gust) * k(this.gustT > this.gust ? 1.7 : 0.9); this.gsd += (this.gsdT - this.gsd) * k(0.8); const rd0 = 1 - M.duckRain * storm * Math.max(clamp(p[P.throttle] * p[P.load], 0, 1) * smooth(1500, 3500, eng.rpm) * 0.85, this.slide); this.rduck += (rd0 - this.rduck) * k(rd0 < this.rduck ? 7 : 2.5);
    // steady driving: after some seconds the drone steps back, the first move of the foot brings it back
    const still = Math.abs(p[P.throttle] - this.foot) < 0.06 && p[P.load] < 0.4 && this.slide < 0.05 && v > 8; this.foot += (p[P.throttle] - this.foot) * k(1.5); this.calm += ((still ? 1 : 0) - this.calm) * k(still ? 0.22 : 3);
    eng.calm = this.calm; eng.render(p, dt, pf, XA, XB, BAY, AL, AR, DL, DR, BODY);

    // ---- rolling
    let slide = 0, wet = 0, sheet = 0, loose = 0, hydro = 0;
    for (let i = 0; i < 4; i++) { const t = this.ty[i]; t.control(p, P.W0 + i * P.WN, dt); wet += clamp(t.w / 0.9, 0, 1) / 4; sheet += clamp((t.w - 1.2) / 3.5, 0, 1) / 4; hydro += t.hy / 4; loose += clamp(t.gv + t.gs * 0.4, 0, 1) / 4; slide += smooth(1.8, 8, t.s) * clamp(t.ld, 0, 1.2) * (t.rear ? 0.34 : 0.22); }
    this.slide += (clamp(slide, 0, 1) - this.slide) * k(slide > this.slide ? 14 : 5);
    if ((this.crack -= dt * v) < 0) { this.crack = 14 + r.u() * 60; this.patT = 0.8 + r.u() * 0.42; if (v > 6 && r.u() < 0.5) this.event({ type: 'thud', power: 0.05 + 0.13 * r.u() * vn, side: r.u() < 0.5 ? 'left' : 'right' }); } // patches and cracks of the road
    this.pat += (this.patT - this.pat) * k(5);
    if (r.u() < dt * 26) this.hopT = 0.72 + 0.56 * r.u();
    const grip = 1 - 0.55 * hydro, roll0 = this.lvR, roll = this.lvR = Math.pow(vn, 1.05) * 0.027 * this.pat * grip * (1 + 0.8 * loose) * (1 - 0.22 * this.calm) * M.road * smooth(0.3, 3, v);
    const hs0 = this.lvH, hs = this.lvH = Math.pow(vn, 1.55) * 0.024 * this.pat * grip * M.hiss, wt0 = this.lvW, wt = this.lvW = Math.pow(vn, 1.45) * 0.085 * wet * grip * (1 - 0.35 * fog) * M.wetHiss;
    this.brL.set((105 + 45 * vn) * pf, 0.7); for (let c = 0; c < 2; c++) { this.hl[c].set((900 + 420 * vn) * pf, 0.6); this.wl[c].set((3300 + 900 * vn) * pf, 0.6); }
    const n0 = at(r), n1 = at(r), n2 = at(r), n3 = at(r), n4 = at(r);
    if (v > 0.2) for (let i = 0; i < B; i++) {
      const t = i / B; this.hop += (this.hopT - this.hop) * 0.0011; this.br = this.br * 0.982 + white[n0 + i] * 0.19;
      const g = (roll0 + (roll - roll0) * t) * this.hop; BODY[i] += (this.brL.run(this.br) + this.cav.run(white[n1 + i]) * 0.85) * g;
      const h = hs0 + (hs - hs0) * t, w = wt0 + (wt - wt0) * t;
      AL[i] += this.hl[0].run(this.hh[0].run(white[n2 + i])) * h + this.wl[0].run(this.wh[0].run(white[n3 + i])) * w;
      AR[i] += this.hl[1].run(this.hh[1].run(white[n3 + 64 + i])) * h + this.wl[1].run(this.wh[1].run(white[n4 + i])) * w;
    }
    const rd = Math.pow(vn, 1.35) * 0.055 * this.pat * grip * (0.4 + 0.6 * wet) * (1 - 0.6 * open) * M.roadRec, rr = (0.86 + 0.14 * Math.min(vn, 1.5)) * rate; this.roadS[0].add(bank, DL, rd, rr, sr); this.roadS[1].add(bank, DR, rd, rr, sr);

    // ---- sliding, one tyre at a time
    for (let w = 0; w < 4; w++) {
      const t = this.ty[w], s = t.s, right = w & 1, near = right ? AR : AL, s1 = smooth(0.9, 9.5, s) * Math.pow(clamp(t.ld, 0, 1.6), 0.7), dry = 1 - clamp((t.w - 0.12) / 1.1, 0, 1), ga = t.gv + t.gs, g0 = t.g, g1 = t.g = s1 * (1 - 0.55 * ga);
      if (g0 > 1e-4 || g1 > 1e-4) {
        t.bp.set((560 + 48 * Math.min(s, 22) + (t.rear ? 0 : 160)) * (0.96 + 0.08 * t.r.u()) * pf, 0.55); t.gb.set((88 + 2.2 * Math.min(s, 20) + w * 5) * pf, 1.2);
        const a = at(t.r), b = at(t.r), hz = (55 + 5 * Math.min(s, 20)) / sr, jz = (17 + Math.min(s, 20)) / sr;
        for (let i = 0; i < B; i++) { // rubber tears off in small patches (55..150 per s), the axle judders slower
          if (t.r.u() < hz) { const u = t.r.u(); t.amT = 0.42 + 1.1 * u * u; } if (t.r.u() < jz) t.juT = 0.5 + 0.9 * t.r.u();
          t.am += (t.amT - t.am) * 0.012; t.ju += (t.juT - t.ju) * 0.0035; const g = (g0 + (g1 - g0) * i / B) * t.ju;
          near[i] += t.bp.run(white[a + i]) * t.am * g * 0.25 * M.scrub; BODY[i] += t.gb.run(white[b + i]) * g * t.am * (t.rear ? 0.24 : 0.15) * M.growl;
        }
      }
      // squeal only where the film is thin; real skids in short random cuts, never one steady note
      const sq = smooth(4.5, 13, s) * smooth(0.35, 1.05, t.ld) * (0.16 + 0.84 * dry) * t.sqW * (1 - clamp(ga * 2, 0, 1)) * 1.05 * M.squeal; t.sq += (sq - t.sq) * k(sq > t.sq ? 9 : 6);
      const f1 = t.squeal(near, t.sq, w, pf); t.str.add(bank, near, t.sq < 1e-4 ? 0 : t.sq * 0.62, f1 / 1230 * rate, sr);
      // stones and gravel
      if (t.gv > 0.05 && v + s > 1.5 && r.u() < dt * t.gv * Math.min(40, 5 + 1.4 * v + s)) {
        const u = r.u(), q = u * u; this.voice(r.u() < 0.72 ? { clip: 'crunch' + (r.u() * 5 | 0), rate: 0.9 + 0.8 * r.u(), gain: (0.10 + 0.32 * q) * M.gravel, lp: 4200, dec: 0.09, pan: right ? 0.6 : -0.6, bus: 4 } : { clip: 'rock' + (r.u() * 3 | 0), rate: 1 + 0.9 * r.u(), gain: (0.08 + 0.34 * q) * M.gravel, lp: 3800, dec: 0.12, pan: right ? 0.6 : -0.6, bus: 4 });
        if (r.u() < 0.3) this.voice({ tone: 85 + 70 * r.u(), drop: 0.3, att: 0.002, dec: 0.018, gain: 0.16 * q * M.gravel, bus: 3 });
      }
    }
    // ---- water thrown into the wheel wells
    for (let c = 0; c < 2; c++) {
      const a = this.ty[c], b = this.ty[c + 2], wa = Math.max(a.w, b.w * 0.8), sh = clamp((wa - 0.9) / 3.5 + 0.55 * storm, 0, 1), hy = Math.max(a.hy, b.hy), g1 = ((0.039 + 0.10 * sh + 0.12 * hy) * Math.pow(vn, 1.4) + 0.05 * b.g * wet) * (0.6 + 0.4 * this.rduck) * M.spray, g0 = this.lvS[c]; this.lvS[c] = g1;
      if (g0 < 1e-4 && g1 < 1e-4) continue; const o = c ? AR : AL, n = at(r), f = this.sp[c]; f.set((430 + 260 * vn + 200 * hy - 110 * storm) * pf, 0.5); const pr = (240 + 200 * vn) / sr, slug = 3.2 * storm, under = 0.5 * storm;
      for (let i = 0; i < B; i++) { if (r.u() < pr) { const u = r.u(); this.sT[c] = 0.35 + 1.5 * u * u + slug * u ** 9; } this.sG[c] += (this.sT[c] - this.sG[c]) * 0.03; const x = f.run(white[n + i]) * this.sG[c] * (g0 + (g1 - g0) * i / B); o[i] += x; BODY[i] += x * under; }
    }
    // ---- paint and grass: small, felt more than heard
    { let pt = 0, gs = 0; for (const t of this.ty) { pt += t.pt / 4; gs += t.gs / 4; } if (pt * M.paint > 0.02 && r.u() < dt * v * 1.1 * pt) this.voice({ tone: 72 + 20 * r.u(), drop: 0.2, att: 0.004, dec: 0.016, gain: 0.05 * M.paint * Math.min(1.2, vn), bus: 3 }); if (gs > 0.05 && r.u() < dt * v * 1.6 * gs) this.voice({ type: 'lp', f: 700, att: 0.01, dec: 0.05, gain: 0.14 * M.gravel * r.u(), pan: r.n(), bus: 4 }); }

    // ---- anti-lock valves knock in the bulkhead; bent panels chatter in the wind
    if (p[P.abs] > 0.5 && v > 2 && (this.absT -= dt) < 0) { this.absT = 0.062 + 0.012 * r.u(); this.voice({ tone: 88 + 14 * r.u(), drop: 0.4, att: 0.002, dec: 0.014, gain: 0.10 * M.abs, bus: 3 }); this.voice({ type: 'bp', f: 620, q: 0.9, att: 0.002, dec: 0.012, gain: 0.08 * M.abs, bus: 6 }); }
    if (p[P.damage] > 0.25 && v > 8 && r.u() < dt * 7 * vn * (p[P.damage] - 0.2)) this.voice({ clip: 'sheet' + (r.u() * 3 | 0), rate: 0.7 + 0.5 * r.u(), gain: 0.10 * p[P.damage] * r.u() * M.body, att: 0.01, dec: 0.05, lp: 2600, pan: 0.5 * r.n(), bus: 4 });

    // ---- wind
    const wi0 = this.lvWi, wi = this.lvWi = (Math.pow(v / 33, 2.1) * 0.072 * (1 + storm * 0.5 * (gust - 0.5)) + storm * gust * gust * 0.017 * M.gust) * (1 + 1.6 * open) * M.wind;
    if (wi0 > 1e-4 || wi > 1e-4) for (let c = 0; c < 2; c++) {
      const cross = 1 + clamp((c ? 1 : -1) * (p[P.slip] + 0.55 * storm * this.gsd), -0.7, 0.7) * 0.7; this.guN[c] -= dt; if (this.guN[c] < 0) { this.guN[c] = 0.05 + r.u() * 0.28; this.guT[c] = (0.68 + 0.64 * r.u()) * cross; }
      this.wdL[c].set((170 + 5.5 * v) * pf, 0.6); this.wdP[c].set((480 + 6 * v) * pf, 1.0); const o = c ? DR : DL, a = at(r), b = at(r);
      for (let i = 0; i < B; i++) { this.gu[c] += (this.guT[c] - this.gu[c]) * 0.00035; const g = (wi0 + (wi - wi0) * i / B) * this.gu[c]; o[i] += this.wdH[c].run(this.wdL[c].run(white[a + i])) * g * 2.1 + this.wdP[c].run(white[b + i]) * g * this.gu[c] * 0.58; }
    }
    // ---- rain: recordings from inside parked cars, single drops near the head
    const ra0 = Math.pow(clamp(rain, 0, 1.2), 0.8) * M.rain, ra = ra0 * (1 - 0.85 * open) * this.rduck * (1 + 0.45 * storm), rs = 1 + 0.35 * Math.min(1.4, vn), rk = rate * (1 - 0.10 * storm);
    this.rainS[0].add(bank, DL, 0.075 * ra * rs, rk, sr); this.rainS[1].add(bank, DR, 0.075 * ra * rs, rk, sr); this.rainS[2].add(bank, DL, 0.050 * ra, 0.93 * rk, sr); this.rainS[3].add(bank, DR, 0.050 * ra, 0.93 * rk, sr);
    const ro = 0.07 * ra0 * (1 + 0.9 * storm) * (1 - 0.3 * fog); this.outS[0].add(bank, AL, ro, rate, sr); this.outS[1].add(bank, AR, ro, rate, sr);
    // the cloudburst: big single drops first, then patter, then the whole roof roars; gusts throw it in sheets, the windscreen gets more with speed
    { const on = storm < 0.004 ? 0 : M.rain * M.storm * this.rduck * (1 - 0.8 * open), sheet = 0.62 + 0.58 * gust, po = 0.20 * Math.pow(storm, 1.7) * on * sheet, pa = 0.13 * smooth(0, 0.5, storm) * (1 - 0.45 * storm) * on, gl = 0.150 * storm * (0.75 + 0.55 * Math.min(vn, 1.6)) * on * sheet * sheet, d = 0.22 * this.gsd, W = this.wetB;
      this.pourS[0].add(W, DL, po * (1 - d), rate, sr); this.pourS[1].add(W, DR, po * (1 + d), rate, sr); this.patS[0].add(W, DL, pa * (1 - d), 0.9 * rate, sr); this.patS[1].add(W, DR, pa * (1 + d), 0.9 * rate, sr); this.glsS[0].add(W, DL, gl * (1 - d), rate, sr); this.glsS[1].add(W, DR, gl * (1 + d), rate, sr); }
    if (r.u() < dt * ((5 + 0.55 * v) * rain + 26 * smooth(0.01, 0.25, storm))) {
      let d = null; for (const q of this.drops) if (q.n <= 0) { d = q; break; }
      if (d) { const f = 520 + 1500 * r.u() * r.u(), ta = (3 + 3 * r.u()) / (Math.PI * f), R0 = Math.exp(-1 / (ta * sr)), w = TAU * f * pf / sr, u = r.u(), g = u * u * u * (0.075 + 0.05 * storm) * M.ticks * this.rduck * (1 - 0.8 * open) * Math.sin(w), pa = r.n(); d.a1 = 2 * R0 * Math.cos(w); d.a2 = -R0 * R0; d.y1 = g; d.y2 = 0; d.n = ta * 9 * sr + B | 0; d.gl = 0.75 - 0.45 * pa; d.gr = 0.75 + 0.45 * pa; }
    }
    for (const d of this.drops) if (d.n > 0) { for (let i = 0; i < B; i++) { const y = d.a1 * d.y1 + d.a2 * d.y2; d.y2 = d.y1; d.y1 = y; DL[i] += y * d.gl; DR[i] += y * d.gr; } d.n -= B; }

    // ---- wipers: position comes from the glass, speed is derived here
    const wp = p[P.wiper]; this.wAge += dt; if (wp !== this.wp) { if (this.wp >= 0 && wp >= 0) this.wVt = (wp - this.wp) / Math.max(dt, this.wAge); this.wp = wp; this.wAge = 0; } else if (this.wAge > 0.07) this.wVt = 0;
    const wv0 = Math.min(3, Math.abs(this.wV)); this.wV += (clamp(this.wVt, -5, 5) - this.wV) * k(16); const wv = Math.min(3, Math.abs(this.wV)), dir = this.wV > 0.3 ? 1 : this.wV < -0.3 ? -1 : 0;
    if (dir && this.wDir && dir !== this.wDir) { this.voice({ clip: 'soft0', rate: 1.15 + 0.1 * r.u(), gain: 0.045 * M.wiper, lp: 1100, pan: dir > 0 ? -0.3 : 0.2, bus: 6 }); this.voice({ type: 'bp', f: 460, q: 1.1, att: 0.006, dec: 0.035, gain: 0.07 * M.wiper, bus: 6 }); if (storm > 0.1) this.voice({ type: 'bp', f: 1500 + 500 * r.u(), q: 0.5, att: 0.018, dec: 0.07, gain: 0.05 * storm * M.wiper, grain: 500, pan: dir > 0 ? -0.5 : 0.4, bus: 6 }); } // water flung off the blade
    if (dir) this.wDir = dir;
    if (wv0 > 0.01 || wv > 0.01) { this.wN.set((520 + 170 * wv + 260 * storm) * pf, 0.8); const swish = 1 + 0.9 * storm; const a = at(r), pl = clamp((this.wp < 0 ? 0.5 : this.wp) - 0.5, -0.5, 0.5) * 0.5;
      for (let i = 0; i < B; i++) { const g = wv0 + (wv - wv0) * i / B; this.wPh += (92 + 9 * g) * pf / sr; if (this.wPh >= 1) this.wPh -= 1; const x = (this.wM.run(Math.sin(TAU * this.wPh) + 0.35 * Math.sin(2 * TAU * this.wPh) + white[a + 100 - (i & 63)] * 0.5) * 0.0045 * Math.min(1, g) + this.wN.run(white[a + i]) * 0.012 * g * swish) * M.wiper * (1 - 0.8 * open); DL[i] += x * (1 - pl); DR[i] += x * (1 + pl); } }

    // ---- hits, and metal or paint along the barrier
    this.cr0.render(this, v, dt, pf, AL, AR, BODY, DL, DR);
    for (const q of this.voices) if (q.on) q.render(bank, bus, pf);

    // ---- mix: the engine steps back for the tyres; pause leaves only the rain
    const eg0 = this.eg, eg1 = this.eg = 1 - M.duckEngine * this.slide; for (let i = 0; i < B; i++) { const g = eg0 + (eg1 - eg0) * i / B; XA[i] *= g; XB[i] *= g; BAY[i] *= g; }
    this.th.render(this.bed, pf, AL, AR, BODY, DL, DR);
    this.cab.run(bus, this.cl, this.cr);
    const L = this.cl, R = this.cr, oL = this.oL, oR = this.oR, d0 = this.dk, d1 = this.dk = this.drv, lpC = 16000 * Math.pow(0.085, smooth(0.98, 0.58, pf)) * (0.18 + 0.82 * d1) * (1 - 0.68 * fog), fg0 = this.fogG, fg1 = this.fogG = 1 - 0.14 * fog, kd = pole(7000, sr), kx = pole(3200, sr), ke = pole(900, sr), og = open * 0.72 * (1 + 0.8 * smooth(1800, 900, eng.rpm));
    this.slL[0].set(lpC, 0.6); this.slL[1].set(lpC, 0.6); if (fog > 0.003 || this.pk[0].fogged) { this.pk[0].set(3200, 0.7 - 0.25 * fog, -2.5 - 4 * fog); this.pk[1].set(3200, 0.7 - 0.25 * fog, -2.5 - 4 * fog); this.pk[0].fogged = fog > 0.003; } // thick air swallows the highs
    for (let i = 0; i < B; i++) {
      const g = d0 + (d1 - d0) * i / B; let l = L[i], q = R[i];
      if (open > 0.002) { // on the bonnet: no cabin around the ears. Tyres and engine are near, the exhaust comes round the car and back from the slopes
        const xa = XA[i], xb = XB[i]; this.xL += (xa * 0.75 + xb * 0.25 - this.xL) * kx; this.xR += (xb * 0.75 + xa * 0.25 - this.xR) * kx; this.gnd[0].write(this.xL); this.gnd[1].write(this.xR);
        this.ecL += ((this.echo[0].read() + 0.6 * this.echo[1].read()) - this.ecL) * ke; this.ecR += ((this.echo[2].read() + 0.6 * this.echo[1].read()) - this.ecR) * ke; const es = xa + xb + (AL[i] + AR[i]) * 0.25; for (const e of this.echo) e.write(es);
        const c = BAY[i] * 0.85 + BODY[i] * 0.10;
        this.dryL[0] += (AL[i] + c + this.ecL * 0.10 - this.dryL[0]) * kd; this.dryL[1] += (AR[i] + c + this.ecR * 0.10 - this.dryL[1]) * kd;
        l = l * (1 - 0.82 * open) + (this.dryL[0] + (this.xL + 0.55 * this.gnd[0].read()) * 0.85) * og; q = q * (1 - 0.82 * open) + (this.dryL[1] + (this.xR + 0.55 * this.gnd[1].read()) * 0.85) * og;
      }
      l = this.pk[0].run(this.hp[0].run((l + DL[i]) * (0.32 + 0.68 * g) * (g + (1 - g) * 0.5))); q = this.pk[1].run(this.hp[1].run((q + DR[i]) * (0.32 + 0.68 * g) * (g + (1 - g) * 0.5)));
      l = this.slL[0].run(l); q = this.slL[1].run(q);
      // bus compressor
      this.rms += ((l * l + q * q) * 0.5 - this.rms) * 0.00035; const lev = Math.sqrt(this.rms) / M.compAt, tg = lev > 1 ? Math.pow(lev, -M.comp) : 1; this.cg += (tg - this.cg) * (tg < this.cg ? 0.0011 : 0.00011);
      const mg = this.cg * M.master * 2.3 * (fg0 + (fg1 - fg0) * i / B); l *= mg; q *= mg;
      // look-ahead limiter
      const a = Math.max(Math.abs(l), Math.abs(q)); if (a > this.env) { this.env = a; this.hold = 110; } else if (this.hold > 0) this.hold--; else this.env += (a - this.env) * 0.0004;
      const lt = this.env > M.ceiling ? M.ceiling / this.env : 1; this.lg += (lt - this.lg) * (lt < this.lg ? 0.055 : 0.0006);
      this.look[0].write(l); this.look[1].write(q); if (this.fade < 1) this.fade = Math.min(1, this.fade + 2.5 / sr);
      l = this.look[0].read() * this.lg * this.fade; q = this.look[1].read() * this.lg * this.fade;
      oL[i] = clamp(l, -M.ceiling * 1.02, M.ceiling * 1.02); oR[i] = clamp(q, -M.ceiling * 1.02, M.ceiling * 1.02);
    }
    // the bed the thunder is measured against: the level of all the rest, held while a strike is loud
    { const now = Math.sqrt(this.rms), th = Math.sqrt(this.th.e) * TH_OUT; if (th < now * 0.45 || now < this.bed) this.bed += (Math.max(0.006, now) - this.bed) * k(0.8); }
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('ll-sound', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new SoundCore(sampleRate);
      this.port.onmessage = ({ data }) => {
        if (data.bank) this.core.loadBank(data.bank, data.sr, data.clips);
        if (data.rec) this.core.loadEngine(data.rec, data.sr, data.runs);
        if (data.sleep !== undefined) this.sleep = data.sleep; // silent and free of cost while another one plays
        if (data.p) this.core.set(data.p);
        if (data.e && !this.sleep) for (const e of data.e) this.core.event(e);
      };
    }
    process(_, outputs) {
      const o = outputs[0]; if (this.sleep) return true;
      this.core.render(o[0], o[1] || o[0]);
      return true;
    }
  });
}
