// SUNDOWN SLIDE — vehicle dynamics. Pure JS, no DOM, deterministic, no allocation per step.
// Body frame: X right, Y up, Z back (forward = -Z). Body forces are summed in the body frame.
// state.slip: + = nose left of the direction of travel. alat: + right, along: + forward, avert: + up (m/s2, 22 ms low-pass).
// Front-engined RWD coupe: rigid body + 4 unsprung masses + 4 wheel spins + engine behind a DCT clutch.
//
// ---- car.state for sound, spray, camera, needles and UI (one object, updated in place every step(); units SI) ----
// rpm            engine speed 0..7650, continuous (flares and drops through shifts)
// throttle       foot 0..1 after ramps and traction feathering, continuous;  brake, hand 0..1 likewise
// load           engine torque 0..1 of the maximum, 40 ms low-pass; about 0.1 during an upshift, 0 on overrun
// overrun        0..1, smooth: foot off, clutch closed, wheels drive the engine (burble, engine braking). 1 = strongest, at high rpm
// boost          0..1 turbo pressure, spools in 0.13..0.42 s, bleeds in 0.16 s
// blowoff        event {n, t, power}: n counts up each time the foot shuts under boost; power 0..1 = boost that is dumped
// shift          event {n, t, from, to, up, power}: n counts up at the START of a change; power 0..1 = torque through the box
// shifting       true during a change (60..220 ms);  gear -1, 1..7 (jumps 35 ms after the shift event)
// limiter        true while fuel is cut at 7600 rpm (flutters at 10..20 Hz)
// abs            true while the footbrake is being modulated
// steerWheel     rad, + = left, the rim as a driver would turn it (smoothed); wheels[].steer is what the tyres do
// wheels[FL FR RL RR]: omega (rad/s), slipSpeed (m/s of rubber over road, >= 0), slipRatio (+ = spinning up, - = locking), slipAngle (rad),
//                load (N, 0 = in the air), kind 'asphalt'|'paint'|'gravel'|'grass'|'rock', water (mm), hydro 0..1 (floating), susp (m, + = compressed)
// impacts        car.takeImpacts(id) -> [{t, power 0..1, speed m/s, side 'front'|'rear'|'left'|'right', kind 'rail'|'wall'|'ground'|'scrape', x,y,z car-local}]
//                'scrape' repeats about every 70 ms while the body slides along a barrier; the others are single hits
// touching       true while the body touches a barrier
// crashed        true from a hard crash until the car stands on the road again, 1.35 s later. Nothing ends a drive
// recovering     0, or 0..1 while the car is being put back on the road by itself (crash, on its side, stuck, wrong way): it arrives whole, the running drift is lost
//
// ---- car.aids: what the car does by itself. Set any of them at any time, they fade over T.aidFade seconds; default all on ----
// steer  follows the bend, straightens, gives way near rails, counter-steers, hidden turning moment while the tyres grip, push away from the edge
// speed  slows for a bend taken too fast, extra grip there, lifts the gas for it, eases the brake while steering
// drift  the whole slide keeper: wanted angle, hidden turning moment and sideways hold in a slide, the gas foot that holds the angle, soft hand brake.
//        2 = no slides at all (the mode Grip): more tyre that answers sooner, the tail is held whatever the feet do, Space slows and catches itself, no drift points
// abs    anti-lock on the footbrake;   tc  the gas foot never spins the rear wheels more than they can take
// Off means zero. What stays is no aid: keys are switches, so hands and feet move at human speed and the arrow's full angle shrinks with the car's own
// speed; a wheel let go runs back with the caster of the front tyres, as in any car. None of that knows the road. car.aid shows what is given right now.
// car.rain       0..1 cloudburst (game.wx.rain), set from outside, 0 if nobody does: less grip, deeper water
import { snowAt, LAP } from './regions.js';

const WORLD = 8192, HALF = WORLD / 2;
const G = 9.81, RPM = 30 / Math.PI;
const wrap = v => { v %= WORLD; return v < 0 ? v + WORLD : v; };
const wd = v => { v %= WORLD; return v >= HALF ? v - WORLD : v < -HALF ? v + WORLD : v; };
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, v) => { v = clamp((v - a) / (b - a), 0, 1); return v * v * (3 - 2 * v); };
const lerp = (a, b, t) => a + (b - a) * t;

export const REDLINE = 7300;
export const LIMITER = 7600;
export const IDLE = 750;
export const gearRatios = [4.806, 2.593, 1.701, 1.277, 1.0, 0.844, 0.671];
export const FINAL = 3.462;
const REVERSE = 4.172;

// Everything a director may want to touch. `new Car(road, {tune:{...}})` overrides single values.
export const TUNE = {
  help: 1.0,                   // THE knob: strength of the invisible helping hand (yaw moment). 0 = bare car, 1 = as shipped, 1.5 = arcade
  // grip
  muLat: 1.09, muLong: 1.31,   // dry peak friction (sideways / lengthwise)
  wet: 0.71,                   // multiplier on a wet film
  hydroMu: 0.30,               // friction left on a tyre that floats completely
  hydroV: 29,                  // m/s where deep water carries the whole tyre
  wetDeep: 0.12,               // share of the grip lost in 3 mm of water at town speed
  waterDrag: 2.0,              // drag coefficient of ploughing through standing water
  // steering (keyboard)
  lock: 0.68,                  // rad at the road wheels
  steerRatio: 14.5,            // steering wheel : road wheel
  steerOn: 6.5, steerOnFast: 3.6, steerKnee: 0.62, // key ramp 1/s up to the knee, slow / fast car: the quick first bite
  steerHold: 2.4, steerHoldFast: 0.7, // ramp of the rest while the key stays down: slow car / fast car
  steerOff: 8, steerCounter: 14, // back to centre, and to the other side
  steerStraight: 0.78,         // share of that authority while the road is straight; it grows to 1 when the key is held for two seconds
  steerFast: 0.86,             // full key at 140 km/h asks for this share of the grip
  steerSlip: 0.98,             // full key = this share of the front tyres' peak slip angle
  tug: 0.015, buzz: 0.004,     // rad at the road wheels: pull of a puddle or the verge on one side; rad per m/s of bump, only shown at the rim
  arms: 1.5, selfAlign: 1.9,   // rad/s at the road wheels: how fast arms turn the wheel, and what the self-aligning torque of the front tyres adds on the way back and into counter-steer
  yawGrip: 5.5, yawDrift: 7.5,  // 1/s: how hard the hands chase the wanted yaw rate
  yawAccGrip: 9, yawAccDrift: 8, // rad/s2: how quickly the wanted yaw rate may change
  handGrip: 2500, handDrift: 4500, // Nm at most of the helping hand (a stability system braking single wheels manages about 2500)
  roadHelp: 0.45,              // 0..1 share of the road's own curvature that comes without a key (0 = off)
  roadAlign: 1.0,              // 1/s: without a key the car settles parallel to the road (0 = off)
  slipFree: 0.11, slipCatch: 4, // rad of slip nobody touches in normal driving; 1/s how firmly more than that is caught
  edgeOut: 0.8, pull: 2.2,     // m beyond the tarmac where the hands stop turning out; m/s2 at most of roadAlign
  handLock: 0.35,              // Space while steering: rear slip it stops at; lower keeps more side grip, 1 = fully locked
  // the bare car: steering help off (raw keys), traction control off, anti-lock off
  // the light car (aids.steer / drift / tc = 0.5): the same exact hands, but they do not know the road
  lightRoad: 0.5, lightAlign: 0.75, lightEdge: 0.5, // share of the bend that comes by itself, of the parallel run without a key, of the push from the edge
  lightCare: 0.8,               // share of the giving way near rails
  lightHand: 1500, lightCatch: 2.6, // Nm and 1/s: stability system in normal driving
  lightLine: 0.8,              // share of the sideways hold in a slide
  lightDrift: 4500,            // Nm of the helping hand in a slide
  lightSpin: 1.15,             // the gas foot allows this much more wheel spin
  lightOff: 14, lightCounter: 20, // 1/s: let go and the car stops turning at once
  trail: 1, trailMax: 0.7, trailAbs: 0.12, // light car: the brake foot eases by this share while the front tyres are asked to turn; with the anti-lock, which looks after that itself, in every car
  lightGrip: 0.26, rawGrip: 0.26, // softer tyres instead of the hidden grip the speed help adds in bends: always there, light car / bare car
  easyGrip: 0.065,              // the same with all the help on, only while the car does not slide
  aidFade: 0.5,                // s for a switched aid to come or go
  rawG: 5.6, rawSlip: 0.10,    // full key = the wheel angle of a bend with this many m/s2 at the present speed, plus this much slip (rad)
  rawOn: 4.5, rawOnFast: 3.2, rawKnee: 0.7, rawHold: 1.1, rawCounter: 14, // key ramp 1/s, slow / fast car, up to the knee; the rest while it stays down; across the centre
  rawArms: 1.8,                // rad/s at the wheels: how fast arms wind the wheel
  caster: 0.8, rawLet: 9, rawPull: 14, rawReturn: 3.5, // let go: the wheel runs to this share of the front axle's own direction of travel, 1/s gently, 1/s beyond 0.08 rad where the tyres really pull, rad/s at most
  rawGas: 0.6, rawGasKnee: 0.35, rawGasOff: 5, // foot without traction control: quick to the knee, then 1/s; and up again, 1/s, so that tapping holds half gas
  rawBrake: 1.4, rawBrakeKnee: 0.5, // the same on the brake without anti-lock
  dsc: 25, dscTurn: 4, dscMax: 3000, dscFree: 0.09, // stability system that comes with traction control when nobody else steers: 1/s2 per rad of slip beyond dscFree, 1/s, Nm. Brakes single wheels, knows nothing of the road
  // rain (car.rain 0..1)
  slushGrip: 0.06, slushDrag: 0.014, // share of the grip lost in slush, and its drag as a share of the wheel load
  rainGrip: 0.09, rainPool: 0.5, rainFilm: 0.15, // share of the grip lost in a cloudburst; standing water deeper by this share, and by mm everywhere
  // drift: Space, a kick on the gas, a flick or power in a hairpin start it
  angleKey: 0.60,              // rad held with the arrow into the bend + Up
  angleFree: 0.50,             // rad held with Up alone
  angleHand: 0.70,             // rad while Space is held: the widest the driver asks for
  pastLock: 0.66,              // rad: beyond this the front wheels run out of lock; the feet help to come back
  insist: 1.3,                 // s of Space + arrow after which nothing holds the tail back any more: the car swaps ends
  angleMax: 0.74,              // rad where the soft limiter begins
  angleTap: 0.44,              // rad a short tap on the opposite arrow never goes below while the bend and the gas go on
  counterRate: 0.95,            // rad/s: how fast the opposite arrow takes the angle away
  angleStart: 0.30,            // rad asked for in the first instant of a hand brake turn
  footAngle: 0.5,              // the gas foot works for the angle that is wanted (1), not the one that is there (0): a slide does not close by itself
  footKick: 1,                 // extra wheel spin per rad the slide is short of the wanted angle: the gas foot opens it again
  footYaw: 1.2,                // 0 = off: the gas foot helps to catch the tail
  angleUp: 1.25, angleDown: 1.0, // rad/s: fastest the angle may open and close; lower = calmer, no snap when the grip returns
  innLead: 0.5, innFrom: 1.6, innAngle: 0.7, // s, m, share: a slide that will run onto the inside of the bend closes its angle down to that share
  slowAngle: 0.45,             // share of the angle where the road needs next to no grip (too slow, or no bend)
  angleSwap: 2.2,              // rad/s when the car swings over into a bend the other way
  driftGain: 3.6,              // 1/s: how firmly the car goes to the wanted angle
  driftBite: 0.5,              // share of the front grip that keeps pulling into the bend while the angle changes
  driftLine: 1.8,              // m/s2 at most: holds the slide on the road
  lineYield: 0.8,              // how much of it gives way when the opposite arrow asks for the other side
  lookOut: 0.2,                // 0..1 how early a slide starts to straighten for the end of the bend
  driftPace: 0.80,             // share of the grip the held gas aims for: more = faster, wider slides
  driftOut: 0.1,               // more wheel spin per metre when the slide runs along the inner edge: it drifts back out by itself
  smoke: 1.0,                  // wheel spin in a slide
  powerHold: 1.0,              // s of Up + arrow in a hairpin before the rear steps out by itself
  powerV: 17, powerR: 45,      // m/s and m: slowest-in, tightest-bend limits of that
  // safety net in bends taken much too fast
  netGrip: 0.12, netSlow: 3,   // extra grip share, extra slowing m/s2
  netEdge: 1.3,                // how much of the run towards the edge of the road the net counts in
  slideSlow: 0.9,              // a slide scrubs off this much more speed when it comes in too fast
  line: 1.5,                   // m/s2 at most: nudge away from the edge of the road
  slideCare: 0.8,              // 0..1 the same for the front wheels in a slide
  care: 1, careG: 0.22, careTime: 0.35, // 0..1 how much a key gives way when it would steer into a rail (0 = off); share of the grip kept to come parallel again; s, how early
  // no slides (aids.drift = 2)
  gripTyre: 0.34, gripPeak: 0.74, // share of grip on top, and the slip angle where the tyres peak against the other modes: they answer sooner and hang out less
  gripFull: 0.86,              // full key = this share of that grip: the rest is kept for the gas and for bumps
  gripKnee: 0.68,              // share of the key that comes at once
  gripLock: 0.03,              // 1/m: the tightest turn of the full key on a straight, on top of 1.5 times the bend of the road
  gripEdge: 0.0, gripRoad: 0.40, gripAlign: 0.7, gripPull: 2.2, // m beyond the tarmac where the hands stop turning out; share of the bend that comes by itself; 1/s and m/s2: without a key the car settles parallel to the road
  gripFloat: 0.35, gripBrake: 0.95, // share of the floating in deep water that is left; the brakes, which then find more hold than in the other modes, come out the same
  gripHand: 5500, gripFree: 0.055, gripCatch: 7, // Nm of the helping hand; rad of slip nobody touches; 1/s how firmly more is caught
  gripGas: 0.85,               // the gas gives way by this share of its wheel spin while the tyres are busy sideways
  gripSpace: 0.22, gripTail: 0.10, // rear slip where the hand brake stops, and rad more that nobody touches while it is pulled: the tail moves a little and comes back
  // pedals
  brakeMu: 1.70, brakeDry: 1.31, // friction lengthwise while the foot is on the brake, times the ground's own, and its limit: a full stop on the wet road is 1.1 g on average in every mode
  brakeSlide: 1.50,            // the same for a locked wheel (without help 1.14)
  brakeSide: 1.15,             // grip sideways while the foot is on the brake: turning in and braking go together
  brakeTurn: 0.15,             // how much slip the anti-lock gives up for the bend while the tyre is busy sideways
  vMax: 70.6,                  // m/s, the electronic limiter
  throttleOn: 5, throttleOff: 8, brakeOn: 14, brakeOff: 10,
  liftSlide: 0.3, liftGrace: 0.15, // in a slide the foot comes up more slowly, and a gap in the gas shorter than this (s) changes nothing
  launch: 0.18,                // more of it for the first second from a standstill: the rear scrabbles, then hooks up
  absDown: 40, absUp: 8, absHold: 1.2,  // 1/s: how fast the anti-lock lets go and takes hold again; how firmly it goes back to the best slip
  spinGrip: 0.105,             // rear slip the foot allows in a straight line
  bankRise: 0.15,              // slope of the ground at the foot of a rock face, as the wheels feel it
  // crash
  wreckWall: 15, wreckRail: 18.5, // m/s square into a wall / rail, on top of the first 4 m/s, that wrecks the car in one hit
  scrapeSlow: 1.6,             // m/s2 lost while the body slides along a barrier
  heal: 0.004,                 // damage that fades per second
  wreck: 0.45,                 // s after a hard crash until the car is put back on the road; the way back takes 0.9 s
  rescue: 1.5,                 // s the wrong way round until the car is put back on the road
  rescueStuck: 0.8,            // s against a barrier, gas on and not moving, until the same happens
};

