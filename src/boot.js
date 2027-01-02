import { Game } from './main.js';
import { watch } from './gate.js';
import { load } from './load.js';
const O = globalThis.LL_OPTS || {}, game = globalThis.__game = new Game(), root = document.getElementById('ui'), step = (k, v) => load.step(k, v);
let ui = null, audio = null; load.watch(); watch(small => small && ui?.pause?.()); // the window became too small: as after Esc, under the screen that says so
// the sound loads beside the graphics, so its recordings are decoded before the drive starts
const sound = O.manual ? null : import('./audio.js').then(async m => { step('sound', 0); const a = new m.Audio(); await a.init(); return a; }).catch(e => { console.error('audio: ' + e.message); return null; }).finally(() => step('sound', 1));
if (!O.manual) { try { const m = await import('./ui.js'); ui = new m.UI(root, game); } catch (e) { console.info('no ui ' + e.message); } }
try { game.frail = Date.now() - (+sessionStorage.lost || 0) < 36e5; } catch { } // the graphics stopped here within the last hour: a smaller picture
try {
  await game.boot(document.getElementById('view'), step);
  if (ui && game.post) game.post.lens = ui.save.lens; // the first frame has the lens of the player
  game.tick(1 / 60);
  if (!O.manual) {
    audio = game.audio = await sound; await game.warm(step); // a few hidden frames: nothing is compiled or uploaded for the first time in the picture
    const go = () => audio?.resume?.(); addEventListener('keydown', go); addEventListener('pointerdown', go);
    game.on('frame', dt => audio?.update(game.state, dt, { impacts: game.car.takeImpacts?.('audio') || [], wiper: game.glass?.wiper ?? 0, rain: (.7 + .3 * (game.wx?.rain || 0)) * (game.wx?.fall ?? 1), storm: game.wx?.rain || 0, fog: Math.min(1, (game.sky?.rfog?.density?.(...game.camWorld) || 0) / .034), thunder: game.wx?.takeThunder?.() || [], view: game.camera.view, paused: game.paused }));
    ui?.ready?.(); game.run(); game.bootMs.shown = Math.round(performance.now());
  }
  globalThis.__ready = true;
} catch (e) { if (game.ctx?.lost) e = new Error('lost'); console.error(e.stack || e); globalThis.__fail = String(e.message || e); ui?.fail?.(e); }