const M = 1647, MU = 42, MS = M - 4 * MU;         // total, one unsprung corner, sprung
const WB = 2.812, CGH = 0.50, FRONT = 0.52;
const CGZ = -(FRONT - 0.5) * WB;                   // cg is slightly ahead of the wheelbase centre
const IX = 2600, IY = 2700, IZ = 550;              // pitch, yaw, roll
const WX = [-0.7895, 0.7895, -0.8015, 0.8015], WZ = [-1.406, -1.406, 1.406, 1.406];
const R0 = 0.336, RE = 0.33, KT = 255e3, CT = 900; // tyre: free and rolling radius, vertical spring and damper
const KS = [33e3, 37e3], CB = [2100, 2200], CR = [3500, 3500], ARB = [21e3, 9e3];
const HRC = [0.07, 0.11];                          // roll centre heights
const IW = [1.25, 1.55], IE = 0.165;               // wheels, engine + flywheel
const F0 = [MS * G * FRONT / 2, MS * G * (1 - FRONT) / 2];
const HUB = [R0 - (F0[0] + MU * G) / KT, R0 - (F0[1] + MU * G) / KT];
const FZN = [4300, 4650];
const APK = [0.150, 0.132], KPK = 0.105;           // peak slip angle, peak slip ratio (dry)
const RLX = 0.16, RLY = 0.36;                      // relaxation lengths
const BRK = [2750, 1250], HAND = 2600;
const DRAG = 0.5 * 1.2 * 0.76;

// body outline against barriers: x, z (rounded corners), a little above cg height
const PTS = [-0.45, -2.33, 0.45, -2.33, -0.80, -2.16, 0.80, -2.16, -0.91, -1.75, 0.91, -1.75, -0.91, -0.7, 0.91, -0.7,
  -0.91, 0.4, 0.91, 0.4, -0.91, 1.4, 0.91, 1.4, -0.86, 2.08, 0.86, 2.08, -0.55, 2.34, 0.55, 2.34];
const PTY = 0.62 - CGH;
// shell against the ground: floor corners, roof corners, shoulders
const SH = [-0.8, 0.13, -2.25, 0.8, 0.13, -2.25, -0.8, 0.15, 2.25, 0.8, 0.15, 2.25,
  -0.55, 1.36, -0.15, 0.55, 1.36, -0.15, -0.55, 1.33, 0.95, 0.55, 1.33, 0.95,
  -0.9, 0.85, -1.6, 0.9, 0.85, -1.6, -0.88, 0.95, 1.7, 0.88, 0.95, 1.7];

// 1-D road noise
const NT = 1024, NOISE = new Float64Array(NT + 1);
{ let a = 1234567; for (let i = 0; i < NT; i++) { a = (a * 1103515245 + 12345) & 0x7fffffff; NOISE[i] = (a >> 8) / 0x3fffff - 1; } NOISE[NT] = NOISE[0]; }
const noise = x => { const f = Math.floor(x), t = x - f, i = f & (NT - 1), w = t * t * (3 - 2 * t); return NOISE[i] + (NOISE[i + 1] - NOISE[i]) * w; };

// full-throttle torque and overrun drag of the engine, Nm
export function engineTorque(rpm) {
  if (rpm < 1850) return 550 * (0.42 + 0.58 * smooth(700, 1850, rpm));
  if (rpm <= 5500) return 550;
  if (rpm <= 7300) return 317e3 * RPM / rpm;
  return 414 * clamp(1 - (rpm - 7300) / 900, 0.4, 1);
}

const NONE = {};
const fade = (v, on, d) => on ?? true ? (v < 1 - d ? v + d : 1) : v > d ? v - d : 0; // ends exactly on 1 or 0
const mkWheel = () => ({ x: 0, y: 0, z: 0, cx: 0, cy: 0, cz: 0, spin: 0, omega: 0, steer: 0, susp: 0, load: 0,
  slipRatio: 0, slipAngle: 0, slipSpeed: 0, kind: 'asphalt', water: 0, hydro: 0 });
const mkTyre = i => ({ i, ax: i >> 1, w: 0.001, pw: 0.001, vu: 0.001, om: 0.001, spin: 0.001, pspin: 0.001, ex: 0.001, ey: 0.001, st: 0.001,
  gx: 0.001, gy: 0.001, gz: 0.001, nx: 0.001, ny: 1.001, nz: 0.001, off: 0.001, bump: 0.001, rough: 0.001, ws: 0.001, wd: 0.001,
  mu: 1.001, muT: 1.001, mb: 1.001, mbS: 1.001, qy: 0.001, C: 1.45, pk: 1.001, crr: 0.012, dg: 0.001, drg: 0.001, bv: 0.001, kind: 'asphalt', water: 0.001, slush: 0.001, hy: 0.001, fz: 0.001, fx: 0.001, fy: 0.001, abs: 1.001,
  sr: 0.001, sa: 0.001, ss: 0.001, cx: 0.001, cy: 0.001, cz: 0.001, fresh: true });

export class Car {
  constructor(road, opts = {}) { this.lap = Math.abs((road?.length || 0) - LAP) < 2; /* the tables of regions.js are about this road only */
    this.road = road;
    this.T = { ...TUNE, ...(opts.tune || {}) };
    this.H = 1 / (opts.hz || 1000);
    this.aids = { steer: true, speed: true, drift: true, abs: true, tc: true, ...(opts.aids || {}) };
    this.inS = this.inV = this.inD = this.inA = this.inT = this.fuS = this.fuD = this.fuT = 0.999; this.inG = 0.001; this.tyre = 0;  this.rain = opts.rain || 0; // how far each aid is in, 0..1
    this.aid = { path: 0.001, turn: 0.001, side: 0.001, slow: 0.001, grip: 0.001, gas: 0.001, brake: 0.001 }; // given right now: 1/m of path, Nm, N sideways, N against the motion, share of grip, share of the gas held back, share of the brake held back
    this.w = [mkTyre(0), mkTyre(1), mkTyre(2), mkTyre(3)];
    this.fr = { x: 0, z: 0, tx: 0, tz: -1, rx: 1, rz: 0, k: 0, ka: 0, kb: 0, kc: 0, y: 0, DL: 9, DR: 9, EL: 5, ER: 5, WL: 3.6, WR: 3.6, dL: 0, dR: 0, tL: 'none', tR: 'none', s: 0, d: 0, yaw: 0, bad: 0 };
    this.sA = { left: {}, right: {} }; this.sB = { left: {}, right: {} }; this.sC = { left: {}, right: {} };
    this.sf = {}; this.sg = {}; this.pr = {};
    this.pool = []; for (let i = 0; i < 48; i++) this.pool.push({ t: 0, power: 0, speed: 0, side: 'front', kind: 'rail', x: 0, y: 0, z: 0 });
    this.nImp = 0; this.readers = new Map();
    this.pos = { x: 0, y: 0, z: 0, q0: 0, q1: 0, q2: 0, q3: 1, fx: 0, fy: 0, fz: 0 }; this.from = { x: 0, y: 0, z: 0, q0: 0, q1: 0, q2: 0, q3: 1 };
    this.touch = new Float64Array(4); this.scr = new Float64Array(4);
    this.good = new Float64Array(13);
    this.best = 0;
    this.state = {
      t: 0, x: 0, y: 0, z: 0, q: [0, 0, 0, 1], yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0, speed: 0, yawRate: 0, ax: 0, ay: 0, alat: 0, along: 0, avert: 0,
      slip: 0, steerWheel: 0, throttle: 0, brake: 0, hand: 0, gear: 1, rpm: IDLE, load: 0, overrun: 0, boost: 0, limiter: false, shifting: false, abs: false,
      wheels: [mkWheel(), mkWheel(), mkWheel(), mkWheel()], impacts: [], damage: 0, crashed: false, touching: false, recovering: 0,
      blowoff: { n: 0, t: -9, power: 0 }, shift: { n: 0, t: -9, from: 1, to: 1, up: true, power: 0 }, s: 0, d: 0, distance: 0,
      drift: { active: false, angle: 0, time: 0, points: 0, combo: 1, best: 0, total: 0 },
    };
    this.reset(opts.s || 0);
  }

  // where the car stands on the road at (s, d), yaw relative to the road: fills p*, q* and the forward vector in this.pos
  pose(s, d, dyaw) {
    const A = this.road.sample(s, this.sA), yaw = (A.yaw ?? Math.atan2(-A.tx, -A.tz)) + dyaw, P = this.pos;
    const sf = this.road.surface(s, d, this.sf);
    // orientation from the surface normal and the heading
    let nx = sf.nx, ny = sf.ny, nz = sf.nz, n = Math.hypot(nx, ny, nz) || 1; nx /= n; ny /= n; nz /= n;
    let fx = -Math.sin(yaw), fz = -Math.cos(yaw), dn = fx * nx + fz * nz, fy = -dn * ny; fx -= dn * nx; fz -= dn * nz;
    n = Math.hypot(fx, fy, fz); fx /= n; fy /= n; fz /= n;
    const rx = fy * nz - fz * ny, ry = fz * nx - fx * nz, rz = fx * ny - fy * nx; // right = f x n
    const m00 = rx, m10 = ry, m20 = rz, m01 = nx, m11 = ny, m21 = nz, m02 = -fx, m12 = -fy, m22 = -fz;
    const tr = m00 + m11 + m22;
    if (tr > 0) { const S = 2 * Math.sqrt(tr + 1); P.q3 = S / 4; P.q0 = (m21 - m12) / S; P.q1 = (m02 - m20) / S; P.q2 = (m10 - m01) / S; }
    else if (m11 > m00 && m11 > m22) { const S = 2 * Math.sqrt(1 + m11 - m00 - m22); P.q3 = (m02 - m20) / S; P.q0 = (m01 + m10) / S; P.q1 = S / 4; P.q2 = (m12 + m21) / S; }
    else if (m00 > m22) { const S = 2 * Math.sqrt(1 + m00 - m11 - m22); P.q3 = (m21 - m12) / S; P.q0 = S / 4; P.q1 = (m01 + m10) / S; P.q2 = (m02 + m20) / S; }
    else { const S = 2 * Math.sqrt(1 + m22 - m00 - m11); P.q3 = (m10 - m01) / S; P.q0 = (m02 + m20) / S; P.q1 = (m12 + m21) / S; P.q2 = S / 4; }
    const ox = A.x + A.rx * d, oz = A.z + A.rz * d;
    P.x = wrap(ox + m01 * CGH + m02 * CGZ); P.y = sf.y + m11 * CGH + m12 * CGZ; P.z = wrap(oz + m21 * CGH + m22 * CGZ);
    P.fx = fx; P.fy = fy; P.fz = fz; return P;
  }

  // place the car at rest in the right lane at arc length s; o = {d, speed, yaw} for tests and staged shots
  reset(s = 0, o = {}) {
    const L = this.road.length; s = ((s % L) + L) % L;
    const d = o.d ?? 1.7, v = o.speed || 0, P = this.pose(s, d, o.yaw || 0), fx = P.fx, fy = P.fy, fz = P.fz;
    this.px = P.x; this.py = P.y; this.pz = P.z; this.q0 = P.q0; this.q1 = P.q1; this.q2 = P.q2; this.q3 = P.q3;
    this.vx = fx * v; this.vy = fy * v; this.vz = fz * v; this.wx = 0; this.wy = 0; this.wz = 0;
    this.ppx = this.px; this.ppy = this.py; this.ppz = this.pz; this.pq0 = this.q0; this.pq1 = this.q1; this.pq2 = this.q2; this.pq3 = this.q3;
    for (const w of this.w) {
      w.w = w.pw = 0; w.vu = 0; w.om = v / RE; w.spin = w.pspin = 0; w.ex = w.ey = 0; w.st = 0; w.off = 0; w.hy = 0; w.fx = w.fy = 0;
      w.fz = F0[w.ax] + MU * G; w.abs = 1; w.fresh = true; w.bump = 0; w.bv = 0; w.drg = 0; w.mu = w.muT = 1; w.mb = w.mbS = 1; w.qy = 0; w.C = 1.4; w.pk = 1; w.crr = 0.012; w.dg = 0; w.water = w.slush = 0; w.sr = w.sa = w.ss = 0;
    }
    this.acc = 0; this.n = 0; this.time = 0;  this.fadeAids(9);
    this.us = 0; this.keyT = 0; this.keyDir = 0; this.prevDir = 0; this.prevT = 0; this.prevRoad = 0; this.keyRoad = 0; this.prevGap = 9; this.gasT = 0; this.offT = 9; this.offBrake = false; this.flick = 0; this.handT = 0; this.swap = 0; this.ins = 0;
    this.drift = false; this.dr = 0; this.ds = 1; this.bt = 0; this.btv = 0; this.driftT = 0; this.oppT = 0; this.net = 0; this.off = 0; this.auth = 1; this.rr = 0; this.hk = 1; this.tug = 0; this.tugH = 0; this.kHi = 1; this.kLo = -1; this.big = 0; this.esc = 0; this.del = 0; this.rim = 0; this.thr = 0; this.cap = 1; this.trim = 0; this.beta = 0; this.brk = 0; this.hnd = 0; this.dir = 1; this.stopT = 0; this.dem = v > 2 ? 0.6 : 0;
    this.gear = 1;
    if (v > 2) while (this.gear < 7 && v / RE * gearRatios[this.gear - 1] * FINAL * RPM > 4200) this.gear++;
    this.we = v > 2 ? v / RE * gearRatios[this.gear - 1] * FINAL : IDLE / RPM; this.boost = 0; this.lim = false; this.te = 0; this.ld = 0; this.over = 0; this.thrHi = 0; this.recov = 0;
    this.state.blowoff.t = this.state.shift.t = -9;
    this.shT = -1; this.shTo = this.gear; this.lastSh = -1; this.shUp = true; this.cl = v > 2 ? 1 : 0; this.lims = 0;
    this.fa = this.fl = this.fv = this.fl2 = 0; this.absOn = 0;
    this.damage = 0; this.crashed = false; this.wreckT = 0; this.pull = 0; this.stuck = 0; this.lost = 0; this.wall = 0; this.rolled = 0; this.gT = -9; this.dist = 0; this.contactT = -9;
    this.touch.fill(-9); this.scr.fill(-9);
    const D = this.state.drift; D.active = false; D.angle = D.time = D.points = D.total = 0; D.combo = 1; this.grace = 0; this.dsign = 0; this.swaps = 0; this.dmgSeen = 0;
    this.fr.s = s; this.fr.d = d; this.fr.bad = 0; this.wantUp = this.wantDown = false;
    this.frame(true);
    this.publish(1);
    this.save();
  }

  /** Impacts since this consumer last asked. The array and its records are reused: read them at once. */
  takeImpacts(id = 'default') {
    let r = this.readers.get(id);
    if (!r) { r = { n: Math.max(0, this.nImp - 8), a: [] }; this.readers.set(id, r); }
    r.a.length = 0;
    for (let i = Math.max(r.n, this.nImp - this.pool.length); i < this.nImp; i++) r.a.push(this.pool[i % this.pool.length]);
    r.n = this.nImp;
    return r.a;
  }
  impact(power, speed, side, kind, x, y, z) {
    const e = this.pool[this.nImp++ % this.pool.length];
    e.t = this.time; e.power = clamp(power, 0, 1); e.speed = speed; e.side = side; e.kind = kind; e.x = x; e.y = y; e.z = z;
  }

  save() { const g = this.good; g[0] = this.px; g[1] = this.py; g[2] = this.pz; g[3] = this.q0; g[4] = this.q1; g[5] = this.q2; g[6] = this.q3; g[7] = this.vx; g[8] = this.vy; g[9] = this.vz; g[10] = this.fr.s; }

  step(dt, input) {
    if (!(dt > 0)) return this.state;
    this.acc += Math.min(dt, 0.1);
    const H = this.H; if (!input) input = NONE;
    while (this.acc >= H - 1e-9) { this.fixed(H, input); this.acc -= H; }
    if (!Number.isFinite(this.px + this.py + this.pz + this.vx + this.vy + this.vz + this.q0 + this.q1 + this.wx + this.wy + this.wz + this.we + this.w[0].om + this.w[2].om + this.w[0].w + this.w[3].w)) {
      const s = this.good[10], dm = this.damage; this.reset(s); this.damage = dm; // unreachable by design; keeps the game alive
    } else this.save();
    this.publish(this.acc / H);
    return this.state;
  }

  // road frame under the car
  frame(force) {
    const f = this.fr, road = this.road;
    const p = road.project(this.px, this.pz, f.s, this.pr) || this.pr;
    let ds = p.s - f.s; const L = road.length; ds -= Math.round(ds / L) * L;
    if (force || Math.abs(ds) < 4 || f.bad > 30) { f.s = p.s; f.d = p.d; f.bad = 0; } else f.bad++;
    const A = road.sample(f.s, this.sA);
    f.x = A.x; f.z = A.z; f.y = A.y; f.rx = A.rx; f.rz = A.rz; f.tx = A.rz; f.tz = -A.rx; f.k = A.curvature || 0;
    f.yaw = A.yaw ?? Math.atan2(-A.tx, -A.tz);
    const l = A.left, r = A.right;
    f.tL = l.type; f.tR = r.type;
    f.DL = Number.isFinite(l.d) ? Math.abs(l.d) : (A.wl || 3.6) + 9; f.DR = Number.isFinite(r.d) ? Math.abs(r.d) : (A.wr || 3.6) + 9;
    f.WL = A.wl || 3.6; f.WR = A.wr || 3.6; const eg = lerp(lerp(this.T.edgeOut, 1.6, this.dr), this.T.gripEdge, this.inG); f.EL = Math.min(f.DL, f.WL + eg); f.ER = Math.min(f.DR, f.WR + eg); // where the hands stop turning out: two wheels on the verge at most, without slides hardly one
    f.dL = f.dR = 0;
    f.near = f.d + 2.7 > f.DR || 2.7 - f.d > f.DL;
    const sp = Math.sqrt(this.vx * this.vx + this.vz * this.vz);
    if (force || this.n % 8 === 0) { // the bend ahead: about 0.25 s for the hands, 0.8 s for the speed
      f.ka = road.sample(f.s + 1.5 + 0.22 * sp, this.sB).curvature || 0; f.kb = road.sample(f.s + 4 + 0.75 * sp, this.sB).curvature || 0; f.kc = road.sample(f.s + 8 + 1.5 * sp, this.sB).curvature || 0;
    }
    this.off = sp > 2 ? Math.atan2(-(this.vx * f.rx + this.vz * f.rz), this.vx * f.tx + this.vz * f.tz) : 0;
    if (f.near || this.n % 16 === 0) {
      const B = road.sample(f.s + 2.2, this.sB), C = road.sample(f.s - 2.2, this.sC);
      const bl = B.left.d, cl = C.left.d, br = B.right.d, cr = C.right.d;
      if (Number.isFinite(bl) && Number.isFinite(cl)) f.dL = clamp((Math.abs(bl) - Math.abs(cl)) / 4.4, -0.4, 0.4);
      if (Number.isFinite(br) && Number.isFinite(cr)) f.dR = clamp((Math.abs(br) - Math.abs(cr)) / 4.4, -0.4, 0.4);
      f.near = f.near || f.d + 3.3 > f.DR || 3.3 - f.d > f.DL;
    }
  }

  // true or 1: full, 0.5: light, false or 0: off. in*: how far the aid is in; fu*: 1 full .. 0 light
  fadeAids(d) { const A = this.aids, full = v => (v ?? true) === true || v >= 1; this.inS = fade(this.inS, A.steer, d); this.inV = fade(this.inV, A.speed, d); this.inD = fade(this.inD, A.drift, d); this.inA = fade(this.inA, A.abs, d); this.inT = fade(this.inT, A.tc, d);
    this.fuS = fade(this.fuS, full(A.steer), d); this.fuD = fade(this.fuD, full(A.drift), d); this.fuT = fade(this.fuT, full(A.tc), d); this.inG = fade(this.inG, A.drift >= 2, d); }

  // refresh the contact plane and surface under one wheel; hx,hz = hub in world
  surface(w, hx, hz) {
    const f = this.fr, T = this.T, x = wd(hx - f.x), z = wd(hz - f.z);
    const u = x * f.tx + z * f.tz, v = x * f.rx + z * f.rz, q = Math.max(0.3, 1 + f.k * v);
    w.ws = f.s + u / q; w.wd = v + f.k * u * u / (2 * q);
    const o = this.road.surface(w.ws, w.wd, this.sf), side = w.wd < 0 ? -1 : 1, foot = (side < 0 ? f.WL : f.WR) + 1.2;
    if (w.wd * side > foot) { // a rock face or bank stops the body (barrier()), it is no ramp for the wheels: under it lies a gentle rise that leads the car back, elsewhere a gentle fall
      const e = this.road.surface(w.ws, side * foot, this.sg), x = w.wd * side - foot, wall = (side < 0 ? f.tL : f.tR) === 'wall', y = wall ? e.y + T.bankRise * x : clamp(o.y, e.y - 0.04 - 0.30 * x, e.y + 0.03 + 0.12 * x);
      if (wall || y !== o.y || o.ny < 0.94) { const t = wall ? side * T.bankRise : 0, nx = e.nx - t * f.rx, nz = e.nz - t * f.rz, n = 1 / Math.sqrt(nx * nx + e.ny * e.ny + nz * nz); o.y = y; o.nx = nx * n; o.ny = e.ny * n; o.nz = nz * n; }
    }
    if (!w.fresh) { // carry the height difference over and let it fade, like a tyre rolling over an edge
      const old = w.gy - (w.nx * wd(hx - w.gx) + w.nz * wd(hz - w.gz)) / w.ny + w.off;
      w.off = clamp(old - o.y, -0.12, 0.12);
    } else w.off = 0;
    w.gx = hx; w.gy = o.y; w.gz = hz; w.nx = o.nx; w.ny = o.ny; w.nz = o.nz; w.rough = o.rough || 0;
    const wet = smooth(0.0, 0.12, o.water || 0), kind = o.kind, rn = clamp(this.rain || 0, 0, 1);
    w.kind = kind; w.water = o.water || 0; if (rn > 0 && w.water > 0) w.water = Math.min(9, w.water * (1 + T.rainPool * rn) + T.rainFilm * rn);
    let mu = lerp(1, T.wet, wet), C = lerp(1.40, 1.30, wet), pk = lerp(1, 1.02, wet), crr = 0.012, dg = 0;
    w.slush = 0; if ((kind === 'asphalt' || kind === 'paint') && this.lap) { const on = snowAt(w.ws); // slush between the wheel tracks, on the middle line and at the edge: a soft pull and a little less grip, nothing that throws the car
      if (on > 0.02) { const a = Math.abs(w.wd), e = (side < 0 ? f.WL : f.WR) - a; w.slush = Math.min(1, on * 1.5) * Math.max(0.7 * Math.max(1 - smooth(0.20, 0.66, a), 1 - smooth(0.16, 0.58, Math.abs(a - 1.69))), 1 - smooth(0.1, 0.55, e)); } }
    let deep = 1; if (kind === 'asphalt') mu *= deep = 1 - T.wetDeep * smooth(0.5, 3, w.water); // a filled rut or a puddle is slippery at any speed, not only when the tyre floats
    if (kind === 'paint') { mu = lerp(0.9, 0.62, wet); }
    else if (kind === 'gravel') { mu = lerp(0.66, 0.60, wet); C = 1.12; pk = 1.5; crr = 0.04; dg = 1; }
    else if (kind === 'grass') { mu = lerp(0.58, 0.50, wet); C = 1.12; pk = 1.5; crr = 0.055; dg = 1; }
    else if (kind === 'rock') { mu = lerp(0.8, 0.6, wet); crr = 0.06; }
    if (rn > 0) mu *= 1 - T.rainGrip * rn * wet;
    if (w.slush > 0) mu *= 1 - T.slushGrip * w.slush;
    w.mb = Math.min(T.brakeDry, mu / deep * T.brakeMu); // the brakes hardly mind the film of water that is everywhere
    w.muT = mu; w.C = C; w.pk = pk; w.crr = crr; w.dg = dg;
    if (w.fresh) { w.mu = mu; w.mbS = w.mb; w.fresh = false; }
  }

  // keyboard -> hands and feet. The keys ask for a PATH (sideways acceleration, so curvature) and, in a slide, for a DRIFT ANGLE.
  // The hands find the front wheel angle that gives it (inverse tyre curve), a limited yaw moment T.help covers what the tyres are too late for.
  driver(H, k, vf, vl, spd) {
    const T = this.T, w = this.w, f = this.fr, up = !!k.up, down = !!k.down, fwd = this.dir > 0, S = this.inS, V = this.inV, D = this.inD, N = this.inG, aid = this.aid; // N: no slides
    const fS = this.fuS, mind = lerp(T.lightCare, 1, fS);
    const u = (k.left ? 1 : 0) - (k.right ? 1 : 0), gas = fwd ? up : down, stop = fwd ? down : up;
    const beta = spd > 1 ? Math.atan2(-vl, vf) : 0, ab = Math.abs(beta);   // + = nose left of travel
    const fast = smooth(14, 40, spd), dr = this.dr, sg = this.ds;
    const on = clamp((w[0].fz + w[1].fz + w[2].fz + w[3].fz) / (M * G), 0, 1), face = smooth(2.2, 1.5, ab) * on; // helps end when airborne or going backwards

    // key memory: how long this key, how long the other one before it, when the gas came back
    if (u !== this.keyDir) { if (this.keyDir) { this.prevDir = this.keyDir; this.prevT = this.keyT; this.prevGap = 0; this.prevRoad = this.keyRoad; } this.keyDir = u; this.keyT = 0; this.keyRoad = -1; }
    this.keyT += H; if (!u) this.prevGap += H; else this.keyRoad = Math.max(this.keyRoad, u * f.k, u * f.ka); // did the road ask for this key?
    if (gas) { this.gasT += H; } else { if (this.gasT > 0) { this.offT = 0; this.offBrake = false; } this.gasT = 0; this.offT += H; if (stop) this.offBrake = true; }

    // the key: the first half comes at once, the rest builds up while it is held; back to centre faster than in
    const us = this.us, au = Math.abs(us), raw = S < 1 ? Math.min(T.lock, Math.atan(WB * T.rawG / Math.max(spd * spd, 1)) + T.rawSlip) : 1; // raw: what the full key means without help, rad at the wheels
    let rate = u === 0 ? lerp(T.lightOff, T.steerOff, fS) : u * us < 0 ? lerp(T.lightCounter, T.steerCounter, fS) : au < lerp(T.steerKnee, T.gripKnee, N) ? lerp(T.steerOn, T.steerOnFast, fast) : lerp(T.steerHold, T.steerHoldFast, fast);
    if (S < 1) rate = lerp(u === 0 ? T.steerOff : u * us < 0 ? T.rawCounter : au < T.rawKnee ? lerp(T.rawOn, T.rawOnFast, fast) : T.rawHold, rate, S);
    this.us = us < u ? Math.min(u, us + rate * H) : Math.max(u, us - rate * H);

    // sideways acceleration available here
    const muF = 0.5 * (lerp(w[0].mu, T.hydroMu, w[0].hy) + lerp(w[1].mu, T.hydroMu, w[1].hy)), muR = 0.5 * (lerp(w[2].mu, T.hydroMu, w[2].hy) + lerp(w[3].mu, T.hydroMu, w[3].hy));
    const aMax = G * 0.97 * Math.min(muF, muR) * (1 + T.netGrip * this.net + (this.tyre = lerp(lerp(T.rawGrip, lerp(T.lightGrip, T.easyGrip, fS), S), T.gripTyre, N) * (1 - dr))), v2 = Math.max(spd * spd, 1);
    const full = aMax * lerp(lerp(lerp(1.02, T.steerFast, fast), 1.02, this.net), T.gripFull, N);
    // the hands know the road: a share of the bend comes by itself, and without a key the car settles parallel to it
    let help = 0;
    if (fwd && vf > 3 && S > 0) {
      const kr = f.ka / Math.max(0.3, 1 + f.ka * f.d), ang = this.off;     // + = travelling to the left of the road's direction
      help = lerp(T.lightRoad, 1, fS) * clamp(lerp(T.roadHelp, T.gripRoad, N) * kr * v2, -0.62 * full, 0.62 * full) * smooth(0.5, 0.2, Math.abs(ang)) * (kr * this.us < 0 ? 1 - 0.8 * Math.abs(this.us) : 1);
      if (u === 0) help -= lerp(T.lightAlign, 1, fS) * clamp(lerp(T.roadAlign, T.gripAlign, N) * ang * spd, -lerp(T.pull, T.gripPull, N), lerp(T.pull, T.gripPull, N)) * smooth(0.45, 0.25, Math.abs(ang)) * smooth(0.5, 0, Math.abs(this.us));
      help *= smooth(3, 8, spd) * (1 - dr);
    }
    const kRoad = Math.max(Math.abs(f.k), Math.abs(f.ka)), kLim = lerp(lerp(0.055, T.gripLock, N) + 1.5 * kRoad, 0.2, Math.max(smooth(3.5, 1.5, spd), smooth(0.5, 0.9, Math.abs(this.off)))); // full lock only for turning round
    const need = Math.max(smooth(0.08, 0.45, kRoad * v2 / Math.max(aMax, 1)), smooth(0.7, 2.0, u ? this.keyT : 0), smooth(12, 7, spd)); // straight road: the key is gentler, until it is held
    this.auth += (lerp(T.steerStraight, 1, need) - this.auth) * H * 7;
    const fullA = Math.min(full * this.auth, kLim * v2), ayT = clamp(help, -fullA, fullA) * (1 - Math.abs(this.us)) + this.us * fullA;
    let kT = clamp(ayT / v2, -kLim, kLim);
    const care = S > 0 && T.care > 0 && fwd && spd > 1.5 && Math.abs(this.off) < 1.3; if (care) { if (this.n % 4 === 0 || this.kHi === 1) this.edge(kLim, aMax, spd, v2, ab); const q = T.care * (u ? 1 : 0.6) * mind; kT += q * (Math.max(this.kLo, Math.min(this.kHi, kT)) - kT); }
    const ayG = kT * v2; aid.path = S > 0 && fwd ? S * (kT - this.us * full / v2) : 0;

    // ---- drift state: sg side (+ = nose left), bt wanted angle, dr 0..1 how much the slide is in charge
    const kHere = f.k, kAhead = f.kb, r = this.wy;
    const tame = this.aids.drift >= 2; if (this.drift && (tame || !(this.aids.drift ?? true))) { this.drift = false; this.btv = 0; }
    if (this.drift) this.slideKeys(H, u, gas || !stop && this.offT < T.liftGrace, stop, k.hand, spd, ab, beta, kHere, kAhead);
    else if (fwd && spd > 6.5 && ab < 1.3 && D === 1 && !tame) {
      let s = 0, a0 = 0;
      const bendU = u !== 0 && Math.max(u * kHere, u * f.ka) > 1 / 150;
      if (k.hand) { this.handT += H; s = u || (ab > 0.1 ? Math.sign(beta) : this.handT < 0.12 ? 0 : Math.abs(kAhead) > 1 / 250 ? Math.sign(kAhead) : Math.abs(r) > 0.18 ? Math.sign(r) : 0); a0 = T.angleStart; } // no arrow yet: wait a moment for it, then the road decides
      else if (gas && bendU && u * r > 0 && S === 1) { const own = this.fuS === 1; /* the light car slides when it is told to: Space or a flick */
        if (own && this.gasT < 0.4 && this.offT > 0.09 && this.offT < 0.45 && !this.offBrake && this.keyT > this.offT + 0.45 && u * this.fl2 > 0.62 * aMax && spd < 24) { s = u; a0 = 0.16; }         // kick on the gas
        else if (this.keyT > 0.18 && this.keyT < 0.6 && this.prevDir === -u && this.prevT > 0.22 && this.prevGap < 0.12 && this.prevRoad < 1 / 400 && -u * this.flick > 0.22 * aMax && spd > 11 && u * kAhead > 1 / 130) { s = u; a0 = 0.16; } // flick
        else if (own && this.keyT > T.powerHold && this.gasT > 0.6 * T.powerHold && spd < T.powerV && u * kHere > 1 / T.powerR && u * kAhead > 0.71 / T.powerR) { s = u; a0 = 0.10; }                                                                       // power in a tight bend
        else if (own && ab > 0.24 && u * beta > 0 && spd > 8) { s = u; a0 = ab; }                                                                                                                      // caught a slide and wants it
      }
      else if (gas && u * beta > 0.24 && u * r > 0 && spd > 8) { s = u; a0 = ab; } // steering help off: a held arrow is plain driving, only a real slide counts as wanted
      if (s) { this.big = k.hand ? 1 : this.prevGap < 0.12 && this.keyT < 0.6 ? 0.8 : 0; this.drift = true; this.ds = s; this.bt = Math.max(a0, s * beta); this.driftT = 0; this.oppT = 0; }
    }
    this.flick += (this.fl2 - this.flick) * H * 5;
    if (!k.hand) this.handT = 0;
    this.dr += ((this.drift ? 1 : 0) - dr) * H * (this.drift ? 14 : 4); if (this.dr > D) this.dr = D;

    // ---- wanted yaw rate
    const pathR = this.fl2 / Math.max(spd, 4), free = T.slipFree + 0.05 * Math.abs(this.us) * smooth(20, 10, spd) * this.thr, tail = beta + 1.462 * r / Math.max(vf, 3), gf = T.gripFree + T.gripTail * this.hnd; // tail: where the rear axle goes, without what a tight turn shows by itself
    let rG = S > 0 ? kT * vf - (N < 1 ? (1 - N) * Math.sign(beta) * lerp(T.lightCatch, T.slipCatch, fS) * Math.max(0, ab - free) : 0) - (N > 0 ? N * T.gripCatch * (tail - clamp(tail, -gf, gf)) : 0) : r;
    let rD = pathR + sg * clamp(T.driftGain * (this.bt - sg * beta) + this.btv * 0.8, -lerp(T.angleDown, T.angleSwap, this.swap), T.angleUp + this.ins);
    rD = clamp(rD, -2.0, 2.0);
    const soft = ab > T.angleMax ? Math.sign(beta) * (ab - T.angleMax) * 5 * (1 - this.ins) : 0; // the limiter: pushes back harder the further it goes
    let rT = lerp(rG, rD - soft, dr);
    if (S > 0 && this.wall && this.time - this.contactT < 0.12) { const kv = f.k * spd; if ((rT - kv) * this.wall < 0) rT = kv; } // never steer into the barrier the car leans on
    const aY = lerp(T.yawAccGrip, T.yawAccDrift, dr) * H; this.rr = clamp(this.rr + clamp(rT - this.rr, -aY, aY), r - 0.7, r + 0.7); // nobody asks the tyres for more turning than they can start
    const eR = this.rr - r; this.rTd = rT;

    // ---- front wheels: force wanted from the front axle -> slip angle -> steer angle
    const lf = 1.35, lr = 1.462, Fr = -(w[2].fy + w[3].fy);                  // left +
    const cap = Math.max(300, (w[0].fz * w[0].mu + w[1].fz * w[1].mu) * T.muLat), C = w[0].C;
    const dv = vf > 0.5 ? Math.atan2(vl + lf * r, Math.max(vf, 2.5)) : 0;    // where the front axle is going
    let tgt = 0;
    if (S > 0) {
    let Ff = lerp(M * ayG * lr / WB, Fr * lr / lf, dr) + IY * lerp(T.yawGrip, T.yawDrift, dr) * eR / lf;
    if (this.drift) { const fl = cap * dr * lerp(T.driftBite, 0.1, smooth(0.05, 0.35, this.oppT)) * smooth(0.1, 0.3, ab) * smooth(0.14, 0.02, sg * beta - this.bt) * clamp(1 + 0.3 * (sg * f.d + 0.8), 0.2, 1.4); if (sg * Ff < fl) Ff = sg * fl; } // the front keeps pulling round the bend while the angle changes
    if (care && this.drift) { // the same in a slide: the front does not pull the car tighter than the inside of the bend allows
      const x = Fr - (w[2].fx + w[3].fx) * Math.sin(beta), m = M * v2 * (sg > 0 ? this.kHi : this.kLo) - x; if (sg * (Ff - m) > 0) Ff += T.slideCare * mind * dr * (sg * Math.max(sg * m, -0.5 * cap) - Ff);
    }
    const q = clamp(Ff / cap, -0.985, 0.985), rho = Math.tan(Math.asin(q) / C) / Math.tan(Math.PI / (2 * C));
    const kin = Math.atan(WB * (fwd ? kT : this.us * 0.17)), dyn = fwd ? lerp(smooth(3, 7.5, spd), smooth(1.2, 3.5, spd), dr) * smooth(2.0, 1.4, ab) : 0;
    tgt = clamp(lerp(kin, dv + rho * APK[0] * 0.5 * (w[0].pk + w[1].pk) * lerp(1, T.gripPeak, N) * T.steerSlip, dyn), -T.lock, T.lock) + this.pull * smooth(1, 8, spd);
    }
    if (!fwd) tgt = this.us * lerp(T.lock, 0.3, smooth(3, 9, spd));
    // steering help off: the arrow is an angle at the wheels, wound on at the speed of hands; steering into a slide it counts from where the front axle is going.
    // Let go, the wheel runs back by the caster of the front tyres (none while they float or stand still)
    let ret = 0;
    if (S < 1 && fwd) {
      const cast = T.caster * smooth(2, 6, spd) * smooth(2.0, 1.4, ab) * on * (1 - w[0].hy * w[1].hy), free = clamp(dv * cast, -T.lock, T.lock);
      const own = (u ? this.us * raw + (u * dv > 0 && u * this.us > 0 ? free * Math.abs(this.us) : 0) : free) + this.pull * smooth(1, 8, spd);
      if (!u) { this.us = lerp(clamp(this.del / raw, -1, 1), this.us, S); ret = 1 - S; } // the next press starts from where the wheel is
      tgt = lerp(clamp(own, -T.lock, T.lock), tgt, S);
    }
    // water, gravel or a wheel off the edge on one side only: the wheel is pulled that way until the hands have caught it (a third of a second)
    const pull = clamp((w[0].drg - w[1].drg) * 0.0014, -1, 1) * T.tug * smooth(4, 14, spd) * (1 - dr); this.tug += (pull - this.tug) * H * 22; this.tugH += (this.tug - this.tugH) * H * 3.2; tgt += this.tug - this.tugH;
    // arms turn the wheel only so fast; where the self-aligning torque of the front tyres pulls the same way (counter-steer!) the rim spins through the hands
    const sat = clamp((dv - this.del) * 9, -1, 1) * T.selfAlign * smooth(2, 5, spd) * on, arms = S === 1 ? T.arms : lerp(T.rawArms, T.arms, S);
    let dd = clamp((tgt - this.del) * 45, -arms + Math.min(0, sat), arms + Math.max(0, sat));
    if (ret > 0) { const x = tgt - this.del; dd = lerp(dd, clamp(x * T.rawLet + (x - clamp(x, -0.08, 0.08)) * T.rawPull, -T.rawReturn, T.rawReturn), ret); }
    this.del = clamp(this.del + dd * H, -T.lock, T.lock);
    // what the tyres cannot do in time: a small invisible moment
    const lim = T.help * lerp(lerp(lerp(T.lightHand, T.handGrip, fS), T.gripHand, N) * S, lerp(T.lightDrift, T.handDrift, this.fuD) * D, dr) * face * smooth(2, 5, spd) * (fwd ? 1 : 0) * (1 - 0.7 * w[0].hy * w[1].hy);
    this.esc = lim > 0 ? clamp(T.help * IY * lerp(4.5, 6, dr) * eR, -lim, lim) : 0;
    if (S < 1 && fwd && (this.inT > 0 && !k.hand || N > 0)) { const df = lerp(T.dscFree, gf, N), q = lerp(beta, tail, N), e = q - clamp(q, -df, df); if (e) this.esc -= (1 - S) * (1 - dr) * Math.max(this.inT, N) * face * smooth(5, 9, spd) * clamp(IY * (T.dsc * e + T.dscTurn * (r - pathR) * smooth(0, 0.06, Math.abs(e))), -lerp(T.dscMax, T.gripHand, N), lerp(T.dscMax, T.gripHand, N)); }
    aid.turn = this.esc;

    // ---- safety net: much too fast for the bend while the player still steers for it (or brakes)
    const kn = Math.abs(f.ka) > Math.abs(kHere) ? f.ka : kHere, aH = G * 0.97 * Math.min(muF, muR), vo = -this.off * spd * (Math.abs(this.off) < 1 ? 1 : 0), room = Math.max(0.8, vo > 0 ? Math.min(f.DR - 1.1, 3.4) - f.d : Math.min(f.DL - 1.1, 3.4) + f.d);
    const kq = kn + T.netEdge * Math.sign(vo) * vo * vo / (2 * room * v2), over = Math.abs(kq) * v2 / aH - 0.86; // the bend, and the way the car still runs towards the edge
    const overB = Math.abs(kAhead) * Math.max(0, v2 - 5 * spd) / aH - 0.92;         // the same 0.75 s ahead, after the braking that still fits in between
    const wants = k => u * k > 0 || this.drift && sg * k > 0 && u * sg >= 0 ? 1 : stop ? 0.7 : u === 0 ? 0.35 : 0;
    this.net += (Math.max(smooth(0, 0.4, over) * wants(kq), smooth(0, 0.4, overB) * wants(kAhead)) * (fwd ? 1 : 0) - this.net) * H * 7; if (this.net > V) this.net = V;
    aid.grip = T.netGrip * this.net;

    // ---- direction selector: Down brakes, then reverses from standstill; Up the other way round
    if (Math.abs(vf) < 0.5 && spd < 0.9) {
      if (fwd && down && !up) { if ((this.stopT += H) > 0.12) { this.dir = -1; this.stopT = 0; this.gear = this.shTo = -1; this.cl = 0; this.shT = -1; } }
      else if (!fwd && up && !down) { if ((this.stopT += H) > 0.08) { this.dir = 1; this.stopT = 0; this.gear = this.shTo = 1; this.cl = 0; this.shT = -1; } }
      else this.stopT = 0;
    } else this.stopT = 0;
    this.dem += ((gas ? 1 : 0) - this.dem) * H * (gas ? 1.6 : 0.9);

    // ---- right foot: a quick ramp under a ceiling of what the rear tyres can take
    const sr = Math.max(w[2].sr, w[3].sr) * this.dir, use = Math.min(1, Math.abs(this.fl2) / Math.max(aMax, 1));
    // in a slide the rear force has to point forward by the drift angle to keep the speed; phi leans it towards the speed that fits the bend
    const kd = Math.max(sg * kHere, sg * kAhead, 1 / 260), wide = sg * f.d;
    const vt = Math.min(Math.sqrt(aMax * T.driftPace / kd), Math.sqrt(aMax * 0.85 / Math.max(Math.abs(f.kc), 1 / 400) + 6 * spd)) * (1 - 0.03 * clamp(wide - 0.4, -1.5, 3)), phi = clamp((vt - spd) * 0.15 + 0.11 * this.off * spd * sg - 0.05 * clamp(wide - 0.4, -3, 3) + T.driftOut * clamp(-1.2 - wide, 0, 1.5), -0.45, lerp(1.05, 0.75, smooth(6, 11, spd))); // cutting in: more spin, less side force; running wide: less spin
    const want = this.drift ? lerp(ab, Math.max(ab, this.bt), T.footAngle) : ab, aD = clamp(want + phi, 0.10, 1.38), past = smooth(T.pastLock, T.pastLock + 0.22, ab + 0.12 * sg * r) * (1 - this.ins); // further round than the front wheels can follow: off the gas and the hand brake, the rear tyres pull it back
    this.hk = 1 - 0.92 * past * smooth(0, 0.1, sg * beta) * D;
    const allow = lerp(T.spinGrip * lerp(T.lightSpin, 1, this.fuT) * 0.5 * (w[2].pk + w[3].pk) * (1 - lerp(0.55, T.gripGas, N) * use) + (1 - N) * 0.05 * au * smooth(16, 8, spd) + T.launch * smooth(9, 4, spd) * smooth(1.3, 0.4, this.gasT) * (1 - use), clamp(Math.tan(Math.min(want, 1.1)) * Math.tan(aD) * T.smoke * clamp(1 - T.footYaw * sg * (r - rT), 0.2, 2.2) + (this.drift ? T.footKick * clamp(this.bt - sg * beta - 0.06, 0, 0.35) : 0), 0.05, 1.1) * lerp(1, 0.12, past), dr); // the tail comes round too fast: less spin, so the rear tyres hold it
    const gr = Math.abs(this.gear < 0 ? REVERSE : gearRatios[this.gear - 1]) * FINAL, e = allow - sr;
    const take = (w[2].mu * w[2].fz + w[3].mu * w[3].fz) * T.muLong * RE * (1 + IE * gr * gr / (M * RE * RE)) / (gr * engineTorque(this.we * RPM) * (0.5 + 0.5 * this.boost));
    const foot = lerp(this.inT, D, dr); // who holds the gas back: traction control while the car grips, the drift help in its slide
    this.trim = foot > 0 ? clamp(this.trim + e * 4 * H, -0.45, 0.45) : 0;
    let top = clamp(take * lerp(Math.sqrt(1 - 0.85 * use * use), Math.sin(aD) * 0.9, dr) * (1 + this.trim + e * lerp(0.9, 0.7, dr)), 0.05, 1); if (foot < 1) top = foot > 0 ? lerp(1, top, foot) : 1;
    this.cap += (top * (1 - 0.85 * this.net * (1 - 0.6 * dr)) - this.cap) * H * 30; if (foot === 0 && this.net === 0 && this.cap > 0.999) this.cap = 1;
    let tT = gas && !stop ? 1 : 0;
    if (!fwd) tT *= 0.6 * (1 - smooth(7, 10, spd));
    if (this.crashed) tT = 0;
    if (spd > T.vMax - 2) tT = Math.min(tT, clamp((T.vMax - spd) * 0.5, 0, 1)); // speed limiter
    const tc = this.inT, gasOn = tc < 1 && this.thr > T.rawGasKnee ? lerp(T.rawGas, T.throttleOn, Math.max(tc, dr)) : T.throttleOn;
    this.thr = this.thr < tT ? Math.min(tT, this.thr + gasOn * H) : Math.max(tT, this.thr - (tc < 1 ? lerp(T.rawGasOff, T.throttleOff, tc) : T.throttleOff) * lerp(1, T.liftSlide, dr) * H);
    if (gas && this.thr > this.cap) this.thr = Math.max(this.cap, this.thr - 16 * H);
    aid.gas = gas ? Math.max(0, tT - this.cap) : 0;

    // ---- left foot: firm at once, eases when the tyres are also asked to turn
    aid.brake = stop ? lerp(lerp(0.5, T.trailMax, S * (1 - fS)), T.trailAbs, this.inA) * Math.min(1, au * 1.1) * smooth(5, 12, spd) * smooth(0.25, 0.8, use) * Math.max(V, T.trail * S * (1 - fS)) : 0; let bT = stop ? 1 - aid.brake : 0;
    if (stop) bT *= lerp(0.24, 1, smooth(0.4, 2.6, spd));    // the last metre: the foot comes up, no jerk when it stands
    if (!gas && !stop && spd < 0.35) bT = 0.45;              // auto hold
    if (this.crashed) bT = Math.max(bT, 0.5);
    this.brk = this.brk < bT ? Math.min(bT, this.brk + (this.inA < 1 && this.brk > T.rawBrakeKnee ? lerp(T.rawBrake, T.brakeOn, this.inA) : T.brakeOn) * H) : Math.max(bT, this.brk - T.brakeOff * H);
    this.hnd = clamp(this.hnd + (k.hand ? 14 : -10) * H, 0, 1);
    this.beta = beta;
    return ab;
  }

  // Near a rail the hands turn in only as far as the car can still be brought parallel to it: a key held too long ends in a light scrape, not in a dive.
  // kHi, kLo: the tightest path (1/m, + = left) towards the left and towards the right rail.
  edge(kLim, aMax, spd, v2, ab) {
    const f = this.fr, T = this.T, kb = Math.min(kLim, T.careG * aMax / v2), g = 1 / (T.careTime * spd + 1), kr = f.k, th = this.off;
    const w = 0.17 + 0.91 * Math.cos(ab) + 2.2 * Math.sin(Math.min(ab, 1.2)), cl = Math.max(0, f.EL + f.d - w - Math.max(0, th) * spd * 0.2), cr = Math.max(0, f.ER - f.d - w - Math.max(0, -th) * spd * 0.2);
    this.kHi = Math.max(kr + (Math.sqrt(2 * cl * kb) - th) * g, kr * 0.5 - 0.6 * kb); this.kLo = Math.min(kr - (Math.sqrt(2 * cr * kb) + th) * g, kr * 0.5 + 0.6 * kb);
  }

  // what the keys do to the drift angle while the car slides
  slideKeys(H, u, gas, stop, hand, spd, ab, beta, kHere, kAhead) {
    const T = this.T, b0 = this.bt; this.driftT += H;
    if (hand && u && u !== this.ds && this.ds * beta < 0.30 && this.driftT < 0.6) { this.ds = u; this.bt = Math.max(0.30, u * beta); this.driftT = 0; } // Space first, the arrow a moment later: the arrow chooses the side
    const sg = this.ds, into = u * sg, bend = lerp(Math.max(sg * kHere, sg * kAhead), sg * kAhead, T.lookOut);
    if (hand) this.big = 1; else if (into > 0 && gas) this.big = Math.min(1, this.big + 0.5 * H);
    const open = smooth(1 / 300, 1 / 120, bend);             // 0 where the bend ends: the car wants to straighten
    let to, up, dn; if (into >= 0) this.swap *= 1 - 8 * H;
    this.ins = hand && into > 0 && ab > 0.2 && this.driftT > T.insist ? Math.min(1, this.ins + H * 3) : Math.max(0, this.ins - H * 2);
    if (hand) { to = into < 0 ? 0.25 : lerp(T.angleHand, 2.6, this.ins); up = lerp(1.3, 3, this.ins); dn = into < 0 ? 0.8 : 0; }
    else if (stop) { to = 0.05; up = 0; dn = 1.3; }
    else if (into > 0) { to = gas ? lerp(0.30, T.angleKey, open) * lerp(0.45, 1, this.big) : 0.22; up = 0.9; dn = gas ? 0.7 : 0.6; }
    else if (into < 0) { const swap = -sg * kAhead > 1 / 200 ? 1 : 0; this.swap += (swap - this.swap) * H * 10; to = gas && !swap ? Math.min(T.angleTap * open * smooth(0.65, 0.35, this.oppT), Math.max(0, sg * beta)) : 0; up = 0; dn = T.counterRate * lerp(lerp(0.35, 0.8, swap), 1, smooth(0.1, 0.55, this.oppT)); } // a tap trims the angle, holding the key ends the slide; into a bend the other way it swings over at once
    else { to = gas ? T.angleFree * open * smooth(0.3, 0.8, this.big) * smooth(0.08, 0.22, sg * beta) : 0; up = 0.7; dn = gas ? lerp(0.9, 0.35, open) : 1.0; } // gas alone keeps a slide, it does not start one again
    if (this.driftT < 0.45 && !hand && into >= 0 && gas) dn = 0;      // give the start of a slide a moment to develop
    // The angle has to suit the road: a slow car, or one on a straight, that hangs its tail out drives itself into the inside of the bend.
    const inn = -sg * this.fr.d + T.innLead * sg * this.off * spd, ny = Math.max(sg * kHere, sg * kAhead, 0) * spd * spd / (G * 0.6); // how far inside it will be; how much of the grip the bend needs
    const cap = lerp(1, T.innAngle, smooth(T.innFrom, T.innFrom + 2.2, inn) * (1 - this.ins)) * lerp(T.slowAngle, 1, Math.max(smooth(0.02, 0.40, ny), this.ins)); this.inn = inn;
    if (to > 0.1 && cap < 1) { to = Math.max(0.1, to * cap); if (b0 > to) dn = Math.max(dn, 1.1 * (1 - cap)); }
    let b = this.bt; b = b < to ? Math.min(to, b + up * H) : Math.max(to, b - dn * H);
    b = Math.min(b, lerp(T.angleHand * smooth(3, 8, spd), 2.6, this.ins), sg * beta > 0 ? ab + 0.35 + 0.3 * this.ins : 0.45); // never far ahead of the car
    this.bt = b; this.btv += ((b - b0) / H - this.btv) * H * 25;
    this.oppT = into < 0 ? this.oppT + H : 0;
    if (b < 0.05 && ab < 0.16 && !hand) {
      if (into < 0 && gas && spd > 8 && -sg * kAhead > 1 / 170) { this.ds = -sg; this.bt = Math.max(0.05, -sg * beta); this.driftT = 0; } // left-right transition
      else { this.drift = false; this.btv = 0; }
    }
    if (spd < 4 || ab > 1.9 || this.dir < 0) { this.drift = false; this.btv = 0; }
  }

  gearbox(H, vf, ab) {
    if (this.dir < 0) return;
    const rpm = this.we * RPM, t = this.time;
    if (this.shT >= 0) { // shifting
      this.shT += H;
      if (this.shT > 0.035 && this.gear !== this.shTo) { this.shUp = this.shTo > this.gear; this.gear = this.shTo; }
      const win = Math.abs(this.w[2].om + this.w[3].om) * 0.5 * gearRatios[this.gear - 1] * FINAL;
      if (this.gear === this.shTo && this.shT > 0.06 && (Math.abs(this.we - win) < 12 || this.shT > 0.22)) { this.shT = -1; this.lastSh = t; }
      return;
    }
    if (t - this.lastSh < 0.38) return;
    const g = this.gear, rv = Math.max(vf, 0) / RE * gearRatios[g - 1] * FINAL * RPM; // rpm by road speed
    const slide = ab > 0.17 || Math.max(this.w[2].sr, this.w[3].sr) > 0.2;
    const upAt = 2700 + 4550 * Math.pow(this.dem, 1.6);
    this.lims = rpm > 7150 ? this.lims + H : 0;
    let to = g; if (this.hnd > 0.1) { if (g > 2 && this.hnd > 0.5 && rv * gearRatios[g - 2] / gearRatios[g - 1] < 5000) to = g - 1; } else // the clutch is down: pick the gear for the power slide
    if (g < 7 && (slide ? this.lims > 0.25 : (rv > upAt || (this.lims > 0.12 && rv > 5200)))) to = g + 1;
    else if (g > 1) {
      const nr = rv * gearRatios[g - 2] / gearRatios[g - 1];
      const dn = this.brk > 0.3 ? 2500 : 1500 + 1900 * this.dem;
      if (slide ? rpm < 2100 && t - this.lastSh > 0.9 && nr < 5200 && g > 2 : rv < dn && nr < Math.min(upAt * 0.86, 5800) && (g > 2 || vf < 3.2)) to = g - 1;
    }
    if (to !== g) { this.shTo = to; this.shT = 0; this.shUp = to > g; const e = this.state.shift; e.n++; e.t = t; e.from = g; e.to = to; e.up = to > g; e.power = clamp(this.ld, 0, 1); }
  }

  // crashed, on its side, stuck or the wrong way round: the car is lifted back to its lane where it is, in under a second (state.recovering 0..1), and the drive goes on.
  // It costs the running drift, never what is already banked, and it gives not one metre of road
  rescue() {
    const F = this.from, f = this.fr, D = this.state.drift; F.x = this.px; F.y = this.py; F.z = this.pz; F.q0 = this.q0; F.q1 = this.q1; F.q2 = this.q2; F.q3 = this.q3;
    const P = this.pose(f.s, 1.6, 0), c = F.q0 * P.q0 + F.q1 * P.q1 + F.q2 * P.q2 + F.q3 * P.q3;
    if (c < 0) { P.q0 = -P.q0; P.q1 = -P.q1; P.q2 = -P.q2; P.q3 = -P.q3; }
    D.active = false; D.points = D.angle = 0; D.combo = 1; this.recov = 1e-4; this.wreckT = this.stuck = this.lost = this.rolled = 0; this.vx = this.vy = this.vz = this.wx = this.wy = this.wz = 0;
    this.drift = false; this.rr = this.dr = this.bt = this.btv = this.net = this.us = this.thr = this.brk = this.hnd = this.esc = 0; this.dir = 1; this.gear = this.shTo = 1; this.shT = -1; this.cl = 0;
  }
  glide(H) {
    const F = this.from, P = this.pos, W = this.w; this.recov = Math.min(1, this.recov + H / 0.9);
    const u = this.recov, e = u * u * u * (u * (6 * u - 15) + 10), c = clamp(F.q0 * P.q0 + F.q1 * P.q1 + F.q2 * P.q2 + F.q3 * P.q3, 0, 1), th = Math.acos(c), sn = Math.sin(th);
    const a = sn > 1e-3 ? Math.sin((1 - e) * th) / sn : 1 - e, b = sn > 1e-3 ? Math.sin(e * th) / sn : e;
    this.px = wrap(F.x + wd(P.x - F.x) * e); this.py = F.y + (P.y - F.y) * e + 0.10 * Math.sin(Math.PI * e); this.pz = wrap(F.z + wd(P.z - F.z) * e);
    const q0 = F.q0 * a + P.q0 * b, q1 = F.q1 * a + P.q1 * b, q2 = F.q2 * a + P.q2 * b, q3 = F.q3 * a + P.q3 * b, n = 1 / Math.sqrt(q0 * q0 + q1 * q1 + q2 * q2 + q3 * q3);
    this.q0 = q0 * n; this.q1 = q1 * n; this.q2 = q2 * n; this.q3 = q3 * n;
    this.del *= 1 - 6 * H; this.rim += (this.del - this.rim) * 12 * H; this.we += (IDLE / RPM - this.we) * 4 * H; this.ld *= 1 - 10 * H; this.boost *= 1 - 5 * H; this.over *= 1 - 10 * H; this.fa *= 1 - 12 * H; this.fl *= 1 - 12 * H; this.fv *= 1 - 12 * H; this.fl2 = 0;
    const done = u >= 1, v = done ? 2.5 : 0;
    for (let i = 0; i < 4; i++) { const w = W[i]; w.pw = w.w; w.w *= 1 - 8 * H; w.vu = 0; w.pspin = w.spin; w.om = v / RE; w.ex = w.ey = w.fx = w.fy = w.sr = w.sa = w.ss = w.hy = 0; w.fz = F0[w.ax] + MU * G; w.fresh = true; w.off = 0; }
    if (this.n % 4 === 0 || done) this.frame(done);
    if (done) { this.vx = P.fx * v; this.vy = P.fy * v; this.vz = P.fz * v; this.recov = 0; this.contactT = -9; this.damage = this.dmgSeen = this.pull = 0; this.crashed = false; }
  }

  fixed(H, input) {
    const T = this.T, W = this.w, f = this.fr;
    this.time += H; this.n++; if ((this.n & 7) === 0) this.fadeAids(8 * H / T.aidFade);
    this.ppx = this.px; this.ppy = this.py; this.ppz = this.pz; this.pq0 = this.q0; this.pq1 = this.q1; this.pq2 = this.q2; this.pq3 = this.q3;
    if (this.recov > 0) return this.glide(H);
    const x = this.q0, y = this.q1, z = this.q2, q = this.q3;
    const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - z * q), r02 = 2 * (x * z + y * q);
    const r10 = 2 * (x * y + z * q), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - x * q);
    const r20 = 2 * (x * z - y * q), r21 = 2 * (y * z + x * q), r22 = 1 - 2 * (x * x + y * y);
    const vx0 = this.vx, vy0 = this.vy, vz0 = this.vz;
    const bx = r00 * vx0 + r10 * vy0 + r20 * vz0, by = r01 * vx0 + r11 * vy0 + r21 * vz0, bz = r02 * vx0 + r12 * vy0 + r22 * vz0;
    const ox = this.wx, oy = this.wy, oz = this.wz;
    const spd = Math.sqrt(bx * bx + bz * bz);
    const gbx = -G * r10, gby = -G * r11, gbz = -G * r12;

    const ab = this.driver(H, input, -bz, -bx, spd);
    this.gearbox(H, -bz, ab);
    if (this.n % 4 === 0) this.frame(false);

    // the rim in the cabin: the same angle, turned by human arms (at most 1600 deg/s, no tremble)
    const buzz = clamp(W[0].bv - W[1].bv, -1.5, 1.5) * T.buzz; // stones and ruts are felt in the rim, they do not steer
    this.rim += clamp((this.del + buzz - this.rim) * 20, -1.93, 1.93) * H;
    // steer angles with part Ackermann
    const de = this.del, ack = 0.168 * de * de;
    W[0].st = de + ack; W[1].st = de - ack;

    let Fx = 0, Fy = 0, Fz = 0, Tx = 0, Ty = 0, Tz = 0, touchGround = 0;
    const leak = -bx * oz + bz * ox, netMu = 1 + T.netGrip * this.net + this.tyre, soon = lerp(1, T.gripPeak, this.inG);
    const lkF = (W[0].fy + W[1].fy) * HRC[0] / 1.579, lkR = (W[2].fy + W[3].fy) * HRC[1] / 1.603;

    for (let i = 0; i < 4; i++) {
      const w = W[i], a = w.ax, rx = WX[i], rz = WZ[i] - CGZ, ry = HUB[a] + w.w - CGH;
      w.pw = w.w; w.pspin = w.spin;
      const hx = this.px + r00 * rx + r01 * ry + r02 * rz, hy = this.py + r10 * rx + r11 * ry + r12 * rz, hz = this.pz + r20 * rx + r21 * ry + r22 * rz;
      if (w.fresh || (this.n & 3) === i) this.surface(w, hx, hz);
      w.off *= 1 - H * 110;
      w.mu += (w.muT - w.mu) * Math.min(1, H * (20 + spd * 8)); w.mbS += (w.mb - w.mbS) * Math.min(1, H * (20 + spd * 8));
      const nx = w.nx, ny = w.ny, nz = w.nz;
      // distance from the hub to the ground, road bumps included
      let bump = 0;
      if (w.rough > 0) {
        const p = w.ws + (this.n & 3) * 0.001 * spd, l = (i & 1) * 317.3;
        bump = w.rough * (2.4 * noise(p * 0.13 + l) + 1.5 * noise(p * 0.55 + l) + 0.7 * noise(p * 1.9 + l));
        bump = w.bump + clamp(bump - w.bump, -2.5 * H, 2.5 * H);
      }
      const bv = (bump - w.bump) / H; w.bump = bump; w.bv = bv;
      const D = wd(hx - w.gx) * nx + (hy - w.gy - w.off - bump) * ny + wd(hz - w.gz) * nz;
      const nbx = r00 * nx + r10 * ny + r20 * nz, nby = r01 * nx + r11 * ny + r21 * nz, nbz = r02 * nx + r12 * ny + r22 * nz;
      // body point velocity along body up, suspension speed
      const vpy = by + oz * rx - ox * rz, sv = w.vu - vpy;
      const vhx = bx + oy * rz - oz * ry, vhz = bz + ox * ry - oy * rx;
      const vn = vhx * nbx + w.vu * nby + vhz * nbz;
      const pen = R0 - D;
      let N = pen > 0 && nby > 0.15 ? Math.max(0, KT * pen - CT * (vn - bv)) : 0;
      if (N > 45000) N = 45000;
      w.fz = N;
      // spring, damper (digressive), anti-roll bar, bump stop
      const ot = W[i ^ 1].w, sa = Math.abs(sv);
      let c = sv > 0 ? CB[a] : CR[a]; if (sa > 0.15) c *= (0.15 + (sa - 0.15) * 0.45) / sa;
      let S = F0[a] + KS[a] * w.w + c * sv + ARB[a] * (w.w - ot);
      if (w.w > 0.055) { const b = w.w - 0.055; S += 9e4 * b + 4e6 * b * b; }
      else if (w.w < -0.075) S += 9e4 * (w.w + 0.075);
      const lk = (a ? lkR : lkF) * (i & 1 ? -1 : 1) + (a ? -0.16 : 0.12) * w.fx;
      const Sb = S + lk;
      w.vu += H * ((N * nby - Sb) / MU + gby + leak);

      // contact patch in the body frame
      const px = rx - nbx * D, py = ry - nby * D, pz = rz - nbz * D;
      let fbx = 0, fby = 0, fbz = 0;
      if (N > 0) {
        touchGround++;
        const cs = Math.cos(w.st), sn = Math.sin(w.st);
        let tx = -sn, tz = -cs, ty = 0; const dn = tx * nbx + tz * nbz; tx -= dn * nbx; ty -= dn * nby; tz -= dn * nbz;
        const tl = 1 / Math.sqrt(tx * tx + ty * ty + tz * tz); tx *= tl; ty *= tl; tz *= tl;
        const lx = ty * nbz - tz * nby, ly = tz * nbx - tx * nbz, lz = tx * nby - ty * nbx; // right
        const vcx = bx + oy * pz - oz * py, vcy = by + oz * px - ox * pz, vcz = bz + ox * py - oy * px;
        const vl = vcx * tx + vcy * ty + vcz * tz, vs = vcx * lx + vcy * ly + vcz * lz;
        const rol = w.om * RE, sx = rol - vl, sy = -vs;
        const vc = Math.sqrt(vl * vl + vs * vs), vr = Math.max(vc, Math.abs(rol));
        w.ex = (w.ex + H * sx) / (1 + H * vr / RLX); w.ey = (w.ey + H * sy) / (1 + H * vr / RLY);
        let kx = w.ex / RLX, ky = w.ey / RLY;
        // aquaplaning: a wedge of water carries part of the load
        let dep = w.water; if (a) dep *= lerp(0.62, 1, smooth(0.1, 0.35, ab)); // rears run in the fronts' tracks
        const vh = T.hydroV * Math.sqrt(clamp(N / FZN[a], 0.35, 1.4));
        const ht = dep > 0.7 ? Math.min(1, (vc / vh) * (vc / vh) * (1 - Math.exp((0.7 - dep) / 1.4))) * lerp(1, T.gripFloat, this.inG) : 0;
        w.hy += (ht - w.hy) * Math.min(1, H * (3 + vc) / (ht > w.hy ? 0.5 : 0.9));
        const hy2 = w.hy;
        const pk = w.pk, ak = APK[a] * pk * soon, kk = KPK * pk;
        const ls = clamp(1 - 0.13 * (N / FZN[a] - 1), 0.62, 1.12);
        const fl = hy2 * Math.sqrt(hy2), mu = lerp(w.mu, Math.min(w.mu, T.hydroMu), fl) * ls * netMu;
        let qx = kx / kk, qy = ky / ak, rho = Math.sqrt(qx * qx + qy * qy);
        if (rho > 14) { const m = 14 / rho; w.ex *= m; w.ey *= m; kx *= m; ky *= m; qx *= m; qy *= m; rho = 14; }
        let mx = T.muLong; if (rho > 1e-6) {
          const C = w.C, F = N * mu * Math.sin(C * Math.atan(rho * Math.tan(Math.PI / (2 * C)))) ;
          // sliding tyres push straight against the slip velocity
          const sl = Math.sqrt(kx * kx + ky * ky), b = smooth(1.2, 3.5, rho);
          let dx = lerp(qx / rho, kx / sl, b), dy = lerp(qy / rho, ky / sl, b); const dl = 1 / Math.sqrt(dx * dx + dy * dy); dx *= dl; dy *= dl;
          const b2 = smooth(2, 5, rho); let my = lerp(T.muLat, 1.14, b2); mx = lerp(T.muLong, 1.14, b2); w.qy = Math.abs(qy);
          if (this.brk > 0.05 && sx * vl < 0) { const mb = lerp(w.mbS, Math.min(w.mbS, T.hydroMu * T.muLong), fl) * ls * lerp(1, T.gripBrake, this.inG) * lerp(1, T.brakeSlide / T.brakeMu, b2) / mu; const on = Math.min(1, this.brk * 1.5); mx = lerp(mx, mb, on); my *= lerp(1, T.brakeSide, on * (1 - b2)); } // the foot on the brake: see brakeMu
          w.fx = -F * dx * mx; w.fy = F * dy * my;
        } else w.fx = w.fy = w.qy = 0;
        const lo = 1 - smooth(0.5, 4, vr); // damping of the carcass at walking pace
        if (lo > 0) { const cd = 0.35 * N * lo; const top = N * mu * Math.max(1.2, mx); w.fx = clamp(w.fx - cd * sx, -top, top); w.fy = clamp(w.fy + cd * sy, -N * mu, N * mu); }
        w.sr = kx; w.sa = Math.atan2(vs, Math.max(Math.abs(vl), 0.5)) * smooth(0.3, 2, vc); w.ss = Math.sqrt(sx * sx + sy * sy);
        const X = -w.fx, Y = w.fy;
        fbx = tx * X + lx * Y + nbx * N; fby = ty * X + ly * Y; fbz = tz * X + lz * Y + nbz * N;
        // water and loose ground plough
        let dr = 0; w.drg = w.crr > 0.02 ? N * w.crr : 0;
        if (w.water > 0.6) dr = 0.5 * 1000 * T.waterDrag * 0.25 * (Math.min(w.water, 8) - 0.6) * 1e-3 * vc * vc * (a ? 0.6 : 1);
        if (w.dg) dr += N * 0.07 * Math.min(1, w.ss / 4);
        if (w.slush > 0) dr += N * T.slushDrag * w.slush * Math.min(1, vc / 8);
        if (dr > 0 && vc > 0.5) { dr = Math.min(dr, 0.16 * N + 60); w.drg += dr; dr /= vc; fbx -= dr * vcx; fbz -= dr * vcz; }
      } else { w.fx = w.fy = w.drg = 0; w.ex *= 1 - 20 * H; w.ey *= 1 - 20 * H; w.sr = w.sa = w.ss = 0; w.hy *= 1 - 8 * H; }
      // tyre plane forces act at the ground, suspension force along body up at the wheel
      Fx += fbx; Fy += fby + Sb; Fz += fbz;
      Tx += py * fbz - pz * fby - rz * Sb; Ty += pz * fbx - px * fbz; Tz += px * fby - py * fbx + rx * Sb;
      w.cx = hx - nx * D; w.cy = hy - ny * D; w.cz = hz - nz * D;
      // unsprung travel
      w.w += H * (w.vu - vpy);
      if (w.w > 0.11) { w.w = 0.11; if (w.vu > vpy) w.vu = vpy; } else if (w.w < -0.105) { w.w = -0.105; if (w.vu < vpy) w.vu = vpy; }
    }

    this.driveline(H, -bz, spd, ab);

    // aero
    const va = Math.sqrt(bx * bx + by * by + bz * bz);
    Fx -= DRAG * 2.2 * va * bx; Fy -= DRAG * va * by; Fz -= DRAG * va * bz;
    const aid = this.aid; aid.slow = aid.side = 0;
    if (this.net > 0.01 && spd > 5) { const sl = M * T.netSlow * (1 + T.slideSlow * this.dr) * this.net * (1 - this.brk) * smooth(5, 9, spd) / spd; /* the foot on the brake does it better */ aid.slow = sl * spd; Fx -= sl * bx; Fz -= sl * bz; }
    if (T.line > 0 && this.inS + this.dr > 0 && spd > 2.5 && this.dir > 0 && Math.abs(this.off) < 1) { // close to the edge and still going outwards: a soft hand
      const vo = -this.off * spd, ed = f.d > 0 ? Math.min(f.DR - 1.7, 3.0) : -Math.min(f.DL - 1.7, 3.0), x = (f.d + 0.5 * vo - ed) * Math.sign(ed);
      if (this.dr > 0.05) { // a slide is held on the road: against running wide and against cutting in, but not against the key
        const lm = T.driftLine * lerp(T.lightLine, 1, this.fuD) * (1 + 0.8 * smooth(1.2, 3.5, Math.abs(vo)) * smooth(-1.5, 1, f.d * Math.sign(vo))), e = f.d - 0.4 * this.ds; let a = -clamp(1.3 * vo + 0.8 * (e - clamp(e, -0.9, 0.9)), -lm, lm);
        a *= M * this.dr * (a * this.us > 0 ? 1 - T.lineYield * smooth(0.05, 0.3, this.oppT) : 1) * smooth(2.5, 6, spd); aid.side += a; Fx += a * (r00 * f.rx + r20 * f.rz); Fz += a * (r02 * f.rx + r22 * f.rz);
      }
      if (x > 0 && this.inS > 0) { const a = -Math.sign(ed) * M * T.line * (1 + this.dr) * Math.min(1, x) * smooth(6, 10, spd) * this.inS * lerp(T.lightEdge, 1, this.fuS); aid.side += a; Fx += a * (r00 * f.rx + r20 * f.rz); Fz += a * (r02 * f.rx + r22 * f.rz); }
    }

    if (this.time - this.contactT < 0.04 && spd > 6) { const sl = M * T.scrapeSlow * (this.us * this.wall < -0.3 ? 2 : 1) * smooth(6, 16, spd) / spd; Fx -= sl * bx; Fz -= sl * bz; } // metal on metal costs speed, twice as much with the key held into it

    // shell on the ground (bottoming out, roll-over)
    let gnd = 0;
    if (r11 < 0.93 || touchGround < 3 || W[0].w + W[1].w > 0.16 || W[2].w + W[3].w > 0.16) {
      const w0 = W[0], w1 = W[3], nx = (w0.nx + w1.nx) / 2, ny = (w0.ny + w1.ny) / 2, nz = (w0.nz + w1.nz) / 2;
      const c0 = wd(this.px - w0.gx) * nx + (this.py - w0.gy) * ny + wd(this.pz - w0.gz) * nz, c1 = wd(this.px - w1.gx) * nx + (this.py - w1.gy) * ny + wd(this.pz - w1.gz) * nz, h = (c0 + c1) / 2;
      const nbx = r00 * nx + r10 * ny + r20 * nz, nby = r01 * nx + r11 * ny + r21 * nz, nbz = r02 * nx + r12 * ny + r22 * nz;
      for (let j = 0; j < SH.length; j += 3) {
        const rx = SH[j], ry = SH[j + 1] - CGH, rz = SH[j + 2] - CGZ, pen = -(h + rx * nbx + ry * nby + rz * nbz);
        if (pen <= 0) continue;
        const vcx = bx + oy * rz - oz * ry, vcy = by + oz * rx - ox * rz, vcz = bz + ox * ry - oy * rx;
        const vn = vcx * nbx + vcy * nby + vcz * nbz;
        const N = clamp(2.2e5 * pen + 1.5e6 * pen * pen - 9000 * vn, 0, 1.6e5);
        const sx = vcx - vn * nbx, sy = vcy - vn * nby, sz = vcz - vn * nbz, sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
        const k = 0.42 * N / (sl + 0.25);
        const fx = nbx * N - sx * k, fy = nby * N - sy * k, fz = nbz * N - sz * k;
        Fx += fx; Fy += fy; Fz += fz; Tx += ry * fz - rz * fy; Ty += rz * fx - rx * fz; Tz += rx * fy - ry * fx;
        gnd = 1;
        if (vn < -1.2 && this.time - this.gT > 0.25) { this.gT = this.time; this.impact(-vn / 9, -vn, rz < 0 ? 'front' : 'rear', 'ground', rx, ry + CGH, rz + CGZ); if (r11 < 0.8) this.damage = Math.min(1, this.damage + vn * vn / 90); }
      }
    }

    // integrate velocities (vertical moves the sprung mass only)
    const ax = Fx / M + gbx, ay = Fy / MS + gby, az = Fz / M + gbz;
    this.vx += H * (r00 * ax + r01 * ay + r02 * az); this.vy += H * (r10 * ax + r11 * ay + r12 * az); this.vz += H * (r20 * ax + r21 * ay + r22 * az);
    if (r11 < 0.985) { // no roll-overs: rights itself towards level
      const k = 7e4 * smooth(0.985, 0.92, r11), wx = -r21, wz = r01; Tx += k * (r00 * wx + r20 * wz) - 5000 * smooth(0.985, 0.95, r11) * ox; Tz += k * (r02 * wx + r22 * wz) - 5000 * smooth(0.985, 0.95, r11) * oz;
    }
    if (this.time - this.contactT < 0.10 && spd > 0.8 && this.inS > 0) { // leaning on a barrier: the car turns parallel to it instead of digging in
      let he = Math.atan2(-(-r02 * f.rx - r22 * f.rz), -r02 * f.tx - r22 * f.tz); if (he > 1.5708) he -= Math.PI; else if (he < -1.5708) he += Math.PI; // + = nose left of the road
      const w = smooth(1.15, 0.7, Math.abs(he)) * smooth(0.8, 4, spd) * (1 - 0.6 * this.dr) * this.inS; this.esc += w * clamp(IY * (-22 * (he + 0.02 * this.wall * -1) - 8 * (oy - f.k * spd)), -16000, 16000); aid.turn = this.esc;
    }
    this.wx += H * (Tx - (IZ - IY) * oy * oz) / IX; this.wy += H * (Ty + this.esc - (IX - IZ) * oz * ox) / IY; this.wz += H * (Tz - (IY - IX) * ox * oy) / IZ;

    if (f.near) this.barrier(H, r00, r01, r02, r10, r11, r12, r20, r21, r22);

    // safety limits
    if (spd < 1.2 && (this.brk > 0.15 || this.hnd > 0.3)) { const k = 1 - 25 * H * smooth(1.2, 0.3, spd); this.vx *= k; this.vz *= k; this.wy *= k; } // standing on the brake: no rocking on the tyres
    const wl = 12; this.wx = clamp(this.wx, -wl, wl); this.wy = clamp(this.wy, -wl, wl); this.wz = clamp(this.wz, -wl, wl);

    this.px = wrap(this.px + H * this.vx); this.py += H * this.vy; this.pz = wrap(this.pz + H * this.vz);
    const hx = 0.5 * H * this.wx, hy = 0.5 * H * this.wy, hz = 0.5 * H * this.wz;
    let n0 = x + q * hx + y * hz - z * hy, n1 = y + q * hy + z * hx - x * hz, n2 = z + q * hz + x * hy - y * hx, n3 = q - x * hx - y * hy - z * hz;
    const nl = 1 / Math.sqrt(n0 * n0 + n1 * n1 + n2 * n2 + n3 * n3);
    this.q0 = n0 * nl; this.q1 = n1 * nl; this.q2 = n2 * nl; this.q3 = n3 * nl;

    // felt acceleration, low-passed for camera and UI
    const dvx = (this.vx - vx0) / H, dvy = (this.vy - vy0) / H, dvz = (this.vz - vz0) / H, lp = H / 0.022;
    this.fl += (clamp(r00 * dvx + r10 * dvy + r20 * dvz, -300, 300) - this.fl) * lp; this.fv += (clamp(r01 * dvx + r11 * dvy + r21 * dvz, -300, 300) - this.fv) * lp;
    this.fa += (clamp(-(r02 * dvx + r12 * dvy + r22 * dvz), -300, 300) - this.fa) * lp;

    const vh = Math.sqrt(this.vx * this.vx + this.vz * this.vz) + 0.5;
    this.fl2 += (clamp((this.vz * dvx - this.vx * dvz) / vh, -20, 20) - this.fl2) * lp;

    // progress along the road between projections
    const prog = (this.vx * f.tx + this.vz * f.tz);
    let s = f.s + H * prog / Math.max(0.3, 1 + f.k * f.d); const L = this.road.length;
    f.s = s < 0 ? s + L : s >= L ? s - L : s;
    this.dist += spd * H;
    this.judge(H, spd, r11, gnd, input);
  }

  driveline(H, vf, spd, ab) {
    const T = this.T, W = this.w, L = W[2], R = W[3];
    const g = this.gear < 0 ? -REVERSE * FINAL : gearRatios[this.gear - 1] * FINAL;
    let we = this.we; const rpm = we * RPM, win = g * (L.om + R.om) * 0.5;
    // engine torque
    if (rpm > LIMITER) this.lim = true; else if (rpm < LIMITER - 170) this.lim = false;
    let th = this.thr; const shifting = this.shT >= 0;
    if (shifting) th *= this.shUp ? 0.12 : 0;
    const bt = clamp((rpm - 1000) / 900, 0, 1) * Math.pow(th, 0.7);
    this.boost += (bt - this.boost) * H / (bt > this.boost ? lerp(0.42, 0.13, smooth(1500, 5000, rpm)) : 0.16);
    const full = engineTorque(rpm) * (0.5 + 0.5 * this.boost) * (1 - 0.65 * smooth(0.55, 1, this.damage));
    let Te = this.lim ? 0 : full * th;
    this.ld += (Te / 550 - this.ld) * H * 25;
    // telltales for the sound: foot shut under boost, and the wheels driving the engine
    const foot = this.thr; this.thrHi = foot > this.thrHi ? foot : this.thrHi - (this.thrHi - foot) * H * 5;
    if (this.thrHi - foot > 0.3 && this.boost > 0.3 && foot < 0.3 && !shifting && this.time - this.state.blowoff.t > 0.45) { const e = this.state.blowoff; e.n++; e.t = this.time; e.power = clamp(this.boost, 0, 1); this.thrHi = foot; }
    this.over += ((foot > 0.12 || this.cl < 0.5 ? 0 : (1 - foot / 0.12) * smooth(1500, 5200, rpm)) - this.over) * H * 14;
    Te -= (22 + 0.0095 * rpm) * (1 - th);
    if (rpm < IDLE + 40) Te += clamp((IDLE + 40 - rpm) * 1.6, 0, 170);
    if (shifting && !this.shUp && this.gear === this.shTo) Te = clamp((win * 1.01 - we) * IE / 0.03, -60, 420); // rev match
    // clutch capacity
    let cap;
    const wr = win * RPM;
    if (this.crashed || this.hnd > 0.15 || (this.dir > 0 && spd < 0.4 && this.thr < 0.02)) { this.cl = 0; cap = 0; }
    else if (wr < 1050) { cap = this.thr > 0.02 ? clamp((rpm - 900) / 1500, 0, 1.3) * 620 : 0; this.cl = Math.min(this.cl, 0.6); }
    else { this.cl = Math.min(1, this.cl + H * 7); cap = 1150 * this.cl; }
    if (shifting) cap = this.shUp ? (this.gear === this.shTo ? 520 : 250) : 40;
    // free update, then lock clutch and diff by constraint torque within their capacity
    we += H * Te / IE;
    let l = L.om + H * L.fx * RE / IW[1], r = R.om + H * R.fx * RE / IW[1];
    const inv = 1 / IE + g * g / (2 * IW[1]);
    const Tc = clamp((we - g * (l + r) * 0.5) / (H * inv), -cap, cap);
    we -= H * Tc / IE; const dw = H * g * Tc * 0.5 / IW[1]; l += dw; r += dw;
    // locking diff: open at walking pace, opens when coasting or braking into a turn, closes under power and in slides
    const lock = 90 + 1500 * Math.max(smooth(0.05, 0.35, this.thr) * Math.max(smooth(2.5, 7, spd), smooth(3, 8, Math.abs(l - r) * RE - 0.6 * spd)), smooth(0.15, 0.3, ab) * smooth(2.5, 7, spd)) + (this.hnd > 0.1 ? 400 : 0);
    const Td = clamp((l - r) * IW[1] / (2 * H), -lock, lock) * H / IW[1]; l -= Td; r += Td;
    this.we = clamp(we, 40, 900);
    // brakes with ABS
    let act = 0;
    for (let i = 0; i < 4; i++) {
      const w = W[i], a = w.ax; let om = a ? (i === 2 ? l : r) : w.om + H * w.fx * RE / IW[0];
      const lim = KPK * w.pk * (1 - T.brakeTurn * Math.min(1, w.qy) ** 2 * (spd > 4 ? 1 : 0.5)); // in a bend the anti-lock keeps the tyre further from its limit, so it can still steer
      if (this.brk > 0.05 && spd > 1.6 && this.inA > 0) { // holds the tyre at its best slip: as much torque as the road gives back, a little more below that slip, less above
        const e = -(a ? Math.min(W[2].sr, W[3].sr) : 0.3 * w.sr + 0.35 * (W[0].sr + W[1].sr)) * this.dir / lim, back = this.dir * RE * (a ? Math.min(W[2].fx, W[3].fx) : 0.3 * w.fx + 0.35 * (W[0].fx + W[1].fx)); // the rear wheels share one channel, the front ones nearly do: no tugging at the wheel
        const hold = clamp(back * (1 + T.absHold * (1 - e)) / (this.brk * BRK[a]), 0.05, 1), to = lerp(1, hold, smooth(0.55, 0.85, e)); if (hold < 0.97 && e > 0.6) act = 1;
        w.abs = to < w.abs ? Math.max(to, w.abs - T.absDown * H) : Math.min(to, w.abs + T.absUp * H);
      } else w.abs = Math.min(1, w.abs + 8 * H);
      const Tb = this.brk * BRK[a] * w.abs + (a ? this.hnd * this.hk * HAND * (this.inG > 0.5 && spd > 3 ? clamp(1 - (-w.sr - T.gripSpace) * 8, 0, 1) : this.dr > 0.05 && spd > 5 ? clamp(1 - (-w.sr - T.handLock) * 5, 0.12, 1) : 1) : 0) + w.crr * w.fz * RE + 2;
      const dm = Tb * H / IW[a];
      om = om > dm ? om - dm : om < -dm ? om + dm : 0;
      w.om = om; w.spin += om * H;
    }
    this.absOn = act ? 0.12 : Math.max(0, this.absOn - H);
  }

  // body outline against rails and walls: penalty for steel, impulses for rock
  barrier(H, r00, r01, r02, r10, r11, r12, r20, r21, r22) {
    const f = this.fr, T = this.T, k = f.k;
    let ox = wd(this.px - f.x), oz = wd(this.pz - f.z);
    for (let i = 0; i <= PTS.length; i += 2) {
      const mid = i === PTS.length, lx = mid ? 0 : PTS[i], lz = mid ? 0 : PTS[i + 1] - CGZ, ly = mid ? 0 : PTY, pad = mid ? 0.55 : 0; // last: the middle, for a car on its side
      const X = ox + r00 * lx + r01 * ly + r02 * lz, Z = oz + r20 * lx + r21 * ly + r22 * lz;
      const u = X * f.tx + Z * f.tz, v = X * f.rx + Z * f.rz, q = Math.max(0.3, 1 + k * v);
      const d = v + k * u * u / (2 * q), ds = u / q;
      const pr = d + pad - f.DR - f.dR * ds, pl = pad - d - f.DL - f.dL * ds;
      if (pr <= 0 && pl <= 0) continue;
      const right = pr > pl, pen = right ? pr : pl, type = right ? f.tR : f.tL;
      const ph = k * ds, cp = Math.cos(ph), sp = Math.sin(ph);
      // normal towards the road
      let nx, nz; const Tx = f.tx * cp - f.rx * sp, Tz = f.tz * cp - f.rz * sp, Rx = f.rx * cp + f.tx * sp, Rz = f.rz * cp + f.tz * sp;
      if (right) { nx = -Rx + f.dR * Tx; nz = -Rz + f.dR * Tz; } else { nx = Rx + f.dL * Tx; nz = Rz + f.dL * Tz; }
      const nl = 1 / Math.sqrt(nx * nx + nz * nz); nx *= nl; nz *= nl;
      const bx = r00 * nx + r20 * nz, by = r01 * nx + r21 * nz, bz = r02 * nx + r22 * nz;
      // point velocity in the world
      const ex = this.wy * lz - this.wz * ly, ey = this.wz * lx - this.wx * lz, ez = this.wx * ly - this.wy * lx;
      const pvx = this.vx + r00 * ex + r01 * ey + r02 * ez, pvy = this.vy + r10 * ex + r11 * ey + r12 * ez, pvz = this.vz + r20 * ex + r21 * ey + r22 * ez;
      const vn = pvx * nx + pvz * nz;
      // glancing contact: the push goes through the middle of the car more than through its corner, so the tail is not thrown out
      const vg = -(this.vx * nx + this.vz * nz), vh = Math.sqrt(this.vx * this.vx + this.vz * this.vz), gl = smooth(0.80, 0.45, vg / Math.max(vh, 1)), yl = lerp(1, 0.32, gl);
      const cx = ly * bz - lz * by, cy = (lz * bx - lx * bz) * yl, cz = (lx * by - ly * bx) * 0.5;
      const inv = 1 / M + cx * cx / IX + cy * cy / IY + cz * cz / IZ, me = 1 / inv;
      let J = 0, mu, soft = type !== 'wall';
      if (soft) {
        const bank = type !== 'rail', K1 = bank ? 9e4 : 2.6e5, K2 = bank ? 4e5 : 2.4e6, deep = bank ? 0.7 : 0.30;
        J = (K1 * pen + K2 * pen * pen) * H; if (vn > 0) J *= bank ? 0.1 : lerp(0.25, 0.08, gl);
        mu = bank ? 0.35 : lerp(0.24, 0.11, gl);
        if (pen > deep) { if (vn < 0) J = Math.max(J, -vn * me); const c = pen - deep; this.px = wrap(this.px + nx * c); this.pz = wrap(this.pz + nz * c); ox += nx * c; oz += nz * c; }
      } else {
        if (vn < 0) J = -vn * me * (vn < -1 ? lerp(1.14, 1.02, gl) : 1);
        const c = Math.max(0, pen - 0.004) * (pen > 0.06 ? 1 : 0.25); this.px = wrap(this.px + nx * c); this.pz = wrap(this.pz + nz * c); ox += nx * c; oz += nz * c;
        mu = lerp(0.42, 0.14, gl);
      }
      // friction along the barrier
      const tx = pvx - vn * nx, ty = pvy, tz = pvz - vn * nz, tv = Math.sqrt(tx * tx + ty * ty + tz * tz);
      const Jt = tv > 1e-4 ? Math.min(mu * J, tv * me * 0.6) / tv : 0;
      const jx = nx * J - tx * Jt, jy = -ty * Jt, jz = nz * J - tz * Jt;
      this.vx += jx / M; this.vy += jy / M; this.vz += jz / M;
      const qx = r00 * jx + r10 * jy + r20 * jz, qy = r01 * jx + r11 * jy + r21 * jz, qz = r02 * jx + r12 * jy + r22 * jz;
      this.wx += (ly * qz - lz * qy) / IX; this.wy += (lz * qx - lx * qz) * yl / IY; this.wz += (lx * qy - ly * qx) * 0.5 / IZ;

      // events and damage
      const grp = (right ? 1 : 0) + (lz < 0 ? 0 : 2), t = this.time, name = type === 'wall' ? 'wall' : type === 'rail' ? 'rail' : 'ground';
      this.contactT = t; this.wall = right ? 1 : -1;
      if (vn < -0.5 && t - this.touch[grp] > 0.16) {
        const hit = -vn * Math.sqrt(me / M) , side = Math.abs(bz) > Math.abs(bx) ? (bz > 0 ? 'front' : 'rear') : bx > 0 ? 'left' : 'right';
        this.impact(Math.pow(hit / 11, 0.9), -vn, side, name, lx, ly + CGH, lz + CGZ);
        const lim = type === 'wall' ? T.wreckWall : type === 'rail' ? T.wreckRail : 26;
        const sq = 0.8 * vg - 0.2 * vn - 4; // how hard the whole car goes in; the first 4 m/s only cost paint
        if (sq > 0) {
          const dm = Math.min(1, (sq / lim) * (sq / lim));
          this.damage = Math.min(1, this.damage + dm);
          if (lz < 0) this.pull = clamp(this.pull + (right ? 1 : -1) * dm * 0.02, -0.012, 0.012);
        }
      } else if (J > 20 * H * 100 && tv > 1.5 && t - this.scr[grp] > 0.07) {
        this.scr[grp] = t; const pw = clamp(J / H * tv / 5e5, 0.04, 1);
        this.impact(pw, tv, Math.abs(bz) > Math.abs(bx) ? (bz > 0 ? 'front' : 'rear') : bx > 0 ? 'left' : 'right', 'scrape', lx, ly + CGH, lz + CGZ);
        this.damage = Math.min(1, this.damage + 0.0006 * pw);
      }
      this.touch[grp] = t;
    }
  }

  // crashed, stuck, drift score
  judge(H, spd, upy, gnd, k) {
    const f = this.fr, D = this.state.drift;
    const T = this.T;
    if (this.damage >= 1) { this.crashed = true; this.wreckT += H; } else if (this.damage > 0) { this.damage = Math.max(0, this.damage - T.heal * H); this.pull *= 1 - 0.02 * H; }
    const fx = -2 * (this.q0 * this.q2 + this.q1 * this.q3), fz = -(1 - 2 * (this.q0 * this.q0 + this.q1 * this.q1));
    const back = fx * f.tx + fz * f.tz < -0.2, held = this.time - this.contactT < 0.6 || Math.abs(f.d) > 4.4, go = k.up || k.down;
    this.rolled = upy < 0.5 ? this.rolled + H : 0;
    this.stuck = spd < 1.3 && held && (go || back) ? this.stuck + H : Math.max(0, this.stuck - (spd < 1.3 && held ? 0.5 : 3) * H); // tapping the gas against a rail counts too
    this.lost = back && spd < 7 ? this.lost + H : back && this.vx * f.tx + this.vz * f.tz < 0 && this.dir > 0 ? this.lost + 0.6 * H : 0; // turned round, or driving the wrong way
    if (this.crashed ? this.wreckT > T.wreck : this.stuck > T.rescueStuck || this.lost > T.rescue || this.rolled > 0.5) return this.rescue();

    const a = this.beta, ab = Math.abs(a), sliding = Math.max(this.w[2].ss, this.w[3].ss) > 1.6;
    const on = !this.crashed && this.inG < 0.5 && spd > 5.5 && ab > (D.active ? 0.12 : 0.19) && ab < 1.75 && sliding && upy > 0.8;
    if (on) {
      if (!D.active) { D.active = true; D.time = 0; D.points = 0; D.combo = 1; this.dsign = Math.sign(a); this.swaps = 0; }
      this.grace = 0.8; D.angle = a; D.time += H;
      if (Math.sign(a) !== this.dsign) { this.dsign = Math.sign(a); this.swaps++; }
      D.combo = Math.min(6, 1 + Math.floor(D.time / 2.5) + this.swaps);
      D.points += H * spd * ab * 4 * D.combo;
    } else if (D.active) {
      D.angle = a; this.grace -= H;
      if (this.crashed || this.time - this.contactT < 0.02 && this.w[0].fz >= 0 && this.damage > this.dmgSeen + 0.03) { D.active = false; D.points = 0; D.combo = 1; }
      else if (this.grace <= 0) { D.active = false; D.total += D.points; if (D.points > this.best) this.best = D.points; D.best = this.best; }
    } else D.angle = 0;
    if (!(this.time - this.contactT < 0.3)) this.dmgSeen = this.damage;
  }

  // interpolated snapshot for rendering
  publish(a) {
    const S = this.state, W = this.w, f = this.fr;
    const px = this.ppx + wd(this.px - this.ppx) * a, py = lerp(this.ppy, this.py, a), pz = this.ppz + wd(this.pz - this.ppz) * a;
    let x = lerp(this.pq0, this.q0, a), y = lerp(this.pq1, this.q1, a), z = lerp(this.pq2, this.q2, a), q = lerp(this.pq3, this.q3, a);
    const n = 1 / Math.sqrt(x * x + y * y + z * z + q * q); x *= n; y *= n; z *= n; q *= n;
    const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - z * q), r02 = 2 * (x * z + y * q), r10 = 2 * (x * y + z * q), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - x * q), r21 = 2 * (y * z + x * q), r22 = 1 - 2 * (x * x + y * y);
    S.t = this.time - (1 - a) * this.H;
    S.q[0] = x; S.q[1] = y; S.q[2] = z; S.q[3] = q;
    S.x = wrap(px - r01 * CGH - r02 * CGZ); S.y = py - r11 * CGH - r12 * CGZ; S.z = wrap(pz - r21 * CGH - r22 * CGZ);
    S.yaw = Math.atan2(r02, r22); S.pitch = Math.asin(clamp(-r12, -1, 1)); S.roll = Math.atan2(r10, r11); // pitch + = nose up, roll + = to the left
    S.vx = this.vx; S.vy = this.vy; S.vz = this.vz;
    S.speed = Math.sqrt(this.vx * this.vx + this.vy * this.vy + this.vz * this.vz);
    S.yawRate = this.wy; S.alat = S.ax = this.fl; S.along = S.ay = this.fa; S.avert = this.fv;
    S.slip = S.speed > 2 ? this.beta || 0 : 0;
    S.steerWheel = this.rim * this.T.steerRatio; S.throttle = this.thr; S.brake = this.brk; S.hand = this.hnd;
    S.gear = this.gear; S.rpm = this.we * RPM; S.load = clamp(this.ld, 0, 1); S.boost = this.boost; S.overrun = this.over; S.recovering = this.recov; S.limiter = this.lim; S.shifting = this.shT >= 0; S.abs = this.absOn > 0 && S.speed > 2;
    for (let i = 0; i < 4; i++) {
      const w = W[i], o = S.wheels[i], sw = lerp(w.pw, w.w, a);
      o.x = WX[i]; o.y = HUB[w.ax] + sw; o.z = WZ[i]; o.cx = wrap(w.cx); o.cy = w.cy; o.cz = wrap(w.cz);
      o.spin = lerp(w.pspin, w.spin, a); o.omega = w.om; o.steer = w.st; o.susp = sw; o.load = w.fz;
      o.slipRatio = w.sr; o.slipAngle = w.sa; o.slipSpeed = w.ss; o.kind = w.kind; o.water = w.water; o.hydro = w.hy;
    }
    S.damage = this.damage; S.crashed = this.crashed; S.touching = this.time - this.contactT < 0.05;
    S.s = f.s; S.d = f.d; S.distance = this.dist;
  }
}
